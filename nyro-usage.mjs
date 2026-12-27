// magpie-plugin-nyro · 用量与余额展示（用量卡片数据层）
//
// 宿主契约（yetone/magpie 源码 + host-check 复核）：
//   * auth.usage 只认 kind/plan/user/until/renew/balance/error/windows/resets/signIn/actions。
//   * 原生余额走势（balance_history.go noteCardHistory + app.js balanceCurve）只对
//     Balance!="" && len(Windows)==0 && len(BalanceParts)==0 的卡片记录余额点；任何 window
//     （包括 aside 文本行）都会阻断原生余额历史/曲线。
//   * 动态 plan 会经 keepPluginPlan 写入 logins.json 并触发 OnPlan / 路由缓存清理，不能当展示字段。
//   * 宿主没有既安全又能动态更新“今日已用”的余额-only 展示字段。
// 因此本模块采用 lead 指定的备选方案：
//   * 返回文本型 aside 窗口（无 used/limit/amount/balance/unit，不伪造额度、不进 credits-daily）：
//       - 今日已用：来自 Sub2API 当天实际扣费；不可用就写“不可用”
//       - 余额净变动：仅在今日已用不可用且有本插件上一次真实余额读数时单列，明确“自上次读数”，绝不冒充消费
//       - 余额走势：本插件保存的真实余额采样画成 Unicode 文本迷你走势图（含首尾金额、样本数与时间范围）
//       - 并发上限：保持原有展示
//   * 顶层 balance 仍返回纯金额文本（“12.34 USD”），卡片显示真实余额并供告警/路由读取；plan 为 null。
//
// 数据来源（Wei-Shaw/sub2api 公开源码；仅同源面板 API，不跟随响应 URL）：
//   * 余额、并发：GET {panelBase}/auth/me → data.balance（USD 浮点）、data.concurrency（int）。
//   * 今日实际扣费主接口：GET {panelBase}/usage/stats?start_date=D&end_date=D&timezone=TZ
//       → data.total_actual_cost = SUM(usage_logs.actual_cost)，区间 [D 00:00, D+1 00:00)（按 TZ）。
//     失败回退 GET {panelBase}/usage/dashboard/stats → data.today_actual_cost（服务器时区当天 SUM(actual_cost)）。
//   * 明确不用 total_cost/today_cost（标准计费，不是实际扣除），不用余额差、充值、签到推算消费。
//   * 用量接口失败/字段缺失/负数：今日已用=不可用；余额/并发不受影响。
//   * 采样仅保存账号哈希+币种+[{t,a}]（时间与余额数字），不保存 token、邮箱、key 或其他凭据；
//     默认状态文件为插件自有状态目录（见 defaultStorePath），失败时退化为进程内内存。

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

const CURRENCY_SYMBOLS = new Map([
  ["USD", "$"], ["US$", "$"], ["$", "$"],
  ["CNY", "¥"], ["RMB", "¥"], ["¥", "¥"], ["￥", "¥"], ["元", "¥"],
  ["EUR", "€"], ["€", "€"], ["GBP", "£"], ["£", "£"],
  ["JPY", "¥"], ["HKD", "HK$"], ["TWD", "NT$"], ["KRW", "₩"], ["SGD", "S$"],
]);

export const DEFAULT_USAGE_TIMEOUT_MS = 4000;
export const DEFAULT_CACHE_TTL_MS = 30000;
export const DEFAULT_FAILURE_TTL_MS = 30000;
export const USAGE_CACHE_MAX = 24;
export const DEFAULT_UNIT = "USD";

// 余额采样（插件自有、有限存储）
export const SAMPLE_GAP_MS = 5 * 60 * 1000;
export const SAMPLE_WINDOW_MS = 24 * 60 * 60 * 1000;
export const SAMPLE_MAX = 288; // 5 分钟一flat点约 24h；有变化时随时追加，仍受此上限约束
export const STORE_MAX_ACCOUNTS = 24;
export const SPARK_MAX_BLOCKS = 16;
export const SPARK_BLOCKS = "▁▂▃▄▅▆▇█";

// 宿主 auth.usage 顶层字段白名单（用于测试自检）。
export const HOST_USAGE_FIELDS = Object.freeze(["kind", "plan", "user", "until", "renew", "balance", "error", "windows", "resets", "signIn", "actions"]);

function isRecord(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function finiteNumber(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function nonEmptyText(v) {
  return typeof v === "string" && v.trim() ? v.trim() : "";
}

function round8(n) {
  return Math.round(n * 1e8) / 1e8;
}

export function unwrapData(json) {
  if (isRecord(json) && "data" in json) return json.data;
  return json;
}

export function envelopeError(json) {
  if (!isRecord(json)) return "";
  const msg = nonEmptyText(json.message) || nonEmptyText(json.error);
  const suffix = msg ? `:${msg.slice(0, 120)}` : "";
  // 业务失败：HTTP 200 但 success/ok 明确为 false，内嵌 data/金额一律不得采纳。
  if (json.success === false) return `success=false${suffix}`;
  if (json.ok === false) return `ok=false${suffix}`;
  if (typeof json.code === "number" && json.code !== 0) return `code=${json.code}${suffix}`;
  return "";
}

export function symbolForUnit(unit) {
  const u = nonEmptyText(unit).toUpperCase();
  return CURRENCY_SYMBOLS.get(u) || (CURRENCY_SYMBOLS.get(nonEmptyText(unit)) ?? null);
}

// 8 位小数能表示的最小正单位：1e-8。小于它的正数若直接舍入会变成显示的 0，必须用 "<阈值" 表示。
export const MIN_SHOWN_AMOUNT = 1e-8;

// 金额文本：0 显示 0.00；>=1 两位小数；[0.01,1) 最多 4 位；[1e-8,0.01) 最多 8 位，去掉多余尾零但至少两位；
// 0<金额<1e-8 返回 "<0.00000001"（带 "<" 前缀，交给 moneyText 拼币种），绝不显示成 0。
// 避免把 0.0012 或 1e-9 舍成 0.00 造成“零消费”的误读。
export function formatAmount(amount) {
  const a = Math.abs(Number(amount));
  if (!Number.isFinite(a) || a === 0) return "0.00";
  if (a < MIN_SHOWN_AMOUNT) return "<0.00000001";
  let decimals = 2;
  if (a < 1) decimals = a >= 0.01 ? 4 : 8;
  let s = a.toFixed(decimals);
  if (decimals > 2) {
    s = s.replace(/0+$/, "");
    const dot = s.indexOf(".");
    const frac = dot < 0 ? 0 : s.length - dot - 1;
    if (frac < 2) s = s.padEnd((dot < 0 ? s.length : dot) + 3, "0");
  }
  return s;
}

// 带币种/符号的金额；signed=true 时正数加 +，用于“余额净变动”。
// 正微小量：<$0.00000001；负微小量：>-$0.00000001（明确不是 0）。
export function moneyText(amount, unit = DEFAULT_UNIT, { signed = false } = {}) {
  const n = Number(amount);
  if (!Number.isFinite(n)) return "";
  const neg = n < 0;
  const body = formatAmount(Math.abs(n));
  const sym = symbolForUnit(unit);
  const u = nonEmptyText(unit);
  const withUnit = (number) => (sym ? `${sym}${number}` : `${number}${u ? ` ${u}` : ""}`);
  if (body.startsWith("<")) {
    const mag = body.slice(1);
    if (neg) return `>-${withUnit(mag)}`;
    return `<${withUnit(mag)}`;
  }
  const prefix = neg ? "-" : signed && n > 0 ? "+" : "";
  return `${prefix}${withUnit(body)}`;
}

export function usdText(amount, opts = {}) {
  return moneyText(amount, "USD", opts);
}

// 解析 /auth/me：不把 null/""/布尔当 0；余额缺失返回 null 而不是伪造 0。
export function parseMe(me) {
  const m = isRecord(me) ? me : {};
  const quota = isRecord(m.quota) ? m.quota : null;
  const wallet = isRecord(m.wallet) ? m.wallet : null;
  let balance = null;
  for (const raw of [m.balance, quota?.remaining, wallet?.balance]) {
    const n = finiteNumber(raw);
    if (n !== null) { balance = n; break; }
  }
  const unitCandidates = [m.unit, quota?.unit, wallet?.unit].map(nonEmptyText).filter(Boolean);
  const unit = unitCandidates[0] || DEFAULT_UNIT;
  const concurrency = finiteNumber(m.concurrency);
  const email = nonEmptyText(m.email);
  const username = nonEmptyText(m.username);
  const idRaw = m.id ?? m.user_id ?? m.userId;
  const userId = typeof idRaw === "number" && Number.isFinite(idRaw) ? String(idRaw) : nonEmptyText(idRaw);
  const user = email || username || (userId ? `user:${userId}` : "");
  return { balance, unit, concurrency: concurrency !== null && concurrency > 0 ? Math.trunc(concurrency) : null, email, username, userId, user };
}

// 宿主 BalanceNumber 语义（取首个数字，百分比无效）。
export function balanceNumber(text) {
  const s = String(text ?? "");
  if (s.includes("%")) return null;
  const m = s.match(/-?\d[\d,]*(?:\.\d+)?/);
  if (!m) return null;
  const n = Number(m[0].replace(/,/g, ""));
  return Number.isFinite(n) ? n : null;
}

// 时区：显式值优先（必须是有效 IANA 名称），否则本机检测；都没有返回 null（服务器回退默认时区）。
export function resolveTimeZone(explicit) {
  const candidates = [nonEmptyText(explicit)];
  try { candidates.push(nonEmptyText(Intl.DateTimeFormat().resolvedOptions().timeZone)); } catch { /* 无 Intl 时区 */ }
  for (const tz of candidates) {
    if (!tz) continue;
    try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return tz; } catch { /* 下一个 */ }
  }
  return null;
}

// 某时刻在给定时区（无效/缺失则本机时间）的 YYYY-MM-DD。
export function dateKeyAt(ms, timeZone) {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return null;
  const tz = nonEmptyText(timeZone);
  if (tz) {
    try {
      const parts = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(d);
      const get = (t) => parts.find((p) => p.type === t)?.value;
      const y = get("year"), m = get("month"), day = get("day");
      if (y && m && day) return `${y}-${m}-${day}`;
    } catch { /* 回退本机日期 */ }
  }
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

// HH:MM（给定时区，24 小时制）
export function clockText(ms, timeZone) {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "";
  const tz = nonEmptyText(timeZone);
  if (tz) {
    try {
      const parts = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(d);
      const h = parts.find((p) => p.type === "hour")?.value;
      const m = parts.find((p) => p.type === "minute")?.value;
      if (h && m) return `${h}:${m}`;
    } catch { /* 回退本机 */ }
  }
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function errorKind(err) {
  const name = err?.name || "";
  const msg = String(err?.message ?? "");
  if (name === "TimeoutError") return "timeout";
  if (name === "AbortError") return /timeout/i.test(msg) ? "timeout" : "aborted";
  if (/timeout/i.test(msg)) return "timeout";
  return "network";
}

async function getJson(fetchImpl, url, { token, signal, timeoutMs }) {
  const timeout = AbortSignal.timeout(Math.max(1, Number(timeoutMs) || DEFAULT_USAGE_TIMEOUT_MS));
  let merged = timeout;
  if (signal && typeof AbortSignal.any === "function") merged = AbortSignal.any([signal, timeout]);
  else if (signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
  const res = await fetchImpl(url, {
    method: "GET",
    headers: { accept: "application/json", authorization: `Bearer ${token}` },
    signal: merged,
  });
  const text = typeof res?.text === "function" ? await res.text() : "";
  let json = null;
  if (text) { try { json = JSON.parse(text); } catch { json = undefined; } }
  return { ok: !!res?.ok, status: Number(res?.status) || 0, json };
}

// ---------------------------------------------------------------- 余额采样与文本走势图

function cleanSamples(samples) {
  if (!Array.isArray(samples)) return [];
  const out = [];
  for (const s of samples) {
    if (!isRecord(s)) continue;
    const t = finiteNumber(s.t);
    const a = finiteNumber(s.a);
    if (t === null || a === null || t <= 0) continue;
    out.push({ t: Math.trunc(t), a: round8(a) });
  }
  out.sort((x, y) => x.t - y.t);
  return out;
}

// 追加一次真实余额采样：同值至少隔 gapMs 才再记；余额有变化立即记；窗口外丢弃；最多 max 点。
export function addSample(samples, at, amount, { gapMs = SAMPLE_GAP_MS, windowMs = SAMPLE_WINDOW_MS, max = SAMPLE_MAX } = {}) {
  const clean = cleanSamples(samples);
  const now = Number(at);
  const val = Number(amount);
  if (!Number.isFinite(now) || !Number.isFinite(val)) return { samples: clean, changed: false };
  const kept = clean.filter((s) => s.t <= now && now - s.t <= windowMs);
  const last = kept[kept.length - 1];
  let next;
  if (last && val === last.a && now - last.t < gapMs) next = kept;
  else next = [...kept, { t: now, a: round8(val) }];
  if (next.length > max) next = next.slice(next.length - max);
  const changed = JSON.stringify(next) !== JSON.stringify(clean);
  return { samples: next, changed };
}

// 等间隔抽样（含首尾），映射到 8 级方块；平坦序列用中间档“▄”，不制造假起伏。
export function sparklineBlocks(samples, maxBlocks = SPARK_MAX_BLOCKS) {
  const list = cleanSamples(samples);
  if (!list.length) return "";
  const cap = Math.max(1, Math.trunc(maxBlocks));
  const picked = [];
  if (list.length <= cap) for (const s of list) picked.push(s.a);
  else if (cap === 1) picked.push(list[list.length - 1].a);
  else for (let i = 0; i < cap; i++) picked.push(list[Math.round((i * (list.length - 1)) / (cap - 1))].a);
  const min = Math.min(...picked), max = Math.max(...picked);
  const span = max - min;
  return picked.map((v) => (span === 0 ? SPARK_BLOCKS[3] : SPARK_BLOCKS[Math.round(((v - min) / span) * (SPARK_BLOCKS.length - 1))])).join("");
}

// 首尾时间范围：同一天 HH:MM–HH:MM；跨天带 MM-DD。
export function sampleRangeText(firstT, lastT, timeZone) {
  const d1 = dateKeyAt(firstT, timeZone), d2 = dateKeyAt(lastT, timeZone);
  const c1 = clockText(firstT, timeZone), c2 = clockText(lastT, timeZone);
  if (!d1 || !d2 || d1 === d2) return `${c1}–${c2}`;
  return `${d1.slice(5)} ${c1}–${d2.slice(5)} ${c2}`;
}

// 文本迷你走势图：真实余额采样。含方块走势、首尾金额、样本次数与时间范围；样本不足时明确解释。
export function sparklineText(samples, { unit = DEFAULT_UNIT, timeZone, windowMs = SAMPLE_WINDOW_MS, maxBlocks = SPARK_MAX_BLOCKS } = {}) {
  const all = cleanSamples(samples);
  if (!all.length) return "暂无余额采样";
  const latest = all[all.length - 1];
  const shown = all.filter((s) => latest.t - s.t <= windowMs);
  const last = shown[shown.length - 1];
  if (shown.length === 1) {
    return `${moneyText(last.a, unit)} · 仅 1 次读数 · ${clockText(last.t, timeZone)} · 待更多读数形成走势`;
  }
  const first = shown[0];
  const blocks = sparklineBlocks(shown, maxBlocks);
  return `${blocks} · ${moneyText(first.a, unit)} → ${moneyText(last.a, unit)} · ${shown.length} 次读数 · ${sampleRangeText(first.t, last.t, timeZone)}`;
}

// ---------------------------------------------------------------- 余额采样存储

export function defaultStorePath(env = process.env, platform = process.platform) {
  const explicit = nonEmptyText(env.NYRO_USAGE_STATE);
  if (explicit) return resolve(explicit);
  const home = homedir();
  if (nonEmptyText(env.XDG_STATE_HOME)) return join(env.XDG_STATE_HOME, "magpie-nyro", "usage-samples.json");
  if (platform === "win32") return join(nonEmptyText(env.LOCALAPPDATA) || join(home, "AppData", "Local"), "magpie-nyro", "usage-samples.json");
  if (platform === "darwin") return join(home, "Library", "Application Support", "magpie-nyro", "usage-samples.json");
  return join(home, ".local", "state", "magpie-nyro", "usage-samples.json");
}

export function createMemoryStore(initial = null) {
  let data = initial ? JSON.parse(JSON.stringify(initial)) : null;
  return {
    load() { return data ? JSON.parse(JSON.stringify(data)) : null; },
    save(next) { data = JSON.parse(JSON.stringify(next)); return true; },
    peek() { return data ? JSON.parse(JSON.stringify(data)) : null; },
  };
}

// 自有状态文件：原子替换、0600、失败静默（调用方退化为内存态）。只存账号哈希/币种/时间/金额。
export function createFileStore(filePath) {
  const path = String(filePath);
  return {
    load() {
      try {
        const b = readFileSync(path, "utf8");
        return b.trim() ? JSON.parse(b) : null;
      } catch { return null; }
    },
    save(data) {
      let text;
      try { text = JSON.stringify(data); } catch { return false; }
      try { mkdirSync(dirname(path), { recursive: true, mode: 0o700 }); } catch { /* 继续尝试直写 */ }
      const tmp = `${path}.${process.pid || "p"}.${Math.random().toString(16).slice(2)}.tmp`;
      try {
        writeFileSync(tmp, text, { mode: 0o600 });
        renameSync(tmp, path);
        return true;
      } catch {
        try { writeFileSync(path, text, { mode: 0o600 }); return true; } catch { return false; }
      }
    },
  };
}

function sampleKey(identity, unit) {
  return createHash("sha256").update(`${identity}\u0000${unit}`).digest("hex").slice(0, 32);
}

function normalizeStore(raw) {
  const out = { version: 1, accounts: {} };
  if (!isRecord(raw) || !isRecord(raw.accounts)) return out;
  for (const [k, v] of Object.entries(raw.accounts)) {
    if (!isRecord(v)) continue;
    const samples = cleanSamples(v.samples);
    if (!samples.length) continue;
    out.accounts[k] = { unit: nonEmptyText(v.unit) || DEFAULT_UNIT, samples };
  }
  return out;
}

function trimStore(store, nowMs, windowMs, maxAccounts) {
  const entries = Object.entries(store.accounts);
  for (const [k, v] of entries) {
    const kept = cleanSamples(v.samples).filter((s) => s.t <= nowMs && nowMs - s.t <= windowMs);
    if (!kept.length) delete store.accounts[k];
    else store.accounts[k] = { unit: v.unit, samples: kept };
  }
  const rest = Object.entries(store.accounts);
  if (rest.length > maxAccounts) {
    rest.sort((a, b) => (b[1].samples.at(-1)?.t ?? 0) - (a[1].samples.at(-1)?.t ?? 0));
    for (const [k] of rest.slice(maxAccounts)) delete store.accounts[k];
  }
}

// ---------------------------------------------------------------- 宿主卡片

function todayOk(today) {
  return !!today && today.status === "ok" && typeof today.amount === "number" && Number.isFinite(today.amount) && today.amount >= 0;
}

// 组装宿主 auth.usage 返回值（文本 aside 窗口方案；不使用 plan 动态文本）。
export function buildUsageCard({ me, today, samples = [], netChange, accountId, timeZone, nowMs } = {}) {
  const p = parseMe(me);
  const user = p.user || nonEmptyText(accountId);
  const ok = todayOk(today);
  const windows = [];
  // 今日已用：单独一行；无权威数据明确写“不可用”
  windows.push({ name: "今日已用", display: ok ? usdText(today.amount) : "不可用", aside: true });
  // 余额净变动：仅今日不可用且有上次读数时单列，明确区分于消费
  if (!ok && typeof netChange === "number" && Number.isFinite(netChange)) {
    windows.push({ name: "余额净变动", display: `${moneyText(netChange, p.unit, { signed: true })}（自上次读数）`, aside: true });
  }
  // 真实余额采样文本迷你走势图
  if (p.balance !== null) {
    const list = cleanSamples(samples);
    if (!list.length) {
      windows.push({ name: "余额走势", display: "暂无余额采样", aside: true });
    } else {
      const resolvedTz = nonEmptyText(timeZone) || resolveTimeZone();
      windows.push({ name: "余额走势", display: sparklineText(list, { unit: p.unit, timeZone: resolvedTz }), aside: true });
    }
  }
  if (p.concurrency !== null && p.concurrency > 0) windows.push({ name: "并发上限", display: String(p.concurrency), aside: true });
  const out = { plan: null, windows };
  if (user) out.user = user;
  if (p.balance !== null) out.balance = `${p.balance.toFixed(2)} ${p.unit}`;
  return out;
}

function accountIdentity(parsed, fallback) {
  if (parsed?.userId) return `id:${parsed.userId}`;
  if (parsed?.email) return `email:${parsed.email.toLowerCase()}`;
  const f = nonEmptyText(fallback);
  return f ? `account:${f.toLowerCase()}` : "";
}

// 用量模块工厂。用量缓存与余额采样均按账号隔离；不保存 token、邮箱（采样键为账号哈希）。
export function createNyroUsage({
  panelBase,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  timeZone,
  timeoutMs = DEFAULT_USAGE_TIMEOUT_MS,
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
  failureTtlMs = DEFAULT_FAILURE_TTL_MS,
  cacheMax = USAGE_CACHE_MAX,
  storage,
  // 默认仅在真实插件进程落盘采样；Node 测试进程（NODE_TEST_CONTEXT）默认内存态，避免污染本机状态。
  persist = !process.env.NODE_TEST_CONTEXT,
  sampleGapMs = SAMPLE_GAP_MS,
  sampleWindowMs = SAMPLE_WINDOW_MS,
  sampleMax = SAMPLE_MAX,
  storeMaxAccounts = STORE_MAX_ACCOUNTS,
  sparkMaxBlocks = SPARK_MAX_BLOCKS,
} = {}) {
  const base = nonEmptyText(panelBase) ? String(panelBase).replace(/\/+$/, "") : "";
  const cache = new Map();
  const store = storage || (persist ? createFileStore(defaultStorePath()) : createMemoryStore());
  let state = null;

  function loadState() {
    if (state) return state;
    let raw = null;
    try { raw = store.load(); } catch { raw = null; }
    state = normalizeStore(raw);
    return state;
  }
  function saveState() {
    if (!state) return;
    try { store.save(state); } catch { /* 写入失败保持内存态，不影响卡片 */ }
  }

  function cacheGet(key, at) {
    if (!key) return null;
    const hit = cache.get(key);
    if (!hit) return null;
    if (at >= hit.expiresAt) { cache.delete(key); return null; }
    return hit.value;
  }
  function cacheSet(key, value, ttl, at) {
    if (!key || !(ttl > 0)) return;
    cache.set(key, { value, expiresAt: at + ttl });
    while (cache.size > Math.max(1, cacheMax)) cache.delete(cache.keys().next().value);
  }
  function unknownRecord({ date, timeZone: tz, reason, fetchedAt }) {
    return { status: "unknown", date, timeZone: tz, amount: null, unit: "USD", source: null, fetchedAt, reason };
  }
  function okRecord({ amount, date, timeZone: tz, source, dayBasis, fetchedAt }) {
    // 常见金额沿用 round8；若正数小到 round8 会变成 0（如 1e-9），保留原值，绝不把正扣费抹成零。
    const kept = amount > 0 && round8(amount) === 0 ? amount : round8(amount);
    return { status: "ok", date, timeZone: tz, amount: kept, unit: "USD", source, dayBasis, fetchedAt };
  }

  // 今日实际扣费：只发同源 GET；最多 2 个请求（主 + 失败回退），单次有限时，永不抛出。
  async function todayUsage({ token, accountId, signal, nowMs } = {}) {
    const at = Number.isFinite(nowMs) ? nowMs : Number(now());
    const tz = resolveTimeZone(timeZone);
    const date = dateKeyAt(at, tz);
    const fetchedAt = new Date(at).toISOString();
    const tok = nonEmptyText(token);
    const acct = nonEmptyText(accountId);
    if (!date) return unknownRecord({ date: null, timeZone: tz, reason: "bad_clock", fetchedAt });
    if (!tok) return unknownRecord({ date, timeZone: tz, reason: "no_token", fetchedAt });
    if (!base || typeof fetchImpl !== "function") return unknownRecord({ date, timeZone: tz, reason: "no_endpoint", fetchedAt });
    const cacheKey = acct ? `${acct}\u0000${date}\u0000${tz ?? ""}` : "";
    const cached = cacheGet(cacheKey, at);
    if (cached) return { ...cached, cached: true };

    const failures = [];
    const skipFallback = (why) => why.includes("aborted") || why.includes("http_401") || why.includes("http_429");
    // 1) /usage/stats：按请求时区精确覆盖当天 [00:00, 次日 00:00)
    {
      const qs = new URLSearchParams({ start_date: date, end_date: date });
      if (tz) qs.set("timezone", tz);
      const url = `${base}/usage/stats?${qs.toString()}`;
      try {
        const r = await getJson(fetchImpl, url, { token: tok, signal, timeoutMs });
        if (!r.ok) failures.push(`usage_stats:http_${r.status}`);
        else {
          const env = envelopeError(r.json);
          if (env) failures.push("usage_stats:api_error");
          else {
            const data = unwrapData(r.json);
            const v = isRecord(data) ? data.total_actual_cost : undefined;
            if (typeof v !== "number" || !Number.isFinite(v)) failures.push("usage_stats:missing_total_actual_cost");
            else if (v < 0) failures.push("usage_stats:negative_total_actual_cost");
            else {
              const rec = okRecord({ amount: v, date, timeZone: tz, source: "usage_stats", dayBasis: "requested_timezone", fetchedAt });
              cacheSet(cacheKey, rec, cacheTtlMs, at);
              return rec;
            }
          }
        }
      } catch (err) {
        failures.push(`usage_stats:${errorKind(err)}`);
      }
    }
    if (signal?.aborted || skipFallback(failures[failures.length - 1] || "")) {
      const rec = unknownRecord({ date, timeZone: tz, reason: failures.join("; "), fetchedAt });
      cacheSet(cacheKey, rec, failureTtlMs, at);
      return rec;
    }
    // 2) 回退 /usage/dashboard/stats：服务器时区的“今日实际扣除”
    {
      const url = `${base}/usage/dashboard/stats`;
      try {
        const r = await getJson(fetchImpl, url, { token: tok, signal, timeoutMs });
        if (!r.ok) failures.push(`dashboard_stats:http_${r.status}`);
        else {
          const env = envelopeError(r.json);
          if (env) failures.push("dashboard_stats:api_error");
          else {
            const data = unwrapData(r.json);
            const v = isRecord(data) ? data.today_actual_cost : undefined;
            if (typeof v !== "number" || !Number.isFinite(v)) failures.push("dashboard_stats:missing_today_actual_cost");
            else if (v < 0) failures.push("dashboard_stats:negative_today_actual_cost");
            else {
              const rec = okRecord({ amount: v, date, timeZone: tz, source: "dashboard_stats", dayBasis: "server_timezone", fetchedAt });
              cacheSet(cacheKey, rec, cacheTtlMs, at);
              return rec;
            }
          }
        }
      } catch (err) {
        failures.push(`dashboard_stats:${errorKind(err)}`);
      }
    }
    const rec = unknownRecord({ date, timeZone: tz, reason: failures.join("; "), fetchedAt });
    cacheSet(cacheKey, rec, failureTtlMs, at);
    return rec;
  }

  // 一次 auth.usage 读数：/auth/me 由调用方取得（含续期），这里拼卡片 + 采样 + 今日实际扣费。
  async function readUsage({ me, token, accountId, signal, nowMs } = {}) {
    const at = Number.isFinite(nowMs) ? nowMs : Number(now());
    const tz = resolveTimeZone(timeZone);
    const p = parseMe(me);
    const identity = accountIdentity(p, accountId);
    const today = await todayUsage({ token, accountId: identity, signal, nowMs: at });
    let netChange = null;
    let samples = [];
    if (identity && p.balance !== null) {
      const st = loadState();
      const key = sampleKey(identity, p.unit);
      const entry = isRecord(st.accounts[key]) ? st.accounts[key] : null;
      const prev = cleanSamples(entry?.samples);
      if (!todayOk(today) && prev.length) {
        const lastPrev = prev[prev.length - 1];
        if (lastPrev.t <= at) netChange = round8(p.balance - lastPrev.a);
      }
      const added = addSample(prev, at, p.balance, { gapMs: sampleGapMs, windowMs: sampleWindowMs, max: sampleMax });
      samples = added.samples;
      if (added.changed || !entry) {
        st.accounts[key] = { unit: p.unit, samples };
        trimStore(st, at, sampleWindowMs, storeMaxAccounts);
        saveState();
      }
    }
    return buildUsageCard({ me, today, samples, netChange, accountId, timeZone: tz, nowMs: at });
  }

  return {
    todayUsage,
    readUsage,
    buildUsageCard,
    getSamples() { const st = loadState(); return JSON.parse(JSON.stringify(st.accounts)); },
    clearMemory() { cache.clear(); state = null; },
  };
}

export const _internal = { currencySymbols: CURRENCY_SYMBOLS, finiteNumber, errorKind, cleanSamples, sampleKey };

export default createNyroUsage;
