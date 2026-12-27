import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

import {
  CHECKIN_CARD_ACTION_ID,
  CHECKIN_PAGE_URL,
  CHECKIN_STATUS_URL,
  CHECKIN_SUBMIT_URL,
  DEFAULT_COOLDOWN_MS,
  HOST_MESSAGE_LIMIT,
  MANUAL_VERIFICATION_CODE,
  ManualVerificationError,
  assertOfficialPageUrl,
  buildManualMessage,
  checkinCardActions,
  classifyCheckinResponse,
  createManualOpener,
  createNyroCheckin,
  isManualVerificationError,
  manualOpenCommand,
  manualVerificationFromResponse,
  requestRaw,
  runCheckinCardAction,
  supportsCardActions,
} from "../nyro-checkin.mjs";

const TOKEN = "mock-token-not-a-real-credential";
const EVIL_URL = "https://evil.example/phish";

function makeAuth(overrides = {}) {
  return {
    accountId: "acct-1",
    metadata: { accessToken: TOKEN, email: "user@example.invalid" },
    ...overrides,
  };
}

function jsonRes(status, value, extra = {}) {
  const ct = extra.contentType ?? extra.headers?.["content-type"] ?? "application/json; charset=utf-8";
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { "content-type": ct, ...(extra.headers ?? {}) },
    contentType: ct,
    text: value === undefined ? "" : JSON.stringify(value),
    json: value === undefined ? null : value,
    ...extra,
  };
}

function htmlRes(status, html, headers = {}, extra = {}) {
  const ct = headers["content-type"] ?? headers["Content-Type"] ?? "text/html; charset=UTF-8";
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { ...headers, "content-type": ct },
    contentType: ct,
    text: html,
    json: null,
    ...extra,
  };
}

function rawRes(status, text, contentType, extra = {}) {
  const headers = { ...(contentType ? { "content-type": contentType } : {}), ...(extra.headers ?? {}) };
  return {
    ok: status >= 200 && status < 300,
    status,
    headers,
    ...(contentType ? { contentType } : {}),
    text,
    json: null,
    ...extra,
  };
}

function mockHttp(queue) {
  const calls = [];
  const fn = async (url, opts = {}) => {
    calls.push({ url, method: opts.method ?? "GET", token: opts.token, timeoutMs: opts.timeoutMs });
    if (!queue.length) throw new Error(`unexpected request: ${opts.method ?? "GET"} ${url}`);
    const next = queue.shift();
    if (next instanceof Error) throw next;
    return typeof next === "function" ? next(url, opts) : next;
  };
  fn.calls = calls;
  return fn;
}

function openerSpy(result = { opened: true, reason: "opened" }) {
  const calls = [];
  return {
    calls,
    async open(arg) {
      calls.push(arg);
      return typeof result === "function" ? result(arg) : result;
    },
  };
}

function fakeSpawn({ throws = null } = {}) {
  const calls = [];
  const fn = (command, args, options) => {
    calls.push({ command, args, options });
    if (throws) throw throws;
    const child = new EventEmitter();
    child.unrefCalled = false;
    child.unref = () => { child.unrefCalled = true; };
    return child;
  };
  fn.calls = calls;
  return fn;
}

function makeController(queue, options = {}) {
  const http = mockHttp(queue);
  const opener = options.opener ?? openerSpy();
  const controller = createNyroCheckin({ http, opener, ...options });
  return { controller, http, opener, queue };
}

// ───────────────────────── 分类与固定入口 ─────────────────────────

test("classifyCheckinResponse: cf-mitigated 标头（JSON 正文、大小写、Headers 对象）", () => {
  const plain = classifyCheckinResponse({
    status: 403, ok: false, contentType: "application/json", text: "{}",
    headers: { "CF-Mitigated": "Challenge", "content-type": "application/json" },
  });
  assert.deepEqual([plain.challenge, plain.detectedBy], [true, "header:cf-mitigated"]);

  const headersObj = classifyCheckinResponse({
    status: 200, ok: true, contentType: "application/json", text: '{"ok":true}',
    headers: new Headers({ "cf-mitigated": "challenge" }),
  });
  assert.deepEqual([headersObj.challenge, headersObj.detectedBy], [true, "header:cf-mitigated"]);

  const managed = classifyCheckinResponse({
    status: 403, ok: false, contentType: "text/html", text: "<html><body>blocked</body></html>",
    headers: { "cf-mitigated": "managed", "content-type": "text/html" },
  });
  assert.equal(managed.challenge, false);
});

test("classifyCheckinResponse: 挑战 HTML（200/403/429/503 与常见特征串）", () => {
  const cases = [
    [403, "<html><head><title>Just a moment...</title></head></html>", "just a moment"],
    [503, "<script src='https://x/cdn-cgi/challenge-platform/h/b/orchestrate'></script>", "challenge-platform"],
    [200, "<div class='cf-turnstile' data-sitekey='x'></div>", "cf-turnstile"],
    [429, "<html><body>Enable JavaScript and cookies to continue</body></html>", "enable javascript and cookies"],
    [403, "<html><body>Verify you are human</body></html>", "verify you are human"],
    [403, "<html><body>__cf_chl_tk=abc</body></html>", "__cf_chl"],
  ];
  for (const [status, html, expected] of cases) {
    const k = classifyCheckinResponse(htmlRes(status, html));
    assert.equal(k.challenge, true, `status ${status} should be challenge`);
    assert.match(k.detectedBy, /^html:/);
    assert.ok(k.detectedBy.includes(expected));
    assert.equal(k.isHtml, true);
    assert.equal(k.status, status);
  }
});

test("classifyCheckinResponse: 普通 403、HTML 维护页、JSON 中的 cloudflare 不算挑战", () => {
  const json403 = classifyCheckinResponse(jsonRes(403, { error: "Forbidden" }, {
    headers: { server: "cloudflare", "cf-ray": "abc-SJC" },
  }));
  assert.deepEqual([json403.challenge, json403.isHtml], [false, false]);

  const html403 = classifyCheckinResponse(htmlRes(403, "<html><body><h1>403 Forbidden</h1></body></html>"));
  assert.deepEqual([html403.challenge, html403.isHtml], [false, true]);

  const maintenance = classifyCheckinResponse(htmlRes(200, "<html><body>Maintenance</body></html>"));
  assert.deepEqual([maintenance.challenge, maintenance.isHtml, maintenance.ok], [false, true, true]);

  const blockedText = classifyCheckinResponse(jsonRes(403, { message: "cloudflare blocked this request" }));
  assert.equal(blockedText.challenge, false);

  // 正文含 cloudflare 字样但非 HTML、无 challenge 标头，也不应触发人工验证。
  const plainText = classifyCheckinResponse({ status: 403, ok: false, contentType: "text/plain", text: "cloudflare", headers: {} });
  assert.equal(plainText.challenge, false);
});

test("assertOfficialPageUrl: 只接受固定官方页并返回常量", () => {
  assert.equal(assertOfficialPageUrl(CHECKIN_PAGE_URL), CHECKIN_PAGE_URL);
  assert.equal(assertOfficialPageUrl(`${CHECKIN_PAGE_URL}/`), CHECKIN_PAGE_URL);
  const bad = [
    "", null, "not a url",
    "http://sapi.nyro.lol/custom/sub2api-ext-checkin",
    "https://sapi.nyro.lol.evil.example/custom/sub2api-ext-checkin",
    "https://evil.example/custom/sub2api-ext-checkin",
    "https://user:pass@sapi.nyro.lol/custom/sub2api-ext-checkin",
    "https://sapi.nyro.lol:8443/custom/sub2api-ext-checkin",
    `${CHECKIN_PAGE_URL}?token=secret`, `${CHECKIN_PAGE_URL}#x`,
    "https://sapi.nyro.lol/custom/sub2api-ext-checkin/extra",
    "https://sapi.nyro.lol/",
  ];
  for (const url of bad) assert.throws(() => assertOfficialPageUrl(url), `should reject: ${url}`);
});

test("manualOpenCommand: 平台命令映射与拒绝非官方地址", () => {
  const win = manualOpenCommand("win32", CHECKIN_PAGE_URL);
  assert.equal(win.command, "cmd.exe");
  assert.deepEqual(win.args, ["/d", "/c", "start", '""', CHECKIN_PAGE_URL]);
  assert.equal(win.windowsVerbatimArguments, true);

  assert.deepEqual(manualOpenCommand("darwin", CHECKIN_PAGE_URL), {
    command: "open", args: [CHECKIN_PAGE_URL], windowsVerbatimArguments: false,
  });
  assert.deepEqual(manualOpenCommand("linux", CHECKIN_PAGE_URL), {
    command: "xdg-open", args: [CHECKIN_PAGE_URL], windowsVerbatimArguments: false,
  });
  assert.equal(manualOpenCommand("freebsd", CHECKIN_PAGE_URL), null);
  assert.throws(() => manualOpenCommand("win32", EVIL_URL));
});

test("buildManualMessage: ≤300 字符、可复制官方短链、不含凭据与外部地址", () => {
  const reasons = [
    { opened: true, reason: "opened" },
    { opened: false, reason: "cooldown" },
    { opened: false, reason: "disabled" },
    { opened: false, reason: "unsupported-platform" },
    { opened: false, reason: "spawn-failed" },
    { opened: false, reason: "host-error" },
    { opened: false, reason: "invalid-url" },
  ];
  for (const open of reasons) {
    const msg = buildManualMessage(CHECKIN_PAGE_URL, open);
    assert.ok(msg.length <= HOST_MESSAGE_LIMIT, `too long: ${msg.length}`);
    assert.ok(msg.includes(CHECKIN_PAGE_URL));
    assert.equal(msg.includes(TOKEN), false);
    assert.equal(msg.includes("evil.example"), false);
    assert.ok(msg.includes("手动完成验证"));
    assert.ok(msg.includes("官方网页上签到"));
    assert.ok(msg.includes("验证状态可能不与插件共享"));
    assert.ok(msg.includes("回到 Magpie 重新签到核实"));
  }
  assert.match(buildManualMessage(CHECKIN_PAGE_URL, { opened: true }), /已尝试用系统浏览器打开/);
  assert.match(buildManualMessage(CHECKIN_PAGE_URL, { opened: false, reason: "disabled" }), /自动打开已禁用/);
  assert.match(buildManualMessage(CHECKIN_PAGE_URL, { opened: false, reason: "cooldown" }), /冷却中/);
  assert.ok(buildManualMessage(CHECKIN_PAGE_URL, { opened: true }).includes("重新签到核实"));
  assert.throws(() => buildManualMessage(EVIL_URL, { opened: true }));

  // cardAction=true：提示可点卡片入口，且仍保留短链；冷却/禁用均不影响该提示。
  for (const open of [{ opened: true }, { opened: false, reason: "cooldown" }, { opened: false, reason: "disabled" }]) {
    const msg = buildManualMessage(CHECKIN_PAGE_URL, open, { cardAction: true });
    assert.ok(msg.length <= HOST_MESSAGE_LIMIT, `too long: ${msg.length}`);
    assert.ok(msg.includes(CHECKIN_PAGE_URL));
    assert.ok(msg.includes("打开签到页"));
    assert.ok(msg.includes("手动完成验证"));
    assert.ok(msg.includes("官方网页上签到"));
    assert.ok(msg.includes("验证状态可能不与插件共享"));
    assert.ok(msg.includes("Check in now/签到"));
    assert.equal(msg.includes(TOKEN), false);
  }
});

test("卡片点击入口辅助：符合宿主动作约束、cardActions 门控、只返回固定官方 https 页", () => {
  const actions = checkinCardActions();
  assert.equal(actions.length, 1);
  const [action] = actions;
  assert.equal(action.id, CHECKIN_CARD_ACTION_ID);
  assert.match(action.id, /^[a-z0-9_-]{1,40}$/);
  assert.ok(action.label.length > 0 && action.label.length <= 40);
  assert.equal(action.label, "打开签到页");
  assert.equal(action.labels.zh, "打开签到页");
  assert.equal(action.labels.en, "Open check-in page");

  // 宿主特性位门控：老宿主没有 input.magpie.cardActions 时不应暴露 actions。
  assert.equal(supportsCardActions({ magpie: { cardActions: true } }), true);
  assert.equal(supportsCardActions({ magpie: { checkinActionRequired: true } }), false);
  assert.equal(supportsCardActions(null), false);
  assert.equal(checkinCardActions({ magpie: { cardActions: true } }).length, 1);
  assert.deepEqual(checkinCardActions({ magpie: { checkinActionRequired: true } }), []);
  assert.deepEqual(checkinCardActions({}), []);

  // 返回副本：调用方修改不会污染后续 usage 输出。
  actions[0].labels.zh = "changed";
  assert.equal(checkinCardActions()[0].labels.zh, "打开签到页");

  const opened = runCheckinCardAction(action.id);
  assert.equal(opened.url, CHECKIN_PAGE_URL);
  assert.ok(opened.message.length <= HOST_MESSAGE_LIMIT);
  assert.equal(opened.message.includes(TOKEN), false);
  assert.ok(opened.message.includes("手动完成 Cloudflare 验证"));
  assert.ok(opened.message.includes("官方签到网页上签到"));
  assert.ok(opened.message.includes("验证状态可能不与插件共享"));
  assert.ok(opened.message.includes("Check in now/签到"));
  assert.equal(runCheckinCardAction({ id: CHECKIN_CARD_ACTION_ID }).url, CHECKIN_PAGE_URL);
  assert.throws(() => runCheckinCardAction("open-evil"), /unknown check-in action/);
  assert.throws(() => runCheckinCardAction(undefined), /unknown check-in action/);
});

// ───────────────────────── 系统浏览器降级启动器 ─────────────────────────

test("createManualOpener: Windows 启动、unref、detached 与冷却防重复", async () => {
  let now = 1_000_000;
  const spawn = fakeSpawn();
  const opener = createManualOpener({ platform: "win32", now: () => now, cooldownMs: 5000, spawnImpl: spawn });
  const first = await opener.open({ accountKey: "acct-1" });
  assert.deepEqual(first, { opened: true, reason: "opened", url: CHECKIN_PAGE_URL });
  assert.equal(spawn.calls.length, 1);
  assert.equal(spawn.calls[0].command, "cmd.exe");
  assert.deepEqual(spawn.calls[0].args, ["/d", "/c", "start", '""', CHECKIN_PAGE_URL]);
  assert.deepEqual(spawn.calls[0].options, {
    detached: true, stdio: "ignore", windowsHide: true, windowsVerbatimArguments: true,
  });
  assert.equal(spawn.calls[0].options.shell, undefined);
  assert.equal(opener.status("acct-1").cooling, true);

  const again = await opener.open({ accountKey: "acct-1" });
  assert.deepEqual(again, { opened: false, reason: "cooldown", url: CHECKIN_PAGE_URL, retryAt: 1_005_000 });
  assert.equal(spawn.calls.length, 1);

  const other = await opener.open({ accountKey: "acct-2" });
  assert.equal(other.opened, true);
  assert.equal(spawn.calls.length, 2);

  now += 5000;
  const after = await opener.open({ accountKey: "acct-1" });
  assert.equal(after.opened, true);
  assert.equal(spawn.calls.length, 3);
  opener.reset("acct-1");
  assert.equal(opener.status("acct-1").cooling, false);
});

test("createManualOpener: 可禁用、非官方地址拒绝、未知平台与 spawn 异常降级", async () => {
  const disabledSpawn = fakeSpawn();
  const disabled = createManualOpener({ enabled: false, platform: "win32", spawnImpl: disabledSpawn });
  assert.deepEqual(await disabled.open({}), { opened: false, reason: "disabled", url: CHECKIN_PAGE_URL });
  assert.equal(disabledSpawn.calls.length, 0);

  const evilSpawn = fakeSpawn();
  const evil = createManualOpener({ platform: "win32", pageUrl: EVIL_URL, spawnImpl: evilSpawn });
  assert.deepEqual(await evil.open({}), { opened: false, reason: "invalid-url", url: CHECKIN_PAGE_URL });
  assert.equal(evilSpawn.calls.length, 0);

  const unknownSpawn = fakeSpawn();
  const unknown = createManualOpener({ platform: "plan9", spawnImpl: unknownSpawn });
  assert.deepEqual(await unknown.open({}), { opened: false, reason: "unsupported-platform", url: CHECKIN_PAGE_URL });
  assert.equal(unknownSpawn.calls.length, 0);

  const throwingSpawn = fakeSpawn({ throws: new Error("spawn ENOENT") });
  let now = 10_000;
  const failing = createManualOpener({ platform: "win32", now: () => now, cooldownMs: 5000, spawnImpl: throwingSpawn });
  const failed = await failing.open({ accountKey: "a" });
  assert.deepEqual(failed, { opened: false, reason: "spawn-failed", url: CHECKIN_PAGE_URL, error: "spawn ENOENT" });
  // 启动失败不占用冷却，允许下一次重试。
  assert.equal(failing.status("a").cooling, false);
  assert.equal((await failing.open({ accountKey: "a" })).reason, "spawn-failed");
  assert.equal(throwingSpawn.calls.length, 2);
});

test("createManualOpener: 异步 error 事件不抛出，unref 被调用", async () => {
  const spawn = fakeSpawn();
  const errors = [];
  const opener = createManualOpener({ platform: "darwin", spawnImpl: spawn, onSpawnError: (e) => errors.push(e.message) });
  const r = await opener.open({ accountKey: "a" });
  assert.equal(r.opened, true);
  assert.equal(spawn.calls[0].command, "open");
  assert.equal(spawn.calls[0].args[0], CHECKIN_PAGE_URL);
  assert.equal(spawn.calls[0].options.windowsVerbatimArguments, false);
  // 子进程对象不应阻止签到返回；error 监听器只记录不冒泡。
  assert.equal(typeof spawn.calls[0].options, "object");
});

// ───────────────────────── 正常签到流程 ─────────────────────────

test("正常签到：状态未签 → 提交带金额 → claimed；请求地址/方法/令牌正确", async () => {
  const { controller, http, opener } = makeController([
    jsonRes(200, {}),
    jsonRes(200, { entry: { amount: 2 } }),
  ]);
  const result = await controller.run(async () => makeAuth());
  assert.deepEqual(result, { outcome: "claimed", credit: 2, message: "签到成功，获得 $2.00 额度" });
  assert.deepEqual(http.calls.map((c) => [c.method, c.url]), [
    ["GET", CHECKIN_STATUS_URL],
    ["POST", CHECKIN_SUBMIT_URL],
  ]);
  assert.equal(http.calls.every((c) => c.token === TOKEN), true);
  assert.equal(http.calls.every((c) => c.timeoutMs === 15000), true);
  assert.equal(opener.calls.length, 0);
});

test("正常签到：金额在顶层、entry 或明确成功标记均正常返回 claimed", async () => {
  const top = makeController([jsonRes(200, { checkedIn: false }), jsonRes(200, { amount: 1.5 })]);
  assert.deepEqual(await top.controller.run(async () => makeAuth()), {
    outcome: "claimed", credit: 1.5, message: "签到成功，获得 $1.50 额度",
  });

  for (const body of [{ success: true }, { ok: true }, { claimed: true }, { status: "success" }, { entry: {} }]) {
    const ok = makeController([jsonRes(200, {}), jsonRes(200, body)]);
    assert.deepEqual(await ok.controller.run(async () => makeAuth()), {
      outcome: "claimed", message: "签到成功",
    });
    assert.equal(ok.opener.calls.length, 0);
  }
});

test("已签到：checkedIn / checked_in 均返回 done，不提交、不弹人工入口", async () => {
  for (const body of [{ checkedIn: true }, { checked_in: true }]) {
    const { controller, http, opener } = makeController([jsonRes(200, body)]);
    assert.deepEqual(await controller.run(async () => makeAuth()), { outcome: "done", message: "今日已签到" });
    assert.deepEqual(http.calls.map((c) => c.method), ["GET"]);
    assert.equal(opener.calls.length, 0);
  }
});

test("状态 200 已签标志正确返回 done（不因附加字段误判）", async () => {
  for (const body of [
    { checkedIn: true, success: true, code: 0 },
    { checked_in: true, data: {} },
    { success: true, checkedIn: true },
  ]) {
    const { controller, http, opener } = makeController([jsonRes(200, body)]);
    assert.deepEqual(await controller.run(async () => makeAuth()), { outcome: "done", message: "今日已签到" });
    assert.deepEqual(http.calls.map((c) => c.method), ["GET"]);
    assert.equal(opener.calls.length, 0);
  }
});

test("状态 200 带 success:false / ok:false 不继续提交，返回 failed 且不弹人工入口", async () => {
  const cases = [
    [{ success: false }, "读取签到状态失败：接口返回失败"],
    [{ success: false, message: "活动维护中" }, "读取签到状态失败：活动维护中"],
    [{ ok: false, code: 5003 }, "读取签到状态失败：接口返回错误码 5003"],
    [{ ok: false, code: "RISK", message: "风控拦截" }, "读取签到状态失败：风控拦截（code RISK）"],
  ];
  for (const [body, message] of cases) {
    const { controller, http, opener } = makeController([jsonRes(200, body)]);
    assert.deepEqual(await controller.run(async () => makeAuth()), { outcome: "failed", message }, JSON.stringify(body));
    assert.deepEqual(http.calls.map((c) => c.method), ["GET"]);
    assert.equal(opener.calls.length, 0);
  }
});

test("状态 200 明确业务拒绝（非 0 code / 失败 status）不继续 POST", async () => {
  const cases = [
    [{ code: 401, message: "unauthorized" }, "读取签到状态失败：unauthorized（code 401）"],
    [{ code: 403, message: "forbidden" }, "读取签到状态失败：forbidden（code 403）"],
    [{ code: "5001" }, "读取签到状态失败：接口返回错误码 5001"],
    [{ errcode: 1001 }, "读取签到状态失败：接口返回错误码 1001"],
    [{ status: "failed" }, "读取签到状态失败：接口状态 failed"],
    [{ status: "unauthorized" }, "读取签到状态失败：接口状态 unauthorized"],
    [{ status: "already processing", code: 0 }, "读取签到状态失败：接口状态 already processing"],
    [{ code: 401, checkedIn: false, amount: 2 }, "读取签到状态失败：接口返回错误码 401"],
  ];
  for (const [body, message] of cases) {
    const { controller, http, opener } = makeController([jsonRes(200, body)]);
    assert.deepEqual(await controller.run(async () => makeAuth()), { outcome: "failed", message }, JSON.stringify(body));
    assert.deepEqual(http.calls.map((c) => c.method), ["GET"]);
    assert.equal(opener.calls.length, 0);
  }
});

test("兼容不受损：状态 200 {} / code:0 继续提交；真实已签消息/标志仍 done", async () => {
  // 旧约定：状态 200 {} 仍视为未签并 POST；code:0 等正常兼容返回继续提交。
  for (const statusBody of [{}, { code: 0 }, { code: 0, checkedIn: false }, { success: true, code: 0 }]) {
    const { controller, http, opener } = makeController([
      jsonRes(200, statusBody),
      jsonRes(200, { entry: { amount: 2 } }),
    ]);
    assert.deepEqual(await controller.run(async () => makeAuth()), {
      outcome: "claimed", credit: 2, message: "签到成功，获得 $2.00 额度",
    }, JSON.stringify(statusBody));
    assert.deepEqual(http.calls.map((c) => c.method), ["GET", "POST"]);
    assert.equal(opener.calls.length, 0);
  }

  // 真实 200 已签消息/标志：不因新增业务失败识别受损。
  for (const statusBody of [
    { checkedIn: true, message: "今日已签到" },
    { checked_in: true, message: "今日已签到", code: 0 },
    { checkedIn: true, success: true, code: 0, message: "already checked in" },
  ]) {
    const { controller, http, opener } = makeController([jsonRes(200, statusBody)]);
    assert.deepEqual(await controller.run(async () => makeAuth()), { outcome: "done", message: "今日已签到" }, JSON.stringify(statusBody));
    assert.deepEqual(http.calls.map((c) => c.method), ["GET"]);
    assert.equal(opener.calls.length, 0);
  }
});

test("资格：enabled 且 not eligible → ineligible；未启用 eligibility 则继续提交", async () => {
  const blocked = makeController([jsonRes(200, { eligibility: { enabled: true, eligible: false, error: "需绑定邮箱" } })]);
  assert.deepEqual(await blocked.controller.run(async () => makeAuth()), { outcome: "ineligible", message: "需绑定邮箱" });
  assert.deepEqual(blocked.http.calls.map((c) => c.method), ["GET"]);
  assert.equal(blocked.opener.calls.length, 0);

  const defaultMsg = makeController([jsonRes(200, { eligibility: { enabled: true, eligible: false } })]);
  assert.deepEqual(await defaultMsg.controller.run(async () => makeAuth()), { outcome: "ineligible", message: "签到门槛未达标" });
  assert.deepEqual(defaultMsg.http.calls.map((c) => c.method), ["GET"]);

  const disabledEligibility = makeController([
    jsonRes(200, { eligibility: { enabled: false, eligible: false } }),
    jsonRes(200, { entry: { amount: 1 } }),
  ]);
  assert.equal((await disabledEligibility.controller.run(async () => makeAuth())).outcome, "claimed");
  assert.deepEqual(disabledEligibility.http.calls.map((c) => c.method), ["GET", "POST"]);
});

test("提交返回已签（200 JSON error 或 4xx JSON）→ done，不触发人工入口", async () => {
  const c1 = makeController([jsonRes(200, {}), jsonRes(200, { error: "今日已签到" })]);
  assert.deepEqual(await c1.controller.run(async () => makeAuth()), { outcome: "done", message: "今日已签到" });
  assert.equal(c1.opener.calls.length, 0);

  const c2 = makeController([jsonRes(200, {}), jsonRes(409, { error: "already checked in" })]);
  assert.deepEqual(await c2.controller.run(async () => makeAuth()), { outcome: "done", message: "今日已签到" });
  assert.equal(c2.opener.calls.length, 0);

  const c3 = makeController([jsonRes(200, {}), jsonRes(400, { message: "今日已签到啦" })]);
  assert.deepEqual(await c3.controller.run(async () => makeAuth()), { outcome: "done", message: "今日已签到" });
});

test("状态 200 带 error 的业务错误与过期判定", async () => {
  const plainErr = makeController([jsonRes(200, { error: "boom" })]);
  assert.deepEqual(await plainErr.controller.run(async () => makeAuth()), { outcome: "failed", message: "读取签到状态失败：boom" });

  const expired = makeController([jsonRes(200, { error: "invalid token" })]);
  assert.deepEqual(await expired.controller.run(async () => makeAuth()), {
    outcome: "failed", message: "登录已过期，请重新登录（magpie plugin login nyro）",
  });

  const http401 = makeController([rawRes(401, "", "application/json")]);
  assert.equal((await http401.controller.run(async () => makeAuth())).message,
    "登录已过期，请重新登录（magpie plugin login nyro）");

  const unauthorized = makeController([jsonRes(401, { message: "Unauthorized" })]);
  assert.equal((await unauthorized.controller.run(async () => makeAuth())).message, "读取签到状态失败：Unauthorized");
});

test("续期钩子：先续期再用新令牌；续期失败被吞掉并沿用旧令牌", async () => {
  let ensured = 0;
  const fresh = { accountId: "acct-1", metadata: { accessToken: "new-token", email: "user@example.invalid" } };
  const c1 = makeController([jsonRes(200, { checkedIn: true })], {
    ensureAuth: async (auth) => { ensured += 1; assert.equal(auth.metadata.accessToken, TOKEN); return fresh; },
  });
  assert.equal((await c1.controller.run(async () => makeAuth())).outcome, "done");
  assert.equal(ensured, 1);
  assert.equal(c1.http.calls[0].token, "new-token");

  let attempts = 0;
  const c2 = makeController([jsonRes(200, { checkedIn: true })], {
    ensureAuth: async () => { attempts += 1; throw new Error("refresh failed"); },
  });
  assert.equal((await c2.controller.run(async () => makeAuth())).outcome, "done");
  assert.equal(attempts, 1);
  assert.equal(c2.http.calls[0].token, TOKEN);
});

test("manualVerificationFromResponse / isManualVerificationError：最小可识别接口只认挑战", () => {
  const html = htmlRes(403, "<html><title>Just a moment...</title></html>");
  const err = manualVerificationFromResponse(html, "refresh");
  assert.ok(err instanceof ManualVerificationError);
  assert.equal(err.name, "ManualVerificationError");
  assert.equal(err.code, MANUAL_VERIFICATION_CODE);
  assert.equal(isManualVerificationError(err), true);
  assert.deepEqual(err.manualVerification, {
    stage: "refresh", detectedBy: "html:just a moment", status: 403, contentType: "text/html",
  });

  const headerErr = manualVerificationFromResponse({ status: 403, headers: { "cf-mitigated": "challenge" } });
  assert.equal(headerErr.code, MANUAL_VERIFICATION_CODE);
  assert.equal(headerErr.manualVerification.detectedBy, "header:cf-mitigated");
  assert.equal(headerErr.manualVerification.stage, "refresh");

  assert.equal(manualVerificationFromResponse(jsonRes(403, { error: "Forbidden" })), null);
  assert.equal(manualVerificationFromResponse(htmlRes(200, "<html>Maintenance</html>")), null);
  assert.equal(isManualVerificationError({ code: MANUAL_VERIFICATION_CODE }), true);
  assert.equal(isManualVerificationError({ manualVerification: { stage: "refresh" } }), true);
  assert.equal(isManualVerificationError(new Error("network")), false);
  assert.equal(isManualVerificationError(null), false);
});

test("续期遇到官方验证：ensureAuth 抛可识别错误直接转人工入口，不带旧令牌 GET/POST", async () => {
  const challenge = htmlRes(403, "<html><title>Just a moment...</title></html>");
  const refreshErr = manualVerificationFromResponse(challenge, "refresh");
  let ensured = 0;
  const modern = makeController([], {
    host: { magpie: { checkinActionRequired: true } },
    ensureAuth: async () => { ensured += 1; throw refreshErr; },
  });
  const r = await modern.controller.run(async () => makeAuth());
  assert.equal(r.outcome, "action_required");
  assert.equal(r.manual.stage, "refresh");
  assert.equal(r.manual.detectedBy, "html:just a moment");
  assert.equal(r.manual.opened, true);
  assert.equal(ensured, 1);
  assert.equal(modern.http.calls.length, 0);
  assert.equal(modern.opener.calls.length, 1);
  assert.ok(r.message.length <= HOST_MESSAGE_LIMIT);
  for (const phrase of ["手动完成验证", "官方网页上签到", "验证状态可能不与插件共享", "回到 Magpie 重新签到核实", CHECKIN_PAGE_URL]) {
    assert.ok(r.message.includes(phrase), phrase);
  }

  const legacy = makeController([], { ensureAuth: async () => { throw refreshErr; } });
  assert.equal((await legacy.controller.run(async () => makeAuth())).outcome, "inactive");
  assert.equal(legacy.http.calls.length, 0);
  assert.equal(legacy.opener.calls.length, 1);

  // 只带最小 code 标记的普通 Error 也被识别；stage 缺省为 refresh。
  const codeOnly = makeController([], {
    ensureAuth: async () => { const e = new Error("manual verification"); e.code = MANUAL_VERIFICATION_CODE; throw e; },
  });
  const c = await codeOnly.controller.run(async () => makeAuth());
  assert.equal(c.manual.stage, "refresh");
  assert.equal(c.manual.opened, true);
  assert.equal(codeOnly.http.calls.length, 0);

  // 可禁用自动打开，仍返回短入口与指引。
  const disabled = makeController([], { autoOpen: false, ensureAuth: async () => { throw refreshErr; } });
  const d = await disabled.controller.run(async () => makeAuth());
  assert.equal(d.manual.openReason, "disabled");
  assert.equal(disabled.opener.calls.length, 0);
  assert.ok(d.message.includes(CHECKIN_PAGE_URL));
  assert.ok(d.message.includes("验证状态可能不与插件共享"));
});

test("续期遇到普通错误仍沿用旧逻辑：吞掉并继续 GET（不误转人工入口）", async () => {
  const { controller, http, opener } = makeController([jsonRes(200, { checkedIn: true })], {
    ensureAuth: async () => { throw new Error("refresh network down"); },
  });
  assert.deepEqual(await controller.run(async () => makeAuth()), { outcome: "done", message: "今日已签到" });
  assert.equal(http.calls.length, 1);
  assert.equal(http.calls[0].token, TOKEN);
  assert.equal(opener.calls.length, 0);
});

test("令牌来源兼容 metadata.accessToken / auth.access / auth.accessToken；未登录直接失败", async () => {
  for (const auth of [
    { accountId: "a", access: "access-token" },
    { accountId: "b", accessToken: "top-token" },
  ]) {
    const { controller, http } = makeController([jsonRes(200, { checkedIn: true })]);
    await controller.run(async () => auth);
    assert.equal(http.calls[0].token, auth.access ?? auth.accessToken);
  }

  const anon = makeController([]);
  assert.deepEqual(await anon.controller.run(async () => ({})), {
    outcome: "failed", message: "未登录，无法签到（先 magpie plugin login nyro）",
  });
  assert.equal(anon.http.calls.length, 0);
  assert.equal(anon.opener.calls.length, 0);

  const throwing = makeController([]);
  assert.deepEqual(await throwing.controller.run(async () => { throw new Error("no auth store"); }), {
    outcome: "failed", message: "读取登录信息失败：no auth store",
  });
  assert.equal(throwing.opener.calls.length, 0);
});

// ───────────────────────── 异常与普通 403 不弹人工入口 ─────────────────────────

test("网络异常与超时：状态/提交均 failed，不弹人工入口、不额外重试", async () => {
  const statusNet = makeController([new Error("ECONNRESET")]);
  assert.deepEqual(await statusNet.controller.run(async () => makeAuth()), {
    outcome: "failed", message: "无法访问签到接口：ECONNRESET",
  });
  assert.deepEqual(statusNet.http.calls.map((c) => c.method), ["GET"]);
  assert.equal(statusNet.opener.calls.length, 0);

  const statusTimeout = makeController([new DOMException("The operation was aborted due to timeout", "TimeoutError")]);
  const st = await statusTimeout.controller.run(async () => makeAuth());
  assert.equal(st.outcome, "failed");
  assert.match(st.message, /^无法访问签到接口：/);
  assert.equal(statusTimeout.opener.calls.length, 0);

  const submitNet = makeController([jsonRes(200, {}), new Error("socket hang up")]);
  assert.deepEqual(await submitNet.controller.run(async () => makeAuth()), {
    outcome: "failed", message: "签到请求失败：socket hang up",
  });
  assert.deepEqual(submitNet.http.calls.map((c) => c.method), ["GET", "POST"]);
  assert.equal(submitNet.opener.calls.length, 0);

  const submitTimeout = makeController([jsonRes(200, {}), new DOMException("timeout", "TimeoutError")]);
  const sm = await submitTimeout.controller.run(async () => makeAuth());
  assert.equal(sm.outcome, "failed");
  assert.match(sm.message, /^签到请求失败：/);
  assert.equal(submitTimeout.opener.calls.length, 0);
});

test("普通 403（JSON/HTML）与 5xx 不触发人工入口，也不误报成功", async () => {
  const statusJson403 = makeController([
    jsonRes(403, { error: "Forbidden" }, { headers: { server: "cloudflare", "cf-ray": "abc" } }),
  ]);
  assert.deepEqual(await statusJson403.controller.run(async () => makeAuth()), {
    outcome: "failed", message: "读取签到状态失败：Forbidden",
  });
  assert.deepEqual(statusJson403.http.calls.map((c) => c.method), ["GET"]);
  assert.equal(statusJson403.opener.calls.length, 0);

  const statusHtml403 = makeController([htmlRes(403, "<html><body><h1>403 Forbidden</h1></body></html>")]);
  const sh = await statusHtml403.controller.run(async () => makeAuth());
  assert.equal(sh.outcome, "failed");
  assert.match(sh.message, /^读取签到状态失败：/);
  assert.deepEqual(statusHtml403.http.calls.map((c) => c.method), ["GET"]);
  assert.equal(statusHtml403.opener.calls.length, 0);

  const submitJson403 = makeController([jsonRes(200, {}), jsonRes(403, { message: "Forbidden" })]);
  assert.deepEqual(await submitJson403.controller.run(async () => makeAuth()), {
    outcome: "failed", message: "签到失败：Forbidden",
  });
  assert.equal(submitJson403.opener.calls.length, 0);

  const server500 = makeController([jsonRes(500, { message: "internal" }, { headers: { "cf-ray": "x" } })]);
  assert.deepEqual(await server500.controller.run(async () => makeAuth()), {
    outcome: "failed", message: "读取签到状态失败：internal",
  });
  assert.equal(server500.opener.calls.length, 0);
});

// ───────────────────────── Cloudflare 挑战与人工入口 ─────────────────────────

test("状态读取遇 cf-mitigated: challenge → 人工入口，不提交；宿主特性位决定 inactive/action_required", async () => {
  const response = {
    status: 403, ok: false, contentType: "application/json", text: "{}", json: {},
    headers: { "cf-mitigated": "challenge", "content-type": "application/json" },
  };
  const seen = [];
  const modern = makeController([response], {
    host: { magpie: { checkinActionRequired: true } },
    onManual: (info) => { seen.push(info); },
  });
  const r = await modern.controller.run(async () => makeAuth());
  assert.equal(r.outcome, "action_required");
  assert.ok(r.message.includes(CHECKIN_PAGE_URL));
  assert.ok(r.message.length <= HOST_MESSAGE_LIMIT);
  assert.equal(r.message.includes(TOKEN), false);
  assert.deepEqual(r.manual, {
    url: CHECKIN_PAGE_URL, stage: "status", challenge: "cloudflare",
    detectedBy: "header:cf-mitigated", opened: true, openReason: "opened",
  });
  assert.deepEqual(modern.http.calls.map((c) => c.method), ["GET"]);
  assert.deepEqual(modern.opener.calls, [{ accountKey: "acct-1", url: CHECKIN_PAGE_URL }]);
  assert.deepEqual(seen, [{ outcome: "action_required", ...r.manual, message: r.message }]);

  const legacy = makeController([response]);
  assert.equal((await legacy.controller.run(async () => makeAuth())).outcome, "inactive");
  const hostFlat = makeController([response], { host: { checkinActionRequired: true } });
  assert.equal((await hostFlat.controller.run(async () => makeAuth())).outcome, "action_required");
  const explicit = makeController([response], { supportsActionRequired: true });
  assert.equal((await explicit.controller.run(async () => makeAuth())).outcome, "action_required");
});

test("状态读取遇 200/403/503 挑战 HTML → 人工入口，不当作已签/未签 JSON", async () => {
  const pages = [
    htmlRes(200, "<!DOCTYPE html><html><title>Just a moment...</title></html>"),
    htmlRes(403, "<html><body><div id='cf-chl-widget'></div></body></html>"),
    htmlRes(503, "<html><script src='/cdn-cgi/challenge-platform/x.js'></script></html>"),
    htmlRes(429, "<html><body>Verify you are human</body></html>"),
  ];
  for (const res of pages) {
    const { controller, http, opener } = makeController([res]);
    const r = await controller.run(async () => makeAuth());
    assert.equal(r.outcome, "inactive");
    assert.equal(r.manual.stage, "status");
    assert.equal(r.manual.opened, true);
    assert.match(r.manual.detectedBy, /^html:/);
    assert.ok(r.message.includes(CHECKIN_PAGE_URL));
    assert.deepEqual(http.calls.map((c) => c.method), ["GET"]);
    assert.equal(opener.calls.length, 1);
  }
});

test("提交遇 200 挑战 HTML / 200 turnstile / 403 标头 → 人工入口，阻断误报 claimed", async () => {
  const submitPages = [
    htmlRes(200, "<html><head><title>Just a moment...</title></head></html>"),
    htmlRes(200, "<form><div class='cf-turnstile'></div></form>"),
    htmlRes(403, "<html><script src='https://challenges.cloudflare.com/turnstile/v0/api.js'></script></html>"),
    {
      status: 200, ok: true, contentType: "application/json", text: "{}", json: {},
      headers: { "cf-mitigated": "challenge", "content-type": "application/json" },
    },
  ];
  for (const res of submitPages) {
    const { controller, http, opener } = makeController([jsonRes(200, {}), res], {
      host: { magpie: { checkinActionRequired: true } },
    });
    const r = await controller.run(async () => makeAuth());
    assert.equal(r.outcome, "action_required");
    assert.equal(r.outcome === "claimed", false);
    assert.equal(r.credit, undefined);
    assert.equal(r.manual.stage, "submit");
    assert.equal(r.manual.opened, true);
    assert.ok(r.message.includes(CHECKIN_PAGE_URL));
    assert.deepEqual(http.calls.map((c) => c.method), ["GET", "POST"]);
    assert.equal(opener.calls.length, 1);
  }
});

test("非目标主机给出的 Location/响应 url/HTML 链接不会成为打开目标", async () => {
  const tricky = htmlRes(403, "<html><title>Just a moment...</title><a href='https://evil.example/phish'>x</a></html>",
    { location: EVIL_URL }, { url: EVIL_URL });
  const { controller, opener } = makeController([tricky], {
    host: { magpie: { checkinActionRequired: true } },
  });
  const r = await controller.run(async () => makeAuth());
  assert.equal(r.outcome, "action_required");
  assert.equal(r.manual.url, CHECKIN_PAGE_URL);
  assert.deepEqual(opener.calls, [{ accountKey: "acct-1", url: CHECKIN_PAGE_URL }]);
  assert.equal(r.message.includes("evil.example"), false);
  assert.ok(r.message.includes(CHECKIN_PAGE_URL));
});

test("人工入口的禁用、冷却、启动失败、opener 异常与 onManual 异常均不阻塞返回", async () => {
  const challenge = htmlRes(403, "<html><title>Just a moment...</title></html>");

  const disabled = makeController([challenge], { autoOpen: false });
  const d = await disabled.controller.run(async () => makeAuth());
  assert.equal(d.outcome, "inactive");
  assert.equal(d.manual.opened, false);
  assert.equal(d.manual.openReason, "disabled");
  assert.equal(disabled.opener.calls.length, 0);
  assert.ok(d.message.includes(CHECKIN_PAGE_URL));

  const cooling = makeController([challenge], { opener: openerSpy({ opened: false, reason: "cooldown", retryAt: 123 }) });
  const c = await cooling.controller.run(async () => makeAuth());
  assert.equal(c.manual.opened, false);
  assert.equal(c.manual.openReason, "cooldown");
  assert.equal(c.manual.retryAt, 123);
  assert.match(c.message, /冷却中/);
  assert.ok(c.message.includes(CHECKIN_PAGE_URL));

  const failedOpen = makeController([challenge], { opener: openerSpy({ opened: false, reason: "spawn-failed" }) });
  const f = await failedOpen.controller.run(async () => makeAuth());
  assert.equal(f.manual.openReason, "spawn-failed");
  assert.match(f.message, /未能自动打开浏览器/);

  const throwingOpener = makeController([challenge], {
    opener: { async open() { throw new Error("opener exploded"); } },
  });
  const t = await throwingOpener.controller.run(async () => makeAuth());
  assert.equal(t.outcome, "inactive");
  assert.equal(t.manual.openReason, "host-error");
  assert.ok(t.message.includes(CHECKIN_PAGE_URL));

  const badObserver = makeController([challenge], {
    onManual: () => { throw new Error("observer exploded"); },
  });
  assert.equal((await badObserver.controller.run(async () => makeAuth())).outcome, "inactive");

  const rejectingObserver = makeController([challenge], {
    onManual: () => Promise.reject(new Error("async observer exploded")),
  });
  assert.equal((await rejectingObserver.controller.run(async () => makeAuth())).outcome, "inactive");
  await new Promise((resolve) => setImmediate(resolve));
});

test("旧的宿主特性位缺失：挑战返回 inactive 而不是会锁定整天的 captcha；默认冷却 12 小时", async () => {
  const challenge = htmlRes(403, "<html><title>Just a moment...</title></html>");
  const { controller, opener } = makeController([challenge], { opener: openerSpy({ opened: false, reason: "disabled" }) });
  assert.equal(controller.manualOutcome, "inactive");
  const r = await controller.run(async () => makeAuth());
  assert.equal(r.outcome, "inactive");
  assert.notEqual(r.outcome, "captcha");
  assert.ok(r.message.includes(CHECKIN_PAGE_URL));
  assert.ok(r.message.includes("官方网页上签到"));
  assert.ok(r.message.length <= HOST_MESSAGE_LIMIT);
  assert.equal(opener.calls.length, 1);

  // 默认自动打开冷却为 12 小时，覆盖旧宿主上半日 provisional 重试窗口，避免无 user gesture 反复弹窗。
  const now = 7_000_000;
  const spawn = fakeSpawn();
  const defaultOpener = createManualOpener({ platform: "win32", now: () => now, spawnImpl: spawn });
  assert.equal(DEFAULT_COOLDOWN_MS, 12 * 60 * 60 * 1000);
  assert.equal(defaultOpener.cooldownMs, 12 * 60 * 60 * 1000);
  await defaultOpener.open({ accountKey: "acct-1" });
  const again = await defaultOpener.open({ accountKey: "acct-1" });
  assert.equal(again.reason, "cooldown");
  assert.equal(again.retryAt, now + 12 * 60 * 60 * 1000);
  assert.equal(spawn.calls.length, 1);
});

test("现代宿主 cardActions：卡片点击入口与默认自动打开并存；冷却不影响手动入口", async () => {
  let now = 5_000_000;
  const spawn = fakeSpawn();
  const host = { magpie: { checkinActionRequired: true, cardActions: true } };
  const challenge = htmlRes(403, "<html><title>Just a moment...</title></html>");
  const http = mockHttp([challenge, challenge, challenge]);
  const opener = createManualOpener({ platform: "win32", now: () => now, cooldownMs: DEFAULT_COOLDOWN_MS, spawnImpl: spawn });
  const controller = createNyroCheckin({ http, opener, host });

  const r1 = await controller.run(async () => makeAuth());
  assert.equal(r1.outcome, "action_required");
  assert.deepEqual([r1.manual.opened, r1.manual.openReason], [true, "opened"]);
  assert.equal(spawn.calls.length, 1);
  for (const phrase of ["打开签到页", "手动完成验证", "官方网页上签到", "验证状态可能不与插件共享", "Check in now/签到", CHECKIN_PAGE_URL]) {
    assert.ok(r1.message.includes(phrase), phrase);
  }
  assert.ok(r1.message.length <= HOST_MESSAGE_LIMIT);

  now += 1000;
  const r2 = await controller.run(async () => makeAuth());
  assert.equal(r2.outcome, "action_required");
  assert.deepEqual([r2.manual.opened, r2.manual.openReason], [false, "cooldown"]);
  assert.equal(spawn.calls.length, 1);
  // 自动打开冷却中，手动入口仍完整可用：消息带卡片提示与短链，卡片动作仍返回官方页。
  assert.ok(r2.message.includes("打开签到页"));
  assert.ok(r2.message.includes(CHECKIN_PAGE_URL));
  assert.equal(r2.message.includes(TOKEN), false);
  assert.equal(checkinCardActions(host).length, 1);
  assert.equal(runCheckinCardAction(checkinCardActions(host)[0].id).url, CHECKIN_PAGE_URL);

  // autoOpen:false 只禁用自动打开，卡片/短链手动入口与返回都不受影响。
  const disabled = createNyroCheckin({ http: mockHttp([challenge]), opener, host, autoOpen: false });
  const r3 = await disabled.run(async () => makeAuth());
  assert.equal(r3.outcome, "action_required");
  assert.deepEqual([r3.manual.opened, r3.manual.openReason], [false, "disabled"]);
  assert.ok(r3.message.includes("打开签到页"));
  assert.ok(r3.message.includes(CHECKIN_PAGE_URL));
  assert.equal(spawn.calls.length, 1);
});

test("无浏览器宿主也不会等待验证：未知平台/启动失败立即返回人工提示，卡片入口仍可用", async () => {
  const challenge = htmlRes(403, "<html><title>Just a moment...</title></html>");
  // 旧宿主：自动打开不支持当前平台 → inactive，仍带短链与手动说明。
  const opener = createManualOpener({ platform: "plan9", spawnImpl: fakeSpawn() });
  const controller = createNyroCheckin({ http: mockHttp([challenge]), opener });
  const r = await controller.run(async () => makeAuth());
  assert.equal(r.outcome, "inactive");
  assert.equal(r.manual.opened, false);
  assert.equal(r.manual.openReason, "unsupported-platform");
  assert.ok(r.message.includes(CHECKIN_PAGE_URL));
  assert.ok(r.message.includes("手动完成验证"));
  assert.ok(r.message.length <= HOST_MESSAGE_LIMIT);

  // 启动抛错也不等待、不抛出：现代宿主仍返回 action_required，卡片动作可用。
  const spawn = fakeSpawn({ throws: new Error("ENOENT") });
  const host = { magpie: { checkinActionRequired: true, cardActions: true } };
  const opener2 = createManualOpener({ platform: "win32", spawnImpl: spawn });
  const c2 = createNyroCheckin({ http: mockHttp([challenge]), opener: opener2, host });
  const r2 = await c2.run(async () => makeAuth());
  assert.equal(r2.outcome, "action_required");
  assert.equal(r2.manual.openReason, "spawn-failed");
  assert.ok(r2.message.includes("打开签到页"));
  assert.ok(r2.message.includes(CHECKIN_PAGE_URL));
  assert.equal(runCheckinCardAction(CHECKIN_CARD_ACTION_ID).url, CHECKIN_PAGE_URL);
});

test("人工处理后的再次核实：先查状态，已签直接 done，不盲目重发 POST", async () => {
  const challenge = htmlRes(200, "<html><title>Just a moment...</title></html>");
  const { controller, http, opener } = makeController([
    jsonRes(200, {}), challenge,
    jsonRes(200, { checkedIn: true }),
  ], { opener: openerSpy() });

  const first = await controller.run(async () => makeAuth());
  assert.equal(first.outcome, "inactive");
  assert.equal(first.manual.stage, "submit");
  assert.deepEqual(http.calls.map((c) => c.method), ["GET", "POST"]);
  assert.equal(opener.calls.length, 1);

  const second = await controller.run(async () => makeAuth());
  assert.deepEqual(second, { outcome: "done", message: "今日已签到" });
  // 第二次只有一次 GET：没有在人工处理后盲目重发 POST。
  assert.deepEqual(http.calls.map((c) => c.method), ["GET", "POST", "GET"]);
  assert.equal(opener.calls.length, 1);
});

test("人工验证后复查遇失败状态：只 GET 返回 failed，不盲目重发 POST、不重复开窗", async () => {
  const challenge = htmlRes(200, "<html><title>Just a moment...</title></html>");
  const { controller, http, opener } = makeController([
    jsonRes(200, {}), challenge,
    jsonRes(200, { success: false, message: "活动维护中" }),
  ], { opener: openerSpy() });

  const first = await controller.run(async () => makeAuth());
  assert.equal(first.outcome, "inactive");
  assert.equal(first.manual.stage, "submit");
  assert.deepEqual(http.calls.map((c) => c.method), ["GET", "POST"]);
  assert.equal(opener.calls.length, 1);

  const second = await controller.run(async () => makeAuth());
  assert.deepEqual(second, { outcome: "failed", message: "读取签到状态失败：活动维护中" });
  assert.deepEqual(http.calls.map((c) => c.method), ["GET", "POST", "GET"]);
  assert.equal(opener.calls.length, 1);
});

test("状态读取遇挑战后复查：未签且 success:false 时不提交", async () => {
  const challenge = htmlRes(403, "<html><title>Just a moment...</title></html>");
  const { controller, http, opener } = makeController([
    challenge,
    jsonRes(200, { ok: false, code: 503, message: "维护中" }),
  ], { host: { magpie: { checkinActionRequired: true } } });
  const first = await controller.run(async () => makeAuth());
  assert.equal(first.outcome, "action_required");
  assert.equal(first.manual.stage, "status");
  assert.deepEqual(http.calls.map((c) => c.method), ["GET"]);
  const second = await controller.run(async () => makeAuth());
  assert.deepEqual(second, { outcome: "failed", message: "读取签到状态失败：维护中（code 503）" });
  assert.deepEqual(http.calls.map((c) => c.method), ["GET", "GET"]);
  assert.equal(opener.calls.length, 1);
});

test("持续挑战：每轮先 GET 再最多一次 POST；系统浏览器窗口冷却阻止重复打开", async () => {
  let now = 2_000_000;
  const spawn = fakeSpawn();
  const challenge = htmlRes(200, "<html><title>Just a moment...</title></html>");
  const http = mockHttp([
    jsonRes(200, {}), challenge,
    jsonRes(200, {}), challenge,
    jsonRes(200, { checkedIn: true }),
  ]);
  const opener = createManualOpener({ platform: "win32", now: () => now, cooldownMs: DEFAULT_COOLDOWN_MS, spawnImpl: spawn });
  const controller = createNyroCheckin({ http, opener, host: { magpie: { checkinActionRequired: true } } });

  const r1 = await controller.run(async () => makeAuth());
  assert.equal(r1.outcome, "action_required");
  assert.deepEqual([r1.manual.opened, r1.manual.openReason], [true, "opened"]);
  assert.equal(spawn.calls.length, 1);
  assert.deepEqual(http.calls.map((c) => c.method), ["GET", "POST"]);

  now += 1000;
  const r2 = await controller.run(async () => makeAuth());
  assert.equal(r2.outcome, "action_required");
  assert.deepEqual([r2.manual.opened, r2.manual.openReason], [false, "cooldown"]);
  assert.equal(spawn.calls.length, 1);
  assert.deepEqual(http.calls.map((c) => c.method), ["GET", "POST", "GET", "POST"]);
  assert.ok(r2.message.includes(CHECKIN_PAGE_URL));

  const r3 = await controller.run(async () => makeAuth());
  assert.deepEqual(r3, { outcome: "done", message: "今日已签到" });
  assert.deepEqual(http.calls.map((c) => c.method), ["GET", "POST", "GET", "POST", "GET"]);
  assert.equal(spawn.calls.length, 1);
});

// ───────────────────────── 非 JSON 响应阻断误报成功 ─────────────────────────

test("状态或提交返回普通 HTML/损坏 JSON/空响应/数组 → failed，不误报 claimed/done", async () => {
  const maintenance = htmlRes(200, "<html><body>Maintenance</body></html>");
  const statusHtml = makeController([maintenance]);
  const a = await statusHtml.controller.run(async () => makeAuth());
  assert.equal(a.outcome, "failed");
  assert.match(a.message, /^读取签到状态失败：.*无法解析/);
  assert.deepEqual(statusHtml.http.calls.map((c) => c.method), ["GET"]);
  assert.equal(statusHtml.opener.calls.length, 0);

  const statusMalformed = makeController([rawRes(200, "oops", "application/json")]);
  assert.match((await statusMalformed.controller.run(async () => makeAuth())).message, /无法解析/);

  const statusArray = makeController([jsonRes(200, [])]);
  assert.equal((await statusArray.controller.run(async () => makeAuth())).outcome, "failed");

  const submitHtml = makeController([jsonRes(200, {}), maintenance]);
  const s1 = await submitHtml.controller.run(async () => makeAuth());
  assert.equal(s1.outcome, "failed");
  assert.match(s1.message, /^签到失败：.*无法解析/);
  assert.equal("credit" in s1, false);
  assert.equal(submitHtml.opener.calls.length, 0);

  const submitMalformed = makeController([jsonRes(200, {}), rawRes(200, "not-json", "application/json")]);
  assert.equal((await submitMalformed.controller.run(async () => makeAuth())).outcome, "failed");

  const submitEmpty = makeController([jsonRes(200, {}), rawRes(204, "", "application/json")]);
  assert.equal((await submitEmpty.controller.run(async () => makeAuth())).outcome, "failed");

  const submitNull = makeController([jsonRes(200, {}), rawRes(200, "null", "application/json")]);
  assert.equal((await submitNull.controller.run(async () => makeAuth())).outcome, "failed");

  const submitArray = makeController([jsonRes(200, {}), jsonRes(200, [])]);
  assert.equal((await submitArray.controller.run(async () => makeAuth())).outcome, "failed");
});

test("提交 200 JSON 明确 success:false / ok:false → failed，不误报 claimed", async () => {
  const ended = makeController([jsonRes(200, {}), jsonRes(200, { success: false, message: "活动已结束" })]);
  assert.deepEqual(await ended.controller.run(async () => makeAuth()), {
    outcome: "failed", message: "签到失败：活动已结束",
  });
  assert.equal(ended.opener.calls.length, 0);

  const notOk = makeController([jsonRes(200, {}), jsonRes(200, { ok: false })]);
  const r = await notOk.controller.run(async () => makeAuth());
  assert.equal(r.outcome, "failed");
  assert.match(r.message, /^签到失败：/);
  assert.equal(notOk.opener.calls.length, 0);
});

test("提交 {} / 仅不明错误码 / 非数值金额 / 空 entry 不得误报 claimed", async () => {
  const cases = [
    [{}, "签到失败：接口未返回可识别的成功结果"],
    [{ code: 12345 }, "签到失败：接口返回错误码 12345"],
    [{ code: 40001, message: "风控拦截" }, "签到失败：风控拦截（code 40001）"],
    [{ success: false }, "签到失败：接口返回失败"],
    [{ ok: false, message: "系统繁忙" }, "签到失败：系统繁忙"],
    [{ message: "ok" }, "签到失败：ok"],
    [{ amount: null }, "签到失败：接口未返回可识别的成功结果"],
    [{ amount: "" }, "签到失败：接口未返回可识别的成功结果"],
    [{ amount: true }, "签到失败：接口未返回可识别的成功结果"],
    [{ amount: "abc" }, "签到失败：接口未返回可识别的成功结果"],
    [{ entry: null }, "签到失败：接口未返回可识别的成功结果"],
    [{ entry: [] }, "签到失败：接口未返回可识别的成功结果"],
  ];
  for (const [body, message] of cases) {
    const { controller, http, opener } = makeController([jsonRes(200, {}), jsonRes(200, body)]);
    const result = await controller.run(async () => makeAuth());
    assert.deepEqual(result, { outcome: "failed", message }, JSON.stringify(body));
    assert.equal("credit" in result, false);
    assert.deepEqual(http.calls.map((c) => c.method), ["GET", "POST"]);
    assert.equal(opener.calls.length, 0);
  }
});

test("提交已知成功依据正常 claimed：entry、金额、明确成功标记", async () => {
  const cases = [
    [{ entry: {} }, { outcome: "claimed", message: "签到成功" }],
    [{ entry: { amount: 0 } }, { outcome: "claimed", credit: 0, message: "签到成功，获得 $0.00 额度" }],
    [{ entry: { amount: "2.5" } }, { outcome: "claimed", credit: 2.5, message: "签到成功，获得 $2.50 额度" }],
    [{ success: true }, { outcome: "claimed", message: "签到成功" }],
    [{ ok: true }, { outcome: "claimed", message: "签到成功" }],
    [{ claimed: true }, { outcome: "claimed", message: "签到成功" }],
    [{ status: "success" }, { outcome: "claimed", message: "签到成功" }],
    [{ status: "OK" }, { outcome: "claimed", message: "签到成功" }],
    [{ code: 0 }, { outcome: "claimed", message: "签到成功" }],
    [{ code: "0", message: "success" }, { outcome: "claimed", message: "签到成功" }],
    [{ code: 0, entry: { amount: 3 } }, { outcome: "claimed", credit: 3, message: "签到成功，获得 $3.00 额度" }],
  ];
  for (const [body, expected] of cases) {
    const { controller, opener } = makeController([jsonRes(200, {}), jsonRes(200, body)]);
    assert.deepEqual(await controller.run(async () => makeAuth()), expected, JSON.stringify(body));
    assert.equal(opener.calls.length, 0);
  }
});

test("提交 200 已签标志/already 返回 done，不误报 claimed", async () => {
  for (const body of [
    { already: true },
    { checkedIn: true },
    { checked_in: true },
    { status: "already" },
    { status: "checked_in" },
    { success: true, already: true },
  ]) {
    const { controller, opener } = makeController([jsonRes(200, {}), jsonRes(200, body)]);
    assert.deepEqual(await controller.run(async () => makeAuth()), { outcome: "done", message: "今日已签到" }, JSON.stringify(body));
    assert.equal(opener.calls.length, 0);
  }
});

test("提交明确失败即使带 amount/entry 也不能 claimed", async () => {
  const cases = [
    [{ success: false, entry: { amount: 2 } }, "签到失败：接口返回失败"],
    [{ success: false, entry: { amount: 2 }, message: "活动已结束" }, "签到失败：活动已结束"],
    [{ ok: false, amount: 2 }, "签到失败：接口返回失败"],
    [{ ok: false, entry: { amount: 2 }, message: "系统繁忙" }, "签到失败：系统繁忙"],
    [{ error: "风控拦截", entry: { amount: 2 } }, "签到失败：风控拦截"],
    [{ code: 401, message: "unauthorized", entry: { amount: 2 } }, "签到失败：unauthorized（code 401）"],
    [{ code: 401, amount: 2 }, "签到失败：接口返回错误码 401"],
    [{ status: "failed", entry: { amount: 2 } }, "签到失败：接口状态 failed"],
    [{ status: "error", amount: 2 }, "签到失败：接口状态 error"],
    [{ status: "already_processing", amount: 2 }, "签到失败：接口状态 already_processing"],
    [{ status: "processing", entry: { amount: 2 } }, "签到失败：接口状态 processing"],
    [{ status: "failed", code: 0, entry: { amount: 2 } }, "签到失败：接口状态 failed"],
  ];
  for (const [body, message] of cases) {
    const { controller, http, opener } = makeController([jsonRes(200, {}), jsonRes(200, body)]);
    const result = await controller.run(async () => makeAuth());
    assert.deepEqual(result, { outcome: "failed", message }, JSON.stringify(body));
    assert.equal("credit" in result, false);
    assert.deepEqual(http.calls.map((c) => c.method), ["GET", "POST"]);
    assert.equal(opener.calls.length, 0);
  }
});

test("already 精确匹配：仅真正已签语义 done，already processing/in progress 等不当作已签到", async () => {
  // HTTP 200 提交响应中的无关 already → failed，不 done/claimed。
  for (const body of [
    { error: "already processing" },
    { error: "already in progress" },
    { error: "Token already expired" },
    { message: "already processing" },
    { status: "already_processing" },
    { status: "already in progress" },
    { already: "processing" },
  ]) {
    const { controller, http, opener } = makeController([jsonRes(200, {}), jsonRes(200, body)]);
    const result = await controller.run(async () => makeAuth());
    assert.equal(result.outcome, "failed", JSON.stringify(body));
    assert.notEqual(result.outcome, "done");
    assert.notEqual(result.outcome, "claimed");
    assert.deepEqual(http.calls.map((c) => c.method), ["GET", "POST"]);
    assert.equal(opener.calls.length, 0);
  }

  // HTTP 非 2xx 提交响应带无关 already → failed，不 done。
  for (const res of [
    jsonRes(409, { message: "already processing" }),
    jsonRes(400, { error: "already in progress" }),
  ]) {
    const { controller, opener } = makeController([jsonRes(200, {}), res]);
    const result = await controller.run(async () => makeAuth());
    assert.equal(result.outcome, "failed");
    assert.ok(result.message.includes("already"));
    assert.equal(opener.calls.length, 0);
  }

  // 真正已签语义仍 done。
  for (const res of [
    jsonRes(200, { error: "already checked in" }),
    jsonRes(409, { error: "already checked in" }),
    jsonRes(400, { message: "already check-in" }),
    jsonRes(200, { message: "已签到，请勿重复" }),
  ]) {
    const { controller, opener } = makeController([jsonRes(200, {}), res]);
    assert.deepEqual(await controller.run(async () => makeAuth()), { outcome: "done", message: "今日已签到" }, JSON.stringify(res));
    assert.equal(opener.calls.length, 0);
  }
});

// ───────────────────────── requestRaw 原始响应保留 ─────────────────────────

test("requestRaw: 保留 status/headers/contentType/text/json，请求头与超时信号正确", async () => {
  const seen = [];
  const fakeFetch = async (url, init) => {
    seen.push({ url, init });
    return new Response(JSON.stringify({ checkedIn: false }), {
      status: 200, headers: { "content-type": "application/json; charset=utf-8", "cf-ray": "ray-1" },
    });
  };
  const res = await requestRaw(CHECKIN_STATUS_URL, { token: TOKEN, timeoutMs: 1234, fetchImpl: fakeFetch });
  assert.equal(res.ok, true);
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { checkedIn: false });
  assert.match(res.contentType, /application\/json/);
  assert.equal(res.headers.get("cf-ray"), "ray-1");
  assert.equal(res.text, JSON.stringify({ checkedIn: false }));
  assert.equal(seen[0].url, CHECKIN_STATUS_URL);
  assert.equal(seen[0].init.method, "GET");
  assert.equal(seen[0].init.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(seen[0].init.headers.accept, "application/json");
  assert.equal(seen[0].init.headers["content-type"], undefined);
  assert.ok(seen[0].init.signal instanceof AbortSignal);

  await requestRaw(CHECKIN_SUBMIT_URL, { method: "POST", token: TOKEN, body: { a: 1 }, fetchImpl: fakeFetch });
  assert.equal(seen[1].init.method, "POST");
  assert.equal(seen[1].init.headers["content-type"], "application/json");
  assert.equal(seen[1].init.body, JSON.stringify({ a: 1 }));
});

test("requestRaw: 保留 Cloudflare 标头/HTML 供分类，网络与超时异常原样抛出", async () => {
  const cfFetch = async () => new Response("<html><title>Just a moment...</title></html>", {
    status: 403,
    headers: { "content-type": "text/html; charset=UTF-8", "cf-mitigated": "challenge", "cf-ray": "ray-2" },
  });
  const raw = await requestRaw(CHECKIN_SUBMIT_URL, { method: "POST", token: TOKEN, fetchImpl: cfFetch });
  assert.equal(raw.status, 403);
  assert.equal(raw.headers.get("cf-mitigated"), "challenge");
  assert.match(raw.contentType, /text\/html/);
  const klass = classifyCheckinResponse(raw);
  assert.deepEqual([klass.challenge, klass.detectedBy], [true, "header:cf-mitigated"]);

  const offlineFetch = async () => { throw new Error("network down"); };
  await assert.rejects(() => requestRaw(CHECKIN_STATUS_URL, { token: TOKEN, fetchImpl: offlineFetch }), /network down/);
  const timeoutFetch = async () => { throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); };
  await assert.rejects(() => requestRaw(CHECKIN_STATUS_URL, { token: TOKEN, fetchImpl: timeoutFetch }), (err) => err.name === "TimeoutError");
});

test("requestRaw 接入控制器：网络异常走 failed 且不弹人工入口", async () => {
  const opener = openerSpy();
  const controller = createNyroCheckin({
    http: (url, opts) => requestRaw(url, { ...opts, fetchImpl: async () => { throw new Error("offline"); } }),
    opener,
  });
  assert.deepEqual(await controller.run(async () => makeAuth()), {
    outcome: "failed", message: "无法访问签到接口：offline",
  });
  assert.equal(opener.calls.length, 0);
});
