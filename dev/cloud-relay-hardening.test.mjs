import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import http from "node:http";
import net from "node:net";
import { after, test } from "node:test";
import { ApnsJwtProvider, apnsReason, createApnsPusher } from "../cloud/apns.mjs";
import worker, { AccountHub, RelayCell } from "../cloud/worker/src/index.mjs";
import { createWorkerApnsPusher } from "../cloud/worker/src/apns.mjs";
import { raceCloudEndpoints, resetCloudEndpointCache } from "../sidecar/cloud-race.mjs";
import {
  PUSH_ENVELOPE_OVERHEAD_BYTES,
  PUSH_PLAINTEXT_BYTES,
  derivePushKey,
  normalizePushPayload,
  pushToBase64Url,
  sealPushPayload,
  unsealPushPayload,
} from "../sidecar/push-crypto.mjs";
import { buildPairingLink } from "../sidecar/remote-protocol.mjs";
import { normalizeSshOptions, onboardSshHost, probeSshHost } from "../sidecar/ssh-onboard.mjs";
import { buildTailscaleEndpoints, parseTailscaleServe, parseTailscaleStatus, tailscaleIpsFromInterfaces } from "../sidecar/tailscale.mjs";
import { acceptWebSocket } from "../sidecar/ws.mjs";
import { startCloudServer } from "./cloud-test-server.mjs";

const children = [];
after(() => {
  for (const child of children) child.kill("SIGTERM");
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function startCloud(env = {}) {
  const server = await startCloudServer({
    env: {
      PIPI_CLOUD_SECRET: "hardening-secret",
      PIPI_CLOUD_SECRET_ACCOUNT: "owner@example.com",
      ...env,
    },
  });
  const child = server.child;
  children.push(child);
  const base = server.base;
  const port = server.port;
  const api = async (method, route, body, token) => {
    const response = await fetch(`${base}${route}`, {
      method,
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let json;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = undefined;
    }
    return { status: response.status, body: json, text };
  };
  const signIn = async (name) => {
    const answer = await api("POST", "/v1/auth/secret", { secret: "hardening-secret", device: { name, platform: "test" } });
    assert.equal(answer.status, 200);
    return answer.body;
  };
  return { api, signIn, base, ws: server.ws, port, child, output: server.output };
}

function wsHandshake(url, hello, timeoutMs = 700) {
  return new Promise((resolve) => {
    const socket = new WebSocket(url);
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ socket, ...value });
    };
    const timer = setTimeout(() => {
      try {
        socket.close();
      } catch {}
      done({ timeout: true });
    }, timeoutMs);
    socket.onopen = () => socket.send(JSON.stringify(hello));
    socket.onmessage = (event) => {
      if (typeof event.data !== "string") return;
      done({ answer: JSON.parse(event.data) });
    };
    socket.onerror = () => {};
    socket.onclose = () => done({ closedBeforeAnswer: true });
  });
}

const keyOf = (name) => name.padEnd(43, "_");

function connectRawWs(port, pathName = "/v1/host", extraHeaders = "") {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    let head = Buffer.alloc(0);
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("raw upgrade timed out"));
    }, 700);
    socket.on("connect", () => {
      const key = Buffer.alloc(16, 7).toString("base64");
      socket.write(`GET ${pathName} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n${extraHeaders}\r\n`);
    });
    const onData = (chunk) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) return;
      clearTimeout(timer);
      socket.off("data", onData);
      resolve({ socket, response: head.subarray(0, end + 4).toString("latin1"), rest: head.subarray(end + 4) });
    };
    socket.on("data", onData);
    socket.on("error", reject);
  });
}

function rawHttp(port, request) {
  return new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1");
    let out = "";
    socket.on("connect", () => socket.write(request));
    socket.on("data", (chunk) => (out += chunk.toString("latin1")));
    socket.on("close", () => resolve(out));
    setTimeout(() => socket.destroy(), 500).unref();
  });
}

function maskedFrame(opcode, payload = Buffer.alloc(0), fin = true) {
  const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
  let lengthBytes;
  if (payload.length < 126) lengthBytes = Buffer.from([payload.length]);
  else if (payload.length < 65536) {
    lengthBytes = Buffer.alloc(3);
    lengthBytes[0] = 126;
    lengthBytes.writeUInt16BE(payload.length, 1);
  } else {
    lengthBytes = Buffer.alloc(9);
    lengthBytes[0] = 127;
    lengthBytes.writeBigUInt64BE(BigInt(payload.length), 1);
  }
  const masked = Buffer.from(payload);
  for (let at = 0; at < masked.length; at++) masked[at] ^= mask[at & 3];
  return Buffer.concat([Buffer.from([(fin ? 0x80 : 0) | opcode]), Buffer.from([lengthBytes[0] | 0x80]), lengthBytes.subarray(1), mask, masked]);
}

function waitClose(socket, timeoutMs = 600) {
  return new Promise((resolve, reject) => {
    if (socket.destroyed) return resolve();
    const timer = setTimeout(() => reject(new Error("socket did not close")), timeoutMs);
    socket.once("close", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

class MemoryStorage {
  constructor() {
    this.map = new Map();
  }
  async get(key) {
    return this.map.get(key);
  }
  async put(key, value) {
    this.map.set(key, value);
  }
  async delete(key) {
    return this.map.delete(key);
  }
  async list({ prefix } = {}) {
    const out = new Map();
    for (const [key, value] of this.map) if (!prefix || key.startsWith(prefix)) out.set(key, value);
    return out;
  }
}

class MockSocket {
  constructor() {
    this.sent = [];
    this.closed = undefined;
    this.accepted = false;
  }
  accept() {
    this.accepted = true;
  }
  send(data) {
    this.sent.push(data);
  }
  close(code, reason) {
    this.closed = { code, reason };
  }
  serializeAttachment(value) {
    this.__attached = value;
  }
  deserializeAttachment() {
    return this.__attached;
  }
}

class MockPair {
  constructor() {
    this[0] = new MockSocket();
    this[1] = new MockSocket();
  }
}
globalThis.WebSocketPair ??= MockPair;

class MockState {
  constructor() {
    this.storage = new MemoryStorage();
    this.sockets = [];
  }
  acceptWebSocket(ws) {
    ws.accepted = true;
    this.sockets.push(ws);
  }
  getWebSockets() {
    return this.sockets.filter((ws) => !ws.closed);
  }
}

const textMessages = (socket) => socket.sent.filter((entry) => typeof entry === "string").map((entry) => JSON.parse(entry));
const asJson = async (response) => ({ status: response.status, body: await response.json() });

function workerFixture(env = {}) {
  const fullEnv = {
    PIPI_CLOUD_SECRET: "worker-secret",
    PIPI_CLOUD_SECRET_ACCOUNT: "owner@example.com",
    PIPI_PUBLIC_URL: "https://edge.example.com",
    ...env,
  };
  const hubState = new MockState();
  const cellState = new MockState();
  const hub = new AccountHub(hubState, fullEnv);
  const cell = new RelayCell(cellState, fullEnv);
  fullEnv.ACCOUNT_HUB = { idFromName: (name) => name, get: () => hub };
  fullEnv.RELAY_CELL = { idFromName: (name) => name, get: () => cell };
  const api = async (method, route, body, token) => {
    const request = new Request(`https://edge.test${route}`, {
      method,
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return asJson(await worker.fetch(request, fullEnv, {}));
  };
  const connectWs = async (route) => {
    const response = await worker.fetch(new Request(`https://edge.test${route}`, { headers: { upgrade: "websocket" } }), fullEnv, {});
    assert.equal(response.status, 101);
    return { response, server: cellState.sockets.at(-1) };
  };
  const signIn = async (name = "device") => {
    const answer = await api("POST", "/v1/auth/secret", { secret: "worker-secret", device: { name, platform: "test" } });
    assert.equal(answer.status, 200);
    return answer.body;
  };
  return { env: fullEnv, hub, cell, hubState, cellState, api, connectWs, signIn };
}

const hostHello = (token, key = keyOf("worker-host"), id = "h_worker01") => ({ t: "auth", token, host: { id, name: "Worker Host", platform: "test", role: "headless", capabilities: ["push"], addresses: [], key } });
async function onlineHost(f, token, key) {
  const host = await f.connectWs("/v1/relay/host");
  await f.cell.webSocketMessage(host.server, JSON.stringify(hostHello(token, key)));
  assert.equal(textMessages(host.server).at(-1)?.t, "ready");
  return host;
}

const okResponse = (info = {}) => ({ ok: true, status: 200, json: async () => ({ ok: true, ...info }) });
const abortError = () => Object.assign(new Error("aborted"), { name: "AbortError" });

test("node relay answers bad JSON, oversized bodies, and empty tokens without crashing", async () => {
  const cloud = await startCloud();
  const bad = await fetch(`${cloud.base}/v1/auth/start`, { method: "POST", headers: { "content-type": "application/json" }, body: "{not json" });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error, "bad_json");
  const oversized = await fetch(`${cloud.base}/v1/auth/start`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: `${"x".repeat(20_000)}@example.com` }) });
  assert.equal(oversized.status, 413);
  assert.equal((await oversized.json()).error, "too_large");
  assert.equal((await cloud.api("GET", "/v1/me", undefined, "")).status, 401);
  assert.equal((await cloud.api("GET", "/healthz")).status, 200);
  assert.equal(cloud.child.exitCode, null);
  assert.doesNotMatch(cloud.output(), /uncaught|unhandledrejection/i);
});

test("concurrent first host registrations cannot bind two different keys", async () => {
  const cloud = await startCloud();
  const owner = await cloud.signIn("owner");
  const hello = (key) => ({ t: "auth", token: owner.token, host: { id: "h_race01", name: "Race", platform: "test", addresses: [], key } });
  const results = await Promise.all([wsHandshake(`${cloud.ws}/v1/host`, hello(keyOf("first"))), wsHandshake(`${cloud.ws}/v1/host`, hello(keyOf("second")))]);
  const kinds = results.map((entry) => entry.answer?.t === "ready" ? "ready" : entry.answer?.code).sort();
  assert.deepEqual(kinds, ["host_taken", "ready"]);
  for (const entry of results) entry.socket.close();
});

test("concurrent same-account session revocation is idempotent and closes the token", async () => {
  const cloud = await startCloud();
  const owner = await cloud.signIn("owner");
  const victim = await cloud.signIn("victim");
  const answers = await Promise.all([
    cloud.api("DELETE", `/v1/sessions/${victim.sessionId}`, undefined, owner.token),
    cloud.api("DELETE", `/v1/sessions/${victim.sessionId}`, undefined, owner.token),
  ]);
  assert.deepEqual(answers.map((entry) => entry.status).sort(), [200, 404]);
  assert.equal((await cloud.api("GET", "/v1/me", undefined, victim.token)).status, 401);
  assert.equal((await cloud.api("GET", "/v1/me", undefined, owner.token)).status, 200);
});

test("malformed websocket handshakes, protocol frames, invalid UTF-8, and half-closes are contained", async () => {
  const cloud = await startCloud();
  const badHandshake = await rawHttp(cloud.port, `GET /v1/host HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: bad\r\nSec-WebSocket-Version: 12\r\n\r\n`);
  assert.match(badHandshake, /^HTTP\/1\.1 400/);

  const unmasked = await connectRawWs(cloud.port);
  unmasked.socket.write(Buffer.from([0x81, 0x00]));
  await waitClose(unmasked.socket);

  const reserved = await connectRawWs(cloud.port);
  const reservedFrame = maskedFrame(0x1, Buffer.from("{}"));
  reservedFrame[0] |= 0x40;
  reserved.socket.write(reservedFrame);
  await waitClose(reserved.socket);

  const invalidUtf8 = await connectRawWs(cloud.port);
  invalidUtf8.socket.write(maskedFrame(0x1, Buffer.from([0xff])));
  await waitClose(invalidUtf8.socket);

  const badClose = await connectRawWs(cloud.port);
  badClose.socket.write(maskedFrame(0x8, Buffer.from([0x03])));
  await waitClose(badClose.socket);

  const halfClosed = await connectRawWs(cloud.port);
  halfClosed.socket.end();
  await waitClose(halfClosed.socket);
  assert.equal((await cloud.api("GET", "/healthz")).status, 200);
  assert.equal(cloud.child.exitCode, null);
});

test("a slow websocket consumer is dropped by outbound backpressure", async () => {
  const server = http.createServer();
  let accepted;
  server.on("upgrade", (req, socket, head) => {
    accepted = acceptWebSocket(req, socket, head, { maxBufferedBytes: 32 * 1024, pingIntervalMs: 0 });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const raw = await connectRawWs(port);
  const closed = new Promise((resolve) => accepted.once("close", resolve));
  const chunk = Buffer.alloc(64 * 1024, 1);
  for (let at = 0; at < 24 && !accepted.closed; at++) accepted.send(chunk);
  await closed;
  assert.equal(accepted.closed, true);
  raw.socket.destroy();
  await new Promise((resolve) => server.close(resolve));
});

test("worker rejects malformed and oversized JSON with the Node status contract", async () => {
  const f = workerFixture();
  for (const [body, status, code] of [
    ["{bad", 400, "bad_json"],
    [JSON.stringify({ email: `${"x".repeat(20_000)}@example.com` }), 413, "too_large"],
  ]) {
    const response = await worker.fetch(new Request("https://edge.test/v1/auth/start", { method: "POST", headers: { "content-type": "application/json" }, body }), f.env, {});
    assert.equal(response.status, status);
    assert.equal((await response.json()).error, code);
  }
});

test("worker serializes concurrent first host-key bindings", async () => {
  const f = workerFixture();
  const account = await f.signIn();
  const make = (key) => ({ token: account.token, host: { id: "h_race01", name: "Race", platform: "test", addresses: [], key } });
  const results = await Promise.allSettled([f.hub.upsertHost(make(keyOf("one"))), f.hub.upsertHost(make(keyOf("two")))]);
  assert.deepEqual(results.map((entry) => entry.status === "fulfilled" ? "ok" : entry.reason.code).sort(), ["host_taken", "ok"]);
});

test("worker serializes concurrent same-account revocation", async () => {
  const f = workerFixture();
  const owner = await f.signIn("owner");
  const victim = await f.signIn("victim");
  const answers = await Promise.all([
    f.api("DELETE", `/v1/sessions/${victim.sessionId}`, undefined, owner.token),
    f.api("DELETE", `/v1/sessions/${victim.sessionId}`, undefined, owner.token),
  ]);
  assert.deepEqual(answers.map((entry) => entry.status).sort(), [200, 404]);
  assert.equal((await f.api("GET", "/v1/me", undefined, victim.token)).status, 401);
});

test("worker push registration matches Node cleanup of platform and host allow-lists", async () => {
  const f = workerFixture();
  const account = await f.signIn();
  const key = keyOf("push-host");
  await onlineHost(f, account.token, key);
  const registration = await f.api("POST", "/v1/push/register", {
    deviceId: "iphone-main",
    platform: " ios ",
    pushToken: "C".repeat(64),
    bundleId: "dev.pipi.app",
    hostIds: ["h_worker01", "h_not_mine"],
  }, account.token);
  assert.equal(registration.status, 200);
  assert.equal(registration.body.registration.platform, "ios");
  assert.deepEqual(registration.body.registration.hostIds, ["h_worker01"]);
});

test("worker host updates persist and deleting a host closes its live link", async () => {
  const f = workerFixture();
  const account = await f.signIn();
  const host = await onlineHost(f, account.token);
  await f.cell.webSocketMessage(host.server, JSON.stringify({ t: "update", host: { id: "h_worker01", name: "Renamed", platform: "linux", role: "desktop", capabilities: ["sessions"], addresses: ["100.80.1.2:47600"] } }));
  for (let tries = 0; tries < 20; tries++) {
    if ((await f.hub.storage.get("host:h_worker01"))?.name === "Renamed") break;
    await sleep(1);
  }
  const stored = await f.hub.storage.get("host:h_worker01");
  assert.equal(stored.name, "Renamed");
  assert.deepEqual(stored.addresses, ["100.80.1.2:47600"]);
  assert.equal((await f.api("DELETE", "/v1/hosts/h_worker01", undefined, account.token)).status, 200);
  assert.equal(host.server.closed?.reason, "removed");
});

test("worker websocket messages above the relay payload budget close instead of parsing", async () => {
  const f = workerFixture();
  const text = await f.connectWs("/v1/relay/host");
  await f.cell.webSocketMessage(text.server, "x".repeat(16 * 1024 * 1024 + 1));
  assert.deepEqual(text.server.closed, { code: 1009, reason: "too_big" });
  const binary = await f.connectWs("/v1/relay/host");
  await f.cell.webSocketMessage(binary.server, new ArrayBuffer(16 * 1024 * 1024 + 1));
  assert.deepEqual(binary.server.closed, { code: 1009, reason: "too_big" });
});

test("push plaintext truncation never leaves lone UTF-16 surrogates around emoji or Chinese text", async () => {
  const deviceKey = new Uint8Array(randomBytes(32));
  const input = {
    kind: "message",
    hostId: "h_unicode",
    sessionId: "s_unicode",
    hostName: `主机${"🙂".repeat(100)}`,
    title: `审批${"🙂".repeat(300)}`,
    preview: `长文本${"🙂".repeat(600)}`,
  };
  const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;
  const normalized = normalizePushPayload(input);
  for (const field of ["hostName", "title", "preview"]) assert.equal(lone.test(normalized[field] ?? ""), false, field);
  const opened = await unsealPushPayload(deviceKey, await sealPushPayload(deviceKey, input));
  for (const field of ["hostName", "title", "preview"]) assert.equal(lone.test(opened[field] ?? ""), false, field);
});

test("push optional fields may be absent or empty while control characters are stripped", async () => {
  const deviceKey = new Uint8Array(randomBytes(32));
  const opened = await unsealPushPayload(deviceKey, await sealPushPayload(deviceKey, {
    kind: "finished",
    hostId: "h_clean",
    sessionId: "s_clean",
    hostName: "",
    title: "",
    preview: "line\nwith\u0007control",
  }));
  assert.equal(opened.hostName, undefined);
  assert.equal(opened.title, undefined);
  assert.equal(opened.preview, "line with control");
});

test("push envelopes reject wrong keys, nonce ciphertext and tag tampering, bad encodings, and oversized packed data", async () => {
  const deviceKey = new Uint8Array(randomBytes(32));
  const envelope = await sealPushPayload(deviceKey, { kind: "approval", hostId: "h_tamper", sessionId: "s_tamper" });
  const raw = Buffer.from(envelope, "base64url");
  for (const mutate of [
    (bytes) => (bytes[1] ^= 1),
    (bytes) => (bytes[14] ^= 1),
    (bytes) => (bytes[bytes.length - 1] ^= 1),
  ]) {
    const copy = Buffer.from(raw);
    mutate(copy);
    await assert.rejects(unsealPushPayload(deviceKey, copy.toString("base64url")), /could not be opened/);
  }
  await assert.rejects(unsealPushPayload(new Uint8Array(randomBytes(32)), envelope), /could not be opened/);
  await assert.rejects(unsealPushPayload(deviceKey, `${envelope}!!!`), /not base64url/);
  const oversized = Buffer.concat([Buffer.from([1]), randomBytes(PUSH_PLAINTEXT_BYTES + PUSH_ENVELOPE_OVERHEAD_BYTES)]);
  await assert.rejects(unsealPushPayload(deviceKey, oversized.toString("base64url")), /bad size/);
});

test("a push ciphertext sealed with different AAD never opens", async () => {
  const deviceKey = new Uint8Array(randomBytes(32));
  const pushKey = await derivePushKey(deviceKey);
  const nonce = new Uint8Array(randomBytes(12));
  const plaintext = new TextEncoder().encode(JSON.stringify({ v: 1, kind: "message", hostId: "h_aad", sessionId: "s_aad", at: 1 }));
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: new TextEncoder().encode("wrong-aad") }, pushKey, plaintext));
  const packed = new Uint8Array(1 + nonce.length + ciphertext.length);
  packed[0] = 1;
  packed.set(nonce, 1);
  packed.set(ciphertext, 13);
  await assert.rejects(unsealPushPayload(deviceKey, pushToBase64Url(packed)), /could not be opened/);
});

test("APNs provider JWTs refresh exactly at the 45 minute boundary in Node and Worker senders", async () => {
  const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const p8 = pair.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  let now = 1_000_000;
  const provider = new ApnsJwtProvider({ keyP8: p8, keyId: "KEY1234567", teamId: "TEAM123456", now: () => now });
  const first = provider.token();
  now += 45 * 60_000 - 1;
  assert.equal(provider.token(), first);
  now += 1;
  assert.notEqual(provider.token(), first);

  now = 1_000_000;
  const workerPusher = createWorkerApnsPusher({ keyP8: p8, keyId: "KEY1234567", teamId: "TEAM123456", bundleId: "dev.pipi.app", dryRun: true, now: () => now });
  await workerPusher.send({ token: "a".repeat(64), payload: "{}" });
  const workerFirst = workerPusher.requests[0].headers.authorization;
  now += 45 * 60_000 - 1;
  await workerPusher.send({ token: "a".repeat(64), payload: "{}" });
  assert.equal(workerPusher.requests[1].headers.authorization, workerFirst);
  now += 1;
  await workerPusher.send({ token: "a".repeat(64), payload: "{}" });
  assert.notEqual(workerPusher.requests[2].headers.authorization, workerFirst);
});

test("APNs 410, 429, 500, malformed reasons, and transport failures keep their distinct semantics", async () => {
  const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const p8 = pair.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  for (const [status, body] of [
    [410, JSON.stringify({ reason: "Unregistered" })],
    [429, JSON.stringify({ reason: "TooManyRequests" })],
    [500, JSON.stringify({ reason: "InternalServerError" })],
    [500, "not json"],
  ]) {
    const pusher = createApnsPusher({ keyP8: p8, keyId: "KEY1234567", teamId: "TEAM123456", bundleId: "dev.pipi.app", transport: async () => ({ status, body }) });
    const result = await pusher.send({ token: "b".repeat(64), payload: "{}" });
    assert.equal(result.status, status);
    assert.equal(apnsReason(result), body.startsWith("{") ? JSON.parse(body).reason : undefined);
  }
  const failing = createApnsPusher({ keyP8: p8, keyId: "KEY1234567", teamId: "TEAM123456", bundleId: "dev.pipi.app", transport: async () => { throw new Error("connect reset"); } });
  await assert.rejects(failing.send({ token: "b".repeat(64), payload: "{}" }), /connect reset/);
});

test("cloud race ignores a faster 5xx when the next healthy node answers 200", async () => {
  resetCloudEndpointCache();
  const result = await raceCloudEndpoints(["https://bad-fast.example.com", "https://good-slower.example.com"], {
    timeoutMs: 100,
    fetcher: async (url) => {
      if (url.includes("bad-fast")) return { ok: false, status: 503, json: async () => ({}) };
      await sleep(5);
      return okResponse({ region: "good" });
    },
  });
  assert.equal(result.healthy, true);
  assert.equal(result.url, "https://good-slower.example.com");
});

test("cloud race reports total failure and cancels slower winners without request or timer residue", async () => {
  resetCloudEndpointCache();
  const failed = await raceCloudEndpoints(["https://one.example.com", "https://two.example.com"], {
    timeoutMs: 30,
    fetcher: async (url) => ({ ok: false, status: url.includes("one") ? 500 : 502, json: async () => ({}) }),
  });
  assert.equal(failed.healthy, false);
  assert.equal(failed.error, "unreachable");
  assert.equal(failed.attempts.length, 2);

  resetCloudEndpointCache();
  let loserAborted = false;
  let loserTimerCleared = false;
  const winner = await raceCloudEndpoints(["https://slow.example.com", "https://fast.example.com"], {
    timeoutMs: 500,
    fetcher: (url, { signal }) => {
      if (url.includes("fast")) return sleep(2).then(() => okResponse());
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve(okResponse()), 200);
        signal.addEventListener("abort", () => {
          loserAborted = true;
          loserTimerCleared = true;
          clearTimeout(timer);
          reject(abortError());
        }, { once: true });
      });
    },
  });
  assert.equal(winner.url, "https://fast.example.com");
  assert.equal(loserAborted, true);
  await sleep(5);
  assert.equal(loserTimerCleared, true);
});

test("a pre-aborted cloud race starts no live probe and cleans its timeout path", async () => {
  resetCloudEndpointCache();
  const outer = new AbortController();
  outer.abort();
  const signals = [];
  const result = await raceCloudEndpoints(["https://a.example.com", "https://b.example.com"], {
    timeoutMs: 100,
    signal: outer.signal,
    fetcher: (_url, { signal }) => {
      signals.push(signal);
      return new Promise((_, reject) => {
        if (signal.aborted) return reject(abortError());
        signal.addEventListener("abort", () => reject(abortError()), { once: true });
      });
    },
  });
  assert.equal(result.healthy, false);
  assert.equal(signals.length, 2);
  assert.ok(signals.every((signal) => signal.aborted));
});

test("tailscale malformed status, missing Self, offline state, and empty peers never become active endpoints", () => {
  assert.deepEqual(parseTailscaleStatus("not json"), { online: false });
  assert.deepEqual(parseTailscaleStatus("null"), { online: false });
  assert.deepEqual(parseTailscaleStatus(JSON.stringify({ BackendState: "Running" })), { online: false, backendState: "Running" });
  assert.deepEqual(parseTailscaleStatus(JSON.stringify({ BackendState: "Running", Self: { Online: false }, Peer: {} })), { online: false, backendState: "Running" });
  assert.deepEqual(buildTailscaleEndpoints({ online: false, ip4: "100.80.1.2", dnsName: "host.ts.net" }, 47600), { online: false, addresses: [] });
});

test("tailscale accepts valid IPv4 IPv6 MagicDNS and serve mixes but rejects malicious or malformed endpoint input", () => {
  const running = parseTailscaleStatus(JSON.stringify({
    BackendState: "Running",
    Self: {
      Online: true,
      DNSName: "MacBook.tail1234.ts.net.",
      TailscaleIPs: ["100.77.2.9", "fd7a:115c:a1e0::7702", "fd7a:115c:a1e0::::"],
    },
    Peer: {},
  }));
  assert.equal(running.online, true);
  assert.equal(running.ip4, "100.77.2.9");
  assert.equal(running.ip6, "fd7a:115c:a1e0::7702");
  assert.equal(running.dnsName, "macbook.tail1234.ts.net");

  for (const dnsName of ["evil.example.com", "bad..ts.net", "-bad.ts.net", "bad_ts.net", "good.ts.net\n.evil"]) {
    assert.equal(parseTailscaleStatus(JSON.stringify({ BackendState: "Running", Self: { Online: true, DNSName: dnsName, TailscaleIPs: [] } })).dnsName, undefined);
  }
  const serve = (hostPort) => JSON.stringify({ Web: { [hostPort]: { Handlers: { "/": { Proxy: "http://127.0.0.1:47600" } } } } });
  assert.equal(parseTailscaleServe(serve("macbook.tail1234.ts.net:443"), 47600), "https://macbook.tail1234.ts.net");
  assert.equal(parseTailscaleServe(serve("[fd7a:115c:a1e0::7702]:443"), 47600), "https://[fd7a:115c:a1e0::7702]");
  assert.equal(parseTailscaleServe(serve("evil.example.com:443"), 47600), undefined);
  assert.equal(parseTailscaleServe(serve("user@macbook.tail1234.ts.net:443"), 47600), undefined);
  assert.equal(parseTailscaleServe(serve("192.168.1.20:443"), 47600), undefined);

  const built = buildTailscaleEndpoints({ online: true, ip4: "100.77.2.9", ip6: "fd7a:115c:a1e0::7702", dnsName: "evil.example.com", serveUrl: "https://evil.example.com" }, 47600);
  assert.deepEqual(built.addresses, ["100.77.2.9:47600", "[fd7a:115c:a1e0::7702]:47600"]);
  assert.deepEqual(tailscaleIpsFromInterfaces({ bad: { notArray: true }, utun: [{ address: "fd7a:115c:a1e0::::", family: "IPv6" }] }), {});
});

const LINK = buildPairingLink({ hostId: "h_remote", name: "Build Linux", addresses: ["10.0.0.24:47600"], code: "ABCD2345EFGH" });
const PROBE_OK = `PIPI_PROBE_V1\nos=Linux\narch=x86_64\nhostname=build-linux\nnode_available=yes\nnode_path=/usr/local/bin/node\nnode_version=v22.12.0\npipi_available=yes\npipi_path=/home/deploy/.local/bin/pipi\nserve_running=no\nserve_control=no\n`;
const SERVE_OK = `started\npairing link: ${LINK}\nserve_exit=0\n`;
const sshRunner = (scripted, calls = []) => async (command, args, input) => {
  calls.push({ command, args: [...args], input });
  if (typeof scripted === "function") return scripted({ command, args, input });
  if (input.includes("PIPI_PROBE_V1")) return { code: 0, stdout: scripted.probe ?? PROBE_OK, stderr: "" };
  return { code: 0, stdout: scripted.serve ?? SERVE_OK, stderr: "" };
};

test("ssh onboarding rejects shell metacharacters newlines option injection credentials and overlong parameters before spawn", async () => {
  for (const options of [
    { target: "deploy@example.com;id" },
    { target: "deploy@example.com`id`" },
    { target: "deploy@example.com\nid" },
    { target: "deploy@-oProxyCommand=evil" },
    { target: "deploy@example.com", cloudToken: "bad;token" },
    { target: "deploy@example.com", relayInvite: "bad\ninvite" },
    { target: "deploy@example.com", identityFile: "bad\0key" },
    { target: "deploy@example.com", cloudUrl: "https://user:pass@relay.example.com" },
    { target: "deploy@example.com", cloudUrl: "https://relay.example.com/#fragment" },
    { target: "deploy@example.com", localName: `x${"very".repeat(200)}`, cloudToken: `${"a".repeat(300)}` },
  ]) {
    assert.throws(() => normalizeSshOptions(options), (error) => error?.code === "invalid_target");
  }
  let spawned = false;
  await assert.rejects(probeSshHost({ target: "deploy@example.com;id", runner: async () => { spawned = true; return { code: 0, stdout: PROBE_OK, stderr: "" }; } }), (error) => error?.code === "invalid_target");
  assert.equal(spawned, false);
});

test("ssh remote scripts single-quote hostile paths and never place secrets in argv", async () => {
  const hostileProbe = PROBE_OK.replace("/home/deploy/.local/bin/pipi", "/opt/pipi's `id`/pipi");
  const calls = [];
  const result = await onboardSshHost({
    target: "deploy@example.com",
    cloudUrl: "https://relay.example.com/?a=1&b=2",
    cloudToken: "cloud_token_abc",
    relayInvite: "invite_token_1",
    runner: sshRunner({ probe: hostileProbe, serve: SERVE_OK }, calls),
    pairer: async () => ({ id: "h_remote", name: "Build Linux" }),
  });
  assert.equal(result.hostId, "h_remote");
  const script = calls[1].input;
  assert.ok(script.includes(`'/opt/pipi'"'"'s \`id\`/pipi'`));
  assert.ok(script.includes(`PIPI_CLOUD_URL='https://relay.example.com/?a=1&b=2'`));
  assert.equal(calls.every((call) => !call.args.some((arg) => arg.includes("cloud_token_abc"))), true);
});

test("ssh malformed serve output timeouts and nonzero exits are classified with failed steps", async () => {
  await assert.rejects(
    onboardSshHost({ target: "example.com", runner: sshRunner({ probe: PROBE_OK, serve: "garbage\x00without-link\nserve_exit=0\n" }) }),
    (error) => error?.code === "pairing_link_missing" && error.step === "serve" && error.steps.at(-1).status === "failed",
  );
  await assert.rejects(
    onboardSshHost({ target: "example.com", runner: sshRunner(({ input }) => input.includes("PIPI_PROBE_V1") ? { code: 0, stdout: PROBE_OK, stderr: "" } : { code: null, signal: "SIGTERM", timedOut: true, stdout: "", stderr: "" }) }),
    (error) => error?.code === "timeout" && error.step === "serve" && error.steps.at(-1).status === "failed",
  );
  await assert.rejects(
    onboardSshHost({ target: "example.com", runner: sshRunner({ probe: PROBE_OK, serve: "pairing link missing\nserve_exit=2\n" }) }),
    (error) => error?.code === "ssh_failed" && error.step === "serve" && error.steps.at(-1).status === "failed",
  );
});

test("ssh pair failure exposes no ready step and launchd XML escapes URL and path metacharacters", async () => {
  const hostileProbe = PROBE_OK.replace("/home/deploy/.local/bin/pipi", "/opt/a&b<pi'pi");
  let pairCalls = 0;
  await assert.rejects(
    onboardSshHost({
      target: "example.com",
      cloudUrl: "https://relay.example.com/?a=1&b=<2>",
      runner: sshRunner({ probe: hostileProbe, serve: SERVE_OK }),
      pairer: async () => {
        pairCalls++;
        throw new Error("local mesh write failed");
      },
    }),
    (error) => error?.code === "mesh_pair_failed" && error.steps.at(-1).id === "pair" && error.steps.at(-1).status === "failed" && !error.steps.some((step) => step.id === "ready"),
  );
  assert.equal(pairCalls, 1);
  const { launchdSnippet } = await import("../sidecar/ssh-onboard.mjs").then((module) => module.__testing);
  const xml = launchdSnippet({ probe: { pipi: { path: "/opt/a&b<pi'pi" } }, servePort: 47600, useCloudRelay: true, cloudUrl: "https://relay.example.com/?a=1&b=<2>" });
  assert.ok(xml.includes("/opt/a&amp;b&lt;pi&apos;pi"));
  assert.ok(xml.includes("https://relay.example.com/?a=1&amp;b=&lt;2&gt;"));
});
