import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { removeTempDir, tempDir } from "../tests/node-temp.mjs";
import { createWeixinChannel } from "./weixin-ilink.mjs";

const tmpHome = () => tempDir("pipi-weixin-test-");
const json = (body, init = {}) => new Response(JSON.stringify(body), { status: init.status ?? 200, headers: { "content-type": "application/json", ...(init.headers || {}) } });
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fakeFetch(calls, handler) {
  return async (url, init = {}) => {
    const parsed = new URL(String(url));
    let body = {};
    if (init.body && typeof init.body === "string") {
      try { body = JSON.parse(init.body); } catch { body = {}; }
    }
    calls.push({ url: parsed, init, body });
    return handler({ url: parsed, init, body });
  };
}

function writeState(home, extra = {}) {
  fs.mkdirSync(path.join(home, "channels"), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(home, "channels", "weixin.json"), JSON.stringify({
    version: 1,
    accountId: "bot-1",
    userId: "owner-1",
    token: "bot-token",
    baseUrl: null,
    boundPersonaId: "persona-1",
    pairedPeers: [],
    pairing: { code: "654321", createdAt: 1, expiresAt: Date.now() + 60_000, failedAttempts: 0, lockedUntil: 0, rotation: 1 },
    contextTokens: {},
    getUpdatesBuf: "cursor-0",
    status: "connected",
    updatedAt: 1,
    ...extra,
  }), { mode: 0o600 });
}

function channel(home, calls, handler, delivered = [], extraOptions = {}) {
  return createWeixinChannel({
    home,
    baseUrl: "https://ilink.test",
    cdnUrl: "https://cdn.test/c2c",
    fetch: fakeFetch(calls, handler),
    deliver: async (message) => delivered.push(message),
    onStatusChange: () => {},
    ...extraOptions,
  });
}

async function readHttpBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function closeHttpServer(server) {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

async function startHttpServer(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => closeHttpServer(server));
  return `http://127.0.0.1:${server.address().port}`;
}

async function startHttpProxy(t) {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method, url: String(req.url || "") });
    let targetUrl;
    try {
      targetUrl = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
    } catch {
      res.writeHead(400).end();
      return;
    }
    const headers = { ...req.headers, host: targetUrl.host };
    delete headers["proxy-connection"];
    const upstream = http.request({
      hostname: targetUrl.hostname,
      port: targetUrl.port,
      path: `${targetUrl.pathname}${targetUrl.search}`,
      method: req.method,
      headers,
    }, (upstreamResponse) => {
      res.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
      upstreamResponse.pipe(res);
    });
    upstream.once("error", () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(upstream);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => closeHttpServer(server));
  return { url: `http://127.0.0.1:${server.address().port}`, seen };
}

test("official QR login wire shape persists bot token owner-only", async () => {
  const home = tmpHome();
  const calls = [];
  const c = channel(home, calls, ({ url }) => {
    if (url.pathname === "/ilink/bot/get_bot_qrcode") return json({ qrcode: "qr-1", qrcode_img_content: "https://qr.test/image" });
    if (url.pathname === "/ilink/bot/get_qrcode_status") return json({ status: "confirmed", bot_token: "bot-token", ilink_bot_id: "bot-1", ilink_user_id: "owner-1", baseurl: "https://redirect.test" });
    return json({});
  });
  try {
    const start = await c.startQrLogin();
    assert.deepEqual(start, { qrUrl: "https://qr.test/image", qrToken: "qr-1" });
    assert.equal(calls[0].init.method, "GET");
    assert.equal(calls[0].url.searchParams.get("bot_type"), "3");
    const done = await c.pollQrStatus("qr-1");
    assert.equal(done.status, "connected");
    assert.equal(calls[1].init.method, "GET");
    assert.equal(calls[1].url.searchParams.get("qrcode"), "qr-1");
    const file = path.join(home, "channels", "weixin.json");
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const state = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(state.token, "bot-token");
    assert.equal(state.baseUrl, "https://redirect.test");
    assert.equal(state.getUpdatesBuf, "");
    assert.deepEqual(state.contextTokens, {});
    await c.disconnect();
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("unpaired peer never receives the pairing secret and never wakes the agent", async () => {
  const home = tmpHome();
  writeState(home);
  const calls = [];
  const delivered = [];
  let updates = 0;
  const c = channel(home, calls, ({ url }) => {
    if (url.pathname === "/ilink/bot/getupdates") {
      updates += 1;
      return json({ ret: 0, get_updates_buf: `cursor-${updates}`, msgs: updates === 1 ? [{ message_id: "m1", from_user_id: "stranger", message_type: 1, context_token: "ctx-stranger", item_list: [{ type: 1, text_item: { text: "hello" } }] }] : [] });
    }
    if (url.pathname === "/ilink/bot/getconfig") return json({ ret: 0, typing_ticket: "ticket" });
    return json({ ret: 0 });
  }, delivered);
  try {
    await c.loadState();
    c.startPolling();
    for (let i = 0; i < 40 && !calls.some((x) => x.url.pathname === "/ilink/bot/sendmessage"); i++) await wait(10);
    c.stopPolling();
    const sent = calls.find((x) => x.url.pathname === "/ilink/bot/sendmessage");
    assert.ok(sent, "pairing hint should be sent");
    const text = sent.body.msg.item_list[0].text_item.text;
    assert.equal(text, "Please enter the 6-digit pairing code shown in pipi on your desktop.");
    assert.ok(!text.includes("654321"));
    assert.equal(delivered.length, 0);
    assert.equal(sent.init.headers.Authorization, "Bearer bot-token");
    assert.equal(sent.init.headers.AuthorizationType, "ilink_bot_token");
    await c.disconnect();
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("valid pairing rotates code; paired inbound uses official item_list and routes peer identity", async () => {
  const home = tmpHome();
  writeState(home);
  const calls = [];
  const delivered = [];
  let updates = 0;
  const c = channel(home, calls, ({ url }) => {
    if (url.pathname === "/ilink/bot/getupdates") {
      updates += 1;
      const msgs = updates === 1
        ? [{ message_id: "pair", from_user_id: "peer-1", message_type: 1, context_token: "ctx-1", item_list: [{ type: 1, text_item: { text: "654321" } }] }, { message_id: "real", from_user_id: "peer-1", message_type: 1, context_token: "ctx-1", item_list: [{ type: 1, text_item: { text: "hello agent" } }] }]
        : [];
      return json({ ret: 0, get_updates_buf: `cursor-${updates}`, msgs });
    }
    if (url.pathname === "/ilink/bot/getconfig") return json({ ret: 0, typing_ticket: "ticket" });
    return json({ ret: 0 });
  }, delivered);
  try {
    await c.loadState();
    c.startPolling();
    for (let i = 0; i < 50 && delivered.length === 0; i++) await wait(10);
    c.stopPolling();
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].peerId, "peer-1");
    assert.equal(delivered[0].text, "hello agent");
    let state;
    for (let i = 0; i < 30; i++) {
      state = JSON.parse(fs.readFileSync(path.join(home, "channels", "weixin.json"), "utf8"));
      if (state.lastPeerId === "peer-1") break;
      await wait(10);
    }
    assert.deepEqual(state.pairedPeers, ["peer-1"]);
    assert.notEqual(state.pairing.code, "654321");
    assert.equal(state.contextTokens["bot-1:peer-1"], "ctx-1");
    assert.equal(state.lastPeerId, "peer-1");
    assert.equal(state.getUpdatesBuf.length > 0, true);
    await c.disconnect();
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("-14 clears context tokens and update cursor and expires the channel", async () => {
  const home = tmpHome();
  writeState(home, { contextTokens: { "bot-1:peer-1": "ctx-1" }, getUpdatesBuf: "cursor-secret" });
  const statuses = [];
  const c = createWeixinChannel({
    home,
    baseUrl: "https://ilink.test",
    fetch: async () => json({ ret: -14, errcode: -14, errmsg: "session timeout" }),
    deliver: async () => {},
    onStatusChange: (status) => statuses.push(status),
  });
  try {
    await c.loadState();
    c.startPolling();
    for (let i = 0; i < 30 && statuses.length === 0; i++) await wait(10);
    const state = JSON.parse(fs.readFileSync(path.join(home, "channels", "weixin.json"), "utf8"));
    assert.equal(state.status, "expired");
    assert.equal(state.getUpdatesBuf, "");
    assert.deepEqual(state.contextTokens, {});
    await c.disconnect();
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("client-side long-poll timeout is an empty poll and the loop keeps receiving", async () => {
  const home = tmpHome();
  writeState(home, { pairedPeers: ["peer-1"], contextTokens: { "bot-1:peer-1": "ctx-1" } });
  const calls = [];
  const delivered = [];
  let updates = 0;
  const c = channel(home, calls, ({ url, init }) => {
    if (url.pathname === "/ilink/bot/getupdates") {
      updates += 1;
      if (updates === 1) return json({ ret: 0, get_updates_buf: "cursor-0", msgs: [], longpolling_timeout_ms: 10 });
      if (updates === 2) {
        return new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          }, { once: true });
        });
      }
      return json({ ret: 0, get_updates_buf: "cursor-after-timeout", msgs: [{ message_id: "after-timeout", from_user_id: "peer-1", message_type: 1, context_token: "ctx-1", item_list: [{ type: 1, text_item: { text: "still alive" } }] }] });
    }
    if (url.pathname === "/ilink/bot/getconfig") return json({ ret: 0, typing_ticket: "ticket" });
    return json({ ret: 0 });
  }, delivered, { longPollTimeoutMs: 1000 });
  try {
    await c.loadState();
    c.startPolling();
    for (let i = 0; i < 100 && delivered.length === 0; i++) await wait(10);
    assert.equal(delivered.length, 1, "a client-side AbortError must not kill the long-poll loop");
    assert.equal(delivered[0].text, "still alive");
    assert.ok(updates >= 3);
    assert.equal((await c.getStatus()).status, "connected");
    c.stopPolling();
    await c.disconnect();
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("-2 unknown error backs off and retries without expiring the channel", async () => {
  const home = tmpHome();
  writeState(home, { pairedPeers: ["peer-1"], contextTokens: { "bot-1:peer-1": "ctx-1" } });
  const calls = [];
  const delivered = [];
  let updates = 0;
  const c = channel(home, calls, ({ url }) => {
    if (url.pathname === "/ilink/bot/getupdates") {
      updates += 1;
      if (updates === 1) return json({ ret: -2, errmsg: "unknown error" });
      return json({ ret: 0, get_updates_buf: "cursor-after--2", msgs: updates === 2 ? [{ message_id: "after--2", from_user_id: "peer-1", message_type: 1, context_token: "ctx-1", item_list: [{ type: 1, text_item: { text: "recovered" } }] }] : [] });
    }
    if (url.pathname === "/ilink/bot/getconfig") return json({ ret: 0, typing_ticket: "ticket" });
    return json({ ret: 0 });
  }, delivered, { pollRetryDelayMs: 10, pollBackoffDelayMs: 30 });
  try {
    await c.loadState();
    c.startPolling();
    for (let i = 0; i < 100 && delivered.length === 0; i++) await wait(10);
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].text, "recovered");
    assert.ok(updates >= 2);
    assert.equal((await c.getStatus()).status, "connected");
    const state = JSON.parse(fs.readFileSync(path.join(home, "channels", "weixin.json"), "utf8"));
    assert.equal(state.status, "connected");
    c.stopPolling();
    await c.disconnect();
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("QR polling survives gateway errors and follows scaned_but_redirect to the redirected host", async () => {
  const home = tmpHome();
  const calls = [];
  let qrPolls = 0;
  const c = channel(home, calls, ({ url }) => {
    if (url.pathname === "/ilink/bot/get_bot_qrcode") return json({ qrcode: "qr-redirect", qrcode_img_content: "https://qr.test/redirect" });
    if (url.pathname === "/ilink/bot/get_qrcode_status") {
      qrPolls += 1;
      if (qrPolls === 1) return json({ error: "gateway timeout" }, { status: 524 });
      if (qrPolls === 2) return json({ status: "scaned_but_redirect", redirect_host: "redirect.test" });
      return json({ status: "confirmed", bot_token: "bot-token", ilink_bot_id: "bot-1", ilink_user_id: "owner-1" });
    }
    return json({ ret: 0 });
  });
  try {
    const started = await c.startQrLogin();
    assert.equal((await c.pollQrStatus(started.qrToken)).status, "waiting");
    const redirected = await c.pollQrStatus(started.qrToken);
    assert.equal(redirected.status, "waiting");
    assert.equal(redirected.scanned, true);
    const done = await c.pollQrStatus(started.qrToken);
    assert.equal(done.status, "connected");
    assert.equal(calls[1].url.host, "ilink.test");
    assert.equal(calls[2].url.host, "ilink.test");
    assert.equal(calls[3].url.host, "redirect.test");
    await c.disconnect();
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("getConfig failure backs off silently and never expires the channel", async () => {
  const home = tmpHome();
  writeState(home, { pairedPeers: ["peer-1"], contextTokens: { "bot-1:peer-1": "ctx-1" } });
  const calls = [];
  const c = channel(home, calls, ({ url }) => {
    if (url.pathname === "/ilink/bot/getconfig") return json({ ret: -14, errcode: -14, errmsg: "session timeout" });
    return json({ ret: 0 });
  });
  try {
    await c.loadState();
    const hook = c.getOutboundHook();
    assert.ok(hook);
    await hook.sendTyping("peer-1", 1);
    await hook.sendTyping("peer-1", 2);
    assert.equal(calls.filter((call) => call.url.pathname === "/ilink/bot/getconfig").length, 1, "the failed config lookup must back off instead of refetching immediately");
    assert.equal(calls.some((call) => call.url.pathname === "/ilink/bot/sendtyping"), false);
    assert.equal((await c.getStatus()).status, "connected");
    const state = JSON.parse(fs.readFileSync(path.join(home, "channels", "weixin.json"), "utf8"));
    assert.equal(state.status, "connected");
    await c.disconnect();
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("unreadable or corrupt channel state warns without secrets and is not overwritten", async () => {
  const home = tmpHome();
  const file = path.join(home, "channels", "weixin.json");
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const corrupt = `{"token":"bot-token","pairingCode":"654321",`;
  fs.writeFileSync(file, corrupt, { mode: 0o600 });
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.map((arg) => typeof arg === "string" ? arg : JSON.stringify(arg)).join(" "));
  const c = channel(home, [], () => json({ ret: 0 }));
  try {
    await c.loadState();
    await c.resetPairing();
    assert.equal(fs.readFileSync(file, "utf8"), corrupt);
    assert.ok(warnings.some((line) => line.includes("channel state could not be loaded")));
    assert.ok(!warnings.join("\n").includes("bot-token"));
    assert.ok(!warnings.join("\n").includes("654321"));
  } finally {
    console.warn = originalWarn;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("lossless uint64 message ids prevent precision-collision dedup drops", async () => {
  const home = tmpHome();
  writeState(home, { pairedPeers: ["peer-1"], contextTokens: { "bot-1:peer-1": "ctx-1" } });
  const calls = [];
  const delivered = [];
  let updates = 0;
  const c = channel(home, calls, ({ url }) => {
    if (url.pathname === "/ilink/bot/getupdates") {
      updates += 1;
      if (updates === 1) {
        return new Response(`{"ret":0,"get_updates_buf":"cursor-large-ids","msgs":[${[
          `{"message_id":90071992547409921,"from_user_id":"peer-1","message_type":1,"context_token":"ctx-1","item_list":[{"type":1,"text_item":{"text":"first"}}]}`,
          `{"message_id":90071992547409923,"from_user_id":"peer-1","message_type":1,"context_token":"ctx-1","item_list":[{"type":1,"text_item":{"text":"second"}}]}`,
        ].join(",")}]}`, { status: 200, headers: { "content-type": "application/json" } });
      }
      return json({ ret: 0, msgs: [] });
    }
    if (url.pathname === "/ilink/bot/getconfig") return json({ ret: 0, typing_ticket: "ticket" });
    return json({ ret: 0 });
  }, delivered);
  try {
    await c.loadState();
    c.startPolling();
    for (let i = 0; i < 50 && delivered.length < 2; i++) await wait(10);
    c.stopPolling();
    assert.deepEqual(delivered.map((message) => message.text), ["first", "second"]);
    await c.disconnect();
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("outbound reply uses typing ticket, exact official sendmessage shape, and unique client ids", async () => {
  const home = tmpHome();
  writeState(home, { pairedPeers: ["peer-1"], contextTokens: { "bot-1:peer-1": "ctx-1" } });
  const calls = [];
  const c = channel(home, calls, ({ url }) => url.pathname === "/ilink/bot/getconfig" ? json({ ret: 0, typing_ticket: "ticket-1" }) : json({ ret: 0 }));
  try {
    await c.loadState();
    const hook = c.getOutboundHook();
    assert.ok(hook);
    await hook.sendReply("peer-1", "hello back");
    const typing = calls.filter((x) => x.url.pathname === "/ilink/bot/sendtyping");
    assert.equal(typing.length, 2);
    assert.deepEqual(typing.map((x) => x.body.status), [1, 2]);
    const send = calls.find((x) => x.url.pathname === "/ilink/bot/sendmessage");
    assert.equal(send.body.msg.from_user_id, "");
    assert.equal(send.body.msg.to_user_id, "peer-1");
    assert.equal(send.body.msg.message_type, 2);
    assert.equal(send.body.msg.message_state, 2);
    assert.equal(send.body.msg.context_token, "ctx-1");
    assert.equal(send.body.msg.item_list[0].type, 1);
    assert.equal(send.body.msg.item_list[0].text_item.text, "hello back");
    assert.ok(send.body.msg.client_id);
    assert.equal(send.init.headers["iLink-App-Id"], "bot");
    assert.equal(send.init.headers["iLink-App-ClientVersion"], "65536");
    assert.equal(send.init.headers.AuthorizationType, "ilink_bot_token");
    assert.ok(send.init.headers["X-WECHAT-UIN"]);
    assert.equal(send.body.base_info.channel_version, "1.0.0");
    assert.equal(send.body.base_info.bot_agent, "pipi/1");
    await c.disconnect();
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("sendReply retries transient sendmessage failures with the same client id", async () => {
  const home = tmpHome();
  writeState(home, { pairedPeers: ["peer-1"], contextTokens: { "bot-1:peer-1": "ctx-1" } });
  const calls = [];
  let attempts = 0;
  const c = channel(home, calls, ({ url }) => {
    if (url.pathname === "/ilink/bot/getconfig") return json({ ret: 0, typing_ticket: "ticket" });
    if (url.pathname === "/ilink/bot/sendmessage") {
      attempts += 1;
      if (attempts === 1) return json({ error: "upstream unavailable" }, { status: 503 });
      if (attempts === 2) throw new Error("socket hang up");
      return json({ ret: 0, message_id: "sent-after-retry" });
    }
    return json({ ret: 0 });
  }, [], { sendRetryDelaysMs: [1, 1] });
  try {
    await c.loadState();
    await c.getOutboundHook().sendReply("peer-1", "retry me");
    const sends = calls.filter((call) => call.url.pathname === "/ilink/bot/sendmessage");
    assert.equal(sends.length, 3);
    assert.equal(new Set(sends.map((call) => call.body.msg.client_id)).size, 1, "every retry must reuse the original idempotent client_id");
    assert.equal(attempts, 3);
    await c.disconnect();
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("sendReply never retries an expired iLink session", async () => {
  const home = tmpHome();
  writeState(home, { pairedPeers: ["peer-1"], contextTokens: { "bot-1:peer-1": "ctx-1" } });
  const calls = [];
  const c = channel(home, calls, ({ url }) => {
    if (url.pathname === "/ilink/bot/getconfig") return json({ ret: 0, typing_ticket: "ticket" });
    if (url.pathname === "/ilink/bot/sendmessage") return json({ ret: -14, errcode: -14, errmsg: "session timeout" });
    return json({ ret: 0 });
  }, [], { sendRetryDelaysMs: [1, 1] });
  try {
    await c.loadState();
    await assert.rejects(c.getOutboundHook().sendReply("peer-1", "do not retry"), /session expired/);
    assert.equal(calls.filter((call) => call.url.pathname === "/ilink/bot/sendmessage").length, 1);
    assert.equal((await c.getStatus()).status, "expired");
    await c.disconnect();
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("sendReply never retries a permanent HTTP 4xx failure", async () => {
  const home = tmpHome();
  writeState(home, { pairedPeers: ["peer-1"], contextTokens: { "bot-1:peer-1": "ctx-1" } });
  const calls = [];
  const c = channel(home, calls, ({ url }) => {
    if (url.pathname === "/ilink/bot/getconfig") return json({ ret: 0, typing_ticket: "ticket" });
    if (url.pathname === "/ilink/bot/sendmessage") return json({ error: "bad request" }, { status: 400 });
    return json({ ret: 0 });
  }, [], { sendRetryDelaysMs: [1, 1] });
  try {
    await c.loadState();
    await assert.rejects(c.getOutboundHook().sendReply("peer-1", "do not retry"), /HTTP 400/);
    assert.equal(calls.filter((call) => call.url.pathname === "/ilink/bot/sendmessage").length, 1);
    assert.equal((await c.getStatus()).status, "connected");
    await c.disconnect();
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("inbound encrypted image uses all official media fields and lands in media cache", async () => {
  const home = tmpHome();
  writeState(home, { pairedPeers: ["peer-1"] });
  const key = crypto.randomBytes(16);
  const plain = Buffer.from("fake-jpeg-bytes");
  const cipher = crypto.createCipheriv("aes-128-ecb", key, null);
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
  const calls = [];
  const delivered = [];
  let updates = 0;
  const c = channel(home, calls, async ({ url }) => {
    if (url.pathname === "/ilink/bot/getupdates") {
      updates += 1;
      return json({ ret: 0, msgs: updates === 1 ? [{ message_id: "img", from_user_id: "peer-1", message_type: 1, context_token: "ctx", item_list: [{ type: 2, image_item: { aeskey: key.toString("hex"), media: { full_url: "https://media.test/image", aes_key: key.toString("base64") } } }] }] : [] });
    }
    if (String(url) === "https://media.test/image") return new Response(encrypted);
    return json({ ret: 0 });
  }, delivered);
  try {
    await c.loadState();
    c.startPolling();
    for (let i = 0; i < 50 && delivered.length === 0; i++) await wait(10);
    c.stopPolling();
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].attachments[0].mimeType, "image/jpeg");
    assert.deepEqual(fs.readFileSync(delivered[0].attachments[0].path), plain);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("inbound media accepts raw-base64, base64-of-hex, and direct-hex AES keys", async () => {
  for (const encoding of ["raw-base64", "base64-of-hex", "direct-hex"]) {
    const home = tmpHome();
    writeState(home, { pairedPeers: ["peer-key"] });
    const key = crypto.randomBytes(16);
    const plain = Buffer.from(`plain-${encoding}`);
    const cipher = crypto.createCipheriv("aes-128-ecb", key, null);
    const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
    const delivered = [];
    let updates = 0;
    const encoded = encoding === "raw-base64" ? key.toString("base64") : encoding === "base64-of-hex" ? Buffer.from(key.toString("hex"), "utf8").toString("base64") : key.toString("hex");
    const imageItem = encoding === "direct-hex"
      ? { aeskey: encoded, media: { full_url: "https://media.test/key-image" } }
      : { media: { full_url: "https://media.test/key-image", aes_key: encoded } };
    const c = channel(home, [], async ({ url }) => {
      if (url.pathname === "/ilink/bot/getupdates") {
        updates += 1;
        return json({ ret: 0, msgs: updates === 1 ? [{ message_id: `key-${encoding}`, from_user_id: "peer-key", message_type: 1, context_token: "ctx", item_list: [{ type: 2, image_item: imageItem }] }] : [] });
      }
      if (String(url) === "https://media.test/key-image") return new Response(encrypted);
      return json({ ret: 0 });
    }, delivered);
    try {
      await c.loadState();
      c.startPolling();
      for (let i = 0; i < 50 && delivered.length === 0; i++) await wait(10);
      c.stopPolling();
      assert.equal(delivered.length, 1, encoding);
      assert.deepEqual(fs.readFileSync(delivered[0].attachments[0].path), plain, encoding);
      await c.disconnect();
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  }
});

test("context token and update cursor survive a channel restart", async () => {
  const home = tmpHome();
  writeState(home, { pairedPeers: ["peer-1"], contextTokens: { "bot-1:peer-1": "ctx-persisted" }, getUpdatesBuf: "cursor-persisted" });
  const calls = [];
  const c = channel(home, calls, ({ url }) => url.pathname === "/ilink/bot/getconfig" ? json({ ret: 0, typing_ticket: "ticket" }) : json({ ret: 0 }));
  try {
    await c.loadState();
    await c.getOutboundHook().sendReply("peer-1", "after restart");
    const poll = calls.find((x) => x.url.pathname === "/ilink/bot/sendmessage");
    assert.equal(poll.body.msg.context_token, "ctx-persisted");
    await c.disconnect();
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("defaultPeerId prefers the latest valid peer and falls back in reverse pairing order", async () => {
  for (const [name, extra, expected] of [
    ["latest", { lastPeerId: "peer-1" }, "peer-1"],
    ["fallback", { lastPeerId: "peer-missing" }, "peer-2"],
    ["none", { lastPeerId: "peer-1", contextTokens: {} }, null],
  ]) {
    const home = tmpHome();
    writeState(home, {
      pairedPeers: ["peer-1", "peer-2"],
      contextTokens: { "bot-1:peer-1": "ctx-1", "bot-1:peer-2": "ctx-2" },
      ...extra,
    });
    const c = channel(home, [], () => json({ ret: 0 }));
    try {
      await c.loadState();
      assert.equal(c.getOutboundHook().defaultPeerId(), expected, name);
      await c.disconnect();
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  }
});

test("five wrong pairing codes lock and rotate without ever exposing either secret", async () => {
  const home = tmpHome();
  writeState(home);
  const calls = [];
  let updates = 0;
  const c = channel(home, calls, ({ url }) => {
    if (url.pathname === "/ilink/bot/getupdates") {
      updates += 1;
      const msgs = updates === 1 ? Array.from({ length: 5 }, (_, i) => ({ message_id: `bad-${i}`, from_user_id: "peer-bad", message_type: 1, context_token: "ctx-bad", item_list: [{ type: 1, text_item: { text: "000000" } }] })) : [];
      return json({ ret: 0, msgs });
    }
    if (url.pathname === "/ilink/bot/getconfig") return json({ ret: 0, typing_ticket: "ticket" });
    return json({ ret: 0 });
  });
  try {
    await c.loadState();
    c.startPolling();
    for (let i = 0; i < 50 && calls.filter((x) => x.url.pathname === "/ilink/bot/sendmessage").length < 5; i++) await wait(10);
    c.stopPolling();
    const state = JSON.parse(fs.readFileSync(path.join(home, "channels", "weixin.json"), "utf8"));
    assert.ok(state.pairing.lockedUntil > Date.now());
    assert.notEqual(state.pairing.code, "654321");
    for (const send of calls.filter((x) => x.url.pathname === "/ilink/bot/sendmessage")) {
      const text = send.body.msg.item_list[0].text_item.text;
      assert.ok(!text.includes("654321"));
      assert.ok(!text.includes(state.pairing.code));
    }
    await c.disconnect();
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("stopPolling aborts the in-flight long poll", async () => {
  const home = tmpHome();
  writeState(home);
  let sawAbort = false;
  const c = createWeixinChannel({
    home,
    baseUrl: "https://ilink.test",
    fetch: (_url, init = {}) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => {
        sawAbort = true;
        const error = new Error("aborted");
        error.name = "AbortError";
        reject(error);
      }, { once: true });
    }),
    deliver: async () => {},
  });
  try {
    await c.loadState();
    c.startPolling();
    await wait(10);
    c.stopPolling();
    for (let i = 0; i < 30 && !sawAbort; i++) await wait(10);
    assert.equal(sawAbort, true);
    await c.disconnect();
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("CDN media download and upload are bounded by abortable timeouts", async () => {
  const downloadHome = tmpHome();
  writeState(downloadHome, { pairedPeers: ["peer-1"], contextTokens: { "bot-1:peer-1": "ctx-media" } });
  let downloadAborted = false;
  let updates = 0;
  const downloadChannel = createWeixinChannel({
    home: downloadHome,
    baseUrl: "https://ilink.test",
    cdnUrl: "https://cdn.test/c2c",
    mediaDownloadTimeoutMs: 25,
    fetch: fakeFetch([], ({ url, init }) => {
      if (url.hostname === "cdn.test") {
        return new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            downloadAborted = true;
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          }, { once: true });
        });
      }
      if (url.pathname === "/ilink/bot/getupdates") {
        updates += 1;
        return json({
          ret: 0,
          get_updates_buf: "cursor-1",
          msgs: updates === 1 ? [{ message_id: "img-1", from_user_id: "peer-1", message_type: 1, context_token: "ctx-media", item_list: [{ type: 2, image_item: { media: { encrypt_query_param: "encrypted" } } }] }] : [],
        });
      }
      return json({ ret: 0 });
    }),
    deliver: async () => {},
    onStatusChange: () => {},
  });
  try {
    await downloadChannel.loadState();
    downloadChannel.startPolling();
    for (let i = 0; i < 100 && !downloadAborted; i++) await wait(10);
    assert.equal(downloadAborted, true, "a stuck CDN download must be aborted by its timeout");
    downloadChannel.stopPolling();
    await downloadChannel.disconnect();
  } finally { fs.rmSync(downloadHome, { recursive: true, force: true }); }

  const uploadHome = tmpHome();
  writeState(uploadHome, { pairedPeers: ["peer-1"], contextTokens: { "bot-1:peer-1": "ctx-media" } });
  const mediaPath = path.join(uploadHome, "report.txt");
  fs.writeFileSync(mediaPath, "report-body");
  let uploadAborted = false;
  const uploadChannel = createWeixinChannel({
    home: uploadHome,
    baseUrl: "https://ilink.test",
    cdnUrl: "https://cdn.test/c2c",
    mediaUploadTimeoutMs: 25,
    sendRetryDelaysMs: [2, 4],
    fetch: fakeFetch([], ({ url, init }) => {
      if (url.pathname === "/ilink/bot/getconfig") return json({ ret: 0, typing_ticket: "ticket" });
      if (url.pathname === "/ilink/bot/getuploadurl") return json({ ret: 0, upload_full_url: "https://cdn.test/upload-full" });
      if (String(url) === "https://cdn.test/upload-full") {
        return new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            uploadAborted = true;
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          }, { once: true });
        });
      }
      return json({ ret: 0 });
    }),
    deliver: async () => {},
    onStatusChange: () => {},
  });
  const uploadKeepalive = setInterval(() => {}, 10);
  try {
    await uploadChannel.loadState();
    await assert.rejects(
      uploadChannel.getOutboundHook().sendMedia("peer-1", { path: mediaPath, mimeType: "text/plain", name: "report.txt" }),
      /aborted/,
    );
    assert.equal(uploadAborted, true, "a stuck CDN upload must be aborted by its timeout");
    await uploadChannel.disconnect();
  } finally {
    clearInterval(uploadKeepalive);
    fs.rmSync(uploadHome, { recursive: true, force: true });
  }
}, 5000);

test("outbound media uses getuploadurl, AES-128-ECB CDN upload, and official file item shape", async () => {
  const home = tmpHome();
  writeState(home, { pairedPeers: ["peer-1"], contextTokens: { "bot-1:peer-1": "ctx-media" } });
  const mediaPath = path.join(home, "report.txt");
  fs.writeFileSync(mediaPath, "report-body");
  const calls = [];
  let uploadedBytes;
  const c = channel(home, calls, ({ url, init }) => {
    if (url.pathname === "/ilink/bot/getconfig") return json({ ret: 0, typing_ticket: "ticket" });
    if (url.pathname === "/ilink/bot/getuploadurl") return json({ ret: 0, upload_full_url: "https://cdn.test/upload-full" });
    if (String(url) === "https://cdn.test/upload-full") {
      uploadedBytes = Buffer.from(init.body);
      return new Response("", { status: 200, headers: { "x-encrypted-param": "download-param" } });
    }
    return json({ ret: 0 });
  });
  try {
    await c.loadState();
    await c.getOutboundHook().sendMedia("peer-1", { path: mediaPath, mimeType: "text/plain", name: "report.txt" });
    assert.ok(uploadedBytes.length > Buffer.byteLength("report-body"), "AES padding expands ciphertext");
    const uploadReq = calls.find((x) => x.url.pathname === "/ilink/bot/getuploadurl");
    assert.equal(uploadReq.body.media_type, 3);
    assert.equal(uploadReq.body.rawsize, Buffer.byteLength("report-body"));
    const send = calls.filter((x) => x.url.pathname === "/ilink/bot/sendmessage").at(-1);
    assert.equal(send.body.msg.item_list[0].type, 4);
    assert.equal(send.body.msg.item_list[0].file_item.file_name, "report.txt");
    assert.equal(send.body.msg.item_list[0].file_item.media.encrypt_query_param, "download-param");
    await c.disconnect();
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});


test("sendTurn through proxiedFetch and a local HTTP proxy uploads intact PNG ciphertext as image_item", async (t) => {
  const home = tmpHome();
  writeState(home, { pairedPeers: ["peer-1"], contextTokens: { "bot-1:peer-1": "ctx-media" } });
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  const mediaPath = path.join(home, "pixel.png");
  fs.writeFileSync(mediaPath, png);

  const cdnBodies = [];
  const cdnOrigin = await startHttpServer(t, async (req, res) => {
    if (req.method !== "POST" || req.url !== "/upload-full") {
      res.writeHead(404).end();
      return;
    }
    cdnBodies.push(await readHttpBody(req));
    res.writeHead(200, { "x-encrypted-param": "download-param" }).end();
  });
  const ilinkRequests = [];
  const ilinkOrigin = await startHttpServer(t, async (req, res) => {
    const raw = await readHttpBody(req);
    const body = raw.length ? JSON.parse(raw.toString("utf8")) : {};
    ilinkRequests.push({ url: req.url, body });
    const reply = (payload) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(payload));
    if (req.url === "/ilink/bot/getconfig") return reply({ ret: 0, typing_ticket: "ticket" });
    if (req.url === "/ilink/bot/getuploadurl") return reply({ ret: 0, upload_full_url: `${cdnOrigin}/upload-full` });
    if (req.url === "/ilink/bot/sendtyping") return reply({ ret: 0 });
    if (req.url === "/ilink/bot/sendmessage") return reply({ ret: 0, message_id: `out-${ilinkRequests.length}` });
    return reply({ ret: 0 });
  });
  const proxy = await startHttpProxy(t);

  const proxyEnvKeys = ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy"];
  const savedEnv = new Map(proxyEnvKeys.map((key) => [key, process.env[key]]));
  for (const key of proxyEnvKeys.filter((name) => name.toLowerCase().includes("proxy") && !name.toLowerCase().startsWith("no_"))) process.env[key] = proxy.url;
  process.env.NO_PROXY = "";
  process.env.no_proxy = "";
  let c;
  try {
    c = createWeixinChannel({
      home,
      baseUrl: ilinkOrigin,
      cdnUrl: `${cdnOrigin}/c2c`,
      deliver: async () => {},
      onStatusChange: () => {},
    });
    await c.loadState();
    await c.getOutboundHook().sendTurn("peer-1", {
      media: [{ path: mediaPath, mimeType: "image/png", name: "pixel.png" }],
    });

    assert.ok(proxy.seen.some((request) => request.method === "POST" && request.url.includes("/upload-full")), "the CDN upload went through the local HTTP proxy");
    assert.equal(cdnBodies.length, 1);
    const uploadRequest = ilinkRequests.find((request) => request.url === "/ilink/bot/getuploadurl");
    assert.ok(uploadRequest);
    assert.equal(uploadRequest.body.media_type, 1);
    const aeskey = Buffer.from(uploadRequest.body.aeskey, "hex");
    assert.equal(aeskey.length, 16);
    const decipher = crypto.createDecipheriv("aes-128-ecb", aeskey, null);
    const decrypted = Buffer.concat([decipher.update(cdnBodies[0]), decipher.final()]);
    assert.deepEqual(decrypted, png);

    const sends = ilinkRequests.filter((request) => request.url === "/ilink/bot/sendmessage");
    assert.equal(sends.length, 1);
    const item = sends[0].body.msg.item_list[0];
    assert.equal(item.type, 2);
    assert.ok(item.image_item);
    assert.equal(item.image_item.media.encrypt_query_param, "download-param");
    await c.disconnect();
    c = undefined;
  } finally {
    if (c) await c.disconnect().catch(() => undefined);
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("CDN upload retries transient failures but never permanent 4xx", async () => {
  for (const scenario of ["server-error", "rate-limited", "client-error"]) {
    const home = tmpHome();
    writeState(home, { pairedPeers: ["peer-1"], contextTokens: { "bot-1:peer-1": "ctx-media" } });
    const mediaPath = path.join(home, "report.txt");
    fs.writeFileSync(mediaPath, "report-body");
    const calls = [];
    let cdnPosts = 0;
    const c = channel(home, calls, ({ url, init }) => {
      if (url.pathname === "/ilink/bot/getconfig") return json({ ret: 0, typing_ticket: "ticket" });
      if (url.pathname === "/ilink/bot/getuploadurl") return json({ ret: 0, upload_full_url: "https://cdn.test/upload-full" });
      if (String(url) === "https://cdn.test/upload-full") {
        cdnPosts += 1;
        if (scenario === "server-error" && cdnPosts === 1) return new Response("", { status: 503 });
        if (scenario === "rate-limited" && cdnPosts === 1) return new Response("", { status: 429 });
        if (scenario === "client-error") return new Response("", { status: 400, headers: { "x-error-message": "bad ciphertext" } });
        return new Response("", { status: 200, headers: { "x-encrypted-param": "download-param" } });
      }
      return json({ ret: 0 });
    }, [], { sendRetryDelaysMs: [2, 4] });
    try {
      await c.loadState();
      if (scenario === "server-error" || scenario === "rate-limited") {
        await c.getOutboundHook().sendMedia("peer-1", { path: mediaPath, mimeType: "text/plain", name: "report.txt" });
        assert.equal(cdnPosts, 2, "a transient CDN failure or 429 is retried once before succeeding");
        const send = calls.filter((x) => x.url.pathname === "/ilink/bot/sendmessage").at(-1);
        assert.equal(send.body.msg.item_list[0].file_item.media.encrypt_query_param, "download-param");
      } else {
        await assert.rejects(c.getOutboundHook().sendMedia("peer-1", { path: mediaPath, mimeType: "text/plain", name: "report.txt" }), /HTTP 400: bad ciphertext/);
        assert.equal(cdnPosts, 1, "a permanent CDN 4xx is never retried");
      }
      await c.disconnect();
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  }
});

test("a failed delivery is retried without duplicating the successful prefix or acking the cursor early", async () => {
  const home = tmpHome();
  writeState(home, { pairedPeers: ["peer-1"] });
  const calls = [];
  const delivered = [];
  let badFailures = 0;
  const c = createWeixinChannel({
    home,
    baseUrl: "https://ilink.test",
    cdnUrl: "https://cdn.test/c2c",
    fetch: fakeFetch(calls, ({ url }) => {
      if (url.pathname === "/ilink/bot/getupdates") {
        return json({
          ret: 0,
          get_updates_buf: "cursor-1",
          msgs: [
            { message_id: "good", from_user_id: "peer-1", message_type: 1, context_token: "ctx", item_list: [{ type: 1, text_item: { text: "good" } }] },
            { message_id: "bad", from_user_id: "peer-1", message_type: 1, context_token: "ctx", item_list: [{ type: 1, text_item: { text: "bad" } }] },
          ],
        });
      }
      return json({ ret: 0 });
    }),
    deliver: async (message) => {
      if (message.text === "bad" && badFailures++ === 0) throw new Error("temporary delivery failure");
      delivered.push(message);
    },
    onStatusChange: () => {},
  });
  try {
    await c.loadState();
    c.startPolling();
    for (let i = 0; i < 260 && delivered.length < 2; i++) await wait(25);
    for (let i = 0; i < 20 && !calls.some((x) => x.url.pathname === "/ilink/bot/getupdates" && x.body.get_updates_buf === "cursor-1"); i++) await wait(25);
    c.stopPolling();
    assert.deepEqual(delivered.map((message) => message.text), ["good", "bad"]);
    assert.equal(delivered.filter((message) => message.text === "good").length, 1);
    const cursors = calls.filter((x) => x.url.pathname === "/ilink/bot/getupdates").map((x) => x.body.get_updates_buf);
    assert.ok(cursors.length >= 2);
    assert.equal(cursors[0], "cursor-0");
    assert.ok(cursors.slice(1).includes("cursor-0"), "the failed batch must be retried with the previous cursor");
    const state = JSON.parse(fs.readFileSync(path.join(home, "channels", "weixin.json"), "utf8"));
    assert.equal(state.getUpdatesBuf, "cursor-1");
    assert.ok(state.seenMessages["bot-1:peer-1:good"]);
    assert.ok(state.seenMessages["bot-1:peer-1:bad"]);

    const replayed = [];
    const restarted = channel(home, [], ({ url }) => url.pathname === "/ilink/bot/getupdates"
      ? json({ ret: 0, get_updates_buf: "cursor-1", msgs: [{ message_id: "good", from_user_id: "peer-1", message_type: 1, context_token: "ctx", item_list: [{ type: 1, text_item: { text: "good" } }] }] })
      : json({ ret: 0 }), replayed);
    await restarted.loadState();
    restarted.startPolling();
    await wait(120);
    restarted.stopPolling();
    assert.equal(replayed.length, 0);
    await restarted.disconnect();
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
}, 10000);

test("long outbound text chunks never split a surrogate pair", async () => {
  const home = tmpHome();
  writeState(home, { pairedPeers: ["peer-1"], contextTokens: { "bot-1:peer-1": "ctx-1" } });
  const calls = [];
  const c = channel(home, calls, ({ url }) => url.pathname === "/ilink/bot/getconfig" ? json({ ret: 0, typing_ticket: "ticket" }) : json({ ret: 0 }));
  try {
    await c.loadState();
    const text = `${"a".repeat(1999)}🔥${"b".repeat(100)}`;
    await c.getOutboundHook().sendReply("peer-1", text);
    const chunks = calls.filter((x) => x.url.pathname === "/ilink/bot/sendmessage").map((x) => x.body.msg.item_list[0].text_item.text);
    assert.ok(chunks.length > 1);
    assert.equal(chunks.join(""), text);
    for (const chunk of chunks) {
      assert.ok(chunk.length <= 2000);
      const tail = chunk.charCodeAt(chunk.length - 1);
      assert.ok(!(tail >= 0xd800 && tail <= 0xdbff), "chunk must not end in a lone high surrogate");
    }
    await c.disconnect();
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("sendTurn serializes per-peer sends, keeps one typing span, and continues past a bad attachment", async () => {
  const home = tmpHome();
  writeState(home, { pairedPeers: ["peer-1"], contextTokens: { "bot-1:peer-1": "ctx-1" } });
  const goodPath = path.join(home, "good.txt");
  fs.writeFileSync(goodPath, "good-file");
  const calls = [];
  const sentItems = [];
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  const c = channel(home, calls, async ({ url }) => {
    if (url.pathname === "/ilink/bot/getconfig") return json({ ret: 0, typing_ticket: "ticket" });
    if (url.pathname === "/ilink/bot/getuploadurl") return json({ ret: 0, upload_full_url: "https://cdn.test/upload-full" });
    if (String(url) === "https://cdn.test/upload-full") return new Response("", { status: 200, headers: { "x-encrypted-param": "download-param" } });
    if (url.pathname === "/ilink/bot/sendmessage") {
      const item = calls.at(-1).body.msg.item_list[0];
      sentItems.push(item);
      if (item.text_item?.text === "first") await firstGate;
    }
    return json({ ret: 0 });
  }, [], { sendRetryDelaysMs: [1, 1] });
  try {
    await c.loadState();
    const hook = c.getOutboundHook();
    assert.equal(typeof hook.sendTurn, "function");
    const first = hook.sendReply("peer-1", "first");
    const second = hook.sendReply("peer-1", "second");
    for (let i = 0; i < 50 && sentItems.length < 1; i++) await wait(5);
    await wait(10);
    assert.deepEqual(sentItems.map((item) => item.text_item?.text).filter(Boolean), ["first"], "the second peer send waits behind the first");
    releaseFirst();
    await Promise.all([first, second]);
    assert.deepEqual(sentItems.map((item) => item.text_item?.text).filter(Boolean), ["first", "second"]);

    await assert.rejects(hook.sendTurn("peer-1", {
      text: "turn-text",
      media: [{ path: path.join(home, "missing.txt"), mimeType: "text/plain" }, { path: goodPath, mimeType: "text/plain", name: "good.txt" }],
    }));
    assert.deepEqual(sentItems.map((item) => item.text_item?.text).filter(Boolean), ["first", "second", "turn-text"]);
    assert.equal(sentItems.at(-1).type, 4, "the later good attachment is still sent after the first attachment fails");
    assert.equal(sentItems.at(-1).file_item.file_name, "good.txt");
    const typing = calls.filter((x) => x.url.pathname === "/ilink/bot/sendtyping").map((x) => x.body.status);
    assert.deepEqual(typing, [1, 2, 1, 2, 1, 2], "two legacy sends keep their spans while the multi-item turn has exactly one span");
    await c.disconnect();
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("inbound media uses download_full_url, retries transient CDN failures, sniffs image types, and notes partial failures", async () => {
  const home = tmpHome();
  writeState(home, { pairedPeers: ["peer-1"] });
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from("png-body")]);
  const delivered = [];
  const cdnCounts = { image: 0, bad: 0 };
  let updates = 0;
  const c = channel(home, [], async ({ url }) => {
    if (url.pathname === "/ilink/bot/getupdates") {
      updates += 1;
      return json({ ret: 0, msgs: updates === 1 ? [{
        message_id: "mixed-media",
        from_user_id: "peer-1",
        message_type: 1,
        context_token: "ctx-media",
        item_list: [
          { type: 1, text_item: { text: "look at these" } },
          { type: 2, image_item: { media: { full_url: "https://media.test/wrong", download_full_url: "https://media.test/image" } } },
          { type: 4, file_item: { file_name: "missing.pdf", media: { full_url: "https://media.test/bad" } } },
        ],
      }] : [] });
    }
    if (String(url) === "https://media.test/image") {
      cdnCounts.image += 1;
      return cdnCounts.image === 1 ? new Response("", { status: 503 }) : new Response(png);
    }
    if (String(url) === "https://media.test/bad") {
      cdnCounts.bad += 1;
      return new Response("", { status: 404 });
    }
    if (String(url) === "https://media.test/wrong") throw new Error("full_url must not win over download_full_url");
    return json({ ret: 0 });
  }, delivered, { sendRetryDelaysMs: [1, 1] });
  try {
    await c.loadState();
    c.startPolling();
    for (let i = 0; i < 80 && delivered.length === 0; i++) await wait(10);
    c.stopPolling();
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].text, /look at these\n\n\[Note: 1 WeChat attachment\(s\) could not be downloaded\]$/);
    assert.equal(delivered[0].attachments.length, 1);
    assert.equal(delivered[0].attachments[0].mimeType, "image/png");
    assert.equal(path.extname(delivered[0].attachments[0].path), ".png");
    assert.deepEqual(fs.readFileSync(delivered[0].attachments[0].path), png);
    assert.equal(cdnCounts.image, 2, "a transient CDN 503 is retried");
    assert.equal(cdnCounts.bad, 1, "a permanent CDN 404 is not retried");
    await c.disconnect();
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("all failed inbound media sends a user-facing retry notice instead of vanishing", async () => {
  const home = tmpHome();
  writeState(home, { pairedPeers: ["peer-1"] });
  const calls = [];
  const delivered = [];
  let updates = 0;
  let cdnReads = 0;
  const c = channel(home, calls, ({ url }) => {
    if (url.pathname === "/ilink/bot/getupdates") {
      updates += 1;
      return json({ ret: 0, msgs: updates === 1 ? [{ message_id: "media-lost", from_user_id: "peer-1", message_type: 1, context_token: "ctx-media", item_list: [{ type: 4, file_item: { file_name: "lost.pdf", media: { full_url: "https://media.test/lost" } } }] }] : [] });
    }
    if (String(url) === "https://media.test/lost") {
      cdnReads += 1;
      return new Response("", { status: 404 });
    }
    if (url.pathname === "/ilink/bot/getconfig") return json({ ret: 0, typing_ticket: "ticket" });
    return json({ ret: 0 });
  }, delivered, { sendRetryDelaysMs: [1, 1] });
  try {
    await c.loadState();
    c.startPolling();
    for (let i = 0; i < 80 && !calls.some((x) => x.url.pathname === "/ilink/bot/sendmessage"); i++) await wait(10);
    c.stopPolling();
    const notice = calls.find((x) => x.url.pathname === "/ilink/bot/sendmessage");
    assert.equal(notice.body.msg.item_list[0].text_item.text, "Could not download that attachment from WeChat. Please try sending it again.");
    assert.equal(delivered.length, 0);
    assert.equal(cdnReads, 1);
    await c.disconnect();
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("successful pairing with a context token makes that peer the default outbound peer", async () => {
  const home = tmpHome();
  writeState(home);
  let updates = 0;
  const c = channel(home, [], ({ url }) => {
    if (url.pathname === "/ilink/bot/getupdates") {
      updates += 1;
      return json({ ret: 0, msgs: updates === 1 ? [{ message_id: "pair-only", from_user_id: "peer-new", message_type: 1, context_token: "ctx-new", item_list: [{ type: 1, text_item: { text: "654321" } }] }] : [] });
    }
    if (url.pathname === "/ilink/bot/getconfig") return json({ ret: 0, typing_ticket: "ticket" });
    return json({ ret: 0 });
  });
  try {
    await c.loadState();
    c.startPolling();
    let state;
    for (let i = 0; i < 60; i++) {
      state = JSON.parse(fs.readFileSync(path.join(home, "channels", "weixin.json"), "utf8"));
      if (state.lastPeerId === "peer-new") break;
      await wait(10);
    }
    c.stopPolling();
    assert.equal(state.lastPeerId, "peer-new");
    assert.deepEqual(state.pairedPeers, ["peer-new"]);
    await c.disconnect();
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("an oversized inbound attachment is rejected by actual byte count and answered with the retry notice", async () => {
  const home = tmpHome();
  writeState(home, { pairedPeers: ["peer-1"] });
  const calls = [];
  const delivered = [];
  let updates = 0;
  const c = channel(home, calls, ({ url }) => {
    if (url.pathname === "/ilink/bot/getupdates") {
      updates += 1;
      return json({ ret: 0, msgs: updates === 1 ? [{ message_id: "too-big", from_user_id: "peer-1", message_type: 1, context_token: "ctx-big", item_list: [{ type: 4, file_item: { file_name: "big.pdf", media: { full_url: "https://media.test/big" } } }] }] : [] });
    }
    if (String(url) === "https://media.test/big") return new Response(Buffer.from("0123456789"));
    if (url.pathname === "/ilink/bot/getconfig") return json({ ret: 0, typing_ticket: "ticket" });
    return json({ ret: 0 });
  }, delivered, { maxMediaBytes: 4, sendRetryDelaysMs: [1] });
  try {
    await c.loadState();
    c.startPolling();
    for (let i = 0; i < 80 && !calls.some((x) => x.url.pathname === "/ilink/bot/sendmessage"); i++) await wait(10);
    c.stopPolling();
    const notice = calls.find((x) => x.url.pathname === "/ilink/bot/sendmessage");
    assert.equal(notice.body.msg.item_list[0].text_item.text, "Could not download that attachment from WeChat. Please try sending it again.");
    assert.equal(delivered.length, 0);
    await c.disconnect();
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("outbound audio uses file items unless it is silk, upload URL retries transiently, and size caps are enforced", async () => {
  const home = tmpHome();
  writeState(home, { pairedPeers: ["peer-1"], contextTokens: { "bot-1:peer-1": "ctx-media" } });
  const mp3Path = path.join(home, "song.mp3");
  const silkPath = path.join(home, "voice.silk");
  fs.writeFileSync(mp3Path, "mp3-body");
  fs.writeFileSync(silkPath, "silk-body");
  const calls = [];
  let uploadUrlReads = 0;
  const c = channel(home, calls, ({ url }) => {
    if (url.pathname === "/ilink/bot/getconfig") return json({ ret: 0, typing_ticket: "ticket" });
    if (url.pathname === "/ilink/bot/getuploadurl") {
      uploadUrlReads += 1;
      if (uploadUrlReads === 1) return json({ error: "busy" }, { status: 503 });
      return json({ ret: 0, upload_full_url: "https://cdn.test/upload-full" });
    }
    if (String(url) === "https://cdn.test/upload-full") return new Response("", { status: 200, headers: { "x-encrypted-param": "download-param" } });
    return json({ ret: 0 });
  }, [], { sendRetryDelaysMs: [1, 1], maxMediaBytes: 32 });
  try {
    await c.loadState();
    const hook = c.getOutboundHook();
    await hook.sendMedia("peer-1", { path: mp3Path, name: "song.mp3" });
    await hook.sendMedia("peer-1", { path: silkPath, name: "voice.silk" });
    const uploads = calls.filter((x) => x.url.pathname === "/ilink/bot/getuploadurl");
    assert.equal(uploads.length, 3, "the first transient getuploadurl failure is retried once");
    assert.deepEqual(uploads.map((x) => x.body.media_type), [3, 3, 4]);
    const items = calls.filter((x) => x.url.pathname === "/ilink/bot/sendmessage").map((x) => x.body.msg.item_list[0]);
    assert.deepEqual(items.map((x) => x.type), [4, 3], "mp3 is a file attachment while silk alone is a voice item");

    const bigPath = path.join(home, "too-big.bin");
    fs.writeFileSync(bigPath, "x".repeat(33));
    const before = calls.filter((x) => x.url.pathname === "/ilink/bot/getuploadurl").length;
    await assert.rejects(hook.sendMedia("peer-1", { path: bigPath, mimeType: "application/octet-stream" }), /100 MB|32 MB|limit/);
    assert.equal(calls.filter((x) => x.url.pathname === "/ilink/bot/getuploadurl").length, before, "an oversized file is rejected before upload negotiation");
    await c.disconnect();
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("QR re-login isolates a different account while same-account re-login keeps paired peers", async () => {
  for (const scenario of ["same", "different"]) {
    const home = tmpHome();
    writeState(home, {
      pairedPeers: ["peer-old"],
      seenMessages: { "bot-1:peer-old:m1": 1 },
      contextTokens: { "bot-1:peer-old": "ctx-old" },
    });
    const confirmedAccount = scenario === "same" ? "bot-1" : "bot-2";
    const c = channel(home, [], ({ url }) => {
      if (url.pathname === "/ilink/bot/get_bot_qrcode") return json({ qrcode: "qr-1", qrcode_img_content: "https://qr.test/image" });
      if (url.pathname === "/ilink/bot/get_qrcode_status") return json({ status: "confirmed", bot_token: "new-token", ilink_bot_id: confirmedAccount, ilink_user_id: "owner-1" });
      return json({ ret: 0 });
    });
    try {
      await c.loadState();
      await c.startQrLogin();
      await c.pollQrStatus("qr-1");
      const state = JSON.parse(fs.readFileSync(path.join(home, "channels", "weixin.json"), "utf8"));
      if (scenario === "same") {
        assert.deepEqual(state.pairedPeers, ["peer-old"]);
        assert.ok(state.seenMessages["bot-1:peer-old:m1"]);
      } else {
        assert.deepEqual(state.pairedPeers, []);
        assert.deepEqual(state.seenMessages, {});
      }
      assert.deepEqual(state.contextTokens, {});
      await c.disconnect();
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  }
});

test("daemon end-to-end routes inbound WeChat turn completion back to the same peer", async (t) => {
  const { createServer } = await import("node:http");
  const { connectDaemon } = await import("./daemon-client.mjs");
  const tmp = tempDir("pipi-weixin-daemon-");
  const home = path.join(tmp, "home");
  const work = path.join(tmp, "work");
  fs.mkdirSync(work, { recursive: true });
  writeState(home, { pairedPeers: ["peer-e2e"], contextTokens: { "bot-1:peer-e2e": "ctx-e2e" }, boundPersonaId: "wechat-companion" });

  let injectInbound = false;
  const outbound = [];
  const ilink = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : {};
      const answer = (payload) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      if (req.url === "/ilink/bot/getupdates") {
        if (injectInbound) {
          injectInbound = false;
          answer({ ret: 0, get_updates_buf: "cursor-e2e", msgs: [{ message_id: "in-e2e", from_user_id: "peer-e2e", message_type: 1, context_token: "ctx-e2e", item_list: [{ type: 1, text_item: { text: "hello-from-wechat" } }] }] });
        } else setTimeout(() => answer({ ret: 0, get_updates_buf: body.get_updates_buf || "", msgs: [] }), 20);
      } else if (req.url === "/ilink/bot/getconfig") answer({ ret: 0, typing_ticket: "ticket-e2e" });
      else if (req.url === "/ilink/bot/sendtyping") answer({ ret: 0 });
      else if (req.url === "/ilink/bot/sendmessage") {
        outbound.push(body);
        answer({ ret: 0, message_id: `out-${outbound.length}` });
      } else answer({ ret: 0 });
    });
  });
  await new Promise((resolve) => ilink.listen(0, "127.0.0.1", resolve));
  const ilinkUrl = `http://127.0.0.1:${ilink.address().port}`;

  const mock = path.join(tmp, "mock-pi.mjs");
  fs.writeFileSync(mock, `#!/usr/bin/env node
let messages=[];let streaming=false;
function emit(x){process.stdout.write(JSON.stringify(x)+"\\n")}
function reply(text){
 const user={role:"user",content:text,timestamp:Date.now()};messages.push(user);
 emit({type:"agent_start"});emit({type:"turn_start"});emit({type:"message_start",message:user});emit({type:"message_end",message:user});
 const clean=text.includes("hello-from-wechat")?"hello-from-wechat":text.startsWith("<pipi-message")?text.slice(text.indexOf(">")+1,text.lastIndexOf("</pipi-message>")).trim():text;
 const asst={role:"assistant",content:[{type:"text",text:"echo:"+clean}],stopReason:"stop",timestamp:Date.now()};messages.push(asst);
 emit({type:"message_start",message:asst});emit({type:"message_end",message:asst});emit({type:"turn_end"});emit({type:"agent_end",willRetry:false});streaming=false;emit({type:"agent_settled",aborted:false});
}
let buf="";process.stdin.setEncoding("utf8");process.stdin.on("data",chunk=>{buf+=chunk;for(;;){const at=buf.indexOf("\\n");if(at<0)break;const line=buf.slice(0,at);buf=buf.slice(at+1);if(!line)continue;const cmd=JSON.parse(line);
 if(cmd.type==="get_state")emit({id:cmd.id,type:"response",command:"get_state",success:true,data:{sessionId:"mock",sessionFile:"${tmp}/mock.jsonl",isStreaming:streaming,isCompacting:false,messageCount:messages.length,pendingMessageCount:0,thinkingLevel:"medium",steeringMode:"one-at-a-time",followUpMode:"one-at-a-time",autoCompactionEnabled:true,model:{id:"mock-1",name:"Mock",api:"mock",provider:"mock",reasoning:false,input:["text"],cost:{input:0,output:0,cacheRead:0,cacheWrite:0}}}});
 else if(cmd.type==="get_messages")emit({id:cmd.id,type:"response",command:"get_messages",success:true,data:{messages}});
 else if(cmd.type==="get_entries")emit({id:cmd.id,type:"response",command:"get_entries",success:true,data:{entries:[],leafId:null}});
 else if(cmd.type==="prompt"){streaming=true;emit({id:cmd.id,type:"response",command:"prompt",success:true,data:{disposition:"started"}});reply(String(cmd.message||""))}
 else emit({id:cmd.id,type:"response",command:cmd.type,success:true,data:{cancelled:false}});
}});\n`, { mode: 0o755 });

  const oldBase = process.env.PIPI_WEIXIN_BASE_URL;
  const oldIdle = process.env.PIPI_DAEMON_IDLE_EXIT_MS;
  const oldWatchdog = process.env.PIPI_DAEMON_HOME_WATCHDOG_MS;
  process.env.PIPI_WEIXIN_BASE_URL = ilinkUrl;
  process.env.PIPI_DAEMON_IDLE_EXIT_MS = "5000";
  process.env.PIPI_DAEMON_HOME_WATCHDOG_MS = "1000";
  let client;
  try {
    client = await connectDaemon({ home });
  } finally {
    if (oldBase === undefined) delete process.env.PIPI_WEIXIN_BASE_URL;
    else process.env.PIPI_WEIXIN_BASE_URL = oldBase;
    if (oldIdle === undefined) delete process.env.PIPI_DAEMON_IDLE_EXIT_MS;
    else process.env.PIPI_DAEMON_IDLE_EXIT_MS = oldIdle;
    if (oldWatchdog === undefined) delete process.env.PIPI_DAEMON_HOME_WATCHDOG_MS;
    else process.env.PIPI_DAEMON_HOME_WATCHDOG_MS = oldWatchdog;
  }
  const events = [];
  const pending = new Map();
  let seq = 0;
  client.onLine((msg) => {
    events.push(msg);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.type === "error" ? reject(new Error(msg.error)) : resolve(msg);
    }
  });
  const call = (type, args = {}) => new Promise((resolve, reject) => {
    const id = `w_${++seq}`;
    pending.set(id, { resolve, reject });
    client.send({ id, type, ...args });
  });
  const until = async (predicate, label) => {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const value = await predicate();
      if (value) return value;
      await wait(25);
    }
    throw new Error(`timed out waiting for ${label}`);
  };

  try {
    await call("config", {
      agents: [{ id: "pi", name: "Pi", driver: "pi", available: true, enabled: true, binaryPath: mock, models: [{ id: "mock-1", name: "Mock", provider: "mock", input: ["text"] }], supportedRuntimeModes: ["full-access"], supportsWorktree: false }],
      overrides: { pi: { binaryPath: mock } },
      allowAgentTools: false,
      sendScope: "all",
      maxDepth: 1,
      maxRunning: 2,
      worktreeDefault: false,
      linger: false,
    });
    const adopted = await call("persona_adopt_preset", { input: { presetId: "wechat-companion", name: "WeChat Test", agentId: "pi", runtimeMode: "full-access" } });
    assert.equal(adopted.session.personaId, "wechat-companion");
    await until(() => events.some((event) => event.type === "session" && event.session?.id === adopted.session.id && event.session.status === "idle"), "initial persona settle");
    injectInbound = true;
    const sent = await until(() => outbound.find((body) => body.msg?.to_user_id === "peer-e2e" && body.msg.item_list?.[0]?.text_item?.text?.includes("echo:hello-from-wechat")), "WeChat outbound reply");
    assert.equal(sent.msg.context_token, "ctx-e2e");
    assert.equal(sent.msg.message_type, 2);
    assert.equal(sent.msg.message_state, 2);

    await assert.rejects(call("wechat_bind_persona", { personaId: "missing-persona" }), /no such Super Agent/);
    await call("persona_delete", { sessionId: adopted.session.id });
    const afterDelete = await call("wechat_status");
    assert.ok(!afterDelete.boundPersonaId);

    const readOnly = await connectDaemon({ home, kind: "probe", clientScope: "read-only" });
    try {
      const rdPending = new Map();
      readOnly.onLine((msg) => {
        if (msg.id && rdPending.has(msg.id)) {
          rdPending.get(msg.id)(msg);
          rdPending.delete(msg.id);
        }
      });
      const rdCall = (type, args = {}) => new Promise((resolve) => {
        const id = `ro_${Math.random().toString(36).slice(2)}`;
        rdPending.set(id, resolve);
        readOnly.send({ id, type, ...args });
      });
      const net = await import("node:net");
      const instance = JSON.parse(fs.readFileSync(path.join(home, "daemon.json"), "utf8"));
      const hello = await new Promise((resolve, reject) => {
        const socket = net.createConnection({ host: "127.0.0.1", port: instance.controlPort }, () => {
          socket.write(`${JSON.stringify({ type: "hello", token: instance.token, kind: "probe", clientScope: "read-only" })}\n`);
        });
        socket.once("data", (chunk) => {
          try { resolve(JSON.parse(String(chunk).split("\n")[0])); } catch (error) { reject(error); }
          socket.destroy();
        });
        socket.once("error", reject);
      });
      assert.equal(hello.wechat?.status, "connected");
      assert.equal(hello.wechat?.pairingCode, undefined);
      const status = await rdCall("wechat_status");
      assert.equal(status.pairingCode, undefined);
      const probe = await rdCall("preset_probe", { input: { presetId: "wechat-companion" } });
      assert.equal(probe.probe?.wechat?.pairingCode, undefined);
      const denied = await rdCall("wechat_disconnect");
      assert.equal(denied.type, "error");
    } finally {
      readOnly.close();
    }
  } finally {
    client.close();
    try {
      const instance = JSON.parse(fs.readFileSync(path.join(home, "daemon.json"), "utf8"));
      process.kill(instance.pid, "SIGTERM");
    } catch {}
    await new Promise((resolve) => ilink.close(resolve));
    await removeTempDir(tmp);
  }
});

test("daemon forwards bound companion async and reminder replies to WeChat only", async (t) => {
  const { createServer } = await import("node:http");
  const { connectDaemon } = await import("./daemon-client.mjs");
  const tmp = tempDir("pipi-weixin-async-e2e-");
  const home = path.join(tmp, "home");
  const work = path.join(tmp, "work");
  fs.mkdirSync(work, { recursive: true });
  writeState(home, { pairedPeers: ["peer-async", "peer-b"], contextTokens: { "bot-1:peer-async": "ctx-async", "bot-1:peer-b": "ctx-b" }, boundPersonaId: "wechat-companion" });

  const inboundQueue = [];
  const outbound = [];
  const ilink = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : {};
      const answer = (payload) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      if (req.url === "/ilink/bot/getupdates") {
        const msgs = inboundQueue.splice(0);
        if (msgs.length) answer({ ret: 0, get_updates_buf: `cursor-async-${outbound.length}-${msgs.length}`, msgs });
        else setTimeout(() => answer({ ret: 0, get_updates_buf: body.get_updates_buf || "", msgs: [] }), 15);
      } else if (req.url === "/ilink/bot/getconfig") answer({ ret: 0, typing_ticket: "ticket-async" });
      else if (req.url === "/ilink/bot/sendtyping") answer({ ret: 0 });
      else if (req.url === "/ilink/bot/sendmessage") {
        outbound.push(body);
        answer({ ret: 0, message_id: `out-async-${outbound.length}` });
      } else answer({ ret: 0 });
    });
  });
  await new Promise((resolve) => ilink.listen(0, "127.0.0.1", resolve));
  const ilinkUrl = `http://127.0.0.1:${ilink.address().port}`;

  const releaseFile = path.join(tmp, "release");
  const mock = path.join(tmp, "mock-pi.mjs");
  fs.writeFileSync(mock, `#!/usr/bin/env node
import fs from "node:fs";
let messages=[];let streaming=false;let seq=0;
function emit(x){process.stdout.write(JSON.stringify(x)+"\\n")}
async function callMcp(name,args){
 const res=await fetch(process.env.PIPI_ORCHESTRATOR_URL,{method:"POST",headers:{"content-type":"application/json",authorization:"Bearer "+process.env.PIPI_ORCHESTRATOR_TOKEN},body:JSON.stringify({jsonrpc:"2.0",id:++seq,method:"tools/call",params:{name,arguments:args}})});
 return res.json();
}
function stripPersona(text){
 let out=String(text||"");
 if(out.startsWith("<pipi-persona")){
  const end=out.indexOf("</pipi-persona>");
  if(end>=0)out=out.slice(end+"</pipi-persona>".length).trim();
 }
 return out;
}
function innerMessage(text){
 const out=stripPersona(text);
 if(!out.startsWith("<pipi-message"))return out;
 const gt=out.indexOf(">");const end=out.lastIndexOf("</pipi-message>");
 return gt>=0&&end>gt?out.slice(gt+1,end).trim():out;
}
async function answerFor(text){
 const clean=innerMessage(text);
 if(stripPersona(text).includes("<pipi-event")){
  if(stripPersona(text).includes("nothing-to-say"))return "<pipi-noop/>";
  if(stripPersona(text).includes("reminder-for-wechat"))return "reminder-for-wechat";
 }
 if(clean==="async-callback-visible")return "async-callback-visible";
 if(clean==="async-callback-noop")return "<pipi-noop/>";
 if(clean==="desktop-direct")return "desktop-direct";
 if(clean==="hold-open"){
  const file=${JSON.stringify(releaseFile)};
  while(!fs.existsSync(file))await new Promise(resolve=>setTimeout(resolve,15));
  fs.unlinkSync(file);
  return "echo:hold-open";
 }
 if(clean==="block-me"){emit({type:"extension_ui_request",id:"wechat-block",method:"confirm",title:"Approve tool",message:"approve?"});await new Promise(()=>{})}
 if(clean==="die-now"){setTimeout(()=>process.exit(1),30);await new Promise(()=>{})}
 if(clean.startsWith("send-visible:")||clean.startsWith("send-noop:")){
  const visible=clean.startsWith("send-visible:");
  const target=clean.slice(clean.indexOf(":")+1);
  try{
   const res=await callMcp("session_send",{session:target,message:visible?"async-callback-visible":"async-callback-noop"});
   return res&&res.result&&res.result.isError?"send-error":"sent-"+(visible?"visible":"noop");
  }catch{return "send-error"}
 }
 return "echo:"+clean;
}
async function reply(text){
 const user={role:"user",content:text,timestamp:Date.now()};messages.push(user);
 emit({type:"agent_start"});emit({type:"turn_start"});emit({type:"message_start",message:user});emit({type:"message_end",message:user});
 const output=await answerFor(text);
 const asst={role:"assistant",content:[{type:"text",text:output}],stopReason:"stop",timestamp:Date.now()};messages.push(asst);
 emit({type:"message_start",message:asst});emit({type:"message_end",message:asst});emit({type:"turn_end"});emit({type:"agent_end",willRetry:false});streaming=false;emit({type:"agent_settled",aborted:false});
}
async function handle(cmd){
 if(cmd.type==="get_state")emit({id:cmd.id,type:"response",command:"get_state",success:true,data:{sessionId:"mock",sessionFile:${JSON.stringify(tmp)}+"/mock-"+process.pid+".jsonl",isStreaming:streaming,isCompacting:false,messageCount:messages.length,pendingMessageCount:0,thinkingLevel:"medium",steeringMode:"one-at-a-time",followUpMode:"one-at-a-time",autoCompactionEnabled:true,model:{id:"mock-1",name:"Mock",api:"mock",provider:"mock",reasoning:false,input:["text"],cost:{input:0,output:0,cacheRead:0,cacheWrite:0}}}});
 else if(cmd.type==="get_messages")emit({id:cmd.id,type:"response",command:"get_messages",success:true,data:{messages}});
 else if(cmd.type==="get_entries")emit({id:cmd.id,type:"response",command:"get_entries",success:true,data:{entries:[],leafId:null}});
 else if(cmd.type==="prompt"){streaming=true;emit({id:cmd.id,type:"response",command:"prompt",success:true,data:{disposition:"started"}});await reply(String(cmd.message||""))}
 else emit({id:cmd.id,type:"response",command:cmd.type,success:true,data:{cancelled:false}});
}
let buf="";process.stdin.setEncoding("utf8");process.stdin.on("data",chunk=>{buf+=chunk;for(;;){const at=buf.indexOf("\\n");if(at<0)break;const line=buf.slice(0,at);buf=buf.slice(at+1);if(!line)continue;const cmd=JSON.parse(line);void handle(cmd)}});
`, { mode: 0o755 });

  const oldBase = process.env.PIPI_WEIXIN_BASE_URL;
  const oldIdle = process.env.PIPI_DAEMON_IDLE_EXIT_MS;
  const oldWatchdog = process.env.PIPI_DAEMON_HOME_WATCHDOG_MS;
  process.env.PIPI_WEIXIN_BASE_URL = ilinkUrl;
  process.env.PIPI_DAEMON_IDLE_EXIT_MS = "5000";
  process.env.PIPI_DAEMON_HOME_WATCHDOG_MS = "1000";
  let client;
  try {
    client = await connectDaemon({ home });
  } finally {
    if (oldBase === undefined) delete process.env.PIPI_WEIXIN_BASE_URL;
    else process.env.PIPI_WEIXIN_BASE_URL = oldBase;
    if (oldIdle === undefined) delete process.env.PIPI_DAEMON_IDLE_EXIT_MS;
    else process.env.PIPI_DAEMON_IDLE_EXIT_MS = oldIdle;
    if (oldWatchdog === undefined) delete process.env.PIPI_DAEMON_HOME_WATCHDOG_MS;
    else process.env.PIPI_DAEMON_HOME_WATCHDOG_MS = oldWatchdog;
  }
  const pending = new Map();
  let seq = 0;
  client.onLine((msg) => {
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.type === "error" ? reject(new Error(msg.error)) : resolve(msg);
    }
  });
  const call = (type, args = {}) => new Promise((resolve, reject) => {
    const id = `wa_${++seq}`;
    pending.set(id, { resolve, reject });
    client.send({ id, type, ...args });
  });
  const until = async (predicate, label) => {
    const deadline = Date.now() + 12000;
    let lastError;
    while (Date.now() < deadline) {
      try {
        const value = await predicate();
        if (value) return value;
      } catch (error) {
        lastError = error;
      }
      await wait(25);
    }
    throw new Error(`timed out waiting for ${label}${lastError ? ` (${lastError.message})` : ""}`);
  };
  const readSession = async (sessionId) => (await call("read", { sessionId })).session;
  const waitForRead = async (sessionId, predicate, label) => {
    let last;
    try {
      return await until(async () => {
        last = await readSession(sessionId);
        return predicate(last) ? last : undefined;
      }, label);
    } catch (error) {
      error.message += ` last=${JSON.stringify({ status: last?.status, lastAnswer: last?.lastAnswer, lastActive: last?.lastActive, loaded: last?.loaded })}`;
      throw error;
    }
  };
  const outboundText = (body) => body?.msg?.item_list?.[0]?.text_item?.text || "";
  const sendBodiesFor = (peer) => outbound.filter((body) => body.msg?.to_user_id === peer);
  const sendBodies = () => sendBodiesFor("peer-async");
  const waitForOutboundFor = (peer, text, label, predicate) => until(() => sendBodiesFor(peer).find((body) => (predicate ? predicate(body) : outboundText(body) === text)), label);
  const waitForOutbound = (text, label) => waitForOutboundFor("peer-async", text, label);

  try {
    await call("config", {
      agents: [{ id: "pi", name: "Pi", driver: "pi", available: true, enabled: true, binaryPath: mock, models: [{ id: "mock-1", name: "Mock", provider: "mock", input: ["text"] }], supportedRuntimeModes: ["full-access"], supportsWorktree: false }],
      overrides: { pi: { binaryPath: mock } },
      allowAgentTools: true,
      sendScope: "all",
      maxDepth: 2,
      maxRunning: 4,
      worktreeDefault: false,
      linger: false,
    });
    const adopted = await call("persona_adopt_preset", { input: { presetId: "wechat-companion", name: "WeChat Async Test", agentId: "pi", runtimeMode: "full-access" } });
    const companion = adopted.session;
    assert.equal(companion.personaId, "wechat-companion");

    inboundQueue.push({ message_id: "in-async", from_user_id: "peer-async", message_type: 1, context_token: "ctx-async", item_list: [{ type: 1, text_item: { text: "hello-from-wechat" } }] });
    const direct = await waitForOutbound("echo:hello-from-wechat", "direct inbound WeChat reply");
    assert.equal(direct.msg.context_token, "ctx-async");
    const first = await waitForRead(companion.id, (session) => session.status === "idle" && session.lastAnswer === "echo:hello-from-wechat", "companion direct settle");
    assert.equal(first.visibleReplySeq, 0);
    assert.equal(first.unreadCount, 0);
    const waitForPeer = (peer) => until(() => JSON.parse(fs.readFileSync(path.join(home, "channels", "weixin.json"), "utf8")).lastPeerId === peer, "persisted latest WeChat peer");
    await waitForPeer("peer-async");

    // Two WeChat peers are hard routing boundaries even when both are queued behind
    // one busy turn: peer A's follow-up must never merge into, or leak through, peer B's.
    await call("attach", { session: { id: companion.id, viewing: false } });
    let desktopAck;
    client.onLine((msg) => {
      if (msg.type !== "out" || msg.sessionId !== companion.id) return;
      const record = JSON.parse(msg.line);
      if (record.id === "desktop") desktopAck = record;
    });
    const queueDesktop = async (initiator) => {
      await waitForRead(companion.id, (s) => s.status === "working" && s.initiator === initiator, "routing probe turn starts");
      desktopAck = undefined;
      client.send({ type: "in", sessionId: companion.id, line: JSON.stringify({ id: "desktop", type: "prompt", message: "desktop-direct", streamingBehavior: "followUp" }) });
      assert.equal((await until(() => desktopAck, "desktop follow-up receipt")).data.disposition, "queued");
    };
    inboundQueue.push({ message_id: "route-start", from_user_id: "peer-async", message_type: 1, context_token: "ctx-async", item_list: [{ type: 1, text_item: { text: "hold-open" } }] });
    await queueDesktop("wechat:peer-async");
    inboundQueue.push(
      { message_id: "route-a", from_user_id: "peer-async", message_type: 1, context_token: "ctx-async", item_list: [{ type: 1, text_item: { text: "follow-a" } }] },
      { message_id: "route-b", from_user_id: "peer-b", message_type: 1, context_token: "ctx-b", item_list: [{ type: 1, text_item: { text: "follow-b" } }] },
    );
    await waitForPeer("peer-b");
    fs.writeFileSync(releaseFile, "");
    const original = await waitForOutbound("echo:hold-open", "original WeChat reply despite concurrent desktop input");
    assert.equal(original.msg.context_token, "ctx-async");
    const routedA = await waitForOutbound("echo:follow-a", "same-peer follow-up reply");
    const routedB = await waitForOutboundFor("peer-b", "echo:follow-b", "other-peer follow-up reply");
    assert.equal(routedA.msg.context_token, "ctx-async");
    assert.equal(routedB.msg.context_token, "ctx-b");
    assert.equal(outboundText(routedA).includes("follow-b"), false);
    assert.equal(outboundText(routedB).includes("follow-a"), false);
    assert.equal(sendBodiesFor("peer-async").some((body) => outboundText(body).includes("follow-b")), false, "peer B's prompt never routes to peer A");
    assert.equal(sendBodiesFor("peer-b").some((body) => outboundText(body).includes("follow-a")), false, "peer A's prompt never routes to peer B");
    const settled = await waitForRead(companion.id, (session) => session.status === "idle" && session.lastAnswer === "echo:follow-b", "both routed follow-ups settle");
    assert.equal(settled.visibleReplySeq, 1);
    assert.equal(settled.unreadCount, 1);
    assert.equal(settled.lastVisibleReplyPreview, "desktop-direct");
    assert.equal(outbound.length, 4);
    inboundQueue.push({ message_id: "route-refresh", from_user_id: "peer-async", message_type: 1, context_token: "ctx-async", item_list: [{ type: 1, text_item: { text: "refresh-a" } }] });
    await waitForOutbound("echo:refresh-a", "latest-peer refresh reply");
    await waitForRead(companion.id, (session) => session.status === "idle" && session.lastAnswer === "echo:refresh-a", "latest-peer refresh settles");

    const colleague = (await call("start_session", { input: { title: "Colleague", agentId: "pi", cwd: work, message: `send-visible:${companion.id}` } })).session;
    const asyncSent = await waitForOutbound("async-callback-visible", "colleague callback forwarded to WeChat");
    assert.equal(asyncSent.msg.context_token, "ctx-async");
    await waitForRead(companion.id, (session) => session.status === "idle" && session.lastAnswer === "async-callback-visible", "visible callback settle");
    await waitForRead(colleague.id, (session) => session.status === "idle" && session.lastAnswer === "async-callback-visible", "colleague callback delivery settle");
    await wait(150);
    assert.equal(sendBodies().filter((body) => outboundText(body) === "async-callback-visible").length, 1, "the async callback must be forwarded exactly once");

    const beforeOverlap = outbound.length;
    await call("send", { sessionId: companion.id, message: "hold-open", fromSessionId: colleague.id });
    await queueDesktop(colleague.id);
    fs.writeFileSync(releaseFile, "");
    await waitForRead(colleague.id, (s) => s.status === "idle" && s.lastAnswer === "echo:echo:hold-open", "colleague receives its own reply");
    const desktop = await waitForRead(companion.id, (s) => s.status === "idle" && s.lastAnswer === "desktop-direct", "desktop follow-up settles");
    assert.equal(desktop.visibleReplySeq, settled.visibleReplySeq + 1);
    assert.equal(desktop.unreadCount, settled.unreadCount + 1);
    await until(() => outbound.length > beforeOverlap, "concurrent callback reaches WeChat");
    assert.deepEqual(outbound.slice(beforeOverlap).map((body) => [body.msg.to_user_id, outboundText(body)]), [["peer-async", "echo:hold-open"]]);
    await call("detach", { sessionId: companion.id });

    const beforeNoop = sendBodies().length;
    const beforeNoopSession = await readSession(companion.id);
    await call("send", { sessionId: colleague.id, message: `send-noop:${companion.id}` });
    const quiet = await waitForRead(companion.id, (session) => session.status === "idle" && session.lastAnswer === "" && session.lastActive > beforeNoopSession.lastActive, "noop callback settle");
    assert.equal(quiet.visibleReplySeq, beforeNoopSession.visibleReplySeq);
    assert.equal(quiet.unreadCount, beforeNoopSession.unreadCount);
    await wait(200);
    assert.equal(sendBodies().length, beforeNoop, "a colleague callback answered with <pipi-noop/> must not reach WeChat");

    const trigger = (await call("create_trigger", {
      trigger: {
        name: "WeChat reminder",
        source: { type: "schedule", everyMinutes: 5 },
        target: { type: "persona", personaId: "wechat-companion" },
        prompt: "reminder-for-wechat",
      },
    })).trigger;
    await call("test_trigger", { triggerId: trigger.id, mode: "fire", text: "reminder-for-wechat" });
    const reminder = await waitForOutbound("reminder-for-wechat", "automation reminder forwarded to WeChat");
    assert.equal(reminder.msg.context_token, "ctx-async");
    await waitForRead(companion.id, (session) => session.status === "idle" && session.lastAnswer === "reminder-for-wechat", "reminder settle");

    const beforeDesktop = sendBodies().length;
    await call("send", { sessionId: companion.id, message: "desktop-direct" });
    await waitForRead(companion.id, (session) => session.status === "idle" && session.lastAnswer === "desktop-direct", "desktop direct settle");
    await wait(200);
    assert.equal(sendBodies().length, beforeDesktop, "an ordinary desktop turn must not be mirrored back into WeChat");
    assert.ok(trigger.id);

    inboundQueue.push({ message_id: "crash-notice", from_user_id: "peer-async", message_type: 1, context_token: "ctx-async", item_list: [{ type: 1, text_item: { text: "die-now" } }] });
    const crashNotice = await waitForOutboundFor("peer-async", undefined, "mid-run crash notice", (body) => outboundText(body).includes("stopped mid-run"));
    assert.equal(crashNotice.msg.context_token, "ctx-async");

    inboundQueue.push({ message_id: "blocked-notice", from_user_id: "peer-async", message_type: 1, context_token: "ctx-async", item_list: [{ type: 1, text_item: { text: "block-me" } }] });
    const blockedNotice = await waitForOutboundFor("peer-async", undefined, "blocked approval notice", (body) => outboundText(body).includes("waiting for approval") && outboundText(body).includes("desktop"));
    assert.equal(blockedNotice.msg.context_token, "ctx-async");
  } finally {
    client.close();
    try {
      const instance = JSON.parse(fs.readFileSync(path.join(home, "daemon.json"), "utf8"));
      process.kill(instance.pid, "SIGTERM");
    } catch {}
    ilink.closeAllConnections?.();
    await new Promise((resolve) => ilink.close(resolve));
    await removeTempDir(tmp);
  }
}, 20000);

test("daemon forwards present_files media to WeChat in direct and async turns", async (t) => {
  const { createServer } = await import("node:http");
  const { connectDaemon } = await import("./daemon-client.mjs");
  const tmp = tempDir("pipi-weixin-media-e2e-");
  const home = path.join(tmp, "home");
  const work = path.join(tmp, "work");
  fs.mkdirSync(work, { recursive: true });
  writeState(home, { pairedPeers: ["peer-media"], contextTokens: {}, boundPersonaId: "wechat-companion" });

  const pngPath = path.join(work, "shot.png");
  const pngBytes = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), crypto.randomBytes(40)]);
  fs.writeFileSync(pngPath, pngBytes);
  const txtPath = path.join(work, "notes.txt");
  const txtBytes = Buffer.from("media-forward-notes");
  fs.writeFileSync(txtPath, txtBytes);
  const missingPath = path.join(work, "missing.png");

  const inboundQueue = [];
  const outbound = [];
  const uploadRequests = [];
  const cdnUploads = [];
  const ilink = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks);
      let body = {};
      if ((req.headers["content-type"] || "").includes("application/json") && raw.length) {
        try { body = JSON.parse(raw.toString("utf8")); } catch { body = {}; }
      }
      const answer = (payload, headers = {}) => {
        res.writeHead(200, { "content-type": "application/json", ...headers });
        res.end(JSON.stringify(payload));
      };
      if (req.url === "/cdn/upload") {
        cdnUploads.push({ bytes: raw.length, contentType: req.headers["content-type"] });
        answer({}, { "x-encrypted-param": `download-param-${cdnUploads.length}` });
      } else if (req.url === "/ilink/bot/getupdates") {
        const msgs = inboundQueue.splice(0);
        if (msgs.length) answer({ ret: 0, get_updates_buf: `cursor-media-${cdnUploads.length}-${msgs.length}`, msgs });
        else setTimeout(() => answer({ ret: 0, get_updates_buf: body.get_updates_buf || "", msgs: [] }), 15);
      } else if (req.url === "/ilink/bot/getconfig") answer({ ret: 0, typing_ticket: "ticket-media" });
      else if (req.url === "/ilink/bot/sendtyping") answer({ ret: 0 });
      else if (req.url === "/ilink/bot/getuploadurl") {
        uploadRequests.push(body);
        answer({ ret: 0, upload_full_url: `${ilinkUrl}/cdn/upload` });
      } else if (req.url === "/ilink/bot/sendmessage") {
        outbound.push(body);
        answer({ ret: 0, message_id: `out-media-${outbound.length}` });
      } else answer({ ret: 0 });
    });
  });
  await new Promise((resolve) => ilink.listen(0, "127.0.0.1", resolve));
  const ilinkUrl = `http://127.0.0.1:${ilink.address().port}`;

  const mock = path.join(tmp, "mock-pi.mjs");
  fs.writeFileSync(mock, `#!/usr/bin/env node
let messages=[];let streaming=false;let seq=0;
const PNG=${JSON.stringify(pngPath)};
const TXT=${JSON.stringify(txtPath)};
const MISSING=${JSON.stringify(missingPath)};
function emit(x){process.stdout.write(JSON.stringify(x)+"\\n")}
async function callMcp(name,args){
 const res=await fetch(process.env.PIPI_ORCHESTRATOR_URL,{method:"POST",headers:{"content-type":"application/json",authorization:"Bearer "+process.env.PIPI_ORCHESTRATOR_TOKEN},body:JSON.stringify({jsonrpc:"2.0",id:++seq,method:"tools/call",params:{name,arguments:args}})});
 const out=await res.json();
 return out;
}
function stripPersona(text){
 let out=String(text||"");
 if(out.startsWith("<pipi-persona")){
  const end=out.indexOf("</pipi-persona>");
  if(end>=0)out=out.slice(end+"</pipi-persona>".length).trim();
 }
 return out;
}
function innerMessage(text){
 const out=stripPersona(text);
 if(!out.startsWith("<pipi-message"))return out;
 const gt=out.indexOf(">");const end=out.lastIndexOf("</pipi-message>");
 return gt>=0&&end>gt?out.slice(gt+1,end).trim():out;
}
async function answerFor(text){
 const clean=innerMessage(text);
 if(clean==="media-direct-trigger"){
  await callMcp("present_files",{files:[PNG,MISSING],title:"shot"});
  return "media-direct-reply";
 }
 if(clean==="async-callback-media"){
  await callMcp("present_files",{files:[PNG,TXT],title:"bundle"});
  return "async-media-reply";
 }
 if(clean.startsWith("send-media:")){
  const target=clean.slice(clean.indexOf(":")+1);
  try{
   const res=await callMcp("session_send",{session:target,message:"async-callback-media"});
   return res&&res.result&&res.result.isError?"send-error":"sent-media";
  }catch{return "send-error"}
 }
 return "echo:"+clean;
}
async function reply(text){
 const user={role:"user",content:text,timestamp:Date.now()};messages.push(user);
 emit({type:"agent_start"});emit({type:"turn_start"});emit({type:"message_start",message:user});emit({type:"message_end",message:user});
 const output=await answerFor(text);
 const asst={role:"assistant",content:[{type:"text",text:output}],stopReason:"stop",timestamp:Date.now()};messages.push(asst);
 emit({type:"message_start",message:asst});emit({type:"message_end",message:asst});emit({type:"turn_end"});emit({type:"agent_end",willRetry:false});streaming=false;emit({type:"agent_settled",aborted:false});
}
async function handle(cmd){
 if(cmd.type==="get_state")emit({id:cmd.id,type:"response",command:"get_state",success:true,data:{sessionId:"mock",sessionFile:${JSON.stringify(tmp)}+"/mock-"+process.pid+".jsonl",isStreaming:streaming,isCompacting:false,messageCount:messages.length,pendingMessageCount:0,thinkingLevel:"medium",steeringMode:"one-at-a-time",followUpMode:"one-at-a-time",autoCompactionEnabled:true,model:{id:"mock-1",name:"Mock",api:"mock",provider:"mock",reasoning:false,input:["text"],cost:{input:0,output:0,cacheRead:0,cacheWrite:0}}}});
 else if(cmd.type==="get_messages")emit({id:cmd.id,type:"response",command:"get_messages",success:true,data:{messages}});
 else if(cmd.type==="get_entries")emit({id:cmd.id,type:"response",command:"get_entries",success:true,data:{entries:[],leafId:null}});
 else if(cmd.type==="prompt"){streaming=true;emit({id:cmd.id,type:"response",command:"prompt",success:true,data:{disposition:"started"}});await reply(String(cmd.message||""))}
 else emit({id:cmd.id,type:"response",command:cmd.type,success:true,data:{cancelled:false}});
}
let buf="";process.stdin.setEncoding("utf8");process.stdin.on("data",chunk=>{buf+=chunk;for(;;){const at=buf.indexOf("\\n");if(at<0)break;const line=buf.slice(0,at);buf=buf.slice(at+1);if(!line)continue;const cmd=JSON.parse(line);void handle(cmd)}});
`, { mode: 0o755 });

  const oldBase = process.env.PIPI_WEIXIN_BASE_URL;
  const oldIdle = process.env.PIPI_DAEMON_IDLE_EXIT_MS;
  const oldWatchdog = process.env.PIPI_DAEMON_HOME_WATCHDOG_MS;
  process.env.PIPI_WEIXIN_BASE_URL = ilinkUrl;
  process.env.PIPI_DAEMON_IDLE_EXIT_MS = "5000";
  process.env.PIPI_DAEMON_HOME_WATCHDOG_MS = "1000";
  let client;
  try {
    client = await connectDaemon({ home });
  } finally {
    if (oldBase === undefined) delete process.env.PIPI_WEIXIN_BASE_URL;
    else process.env.PIPI_WEIXIN_BASE_URL = oldBase;
    if (oldIdle === undefined) delete process.env.PIPI_DAEMON_IDLE_EXIT_MS;
    else process.env.PIPI_DAEMON_IDLE_EXIT_MS = oldIdle;
    if (oldWatchdog === undefined) delete process.env.PIPI_DAEMON_HOME_WATCHDOG_MS;
    else process.env.PIPI_DAEMON_HOME_WATCHDOG_MS = oldWatchdog;
  }
  const pending = new Map();
  let seq = 0;
  client.onLine((msg) => {
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.type === "error" ? reject(new Error(msg.error)) : resolve(msg);
    }
  });
  const call = (type, args = {}) => new Promise((resolve, reject) => {
    const id = `wm_${++seq}`;
    pending.set(id, { resolve, reject });
    client.send({ id, type, ...args });
  });
  const until = async (predicate, label) => {
    const deadline = Date.now() + 12000;
    let lastError;
    while (Date.now() < deadline) {
      try {
        const value = await predicate();
        if (value) return value;
      } catch (error) {
        lastError = error;
      }
      await wait(25);
    }
    throw new Error(`timed out waiting for ${label}${lastError ? ` (${lastError.message})` : ""}`);
  };
  const readSession = async (sessionId) => (await call("read", { sessionId })).session;
  const peerSends = () => outbound.filter((body) => body.msg?.to_user_id === "peer-media");
  const firstItem = (body) => body?.msg?.item_list?.[0] || {};
  const textOf = (body) => firstItem(body).text_item?.text || "";
  const isImageItem = (body) => firstItem(body).type === 2 && firstItem(body).image_item?.media?.encrypt_query_param;
  const isFileItem = (body) => firstItem(body).type === 4 && firstItem(body).file_item?.media?.encrypt_query_param;

  try {
    await call("config", {
      agents: [{ id: "pi", name: "Pi", driver: "pi", available: true, enabled: true, binaryPath: mock, models: [{ id: "mock-1", name: "Mock", provider: "mock", input: ["text"] }], supportedRuntimeModes: ["full-access"], supportsWorktree: false }],
      overrides: { pi: { binaryPath: mock } },
      allowAgentTools: true,
      sendScope: "all",
      maxDepth: 2,
      maxRunning: 4,
      worktreeDefault: false,
      linger: false,
    });
    const adopted = await call("persona_adopt_preset", { input: { presetId: "wechat-companion", name: "WeChat Media Test", agentId: "pi", runtimeMode: "full-access" } });
    const companion = adopted.session;
    assert.equal(companion.personaId, "wechat-companion");
    await until(async () => (await readSession(companion.id)).status === "idle", "initial persona settle");

    // Direct WeChat turn: one real PNG plus one missing file — only the PNG may upload.
    inboundQueue.push({ message_id: "in-media", from_user_id: "peer-media", message_type: 1, context_token: "ctx-media", item_list: [{ type: 1, text_item: { text: "media-direct-trigger" } }] });
    await until(() => peerSends().find((body) => isImageItem(body)), "direct-turn image_item");
    const directSends = peerSends();
    const textIndex = directSends.findIndex((body) => textOf(body) === "media-direct-reply");
    const imageIndex = directSends.findIndex((body) => isImageItem(body));
    assert.ok(textIndex >= 0 && imageIndex > textIndex, "the text reply must land before the image media item");
    assert.equal(uploadRequests.length, 1, "the missing file must never reach getuploadurl");
    assert.equal(uploadRequests[0].media_type, 1, "PNG uploads as image media_type");
    assert.equal(uploadRequests[0].to_user_id, "peer-media");
    assert.equal(uploadRequests[0].rawsize, pngBytes.length);
    assert.equal(uploadRequests[0].rawfilemd5, crypto.createHash("md5").update(pngBytes).digest("hex"));
    assert.equal(uploadRequests[0].no_need_thumb, true);
    assert.match(uploadRequests[0].aeskey, /^[0-9a-f]{32}$/);
    assert.ok(uploadRequests[0].filesize > pngBytes.length, "ciphertext size is AES padded");
    assert.equal(cdnUploads.length, 1);
    assert.equal(cdnUploads[0].contentType, "application/octet-stream");
    assert.equal(cdnUploads[0].bytes, uploadRequests[0].filesize, "CDN receives exactly the AES ciphertext");
    const imageSend = directSends[imageIndex];
    assert.equal(imageSend.msg.context_token, "ctx-media");
    assert.equal(firstItem(imageSend).image_item.media.encrypt_query_param, "download-param-1");
    assert.equal(firstItem(imageSend).image_item.media.encrypt_type, 1);
    assert.ok(firstItem(imageSend).image_item.media.aes_key.length > 0);
    assert.equal(firstItem(imageSend).image_item.mid_size, uploadRequests[0].filesize);
    await until(async () => {
      const session = await readSession(companion.id);
      return session.status === "idle" && session.lastAnswer === "media-direct-reply";
    }, "direct media settle");

    // Async colleague callback: PNG + plain file produce image_item then file_item after the text.
    const beforeAsyncUploads = uploadRequests.length;
    const colleague = (await call("start_session", { input: { title: "Media Colleague", agentId: "pi", cwd: work, message: `send-media:${companion.id}` } })).session;
    await until(() => peerSends().find((body) => isFileItem(body)), "async-turn file_item");
    const asyncSends = peerSends();
    const asyncTextIndex = asyncSends.findIndex((body) => textOf(body) === "async-media-reply");
    const asyncImageIndex = asyncSends.findIndex((body) => isImageItem(body) && firstItem(body).image_item.media.encrypt_query_param === "download-param-2");
    const asyncFileIndex = asyncSends.findIndex((body) => isFileItem(body));
    assert.ok(asyncTextIndex >= 0, "async text reply forwarded");
    assert.ok(asyncImageIndex > asyncTextIndex, "async image follows the text");
    assert.ok(asyncFileIndex > asyncImageIndex, "async file follows the image");
    assert.equal(uploadRequests.length - beforeAsyncUploads, 2, "both presented files upload");
    const fileUpload = uploadRequests[beforeAsyncUploads + 1];
    assert.equal(fileUpload.media_type, 3, "plain text file uploads as file media_type");
    assert.equal(fileUpload.rawsize, txtBytes.length);
    const fileSend = asyncSends[asyncFileIndex];
    assert.equal(firstItem(fileSend).file_item.file_name, "notes.txt");
    assert.equal(firstItem(fileSend).file_item.len, String(txtBytes.length), "file len is the plaintext size");
    assert.equal(firstItem(fileSend).file_item.media.encrypt_query_param, "download-param-3");
    assert.equal(fileSend.msg.context_token, "ctx-media");
    assert.equal(cdnUploads.length, 3);
    await until(async () => {
      const session = await readSession(companion.id);
      return session.status === "idle" && session.lastAnswer === "async-media-reply";
    }, "async media settle");
    await until(async () => {
      const session = await readSession(colleague.id);
      return session.status === "idle" && session.lastAnswer === "echo:async-media-reply";
    }, "colleague delivery settle");

    // A desktop-originated turn that presents files must not mirror anything into WeChat.
    const beforeSilent = peerSends().length;
    const beforeDesktopActive = (await readSession(companion.id)).lastActive || 0;
    await call("send", { sessionId: companion.id, message: "media-direct-trigger" });
    await until(async () => {
      const session = await readSession(companion.id);
      return session.status === "idle" && (session.lastActive || 0) > beforeDesktopActive;
    }, "desktop media turn settle");
    await wait(300);
    assert.equal(peerSends().length, beforeSilent, "a desktop turn must not mirror media into WeChat");
  } finally {
    client.close();
    try {
      const instance = JSON.parse(fs.readFileSync(path.join(home, "daemon.json"), "utf8"));
      process.kill(instance.pid, "SIGTERM");
    } catch {}
    ilink.closeAllConnections?.();
    await new Promise((resolve) => ilink.close(resolve));
    await removeTempDir(tmp);
  }
}, 20000);

function seedWechatCompanionRegistry(home, personaIds) {
  fs.mkdirSync(home, { recursive: true });
  const lines = personaIds.map((personaId, index) => {
    const cwd = path.join(home, "personas", personaId);
    fs.mkdirSync(cwd, { recursive: true });
    return JSON.stringify({
      type: "session",
      info: {
        id: `s_${personaId}`,
        title: personaId,
        titleLocked: true,
        persona: true,
        personaId,
        presetId: "wechat-companion",
        cwd,
        agentId: "pi",
        agentName: "Pi",
        driver: "pi",
        runtimeMode: "full-access",
        status: "idle",
        unread: false,
        unreadCount: 0,
        loaded: false,
        depth: 0,
        createdAt: index + 1,
        lastActive: index + 1,
      },
      launch: {},
    });
  });
  fs.writeFileSync(path.join(home, "sessions.jsonl"), `${lines.join("\n")}\n`, { mode: 0o600 });
}

async function startWechatIlink() {
  const { createServer } = await import("node:http");
  const requests = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      let body = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch { body = {}; }
      const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      requests.push({ pathname, body });
      const answer = (payload) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      if (pathname === "/ilink/bot/get_bot_qrcode") answer({ qrcode: "qr-heal", qrcode_img_content: "https://qr.test/heal" });
      else if (pathname === "/ilink/bot/get_qrcode_status") answer({ status: "confirmed", bot_token: "bot-token", ilink_bot_id: "bot-1", ilink_user_id: "owner-1" });
      else if (pathname === "/ilink/bot/getupdates") setTimeout(() => answer({ ret: 0, get_updates_buf: body.get_updates_buf || "", msgs: [] }), 20);
      else answer({ ret: 0 });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    server,
    requests,
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function openWechatDaemonControl(home, baseUrl) {
  const { connectDaemon } = await import("./daemon-client.mjs");
  const oldBase = process.env.PIPI_WEIXIN_BASE_URL;
  const oldIdle = process.env.PIPI_DAEMON_IDLE_EXIT_MS;
  const oldWatchdog = process.env.PIPI_DAEMON_HOME_WATCHDOG_MS;
  process.env.PIPI_WEIXIN_BASE_URL = baseUrl;
  process.env.PIPI_DAEMON_IDLE_EXIT_MS = "5000";
  process.env.PIPI_DAEMON_HOME_WATCHDOG_MS = "1000";
  let client;
  try {
    client = await connectDaemon({ home });
  } finally {
    if (oldBase === undefined) delete process.env.PIPI_WEIXIN_BASE_URL;
    else process.env.PIPI_WEIXIN_BASE_URL = oldBase;
    if (oldIdle === undefined) delete process.env.PIPI_DAEMON_IDLE_EXIT_MS;
    else process.env.PIPI_DAEMON_IDLE_EXIT_MS = oldIdle;
    if (oldWatchdog === undefined) delete process.env.PIPI_DAEMON_HOME_WATCHDOG_MS;
    else process.env.PIPI_DAEMON_HOME_WATCHDOG_MS = oldWatchdog;
  }
  const events = [];
  const pending = new Map();
  let seq = 0;
  client.onLine((msg) => {
    events.push(msg);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.type === "error" ? reject(new Error(msg.error)) : resolve(msg);
    }
  });
  const call = (type, args = {}) => new Promise((resolve, reject) => {
    const id = `wh_${++seq}`;
    pending.set(id, { resolve, reject });
    client.send({ id, type, ...args });
  });
  const until = async (predicate, label) => {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const value = await predicate();
      if (value) return value;
      await wait(25);
    }
    throw new Error(`timed out waiting for ${label}`);
  };
  return { client, call, events, until };
}

async function stopWechatDaemon(home) {
  try {
    const instance = JSON.parse(fs.readFileSync(path.join(home, "daemon.json"), "utf8"));
    process.kill(instance.pid, "SIGTERM");
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      try {
        process.kill(instance.pid, 0);
      } catch {
        return;
      }
      await wait(25);
    }
    try { process.kill(instance.pid, "SIGKILL"); } catch {}
  } catch {}
}

const cleanupWechatDaemonTest = (t, tmp, home, ctrl, ilink) => {
  t.after(async () => {
    ctrl.client.close();
    await stopWechatDaemon(home);
    await ilink.close();
    await removeTempDir(tmp);
  });
};

test("daemon boot heals a connected unbound WeChat channel when exactly one companion exists", async (t) => {
  const tmp = tempDir("pipi-weixin-boot-heal-");
  const home = path.join(tmp, "home");
  writeState(home, { boundPersonaId: null, pairedPeers: [] });
  seedWechatCompanionRegistry(home, ["wechat-companion"]);
  const ilink = await startWechatIlink();
  const ctrl = await openWechatDaemonControl(home, ilink.baseUrl);
  cleanupWechatDaemonTest(t, tmp, home, ctrl, ilink);

  await ctrl.until(async () => (await ctrl.call("wechat_status")).boundPersonaId === "wechat-companion", "boot-time persona binding");
  const state = JSON.parse(fs.readFileSync(path.join(home, "channels", "weixin.json"), "utf8"));
  assert.equal(state.boundPersonaId, "wechat-companion");
  await ctrl.until(() => ilink.requests.some((request) => request.pathname === "/ilink/bot/getupdates"), "getUpdates polling after boot heal");
});

test("wechat_qr_poll confirmation binds the unique companion before answering and starts polling", async (t) => {
  const tmp = tempDir("pipi-weixin-qr-heal-");
  const home = path.join(tmp, "home");
  seedWechatCompanionRegistry(home, ["wechat-companion"]);
  const ilink = await startWechatIlink();
  const ctrl = await openWechatDaemonControl(home, ilink.baseUrl);
  cleanupWechatDaemonTest(t, tmp, home, ctrl, ilink);

  const started = await ctrl.call("wechat_qr_start");
  const done = await ctrl.call("wechat_qr_poll", { qrToken: started.qrToken });
  assert.equal(done.status, "connected");
  assert.equal(done.accountId, "bot-1");
  assert.equal(done.boundPersonaId, "wechat-companion");
  const state = JSON.parse(fs.readFileSync(path.join(home, "channels", "weixin.json"), "utf8"));
  assert.equal(state.boundPersonaId, "wechat-companion");
  await ctrl.until(() => ctrl.events.some((event) => event.type === "wechat_status" && event.boundPersonaId === "wechat-companion"), "bound status broadcast");
  await ctrl.until(() => ilink.requests.some((request) => request.pathname === "/ilink/bot/getupdates"), "getUpdates polling after QR heal");
});

test("multiple WeChat companions leave an unbound channel untouched on boot and QR confirmation", async (t) => {
  const tmp = tempDir("pipi-weixin-ambiguous-heal-");
  const home = path.join(tmp, "home");
  writeState(home, { boundPersonaId: null, pairedPeers: [] });
  seedWechatCompanionRegistry(home, ["wechat-companion", "wechat-companion-2"]);
  const ilink = await startWechatIlink();
  const ctrl = await openWechatDaemonControl(home, ilink.baseUrl);
  cleanupWechatDaemonTest(t, tmp, home, ctrl, ilink);
  const updateCount = () => ilink.requests.filter((request) => request.pathname === "/ilink/bot/getupdates").length;

  await ctrl.until(
    () => ctrl.events.some((event) => (event.type === "hello" && event.wechat?.status === "connected") || (event.type === "wechat_status" && event.status === "connected")),
    "boot-time unbound status processing",
  );
  assert.ok(!(await ctrl.call("wechat_status")).boundPersonaId);
  await wait(100);
  assert.equal(updateCount(), 0);

  await ctrl.call("wechat_disconnect");
  const started = await ctrl.call("wechat_qr_start");
  const done = await ctrl.call("wechat_qr_poll", { qrToken: started.qrToken });
  assert.equal(done.status, "connected");
  assert.ok(!done.boundPersonaId);
  assert.equal(updateCount(), 0);
  await wait(150);
  assert.equal(updateCount(), 0);
  const state = JSON.parse(fs.readFileSync(path.join(home, "channels", "weixin.json"), "utf8"));
  assert.equal(state.boundPersonaId, null);
});

test("WeChat human messages reset session_send exchange limit whether companion is sender or receiver", async (t) => {
  const { createServer } = await import("node:http");
  const tmp = tempDir("pipi-weixin-pair-reset-");
  const home = path.join(tmp, "home");
  const work = path.join(tmp, "work");
  fs.mkdirSync(work, { recursive: true });
  writeState(home, {
    boundPersonaId: "wechat-companion",
    pairedPeers: ["peer-human"],
    lastPeerId: "peer-human",
    contextTokens: { "peer-human": { token: "ctx-human", updatedAt: Date.now() } },
  });

  const inboundQueue = [];
  const outbound = [];
  let cursorSeq = 0;
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      let body = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch { body = {}; }
      const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      const answer = (payload) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      if (pathname === "/ilink/bot/getupdates") {
        if (inboundQueue.length > 0) {
          answer({ ret: 0, get_updates_buf: `buf-${++cursorSeq}`, msgs: inboundQueue.splice(0) });
        } else {
          setTimeout(() => answer({ ret: 0, get_updates_buf: body.get_updates_buf || "", msgs: [] }), 25);
        }
        return;
      }
      if (pathname === "/ilink/bot/sendmessage") {
        outbound.push(body);
        answer({ ret: 0 });
        return;
      }
      answer({ ret: 0 });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const mock = path.join(tmp, "mock-pi.mjs");
  fs.writeFileSync(mock, `#!/usr/bin/env node
let messages=[];let streaming=false;let seq=0;
function emit(x){process.stdout.write(JSON.stringify(x)+"\\n")}
async function callMcp(name,args){
 const res=await fetch(process.env.PIPI_ORCHESTRATOR_URL,{method:"POST",headers:{"content-type":"application/json",authorization:"Bearer "+process.env.PIPI_ORCHESTRATOR_TOKEN},body:JSON.stringify({jsonrpc:"2.0",id:++seq,method:"tools/call",params:{name,arguments:args}})});
 return res.json();
}
function unwrap(text){
 let out=String(text||"");
 if(out.startsWith("<pipi-persona")){const end=out.indexOf("</pipi-persona>");if(end>=0)out=out.slice(end+"</pipi-persona>".length).trim();}
 if(out.startsWith("<pipi-message")){const gt=out.indexOf(">");const end=out.lastIndexOf("</pipi-message>");if(gt>=0&&end>gt)out=out.slice(gt+1,end).trim();}
 return out;
}
async function answerFor(text){
 const clean=unwrap(text);
 if(clean.startsWith("relay:")){
  const at=clean.indexOf(":",6);
  const target=clean.slice(6,at);
  const msg=clean.slice(at+1);
  const res=await callMcp("session_send",{session:target,message:msg});
  if(res&&res.result&&res.result.isError)return "relay-error:"+(res.result.content?.[0]?.text||"failed");
  return "relayed:"+msg;
 }
 return "echo:"+clean;
}
async function reply(text){
 const user={role:"user",content:text,timestamp:Date.now()};messages.push(user);
 emit({type:"agent_start"});emit({type:"turn_start"});emit({type:"message_start",message:user});emit({type:"message_end",message:user});
 const output=await answerFor(text);
 const asst={role:"assistant",content:[{type:"text",text:output}],stopReason:"stop",timestamp:Date.now()};messages.push(asst);
 emit({type:"message_start",message:asst});emit({type:"message_end",message:asst});emit({type:"turn_end"});emit({type:"agent_end",willRetry:false});streaming=false;emit({type:"agent_settled",aborted:false});
}
async function handle(cmd){
 if(cmd.type==="get_state")emit({id:cmd.id,type:"response",command:"get_state",success:true,data:{sessionId:"mock",sessionFile:${JSON.stringify(tmp)}+"/mock-"+process.pid+".jsonl",isStreaming:streaming,isCompacting:false,messageCount:messages.length,pendingMessageCount:0,thinkingLevel:"medium",steeringMode:"one-at-a-time",followUpMode:"one-at-a-time",autoCompactionEnabled:true,model:{id:"mock-1",name:"Mock",api:"mock",provider:"mock",reasoning:false,input:["text"],cost:{input:0,output:0,cacheRead:0,cacheWrite:0}}}});
 else if(cmd.type==="get_messages")emit({id:cmd.id,type:"response",command:"get_messages",success:true,data:{messages}});
 else if(cmd.type==="get_entries")emit({id:cmd.id,type:"response",command:"get_entries",success:true,data:{entries:[],leafId:null}});
 else if(cmd.type==="prompt"){streaming=true;emit({id:cmd.id,type:"response",command:"prompt",success:true,data:{disposition:"started"}});await reply(String(cmd.message||""))}
 else emit({id:cmd.id,type:"response",command:cmd.type,success:true,data:{cancelled:false}});
}
let buf="";process.stdin.setEncoding("utf8");process.stdin.on("data",chunk=>{buf+=chunk;for(;;){const at=buf.indexOf("\\n");if(at<0)break;const line=buf.slice(0,at);buf=buf.slice(at+1);if(!line)continue;void handle(JSON.parse(line))}});
`, { mode: 0o755 });

  const ctrl = await openWechatDaemonControl(home, baseUrl);
  cleanupWechatDaemonTest(t, tmp, home, ctrl, {
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  });

  await ctrl.call("config", {
    agents: [{ id: "pi", name: "Pi", driver: "pi", available: true, enabled: true, binaryPath: mock, models: [{ id: "mock-1", name: "Mock", provider: "mock", input: ["text"] }], supportedRuntimeModes: ["full-access"], supportsWorktree: false }],
    overrides: { pi: { binaryPath: mock } },
    allowAgentTools: true,
    sendScope: "all",
    maxDepth: 2,
    maxRunning: 6,
    worktreeDefault: false,
    linger: false,
  });

  const companion = (await ctrl.call("persona_adopt_preset", { input: { presetId: "wechat-companion", name: "WeChat Assistant", agentId: "pi", runtimeMode: "full-access" } })).session;
  const pip = (await ctrl.call("start_session", { input: { title: "Pip", agentId: "pi", cwd: work, persona: true, personaId: "default", message: "ready-pip" } })).session;
  await ctrl.call("wait", { sessionId: pip.id });

  const outboundText = (body) => body?.msg?.item_list?.[0]?.text_item?.text || "";
  const pushHumanWechat = (id, text) => {
    inboundQueue.push({
      message_id: id,
      from_user_id: "peer-human",
      message_type: 1,
      context_token: "ctx-human",
      item_list: [{ type: 1, text_item: { text } }],
    });
  };

  // Exhaust `companion -> pip` unattended (8 sends, 9th fails).
  for (let i = 1; i <= 8; i++) {
    await ctrl.call("send", { sessionId: pip.id, message: `auto-w2p-${i}`, fromSessionId: companion.id });
    await ctrl.call("wait", { sessionId: pip.id });
  }
  await assert.rejects(
    ctrl.call("send", { sessionId: pip.id, message: "auto-w2p-9", fromSessionId: companion.id }),
    /exchange limit reached between these two sessions/,
  );

  // Scenario 2: Real human WeChat messages to the SENDING side (`from` = companion) reset `(companion, pip)`
  // on every turn, allowing > 8 consecutive human-driven WeChat -> companion -> Pip relays without tripping.
  for (let round = 1; round <= 10; round++) {
    const tag = `cmd-${round}`;
    pushHumanWechat(`wx-relay-${round}`, `relay:${pip.id}:${tag}`);
    await ctrl.until(() => outbound.some((body) => outboundText(body) === `relayed:${tag}`), `WeChat relay round ${round}`);
    await ctrl.call("wait", { sessionId: companion.id });
    await ctrl.call("wait", { sessionId: pip.id });
  }
  assert.equal(
    outbound.some((body) => outboundText(body).includes("exchange limit reached")),
    false,
    "human-driven WeChat commands must never hit exchange limit",
  );

  // Scenario 3: External WeChat human message on the RECEIVING side (`to` = companion) resets `(pip, companion)`.
  // Round 10's settled reply from `pip` back to `companion` already counted as edge #1 on `pip -> companion`,
  // so 7 more sends reach MAX_PAIR_DEPTH (8) and the 8th additional send (9th total) trips the limit.
  for (let i = 2; i <= 8; i++) {
    await ctrl.call("send", { sessionId: companion.id, message: `auto-p2w-${i}`, fromSessionId: pip.id });
    await ctrl.call("wait", { sessionId: companion.id });
  }
  await assert.rejects(
    ctrl.call("send", { sessionId: companion.id, message: "auto-p2w-9", fromSessionId: pip.id }),
    /exchange limit reached between these two sessions/,
  );

  // Bot echo (`message_type: 2`) must be ignored and must NOT reset `(pip, companion)`.
  inboundQueue.push({
    message_id: "wx-bot-echo",
    from_user_id: "peer-human",
    message_type: 2,
    context_token: "ctx-human",
    item_list: [{ type: 1, text_item: { text: "bot-self-echo" } }],
  });
  await wait(120);
  await assert.rejects(
    ctrl.call("send", { sessionId: companion.id, message: "auto-p2w-after-bot-echo", fromSessionId: pip.id }),
    /exchange limit reached between these two sessions/,
  );

  // Real human WeChat message to `companion` (`to`) immediately resets `(pip, companion)`.
  pushHumanWechat("wx-human-on-to", "continue-on-wechat");
  await ctrl.until(() => outbound.some((body) => outboundText(body) === "echo:continue-on-wechat"), "WeChat human reset on receiver");
  await ctrl.call("wait", { sessionId: companion.id });
  const afterWechatToReset = await ctrl.call("send", { sessionId: companion.id, message: "p2w-after-wechat-reset", fromSessionId: pip.id });
  assert.equal(afterWechatToReset.attributedFrom, pip.id);
});
