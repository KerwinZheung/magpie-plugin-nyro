// magpie-plugin-nyro
//
// NyroAPI（sapi.nyro.lol）是 Sub2API 架构的 OpenAI 兼容网关：
//   - 面板 API：https://sapi.nyro.lol/api/v1  （登录、key 管理、用量）
//   - 网关 API：https://sapi.nyro.lol/v1       （OpenAI 兼容，模型列表）
//   - 签到页：  https://sapi.nyro.lol/custom/sub2api-ext-checkin
//             实际接口在 /checkin/api/*，是一个独立签到系统
//
// 这个插件做四件事：
//   1. 邮箱 + 密码登录换面板 JWT（是否出现验证码/官方验证由站点当时行为决定）
//   2. 拉账号下所有 key：有 key 就全部复用，一把都没有才新建 magpie-1
//   3. key 别名：把每把 key 的「名称」当作别名，模型名显示成
//      「Nyro-<key名称>-<实际模型>」，模型 id 带 -k<keyId> 标记，
//      请求时 loader 按标记切换到对应 key，并从请求体里去掉标记
//   4. 每日签到：GET/POST /checkin/api/checkin（用面板 JWT）
//
// 签到调度由 magpie 负责（auth.checkin 钩子，每个北京日一次），插件只实现「怎么签」。

import { limitFor, withWindows } from "./contexts.mjs";
import {
  CHECKIN_CARD_ACTION_ID,
  CHECKIN_PAGE_URL,
  checkinCardActions,
  classifyCheckinResponse,
  createNyroCheckin,
  isManualVerificationError,
  manualVerificationFromResponse,
  requestRaw,
  runCheckinCardAction,
  supportsCardActions,
} from "./nyro-checkin.mjs";
import { clockText, createNyroUsage, parseMe, usdText } from "./nyro-usage.mjs";

const PROVIDER = "nyro";
const DEFAULT_BASE = "https://sapi.nyro.lol";
const PREFIX = "Nyro"; // 模型显示名前缀：Nyro-别名-实际模型
const KEY_MARK = /-k(\d+)$/; // 模型 id 里的 key 标记
const TODAY_USAGE_ACTION_ID = "today-usage";

// 兜底模型（未登录 / 动态拉取失败时用）
const FALLBACK_MODELS = ["gpt-4o", "gpt-4o-mini", "claude-sonnet-4-20250514", "deepseek-chat"];

// 只有官方默认站点才启用内置官方签到页/签到接口；其它 baseUrl 不向官方站点传身份。
function isOfficialBase(baseUrl) {
  try {
    const u = new URL(baseUrl);
    const official = new URL(DEFAULT_BASE);
    return u.origin === official.origin && (u.pathname === "/" || u.pathname === "") &&
      !u.search && !u.hash && !u.username && !u.password;
  } catch { return false; }
}

function todayOk(today) {
  return !!today && today.status === "ok" && typeof today.amount === "number" &&
    Number.isFinite(today.amount) && today.amount >= 0;
}

// 与 nyro-usage 内部缓存键的账号标识保持同一规则（只用于缓存键，不参与请求）。
function usageIdentity(parsed, fallback) {
  if (parsed?.userId) return `id:${parsed.userId}`;
  if (parsed?.email) return `email:${parsed.email.toLowerCase()}`;
  const f = String(fallback ?? "").trim();
  return f ? `account:${f.toLowerCase()}` : "";
}

function usageFailureReason(raw) {
  const parts = String(raw ?? "").split(";").map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return "未获取到用量数据";
  const describe = (part) => {
    const idx = part.indexOf(":");
    const ep = idx >= 0 ? part.slice(0, idx) : "";
    const code = (idx >= 0 ? part.slice(idx + 1) : part).toLowerCase();
    const label = ep === "usage_stats" ? "主接口" : ep === "dashboard_stats" ? "备用接口" : "";
    if (code.startsWith("missing_")) return `${label || "接口"}未返回当日用量`;
    if (code === "timeout") return `${label ? label + "请求超时" : "请求超时"}`;
    if (code === "network") return `${label ? label + "网络连接失败" : "网络连接失败"}`;
    if (code === "aborted") return `${label ? label + "请求已取消" : "请求已取消"}`;
    if (code === "api_error") return `${label || "接口"}返回业务错误`;
    if (code.startsWith("http_")) {
      const status = code.slice(5);
      if (status === "429") return `${label || "接口"}被限流（HTTP 429）`;
      if (status === "401" || status === "403") return `${label || "接口"}拒绝访问（HTTP ${status}）`;
      if (status.startsWith("5")) return `${label || "接口"}暂时不可用（HTTP ${status}）`;
      return `${label || "接口"}请求失败（HTTP ${status}）`;
    }
    if (code === "no_token") return "未登录";
    if (code === "no_endpoint") return "未配置用量接口";
    if (code === "bad_clock") return "读取时间异常";
    if (code.includes("negative")) return `${label || "接口"}返回异常金额`;
    return label ? `${label}未获取到数据` : "未获取到用量数据";
  };
  const out = [];
  for (const p of parts) {
    const d = describe(p);
    if (d && !out.includes(d)) out.push(d);
  }
  return out.slice(0, 3).join("；") || "未获取到用量数据";
}

// 用量明细按钮点击后由宿主在页面底部状态条短暂显示的真实详情（宿主截断到 300 字）。
// 普通网络/字段缺失只提示稍后重试，不引导验证或签到；非官方站点也不会指向官方页面。
function usageDetailMessage(today) {
  const rec = today && typeof today === "object" ? today : {};
  const tz = typeof rec.timeZone === "string" && rec.timeZone ? rec.timeZone : "";
  const date = typeof rec.date === "string" && rec.date ? rec.date : "今日";
  const fetchedMs = Date.parse(String(rec.fetchedAt ?? ""));
  const readAt = Number.isFinite(fetchedMs) ? clockText(fetchedMs, tz) : "";
  const fromStats = rec.source === "usage_stats";
  const fromDash = rec.source === "dashboard_stats";
  const sourceText = fromStats
    ? "Nyro 用量统计（/usage/stats）"
    : fromDash
      ? "Nyro 用量概览（/usage/dashboard/stats，服务器时区）"
      : "";
  let basis;
  if (fromStats) {
    basis = tz ? `${tz} 当天 00:00–24:00` : "服务器默认时区（未能检测本机时区）";
  } else if (fromDash) {
    basis = `服务器时区当天（非本机${tz ? ` ${tz}` : ""}），请求日 ${date} 可能不一致`;
  } else {
    basis = tz ? `已按 ${tz} 查询 ${date} 当天` : `已查询 ${date} 前后（未能检测本机时区）`;
  }
  let text;
  if (todayOk(rec)) {
    const cacheNote = rec.cached ? "（缓存）" : "";
    text = `今日已用 ${usdText(rec.amount)}（${date}）。来源：${sourceText}；时区：${basis}；读取于 ${readAt || "刚刚"}${cacheNote}。`;
  } else {
    text = `今日已用暂不可用（${date}）。来源：Nyro 用量统计与概览接口未取到数据；原因：${usageFailureReason(rec.reason)}；时区：${basis}。请稍后刷新卡片重试。`;
  }
  return text.length <= 300 ? text : text.slice(0, 300);
}

function makeTodayAction(labelZh, labelEn) {
  const zh = labelZh.slice(0, 40);
  return { id: TODAY_USAGE_ACTION_ID, label: zh, labels: { zh, en: labelEn.slice(0, 40) } };
}

function healthyTodayAction(today, concurrency) {
  const ok = todayOk(today);
  const amountText = ok ? usdText(today.amount) : "不可用";
  const count = Number.isFinite(concurrency) && concurrency > 0 ? Math.trunc(concurrency) : null;
  return makeTodayAction(
    `今日已用 ${amountText}${count ? ` · 并发 ${count}` : ""}`,
    `Today ${ok ? amountText : "unavailable"}${count ? ` · Concurrency ${count}` : ""}`,
  );
}

function unavailableTodayAction() {
  return makeTodayAction("今日已用 不可用 · 查看详情", "Today unavailable · Details");
}

// ---------------------------------------------------------------- HTTP

async function httpJson(url, { method = "GET", token, body, timeout = 15000 } = {}) {
  const headers = { accept: "application/json" };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeout),
  });
  const text = await res.text();
  let json = null;
  if (text) { try { json = JSON.parse(text); } catch { json = null; } }
  return { ok: res.ok, status: res.status, json, text };
}

function unwrap(json) {
  if (json && typeof json === "object" && !Array.isArray(json) && "data" in json) return json.data;
  return json;
}
function errText(r) {
  const j = r?.json;
  return j?.message || j?.error?.message || j?.error ||
    (r?.text ? String(r.text).slice(0, 160) : `HTTP ${r?.status ?? "?"}`);
}
function asList(data) {
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.items)) return data.items;
  if (Array.isArray(data?.keys)) return data.keys;
  if (Array.isArray(data?.data)) return data.data;
  return [];
}

// ---------------------------------------------------------------- 面板接口

async function login(panelBase, email, password) {
  const r = await httpJson(`${panelBase}/auth/login`, { method: "POST", body: { email, password } });
  if (!r.ok) return { error: errText(r) };
  const data = unwrap(r.json) ?? {};
  if (!data.access_token) {
    if (data.temp_token) return { error: "该账号开启了两步验证（2FA），本插件暂不支持账号密码登录，请改用 API key 方式" };
    return { error: "登录响应里没有 access_token" };
  }
  return { accessToken: data.access_token, refreshToken: data.refresh_token ?? "", user: data.user ?? null };
}

async function refreshSession(panelBase, refreshToken) {
  if (!refreshToken) return null;
  const r = await httpJson(`${panelBase}/auth/refresh`, { method: "POST", body: { refresh_token: refreshToken } });
  if (!r.ok) return null;
  const data = unwrap(r.json) ?? {};
  return data.access_token ? data : null;
}

async function currentUser(panelBase, token) {
  const r = await httpJson(`${panelBase}/auth/me`, { token });
  if (!r.ok) return null;
  return unwrap(r.json) ?? null;
}

// 分页拉全部 key
async function listAllKeys(panelBase, token) {
  const out = [];
  for (let page = 1; page <= 50; page++) {
    const r = await httpJson(`${panelBase}/keys?page=${page}&page_size=100`, { token });
    if (!r.ok) break;
    const items = asList(unwrap(r.json));
    out.push(...items);
    if (items.length < 100) break;
  }
  return out;
}

function keyString(rec) {
  if (!rec || typeof rec !== "object") return "";
  return String(rec.key ?? rec.api_key ?? rec.apiKey ?? rec.token ?? "").trim();
}
function keyUsable(rec) {
  const k = keyString(rec);
  if (!k) return false;
  const status = String(rec.status ?? rec.state ?? "").toLowerCase();
  if (status && status !== "active" && status !== "enabled" && status !== "normal") return false;
  const exp = rec.expires_at ?? rec.expired_at ?? null;
  if (exp) { const t = Date.parse(exp); if (Number.isFinite(t) && t < Date.now()) return false; }
  return true;
}

async function listModels(apiBase, key) {
  const r = await httpJson(`${apiBase}/models`, { token: key });
  if (!r.ok) return { models: [], error: errText(r) };
  const arr = asList(unwrap(r.json));
  const ids = arr.map((m) => (typeof m === "string" ? m : (m?.id ?? m?.name)))
    .filter((s) => typeof s === "string" && s.trim()).map((s) => s.trim());
  return { models: [...new Set(ids)] };
}

// 可用分组（只在「一个 key 都没有、需要兜底新建」时用）
async function listGroups(panelBase, token) {
  const r = await httpJson(`${panelBase}/groups/available`, { token });
  if (!r.ok) return [];
  return asList(unwrap(r.json))
    .map((g) => ({ id: Number(g?.id), name: typeof g?.name === "string" ? g.name : "", status: String(g?.status ?? "active") }))
    .filter((g) => Number.isSafeInteger(g.id) && g.id > 0);
}

// 创建一把 key（仅在账号下一把可用 key 都没有时调用一次）
async function createKey(panelBase, token, name, groupId) {
  const body = { name };
  if (Number.isFinite(Number(groupId)) && Number(groupId) > 0) body.group_id = Number(groupId);
  const r = await httpJson(`${panelBase}/keys`, { method: "POST", token, body });
  if (!r.ok) return { error: errText(r) };
  const data = unwrap(r.json) ?? {};
  const key = keyString(data) || keyString(data?.api_key_record);
  return key ? { key, record: data } : { error: "创建成功但响应里没有 key 字段" };
}

// 简单并发限制
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return out;
}

// 收集账号下所有已有 key：有就全复用，零 key 才新建 magpie-1；探测只标注模型。
// 返回 [{ id, name, key, groupId, models }]
async function collectKeys(panelBase, apiBase, token) {
  const raw = await listAllKeys(panelBase, token);
  const candidates = [];
  let seq = 0;
  for (const rec of raw) {
    seq += 1;
    if (!keyUsable(rec)) continue;
    const k = keyString(rec);
    if (!k) continue;
    const id = Number.isFinite(Number(rec.id)) && Number(rec.id) > 0 ? Number(rec.id) : seq;
    const name = String(rec.name ?? "").trim() || `key${id}`;
    candidates.push({ id, name, key: k, groupId: rec.group_id ?? null });
  }

  // 账号下有 key → 全部复用，绝不新建。真探 /v1/models 只用来标注模型，
  // 探测不到（分组临时停用 / 空模型）也照样保留这把 key。
  if (candidates.length) {
    return await mapLimit(candidates, 4, async (c) => {
      let models = [];
      try { ({ models } = await listModels(apiBase, c.key)); } catch { models = []; }
      return { ...c, models: models || [] };
    });
  }

  // 账号下一把 key 都没有 → 才创建一个兜底 key magpie-1
  let groupId = null;
  try {
    const groups = await listGroups(panelBase, token);
    const usable = groups.find((g) => g.status === "active") ?? groups[0];
    groupId = usable?.id ?? null;
  } catch { groupId = null; }
  const made = await createKey(panelBase, token, "magpie-1", groupId);
  if (made.error) return [];
  let models = [];
  try { ({ models } = await listModels(apiBase, made.key)); } catch { models = []; }
  return [{ id: 0, name: "magpie-1", key: made.key, groupId, models }];
}

// ---------------------------------------------------------------- 模型条目（别名）

function isClaude(id) { return /claude|sonnet|opus|haiku|fable/i.test(id); }

function modelEntry(realId, { apiId, name, context, output } = {}) {
  return {
    id: apiId ?? realId,
    name: name ?? realId,
    limit: {
      ...(Number.isSafeInteger(context) && context > 0 ? { context } : {}),
      ...(Number.isSafeInteger(output) && output > 0 ? { output } : {}),
    },
    reasoning: true,
    tool_call: true,
    modalities: { input: ["text"] },
    variants: {},
    api: { id: apiId ?? realId, npm: isClaude(realId) ? "@ai-sdk/anthropic" : "@ai-sdk/openai" },
    capabilities: {
      temperature: true, reasoning: true, attachment: false, toolcall: true,
      input: { text: true }, output: { text: true },
    },
  };
}

// 生成「Nyro-别名-实际模型」的模型表。
// 模型 id 带 -k<keyId> 标记（唯一），显示名用 key 名称当别名。
// 同名 key 用 #id 区分，避免显示重复。
function aliasOf(k, counts) {
  return counts[k.name] > 1 ? `${k.name}~${k.id}` : k.name;
}

// 模型 id 直接就是「前缀-别名-实际模型」，不带任何内部标记，UI 里干净可读。
function buildModelMap(keys, provider = null, limits = {}) {
  provider = withWindows(provider, PROVIDER);
  const out = {};
  const counts = {};
  for (const k of keys) counts[k.name] = (counts[k.name] ?? 0) + 1;
  for (const k of keys) {
    const alias = aliasOf(k, counts);
    for (const model of k.models) {
      if (model.startsWith("gpt-image")) continue;
      const id = `${PREFIX}-${alias}-${model}`;
      // magpie 里你设的（单模型或 provider/*）优先；没设时 200K 默认（contexts.mjs）
      const { context, output } = limitFor(provider, model, id, limits);
      out[id] = modelEntry(model, { apiId: id, name: id, context, output });
    }
  }
  return out;
}

// 从「前缀-别名-实际模型」反查真实模型名与对应 key
function resolveModel(id, keys) {
  if (typeof id !== "string" || !id.startsWith(PREFIX + "-")) return null;
  const counts = {};
  for (const k of keys) counts[k.name] = (counts[k.name] ?? 0) + 1;
  for (const k of keys) {
    const prefix = `${PREFIX}-${aliasOf(k, counts)}-`;
    if (id.startsWith(prefix)) return { key: k.key, model: id.slice(prefix.length) };
  }
  return null;
}

function modelInBody(text) {
  try {
    const body = JSON.parse(text);
    const model = typeof body?.model === "string" ? body.model : null;
    if (!model) return null;
    const m = KEY_MARK.exec(model);
    return m ? { raw: model, keyId: m[1] } : null;
  } catch { return null; }
}
function stripModelMark(text, raw) {
  try {
    const body = JSON.parse(text);
    if (typeof body?.model === "string") body.model = raw.replace(KEY_MARK, "");
    return JSON.stringify(body);
  } catch { return text; }
}

// ---------------------------------------------------------------- 签到

async function checkinStatus(token) {
  const r = await httpJson("https://sapi.nyro.lol/checkin/api/me", { token });
  if (!r.ok) return { error: errText(r) };
  return r.json ?? {};
}

async function doCheckin(token) {
  const r = await httpJson("https://sapi.nyro.lol/checkin/api/checkin", { method: "POST", token });
  if (!r.ok) return { error: errText(r) };
  return r.json ?? {};
}

// ---------------------------------------------------------------- 插件主体

export const NyroPlugin = async (input, options) => {
  const baseUrl = String(options?.baseUrl ?? DEFAULT_BASE).replace(/\/+$/, "");
  const panelBase = `${baseUrl}/api/v1`;
  const isOfficial = isOfficialBase(baseUrl);
  const cardActionsSupported = supportsCardActions(input);
  // 现代宿主走 todayUsage + parseMe（不读写插件采样文件）；旧宿主走 readUsage 文本降级。
  const usageReader = createNyroUsage({
    panelBase,
    timeZone: options?.usageTimeZone ?? options?.timeZone,
  });
  // 插件选项的默认上下文（magpie 的用户设置在 models 钩子里经 provider 读，优先级更高）
  const limits = {
    contextWindow: options?.contextWindow,
    outputWindow: options?.outputWindow,
    contexts: options?.contexts,
  };

  // --- sign-in renewal fix -------------------------------------------------
  // Sub2API rotates refresh tokens on every refresh. Spending one without
  // storing the new pair turns every later renewal into REFRESH_TOKEN_INVALID.
  const persistRefreshed = async (auth, next) => {
    if (!next?.access_token || !auth) return;
    const updated = {
      ...auth,
      metadata: {
        ...(auth?.metadata ?? {}),
        accessToken: next.access_token,
        refreshToken: next.refresh_token || auth?.metadata?.refreshToken || "",
      },
    };
    let last;
    for (let i = 0; i < 3; i++) {
      if (i) await new Promise((r) => setTimeout(r, 100 * i));
      try {
        if (typeof input?.client?.auth?.set === "function") {
          await input.client.auth.set({ path: { id: PROVIDER }, body: updated });
          return;
        }
        if (typeof input?.setAuth === "function") {
          await input.setAuth(updated);
          return;
        }
        if (typeof input?.auth?.set === "function") {
          await input.auth.set({ path: { id: PROVIDER }, body: updated });
          return;
        }
      } catch (e) { last = e; }
    }
    try {
      await input?.client?.app?.log?.({
        body: { service: PROVIDER, level: "error",
          message: `saving renewed panel token: ${last?.message ?? last}` },
      });
    } catch {}
  };

  const isPanelTokenExpired = (token) => {
    try {
      const p = String(token).split(".")[1];
      if (!p) return true;
      const payload = JSON.parse(Buffer.from(p, "base64url").toString());
      return payload.exp ? Date.now() >= payload.exp * 1000 - 60_000 : true;
    } catch { return true; }
  };

  // 保留原始响应（响应头/正文类型）来判断 Cloudflare 挑战，绝不把挑战误报成过期。
  const fetchMeResult = async (token) => {
    let res;
    try { res = await requestRaw(`${panelBase}/auth/me`, { token }); }
    catch (err) { return { kind: "transient", reason: `network:${String(err?.message ?? err).slice(0, 60)}` }; }
    const klass = classifyCheckinResponse(res);
    if (klass.challenge) return { kind: "challenge", klass };
    if (!res.ok) {
      return { kind: res.status === 401 || res.status === 403 ? "auth" : "transient", status: res.status, reason: `http_${res.status}` };
    }
    const data = unwrap(res.json);
    if (data && typeof data === "object" && !Array.isArray(data)) return { kind: "ok", me: data };
    return { kind: "transient", status: res.status, reason: `invalid_response:${klass.contentType || "unknown"}` };
  };

  const refreshRawResult = async (refreshToken) => {
    let res;
    try {
      res = await requestRaw(`${panelBase}/auth/refresh`, { method: "POST", body: { refresh_token: refreshToken } });
    } catch (err) {
      return { kind: "transient", reason: `network:${String(err?.message ?? err).slice(0, 60)}` };
    }
    const klass = classifyCheckinResponse(res);
    if (klass.challenge) return { kind: "challenge", klass, res };
    if (!res.ok) {
      if (res.status === 400 || res.status === 401 || res.status === 403) return { kind: "rejected", status: res.status };
      return { kind: "transient", status: res.status, reason: `http_${res.status}` };
    }
    const data = unwrap(res.json);
    if (data && typeof data === "object" && !Array.isArray(data) && data.access_token) return { kind: "ok", data, res };
    return { kind: "transient", status: res.status, reason: "refresh_no_token" };
  };

  const ensureFreshPanelAuth = async (auth) => {
    const md = auth?.metadata ?? {};
    const access = String(md.accessToken ?? auth?.access ?? auth?.accessToken ?? "").trim();
    const refresh = String(md.refreshToken ?? "").trim();
    if (!access || !refresh || !isPanelTokenExpired(access)) return auth;
    const rr = await refreshRawResult(refresh);
    if (rr.kind === "challenge") throw manualVerificationFromResponse(rr.res, "refresh");
    if (rr.kind !== "ok") return auth;
    const next = rr.data;
    await persistRefreshed(auth, next);
    return { ...auth, metadata: { ...md,
      accessToken: next.access_token,
      refreshToken: next.refresh_token || refresh } };
  };

  // 签到控制器单例：保留人工打开冷却状态；确保续期并把新令牌写回，挑战时转人工入口。
  const manualCheckinCooldown = Number(options?.manualCheckinCooldownMs);
  const checkinController = createNyroCheckin({
    http: (url, opts) => requestRaw(url, opts),
    ensureAuth: ensureFreshPanelAuth,
    host: input,
    autoOpen: options?.manualCheckinOpen !== false,
    cooldownMs: Number.isFinite(manualCheckinCooldown) && manualCheckinCooldown >= 0 ? manualCheckinCooldown : undefined,
    ...(options?.manualCheckinOpener ? { opener: options.manualCheckinOpener } : {}),
  });

  const expiredUsageCard = () => ({ windows: [], error: "登录已过期，请重新登录", signIn: "expired" });

  const usageUserOf = (auth, parsed) => {
    const fromMe = parsed?.user ? String(parsed.user) : "";
    if (fromMe) return fromMe;
    const raw = auth?.accountId ?? auth?.metadata?.email ?? auth?.metadata?.userId;
    return raw === undefined || raw === null ? "" : String(raw);
  };

  const manualUsageCard = (auth) => {
    const guide = isOfficial
      ? `请用浏览器打开 ${CHECKIN_PAGE_URL} 完成验证后刷新卡片`
      : "请在浏览器打开你配置的站点完成验证后刷新卡片";
    const out = {
      windows: [
        { name: "今日已用", display: "不可用（需要人工验证）", aside: true },
        { name: "余额", display: "暂不可用（需要人工验证）", aside: true },
        { name: "人工验证", display: guide, aside: true },
      ],
    };
    const user = usageUserOf(auth, null);
    if (user) out.user = user;
    if (cardActionsSupported) {
      out.actions = [];
      if (isOfficial) out.actions.push(...checkinCardActions(input));
      out.actions.push(unavailableTodayAction());
    }
    return out;
  };

  const transientUsageCard = (auth) => {
    const out = {
      windows: [
        { name: "今日已用", display: "不可用（读取失败）", aside: true },
        { name: "余额", display: "暂不可用（读取失败）", aside: true },
        { name: "说明", display: "暂时读不到账号信息，请稍后刷新重试；账号不一定过期", aside: true },
      ],
    };
    const user = usageUserOf(auth, null);
    if (user) out.user = user;
    if (cardActionsSupported) {
      out.actions = [];
      if (isOfficial) out.actions.push(...checkinCardActions(input));
      out.actions.push(unavailableTodayAction());
    }
    return out;
  };

  // 最终输出一律去掉 nyro-usage 的 plan（不使用动态 plan，不改写账号状态）。
  const oldHostUsageCard = (card) => {
    const out = { ...card };
    delete out.plan;
    if (Array.isArray(out.windows)) {
      out.windows = [...out.windows, {
        name: "说明",
        display: "当前版本无卡片按钮，以上为文字统计，非原生余额曲线",
        aside: true,
      }];
    }
    return out;
  };
  const apiBase = `${baseUrl}/v1`;

  return {
    config: async (cfg) => {
      cfg.provider ??= {};
      cfg.provider[PROVIDER] ??= {
        name: "NyroAPI", npm: "@ai-sdk/openai", api: apiBase,
        models: buildModelMap([{ id: 1, name: "default", models: FALLBACK_MODELS }]),
      };
    },

    auth: {
      provider: PROVIDER,
      methods: [
        {
          type: "api",
          label: "NyroAPI 账号登录（邮箱 + 密码，用已有 key，名称作别名）",
          prompts: [
            { type: "text", key: "email", message: "NyroAPI 登录邮箱（明文输入，方便核对）", placeholder: "you@example.com" },
            { type: "password", key: "password", message: "NyroAPI 登录密码", placeholder: "••••••••" },
          ],
          async authorize(inputs) {
            const email = String(inputs?.email ?? "").trim();
            const password = String(inputs?.password ?? "");
            if (!email || !password) return { type: "failed", error: "需要填写邮箱和密码" };

            let session;
            try { session = await login(panelBase, email, password); }
            catch (err) { return { type: "failed", error: `无法连接 NyroAPI：${String(err?.message ?? err)}` }; }
            if (session.error) return { type: "failed", error: session.error };

            let me = null;
            try { me = await currentUser(panelBase, session.accessToken); } catch { me = null; }
            if (!me) return { type: "failed", error: "登录成功但令牌校验失败（/auth/me 未通过）" };

            let keys;
            try { keys = await collectKeys(panelBase, apiBase, session.accessToken); }
            catch (err) { return { type: "failed", error: `读取已有 key 失败：${String(err?.message ?? err)}` }; }
            if (!keys.length) {
              return {
                type: "failed",
                error: "账号下没有 key，且自动创建 magpie-1 失败。请在 NyroAPI 面板确认后重试",
              };
            }

            return {
              type: "success",
              key: keys[0].key,
              accountId: email,
              metadata: {
                email,
                accessToken: session.accessToken,
                refreshToken: session.refreshToken,
                userId: me?.id ?? null,
                // 只存 key 的标识信息，模型列表在 models 钩子里现拉
                keys: keys.map((k) => ({ id: k.id, name: k.name, key: k.key, groupId: k.groupId })),
                primary: keys[0].key,
              },
            };
          },
        },
        { type: "api", label: "NyroAPI API key", placeholder: "sk-…" },
      ],

      async usage(getAuth) {
        const auth = await getAuth();
        if (!auth) return { windows: [] };
        let token = String(auth?.metadata?.accessToken ?? "").trim();
        if (!token) return { windows: [] };
        const modern = cardActionsSupported;
        const refreshToken = String(auth?.metadata?.refreshToken ?? "").trim();

        let meRes = await fetchMeResult(token);
        if (meRes.kind === "challenge") return manualUsageCard(auth);

        if (meRes.kind !== "ok" && refreshToken) {
          const rr = await refreshRawResult(refreshToken);
          if (rr.kind === "challenge") return manualUsageCard(auth);
          if (rr.kind === "ok") {
            token = String(rr.data.access_token);
            await persistRefreshed(auth, rr.data);
            meRes = await fetchMeResult(token);
            if (meRes.kind === "challenge") return manualUsageCard(auth);
            if (meRes.kind === "auth") return expiredUsageCard();
          } else if (rr.kind === "rejected") {
            // 只有 /auth/me 明确 401/403 且续期被拒，才判定为真正过期。
            if (meRes.kind === "auth") return expiredUsageCard();
            return transientUsageCard(auth);
          } else {
            // 续期网络/5xx 异常：不误报过期；/auth/me 是 401 时也不能断定。
            return transientUsageCard(auth);
          }
        } else if (meRes.kind !== "ok" && !refreshToken) {
          if (meRes.kind === "auth") return expiredUsageCard();
        }

        if (meRes.kind !== "ok") {
          return transientUsageCard(auth);
        }

        const me = meRes.me;
        const parsed = parseMe(me);
        if (modern) {
          // 原生余额走势：顶层 balance + 空 windows；今日已用/并发走卡片操作按钮。
          const identity = usageIdentity(parsed, auth?.accountId ?? auth?.metadata?.email ?? auth?.metadata?.userId ?? "");
          const today = await usageReader.todayUsage({ token, accountId: identity });
          const actions = [];
          if (isOfficial) actions.push(...checkinCardActions(input));
          actions.push(healthyTodayAction(today, parsed.concurrency));
          const out = { windows: [], actions };
          const user = usageUserOf(auth, parsed);
          if (user) out.user = user;
          if (parsed.balance !== null) {
            out.kind = "balance";
            out.balance = `${parsed.balance.toFixed(2)} ${parsed.unit}`;
          } else {
            // 无权威余额时不伪造 0 / balance；改用可读文字行，避免卡片在旧样式面板里被当成“无数据”隐藏按钮。
            out.windows.push({ name: "今日已用", display: todayOk(today) ? usdText(today.amount) : "不可用", aside: true });
            if (parsed.concurrency) out.windows.push({ name: "并发上限", display: String(parsed.concurrency), aside: true });
            out.windows.push({ name: "说明", display: "暂未读取到余额，无法记录余额走势", aside: true });
          }
          return out;
        }
        // 旧宿主没有卡片操作：保留可见的文本降级（今日已用/插件文本走势/并发），并去掉 plan。
        const card = await usageReader.readUsage({
          me,
          token,
          accountId: auth?.accountId ?? auth?.metadata?.email ?? parsed.user ?? "",
        });
        return oldHostUsageCard(card);
      },

      // 每日签到：/checkin/api/me → /checkin/api/checkin
      // magpie renews the panel session before the JWT expires and writes
      // the returned sign-in back, so one-shot refresh tokens stay usable.
      refreshLead: 5 * 60 * 1000,
      async refresh(stored) {
        const refreshToken = String(stored?.metadata?.refreshToken ?? stored?.refresh ?? "").trim();
        const signInExpired = () => {
          const e = new Error("登录已过期，请重新登录");
          e.signIn = "expired";
          return e;
        };
        if (!refreshToken) throw signInExpired();
        const rr = await refreshRawResult(refreshToken);
        // Cloudflare 挑战不是账号过期：当作暂时读不到，保留原登录态。
        if (rr.kind === "challenge") return {};
        // 400/401/403（非挑战）: the refresh token itself is spent -> ask to sign in
        // again. Anything else (network, 5xx) is transient: leave it alone.
        if (rr.kind === "rejected") throw signInExpired();
        if (rr.kind !== "ok") return {};
        const data = rr.data;
        return {
          ...stored,
          metadata: {
            ...(stored?.metadata ?? {}),
            accessToken: data.access_token,
            refreshToken: data.refresh_token || refreshToken,
          },
        };
      },

      async checkin(getAuth) {
        if (!isOfficial) {
          return {
            outcome: "inactive",
            message: "当前配置了非官方 baseUrl，未启用内置官方签到，也不会向官方站点发送账号信息。",
          };
        }
        return checkinController.run(getAuth);
      },

      // 卡片按钮（仅在用户点击时由宿主调用；不自动运行、不改账号或付款）。
      async action(getAuth, provider, request = {}) {
        const id = request?.id;
        if (id === CHECKIN_CARD_ACTION_ID) {
          if (!isOfficial) {
            return { message: "当前配置了非官方 baseUrl，未启用官方签到页入口。" };
          }
          return runCheckinCardAction(id);
        }
        if (id === TODAY_USAGE_ACTION_ID) {
          try {
            let auth = await getAuth();
            if (!auth) return { message: "未登录 NyroAPI，无法读取今日用量明细。" };
            try {
              auth = (await ensureFreshPanelAuth(auth)) || auth;
            } catch (err) {
              if (isManualVerificationError(err)) {
                return {
                  message: isOfficial
                    ? "需要先在官方签到页完成验证，请点「打开签到页」完成后重试。"
                    : "站点验证拦截了用量查询，请在浏览器完成验证后重试。",
                };
              }
            }
            const token = String(auth?.metadata?.accessToken ?? auth?.access ?? auth?.accessToken ?? "").trim();
            if (!token) return { message: "当前登录方式无法读取今日用量明细。" };
            const identity = usageIdentity(
              { userId: auth?.metadata?.userId, email: auth?.metadata?.email },
              auth?.accountId ?? "",
            );
            const today = await usageReader.todayUsage({ token, accountId: identity, signal: request?.signal });
            return { message: usageDetailMessage(today) };
          } catch (err) {
            return { message: "读取今日用量明细失败，请稍后重试。" };
          }
        }
        throw new Error(`unknown action: ${String(id)}`);
      },

      // loader：宿主只认 auth.loader。放在插件顶层会被忽略，请求体里的别名就
      // 原样发给上游（Nyro-别名-模型 → 404 model_not_found）。
      // 这里按「前缀-别名-实际模型」反查真实模型名，并把 key 换成该别名对应的那把。
      async loader(getAuth) {
        const auth = await getAuth();
        const keys = Array.isArray(auth?.metadata?.keys) ? auth.metadata.keys : [];
        const primary = String(auth?.key ?? auth?.apiKey ?? auth?.metadata?.primary ?? keys[0]?.key ?? "").trim();
        if (!primary) return {};
        return {
          baseURL: apiBase,
          apiKey: primary,
          async fetch(input, init) {
            const headers = new Headers(init?.headers ?? input?.headers);
            let body = init?.body;
            if (body == null && input instanceof Request && input.body) body = await input.clone().arrayBuffer();
            let useKey = primary;
            if (body != null) {
              const text = typeof body === "string" ? body : new TextDecoder().decode(body);
              let out = text;
              try {
                const parsed = JSON.parse(text);
                if (parsed && typeof parsed.model === "string") {
                  const route = resolveModel(parsed.model, keys);
                  if (route) { parsed.model = route.model; useKey = route.key; out = JSON.stringify(parsed); }
                }
              } catch { /* 非 JSON 请求体保持原样 */ }
              headers.set("authorization", `Bearer ${useKey}`);
              body = typeof body === "string" ? out : new TextEncoder().encode(out);
            } else {
              headers.set("authorization", `Bearer ${primary}`);
            }
            return fetch(input, { ...init, headers, body });
          },
        };
      },
    },

    provider: {
      id: PROVIDER,
      async models(provider, { auth } = {}) {
        // 已登录：用每把已有 key 现拉模型，生成带别名的模型表
        const stored = Array.isArray(auth?.metadata?.keys) ? auth.metadata.keys : null;
        if (stored && stored.length) {
          const detailed = await mapLimit(stored, 4, async (k) => {
            try {
              const { models } = await listModels(apiBase, k.key);
              return models.length ? { ...k, models } : null;
            } catch { return null; }
          });
          const alive = detailed.filter(Boolean);
          if (alive.length) return buildModelMap(alive, provider, limits);
        }
        // 仅 API key 方式：用当前 key 探测
        const key = String(auth?.key ?? auth?.apiKey ?? "").trim();
        if (!key) return provider.models;
        try {
          const { models } = await listModels(apiBase, key);
          return models.length ? buildModelMap([{ id: 1, name: "key", models }], provider, limits) : provider.models;
        } catch { return provider.models; }
      },
    },
  };
};

export default NyroPlugin;

export const _internal = {
  PROVIDER, DEFAULT_BASE, PREFIX, httpJson, unwrap, login, refreshSession, currentUser,
  listAllKeys, keyUsable, keyString, listModels, collectKeys, mapLimit,
  modelEntry, aliasOf, buildModelMap, resolveModel, modelInBody, stripModelMark, checkinStatus, doCheckin,
  TODAY_USAGE_ACTION_ID, isOfficialBase, usageDetailMessage,
};
