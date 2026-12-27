// 离线测试：仅合成数据，不发真实请求。运行：node --test test/usage.test.mjs
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_FAILURE_TTL_MS,
  DEFAULT_UNIT,
  HOST_USAGE_FIELDS,
  SAMPLE_GAP_MS,
  SAMPLE_MAX,
  SAMPLE_WINDOW_MS,
  SPARK_BLOCKS,
  USAGE_CACHE_MAX,
  _internal,
  addSample,
  balanceNumber,
  buildUsageCard,
  clockText,
  createFileStore,
  createMemoryStore,
  createNyroUsage,
  dateKeyAt,
  defaultStorePath,
  envelopeError,
  formatAmount,
  moneyText,
  parseMe,
  resolveTimeZone,
  sampleRangeText,
  sparklineBlocks,
  sparklineText,
  symbolForUnit,
  unwrapData,
  usdText,
} from "../nyro-usage.mjs";

const BASE = "https://panel.example.invalid/api/v1";
const SECRET = "tok-secret-should-not-leak";
const FIXED_NOW = Date.UTC(2026, 11, 27, 4, 0, 0); // 2026-12-27 12:00 Asia/Shanghai
const TZ = "Asia/Shanghai";
const HOUR = 3600 * 1000;
const MIN = 60 * 1000;

function jsonRes(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() { return body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body); },
  };
}

function ok(data) {
  return jsonRes(200, { code: 0, message: "success", data });
}

function fakeFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method, headers: init.headers, signal: init.signal });
    if (init.signal?.aborted) {
      const err = new Error("aborted");
      err.name = init.signal.reason?.name === "TimeoutError" ? "TimeoutError" : "AbortError";
      throw err;
    }
    return handler(String(url), init, calls.length - 1);
  };
  return { fetchImpl, calls };
}

function makeUsage(opts = {}) {
  return createNyroUsage({ storage: createMemoryStore(), ...opts });
}

function rowsOf(card, name) {
  return (card.windows || []).filter((w) => w.name === name);
}

function rowOf(card, name) {
  const rows = rowsOf(card, name);
  assert.equal(rows.length, 1, `expected exactly one ${name} row, got ${rows.length}`);
  return rows[0];
}

function assertHostCardShape(card) {
  assert.ok(card && typeof card === "object");
  for (const k of Object.keys(card)) assert.ok(HOST_USAGE_FIELDS.includes(k), `unexpected host field: ${k}`);
  assert.equal(card.plan, null, "dynamic plan must not be used");
  assert.equal(card.kind, undefined, "no fabricated kind");
  for (const forbidden of ["error", "asOf", "estimate", "balanceParts", "balanceSplit", "balanceTrend", "until", "renew", "resets", "actions"]) {
    assert.equal(card[forbidden], undefined, `plugin must not set ${forbidden}`);
  }
  assert.ok(Array.isArray(card.windows));
  for (const w of card.windows) {
    assert.equal(typeof w.name, "string");
    assert.ok(w.name.length > 0);
    assert.equal(typeof w.display, "string");
    assert.ok(w.display.length > 0, `empty display on ${w.name}`);
    assert.equal(w.display.includes("\n"), false);
    assert.equal(w.aside, true, "all rows are display-only aside text rows");
    for (const f of ["used", "limit", "amount", "balance", "unit", "models", "notModels", "resetsAt", "startsAt", "credits", "free", "marker"]) {
      assert.equal(w[f], undefined, `window ${w.name} must not carry ${f}`);
    }
  }
  if (card.balance != null) {
    assert.equal(typeof card.balance, "string");
    assert.equal(card.balance.includes(" · "), false, "balance must stay a single amount");
    assert.equal(card.balance.includes("\n"), false);
    assert.notEqual(balanceNumber(card.balance), null, "host BalanceNumber must parse balance");
    assert.ok(/^-?\d+(?:\.\d+)?\s+\S+$/.test(card.balance), `balance format: ${card.balance}`);
  }
}

// ---------------------------------------------------------------- 金额、单位、时区

test("formatAmount: normal / zero / tiny amounts keep real value", () => {
  assert.equal(formatAmount(0), "0.00");
  assert.equal(formatAmount(-0), "0.00");
  assert.equal(formatAmount(12), "12.00");
  assert.equal(formatAmount(1.234), "1.23");
  assert.equal(formatAmount(0.5), "0.50");
  assert.equal(formatAmount(0.1234), "0.1234");
  assert.equal(formatAmount(0.0012), "0.0012");
  assert.equal(formatAmount(0.00000001), "0.00000001");
  assert.equal(formatAmount(NaN), "0.00");
});

test("tiny positive amounts: below 1e-8 shown as < threshold, never zero; zero and common amounts unchanged", () => {
  assert.equal(formatAmount(1e-9), "<0.00000001");
  assert.equal(formatAmount(4e-9), "<0.00000001");
  assert.equal(formatAmount(9.99e-9), "<0.00000001");
  assert.equal(formatAmount(1e-8), "0.00000001");
  assert.equal(formatAmount(2e-8), "0.00000002");
  assert.equal(formatAmount(0.0012), "0.0012");
  assert.equal(formatAmount(1.234), "1.23");
  assert.equal(formatAmount(12), "12.00");
  assert.equal(formatAmount(0), "0.00");
  assert.equal(usdText(1e-9), "<$0.00000001");
  assert.equal(usdText(4e-9), "<$0.00000001");
  assert.equal(usdText(1e-9, { signed: true }), "<$0.00000001");
  assert.equal(usdText(1e-8), "$0.00000001");
  assert.equal(usdText(0), "$0.00");
  assert.equal(usdText(0.0012), "$0.0012");
  assert.equal(usdText(1.23), "$1.23");
  assert.equal(moneyText(1e-9, "CNY"), "<¥0.00000001");
  assert.equal(moneyText(1e-9, "积分"), "<0.00000001 积分");
  assert.equal(moneyText(-1e-9, "USD"), ">-$0.00000001");
  assert.equal(moneyText(-1e-9, "USD", { signed: true }), ">-$0.00000001");
});

test("moneyText / usdText: currency symbol, signed net change and unit text", () => {
  assert.equal(usdText(1.23), "$1.23");
  assert.equal(usdText(0), "$0.00");
  assert.equal(usdText(0.0012), "$0.0012");
  assert.equal(moneyText(-1.2, "USD"), "-$1.20");
  assert.equal(moneyText(10, "USD", { signed: true }), "+$10.00");
  assert.equal(moneyText(-0.5, "USD", { signed: true }), "-$0.50");
  assert.equal(moneyText(0, "USD", { signed: true }), "$0.00");
  assert.equal(moneyText(2.5, "CNY"), "¥2.50");
  assert.equal(moneyText(3, "积分"), "3.00 积分");
  assert.equal(symbolForUnit("usd"), "$");
  assert.equal(symbolForUnit("积分"), null);
});

test("resolveTimeZone / dateKeyAt: cross-day boundary in Asia/Shanghai", () => {
  assert.equal(resolveTimeZone(TZ), TZ);
  assert.notEqual(resolveTimeZone("Not/A_Zone"), "Not/A_Zone");
  assert.equal(dateKeyAt(Date.UTC(2026, 11, 27, 15, 59, 59), TZ), "2026-12-27");
  assert.equal(dateKeyAt(Date.UTC(2026, 11, 27, 16, 0, 0), TZ), "2026-12-28");
  assert.equal(dateKeyAt(Date.UTC(2026, 11, 27, 16, 0, 0), "UTC"), "2026-12-27");
  assert.equal(dateKeyAt(FIXED_NOW, TZ), "2026-12-27");
  assert.equal(dateKeyAt(Number.NaN, TZ), null);
  assert.equal(clockText(FIXED_NOW, TZ), "12:00");
});

test("parseMe: normal, zero, missing/null are distinct, unit and identity fallbacks", () => {
  const a = parseMe({ id: 7, email: "User@Example.com", balance: 12.34, concurrency: 5 });
  assert.deepEqual({ balance: a.balance, unit: a.unit, concurrency: a.concurrency, user: a.user, userId: a.userId },
    { balance: 12.34, unit: "USD", concurrency: 5, user: "User@Example.com", userId: "7" });
  const zero = parseMe({ balance: 0, concurrency: 0, email: "z@example.com" });
  assert.equal(zero.balance, 0);
  assert.equal(zero.concurrency, null);
  for (const bad of [null, "", "   ", undefined, true, false, NaN, "abc"]) {
    const p = parseMe({ balance: bad, concurrency: 2, email: "m@example.com" });
    assert.equal(p.balance, null, `balance ${String(bad)} must stay unknown`);
  }
  const q = parseMe({ balance: null, quota: { remaining: "7.5", unit: "CNY" }, concurrency: 3 });
  assert.equal(q.balance, 7.5);
  assert.equal(q.unit, "CNY");
  assert.equal(parseMe({ username: "nick" }).user, "nick");
  assert.equal(parseMe({ id: 42 }).user, "user:42");
  assert.equal(parseMe({}).user, "");
  assert.equal(parseMe({ balance: -1.23 }).balance, -1.23);
  assert.equal(parseMe(null).balance, null);
});

// ---------------------------------------------------------------- 文本迷你走势图 / 采样

test("sparklineBlocks: real sample levels, flat line, downsampling keeps first and last", () => {
  assert.equal(sparklineBlocks([]), "");
  assert.equal(sparklineBlocks([{ t: 1, a: 5 }, { t: 2, a: 5 }, { t: 3, a: 5 }]), "▄▄▄");
  assert.equal(sparklineBlocks([{ t: 1, a: 1 }, { t: 2, a: 2 }, { t: 3, a: 3 }]), "▁▅█");
  const many = Array.from({ length: 100 }, (_, i) => ({ t: i + 1, a: i }));
  const blocks = sparklineBlocks(many, 4);
  assert.equal([...blocks].length, 4);
  assert.equal([...blocks][0], "▁");
  assert.equal([...blocks][3], "█");
  assert.equal([...SPARK_BLOCKS].length, 8);
  // 乱序输入按时间排序
  assert.equal(sparklineBlocks([{ t: 3, a: 3 }, { t: 1, a: 1 }, { t: 2, a: 2 }]), "▁▅█");
});

test("sparklineText: single sample explained honestly, multi sample has amounts/count/time range", () => {
  assert.equal(sparklineText([]), "暂无余额采样");
  const one = sparklineText([{ t: FIXED_NOW, a: 12.34 }], { unit: "USD", timeZone: TZ });
  assert.equal(one, "$12.34 · 仅 1 次读数 · 12:00 · 待更多读数形成走势");
  const three = [
    { t: FIXED_NOW, a: 12.34 },
    { t: FIXED_NOW + 10 * MIN, a: 10.00 },
    { t: FIXED_NOW + 20 * MIN, a: 11.00 },
  ];
  assert.equal(sparklineText(three, { unit: "USD", timeZone: TZ }), "█▁▄ · $12.34 → $11.00 · 3 次读数 · 12:00–12:20");
  // 跨天样本显示月-日
  const crossDay = [
    { t: Date.UTC(2026, 11, 27, 15, 50), a: 12 },
    { t: Date.UTC(2026, 11, 27, 16, 10), a: 11 },
  ];
  const cross = sparklineText(crossDay, { unit: "USD", timeZone: TZ });
  assert.match(cross, /12-27 23:50–12-28 00:10/);
  assert.equal(sampleRangeText(crossDay[0].t, crossDay[1].t, TZ), "12-27 23:50–12-28 00:10");
  assert.match(sparklineText(crossDay, { unit: "积分", timeZone: TZ }), /12\.00 积分 → 11\.00 积分/);
});

test("addSample: gap for equal values, immediate change, window pruning and max bound", () => {
  const t0 = FIXED_NOW;
  let r = addSample([], t0, 10);
  assert.equal(r.samples.length, 1);
  assert.equal(r.changed, true);
  // 同值、未到间隔：不新增、不修改
  r = addSample(r.samples, t0 + MIN, 10);
  assert.equal(r.samples.length, 1);
  assert.equal(r.changed, false);
  // 余额变化：即使未到间隔也立即记
  r = addSample(r.samples, t0 + 2 * MIN, 9.5);
  assert.equal(r.samples.length, 2);
  assert.equal(r.changed, true);
  assert.deepEqual(r.samples[1], { t: t0 + 2 * MIN, a: 9.5 });
  // 同值、到达间隔：再记一点
  r = addSample(r.samples, t0 + 2 * MIN + SAMPLE_GAP_MS, 9.5);
  assert.equal(r.samples.length, 3);
  // 窗口外旧点被删除
  r = addSample(r.samples, t0 + SAMPLE_WINDOW_MS + 8 * MIN, 9.0, { windowMs: SAMPLE_WINDOW_MS });
  assert.equal(r.samples.length, 1);
  assert.equal(r.samples[0].a, 9.0);
  // 仍在窗口内的旧点保留
  const keptWindow = addSample([{ t: t0, a: 10 }, { t: t0 + 7 * MIN, a: 9.5 }], t0 + SAMPLE_WINDOW_MS + 3 * MIN, 9.0, { windowMs: SAMPLE_WINDOW_MS });
  assert.deepEqual(keptWindow.samples.map((x) => x.a), [9.5, 9.0]);
  // 超过 max 只保留最近 max 点
  let s = [];
  for (let i = 0; i < 7; i++) s = addSample(s, t0 + i * MIN, i, { max: 3, gapMs: 0 }).samples;
  assert.deepEqual(s.map((x) => x.a), [4, 5, 6]);
  // 无效输入不污染
  assert.deepEqual(addSample([{ t: 1, a: "bad" }, null], 10, 5).samples, [{ t: 10, a: 5 }]);
  assert.equal(addSample([], NaN, 5).changed, false);
  assert.equal(SAMPLE_MAX, 288);
});

// ---------------------------------------------------------------- 宿主卡片格式（文本窗口方案）

test("card: balance-only not used; text aside rows carry today used, sparkline and concurrency; no plan/limits", () => {
  const card = buildUsageCard({
    me: { email: "user@example.com", id: 1, balance: 12.34, concurrency: 5 },
    today: { status: "ok", amount: 1.23 },
    samples: [{ t: FIXED_NOW, a: 12.34 }],
    timeZone: TZ,
  });
  assert.deepEqual(card, {
    plan: null,
    user: "user@example.com",
    balance: "12.34 USD",
    windows: [
      { name: "今日已用", display: "$1.23", aside: true },
      { name: "余额走势", display: "$12.34 · 仅 1 次读数 · 12:00 · 待更多读数形成走势", aside: true },
      { name: "并发上限", display: "5", aside: true },
    ],
  });
  assertHostCardShape(card);
  assert.equal(balanceNumber(card.balance), 12.34);
});

test("zero today used is authoritative zero, not unavailable", () => {
  const card = buildUsageCard({
    me: { email: "user@example.com", balance: 12.34, concurrency: 5 },
    today: { status: "ok", amount: 0 },
    samples: [{ t: FIXED_NOW, a: 12.34 }],
    timeZone: TZ,
  });
  assert.equal(rowOf(card, "今日已用").display, "$0.00");
  assert.equal(card.windows.some((w) => w.name === "余额净变动"), false);
  assertHostCardShape(card);
});

test("missing usage data: today row says 不可用; net change is a separate clearly-labelled row when available", () => {
  const base = { me: { email: "user@example.com", balance: 10, concurrency: 5 }, today: { status: "unknown", amount: null }, samples: [{ t: FIXED_NOW, a: 12.34 }], timeZone: TZ };
  const noNet = buildUsageCard(base);
  assert.equal(rowOf(noNet, "今日已用").display, "不可用");
  assert.equal(noNet.windows.some((w) => w.name === "余额净变动"), false);
  assertHostCardShape(noNet);
  const withNet = buildUsageCard({ ...base, netChange: -2.34 });
  assert.equal(rowOf(withNet, "今日已用").display, "不可用");
  assert.equal(rowOf(withNet, "余额净变动").display, "-$2.34（自上次读数）");
  assert.equal(rowOf(withNet, "余额走势").display, "$12.34 · 仅 1 次读数 · 12:00 · 待更多读数形成走势");
  assertHostCardShape(withNet);
  // 今日已用可靠时，不显示净变动行
  const okCard = buildUsageCard({ ...base, today: { status: "ok", amount: 1.23 }, netChange: 99 });
  assert.equal(okCard.windows.some((w) => w.name === "余额净变动"), false);
  assert.equal(rowOf(okCard, "今日已用").display, "$1.23");
  // 未传 today 同样标不可用
  const none = buildUsageCard({ me: { balance: 1, email: "a@b" }, samples: [{ t: FIXED_NOW, a: 1 }], timeZone: TZ });
  assert.equal(rowOf(none, "今日已用").display, "不可用");
});

test("tiny nonzero today used keeps precision instead of rounding to $0.00", () => {
  const card = buildUsageCard({ me: { balance: 12, email: "u@x" }, today: { status: "ok", amount: 0.0012 }, samples: [{ t: FIXED_NOW, a: 12 }], timeZone: TZ });
  assert.equal(rowOf(card, "今日已用").display, "$0.0012");
});

test("concurrency: preserved as own row, omitted when 0/missing", () => {
  const five = buildUsageCard({ me: { balance: 1, concurrency: 5, email: "u@x" }, today: { status: "ok", amount: 0 }, samples: [{ t: FIXED_NOW, a: 1 }], timeZone: TZ });
  assert.equal(rowOf(five, "并发上限").display, "5");
  const noConc = buildUsageCard({ me: { balance: 1, email: "u@x" }, today: { status: "ok", amount: 0 }, samples: [{ t: FIXED_NOW, a: 1 }], timeZone: TZ });
  assert.equal(noConc.windows.some((w) => w.name === "并发上限"), false);
  const zeroConc = buildUsageCard({ me: { balance: 1, concurrency: 0, email: "u@x" }, today: { status: "ok", amount: 0 }, samples: [{ t: FIXED_NOW, a: 1 }], timeZone: TZ });
  assert.equal(zeroConc.windows.some((w) => w.name === "并发上限"), false);
});

test("balance missing: no fabricated balance/trend, today used and concurrency still visible", () => {
  const card = buildUsageCard({
    me: { email: "user@example.com", concurrency: 4 },
    today: { status: "ok", amount: 1.23 },
  });
  assert.equal(card.balance, undefined);
  assert.equal(card.kind, undefined);
  assert.equal(card.plan, null);
  assert.equal(card.windows.some((w) => w.name === "余额走势"), false);
  assert.deepEqual(card.windows.map((w) => [w.name, w.display, w.aside]), [
    ["今日已用", "$1.23", true],
    ["并发上限", "4", true],
  ]);
  assertHostCardShape(card);
  const failed = buildUsageCard({ me: { email: "u@x", concurrency: 2 }, today: { status: "unknown", amount: null } });
  assert.deepEqual(failed.windows.map((w) => w.display), ["不可用", "2"]);
});

test("balance present but no samples yet shows honest placeholder; negative balance still parses", () => {
  const empty = buildUsageCard({ me: { email: "u@x", balance: 5 }, today: { status: "ok", amount: 0 } });
  assert.equal(rowOf(empty, "余额走势").display, "暂无余额采样");
  assertHostCardShape(empty);
  const neg = buildUsageCard({ me: { email: "n@x", balance: -1.23 }, today: { status: "ok", amount: 0 }, samples: [{ t: FIXED_NOW, a: -1.23 }], timeZone: TZ });
  assert.equal(neg.balance, "-1.23 USD");
  assert.equal(balanceNumber(neg.balance), -1.23);
  assert.match(rowOf(neg, "余额走势").display, /-\$1\.23 · 仅 1 次读数/);
  assertHostCardShape(neg);
});

test("user identity stable; fallback from me or accountId", () => {
  const a = buildUsageCard({ me: { email: "A@B.com", balance: 1 }, today: { status: "ok", amount: 0 }, samples: [{ t: FIXED_NOW, a: 1 }], timeZone: TZ });
  const b = buildUsageCard({ me: { email: "A@B.com", balance: 2 }, today: { status: "ok", amount: 0 }, samples: [{ t: FIXED_NOW, a: 2 }], timeZone: TZ });
  assert.equal(a.user, b.user);
  assert.equal(a.user, "A@B.com");
  const fallback = buildUsageCard({ me: { balance: 1 }, accountId: "acct-1", today: { status: "ok", amount: 0 }, samples: [{ t: FIXED_NOW, a: 1 }], timeZone: TZ });
  assert.equal(fallback.user, "acct-1");
});

// ---------------------------------------------------------------- 今日已用接口契约

test("todayUsage primary: same-origin /usage/stats with explicit date+timezone; uses total_actual_cost not total_cost", async () => {
  const { fetchImpl, calls } = fakeFetch((url) => ok({ total_requests: 3, total_cost: 99, total_actual_cost: 1.23 }));
  const u = makeUsage({ panelBase: BASE + "/", fetchImpl, now: () => FIXED_NOW, timeZone: TZ });
  const r = await u.todayUsage({ token: SECRET, accountId: "id:7" });
  assert.equal(calls.length, 1);
  const url = new URL(calls[0].url);
  assert.equal(url.origin + url.pathname, BASE + "/usage/stats");
  assert.equal(url.searchParams.get("start_date"), "2026-12-27");
  assert.equal(url.searchParams.get("end_date"), "2026-12-27");
  assert.equal(url.searchParams.get("timezone"), TZ);
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].headers.authorization, `Bearer ${SECRET}`);
  assert.equal(calls[0].url.includes(SECRET), false, "token only in header");
  assert.equal(r.status, "ok");
  assert.equal(r.amount, 1.23);
  assert.equal(r.date, "2026-12-27");
  assert.equal(r.timeZone, TZ);
  assert.equal(r.unit, "USD");
  assert.equal(r.source, "usage_stats");
  assert.equal(r.dayBasis, "requested_timezone");
  assert.equal(r.reason, undefined);
  assert.equal(JSON.stringify(r).includes(SECRET), false);
});

test("todayUsage authoritative zero and direct (unwrapped) payload", async () => {
  const { fetchImpl } = fakeFetch(() => jsonRes(200, { total_requests: 0, total_cost: 5, total_actual_cost: 0 }));
  const u = makeUsage({ panelBase: BASE, fetchImpl, now: () => FIXED_NOW, timeZone: TZ });
  const r = await u.todayUsage({ token: SECRET, accountId: "id:1" });
  assert.equal(r.status, "ok");
  assert.equal(r.amount, 0);
  assert.equal(r.source, "usage_stats");
});

test("todayUsage tiny positive actual cost: primary (wrapped & legacy direct) and fallback preserve raw value, never zero", async () => {
  // 主接口：1e-9 正数保留原值，不被 round8 抹成 0
  let f = fakeFetch(() => ok({ total_actual_cost: 1e-9, total_cost: 0 }));
  let u = makeUsage({ panelBase: BASE, fetchImpl: f.fetchImpl, now: () => FIXED_NOW, timeZone: TZ });
  let r = await u.todayUsage({ token: SECRET, accountId: "id:1" });
  assert.equal(r.status, "ok");
  assert.equal(r.amount, 1e-9);
  assert.equal(Object.is(r.amount, 1e-9), true);
  assert.equal(usdText(r.amount), "<$0.00000001");
  assert.notEqual(usdText(r.amount), "$0.00");
  // 旧版扁平响应（无 data 包装）：同样保留原值
  f = fakeFetch(() => jsonRes(200, { total_actual_cost: 4e-9 }));
  u = makeUsage({ panelBase: BASE, fetchImpl: f.fetchImpl, now: () => FIXED_NOW, timeZone: TZ });
  r = await u.todayUsage({ token: SECRET, accountId: "id:1" });
  assert.equal(r.status, "ok");
  assert.equal(r.amount, 4e-9);
  assert.equal(usdText(r.amount), "<$0.00000001");
  // 备用接口：今日 1e-9 同样保留原值
  f = fakeFetch((url) => (url.includes("/usage/stats?") ? jsonRes(404, {}) : ok({ today_actual_cost: 1e-9 })));
  u = makeUsage({ panelBase: BASE, fetchImpl: f.fetchImpl, now: () => FIXED_NOW, timeZone: TZ });
  r = await u.todayUsage({ token: SECRET, accountId: "id:1" });
  assert.equal(r.status, "ok");
  assert.equal(r.source, "dashboard_stats");
  assert.equal(r.amount, 1e-9);
  assert.equal(usdText(r.amount), "<$0.00000001");
  // 备用接口旧版扁平响应
  f = fakeFetch((url) => (url.includes("/usage/stats?") ? jsonRes(404, {}) : jsonRes(200, { today_actual_cost: 2e-9 })));
  u = makeUsage({ panelBase: BASE, fetchImpl: f.fetchImpl, now: () => FIXED_NOW, timeZone: TZ });
  r = await u.todayUsage({ token: SECRET, accountId: "id:1" });
  assert.equal(r.status, "ok");
  assert.equal(r.amount, 2e-9);
  assert.equal(usdText(r.amount), "<$0.00000001");
  // 零仍原样为 0 / $0.00
  f = fakeFetch(() => ok({ total_actual_cost: 0 }));
  u = makeUsage({ panelBase: BASE, fetchImpl: f.fetchImpl, now: () => FIXED_NOW, timeZone: TZ });
  r = await u.todayUsage({ token: SECRET, accountId: "id:1" });
  assert.equal(r.amount, 0);
  assert.equal(usdText(r.amount), "$0.00");
  // 旧宿主文本卡路径（readUsage）也显示小于阈值，而不是 $0.00
  f = fakeFetch(() => ok({ total_actual_cost: 1e-9 }));
  u = makeUsage({ panelBase: BASE, fetchImpl: f.fetchImpl, now: () => FIXED_NOW, timeZone: TZ });
  const card = await u.readUsage({ me: { id: 1, email: "u@x.com", balance: 5, concurrency: 2 }, token: SECRET, nowMs: FIXED_NOW });
  assert.equal(rowOf(card, "今日已用").display, "<$0.00000001");
  assert.notEqual(rowOf(card, "今日已用").display, "$0.00");
  // 常见金额仍按原格式（round8 既有行为不变）
  f = fakeFetch(() => ok({ total_actual_cost: 1.234567899 }));
  u = makeUsage({ panelBase: BASE, fetchImpl: f.fetchImpl, now: () => FIXED_NOW, timeZone: TZ });
  r = await u.todayUsage({ token: SECRET, accountId: "id:1" });
  assert.equal(r.amount, 1.2345679);
  assert.equal(usdText(r.amount), "$1.23");
});

test("todayUsage fallback: usage/stats 404 -> dashboard/stats today_actual_cost, bounded to 2 requests", async () => {
  const { fetchImpl, calls } = fakeFetch((url) => {
    if (url.includes("/usage/stats?")) return jsonRes(404, { message: "not found" });
    if (url.endsWith("/usage/dashboard/stats")) return ok({ today_actual_cost: 2.5, today_cost: 77 });
    return jsonRes(500, {});
  });
  const u = makeUsage({ panelBase: BASE, fetchImpl, now: () => FIXED_NOW, timeZone: TZ });
  const r = await u.todayUsage({ token: SECRET, accountId: "id:1" });
  assert.equal(calls.length, 2);
  assert.equal(new URL(calls[0].url).pathname, "/api/v1/usage/stats");
  assert.equal(new URL(calls[1].url).pathname, "/api/v1/usage/dashboard/stats");
  assert.equal(calls[1].url.startsWith(BASE), true);
  assert.equal(r.status, "ok");
  assert.equal(r.amount, 2.5);
  assert.equal(r.source, "dashboard_stats");
  assert.equal(r.dayBasis, "server_timezone");
  assert.equal(r.date, "2026-12-27");
});

test("todayUsage failures: both endpoints fail -> unknown, never throws, no zero invented", async () => {
  const { fetchImpl, calls } = fakeFetch(() => jsonRes(503, { message: "down" }));
  const u = makeUsage({ panelBase: BASE, fetchImpl, now: () => FIXED_NOW, timeZone: TZ });
  const r = await u.todayUsage({ token: SECRET, accountId: "id:1" });
  assert.equal(calls.length, 2);
  assert.equal(r.status, "unknown");
  assert.equal(r.amount, null);
  assert.equal(r.source, null);
  assert.match(r.reason, /usage_stats:http_503/);
  assert.match(r.reason, /dashboard_stats:http_503/);
  assert.equal(JSON.stringify(r).includes(SECRET), false);
});

test("todayUsage does not fall back on auth/rate-limit failures or aborted signal", async () => {
  for (const status of [401, 429]) {
    const { fetchImpl, calls } = fakeFetch(() => jsonRes(status, { message: "no" }));
    const u = makeUsage({ panelBase: BASE, fetchImpl, now: () => FIXED_NOW, timeZone: TZ, failureTtlMs: 0 });
    const r = await u.todayUsage({ token: SECRET, accountId: "id:1" });
    assert.equal(calls.length, 1, `status ${status}: no second request`);
    assert.equal(r.status, "unknown");
    assert.match(r.reason, new RegExp(`usage_stats:http_${status}`));
  }
  const ac = new AbortController();
  ac.abort();
  const { fetchImpl, calls } = fakeFetch(() => ok({ total_actual_cost: 1 }));
  const u = makeUsage({ panelBase: BASE, fetchImpl, now: () => FIXED_NOW, timeZone: TZ, failureTtlMs: 0 });
  const r = await u.todayUsage({ token: SECRET, accountId: "id:1", signal: ac.signal });
  assert.equal(r.status, "unknown");
  assert.equal(calls.length, 1);
  assert.match(r.reason, /aborted/);
});

test("todayUsage refuses envelope errors / missing fields / negative values / standard-only cost", async () => {
  const cases = [
    { name: "business code nonzero", primary: [200, { code: 50001, message: "denied", data: { total_actual_cost: 9 } }] },
    { name: "only total_cost", primary: [200, { data: { total_cost: 3, total_requests: 2 } }] },
    { name: "only today_cost", primary: [200, { data: { today_cost: 4 } }] },
    { name: "negative", primary: [200, { data: { total_actual_cost: -1 } }] },
    { name: "string amount", primary: [200, { data: { total_actual_cost: "1.2" } }] },
    { name: "invalid json", primary: [200, "<html>oops</html>"] },
  ];
  for (const c of cases) {
    const { fetchImpl, calls } = fakeFetch((url) => {
      if (url.includes("/usage/stats?")) return jsonRes(c.primary[0], c.primary[1]);
      return ok({ today_actual_cost: 2 });
    });
    const u = makeUsage({ panelBase: BASE, fetchImpl, now: () => FIXED_NOW, timeZone: TZ, failureTtlMs: 0 });
    const r = await u.todayUsage({ token: SECRET, accountId: "id:1" });
    assert.equal(calls.length, 2, c.name);
    assert.equal(r.status, "ok", c.name);
    assert.equal(r.amount, 2, c.name);
    assert.equal(r.source, "dashboard_stats", c.name);
  }
  for (const dash of [{ today_cost: 1 }, { today_actual_cost: -0.1 }, { today_actual_cost: null }, {}]) {
    const { fetchImpl } = fakeFetch((url) => (url.includes("/usage/stats?") ? ok({ total_cost: 5 }) : ok(dash)));
    const u = makeUsage({ panelBase: BASE, fetchImpl, now: () => FIXED_NOW, timeZone: TZ, failureTtlMs: 0 });
    const r = await u.todayUsage({ token: SECRET, accountId: "id:1" });
    assert.equal(r.status, "unknown", JSON.stringify(dash));
    assert.equal(r.amount, null);
  }
});

test("business failure flags success:false / ok:false never adopt embedded amounts; existing fallback applies", async () => {
  assert.match(envelopeError({ success: false, message: "maintenance" }), /^success=false:maintenance$/);
  assert.equal(envelopeError({ success: false }), "success=false");
  assert.equal(envelopeError({ ok: false }), "ok=false");
  assert.match(envelopeError({ ok: false, error: "boom" }), /^ok=false:boom$/);
  assert.equal(envelopeError({ success: false, code: 0 }), "success=false");
  assert.equal(envelopeError({ success: true, ok: true, code: 0 }), "");
  assert.equal(envelopeError({ success: true, code: 0 }), "");
  // 主接口 success:false / ok:false 带内嵌金额：不采纳，按原有回退走 dashboard
  for (const primary of [
    { success: false, message: "maintenance", data: { total_actual_cost: 5 } },
    { ok: false, data: { total_actual_cost: 6 } },
    { success: false, code: 0, data: { total_actual_cost: 5 } },
    { ok: false, total_actual_cost: 7 }, // 旧版扁平响应
  ]) {
    const f = fakeFetch((url) => (url.includes("/usage/stats?") ? jsonRes(200, primary) : ok({ today_actual_cost: 2 })));
    const u = makeUsage({ panelBase: BASE, fetchImpl: f.fetchImpl, now: () => FIXED_NOW, timeZone: TZ, failureTtlMs: 0 });
    const r = await u.todayUsage({ token: SECRET, accountId: "id:1" });
    assert.equal(f.calls.length, 2, JSON.stringify(primary));
    assert.equal(r.status, "ok", JSON.stringify(primary));
    assert.equal(r.amount, 2, `must use fallback 2, not embedded ${JSON.stringify(primary)}`);
    assert.equal(r.source, "dashboard_stats");
  }
  // 备用接口同样明确业务失败且内嵌金额：unknown，不采纳任何内嵌值
  for (const fallback of [
    { success: false, message: "nope", data: { today_actual_cost: 8 } },
    { ok: false, data: { today_actual_cost: 9 } },
    { ok: false, today_actual_cost: 10 }, // 旧版扁平响应
  ]) {
    const f = fakeFetch((url) => (url.includes("/usage/stats?") ? jsonRes(200, { success: false, data: { total_actual_cost: 5 } }) : jsonRes(200, fallback)));
    const u = makeUsage({ panelBase: BASE, fetchImpl: f.fetchImpl, now: () => FIXED_NOW, timeZone: TZ, failureTtlMs: 0 });
    const r = await u.todayUsage({ token: SECRET, accountId: "id:1" });
    assert.equal(f.calls.length, 2);
    assert.equal(r.status, "unknown", JSON.stringify(fallback));
    assert.equal(r.amount, null);
    assert.match(r.reason, /usage_stats:api_error/);
    assert.match(r.reason, /dashboard_stats:api_error/);
  }
  // 明确成功（success:true / ok:true）不受影响
  for (const body of [
    { success: true, code: 0, data: { total_actual_cost: 0.5 } },
    { ok: true, data: { total_actual_cost: 0.5 } },
  ]) {
    const f = fakeFetch(() => jsonRes(200, body));
    const u = makeUsage({ panelBase: BASE, fetchImpl: f.fetchImpl, now: () => FIXED_NOW, timeZone: TZ });
    const r = await u.todayUsage({ token: SECRET, accountId: "id:1" });
    assert.equal(r.status, "ok");
    assert.equal(r.amount, 0.5);
    assert.equal(f.calls.length, 1);
  }
});

test("todayUsage network error -> fallback dashboard ok; missing token/base never fetch", async () => {
  const { fetchImpl, calls } = fakeFetch((url) => {
    if (url.includes("/usage/stats?")) throw new Error("socket hang up");
    return ok({ today_actual_cost: 0.5 });
  });
  const u = makeUsage({ panelBase: BASE, fetchImpl, now: () => FIXED_NOW, timeZone: TZ });
  const r = await u.todayUsage({ token: SECRET, accountId: "id:1" });
  assert.equal(r.status, "ok");
  assert.equal(r.amount, 0.5);
  assert.equal(calls.length, 2);
  const { fetchImpl: f2, calls: c2 } = fakeFetch(() => ok({ total_actual_cost: 1 }));
  const u2 = makeUsage({ panelBase: BASE, fetchImpl: f2, now: () => FIXED_NOW, timeZone: TZ });
  assert.equal((await u2.todayUsage({ token: "", accountId: "id:1" })).reason, "no_token");
  assert.equal(c2.length, 0);
  const u3 = makeUsage({ fetchImpl: f2, now: () => FIXED_NOW });
  assert.equal((await u3.todayUsage({ token: SECRET, accountId: "id:1" })).reason, "no_endpoint");
  assert.equal(c2.length, 0);
});

test("todayUsage timeout is finite and never throws; external abort skips fallback", async () => {
  const calls = [];
  const hangingFetch = (url, init) => {
    calls.push(url);
    return new Promise((_, reject) => {
      const fail = () => {
        const err = new Error("timed out");
        err.name = init.signal?.reason?.name || "AbortError";
        reject(err);
      };
      if (init.signal?.aborted) fail();
      else init.signal?.addEventListener("abort", fail, { once: true });
    });
  };
  const u = makeUsage({ panelBase: BASE, fetchImpl: hangingFetch, now: () => FIXED_NOW, timeZone: TZ, timeoutMs: 20, failureTtlMs: 0 });
  const started = Date.now();
  const r = await u.todayUsage({ token: SECRET, accountId: "id:1" });
  const elapsed = Date.now() - started;
  assert.equal(r.status, "unknown");
  assert.match(r.reason, /usage_stats:timeout/);
  assert.match(r.reason, /dashboard_stats:timeout/);
  assert.equal(calls.length, 2);
  assert.ok(elapsed < 1500, `timeout should be short, took ${elapsed}ms`);
  const ac = new AbortController();
  ac.abort();
  let n = 0;
  const abortingFetch = () => {
    n++;
    const err = new Error("aborted"); err.name = "AbortError";
    return Promise.reject(err);
  };
  const u2 = makeUsage({ panelBase: BASE, fetchImpl: abortingFetch, now: () => FIXED_NOW, timeZone: TZ, failureTtlMs: 0 });
  const r2 = await u2.todayUsage({ token: SECRET, accountId: "id:1", signal: ac.signal });
  assert.equal(r2.status, "unknown");
  assert.equal(n, 1);
  assert.match(r2.reason, /aborted/);
});

// ---------------------------------------------------------------- 缓存、跨日、账户隔离

test("cache: hit within TTL, refresh after TTL, bounded entries, failure cached briefly", async () => {
  let amount = 1.0;
  const { fetchImpl, calls } = fakeFetch(() => ok({ total_actual_cost: amount }));
  const u = makeUsage({ panelBase: BASE, fetchImpl, now: () => FIXED_NOW, timeZone: TZ, cacheTtlMs: 30000, failureTtlMs: 30000, cacheMax: 2 });
  const a1 = await u.todayUsage({ token: SECRET, accountId: "id:1", nowMs: FIXED_NOW });
  amount = 9;
  const a2 = await u.todayUsage({ token: SECRET, accountId: "id:1", nowMs: FIXED_NOW + 10000 });
  assert.equal(calls.length, 1);
  assert.equal(a1.amount, 1.0);
  assert.equal(a2.amount, 1.0);
  assert.equal(a2.cached, true);
  const a3 = await u.todayUsage({ token: SECRET, accountId: "id:1", nowMs: FIXED_NOW + 31000 });
  assert.equal(calls.length, 2);
  assert.equal(a3.amount, 9);
  await u.todayUsage({ token: "t2", accountId: "id:2", nowMs: FIXED_NOW });
  await u.todayUsage({ token: "t3", accountId: "id:3", nowMs: FIXED_NOW });
  const before = calls.length;
  await u.todayUsage({ token: SECRET, accountId: "id:1", nowMs: FIXED_NOW });
  assert.equal(calls.length, before + 1, "evicted account refetches");
  const fails = fakeFetch(() => jsonRes(500, {}));
  const uf = makeUsage({ panelBase: BASE, fetchImpl: fails.fetchImpl, now: () => FIXED_NOW, timeZone: TZ, failureTtlMs: 30000, cacheTtlMs: 30000 });
  const f1 = await uf.todayUsage({ token: SECRET, accountId: "id:1", nowMs: FIXED_NOW });
  const f2 = await uf.todayUsage({ token: SECRET, accountId: "id:1", nowMs: FIXED_NOW + 5000 });
  assert.equal(fails.calls.length, 2);
  assert.equal(f1.status, "unknown");
  assert.equal(f2.status, "unknown");
  assert.equal(f2.cached, true);
  await uf.todayUsage({ token: SECRET, accountId: "id:1", nowMs: FIXED_NOW + 31000 });
  assert.equal(fails.calls.length, 4);
});

test("cross-day: date parameter and cache advance at local midnight in Asia/Shanghai", async () => {
  const { fetchImpl, calls } = fakeFetch((url) => {
    const d = new URL(url).searchParams.get("start_date");
    return ok({ total_actual_cost: d === "2026-12-27" ? 3 : 0.5 });
  });
  const u = makeUsage({ panelBase: BASE, fetchImpl, now: () => FIXED_NOW, timeZone: TZ });
  const beforeMidnight = Date.UTC(2026, 11, 27, 15, 59, 0); // 23:59 +08:00
  const afterMidnight = Date.UTC(2026, 11, 27, 16, 1, 0);   // 00:01 +08:00
  const a = await u.todayUsage({ token: SECRET, accountId: "id:1", nowMs: beforeMidnight });
  const b = await u.todayUsage({ token: SECRET, accountId: "id:1", nowMs: afterMidnight });
  assert.equal(calls.length, 2);
  assert.equal(new URL(calls[0].url).searchParams.get("start_date"), "2026-12-27");
  assert.equal(new URL(calls[0].url).searchParams.get("end_date"), "2026-12-27");
  assert.equal(new URL(calls[1].url).searchParams.get("start_date"), "2026-12-28");
  assert.equal(new URL(calls[1].url).searchParams.get("end_date"), "2026-12-28");
  assert.equal(a.date, "2026-12-27");
  assert.equal(a.amount, 3);
  assert.equal(b.date, "2026-12-28");
  assert.equal(b.amount, 0.5);
  assert.equal(b.cached, undefined);
});

test("account isolation: different accounts never share cached today usage", async () => {
  const { fetchImpl, calls } = fakeFetch((url, init) => {
    const token = String(init.headers.authorization).replace(/^Bearer /, "");
    return ok({ total_actual_cost: token === "tok-A" ? 1.11 : 2.22 });
  });
  const u = makeUsage({ panelBase: BASE, fetchImpl, now: () => FIXED_NOW, timeZone: TZ });
  const a = await u.todayUsage({ token: "tok-A", accountId: "id:1", nowMs: FIXED_NOW });
  const b = await u.todayUsage({ token: "tok-B", accountId: "id:2", nowMs: FIXED_NOW });
  const a2 = await u.todayUsage({ token: "tok-A", accountId: "id:1", nowMs: FIXED_NOW + 1000 });
  assert.equal(a.amount, 1.11);
  assert.equal(b.amount, 2.22);
  assert.equal(a2.amount, 1.11);
  assert.equal(a2.cached, true);
  assert.equal(calls.length, 2);
});

// ---------------------------------------------------------------- 采样存储、重启、有限性

test("samples persist across instances via shared store; net change only when a previous reading exists", async () => {
  const shared = createMemoryStore();
  let fail = false;
  const { fetchImpl } = fakeFetch(() => (fail ? jsonRes(503, {}) : ok({ total_actual_cost: 1.23 })));
  const opts = { panelBase: BASE, fetchImpl, now: () => FIXED_NOW, timeZone: TZ, storage: shared, cacheTtlMs: 0, failureTtlMs: 0 };
  const me = (balance) => ({ id: 7, email: "u@example.com", balance, concurrency: 5 });
  // 进程 1：今日已用 1.23，记录首个余额样本 12.34
  const c1 = await makeUsage(opts).readUsage({ me: me(12.34), token: SECRET, nowMs: FIXED_NOW });
  assert.equal(rowOf(c1, "今日已用").display, "$1.23");
  assert.equal(rowOf(c1, "余额走势").display, "$12.34 · 仅 1 次读数 · 12:00 · 待更多读数形成走势");
  // 模拟重启：新实例同一 store；今日接口失败，余额 10.00 -> 净变动 -2.34 单列 + 走势 2 个样本
  fail = true;
  const c2 = await makeUsage(opts).readUsage({ me: me(10.00), token: SECRET, nowMs: FIXED_NOW + 10 * MIN });
  assert.equal(rowOf(c2, "今日已用").display, "不可用");
  assert.equal(rowOf(c2, "余额净变动").display, "-$2.34（自上次读数）");
  const trend = rowOf(c2, "余额走势").display;
  assert.match(trend, /2 次读数/);
  assert.match(trend, /\$12\.34 → \$10\.00/);
  assert.match(trend, /12:00–12:10/);
  assert.equal(c2.balance, "10.00 USD");
  assertHostCardShape(c2);
  // 没有持久 store 的新实例：重启后无上次样本，不显示净变动，走势从 1 个样本重新开始
  const c3 = await makeUsage({ ...opts, storage: createMemoryStore() }).readUsage({ me: me(10.00), token: SECRET, nowMs: FIXED_NOW + 10 * MIN });
  assert.equal(rowOf(c3, "今日已用").display, "不可用");
  assert.equal(c3.windows.some((w) => w.name === "余额净变动"), false);
  assert.match(rowOf(c3, "余额走势").display, /仅 1 次读数/);
});

test("sample storage is bounded by max points, window, account count and isolates accounts/units", async () => {
  const shared = createMemoryStore();
  const { fetchImpl } = fakeFetch(() => ok({ total_actual_cost: 0 }));
  const u = createNyroUsage({ panelBase: BASE, fetchImpl, now: () => FIXED_NOW, timeZone: TZ, storage: shared, sampleGapMs: 0, sampleMax: 3 });
  for (const bal of [10, 11, 12, 13, 14]) {
    await u.readUsage({ me: { id: 1, email: "a@x.com", balance: bal, concurrency: 1 }, token: SECRET, nowMs: FIXED_NOW + bal * MIN });
  }
  const stored = u.getSamples();
  const keys = Object.keys(stored);
  assert.equal(keys.length, 1);
  assert.deepEqual(stored[keys[0]].samples.map((s) => s.a), [12, 13, 14]);
  const card = await u.readUsage({ me: { id: 1, email: "a@x.com", balance: 15, concurrency: 1 }, token: SECRET, nowMs: FIXED_NOW + 20 * MIN });
  assert.match(rowOf(card, "余额走势").display, /3 次读数/);
  assert.match(rowOf(card, "余额走势").display, /\$13\.00 → \$15\.00/);
  // 账户隔离 + 单位隔离
  await u.readUsage({ me: { id: 2, email: "b@x.com", balance: 100, concurrency: 1 }, token: SECRET, nowMs: FIXED_NOW + 30 * MIN });
  await u.readUsage({ me: { id: 2, email: "b@x.com", balance: 50, unit: "CNY", concurrency: 1 }, token: SECRET, nowMs: FIXED_NOW + 31 * MIN });
  const st2 = u.getSamples();
  assert.equal(Object.keys(st2).length, 3);
  const cn = Object.values(st2).find((v) => v.unit === "CNY");
  assert.deepEqual(cn.samples.map((s) => s.a), [50]);
  // 账户数量上限：storeMaxAccounts=2 时只保留最近的两个
  const shared2 = createMemoryStore();
  const u2 = createNyroUsage({ panelBase: BASE, fetchImpl, now: () => FIXED_NOW, timeZone: TZ, storage: shared2, storeMaxAccounts: 2 });
  for (let i = 1; i <= 3; i++) await u2.readUsage({ me: { id: i, email: `u${i}@x.com`, balance: 10 + i, concurrency: 1 }, token: SECRET, nowMs: FIXED_NOW + i * MIN });
  assert.equal(Object.keys(u2.getSamples()).length, 2);
  // 窗口裁剪：sampleWindowMs 1 秒，隔 2 秒后旧点被删
  const shared3 = createMemoryStore();
  const u3 = createNyroUsage({ panelBase: BASE, fetchImpl, now: () => FIXED_NOW, timeZone: TZ, storage: shared3, sampleWindowMs: 1000 });
  await u3.readUsage({ me: { id: 9, email: "w@x.com", balance: 5, concurrency: 1 }, token: SECRET, nowMs: FIXED_NOW });
  const cw = await u3.readUsage({ me: { id: 9, email: "w@x.com", balance: 4, concurrency: 1 }, token: SECRET, nowMs: FIXED_NOW + 2000 });
  assert.match(rowOf(cw, "余额走势").display, /仅 1 次读数/);
});

test("file store: persists samples across instances without storing email or token; corrupt file degrades safely", async () => {
  const here = fileURLToPath(new URL(".", import.meta.url));
  const dir = join(here, `.tmp-usage-${process.pid}`);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "usage-samples.json");
  try {
    let fail = false;
    const { fetchImpl } = fakeFetch(() => (fail ? jsonRes(500, {}) : ok({ total_actual_cost: 0.5 })));
    const opts = { panelBase: BASE, fetchImpl, now: () => FIXED_NOW, timeZone: TZ, storage: createFileStore(file), cacheTtlMs: 0, failureTtlMs: 0 };
    const me = (b) => ({ id: 3, email: "private@example.com", balance: b, concurrency: 2 });
    const c1 = await createNyroUsage(opts).readUsage({ me: me(8), token: SECRET, nowMs: FIXED_NOW });
    assert.equal(rowOf(c1, "今日已用").display, "$0.50");
    assert.equal(existsSync(file), true);
    const raw = readFileSync(file, "utf8");
    assert.equal(raw.includes(SECRET), false, "no token in sample file");
    assert.equal(raw.includes("private@example.com"), false, "no email in sample file");
    assert.equal(raw.includes("\"a\":8"), true);
    // 重启：同文件读到旧样本
    fail = true;
    const c2 = await createNyroUsage(opts).readUsage({ me: me(6), token: SECRET, nowMs: FIXED_NOW + 10 * MIN });
    assert.equal(rowOf(c2, "今日已用").display, "不可用");
    assert.equal(rowOf(c2, "余额净变动").display, "-$2.00（自上次读数）");
    assert.match(rowOf(c2, "余额走势").display, /2 次读数/);
    // 损坏文件：不抛错，按空状态重新开始采样并覆盖为合法 JSON
    const badFile = join(dir, "bad.json");
    writeFileSync(badFile, "{not json", "utf8");
    const c3 = await createNyroUsage({ ...opts, storage: createFileStore(badFile) }).readUsage({ me: me(7), token: SECRET, nowMs: FIXED_NOW });
    assert.equal(c3.balance, "7.00 USD");
    assert.match(rowOf(c3, "余额走势").display, /仅 1 次读数/);
    assert.equal(rowOf(c3, "今日已用").display, "不可用");
    const repaired = JSON.parse(readFileSync(badFile, "utf8"));
    assert.equal(repaired.version, 1);
    assert.equal(Object.keys(repaired.accounts).length, 1);
    // 目录不存在时自动创建
    const nestedFile = join(dir, "missing", "nested", "samples.json");
    const c4 = await createNyroUsage({ ...opts, storage: createFileStore(nestedFile) }).readUsage({ me: me(7), token: SECRET, nowMs: FIXED_NOW });
    assert.equal(c4.balance, "7.00 USD");
    assert.equal(existsSync(nestedFile), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("defaultStorePath: explicit env, XDG state, platform defaults", () => {
  assert.equal(defaultStorePath({ NYRO_USAGE_STATE: "C:/x/state.json" }, "linux").endsWith("state.json"), true);
  const xdg = defaultStorePath({ XDG_STATE_HOME: "/tmp/xdg-state" }, "linux");
  assert.equal(xdg.includes("magpie-nyro"), true);
  assert.equal(xdg.includes("usage-samples.json"), true);
  const win = defaultStorePath({ LOCALAPPDATA: "C:/Users/x/AppData/Local" }, "win32");
  assert.equal(win.includes("magpie-nyro"), true);
  const mac = defaultStorePath({}, "darwin");
  assert.equal(mac.includes("Application Support") || mac.includes("magpie-nyro"), true);
});

// ---------------------------------------------------------------- readUsage 组装 + 充值/降级

test("readUsage normal: text rows for real today deduction, real sample sparkline and concurrency", async () => {
  const { fetchImpl, calls } = fakeFetch((url) => ok(url.includes("/usage/stats?") ? { total_cost: 50, total_actual_cost: 1.23 } : { today_actual_cost: 99 }));
  const u = makeUsage({ panelBase: BASE, fetchImpl, now: () => FIXED_NOW, timeZone: TZ });
  const me = { id: 7, email: "u@example.com", balance: 12.34, concurrency: 5 };
  const card = await u.readUsage({ me, token: SECRET, accountId: "u@example.com", nowMs: FIXED_NOW });
  assert.deepEqual(card, {
    plan: null,
    user: "u@example.com",
    balance: "12.34 USD",
    windows: [
      { name: "今日已用", display: "$1.23", aside: true },
      { name: "余额走势", display: "$12.34 · 仅 1 次读数 · 12:00 · 待更多读数形成走势", aside: true },
      { name: "并发上限", display: "5", aside: true },
    ],
  });
  assert.equal(calls.length, 1, "primary success must not call dashboard fallback");
  assertHostCardShape(card);
  assert.equal(JSON.stringify(card).includes(SECRET), false);
});

test("recharge / check-in balance jumps never alter or fake today consumption", async () => {
  let balance = 12.34;
  let actual = 1.23;
  const { fetchImpl } = fakeFetch(() => ok({ total_actual_cost: actual }));
  const u = makeUsage({ panelBase: BASE, fetchImpl, now: () => FIXED_NOW, timeZone: TZ, cacheTtlMs: 0, sampleGapMs: 0 });
  const me = () => ({ id: 7, email: "u@example.com", balance, concurrency: 5 });
  const a = await u.readUsage({ me: me(), token: SECRET, nowMs: FIXED_NOW });
  assert.equal(rowOf(a, "今日已用").display, "$1.23");
  // 充值/签到 +10：今日已用仍取接口的 1.23，不显示净变动；走势只反映真实余额变化
  balance += 10;
  const b = await u.readUsage({ me: me(), token: SECRET, nowMs: FIXED_NOW + MIN });
  assert.equal(b.balance, "22.34 USD");
  assert.equal(rowOf(b, "今日已用").display, "$1.23");
  assert.equal(b.windows.some((w) => w.name === "余额净变动"), false);
  assert.match(rowOf(b, "余额走势").display, /\$12\.34 → \$22\.34/);
  assert.match(rowOf(b, "余额走势").display, /2 次读数/);
  // 余额下降也不当作消费：接口报 0 就显示 0.00
  balance = 20;
  actual = 0;
  const c = await u.readUsage({ me: me(), token: SECRET, nowMs: FIXED_NOW + 2 * MIN });
  assert.equal(rowOf(c, "今日已用").display, "$0.00");
  assert.equal(c.windows.some((w) => w.name === "余额净变动"), false);
  assertHostCardShape(c);
});

test("readUsage degraded: today unavailable + separate net-change row from previous real reading (negative and recharge)", async () => {
  let fail = false;
  let balance = 12.34;
  const { fetchImpl, calls } = fakeFetch(() => (fail ? jsonRes(503, {}) : ok({ total_actual_cost: 1.23 })));
  const u = makeUsage({ panelBase: BASE, fetchImpl, now: () => FIXED_NOW, timeZone: TZ, cacheTtlMs: 0, failureTtlMs: 0, sampleGapMs: 0 });
  const me = () => ({ id: 7, email: "u@example.com", balance, concurrency: 5 });
  const first = await u.readUsage({ me: me(), token: SECRET, nowMs: FIXED_NOW });
  assert.equal(rowOf(first, "今日已用").display, "$1.23");
  fail = true;
  balance = 10.00;
  const second = await u.readUsage({ me: me(), token: SECRET, nowMs: FIXED_NOW + MIN });
  assert.equal(rowOf(second, "今日已用").display, "不可用");
  assert.equal(rowOf(second, "余额净变动").display, "-$2.34（自上次读数）");
  assert.equal(second.balance, "10.00 USD");
  assert.match(rowOf(second, "余额走势").display, /\$12\.34 → \$10\.00 · 2 次读数/);
  assert.equal(rowOf(second, "并发上限").display, "5");
  assertHostCardShape(second);
  // 失败时的充值：余额净变动为正但仍是“自上次读数”的独立行，不是今日已用
  balance = 20.00;
  const third = await u.readUsage({ me: me(), token: SECRET, nowMs: FIXED_NOW + 2 * MIN });
  assert.equal(rowOf(third, "今日已用").display, "不可用");
  assert.equal(rowOf(third, "余额净变动").display, "+$10.00（自上次读数）");
  assert.equal(rowOf(third, "余额走势").display.includes("+$"), false);
  assert.equal(calls.length, 5, "1 primary success + 2+2 fallback attempts");
});

test("net change is isolated per account, per balance unit; zero net shows explicitly", async () => {
  let fail = false;
  const { fetchImpl } = fakeFetch(() => (fail ? jsonRes(500, {}) : ok({ total_actual_cost: 0 })));
  const u = makeUsage({ panelBase: BASE, fetchImpl, now: () => FIXED_NOW, timeZone: TZ, cacheTtlMs: 0, failureTtlMs: 0, sampleGapMs: 0 });
  const A = (balance, unit = "USD") => ({ id: 1, email: "a@x.com", balance, concurrency: 2, ...(unit === "USD" ? {} : { unit }) });
  const B = (balance) => ({ id: 2, email: "b@x.com", balance, concurrency: 2 });
  await u.readUsage({ me: A(12.34), token: SECRET, nowMs: FIXED_NOW });
  await u.readUsage({ me: B(100), token: SECRET, nowMs: FIXED_NOW });
  fail = true;
  const a = await u.readUsage({ me: A(10), token: SECRET, nowMs: FIXED_NOW + MIN });
  const b = await u.readUsage({ me: B(90), token: SECRET, nowMs: FIXED_NOW + MIN });
  assert.equal(rowOf(a, "余额净变动").display, "-$2.34（自上次读数）");
  assert.equal(rowOf(b, "余额净变动").display, "-$10.00（自上次读数）");
  // 同账号余额没变 -> 净变动 0 明确显示
  await u.readUsage({ me: A(10), token: SECRET, nowMs: FIXED_NOW + 2 * MIN });
  const z = await u.readUsage({ me: A(10), token: SECRET, nowMs: FIXED_NOW + 3 * MIN });
  assert.equal(rowOf(z, "余额净变动").display, "$0.00（自上次读数）");
  // 单位变化 -> 新序列，不跨单位算净变动
  const c = await u.readUsage({ me: A(10, "CNY"), token: SECRET, nowMs: FIXED_NOW + 4 * MIN });
  assert.equal(c.balance, "10.00 CNY");
  assert.equal(c.windows.some((w) => w.name === "余额净变动"), false);
  assert.match(rowOf(c, "余额走势").display, /仅 1 次读数/);
});

test("fallback dashboard value is shown as today used; zero fallback is $0.00", async () => {
  const { fetchImpl } = fakeFetch((url) => (url.includes("/usage/stats?") ? jsonRes(404, {}) : ok({ today_actual_cost: 2.5 })));
  const u = makeUsage({ panelBase: BASE, fetchImpl, now: () => FIXED_NOW, timeZone: TZ });
  const card = await u.readUsage({ me: { email: "u@x", balance: 5, concurrency: 1 }, token: SECRET, nowMs: FIXED_NOW });
  assert.equal(rowOf(card, "今日已用").display, "$2.50");
  const zero = fakeFetch((url) => (url.includes("/usage/stats?") ? jsonRes(404, {}) : ok({ today_actual_cost: 0 })));
  const u2 = makeUsage({ panelBase: BASE, fetchImpl: zero.fetchImpl, now: () => FIXED_NOW, timeZone: TZ });
  const card2 = await u2.readUsage({ me: { email: "u@x", balance: 5, concurrency: 1 }, token: SECRET, nowMs: FIXED_NOW });
  assert.equal(rowOf(card2, "今日已用").display, "$0.00");
});

test("cross-day readUsage: today row refreshes, sparkline range spans dates", async () => {
  const { fetchImpl } = fakeFetch((url) => {
    const d = new URL(url).searchParams.get("start_date");
    return ok({ total_actual_cost: d === "2026-12-27" ? 3 : 0.5 });
  });
  const u = makeUsage({ panelBase: BASE, fetchImpl, now: () => FIXED_NOW, timeZone: TZ });
  const t1 = Date.UTC(2026, 11, 27, 15, 59, 0); // 12-27 23:59 +08
  const t2 = Date.UTC(2026, 11, 27, 16, 1, 0);  // 12-28 00:01 +08
  const a = await u.readUsage({ me: { id: 1, email: "u@x", balance: 12, concurrency: 1 }, token: SECRET, nowMs: t1 });
  assert.equal(rowOf(a, "今日已用").display, "$3.00");
  assert.equal(rowOf(a, "余额走势").display, "$12.00 · 仅 1 次读数 · 23:59 · 待更多读数形成走势");
  const b = await u.readUsage({ me: { id: 1, email: "u@x", balance: 11, concurrency: 1 }, token: SECRET, nowMs: t2 });
  assert.equal(rowOf(b, "今日已用").display, "$0.50");
  const trend = rowOf(b, "余额走势").display;
  assert.match(trend, /12-27 23:59–12-28 00:01/);
  assert.match(trend, /\$12\.00 → \$11\.00 · 2 次读数/);
  assert.equal(b.windows.some((w) => w.name === "余额净变动"), false);
});

test("readUsage balance missing still preserves concurrency and today used via text rows", async () => {
  const { fetchImpl } = fakeFetch(() => ok({ total_actual_cost: 1.23 }));
  const u = makeUsage({ panelBase: BASE, fetchImpl, now: () => FIXED_NOW, timeZone: TZ });
  const card = await u.readUsage({ me: { email: "u@x", concurrency: 4 }, token: SECRET, nowMs: FIXED_NOW });
  assert.equal(card.balance, undefined);
  assert.equal(card.windows.some((w) => w.name === "余额走势"), false);
  assert.deepEqual(card.windows.map((w) => [w.name, w.display, w.aside]), [["今日已用", "$1.23", true], ["并发上限", "4", true]]);
  assertHostCardShape(card);
});

test("helpers: unwrapData / envelopeError / internal invariants", () => {
  assert.deepEqual(unwrapData({ code: 0, data: { a: 1 } }), { a: 1 });
  assert.deepEqual(unwrapData({ a: 1 }), { a: 1 });
  assert.equal(envelopeError({ code: 0 }), "");
  assert.match(envelopeError({ code: 7, message: "bad" }), /code=7:bad/);
  assert.equal(DEFAULT_UNIT, "USD");
  assert.equal(DEFAULT_FAILURE_TTL_MS, 30000);
  assert.equal(USAGE_CACHE_MAX, 24);
  assert.equal(_internal.finiteNumber("3.5"), 3.5);
  assert.equal(_internal.finiteNumber(null), null);
});