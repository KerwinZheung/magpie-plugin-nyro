import test from "node:test";
import assert from "node:assert/strict";
import NyroPlugin, { _internal } from "./index.mjs";

function reply(payload, { status = 200, challenge = false } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => name.toLowerCase() === "cf-mitigated" && challenge ? "challenge" : null },
    async text() { return typeof payload === "string" ? payload : JSON.stringify(payload); },
  };
}

async function withFetch(fetcher, run) {
  const original = globalThis.fetch;
  globalThis.fetch = fetcher;
  try { return await run(); }
  finally { globalThis.fetch = original; }
}

test("detects Cloudflare verification returned as JSON from status endpoint", async () => {
  const result = await withFetch(async () => reply({ message: "请先完成 Cloudflare 验证。" }), () => _internal.checkinStatus("test-token"));
  assert.equal(result.captcha, true);
  assert.match(result.error, /Cloudflare/);
});

test("detects Cloudflare verification returned as JSON from claim endpoint", async () => {
  const result = await withFetch(async () => reply({ message: "请先完成 Cloudflare 验证。" }), () => _internal.doCheckin("test-token"));
  assert.equal(result.captcha, true);
  assert.match(result.error, /Cloudflare/);
});

test("detects Cloudflare challenge response header", async () => {
  const result = await withFetch(async () => reply("challenge page", { status: 403, challenge: true }), () => _internal.checkinStatus("test-token"));
  assert.equal(result.captcha, true);
});

test("reports a manual-action outcome instead of ordinary failure", async () => {
  const plugin = await NyroPlugin({}, {});
  const result = await withFetch(async (url) => {
    if (String(url).endsWith("/api/me")) return reply({ checkedIn: false });
    if (String(url).endsWith("/api/checkin")) return reply({ message: "请先完成 Cloudflare 验证。" });
    throw new Error(`Unexpected URL: ${url}`);
  }, () => plugin.auth.checkin(async () => ({ metadata: { accessToken: "panel-token" } })));

  assert.equal(result.outcome, "captcha");
  assert.match(result.message, /由你本人完成验证/);
  assert.match(result.message, /https:\/\/sapi\.nyro\.lol\/checkin\//);
});

test("leaves ordinary check-in status unchanged", async () => {
  const result = await withFetch(async () => reply({ checkedIn: false, eligibility: { enabled: false } }), () => _internal.checkinStatus("test-token"));
  assert.equal(result.checkedIn, false);
  assert.equal(result.captcha, undefined);
});
