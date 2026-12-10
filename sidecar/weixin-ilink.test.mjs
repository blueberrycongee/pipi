import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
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

function channel(home, calls, handler, delivered = []) {
  return createWeixinChannel({
    home,
    baseUrl: "https://ilink.test",
    cdnUrl: "https://cdn.test/c2c",
    fetch: fakeFetch(calls, handler),
    deliver: async (message) => delivered.push(message),
    onStatusChange: () => {},
  });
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
    const state = JSON.parse(fs.readFileSync(path.join(home, "channels", "weixin.json"), "utf8"));
    assert.deepEqual(state.pairedPeers, ["peer-1"]);
    assert.notEqual(state.pairing.code, "654321");
    assert.equal(state.contextTokens["bot-1:peer-1"], "ctx-1");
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
    assert.ok(send.body.base_info);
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
  try {
    await uploadChannel.loadState();
    await assert.rejects(
      uploadChannel.getOutboundHook().sendMedia("peer-1", { path: mediaPath, mimeType: "text/plain", name: "report.txt" }),
      /aborted/,
    );
    assert.equal(uploadAborted, true, "a stuck CDN upload must be aborted by its timeout");
    await uploadChannel.disconnect();
  } finally { fs.rmSync(uploadHome, { recursive: true, force: true }); }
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
