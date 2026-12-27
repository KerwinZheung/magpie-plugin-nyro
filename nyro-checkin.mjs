// nyro-checkin.mjs
//
// NyroAPI 每日签到 + 官方人工验证中断处理（独立模块，由 index.mjs 集成）。
//
// 设计目标：
//   - 保留原签到流程：续期钩子 → GET /checkin/api/me 状态 → 资格判断 → POST /checkin/api/checkin 提交。
//   - 识别 Cloudflare 官方验证：提交/状态响应里的 `cf-mitigated: challenge` 标头，
//     或 200/403/429/503 的挑战 HTML（Just a moment、cf-chl、challenge-platform、turnstile 等）。
//   - 遇到挑战时绝不误报 claimed/done：不自动解题、不读取/导出/注入/复用浏览器会话、
//     URL 里不带认证信息；打开目标永远是固定的官方签到页，绝不采用响应头/响应体里给出的地址。
//   - 两条人工入口途径并存：
//     ① 已验证的宿主官方点击入口：Usage 卡片按钮（auth.usage().actions + auth.action，用
//        input.magpie.cardActions === true 门控）。宿主只在用户点击后校验 https 并用系统浏览器
//        打开固定官方签到页；auth.checkin 本身不能开窗口或返回 URL。卡片入口不受自动冷却/禁用影响。
//     ② 可控制的默认自动打开（autoOpen 默认 true，可设 false 禁用）：以 detached 方式调用系统默认
//        浏览器（Windows: cmd /c start，macOS: open，Linux: xdg-open），不等待浏览器退出。
//        这是运行时兜底、非宿主契约保证、跨平台未验证；默认冷却 12 小时（按账号键隔离，避免旧宿主
//        00:00-12:00 的 30 分钟重试循环在无 user gesture 时反复弹窗）。消息始终含可复制官方短链。
//   - 无浏览器/启动失败/冷却中都不会阻塞或等待验证：checkin 立即返回人工提示与固定短入口。
//     普通 403（非挑战 JSON/HTML）、网络异常、超时都不会触发人工入口。
//   - 人工处理后不盲目重发 POST：每次调用先 GET 状态；已签返回 done，未签才尝试一次提交。
//   - 状态 200 明确业务拒绝（success:false/ok:false、非 0 code/errcode、status 为 failed/error/unauthorized/
//     processing 等）直接 failed，不继续 POST；{} / checkedIn 布尔 / code:0 等旧扁平兼容保持不变
//     （code 0 是唯一已知成功码，不猜测成功码枚举）。
//   - 提交明确失败（error、success/ok:false、非 0 code、失败 status）即使带 amount/entry 也 failed，不 claimed；
//     只有已知成功依据（数值金额、entry 对象、明确成功标记）才 claimed；`already` 只精确匹配已签语义，
//     不把 already processing / already in progress 等无关状态当作已签到。
//
// ── 宿主契约（核实自 yetone/magpie v0.1.7829, commit 8db5229ec8a44f69d512b2b638f6c2ac3957cf60：
//    internal/plugin/host.js:5034-5086、2080-2096、4971-5027；internal/provider/plugin_action.go；
//    internal/provider/plugin_checkin.go:288；docs/subsystems/provider-plugins.md）──
//   auth.checkin(getAuth, provider) 返回 { outcome, credit?, streak?, message?, until?, signIn? }。
//   outcome ∈ claimed | done | ineligible | inactive | captcha | action_required | failed。
//   host.js 的 checkinOf 只保留 outcome/credit/streak/message/until（以及 signIn 事件），
//   其它自定义字段不会到达界面；message 截到 300 字符并按纯文本展示。因此短入口必须写进 message。
//   ⚠ nyro 不在宿主 recheck 白名单（仅 qoder/qoder-cn/zcode），`captcha` 会被宿主视为当日已定，
//   「Check in now/签到」当天不会再次调用 auth.checkin。因此 Cloudflare 挑战分支不使用 captcha：
//   - input.magpie.checkinActionRequired === true → outcome:'action_required'：卡片显示 Needs your action，
//     不计失败、不自动重试当日，用户手动点 Check in now/签到 会立即再次调用本 hook，可先 GET 复核；
//   - 旧宿主没有该能力标志 → outcome:'inactive' + 同文（旧宿主不识别 action_required，会当 failed 每 30 分钟重试）。
//
// ── 集成契约（index.mjs 集成方需要做的事）──
//   1) 在 NyroPlugin 闭包内只创建一次：
//        const checkin = createNyroCheckin({
//          http: (url, opts) => requestRaw(url, opts),   // 或保留 status/headers/contentType/text/json 的包装
//          ensureAuth: ensureFreshPanelAuth,             // 原文的续期+写回逻辑原样传入
//          host: input,                                   // 用于检测 input.magpie.checkinActionRequired
//          autoOpen: options?.manualCheckinOpen !== false,
//          cooldownMs: Number(options?.manualCheckinCooldownMs) || DEFAULT_COOLDOWN_MS,
//        });
//        ... async checkin(getAuth) { return checkin.run(getAuth); }
//   2) http 适配器必须保留原始响应：{ ok, status, headers, contentType, text, json }，
//      网络错误/AbortSignal 超时异常要原样抛出；不能把非 2xx 或 HTML 吞成 {}。
//      若只提供旧的 { ok, status, json, text }，cf-mitigated 标头会丢失，仍能靠 HTML 特征识别常见挑战，
//      但无法识别「标头是 challenge、正文却是 JSON」的情况。可直接使用本模块导出的 requestRaw。
//   3) 必须传入 ensureAuth 才能保留原有「签到前续期并把新令牌写回」的行为；模块本身不读写认证存储。
//      若续期（如 POST /api/v1/auth/refresh）的原始响应命中 Cloudflare 挑战，集成方在 ensureAuth 内：
//        const manualErr = manualVerificationFromResponse(rawRefreshResponse, "refresh");
//        if (manualErr) throw manualErr;
//      控制器识别 ManualVerificationError（或 err.code === MANUAL_VERIFICATION_CODE / err.manualVerification）
//      后直接转人工入口（stage:"refresh"），不会带旧令牌继续 GET/POST；其它续期异常仍按原逻辑吞掉。
//   4) 每次运行返回的对象可直接作为 auth.checkin 的返回值；自定义的 manual 字段仅供日志/测试，宿主会忽略。
//   5) 自动打开冷却状态保存在控制器实例里，必须在插件实例级复用，不能每次 checkin 重新创建控制器。
//      冷却只约束 hook 内的自动打开；卡片点击入口与消息里的短链是手动入口，不受冷却/自动禁用影响。
//   6) 两条人工途径并存：
//      a. 宿主卡片的官方点击入口：auth.usage 的结果里始终加入 actions: checkinCardActions(input)
//         （仅当 input.magpie.cardActions===true 返回动作，旧宿主返回 []；标签 zh「打开签到页」/
//         en「Open check-in page」），并实现
//           async action(getAuth, provider, { id, signal }) { return runCheckinCardAction(id); }
//         宿主只在用户点击后 POST /api/usage/plugin-action，校验返回 url 为 https 后用系统浏览器打开；
//         始终返回固定官方签到页，不带 token/凭证，绝不采用响应里的跳转或返回 URL。
//      b. 可控的自动打开：默认 autoOpen=true，遇到挑战时 detached 拉起系统浏览器（不等待退出）；
//         autoOpen:false 禁用自动打开后，仍通过卡片按钮/消息短链手动打开。
//
// 注意：本模块不发送任何真实请求；测试全部注入 mock。

import { spawn } from "node:child_process";

export const OFFICIAL_ORIGIN = "https://sapi.nyro.lol";
export const CHECKIN_STATUS_URL = `${OFFICIAL_ORIGIN}/checkin/api/me`;
export const CHECKIN_SUBMIT_URL = `${OFFICIAL_ORIGIN}/checkin/api/checkin`;
export const CHECKIN_PAGE_URL = `${OFFICIAL_ORIGIN}/custom/sub2api-ext-checkin`;

export const HOST_MESSAGE_LIMIT = 300;
// 12 小时：覆盖旧宿主 00:00-12:00 北京时间的 provisional 30 分钟重试窗口，避免后台循环重复弹窗。
export const DEFAULT_COOLDOWN_MS = 12 * 60 * 60 * 1000;
export const DEFAULT_TIMEOUT_MS = 15000;

// Cloudflare 挑战 HTML 的特征串（小写匹配）。刻意不包含单独的 "cloudflare" 或
// "attention required"：普通站点 403/拦截页可能带 Cloudflare 页脚，那不属于可人工完成的验证。
const CHALLENGE_MARKERS = [
  "just a moment",
  "cf-chl-",
  "__cf_chl",
  "cf_chl_",
  "challenge-platform",
  "cdn-cgi/challenge-platform",
  "cf-challenge",
  "cf-turnstile",
  "cf-turnstile-response",
  "challenges.cloudflare.com",
  "enable javascript and cookies to continue",
  "verify you are human",
  "checking your browser before accessing",
  "cf-browser-verification",
];

function headerValue(headers, name) {
  if (!headers) return "";
  if (typeof headers.get === "function") {
    try { const v = headers.get(name); return v == null ? "" : String(v); } catch { return ""; }
  }
  if (Array.isArray(headers)) {
    const lower = String(name).toLowerCase();
    for (const pair of headers) {
      if (Array.isArray(pair) && String(pair[0]).toLowerCase() === lower) return pair[1] == null ? "" : String(pair[1]);
    }
    return "";
  }
  if (typeof headers === "object") {
    const lower = String(name).toLowerCase();
    for (const key of Object.keys(headers)) {
      if (String(key).toLowerCase() === lower) {
        const v = headers[key];
        return v == null ? "" : String(v);
      }
    }
  }
  return "";
}

function looksHtml(contentType, text) {
  const ct = String(contentType || "").toLowerCase();
  if (ct.includes("text/html") || ct.includes("application/xhtml+xml")) return true;
  const head = String(text || "").slice(0, 1024).trimStart().toLowerCase();
  if (!head) return false;
  return head.startsWith("<!doctype html") || head.startsWith("<html") || head.startsWith("<!--") ||
    /^<(head|body|title|script|div|meta|noscript)\b/.test(head);
}

// 判定一个签到响应是否属于官方人工验证挑战。只依据响应本身，不跟随/采用响应给出的地址。
export function classifyCheckinResponse(response) {
  const status = Number(response?.status ?? 0);
  const ok = typeof response?.ok === "boolean" ? response.ok : status >= 200 && status < 300;
  const rawType = response?.contentType ?? headerValue(response?.headers, "content-type");
  const contentType = String(rawType || "").split(";")[0].trim().toLowerCase();
  const text = typeof response?.text === "string" ? response.text : "";
  const isHtml = looksHtml(contentType, text);
  const mitigated = headerValue(response?.headers, "cf-mitigated").trim().toLowerCase();
  let challenge = false;
  let detectedBy = null;
  if (mitigated === "challenge") {
    challenge = true;
    detectedBy = "header:cf-mitigated";
  } else if (isHtml) {
    const lower = text.toLowerCase();
    const marker = CHALLENGE_MARKERS.find((m) => lower.includes(m));
    if (marker) {
      challenge = true;
      detectedBy = `html:${marker}`;
    }
  }
  return { status, ok, contentType, isHtml, challenge, detectedBy };
}

function parseBodyJson(response) {
  if (response && Object.prototype.hasOwnProperty.call(response, "json") &&
      response.json !== null && response.json !== undefined) {
    return { ok: true, value: response.json };
  }
  const text = typeof response?.text === "string" ? response.text : "";
  if (!text.trim()) return { ok: false, value: null };
  try {
    const value = JSON.parse(text);
    if (value === null || value === undefined) return { ok: false, value: null };
    return { ok: true, value };
  } catch {
    return { ok: false, value: null };
  }
}

// HTML（无论状态码）一律不当作 JSON；避免 200 挑战页/维护页被解析成 {} 误报成功。
function responseJson(response, klass) {
  if (klass?.isHtml) return { ok: false, value: null };
  return parseBodyJson(response);
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function errMessage(err) {
  return String(err?.message ?? err);
}

// 与 index.mjs 的 errText 保持一致：message → error.message → error → 原文前 160 字 → HTTP 状态。
function errText(response, parsedJson) {
  const j = parsedJson ?? (response && isPlainObject(response.json) ? response.json : null);
  const raw = j?.message || j?.error?.message || j?.error;
  if (typeof raw === "string" && raw) return raw;
  if (raw && typeof raw === "object") {
    try { return JSON.stringify(raw).slice(0, 160); } catch { return String(raw); }
  }
  if (typeof response?.text === "string" && response.text) return response.text.slice(0, 160);
  return `HTTP ${response?.status ?? "?"}`;
}

function shortText(value, max = 160) {
  if (typeof value === "string") return value.trim().slice(0, max);
  if (value && typeof value === "object") {
    const m = value.message ?? value.msg ?? value.error;
    if (typeof m === "string" && m.trim()) return m.trim().slice(0, max);
    try { return JSON.stringify(value).slice(0, max); } catch { return String(value).slice(0, max); }
  }
  return "";
}

function codeOf(body) {
  for (const key of ["code", "errcode", "error_code", "errno"]) {
    const v = body?.[key];
    if (v !== undefined && v !== null && v !== "" && typeof v !== "object") return String(v);
  }
  return "";
}

function failureDetail(body, fallback = "接口返回失败") {
  const message = shortText(body?.message ?? body?.msg ?? body?.error);
  const code = codeOf(body);
  const failureCode = code !== "" && code !== "0" ? code : "";
  if (message && failureCode) return `${message}（code ${failureCode}）`;
  if (message) return message;
  if (failureCode) return `接口返回错误码 ${failureCode}`;
  const status = typeof body?.status === "string" && body.status.trim() ? body.status.trim() : "";
  if (status) return `接口状态 ${status}`;
  return fallback;
}

// 唯一已知成功码是 0/'0'（不猜测其他成功码枚举）；其余非空 code/errcode/error_code/errno 视为明确业务失败。
function hasBusinessFailureCode(body) {
  const code = codeOf(body);
  return code !== "" && code !== "0";
}

// 明确失败的状态词（failed/error/unauthorized/forbidden/expired/invalid/rejected/processing/pending 等）。
function isFailureStatus(body) {
  if (typeof body?.status === "number" && Number.isFinite(body.status)) return body.status >= 400;
  const text = typeof body?.status === "string" ? body.status.trim() : "";
  if (!text) return false;
  return /fail|error|denied|unauthorized|forbidden|expired|invalid|reject|processing|pending|in[\s_-]?progress/i.test(text);
}

// 条件顺序：status.error 在调用处单独处理；这里覆盖显式布尔失败、非 0 code、失败状态词。
function hasExplicitFailure(body) {
  if (!isPlainObject(body)) return false;
  if (body.success === false || body.ok === false) return true;
  if (hasBusinessFailureCode(body)) return true;
  if (isFailureStatus(body)) return true;
  return false;
}

// 只匹配真正的“今日已签到”语义；already processing / already in progress / already exists 等不算。
function isAlreadyCheckedInText(text) {
  const value = String(text ?? "");
  if (/已(?:经)?签到|今日已签|今天已签/.test(value)) return true;
  return /\balready\s+(?:checked[\s-]?in|check[\s-]?in|claim(?:ed)?)\b|\bchecked[\s-]?in\s+today\b/i.test(value);
}

function unrecognizedResultDetail(body) {
  const message = shortText(body?.message ?? body?.msg);
  const code = codeOf(body);
  if (message && code) return `${message}（code ${code}）`;
  if (message) return message;
  if (code) return `未识别的错误码 ${code}，未确认签到成功`;
  return "接口未返回可识别的成功结果";
}

// 金额只接受明确的数值（排除 null / 空串 / 布尔 / 对象，避免 Number(null) === 0 被当作成功依据）。
function claimAmount(claimed) {
  let raw;
  if (isPlainObject(claimed?.entry) && Object.prototype.hasOwnProperty.call(claimed.entry, "amount")) {
    raw = claimed.entry.amount;
  } else if (Object.prototype.hasOwnProperty.call(claimed ?? {}, "amount")) {
    raw = claimed.amount;
  } else {
    return NaN;
  }
  if (raw === null || raw === "" || raw === undefined || typeof raw === "boolean" || typeof raw === "object") return NaN;
  const amount = Number(raw);
  return Number.isFinite(amount) ? amount : NaN;
}

function hasExplicitSuccess(claimed) {
  if (claimed?.success === true || claimed?.ok === true || claimed?.claimed === true) return true;
  if (claimed?.code === 0 || claimed?.code === "0") return true;
  const status = typeof claimed?.status === "string" ? claimed.status.trim().toLowerCase() : "";
  return ["ok", "success", "succeeded", "claimed"].includes(status);
}

function isAlreadyClaimedBody(claimed) {
  if (claimed?.already === true || claimed?.checkedIn === true || claimed?.checked_in === true) return true;
  const status = typeof claimed?.status === "string" ? claimed.status.trim().toLowerCase() : "";
  // 精确状态词：already processing / already_processing 等不在其中。
  return ["already", "checked_in", "checkedin", "already_checked_in", "already checked in"].includes(status);
}

export const MANUAL_VERIFICATION_CODE = "NYRO_MANUAL_VERIFICATION";

// 续期/前置步骤遇官方验证时抛出的可识别错误；createNyroCheckin 会转人工入口，不继续 GET/POST。
export class ManualVerificationError extends Error {
  constructor({ stage = "refresh", detectedBy = null, status = null, contentType = "" } = {}) {
    super("NyroAPI official verification required");
    this.name = "ManualVerificationError";
    this.code = MANUAL_VERIFICATION_CODE;
    this.manualVerification = { stage, detectedBy, status, contentType };
  }
}

export function isManualVerificationError(err) {
  if (!err) return false;
  if (err instanceof ManualVerificationError) return true;
  if (err.code === MANUAL_VERIFICATION_CODE) return true;
  return Boolean(err.manualVerification && typeof err.manualVerification === "object");
}

// 最小接口：对续期等前置原始响应做一次挑战判定；仅挑战返回错误，普通 403/网络异常返回 null。
export function manualVerificationFromResponse(response, stage = "refresh") {
  const klass = classifyCheckinResponse(response);
  if (!klass.challenge) return null;
  return new ManualVerificationError({
    stage, detectedBy: klass.detectedBy, status: klass.status, contentType: klass.contentType,
  });
}

// 原始 HTTP 请求：保留 status / headers / contentType / text / json；网络或超时异常向外抛出。
// 不记录、不返回响应 URL（防止把非目标主机给出的地址当成人工打开目标）。
export async function requestRaw(url, {
  method = "GET",
  token,
  body,
  timeout = DEFAULT_TIMEOUT_MS,
  timeoutMs = timeout,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (typeof fetchImpl !== "function") throw new Error("fetch implementation is required");
  const headers = { accept: "application/json" };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetchImpl(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json = null;
  if (text) { try { json = JSON.parse(text); } catch { json = null; } }
  const status = Number(res.status ?? 0);
  const resHeaders = res.headers ?? {};
  const contentType = headerValue(resHeaders, "content-type");
  return {
    ok: typeof res.ok === "boolean" ? res.ok : status >= 200 && status < 300,
    status,
    headers: resHeaders,
    contentType,
    text,
    json,
  };
}

// 人工入口只能是固定的官方签到页：https、无 userinfo、无端口/查询/哈希，路径精确匹配。
// 任何偏差都拒绝，并始终返回固定常量，避免把响应头/配置里的任意地址当作打开目标。
export function assertOfficialPageUrl(url) {
  if (typeof url !== "string" || !url) throw new Error("manual check-in URL is required");
  let parsed;
  try { parsed = new URL(url); } catch { throw new Error("manual check-in URL is invalid"); }
  const path = parsed.pathname.replace(/\/+$/, "");
  if (parsed.protocol !== "https:" || parsed.hostname.toLowerCase() !== "sapi.nyro.lol" ||
      (parsed.port && parsed.port !== "443") || parsed.username || parsed.password ||
      parsed.search || parsed.hash || path !== "/custom/sub2api-ext-checkin") {
    throw new Error("manual check-in URL must be the fixed official NyroAPI check-in page");
  }
  return CHECKIN_PAGE_URL;
}

// 生成给宿主展示的短消息（≤300 字符，纯文本，含可复制官方短入口）。
// options.cardAction=true 表示宿主支持 Usage 卡片按钮：提示用户也可点卡片「打开签到页」；
// 卡片点击是手动入口，不受自动打开冷却/禁用影响。
export function buildManualMessage(url, openResult = {}, options = {}) {
  const link = assertOfficialPageUrl(url);
  const cardAction = options?.cardAction === true;
  let lead;
  if (openResult.opened) {
    lead = "NyroAPI 签到遇到 Cloudflare 人工验证，已尝试用系统浏览器打开官方签到页。";
  } else if (openResult.reason === "cooldown") {
    lead = "NyroAPI 签到遇到 Cloudflare 人工验证，自动打开冷却中。";
  } else if (openResult.reason === "disabled") {
    lead = "NyroAPI 签到遇到 Cloudflare 人工验证，自动打开已禁用。";
  } else if (openResult.reason === "invalid-url") {
    lead = "NyroAPI 签到遇到 Cloudflare 人工验证。";
  } else if (openResult.reason === "unsupported-platform") {
    lead = "NyroAPI 签到遇到 Cloudflare 人工验证，当前平台无法自动打开浏览器。";
  } else {
    lead = "NyroAPI 签到遇到 Cloudflare 人工验证，未能自动打开浏览器。";
  }
  const guide = cardAction
    ? `请点本卡“打开签到页”或在浏览器中手动完成验证，并在官方网页上签到（验证状态可能不与插件共享）；完成后回到 Magpie 点“Check in now/签到”重试：${link}`
    : `请在浏览器中手动完成验证，并在官方网页上签到（验证状态可能不与插件共享）；完成后回到 Magpie 重新签到核实：${link}`;
  const full = `${lead}${guide}`;
  return full.length <= HOST_MESSAGE_LIMIT ? full : full.slice(0, HOST_MESSAGE_LIMIT);
}

// 宿主 cardActions 能力探测：老宿主没有 input.magpie.cardActions，不应把 actions 传给 usage。
export function supportsCardActions(host) {
  return host?.magpie?.cardActions === true || host?.cardActions === true;
}

// 宿主 auth.usage().actions 的显式点击入口描述，以及 auth.action 的返回值。
// host.js 只保留 id 匹配 [a-z0-9_-]{1,40}、label ≤40 字的前 4 个动作；
// action 返回的 url 必须是 https，宿主会在用户点击后用浏览器打开，绝不由插件自行调用。
// 手动点击入口始终可用，不受自动打开冷却或 autoOpen:false 影响。
export const CHECKIN_CARD_ACTION_ID = "open-checkin-page";
const CHECKIN_CARD_ACTION = Object.freeze({
  id: CHECKIN_CARD_ACTION_ID,
  label: "打开签到页",
  labels: Object.freeze({ zh: "打开签到页", en: "Open check-in page" }),
});
export function checkinCardActions(host) {
  // 传入 host 时按 input.magpie.cardActions 门控；不传参时由集成方自行门控。
  if (host !== undefined && !supportsCardActions(host)) return [];
  return [{ ...CHECKIN_CARD_ACTION, labels: { ...CHECKIN_CARD_ACTION.labels } }];
}
export function runCheckinCardAction(actionOrId) {
  const id = typeof actionOrId === "string" ? actionOrId : actionOrId?.id;
  if (id !== CHECKIN_CARD_ACTION_ID) throw new Error(`unknown check-in action: ${String(id)}`);
  // 纯手动入口：不读取 opener 冷却状态，始终返回固定官方 https 页（无 token/凭证）。
  return {
    url: CHECKIN_PAGE_URL,
    message: "请在浏览器中手动完成 Cloudflare 验证，并在官方签到网页上签到（验证状态可能不与插件共享）；完成后回到 Magpie 点“Check in now/签到”重试。",
  };
}

// 平台命令映射：不经过 shell，URL 经 assertOfficialPageUrl 校验为固定官方地址。
export function manualOpenCommand(platform, url) {
  const link = assertOfficialPageUrl(url);
  if (platform === "win32") {
    // cmd /d /c start "" <url>：空标题避免带引号的 URL 被 start 当作窗口标题。
    return { command: "cmd.exe", args: ["/d", "/c", "start", '""', link], windowsVerbatimArguments: true };
  }
  if (platform === "darwin") return { command: "open", args: [link], windowsVerbatimArguments: false };
  if (platform === "linux") return { command: "xdg-open", args: [link], windowsVerbatimArguments: false };
  return null;
}

// 系统默认浏览器降级启动器：detached、不等待退出、冷却防重复、可整体禁用。
export function createManualOpener({
  enabled = true,
  cooldownMs = DEFAULT_COOLDOWN_MS,
  platform = process.platform,
  pageUrl = CHECKIN_PAGE_URL,
  now = Date.now,
  spawnImpl = spawn,
  onSpawnError,
} = {}) {
  const cooldownUntil = new Map();
  const safeCooldown = Number.isFinite(Number(cooldownMs)) && Number(cooldownMs) >= 0
    ? Number(cooldownMs) : DEFAULT_COOLDOWN_MS;
  let url = null;
  try { url = assertOfficialPageUrl(pageUrl); } catch { url = null; }

  async function open({ accountKey = "default" } = {}) {
    if (!url) return { opened: false, reason: "invalid-url", url: CHECKIN_PAGE_URL };
    if (!enabled) return { opened: false, reason: "disabled", url };
    const t = Number(now());
    const key = typeof accountKey === "string" && accountKey ? accountKey : "default";
    const until = cooldownUntil.get(key) ?? 0;
    if (t < until) return { opened: false, reason: "cooldown", url, retryAt: until };
    const spec = manualOpenCommand(platform, url);
    if (!spec) return { opened: false, reason: "unsupported-platform", url };
    try {
      const child = spawnImpl(spec.command, spec.args, {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        windowsVerbatimArguments: spec.windowsVerbatimArguments,
      });
      if (child && typeof child.once === "function") {
        child.once("error", (err) => { try { onSpawnError?.(err); } catch { /* ignore */ } });
      }
      if (child && typeof child.unref === "function") child.unref();
    } catch (err) {
      return { opened: false, reason: "spawn-failed", url, error: errMessage(err) };
    }
    cooldownUntil.set(key, t + safeCooldown);
    return { opened: true, reason: "opened", url };
  }

  function reset(accountKey) {
    if (accountKey === undefined) cooldownUntil.clear();
    else cooldownUntil.delete(String(accountKey));
  }

  function status(accountKey = "default") {
    const until = cooldownUntil.get(String(accountKey)) ?? 0;
    return { enabled, cooldownMs: safeCooldown, cooldownUntil: until, cooling: Number(now()) < until };
  }

  return { open, reset, status, url, enabled, cooldownMs: safeCooldown };
}

function accountKeyOf(auth) {
  const raw = auth?.accountId ?? auth?.metadata?.email ?? auth?.metadata?.userId;
  return raw === undefined || raw === null ? "default" : String(raw);
}

// 创建签到控制器（每个插件实例创建一次，以保留人工打开冷却状态）。
export function createNyroCheckin(options = {}) {
  const {
    http,
    ensureAuth,
    host = null,
    supportsActionRequired,
    opener,
    pageUrl = CHECKIN_PAGE_URL,
    now = Date.now,
    autoOpen = true,
    cooldownMs = DEFAULT_COOLDOWN_MS,
    platform = process.platform,
    spawnImpl,
    onManual,
    onOpenError,
  } = options;
  if (typeof http !== "function") throw new TypeError("createNyroCheckin requires http(url, opts)");

  const supportsAction = typeof supportsActionRequired === "boolean"
    ? supportsActionRequired
    : host?.magpie?.checkinActionRequired === true || host?.checkinActionRequired === true;
  // nyro 不在宿主 recheck 白名单：captcha 会锁定整日且手动 press 不再调用 hook。
  // 新宿主用 action_required（手动 press 立即重调 hook）；旧宿主用 inactive + 同文。
  const manualOutcome = supportsAction ? "action_required" : "inactive";
  const cardActions = supportsCardActions(host);

  let manualPage = CHECKIN_PAGE_URL;
  try { manualPage = assertOfficialPageUrl(pageUrl); } catch { manualPage = CHECKIN_PAGE_URL; }

  const manualOpener = opener ?? createManualOpener({
    enabled: autoOpen, cooldownMs, platform, pageUrl: manualPage, now, spawnImpl, onSpawnError: onOpenError,
  });
  const openFn = typeof manualOpener === "function" ? manualOpener : manualOpener?.open;

  async function offerManual(stage, klass, auth) {
    const accountKey = accountKeyOf(auth);
    let openResult;
    if (!autoOpen) {
      openResult = { opened: false, reason: "disabled", url: manualPage };
    } else if (typeof openFn !== "function") {
      openResult = { opened: false, reason: "no-opener", url: manualPage };
    } else {
      try {
        const r = (await openFn({ accountKey, url: manualPage })) ?? {};
        openResult = {
          opened: r.opened === true,
          reason: typeof r.reason === "string" ? r.reason : (r.opened === true ? "opened" : "unknown"),
          ...(r.retryAt !== undefined ? { retryAt: r.retryAt } : {}),
        };
      } catch (err) {
        openResult = { opened: false, reason: "host-error", error: errMessage(err) };
      }
    }
    const message = buildManualMessage(manualPage, openResult, { cardAction: cardActions });
    const manual = {
      url: manualPage,
      stage,
      challenge: "cloudflare",
      detectedBy: klass?.detectedBy ?? null,
      opened: openResult.opened,
      openReason: openResult.reason,
      ...(openResult.retryAt !== undefined ? { retryAt: openResult.retryAt } : {}),
    };
    if (typeof onManual === "function") {
      try {
        const ret = onManual({ outcome: manualOutcome, message, ...manual });
        if (ret && typeof ret.then === "function") ret.then(undefined, () => {});
      } catch { /* 观察者不得影响签到结果 */ }
    }
    return { outcome: manualOutcome, message, manual };
  }

  async function run(getAuth) {
    let auth = null;
    try { auth = await getAuth(); } catch (err) {
      return { outcome: "failed", message: `读取登录信息失败：${errMessage(err)}` };
    }
    if (typeof ensureAuth === "function") {
      try {
        auth = (await ensureAuth(auth)) || auth;
      } catch (err) {
        if (isManualVerificationError(err)) {
          const info = err.manualVerification ?? {};
          return offerManual(info.stage || "refresh", { detectedBy: info.detectedBy ?? null }, auth);
        }
        /* 其它续期异常保持原逻辑：沿用旧对象 */
      }
    }
    const token = String(auth?.metadata?.accessToken ?? auth?.access ?? auth?.accessToken ?? "").trim();
    if (!token) return { outcome: "failed", message: "未登录，无法签到（先 magpie plugin login nyro）" };

    // 1) 读取今日状态（人工处理后也总是先走这里，确认已签就不再 POST）
    let statusRes;
    try {
      statusRes = await http(CHECKIN_STATUS_URL, { method: "GET", token, timeoutMs: DEFAULT_TIMEOUT_MS });
    } catch (err) {
      return { outcome: "failed", message: `无法访问签到接口：${errMessage(err)}` };
    }
    const statusKlass = classifyCheckinResponse(statusRes);
    if (statusKlass.challenge) return offerManual("status", statusKlass, auth);
    const statusJson = responseJson(statusRes, statusKlass);
    const statusBody = statusJson.ok && isPlainObject(statusJson.value) ? statusJson.value : null;
    if (!statusKlass.ok) {
      const error = errText(statusRes, statusBody);
      if (/expired|过期|401|invalid token/i.test(String(error))) {
        return { outcome: "failed", message: "登录已过期，请重新登录（magpie plugin login nyro）" };
      }
      return { outcome: "failed", message: `读取签到状态失败：${error}` };
    }
    if (!statusBody) {
      const detail = statusKlass.contentType ? `，${statusKlass.contentType}` : "";
      return { outcome: "failed", message: `读取签到状态失败：签到接口返回了无法解析的响应（HTTP ${statusKlass.status}${detail}）` };
    }
    const status = statusBody;
    if (status.error) {
      const statusError = typeof status.error === "string"
        ? status.error : (typeof status.error?.message === "string" ? status.error.message : String(status.error));
      if (/expired|过期|401|invalid token/i.test(statusError)) {
        return { outcome: "failed", message: "登录已过期，请重新登录（magpie plugin login nyro）" };
      }
      return { outcome: "failed", message: `读取签到状态失败：${statusError}` };
    }
    if (status.checkedIn === true || status.checked_in === true) {
      return { outcome: "done", message: "今日已签到" };
    }
    // 状态响应明确业务失败（200 也可能是业务拒绝：success:false/ok:false、非 0 code、失败 status）：
    // 不继续提交签到；{}、code:0、checkedIn:false 等扁平兼容返回仍继续走提交。
    if (hasExplicitFailure(status)) {
      return { outcome: "failed", message: `读取签到状态失败：${failureDetail(status, "接口返回失败")}` };
    }
    if (status.eligibility && status.eligibility.enabled && !status.eligibility.eligible) {
      return { outcome: "ineligible", message: status.eligibility.error || "签到门槛未达标" };
    }

    // 2) 提交（每次调用最多一次；挑战/异常后不在本轮重发）
    let claimRes;
    try {
      claimRes = await http(CHECKIN_SUBMIT_URL, { method: "POST", token, timeoutMs: DEFAULT_TIMEOUT_MS });
    } catch (err) {
      return { outcome: "failed", message: `签到请求失败：${errMessage(err)}` };
    }
    const claimKlass = classifyCheckinResponse(claimRes);
    if (claimKlass.challenge) return offerManual("submit", claimKlass, auth);
    const claimJson = responseJson(claimRes, claimKlass);
    const claimBody = claimJson.ok && isPlainObject(claimJson.value) ? claimJson.value : null;
    if (!claimKlass.ok) {
      const error = errText(claimRes, claimBody);
      if (isAlreadyCheckedInText(error)) return { outcome: "done", message: "今日已签到" };
      return { outcome: "failed", message: `签到失败：${error}` };
    }
    if (!claimBody) {
      const detail = claimKlass.contentType ? `，${claimKlass.contentType}` : "";
      return { outcome: "failed", message: `签到失败：签到接口返回了无法解析的响应（HTTP ${claimKlass.status}${detail}）` };
    }
    const claimed = claimBody;
    if (claimed.error) {
      const error = typeof claimed.error === "string"
        ? claimed.error : (typeof claimed.error?.message === "string" ? claimed.error.message : String(claimed.error));
      if (isAlreadyCheckedInText(error)) return { outcome: "done", message: "今日已签到" };
      return { outcome: "failed", message: `签到失败：${error}` };
    }
    // 明确失败优先于 amount/entry/成功标记：带金额或 entry 也不能误报 claimed。
    if (hasExplicitFailure(claimed)) {
      return { outcome: "failed", message: `签到失败：${failureDetail(claimed, "接口返回失败")}` };
    }
    if (isAlreadyClaimedBody(claimed)) {
      return { outcome: "done", message: "今日已签到" };
    }
    // 200 JSON 仅以 message 告知已签（无 error 字段）时也精确识别；already processing 等不匹配。
    if (isAlreadyCheckedInText(shortText(claimed))) {
      return { outcome: "done", message: "今日已签到" };
    }
    const amount = claimAmount(claimed);
    const hasAmount = Number.isFinite(amount);
    // 只有已知成功依据才允许 claimed：正常金额、entry 对象、或明确成功标记。
    // `{}`、仅不明错误码、未知状态的 JSON 一律 failed，阻断误报成功。
    const knownSuccess = hasAmount || isPlainObject(claimed.entry) || hasExplicitSuccess(claimed);
    if (!knownSuccess) {
      return { outcome: "failed", message: `签到失败：${unrecognizedResultDetail(claimed)}` };
    }
    return {
      outcome: "claimed",
      ...(hasAmount ? { credit: amount } : {}),
      message: `签到成功${hasAmount ? `，获得 $${amount.toFixed(2)} 额度` : ""}`,
    };
  }

  return {
    run,
    checkin: run,
    opener: manualOpener,
    pageUrl: manualPage,
    manualOutcome,
    resetManual(accountKey) {
      if (typeof manualOpener?.reset === "function") manualOpener.reset(accountKey);
    },
  };
}

export default createNyroCheckin;
