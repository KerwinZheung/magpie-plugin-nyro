// 入口级离线集成测试：真实导入 ../index.mjs；mock global fetch。
// 不发真实请求、不打开浏览器、不写用户状态目录（运行时把 TMP/TEMP/TMPDIR 指向工作区专属临时目录，
// 状态文件放在该临时目录并在结束时删除）。
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import NyroPlugin, { _internal } from "../index.mjs";
import { CHECKIN_CARD_ACTION_ID, CHECKIN_PAGE_URL, CHECKIN_STATUS_URL, CHECKIN_SUBMIT_URL } from "../nyro-checkin.mjs";

const OFFICIAL_PANEL = "https://sapi.nyro.lol/api/v1";
const FIXED_NOW = Date.UTC(2026, 11, 27, 4, 0, 0); // 2026-12-27 12:00 Asia/Shanghai
const TZ = "Asia/Shanghai";
const MOCK_KEY = "sk-fixture-key-not-real";
const MOCK_REFRESH = "mock-refresh-token-not-real";
const CF_HTML = "<!DOCTYPE html><html><head><title>Just a moment...</title></head><body>Verify you are human</body></html>";
const EVIL_URL = "https://evil.example.invalid/phish";

function jwt(exp) {
  const head = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ exp })).toString("base64url");
  return head + "." + payload + ".mock-sig";
}

function makeAuth(opts = {}) {
  const exp = opts.exp === undefined ? 4102444800 : opts.exp;
  const refreshToken = opts.refreshToken === undefined ? MOCK_REFRESH : opts.refreshToken;
  const metadata = {
    accessToken: jwt(exp),
    refreshToken,
    email: "u@example.invalid",
    userId: 7,
    keys: [],
    primary: MOCK_KEY,
    ...(opts.metadata || {}),
  };
  return { accountId: "u@example.invalid", key: MOCK_KEY, metadata, ...(opts.fields || {}) };
}

function jsonResponse(status, body, extraHeaders = {}) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return new Response(text, { status, headers: { "content-type": "application/json; charset=utf-8", ...extraHeaders } });
}
function htmlResponse(status, html, extraHeaders = {}) {
  return new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8", ...extraHeaders } });
}
function cfResponse(status = 403, opts = {}) {
  return htmlResponse(status, CF_HTML, { ...(opts.header ? { "cf-mitigated": "challenge" } : {}), ...(opts.headers || {}) });
}
function okJson(data) {
  return jsonResponse(200, { code: 0, message: "success", data });
}
function authHeaderOf(headers) {
  if (!headers) return "";
  if (typeof headers.get === "function") return headers.get("authorization") || "";
  return headers.authorization || headers.Authorization || "";
}
function row(card, name) {
  return (card.windows || []).filter((w) => w.name === name)[0];
}
function hostBalanceNumber(s) {
  if (typeof s !== "string" || s.includes("%")) return null;
  const m = s.match(/-?\d[\d,]*(?:\.\d+)?/);
  return m ? Number(m[0].replaceAll(",", "")) : null;
}
function assertActionsShape(actions, includeCheckin) {
  assert.ok(Array.isArray(actions), "actions must be an array");
  assert.ok(actions.length >= 1 && actions.length <= 4);
  const ids = new Set();
  for (const a of actions) {
    assert.match(a.id, /^[a-z0-9_-]{1,40}$/);
    assert.equal(ids.has(a.id), false, "duplicate action id");
    ids.add(a.id);
    assert.equal(typeof a.label, "string");
    assert.ok(a.label.length > 0 && a.label.length <= 40);
    assert.ok(a.labels && typeof a.labels.zh === "string" && a.labels.zh.length > 0 && a.labels.zh.length <= 40);
    assert.ok(typeof a.labels.en === "string" && a.labels.en.length > 0 && a.labels.en.length <= 40);
  }
  assert.equal(ids.has(CHECKIN_CARD_ACTION_ID), includeCheckin !== false);
  assert.equal(ids.has("today-usage"), true);
}

function pinNow(t, start = FIXED_NOW) {
  const orig = Date.now;
  let current = start;
  Date.now = () => current;
  t.after(() => { Date.now = orig; });
  return (ms) => { current = ms; };
}

function makeEnv(t, opts = {}) {
  const optsUse = opts || {};
  const dir = mkdtempSync(join(tmpdir(), "nyro-it-"));
  const statePath = join(dir, "usage-samples.json");
  const prevFetch = globalThis.fetch;
  const hadState = Object.prototype.hasOwnProperty.call(process.env, "NYRO_USAGE_STATE");
  const prevState = process.env.NYRO_USAGE_STATE;
  const hadNodeTest = Object.prototype.hasOwnProperty.call(process.env, "NODE_TEST_CONTEXT");
  const prevNodeTest = process.env.NODE_TEST_CONTEXT;
  process.env.NYRO_USAGE_STATE = statePath;
  const calls = [];
  let current = optsUse.handler;
  const fetchImpl = async (url, init = {}) => {
    const reqUrl = typeof url === "string" ? url : (url && typeof url.url === "string" ? url.url : String(url));
    const method = (init && init.method) || "GET";
    const headers = (init && init.headers) || {};
    calls.push({ url: reqUrl, method, headers, body: init ? init.body : undefined });
    if (typeof current !== "function") throw new Error("unexpected fetch: " + method + " " + reqUrl);
    const out = await current(reqUrl, init || {}, calls.length - 1);
    if (out instanceof Response) return out;
    if (out instanceof Error) throw out;
    return jsonResponse(200, out);
  };
  globalThis.fetch = fetchImpl;
  t.after(() => {
    globalThis.fetch = prevFetch;
    if (hadState) process.env.NYRO_USAGE_STATE = prevState; else delete process.env.NYRO_USAGE_STATE;
    if (hadNodeTest) process.env.NODE_TEST_CONTEXT = prevNodeTest; else delete process.env.NODE_TEST_CONTEXT;
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    calls, dir, statePath, fetchImpl,
    setHandler(fn) { current = fn; },
    async plugin(pluginInputs = {}, pluginOptions = {}) {
      return NyroPlugin(pluginInputs, { manualCheckinOpen: false, timeZone: TZ, ...pluginOptions });
    },
  };
}

// ---------------------------------------------------------------- 用量卡：现代宿主

test("现代宿主：顶层余额 + 空 windows 激活原生走势，今日已用/并发走卡片按钮，无动态 plan", async (t) => {
  pinNow(t);
  const env = makeEnv(t, {
    handler: (url) => {
      if (url === OFFICIAL_PANEL + "/auth/me") return jsonResponse(200, { id: 7, email: "u@example.invalid", balance: 12.34, concurrency: 5, unit: "USD" });
      if (url.startsWith(OFFICIAL_PANEL + "/usage/stats?")) return okJson({ total_cost: 50, total_actual_cost: 1.23 });
      throw new Error("unexpected " + url);
    },
  });
  const hooks = await env.plugin({ magpie: { cardActions: true, checkinActionRequired: true } });
  const auth = makeAuth();
  const usage = await hooks.auth.usage(async () => auth);

  assert.deepEqual(usage.windows, []);
  assert.equal(usage.balance, "12.34 USD");
  assert.equal(usage.user, "u@example.invalid");
  assert.equal(Object.prototype.hasOwnProperty.call(usage, "plan"), false);
  assert.equal(usage.kind, "balance");
  for (const k of ["error", "signIn", "resets", "until", "renew", "asOf", "estimate", "balanceParts"]) {
    assert.equal(usage[k], undefined, k);
  }
  // 宿主 BalanceNumber 与 noteCardHistory 前置条件（v0.1.7829 契约）
  assert.equal(hostBalanceNumber(usage.balance), 12.34);
  assert.equal(usage.balance.includes(" · "), false);
  assert.equal(usage.windows.length === 0 && !!usage.balance && !usage.error, true);

  assertActionsShape(usage.actions, true);
  const todayAction = usage.actions.find((a) => a.id === "today-usage");
  assert.equal(todayAction.label, "今日已用 $1.23 · 并发 5");
  assert.equal(todayAction.labels.en, "Today $1.23 · Concurrency 5");
  const checkAction = usage.actions.find((a) => a.id === CHECKIN_CARD_ACTION_ID);
  assert.equal(checkAction.label, "打开签到页");
  assert.equal(checkAction.labels.en, "Open check-in page");

  const serialized = JSON.stringify(usage);
  for (const secret of [auth.metadata.accessToken, MOCK_REFRESH, MOCK_KEY]) assert.equal(serialized.includes(secret), false);
  assert.equal(existsSync(env.statePath), false, "modern path must not touch plugin sample store");

  assert.equal(env.calls.length, 2);
  assert.equal(env.calls[0].url, OFFICIAL_PANEL + "/auth/me");
  assert.equal(env.calls[0].method, "GET");
  assert.equal(authHeaderOf(env.calls[0].headers), "Bearer " + auth.metadata.accessToken);
  const statsUrl = new URL(env.calls[1].url);
  assert.equal(statsUrl.origin + statsUrl.pathname, OFFICIAL_PANEL + "/usage/stats");
  assert.equal(statsUrl.searchParams.get("start_date"), "2026-12-27");
  assert.equal(statsUrl.searchParams.get("end_date"), "2026-12-27");
  assert.equal(statsUrl.searchParams.get("timezone"), TZ);
  assert.equal(env.calls.every((c) => c.method === "GET"), true);
  assert.equal(statsUrl.origin, "https://sapi.nyro.lol");

  // 30 秒内再次读取：今日用量走缓存，只多一次 /auth/me
  const second = await hooks.auth.usage(async () => auth);
  assert.equal(second.actions.find((a) => a.id === "today-usage").label, "今日已用 $1.23 · 并发 5");
  assert.equal(env.calls.length, 3);
  assert.equal(env.calls[2].url, OFFICIAL_PANEL + "/auth/me");
});

test("今日已用权威 0 显示 $0.00；明细按钮返回真实金额、来源、时区口径与只读声明", async (t) => {
  pinNow(t);
  const env = makeEnv(t, {
    handler: (url) => {
      if (url === OFFICIAL_PANEL + "/auth/me") return jsonResponse(200, { id: 7, email: "u@example.invalid", balance: 5, concurrency: 4 });
      if (url.startsWith(OFFICIAL_PANEL + "/usage/stats?")) return okJson({ total_cost: 9, total_actual_cost: 0 });
      throw new Error("unexpected " + url);
    },
  });
  const hooks = await env.plugin({ magpie: { cardActions: true, checkinActionRequired: true } });
  const auth = makeAuth();
  const usage = await hooks.auth.usage(async () => auth);
  assert.deepEqual(usage.windows, []);
  assert.equal(usage.balance, "5.00 USD");
  assert.equal(usage.kind, "balance");
  const action = usage.actions.find((a) => a.id === "today-usage");
  assert.equal(action.label, "今日已用 $0.00 · 并发 4");

  const res = await hooks.auth.action(async () => auth, {}, { id: "today-usage" });
  assert.equal(typeof res.message, "string");
  assert.ok(res.message.length <= 300, "message length " + res.message.length);
  assert.equal(res.url, undefined);
  for (const part of ["2026-12-27", "$0.00", "/usage/stats", TZ, "00:00–24:00", "读取于"]) {
    assert.ok(res.message.includes(part), "missing: " + part);
  }
  for (const bad of ["total_actual_cost", "非宿主原生", "不修改账号或付款", "仅查询当前账号", "不付款"]) {
    assert.equal(res.message.includes(bad), false, "must stay user-facing: " + bad);
  }
  for (const secret of [auth.metadata.accessToken, MOCK_REFRESH, MOCK_KEY]) assert.equal(res.message.includes(secret), false);
  assert.equal(env.calls.every((c) => c.method === "GET"), true);
});

test("今日已用缺失/失败：明确不可用且不伪造 0，余额走势输入仍成立；dashboard 回退标注服务器时区", async (t) => {
  const setNow = pinNow(t);
  let fallbackOk = false;
  const env = makeEnv(t, {
    handler: (url) => {
      if (url === OFFICIAL_PANEL + "/auth/me") return jsonResponse(200, { id: 7, email: "u@example.invalid", balance: 12.34, concurrency: 4 });
      if (url.startsWith(OFFICIAL_PANEL + "/usage/stats?")) {
        if (fallbackOk) return jsonResponse(404, { message: "not found" });
        return okJson({ total_cost: 9 });
      }
      if (url === OFFICIAL_PANEL + "/usage/dashboard/stats") {
        if (fallbackOk) return okJson({ today_actual_cost: 2.5 });
        return okJson({ today_cost: 7 });
      }
      throw new Error("unexpected " + url);
    },
  });
  const hooks = await env.plugin({ magpie: { cardActions: true, checkinActionRequired: true } });
  const auth = makeAuth();

  const u1 = await hooks.auth.usage(async () => auth);
  assert.deepEqual(u1.windows, [], "今日不可用时仍保持 balance-only，以继续由宿主记录余额点");
  assert.equal(u1.balance, "12.34 USD");
  assert.equal(u1.actions.find((a) => a.id === "today-usage").label, "今日已用 不可用 · 并发 4");
  const d1 = await hooks.auth.action(async () => auth, {}, { id: "today-usage" });
  assert.ok(d1.message.length <= 300, "message length " + d1.message.length);
  for (const part of ["暂不可用", "2026-12-27", "Nyro 用量统计与概览", "主接口未返回当日用量", "备用接口未返回当日用量", TZ, "请稍后刷新卡片重试"]) {
    assert.ok(d1.message.includes(part), "missing: " + part);
  }
  assert.equal(d1.message.includes("$0.00"), false);
  assert.equal(d1.message.includes("total_actual_cost"), false);
  assert.equal(d1.message.includes("dashboard_stats:"), false);
  for (const bad of ["打开签到页", "签到", "验证"]) assert.equal(d1.message.includes(bad), false, "missing data must not send user to verification: " + bad);
  assert.equal(d1.url, undefined);

  // 回退 dashboard 成功（服务器时区口径，必须如实标注）
  fallbackOk = true;
  setNow(FIXED_NOW + 60 * 1000);
  const u2 = await hooks.auth.usage(async () => auth);
  assert.deepEqual(u2.windows, []);
  assert.equal(u2.balance, "12.34 USD");
  assert.equal(u2.actions.find((a) => a.id === "today-usage").label, "今日已用 $2.50 · 并发 4");
  const d2 = await hooks.auth.action(async () => auth, {}, { id: "today-usage" });
  assert.ok(d2.message.length <= 300, "message length " + d2.message.length);
  for (const part of ["2026-12-27", "$2.50", "/usage/dashboard/stats", "服务器时区", "非本机", TZ, "读取于"]) {
    assert.ok(d2.message.includes(part), "missing: " + part);
  }
  assert.equal(d2.message.includes("按请求时区"), false, "fallback must not claim local timezone basis");
  assert.equal(d2.message.includes("00:00–24:00"), false);
  assert.equal(d2.message.includes("today_actual_cost"), false);
  assert.equal(d2.message.includes("非宿主原生"), false);
});

test("原因合并：主接口缺字段且备用接口 HTTP 失败都说清；普通网络/缺数据不引导验证或签到", async (t) => {
  const setNow = pinNow(t);
  let mode = "primary_missing_fallback_http";
  const env = makeEnv(t, {
    handler: (url) => {
      if (url === OFFICIAL_PANEL + "/auth/me") return jsonResponse(200, { id: 7, email: "u@example.invalid", balance: 12.34, concurrency: 4 });
      if (url.startsWith(OFFICIAL_PANEL + "/usage/stats?")) {
        if (mode === "primary_missing_fallback_http" || mode === "primary_missing_fallback_missing") return okJson({ total_cost: 9 });
        if (mode === "both_http_5xx") return jsonResponse(500, { message: "boom" });
        if (mode === "network") throw new Error("ECONNRESET");
        throw new Error("unexpected mode " + mode);
      }
      if (url === OFFICIAL_PANEL + "/usage/dashboard/stats") {
        if (mode === "primary_missing_fallback_http") return jsonResponse(503, { message: "down" });
        if (mode === "primary_missing_fallback_missing") return okJson({ today_cost: 7 });
        if (mode === "both_http_5xx") return jsonResponse(500, { message: "boom" });
        if (mode === "network") throw new Error("ETIMEDOUT");
        throw new Error("unexpected mode " + mode);
      }
      throw new Error("unexpected " + url);
    },
  });
  const hooks = await env.plugin({ magpie: { cardActions: true, checkinActionRequired: true } });
  const auth = makeAuth();

  async function detailFor(nextMode) {
    mode = nextMode;
    setNow(FIXED_NOW + 60 * 1000 * (["primary_missing_fallback_http", "primary_missing_fallback_missing", "both_http_5xx", "network"].indexOf(nextMode) + 1));
    const usage = await hooks.auth.usage(async () => auth);
    assert.deepEqual(usage.windows, []);
    assert.equal(usage.balance, "12.34 USD");
    assert.equal(usage.actions.find((a) => a.id === "today-usage").label, "今日已用 不可用 · 并发 4");
    return hooks.auth.action(async () => auth, {}, { id: "today-usage" });
  }

  const dA = await detailFor("primary_missing_fallback_http");
  assert.ok(dA.message.length <= 300, "message length " + dA.message.length);
  for (const part of ["暂不可用", "主接口未返回当日用量", "备用接口暂时不可用（HTTP 503）", "请稍后刷新卡片重试", TZ]) {
    assert.ok(dA.message.includes(part), "missing: " + part);
  }
  for (const bad of ["打开签到页", "签到", "验证", "验证码"]) assert.equal(dA.message.includes(bad), false, "must not guide verification: " + bad);

  const dB = await detailFor("primary_missing_fallback_missing");
  assert.ok(dB.message.includes("主接口未返回当日用量"));
  assert.ok(dB.message.includes("备用接口未返回当日用量"));
  assert.equal(/打开签到页|验证|签到/.test(dB.message), false);

  const dC = await detailFor("both_http_5xx");
  for (const part of ["主接口暂时不可用（HTTP 500）", "备用接口暂时不可用（HTTP 500）", "请稍后刷新卡片重试"]) {
    assert.ok(dC.message.includes(part), "missing: " + part);
  }
  assert.equal(/打开签到页|验证|签到/.test(dC.message), false);

  const dD = await detailFor("network");
  for (const part of ["主接口网络连接失败", "备用接口网络连接失败", "请稍后刷新卡片重试"]) {
    assert.ok(dD.message.includes(part), "missing: " + part);
  }
  assert.equal(/打开签到页|验证|签到/.test(dD.message), false);
  assert.equal(dD.url, undefined);
  assert.equal(env.calls.every((c) => c.method === "GET"), true);
});

test("余额缺失不伪造：不返回假 balance，仍保留今日明细按钮；并发 0/缺失时不显示并发", async (t) => {
  pinNow(t);
  let me = { id: 7, email: "u@example.invalid", concurrency: 4 };
  const env = makeEnv(t, {
    handler: (url) => {
      if (url === OFFICIAL_PANEL + "/auth/me") return jsonResponse(200, me);
      if (url.startsWith(OFFICIAL_PANEL + "/usage/stats?")) return okJson({ total_actual_cost: 0.5 });
      throw new Error("unexpected " + url);
    },
  });
  const hooks = await env.plugin({ magpie: { cardActions: true, checkinActionRequired: true } });
  const auth = makeAuth();
  const u1 = await hooks.auth.usage(async () => auth);
  assert.equal(Object.prototype.hasOwnProperty.call(u1, "balance"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(u1, "kind"), false);
  assert.equal(row(u1, "今日已用").display, "$0.50");
  assert.equal(row(u1, "并发上限").display, "4");
  assert.ok(row(u1, "说明").display.includes("暂未读取到余额"));
  assert.equal(u1.actions.find((a) => a.id === "today-usage").label, "今日已用 $0.50 · 并发 4");
  assert.equal(JSON.stringify(u1).includes("balance"), false);

  me = { id: 7, email: "u@example.invalid", balance: 3.5, concurrency: 0 };
  const u2 = await hooks.auth.usage(async () => auth);
  assert.equal(u2.balance, "3.50 USD");
  assert.equal(u2.kind, "balance");
  assert.deepEqual(u2.windows, []);
  assert.equal(u2.actions.find((a) => a.id === "today-usage").label, "今日已用 $0.50");
});

test("最终 usage 各路径都不带动态 plan，旧宿主模块的 plan 字段在接线层被剥除", async (t) => {
  pinNow(t);
  const env = makeEnv(t, {});
  const modern = await env.plugin({ magpie: { cardActions: true, checkinActionRequired: true } });
  const old = await env.plugin({});
  const auth = makeAuth();
  const outputs = [];
  env.setHandler((url) => {
    if (url === OFFICIAL_PANEL + "/auth/me") return jsonResponse(200, { id: 7, email: "u@example.invalid", balance: 12.34, concurrency: 5 });
    if (url.startsWith(OFFICIAL_PANEL + "/usage/stats?")) return okJson({ total_actual_cost: 1.23 });
    throw new Error("unexpected " + url);
  });
  outputs.push(await modern.auth.usage(async () => auth));
  outputs.push(await old.auth.usage(async () => auth));
  env.setHandler(() => cfResponse(403, { header: true }));
  outputs.push(await modern.auth.usage(async () => auth));
  assert.equal(outputs.length, 3);
  for (const out of outputs) {
    assert.equal(Object.prototype.hasOwnProperty.call(out, "plan"), false);
    assert.equal(JSON.stringify(out).includes("\"plan\""), false);
  }
});

// ---------------------------------------------------------------- 用量卡：旧宿主文字降级

test("旧宿主无 cardActions：可见文字降级（今日/余额/并发/说明），plan 剥除，持久化只落在临时目录", async (t) => {
  const setNow = pinNow(t);
  let balance = 12.34;
  let actual = 1.23;
  const env = makeEnv(t, {
    handler: (url) => {
      if (url === OFFICIAL_PANEL + "/auth/me") return jsonResponse(200, { id: 7, email: "u@example.invalid", balance, concurrency: 5 });
      if (url.startsWith(OFFICIAL_PANEL + "/usage/stats?")) return okJson({ total_actual_cost: actual });
      throw new Error("unexpected " + url);
    },
  });
  delete process.env.NODE_TEST_CONTEXT; // 让文件存储真实走临时路径
  const hooks = await env.plugin({});
  const auth = makeAuth();
  const first = await hooks.auth.usage(async () => auth);

  assert.equal(Object.prototype.hasOwnProperty.call(first, "actions"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(first, "plan"), false);
  assert.equal(first.balance, "12.34 USD");
  assert.equal(first.error, undefined);
  assert.equal(row(first, "今日已用").display, "$1.23");
  assert.equal(row(first, "并发上限").display, "5");
  assert.ok(row(first, "余额走势").display.includes("$12.34"));
  assert.ok(row(first, "余额走势").display.includes("仅 1 次读数"));
  for (const r of first.windows) {
    assert.equal(r.aside, true);
    assert.equal(typeof r.display, "string");
    for (const f of ["used", "limit", "amount", "balance", "unit"]) assert.equal(r[f], undefined, r.name + " must not carry " + f);
  }
  const note = row(first, "说明");
  assert.ok(note && note.display.includes("非原生余额曲线"));
  assert.ok(note.display.includes("无卡片按钮"));
  assert.equal(first.windows.length > 0, true, "旧宿主文本行会阻断原生余额走势，不冒充原生曲线");

  assert.equal(existsSync(env.statePath), true);
  assert.equal(env.statePath.startsWith(env.dir), true);
  const rawState = readFileSync(env.statePath, "utf8");
  for (const s of ["u@example.invalid", auth.metadata.accessToken, MOCK_REFRESH, MOCK_KEY]) assert.equal(rawState.includes(s), false);
  const stored = JSON.parse(rawState);
  assert.equal(stored.version, 1);
  assert.equal(Object.keys(stored.accounts).length, 1);

  balance = 11.34;
  actual = 2;
  setNow(FIXED_NOW + 60 * 1000); // 越过 30 秒今日用量缓存
  const second = await hooks.auth.usage(async () => auth);
  assert.equal(row(second, "今日已用").display, "$2.00");
  assert.ok(row(second, "余额走势").display.includes("$12.34 → $11.34"));
  assert.ok(row(second, "余额走势").display.includes("2 次读数"));
  assert.equal(row(second, "并发上限").display, "5");
  assert.equal(second.balance, "11.34 USD");
  assert.equal(existsSync(env.statePath), true);
});

// ---------------------------------------------------------------- 签到：Cloudflare 200/403 与复查

test("CF HTML 200/403 签到：不误报 claimed/done，转人工入口、不重复 POST，已签复核先 GET", async (t) => {
  pinNow(t);
  const env = makeEnv(t, {});
  const modern = await env.plugin({ magpie: { cardActions: true, checkinActionRequired: true } });
  const auth = makeAuth();
  const queue = [];
  env.setHandler(() => queue.shift());

  // 1) status 200 CF HTML（无标头，仅 HTML 特征）→ action_required，不 POST，不声称成功
  queue.push(htmlResponse(200, CF_HTML + "<!-- " + EVIL_URL + " -->"));
  const r1 = await modern.auth.checkin(async () => auth);
  assert.equal(r1.outcome, "action_required");
  assert.notEqual(r1.outcome, "claimed");
  assert.equal(r1.credit, undefined);
  assert.equal(r1.manual.url, CHECKIN_PAGE_URL);
  assert.equal(r1.manual.stage, "status");
  assert.ok(r1.message.length <= 300);
  for (const p of ["打开签到页", "官方网页上签到", "验证状态可能不与插件共享", "Check in now/签到", CHECKIN_PAGE_URL]) assert.ok(r1.message.includes(p), p);
  assert.equal(r1.message.includes(EVIL_URL), false);
  assert.equal(r1.message.includes(auth.metadata.accessToken), false);
  assert.deepEqual(env.calls.map((c) => c.method), ["GET"]);
  assert.equal(env.calls[0].url, CHECKIN_STATUS_URL);

  // 2) 人工处理后复查：状态已签 → done；只 GET，不重发 POST
  queue.push(jsonResponse(200, { checkedIn: true }));
  const r2 = await modern.auth.checkin(async () => auth);
  assert.deepEqual(r2, { outcome: "done", message: "今日已签到" });
  assert.deepEqual(env.calls.map((c) => c.method), ["GET", "GET"]);

  // 3) status 200 {} 后 submit 200 CF HTML → action_required(stage submit)，只有 1 次 POST
  queue.push(jsonResponse(200, {}), htmlResponse(200, CF_HTML));
  const r3 = await modern.auth.checkin(async () => auth);
  assert.equal(r3.outcome, "action_required");
  assert.equal(r3.manual.stage, "submit");
  assert.equal(r3.credit, undefined);
  assert.deepEqual(env.calls.map((c) => c.method), ["GET", "GET", "GET", "POST"]);
  assert.equal(env.calls[3].url, CHECKIN_SUBMIT_URL);
  assert.equal(JSON.stringify(r3).includes("claimed"), false);

  // 4) submit 403 cf-mitigated:challenge → action_required，不 failed/claimed
  queue.push(jsonResponse(200, {}), cfResponse(403, { header: true }));
  const r4 = await modern.auth.checkin(async () => auth);
  assert.equal(r4.outcome, "action_required");
  assert.equal(r4.manual.stage, "submit");
  assert.equal(env.calls.filter((c) => c.method === "POST").length, 2);

  // 5) 旧宿主无能力位：403 CF HTML → inactive（不锁死整天的 captcha，也不误报成功）
  const env2 = makeEnv(t, {});
  const old = await env2.plugin({});
  const q2 = [cfResponse(403, { header: true }), jsonResponse(200, { checkedIn: true })];
  env2.setHandler(() => q2.shift());
  const o1 = await old.auth.checkin(async () => auth);
  assert.equal(o1.outcome, "inactive");
  assert.notEqual(o1.outcome, "captcha");
  assert.equal(o1.manual.url, CHECKIN_PAGE_URL);
  assert.equal(o1.message.includes("打开签到页"), false);
  assert.ok(o1.message.includes(CHECKIN_PAGE_URL));
  assert.ok(o1.message.length <= 300);
  const o2 = await old.auth.checkin(async () => auth);
  assert.deepEqual(o2, { outcome: "done", message: "今日已签到" });
});

test("续期遇 CF 挑战：签到转人工且不带旧令牌继续，usage 人工降级不误报过期，refresh 钩子不报过期", async (t) => {
  pinNow(t);
  const env = makeEnv(t, {});
  const modern = await env.plugin({ magpie: { cardActions: true, checkinActionRequired: true } });
  const expired = makeAuth({ exp: 1000000000 });
  env.setHandler((url, init) => {
    assert.equal(url, OFFICIAL_PANEL + "/auth/refresh");
    assert.equal((init && init.method) || "GET", "POST");
    return cfResponse(403, { header: true });
  });
  const r = await modern.auth.checkin(async () => expired);
  assert.equal(r.outcome, "action_required");
  assert.equal(r.manual.stage, "refresh");
  assert.ok(r.message.includes(CHECKIN_PAGE_URL));
  assert.equal(r.message.includes("登录已过期"), false);
  assert.equal(env.calls.length, 1);
  assert.equal(env.calls[0].method, "POST");

  // refresh 钩子：挑战当作暂时读不到，不抛过期；普通 400 仍按过期
  assert.deepEqual(await modern.auth.refresh(expired), {});
  env.setHandler(() => jsonResponse(400, { message: "invalid refresh" }));
  await assert.rejects(() => modern.auth.refresh(expired), (err) => !!err && err.signIn === "expired");
  // 正常刷新：保留其它 metadata 字段并轮换 refresh token
  const stored = makeAuth({ exp: 1000000000 });
  stored.metadata.keys = [{ id: 11, name: "主力", key: MOCK_KEY, groupId: null }];
  env.setHandler(() => jsonResponse(200, { access_token: "new-access-token", refresh_token: "new-refresh-token" }));
  const next = await modern.auth.refresh(stored);
  assert.equal(next.metadata.accessToken, "new-access-token");
  assert.equal(next.metadata.refreshToken, "new-refresh-token");
  assert.equal(next.metadata.email, stored.metadata.email);
  assert.equal(next.metadata.userId, stored.metadata.userId);
  assert.deepEqual(next.metadata.keys, stored.metadata.keys);
  assert.equal(next.accountId, stored.accountId);

  // usage：/auth/me 401 后 refresh 被 CF 挑战 → 人工降级卡，不 signIn expired，不请求 usage 接口
  const envU = makeEnv(t, {});
  const hooksU = await envU.plugin({ magpie: { cardActions: true, checkinActionRequired: true } });
  envU.setHandler((url) => {
    if (url === OFFICIAL_PANEL + "/auth/me") return jsonResponse(401, { message: "expired" });
    if (url === OFFICIAL_PANEL + "/auth/refresh") return cfResponse(403, { header: true });
    throw new Error("unexpected " + url);
  });
  const u = await hooksU.auth.usage(async () => makeAuth({ exp: 1000000000 }));
  assert.equal(u.signIn, undefined);
  assert.equal(u.error, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(u, "plan"), false);
  assert.equal(row(u, "今日已用").display, "不可用（需要人工验证）");
  assert.ok(row(u, "人工验证").display.includes(CHECKIN_PAGE_URL));
  assert.equal(JSON.stringify(u).includes("登录已过期"), false);
  assertActionsShape(u.actions, true);
  assert.equal(u.actions.find((a) => a.id === "today-usage").label, "今日已用 不可用 · 查看详情");
  assert.equal(envU.calls.length, 2);
  assert.equal(envU.calls[0].url, OFFICIAL_PANEL + "/auth/me");
  assert.equal(envU.calls[1].url, OFFICIAL_PANEL + "/auth/refresh");
  assert.equal(envU.calls[1].method, "POST");
  assert.equal(envU.calls.some((c) => c.url.includes("/usage/")), false);
});

// ---------------------------------------------------------------- 签到：普通失败与正常返回值

test("普通失败、已签与正常签到返回值保持正确（不误报成功）", async (t) => {
  pinNow(t);
  const env = makeEnv(t, {});
  const hooks = await env.plugin({ magpie: { cardActions: true, checkinActionRequired: true } });
  const auth = makeAuth();
  let queue = [];
  env.setHandler(() => {
    const next = queue.shift();
    if (!next) throw new Error("unexpected extra request");
    return next;
  });
  async function runCase(responses, expectOutcome, expectMessage, expectMethods, extra) {
    const from = env.calls.length;
    queue = responses;
    const out = await hooks.auth.checkin(async () => auth);
    assert.equal(out.outcome, expectOutcome);
    if (expectMessage instanceof RegExp) assert.match(out.message, expectMessage);
    else assert.equal(out.message, expectMessage);
    assert.deepEqual(env.calls.slice(from).map((c) => c.method), expectMethods);
    if (extra) extra(out);
    return out;
  }

  await runCase([jsonResponse(403, { message: "forbidden" })], "failed", "读取签到状态失败：forbidden", ["GET"], (o) => {
    assert.equal(o.manual, undefined);
    assert.equal(o.outcome.includes("claimed"), false);
  });
  await runCase([jsonResponse(500, { message: "boom" })], "failed", "读取签到状态失败：boom", ["GET"]);
  await runCase([htmlResponse(200, "<html><body>Maintenance</body></html>")], "failed", /无法解析/, ["GET"], (o) => {
    assert.equal(o.manual, undefined);
  });
  await runCase([jsonResponse(200, { success: false, message: "维护中" })], "failed", /维护中/, ["GET"]);
  await runCase([jsonResponse(200, { checkedIn: true })], "done", "今日已签到", ["GET"]);
  await runCase([jsonResponse(200, { eligibility: { enabled: true, eligible: false, error: "门槛未达标" } })], "ineligible", "门槛未达标", ["GET"]);
  await runCase(
    [jsonResponse(200, {}), jsonResponse(200, { success: false, message: "活动已结束" })],
    "failed", "签到失败：活动已结束", ["GET", "POST"],
  );
  await runCase([jsonResponse(200, {}), jsonResponse(200, {})], "failed", /未返回可识别的成功结果/, ["GET", "POST"], (o) => {
    assert.equal("credit" in o, false);
  });
  await runCase(
    [jsonResponse(200, {}), jsonResponse(200, { entry: { amount: 1.5 } })],
    "claimed", "签到成功，获得 $1.50 额度", ["GET", "POST"], (o) => assert.equal(o.credit, 1.5),
  );
  await runCase([jsonResponse(200, {}), jsonResponse(200, { already: true })], "done", "今日已签到", ["GET", "POST"]);
});

// ---------------------------------------------------------------- 按钮触发与数据权限

test("按钮触发与数据权限：today-usage 只读当前账号，open-checkin 固定官方页无凭证，未知动作拒绝", async (t) => {
  pinNow(t);
  const env = makeEnv(t, {});
  const hooks = await env.plugin({ magpie: { cardActions: true, checkinActionRequired: true } });
  const auth = makeAuth();
  env.setHandler((url) => {
    if (url.startsWith(OFFICIAL_PANEL + "/usage/stats?")) return okJson({ total_actual_cost: 1.23 });
    throw new Error("unexpected " + url);
  });

  // 先直接点击明细：动作自身会读真实数据（不依赖 usage 先读）
  const detail = await hooks.auth.action(async () => auth, {}, { id: "today-usage" });
  assert.equal(typeof detail.message, "string");
  assert.equal(detail.url, undefined);
  assert.ok(detail.message.length <= 300, "message length " + detail.message.length);
  for (const p of ["2026-12-27", "$1.23", "/usage/stats", TZ, "00:00–24:00", "读取于"]) {
    assert.ok(detail.message.includes(p), "missing: " + p);
  }
  for (const bad of ["total_actual_cost", "仅查询当前账号", "不修改账号或付款", "非宿主原生每日柱图", "不付款"]) {
    assert.equal(detail.message.includes(bad), false, "must stay user-facing: " + bad);
  }
  for (const secret of [auth.metadata.accessToken, MOCK_REFRESH, MOCK_KEY]) assert.equal(detail.message.includes(secret), false);
  assert.equal(env.calls.length, 1);
  assert.equal(env.calls[0].method, "GET");
  assert.equal(env.calls[0].body, undefined);
  const statsCall = new URL(env.calls[0].url);
  assert.equal(statsCall.origin + statsCall.pathname, OFFICIAL_PANEL + "/usage/stats");
  assert.equal(authHeaderOf(env.calls[0].headers), "Bearer " + auth.metadata.accessToken);

  // 打开签到页：不发网络请求，只返回固定官方 https 页，无查询/用户信息/令牌
  const before = env.calls.length;
  const open = await hooks.auth.action(async () => auth, {}, { id: "open-checkin-page" });
  assert.equal(open.url, CHECKIN_PAGE_URL);
  assert.equal(typeof open.message, "string");
  assert.ok(open.message.length <= 300);
  assert.equal(open.message.includes(auth.metadata.accessToken), false);
  const openUrl = new URL(open.url);
  assert.equal(openUrl.protocol, "https:");
  assert.equal(openUrl.hostname, "sapi.nyro.lol");
  assert.equal(openUrl.pathname, "/custom/sub2api-ext-checkin");
  assert.equal(openUrl.search, "");
  assert.equal(openUrl.hash, "");
  assert.equal(openUrl.username, "");
  assert.equal(openUrl.password, "");
  assert.equal(env.calls.length, before);

  // 未知动作直接拒绝，不发请求
  await assert.rejects(() => hooks.auth.action(async () => auth, {}, { id: "drop-account" }), /unknown action/);
  assert.equal(env.calls.length, before);

  // 无面板令牌（API key 方式）：明细不是空动作，也不发请求/不造金额
  const noPanel = await hooks.auth.action(async () => ({ key: MOCK_KEY }), {}, { id: "today-usage" });
  assert.equal(typeof noPanel.message, "string");
  assert.ok(noPanel.message.length > 0);
  assert.equal(noPanel.message.includes(auth.metadata.accessToken), false);
  assert.equal(env.calls.length, before);

  // 健康 API key 模型：usage 仍返回空窗口，不发请求
  const keyUsage = await hooks.auth.usage(async () => ({ key: MOCK_KEY }));
  assert.deepEqual(keyUsage, { windows: [] });
  assert.equal(env.calls.length, before);

  // 后续 usage 复用刚才按账号缓存的今日明细，只补一次 /auth/me
  env.setHandler((url) => {
    if (url === OFFICIAL_PANEL + "/auth/me") return jsonResponse(200, { id: 7, email: "u@example.invalid", balance: 12.34, concurrency: 5 });
    throw new Error("unexpected " + url);
  });
  const usage = await hooks.auth.usage(async () => auth);
  assert.equal(usage.actions.find((a) => a.id === "today-usage").label, "今日已用 $1.23 · 并发 5");
  assert.deepEqual(usage.windows, []);
  assert.equal(env.calls.length, before + 1);
});

test("签到控制器与自动打开开关：opener 跨调用复用并透传冷却，manualCheckinOpen:false 不启动，默认开启经由注入 opener 验证", async (t) => {
  pinNow(t);
  const env = makeEnv(t, {});
  const auth = makeAuth();
  env.setHandler(() => cfResponse(403, { header: true }));
  function spyOpener() {
    const calls = [];
    let cooled = false;
    return {
      calls,
      async open(arg) {
        calls.push(arg);
        if (cooled) return { opened: false, reason: "cooldown" };
        cooled = true;
        return { opened: true, reason: "opened" };
      },
    };
  }
  const modernInput = { magpie: { cardActions: true, checkinActionRequired: true } };

  // 同一插件实例：opener 实例跨调用复用（真实 12h 冷却在默认 opener 内，单测已覆盖），冷却结果如实透传
  const spy1 = spyOpener();
  const hooks1 = await env.plugin(modernInput, { manualCheckinOpen: true, manualCheckinOpener: spy1 });
  const a = await hooks1.auth.checkin(async () => auth);
  assert.equal(a.outcome, "action_required");
  assert.equal(a.manual.opened, true);
  assert.equal(a.manual.openReason, "opened");
  const b = await hooks1.auth.checkin(async () => auth);
  assert.equal(b.outcome, "action_required");
  assert.equal(b.manual.opened, false);
  assert.equal(b.manual.openReason, "cooldown");
  assert.equal(spy1.calls.length, 2, "opener instance reused across calls");
  assert.equal(spy1.calls[0].url, CHECKIN_PAGE_URL);
  assert.ok(b.message.includes("冷却中"));
  assert.ok(b.message.includes("打开签到页"));
  assert.ok(b.message.includes(CHECKIN_PAGE_URL));

  // 每个插件实例各自持有控制器（单例在插件闭包内）
  const spy2 = spyOpener();
  const hooks2 = await env.plugin(modernInput, { manualCheckinOpen: true, manualCheckinOpener: spy2 });
  const c = await hooks2.auth.checkin(async () => auth);
  assert.equal(c.manual.opened, true);
  assert.equal(spy2.calls.length, 1);

  // 显式关闭：即使注入 opener 也不调用
  const spy3 = spyOpener();
  const hooks3 = await env.plugin(modernInput, { manualCheckinOpen: false, manualCheckinOpener: spy3 });
  const d = await hooks3.auth.checkin(async () => auth);
  assert.equal(d.outcome, "action_required");
  assert.equal(d.manual.opened, false);
  assert.equal(d.manual.openReason, "disabled");
  assert.equal(spy3.calls.length, 0);
  assert.ok(d.message.includes("自动打开已禁用"));
  assert.ok(d.message.includes("打开签到页"));

  // 不传开关时默认开启（注入 opener 防止真实启动浏览器）
  const spy4 = spyOpener();
  const hooks4 = await env.plugin(modernInput, { manualCheckinOpen: undefined, manualCheckinOpener: spy4 });
  const e = await hooks4.auth.checkin(async () => auth);
  assert.equal(e.outcome, "action_required");
  assert.equal(e.manual.opened, true);
  assert.equal(spy4.calls.length, 1);
});

// ---------------------------------------------------------------- 余额读取故障与真正过期

test("余额读取故障不误报过期；真正过期保留原返回值；401 续期成功后写回并继续", async (t) => {
  pinNow(t);
  const env = makeEnv(t, {});
  const hooks = await env.plugin({ magpie: { cardActions: true, checkinActionRequired: true } });
  const auth = makeAuth();

  // 1) 网络异常（me + refresh 都失败）
  env.setHandler(() => { throw new Error("ECONNRESET"); });
  const r1 = await hooks.auth.usage(async () => auth);
  assert.equal(r1.signIn, undefined);
  assert.equal(r1.error, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(r1, "plan"), false);
  assert.equal(JSON.stringify(r1).includes("登录已过期"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(r1, "balance"), false);
  assert.equal(row(r1, "今日已用").display, "不可用（读取失败）");
  assert.ok(row(r1, "余额").display.includes("暂不可用（读取失败）"));
  assert.ok(row(r1, "说明").display.includes("账号不一定过期"));
  assert.equal(JSON.stringify(r1).includes("ECONNRESET"), false);
  assertActionsShape(r1.actions, true);
  assert.equal(r1.actions.find((a) => a.id === "today-usage").label, "今日已用 不可用 · 查看详情");
  assert.equal(existsSync(env.statePath), false, "读取故障不得写状态文件");

  // 2) /auth/me 500 + refresh 503
  env.setHandler((url) => {
    if (url === OFFICIAL_PANEL + "/auth/me") return jsonResponse(500, { message: "boom" });
    if (url === OFFICIAL_PANEL + "/auth/refresh") return jsonResponse(503, { message: "unavailable" });
    throw new Error("unexpected " + url);
  });
  const r2 = await hooks.auth.usage(async () => auth);
  assert.equal(r2.signIn, undefined);
  assert.equal(JSON.stringify(r2).includes("登录已过期"), false);
  assert.ok(row(r2, "余额").display.includes("暂不可用"));

  // 3) /auth/me 200 普通 HTML 维护页（非挑战）→ 读取故障，不误报过期
  env.setHandler((url) => {
    if (url === OFFICIAL_PANEL + "/auth/me") return htmlResponse(200, "<html><body>Maintenance</body></html>");
    throw new Error("unexpected " + url);
  });
  const r3 = await hooks.auth.usage(async () => makeAuth({ refreshToken: "" }));
  assert.equal(r3.signIn, undefined);
  assert.equal(JSON.stringify(r3).includes("登录已过期"), false);

  // 4) /auth/me 401 且无 refreshToken → 真正过期（保留原返回值）
  env.setHandler((url) => {
    if (url === OFFICIAL_PANEL + "/auth/me") return jsonResponse(401, { message: "expired" });
    throw new Error("unexpected " + url);
  });
  const r4 = await hooks.auth.usage(async () => makeAuth({ refreshToken: "" }));
  assert.deepEqual(r4, { windows: [], error: "登录已过期，请重新登录", signIn: "expired" });

  // 5) /auth/me 401 + refresh 400 → 真正过期
  env.setHandler((url) => {
    if (url === OFFICIAL_PANEL + "/auth/me") return jsonResponse(401, { message: "expired" });
    if (url === OFFICIAL_PANEL + "/auth/refresh") return jsonResponse(400, { message: "bad refresh" });
    throw new Error("unexpected " + url);
  });
  const r5 = await hooks.auth.usage(async () => auth);
  assert.deepEqual(r5, { windows: [], error: "登录已过期，请重新登录", signIn: "expired" });

  // 6) /auth/me 401 + refresh 成功 → 写回并继续用新令牌读取
  const saved = [];
  const env6 = makeEnv(t, {});
  const hooks6 = await env6.plugin({
    magpie: { cardActions: true, checkinActionRequired: true },
    setAuth: async (v) => { saved.push(v); },
  });
  const oldAuth = makeAuth({ exp: 1000000000 });
  env6.setHandler((url, init) => {
    if (url === OFFICIAL_PANEL + "/auth/me") {
      return authHeaderOf(init.headers) === "Bearer new-access-token"
        ? jsonResponse(200, { id: 7, email: "u@example.invalid", balance: 10.5, concurrency: 3 })
        : jsonResponse(401, { message: "expired" });
    }
    if (url === OFFICIAL_PANEL + "/auth/refresh") return jsonResponse(200, { access_token: "new-access-token", refresh_token: "rotated-refresh-token" });
    if (url.startsWith(OFFICIAL_PANEL + "/usage/stats?")) {
      assert.equal(authHeaderOf(init.headers), "Bearer new-access-token");
      return okJson({ total_actual_cost: 0.6 });
    }
    throw new Error("unexpected " + url);
  });
  const r6 = await hooks6.auth.usage(async () => oldAuth);
  assert.equal(r6.balance, "10.50 USD");
  assert.deepEqual(r6.windows, []);
  assert.equal(r6.actions.find((a) => a.id === "today-usage").label, "今日已用 $0.60 · 并发 3");
  assert.equal(saved.length, 1);
  assert.equal(saved[0].metadata.accessToken, "new-access-token");
  assert.equal(saved[0].metadata.refreshToken, "rotated-refresh-token");
  assert.equal(saved[0].metadata.email, oldAuth.metadata.email);
  assert.deepEqual(saved[0].metadata.keys, oldAuth.metadata.keys);
  assert.equal(env6.calls[1].url, OFFICIAL_PANEL + "/auth/refresh");
});

// ---------------------------------------------------------------- 跨日与并发隔离

test("跨日回归：本地午夜后今日查询、按钮与旧宿主文本都切到新一天（Asia/Shanghai）", async (t) => {
  const setNow = pinNow(t, Date.UTC(2026, 11, 27, 15, 59, 0)); // 2026-12-27 23:59 +08
  let balance = 12;
  const env = makeEnv(t, {});
  const modern = await env.plugin({ magpie: { cardActions: true, checkinActionRequired: true } });
  delete process.env.NODE_TEST_CONTEXT;
  const old = await env.plugin({});
  env.setHandler((url) => {
    if (url === OFFICIAL_PANEL + "/auth/me") return jsonResponse(200, { id: 7, email: "u@example.invalid", balance, concurrency: 2 });
    if (url.startsWith(OFFICIAL_PANEL + "/usage/stats?")) {
      const params = new URL(url).searchParams;
      assert.equal(params.get("timezone"), TZ);
      const d = params.get("start_date");
      assert.equal(params.get("end_date"), d);
      return okJson({ total_actual_cost: d === "2026-12-27" ? 3 : (d === "2026-12-28" ? 0.5 : -1) });
    }
    throw new Error("unexpected " + url);
  });
  const auth = makeAuth();

  const u1 = await modern.auth.usage(async () => auth);
  assert.equal(u1.actions.find((a) => a.id === "today-usage").label, "今日已用 $3.00 · 并发 2");
  const statsCalls1 = env.calls.filter((c) => c.url.includes("/usage/stats?"));
  assert.equal(statsCalls1.length, 1);
  assert.equal(new URL(statsCalls1[0].url).searchParams.get("start_date"), "2026-12-27");
  const o1 = await old.auth.usage(async () => auth);
  assert.equal(row(o1, "今日已用").display, "$3.00");

  setNow(Date.UTC(2026, 11, 27, 16, 1, 0)); // 2026-12-28 00:01 +08
  balance = 11;
  const u2 = await modern.auth.usage(async () => auth);
  assert.equal(u2.balance, "11.00 USD");
  assert.equal(u2.actions.find((a) => a.id === "today-usage").label, "今日已用 $0.50 · 并发 2");
  const statsCalls2 = env.calls.filter((c) => c.url.includes("/usage/stats?"));
  assert.equal(statsCalls2.length, 3, "modern new day fetch + old host fetch");
  const modernDay2 = statsCalls2.filter((c) => c.url.includes("start_date=2026-12-28"));
  assert.ok(modernDay2.length >= 1);
  const detail2 = await modern.auth.action(async () => auth, {}, { id: "today-usage" });
  assert.ok(detail2.message.includes("2026-12-28"));
  assert.ok(detail2.message.includes("$0.50"));
  const o2 = await old.auth.usage(async () => auth);
  assert.equal(row(o2, "今日已用").display, "$0.50");
  assert.ok(row(o2, "余额走势").display.includes("12-27 23:59–12-28 00:01"));
});

test("并发与账号隔离：并行 usage 不串账号，今日明细按账号缓存，并发数保留", async (t) => {
  pinNow(t);
  const authA = makeAuth({ metadata: { accessToken: jwt(4102444800), refreshToken: "rt-a", email: "a@example.invalid", userId: 7 } });
  authA.accountId = "a@example.invalid";
  const authB = makeAuth({ metadata: { accessToken: jwt(4102444900), refreshToken: "rt-b", email: "b@example.invalid", userId: 8 } });
  authB.accountId = "b@example.invalid";
  const env = makeEnv(t, {});
  const hooks = await env.plugin({ magpie: { cardActions: true, checkinActionRequired: true } });
  env.setHandler((url, init) => {
    const auth = authHeaderOf(init.headers);
    if (url === OFFICIAL_PANEL + "/auth/me") {
      if (auth === "Bearer " + authA.metadata.accessToken) return jsonResponse(200, { id: 7, email: "a@example.invalid", balance: 10, concurrency: 2 });
      if (auth === "Bearer " + authB.metadata.accessToken) return jsonResponse(200, { id: 8, email: "b@example.invalid", balance: 20, concurrency: 9 });
      throw new Error("unknown token");
    }
    if (url.startsWith(OFFICIAL_PANEL + "/usage/stats?")) {
      if (auth === "Bearer " + authA.metadata.accessToken) return okJson({ total_actual_cost: 1 });
      if (auth === "Bearer " + authB.metadata.accessToken) return okJson({ total_actual_cost: 2.5 });
      throw new Error("unknown token");
    }
    throw new Error("unexpected " + url);
  });
  const results = await Promise.all([
    hooks.auth.usage(async () => authA),
    hooks.auth.usage(async () => authB),
  ]);
  const [ua, ub] = results;
  assert.equal(ua.balance, "10.00 USD");
  assert.equal(ua.user, "a@example.invalid");
  assert.equal(ua.actions.find((a) => a.id === "today-usage").label, "今日已用 $1.00 · 并发 2");
  assert.equal(ub.balance, "20.00 USD");
  assert.equal(ub.user, "b@example.invalid");
  assert.equal(ub.actions.find((a) => a.id === "today-usage").label, "今日已用 $2.50 · 并发 9");
  assert.equal(env.calls.length, 4);
  const statsTokens = env.calls.filter((c) => c.url.includes("/usage/stats?")).map((c) => authHeaderOf(c.headers));
  assert.deepEqual(statsTokens.slice().sort(), ["Bearer " + authA.metadata.accessToken, "Bearer " + authB.metadata.accessToken].sort());
  // A 再读一次：只多一次 /auth/me，今日缓存命中
  const ua2 = await hooks.auth.usage(async () => authA);
  assert.equal(ua2.actions.find((a) => a.id === "today-usage").label, "今日已用 $1.00 · 并发 2");
  assert.equal(env.calls.length, 5);
  assert.equal(env.calls[4].url, OFFICIAL_PANEL + "/auth/me");
});

// ---------------------------------------------------------------- 非官方 baseUrl

test("非官方 baseUrl：不向固定官方站点发送身份、不启用官方签到/按钮，用量端点跟随配置", async (t) => {
  const setNow = pinNow(t);
  assert.equal(_internal.isOfficialBase("https://sapi.nyro.lol"), true);
  assert.equal(_internal.isOfficialBase("https://sapi.nyro.lol/"), true);
  for (const bad of ["http://sapi.nyro.lol", "https://sapi.nyro.lol.evil.example", "https://sapi.nyro.lol@evil.example", "https://sapi.nyro.lol:444", "https://sapi.nyro.lol/path", "https://sapi.nyro.lol/?x=1", "https://custom.example.invalid", "", "not a url"]) {
    assert.equal(_internal.isOfficialBase(bad), false, bad);
  }
  const CUSTOM = "https://custom.example.invalid";
  const env = makeEnv(t, {});
  const hooks = await env.plugin({ magpie: { cardActions: true, checkinActionRequired: true } }, { baseUrl: CUSTOM });
  const auth = makeAuth();
  env.setHandler((url) => {
    assert.ok(url.startsWith(CUSTOM + "/"), "must only call configured origin: " + url);
    assert.equal(url.includes("sapi.nyro.lol"), false);
    if (url === CUSTOM + "/api/v1/auth/me") return jsonResponse(200, { id: 7, email: "u@example.invalid", balance: 9.5, concurrency: 3 });
    if (url.startsWith(CUSTOM + "/api/v1/usage/stats?")) return okJson({ total_actual_cost: 0.4 });
    throw new Error("unexpected " + url);
  });

  const ci = await hooks.auth.checkin(async () => auth);
  assert.equal(ci.outcome, "inactive");
  assert.ok(ci.message.includes("非官方 baseUrl"));
  assert.equal(ci.manual, undefined);
  assert.equal(env.calls.length, 0);

  const open = await hooks.auth.action(async () => auth, {}, { id: "open-checkin-page" });
  assert.equal(open.url, undefined);
  assert.equal(typeof open.message, "string");
  assert.ok(open.message.includes("非官方 baseUrl"));
  assert.equal(env.calls.length, 0);

  const usage = await hooks.auth.usage(async () => auth);
  assert.deepEqual(usage.windows, []);
  assert.equal(usage.balance, "9.50 USD");
  assert.equal(Object.prototype.hasOwnProperty.call(usage, "plan"), false);
  assert.equal(usage.actions.length, 1);
  assert.equal(usage.actions[0].id, "today-usage");
  assert.equal(usage.actions[0].label, "今日已用 $0.40 · 并发 3");
  const detail = await hooks.auth.action(async () => auth, {}, { id: "today-usage" });
  assert.ok(detail.message.includes("$0.40"));
  assert.equal(detail.message.includes(CHECKIN_PAGE_URL), false);
  assert.equal(env.calls.every((c) => c.url.startsWith(CUSTOM + "/")), true);
  assert.equal(env.calls.every((c) => c.method === "GET"), true);

  // 自定义站点遇 CF 挑战：不引导到官方签到页、不采用响应里的外部地址、不报过期
  env.setHandler((url) => {
    assert.ok(url.startsWith(CUSTOM + "/"));
    return cfResponse(403, { header: true, headers: { location: EVIL_URL } });
  });
  const uCf = await hooks.auth.usage(async () => makeAuth({ refreshToken: "" }));
  assert.equal(uCf.signIn, undefined);
  assert.equal(JSON.stringify(uCf).includes("登录已过期"), false);
  assert.equal(JSON.stringify(uCf).includes(EVIL_URL), false);
  assert.equal(JSON.stringify(uCf).includes(CHECKIN_PAGE_URL), false);
  assert.ok(row(uCf, "人工验证").display.includes("你配置的"));
  assert.equal(row(uCf, "人工验证").display.includes("官方"), false);
  assert.equal(uCf.actions.length, 1);
  assert.equal(uCf.actions[0].id, "today-usage");

  // 非官方站点普通用量失败：明细只说明原因并提示刷新，不指向官方验证/签到
  setNow(FIXED_NOW + 60 * 1000);
  env.setHandler((url) => {
    assert.ok(url.startsWith(CUSTOM + "/"));
    if (url === CUSTOM + "/api/v1/auth/me") return jsonResponse(200, { id: 7, email: "u@example.invalid", balance: 9.5, concurrency: 3 });
    if (url.startsWith(CUSTOM + "/api/v1/usage/stats?")) return jsonResponse(503, { message: "down" });
    if (url === CUSTOM + "/api/v1/usage/dashboard/stats") return jsonResponse(503, { message: "down" });
    throw new Error("unexpected " + url);
  });
  const usageFail = await hooks.auth.usage(async () => auth);
  assert.equal(usageFail.actions[0].label, "今日已用 不可用 · 并发 3");
  const detailFail = await hooks.auth.action(async () => auth, {}, { id: "today-usage" });
  for (const part of ["暂不可用", "主接口暂时不可用（HTTP 503）", "备用接口暂时不可用（HTTP 503）", "请稍后刷新卡片重试"]) {
    assert.ok(detailFail.message.includes(part), "missing: " + part);
  }
  for (const bad of ["验证", "签到", "打开签到页", CHECKIN_PAGE_URL, "sapi.nyro.lol"]) {
    assert.equal(detailFail.message.includes(bad), false, "non-official normal failure must not point to verification: " + bad);
  }

  // 非官方站点续期遇真实挑战：只提示本站验证，不指向官方签到页
  env.setHandler((url) => {
    assert.ok(url.startsWith(CUSTOM + "/"));
    if (url === CUSTOM + "/api/v1/auth/refresh") return cfResponse(403, { header: true });
    throw new Error("unexpected " + url);
  });
  const detailChallenge = await hooks.auth.action(async () => makeAuth({ exp: 1000000000 }), {}, { id: "today-usage" });
  assert.ok(detailChallenge.message.includes("验证"));
  for (const bad of ["官方签到页", "打开签到页", CHECKIN_PAGE_URL, "sapi.nyro.lol"]) {
    assert.equal(detailChallenge.message.includes(bad), false, "non-official challenge must not point to official page: " + bad);
  }
});

// ---------------------------------------------------------------- 保留原有功能

test("保留原有登录、模型别名/路由、配置与刷新返回结构", async (t) => {
  pinNow(t);
  const env = makeEnv(t, {});
  const hooks = await env.plugin({ magpie: { cardActions: true, checkinActionRequired: true } });
  assert.equal(hooks.auth.provider, "nyro");
  assert.equal(hooks.auth.refreshLead, 5 * 60 * 1000);
  assert.equal(hooks.provider.id, "nyro");
  assert.equal(hooks.auth.methods[0].type, "api");
  assert.equal(hooks.auth.methods[1].label, "NyroAPI API key");
  assert.equal(typeof hooks.auth.action, "function");
  assert.equal(typeof hooks.auth.usage, "function");
  assert.equal(typeof hooks.auth.checkin, "function");
  assert.equal(typeof hooks.auth.loader, "function");

  const cfg = {};
  await hooks.config(cfg);
  assert.equal(cfg.provider.nyro.name, "NyroAPI");
  assert.equal(cfg.provider.nyro.api, "https://sapi.nyro.lol/v1");
  assert.ok(cfg.provider.nyro.models["Nyro-default-gpt-4o"]);

  const loginCalls = [];
  env.setHandler((url, init) => {
    const method = (init && init.method) || "GET";
    loginCalls.push({ url, method });
    if (url === OFFICIAL_PANEL + "/auth/login") return jsonResponse(200, { data: { access_token: "login-access", refresh_token: "login-refresh", user: { id: 7 } } });
    if (url === OFFICIAL_PANEL + "/auth/me") return jsonResponse(200, { data: { id: 7, email: "u@example.invalid" } });
    if (url.startsWith(OFFICIAL_PANEL + "/keys?")) return jsonResponse(200, { data: { items: [{ id: 11, name: "主力", key: "sk-existing-main", status: "active" }] } });
    if (url === "https://sapi.nyro.lol/v1/models") return jsonResponse(200, { data: [{ id: "gpt-4o" }, { id: "claude-sonnet-4-20250514" }] });
    throw new Error("unexpected " + url);
  });
  const result = await hooks.auth.methods[0].authorize({ email: "u@example.invalid", password: "pw" });
  assert.equal(result.type, "success");
  assert.equal(result.key, "sk-existing-main");
  assert.equal(result.accountId, "u@example.invalid");
  assert.equal(result.metadata.email, "u@example.invalid");
  assert.equal(result.metadata.accessToken, "login-access");
  assert.equal(result.metadata.refreshToken, "login-refresh");
  assert.equal(result.metadata.userId, 7);
  assert.equal(result.metadata.primary, "sk-existing-main");
  assert.deepEqual(result.metadata.keys, [{ id: 11, name: "主力", key: "sk-existing-main", groupId: null }]);
  assert.equal(loginCalls.some((c) => c.method === "POST" && c.url.endsWith("/keys")), false, "must not create a key when one exists");

  const loaderAuth = { key: "sk-existing-main", metadata: { keys: [{ id: 11, name: "主力", key: "sk-existing-main", groupId: null }, { id: 12, name: "备用", key: "sk-backup", groupId: null }] } };
  const loader = await hooks.auth.loader(async () => loaderAuth);
  assert.equal(loader.baseURL, "https://sapi.nyro.lol/v1");
  assert.equal(loader.apiKey, "sk-existing-main");
  env.setHandler((url, init) => {
    assert.equal(url, "https://sapi.nyro.lol/v1/chat/completions");
    return jsonResponse(200, { ok: true, model: JSON.parse(init.body).model, auth: authHeaderOf(init.headers) });
  });
  const resp1 = await loader.fetch("https://sapi.nyro.lol/v1/chat/completions", {
    method: "POST",
    headers: new Headers({ "content-type": "application/json" }),
    body: JSON.stringify({ model: "Nyro-主力-gpt-4o", messages: [] }),
  });
  const data1 = await resp1.json();
  assert.equal(data1.model, "gpt-4o");
  assert.equal(data1.auth, "Bearer sk-existing-main");
  const resp2 = await loader.fetch("https://sapi.nyro.lol/v1/chat/completions", {
    method: "POST",
    headers: new Headers({ "content-type": "application/json" }),
    body: JSON.stringify({ model: "Nyro-备用-gpt-4o", messages: [] }),
  });
  const data2 = await resp2.json();
  assert.equal(data2.model, "gpt-4o");
  assert.equal(data2.auth, "Bearer sk-backup");

  const authWithKeys = makeAuth();
  authWithKeys.metadata.keys = [{ id: 11, name: "主力", key: "sk-existing-main", groupId: null }];
  env.setHandler((url, init) => {
    assert.equal(url, "https://sapi.nyro.lol/v1/models");
    assert.equal(authHeaderOf(init.headers), "Bearer sk-existing-main");
    return jsonResponse(200, { data: [{ id: "gpt-4o" }] });
  });
  const models = await hooks.provider.models({ contexts: {}, models: [] }, { auth: authWithKeys });
  assert.ok(models["Nyro-主力-gpt-4o"]);
  assert.equal(models["Nyro-主力-gpt-4o"].limit.context, 200000);
  assert.equal(models["Nyro-主力-gpt-4o"].limit.output, 32000);
});
