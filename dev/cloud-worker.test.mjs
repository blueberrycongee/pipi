// Headless protocol tests for the Cloudflare Worker shape. Workers APIs that
// Node does not have (Durable Object storage, WebSocketPair, hibernation
// attachments) are mocked faithfully enough for the routing, account, relay,
// and APNs contracts to run end to end.
//
//   node --test dev/cloud-worker.test.mjs
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";
import worker, { AccountHub, RelayCell } from "../cloud/worker/src/index.mjs";
import { signApnsJwt } from "../cloud/worker/src/apns.mjs";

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

function fixture(env = {}) {
  const fullEnv = {
    PIPI_CLOUD_SECRET: "integration-secret",
    PIPI_CLOUD_SECRET_ACCOUNT: "owner@edge.test",
    PIPI_REGION: "hkg",
    PIPI_CLOUD_VERSION: "worker-test",
    PIPI_PUBLIC_URL: "https://edge.example.com",
    PIPI_RELAY_PEERS: "hk=https://relay-hk.example.com",
    PIPI_APPLE_APP_IDS: "ABCDE12345.dev.pipi.app",
    ...env,
  };
  const hubState = new MockState();
  const cellState = new MockState();
  const hub = new AccountHub(hubState, fullEnv);
  const cell = new RelayCell(cellState, fullEnv);
  fullEnv.ACCOUNT_HUB = { idFromName: (name) => name, get: () => hub };
  fullEnv.RELAY_CELL = { idFromName: (name) => name, get: () => cell };
  const api = async (method, path, body, token) => {
    const request = new Request(`https://edge.test${path}`, {
      method,
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return asJson(await worker.fetch(request, fullEnv, {}));
  };
  const connectWs = async (path) => {
    const request = new Request(`https://edge.test${path}`, { headers: { upgrade: "websocket" } });
    const response = await worker.fetch(request, fullEnv, {});
    assert.equal(response.status, 101);
    const server = cellState.sockets.at(-1);
    assert.ok(server);
    return { response, server };
  };
  return { env: fullEnv, hub, cell, hubState, cellState, api, connectWs };
}

async function signIn(api) {
  const answer = await api("POST", "/v1/auth/secret", { secret: "integration-secret", device: { name: "Test Device", platform: "test" } });
  assert.equal(answer.status, 200);
  return answer.body;
}

const hostKey = "host-key".padEnd(43, "_");
const hostHello = (token) => ({ t: "auth", token, host: { id: "h_edge01", name: "Edge Mac", platform: "macos", role: "headless", capabilities: ["sessions", "push"], addresses: ["192.168.1.5:47600"], key: hostKey } });

async function onlineHost(fixtureObject, token) {
  const host = await fixtureObject.connectWs("/v1/relay/host");
  await fixtureObject.cell.webSocketMessage(host.server, JSON.stringify(hostHello(token)));
  assert.equal(textMessages(host.server).at(-1)?.t, "ready");
  return host;
}

test("worker routes health, endpoint discovery, AASA, and the pair landing page", async () => {
  const f = fixture();
  const health = await asJson(await worker.fetch(new Request("https://edge.test/healthz"), f.env, {}));
  assert.equal(health.status, 200);
  assert.equal(health.body.region, "hkg");
  assert.equal(health.body.version, "worker-test");
  assert.deepEqual(health.body.capabilities, ["relay", "mesh", "push-apns", "aasa"]);
  assert.deepEqual(health.body.durableObjects, ["AccountHub", "RelayCell"]);
  const endpoints = await f.api("GET", "/v1/endpoints");
  assert.equal(endpoints.body.endpoints[0].url, "https://edge.example.com");
  assert.ok(endpoints.body.endpoints.some((entry) => entry.region === "hk"));

  const aasa = await worker.fetch(new Request("https://edge.test/.well-known/apple-app-site-association"), f.env, {});
  assert.equal(aasa.status, 200);
  assert.deepEqual((await aasa.json()).applinks.details[0].appIDs, ["ABCDE12345.dev.pipi.app"]);
  const pair = await worker.fetch(new Request("https://edge.test/pair?v=2&id=h_x&c=123456"), f.env, {});
  assert.match(await pair.text(), /pipi:\/\/pair\?v=2/);
});

test("secret auth, host registry, and AccountHub invite/session routes work", async () => {
  const f = fixture();
  const account = await signIn(f.api);
  const host = await onlineHost(f, account.token);
  const hosts = await f.api("GET", "/v1/hosts", undefined, account.token);
  assert.equal(hosts.status, 200);
  assert.equal(hosts.body.hosts[0].id, "h_edge01");
  assert.equal(hosts.body.hosts[0].role, "headless");
  assert.deepEqual(hosts.body.hosts[0].capabilities, ["sessions", "push"]);
  assert.equal(hosts.body.hosts[0].online, true);

  const invite = await f.api("POST", "/v1/auth/invite", {}, account.token);
  assert.equal(invite.status, 200);
  const redeemed = await f.api("POST", "/v1/auth/redeem", { invite: invite.body.invite, device: { name: "Phone", platform: "ios" } });
  assert.equal(redeemed.status, 200);
  assert.notEqual(redeemed.body.token, account.token);
  const sessions = await f.api("GET", "/v1/sessions", undefined, account.token);
  assert.equal(sessions.body.sessions.length, 2);
  assert.equal((await f.api("DELETE", `/v1/sessions/${redeemed.body.sessionId}`, undefined, account.token)).status, 200);
  assert.equal((await f.api("GET", "/v1/me", undefined, redeemed.body.token)).status, 401);
  host.server.close();
});

test("worker delegated host-key writes require host proof and pin the first key", async () => {
  const f = fixture();
  const account = await signIn(f.api);
  const socket = await f.connectWs("/v1/relay/host");
  const hello = hostHello(account.token);
  hello.host = { ...hello.host, id: "h_edge0000001" };
  await f.cell.webSocketMessage(socket.server, JSON.stringify(hello));
  assert.equal(textMessages(socket.server).at(-1)?.t, "ready");
  const keyA = "A".repeat(88);
  const keyB = "B".repeat(88);
  const write = (body) => f.api("PUT", "/v1/trust/host-key", { hostId: "h_edge0000001", ...body }, account.token);
  assert.equal((await write({ publicKey: keyA })).status, 401);
  assert.equal((await write({ publicKey: keyA, hostKey: "wrong" })).status, 401);
  assert.equal((await write({ publicKey: keyA, hostKey })).status, 200);
  const conflict = await write({ publicKey: keyB, hostKey });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error, "host_key_conflict");
});

test("RelayCell accepts a desktop peer, forwards binary frames both ways, and closes channels", async () => {
  const f = fixture();
  const account = await signIn(f.api);
  const peerAccount = await signIn(f.api);
  const host = await onlineHost(f, account.token);
  const peer = await f.connectWs("/v1/relay/connect");
  await f.cell.webSocketMessage(peer.server, JSON.stringify({
    t: "auth",
    token: peerAccount.token,
    host: "h_edge01",
    peerRole: "desktop",
    peerDeviceId: "d_office",
    device: { name: "Office", platform: "linux", role: "desktop", deviceId: "d_office" },
  }));
  assert.equal(textMessages(peer.server).at(-1)?.t, "ready");
  const opened = textMessages(host.server).find((message) => message.t === "open");
  assert.equal(opened.peerRole, "desktop");
  assert.equal(opened.peerDeviceId, "d_office");

  await f.cell.webSocketMessage(peer.server, new Uint8Array([1, 2, 3]));
  const framed = host.server.sent.find((entry) => entry instanceof Uint8Array);
  assert.equal(new DataView(framed.buffer, framed.byteOffset, framed.byteLength).getUint32(0), opened.ch);
  assert.deepEqual([...framed.slice(4)], [1, 2, 3]);

  const back = new Uint8Array(7);
  new DataView(back.buffer).setUint32(0, opened.ch);
  back.set([9, 8, 7], 4);
  await f.cell.webSocketMessage(host.server, back);
  assert.deepEqual([...peer.server.sent.find((entry) => entry instanceof Uint8Array)], [9, 8, 7]);

  // Revoking the peer's sign-in closes the live channel through the hub → cell
  // notification, matching the Node server's revocation semantics.
  assert.equal((await f.api("DELETE", `/v1/sessions/${peerAccount.sessionId}`, undefined, account.token)).status, 200);
  assert.equal(peer.server.closed?.reason, "revoked");
  await f.cell.webSocketClose(peer.server, 1008, "revoked");
  assert.ok(textMessages(host.server).some((message) => message.t === "close" && message.ch === opened.ch));
});

test("WebCrypto APNs JWTs verify and push send enforces the encrypted APNs contract", async () => {
  const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const p8 = pair.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  const jwt = await signApnsJwt({ keyP8: p8, keyId: "KEY1234567", teamId: "TEAM123456" });
  const [head, claims, signature] = jwt.split(".");
  const publicKey = await crypto.subtle.importKey("spki", Buffer.from(pair.publicKey.export({ format: "der", type: "spki" })), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  assert.equal(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, publicKey, Buffer.from(signature, "base64url"), new TextEncoder().encode(`${head}.${claims}`)), true);
  assert.equal(JSON.parse(Buffer.from(claims, "base64url").toString()).iss, "TEAM123456");

  const f = fixture({
    APNS_KEY_P8: p8.replace(/\n/g, "\\n"),
    APNS_KEY_ID: "KEY1234567",
    APNS_TEAM_ID: "TEAM123456",
    APNS_BUNDLE_ID: "dev.pipi.app",
    APNS_DRY_RUN: "1",
  });
  const account = await signIn(f.api);
  await onlineHost(f, account.token);
  const pushToken = "c".repeat(64);
  const registration = await f.api("POST", "/v1/push/register", { deviceId: "iphone-main", platform: "ios", pushToken, bundleId: "dev.pipi.app", sandbox: true }, account.token);
  assert.equal(registration.status, 200);
  const ciphertext = "AQ" + "z".repeat(100);
  const sent = await f.api("POST", "/v1/push/send", { targetDeviceId: "iphone-main", hostId: "h_edge01", hostKey, encryptedPayload: ciphertext, collapseId: "s1", threadId: "s1", mutableContent: true });
  assert.equal(sent.status, 200);
  assert.equal(sent.body.dryRun, true);
  const bad = await f.api("POST", "/v1/push/send", { targetDeviceId: "iphone-main", hostId: "h_edge01", hostKey, encryptedPayload: "not+base64" });
  assert.equal(bad.status, 400);

  const unregister = await f.api("DELETE", "/v1/push/register/iphone-main", undefined, account.token);
  assert.equal(unregister.status, 200);
  const missing = await f.api("POST", "/v1/push/send", { targetDeviceId: "iphone-main", hostId: "h_edge01", hostKey, encryptedPayload: ciphertext });
  assert.equal(missing.status, 404);
});
