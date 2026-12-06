// The cloud's sign-ins end to end, in Node: listing them, ending one, and what
// happens to the connections it had open — plus the lifetime and the ceiling a
// sign-in lives under (`cloud/server.mjs`). The relaying of real traffic is
// `dev/remote.test.mjs`.
//
//   node --test dev/cloud-server.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { startCloudServer } from "./cloud-test-server.mjs";

const children = [];
after(() => {
  for (const child of children) child.kill();
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** The real server on a fresh port, its data in a temp folder, mailing codes to its log (`PIPI_CLOUD_TEST_CODE`). */
async function startCloud(env = {}) {
  const server = await startCloudServer({
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "pipi-cloud-")),
    env: { PIPI_CLOUD_TEST_CODE: "424242", ...env },
  });
  children.push(server.child);
  const base = server.base;
  const api = async (method, route, body, token) => {
    const response = await fetch(`${base}${route}`, {
      method,
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, body: await response.json() };
  };
  const signIn = async (email, name) => {
    assert.equal((await api("POST", "/v1/auth/start", { email })).status, 200);
    const verified = await api("POST", "/v1/auth/verify", { email, code: "424242", device: { name, platform: "test" } });
    assert.equal(verified.status, 200);
    return verified.body.token;
  };
  return { api, signIn, ws: server.ws };
}

/** A socket to `path` that sends `hello` and resolves with the first text answer. */
function wsHello(url, hello) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    socket.binaryType = "arraybuffer";
    socket.onopen = () => socket.send(JSON.stringify(hello));
    socket.onmessage = (event) => {
      if (typeof event.data !== "string") return;
      resolve({ socket, answer: JSON.parse(event.data) });
    };
    socket.onerror = () => reject(new Error(`could not connect to ${url}`));
    socket.onclose = () => reject(new Error("closed"));
  });
}

const closed = (socket) => new Promise((resolve) => (socket.onclose = resolve));

/** A stand-in for the host's secret: 43 base64url characters, like the real `host.key`. */
const keyOf = (name) => name.padEnd(43, "_");

test("sign-ins are listed, and ending one ends its token and its connections", async () => {
  const cloud = await startCloud();
  const desktop = await cloud.signIn("pip@example.com", "Test Mac");
  const phone = await cloud.signIn("pip@example.com", "Test Phone");
  const tablet = await cloud.signIn("pip@example.com", "Test Tablet");
  const stranger = await cloud.signIn("stranger@example.com", "Stranger");

  // The account sees its three sign-ins, its own first and marked; another account sees only itself.
  const sessions = (await cloud.api("GET", "/v1/sessions", undefined, phone)).body.sessions;
  assert.equal(sessions.length, 3);
  assert.equal(sessions[0].label, "Test Phone");
  assert.equal(sessions[0].current, true);
  assert.deepEqual(sessions.map((entry) => entry.label).sort(), ["Test Mac", "Test Phone", "Test Tablet"]);
  assert.equal(sessions.filter((entry) => entry.current).length, 1);
  assert.equal((await cloud.api("GET", "/v1/sessions", undefined, stranger)).body.sessions.length, 1);
  assert.equal((await cloud.api("GET", "/v1/sessions")).status, 401);

  // The computer holds its link to the relay; the phone a channel through it.
  const host = await wsHello(`${cloud.ws}/v1/host`, { t: "auth", token: desktop, host: { id: "h_testmac01", name: "Test Mac", platform: "macos", addresses: [], key: keyOf("mac") } });
  assert.equal(host.answer.t, "ready");
  const hostMessages = [];
  const hostGone = closed(host.socket);
  host.socket.onmessage = (event) => {
    if (typeof event.data === "string") hostMessages.push(JSON.parse(event.data));
  };
  const device = await wsHello(`${cloud.ws}/v1/connect`, { t: "auth", token: phone, host: "h_testmac01", device: { name: "Test Phone", platform: "ios" } });
  assert.equal(device.answer.t, "ready");
  const deviceGone = closed(device.socket);
  const opened = hostMessages.find((message) => message.t === "open");
  assert.equal(opened.account, "pip@example.com");

  // Ending the phone's sign-in (from another device of the account) kills its token and its channel at once.
  const phoneSession = sessions.find((entry) => entry.current);
  assert.equal((await cloud.api("DELETE", `/v1/sessions/${phoneSession.id}`, undefined, tablet)).status, 200);
  assert.equal((await cloud.api("GET", "/v1/me", undefined, phone)).status, 401);
  await deviceGone;
  while (!hostMessages.some((message) => message.t === "close" && message.ch === opened.ch)) await sleep(10);

  // What is not the account's own cannot be ended; a second delete is simply not there.
  assert.equal((await cloud.api("DELETE", `/v1/sessions/${phoneSession.id}`, undefined, stranger)).status, 404);
  assert.equal((await cloud.api("DELETE", `/v1/sessions/${phoneSession.id}`, undefined, tablet)).status, 404);

  // Ending the computer's sign-in drops its relay link, and its token no longer opens one.
  const desktopSession = (await cloud.api("GET", "/v1/sessions", undefined, tablet)).body.sessions.find((entry) => entry.label === "Test Mac");
  assert.equal((await cloud.api("DELETE", `/v1/sessions/${desktopSession.id}`, undefined, tablet)).status, 200);
  await hostGone;
  const refused = await wsHello(`${cloud.ws}/v1/host`, { t: "auth", token: desktop, host: { id: "h_again01", name: "Again", platform: "macos", addresses: [], key: keyOf("again") } }).then(
    (resolved) => resolved.answer,
    () => undefined,
  );
  assert.equal(refused?.code, "unauthorized");

  // Signing out is the same ending, asked for by the token itself.
  const again = await wsHello(`${cloud.ws}/v1/host`, { t: "auth", token: tablet, host: { id: "h_tablet01", name: "Tablet", platform: "test", addresses: [], key: keyOf("tablet") } });
  assert.equal(again.answer.t, "ready");
  const againGone = closed(again.socket);
  assert.equal((await cloud.api("POST", "/v1/auth/signout", {}, tablet)).status, 200);
  await againGone;
  assert.equal((await cloud.api("GET", "/v1/me", undefined, tablet)).status, 401);
});

test("a computer proves itself by the key it first showed", async () => {
  const cloud = await startCloud();
  const desktop = await cloud.signIn("pip@example.com", "Test Mac");
  const stranger = await cloud.signIn("stranger@example.com", "Stranger");
  const key = keyOf("mac");
  const hostOf = (token, id, extra = {}) => wsHello(`${cloud.ws}/v1/host`, { t: "auth", token, host: { id, name: "Computer", platform: "test", addresses: [], ...extra } });

  // A host from before keys is still let on: the name it takes simply stays unbound.
  const keyless = await hostOf(desktop, "h_keyless01");
  assert.equal(keyless.answer.t, "ready");
  keyless.socket.close();

  // The first hello that shows a key binds the name to it.
  const host = await hostOf(desktop, "h_testmac01", { key });
  assert.equal(host.answer.t, "ready");
  const hostMessages = [];
  host.socket.onmessage = (event) => {
    if (typeof event.data === "string") hostMessages.push(JSON.parse(event.data));
  };
  const hostGone = closed(host.socket);

  // The account's token with the name but not the key is refused — a wrong one or none —
  // and the real computer keeps its place through both.
  const impostor = await hostOf(desktop, "h_testmac01", { key: keyOf("impostor") });
  assert.equal(impostor.answer.code, "host_taken");
  const anonymous = await hostOf(desktop, "h_testmac01");
  assert.equal(anonymous.answer.code, "host_taken");
  const squatter = await hostOf(stranger, "h_testmac01", { key: keyOf("squatter") });
  assert.equal(squatter.answer.code, "host_taken");
  assert.equal(host.socket.readyState, WebSocket.OPEN);

  // And it still serves: a device's channel opens through the incumbent, not a pretender.
  const device = await wsHello(`${cloud.ws}/v1/connect`, { t: "auth", token: desktop, host: "h_testmac01", device: { name: "Test Phone", platform: "ios" } });
  assert.equal(device.answer.t, "ready");
  device.socket.close();
  while (!hostMessages.some((message) => message.t === "open")) await sleep(10);

  // The real computer again — the same key — takes its own place: its older link is let go.
  const again = await hostOf(desktop, "h_testmac01", { key });
  assert.equal(again.answer.t, "ready");
  await hostGone;
  again.socket.close();
});

test("a sign-in nothing uses ends on its own", async () => {
  const cloud = await startCloud({ PIPI_CLOUD_SESSION_TTL_MS: "400" });
  const token = await cloud.signIn("pip@example.com", "Test Phone");
  assert.equal((await cloud.api("GET", "/v1/me", undefined, token)).status, 200);
  await sleep(500);
  assert.equal((await cloud.api("GET", "/v1/me", undefined, token)).status, 401);
});

test("past the ceiling, the sign-in unused longest ends", async () => {
  const cloud = await startCloud({ PIPI_CLOUD_MAX_SESSIONS: "3" });
  const tokens = [];
  for (const name of ["One", "Two", "Three", "Four"]) tokens.push(await cloud.signIn("pip@example.com", name));
  const sessions = (await cloud.api("GET", "/v1/sessions", undefined, tokens[3])).body.sessions;
  assert.equal(sessions.length, 3);
  assert.deepEqual(sessions.map((entry) => entry.label).sort(), ["Four", "Three", "Two"]);
  assert.equal((await cloud.api("GET", "/v1/me", undefined, tokens[0])).status, 401);
});

test("healthz advertises authModes and secret auth issues revocable sessions", async () => {
  const emailOnly = await startCloud();
  const h1 = await emailOnly.api("GET", "/healthz");
  assert.equal(h1.status, 200);
  assert.deepEqual(h1.body.authModes, ["email"]);
  assert.equal((await emailOnly.api("POST", "/v1/auth/secret", { secret: "anything" })).status, 404);

  const secretCloud = await startCloud({
    PIPI_CLOUD_SECRET: "super-secret-passphrase-123",
    PIPI_CLOUD_SECRET_ACCOUNT: "me@selfhost.local",
  });
  const h2 = await secretCloud.api("GET", "/healthz");
  assert.deepEqual(h2.body.authModes, ["secret", "email"]);

  const wrong = await secretCloud.api("POST", "/v1/auth/secret", { secret: "nope" });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.body.error, "wrong_secret");

  const ok = await secretCloud.api("POST", "/v1/auth/secret", {
    secret: "super-secret-passphrase-123",
    device: { name: "Home Mac", platform: "macos" },
  });
  assert.equal(ok.status, 200);
  assert.ok(ok.body.token);
  assert.ok(ok.body.sessionId);
  assert.equal(ok.body.email, "me@selfhost.local");

  const me = await secretCloud.api("GET", "/v1/me", undefined, ok.body.token);
  assert.equal(me.status, 200);
  assert.equal(me.body.account.email, "me@selfhost.local");

  assert.equal((await secretCloud.api("DELETE", `/v1/sessions/${ok.body.sessionId}`, undefined, ok.body.token)).status, 200);
  assert.equal((await secretCloud.api("GET", "/v1/me", undefined, ok.body.token)).status, 401);
});

test("single-use relay invites mint independent device sessions and expire cleanly", async () => {
  const cloud = await startCloud({ PIPI_CLOUD_INVITE_TTL_MS: "250" });
  const desktop = await cloud.signIn("owner@example.com", "Desktop");

  assert.equal((await cloud.api("POST", "/v1/auth/invite")).status, 401);
  const minted = await cloud.api("POST", "/v1/auth/invite", {}, desktop);
  assert.equal(minted.status, 200);
  assert.ok(minted.body.invite);
  assert.ok(minted.body.expiresAt > Date.now());

  // First redeem succeeds and creates a separate session on the same account.
  const redeemed = await cloud.api("POST", "/v1/auth/redeem", {
    invite: minted.body.invite,
    device: { name: "iPhone", platform: "ios" },
  });
  assert.equal(redeemed.status, 200);
  assert.ok(redeemed.body.token);
  assert.ok(redeemed.body.sessionId);
  assert.equal(redeemed.body.email, "owner@example.com");
  assert.notEqual(redeemed.body.token, desktop);

  // Single-use: a second redeem fails.
  const replay = await cloud.api("POST", "/v1/auth/redeem", { invite: minted.body.invite });
  assert.equal(replay.status, 400);
  assert.equal(replay.body.error, "invalid_invite");

  // Revoking the phone's redeemed session leaves desktop intact.
  assert.equal((await cloud.api("DELETE", `/v1/sessions/${redeemed.body.sessionId}`, undefined, desktop)).status, 200);
  assert.equal((await cloud.api("GET", "/v1/me", undefined, redeemed.body.token)).status, 401);
  assert.equal((await cloud.api("GET", "/v1/me", undefined, desktop)).status, 200);

  // An invite that expires before use is refused.
  const expiring = await cloud.api("POST", "/v1/auth/invite", {}, desktop);
  await sleep(300);
  const late = await cloud.api("POST", "/v1/auth/redeem", { invite: expiring.body.invite });
  assert.equal(late.status, 400);
  assert.equal(late.body.error, "invalid_invite");
});

test("host registration accepts up to 16 long Tailscale and HTTPS endpoints", async () => {
  const cloud = await startCloud();
  const desktop = await cloud.signIn("owner@example.com", "Desktop");
  const longHttps = `https://${"a".repeat(60)}.tail12345.ts.net:8443`;
  const addrs = Array.from({ length: 18 }, (_, i) => (i === 0 ? longHttps : `192.168.1.${i + 1}:47600`));
  const host = await wsHello(`${cloud.ws}/v1/host`, {
    t: "auth",
    token: desktop,
    host: { id: "h_longaddr01", name: "Mac", platform: "darwin", addresses: addrs, key: keyOf("long") },
  });
  assert.equal(host.answer.t, "ready");
  const hosts = (await cloud.api("GET", "/v1/hosts", undefined, desktop)).body.hosts;
  assert.equal(hosts[0].addresses.length, 16);
  assert.equal(hosts[0].addresses[0], longHttps);
  host.socket.close();
});

test("multi-region endpoints, AASA, and the pairing landing page are served", async () => {
  const cloud = await startCloud({
    PIPI_REGION: "hk",
    PIPI_CLOUD_VERSION: "9.9-test",
    PIPI_PUBLIC_URL: "https://relay-hk.example.com",
    PIPI_RELAY_PEERS: "edge=https://edge.example.com,eu=relay-eu.example.com",
    PIPI_APPLE_APP_IDS: "ABCDE12345.dev.pipi.app",
  });
  const endpoints = await cloud.api("GET", "/v1/endpoints");
  assert.equal(endpoints.status, 200);
  assert.equal(endpoints.body.region, "hk");
  assert.equal(endpoints.body.version, "9.9-test");
  assert.deepEqual(endpoints.body.capabilities, ["relay", "mesh", "push-apns", "aasa"]);
  assert.equal(endpoints.body.endpoints[0].url, "https://relay-hk.example.com");
  assert.ok(endpoints.body.endpoints.some((entry) => entry.region === "edge" && entry.url === "https://edge.example.com"));
  const health = await cloud.api("GET", "/healthz");
  assert.equal(health.body.push.configured, false);

  const aasaResponse = await fetch(`${cloud.ws.replace(/^ws/, "http")}/.well-known/apple-app-site-association`);
  assert.equal(aasaResponse.status, 200);
  const aasa = await aasaResponse.json();
  assert.deepEqual(aasa.applinks.details[0].appIDs, ["ABCDE12345.dev.pipi.app"]);
  assert.ok(aasa.applinks.details[0].paths.includes("/pair/*"));
  assert.equal(aasaResponse.headers.get("x-pipi-aasa-configured"), "true");

  const pair = await fetch(`${cloud.ws.replace(/^ws/, "http")}/pair?v=2&id=h_x&n=Mac&c=123456`);
  assert.equal(pair.status, 200);
  const html = await pair.text();
  assert.match(html, /pipi:\/\/pair\?v=2/);
  assert.match(html, /Open in pipi/);
});

test("a same-account desktop daemon can be a peer client and traffic flows both ways", async () => {
  const cloud = await startCloud();
  const desktop = await cloud.signIn("owner@example.com", "Studio Mac");
  const peerToken = await cloud.signIn("owner@example.com", "Office Linux");
  const hostKey = keyOf("studio-host");
  const host = await wsHello(`${cloud.ws}/v1/relay/host`, {
    t: "auth",
    token: desktop,
    host: { id: "h_studio01", name: "Studio", platform: "macos", role: "desktop", capabilities: ["sessions"], addresses: [], key: hostKey },
  });
  assert.equal(host.answer.t, "ready");
  const hostText = [];
  const hostBinary = [];
  host.socket.onmessage = (event) => {
    if (typeof event.data === "string") hostText.push(JSON.parse(event.data));
    else hostBinary.push(new Uint8Array(event.data));
  };

  const peer = await wsHello(`${cloud.ws}/v1/relay/connect`, {
    t: "auth",
    token: peerToken,
    host: "h_studio01",
    peerRole: "desktop",
    peerDeviceId: "d_office_linux",
    device: { name: "Office Linux", platform: "linux", role: "desktop", deviceId: "d_office_linux" },
  });
  assert.equal(peer.answer.t, "ready");
  while (!hostText.some((message) => message.t === "open")) await sleep(10);
  const opened = hostText.find((message) => message.t === "open");
  assert.equal(opened.peerRole, "desktop");
  assert.equal(opened.peerDeviceId, "d_office_linux");
  assert.equal(opened.device.role, "desktop");

  const binaryEvent = (socket) => new Promise((resolve) => {
    const old = socket.onmessage;
    socket.onmessage = (event) => {
      if (typeof event.data !== "string") resolve(new Uint8Array(event.data));
      else old?.(event);
    };
  });
  // Peer → host: relay prepends the 4-byte channel number.
  const peerFrame = binaryEvent(host.socket);
  peer.socket.send(new Uint8Array([1, 2, 3, 4]));
  const atHost = await peerFrame;
  assert.equal(new DataView(atHost.buffer, atHost.byteOffset, atHost.byteLength).getUint32(0), opened.ch);
  assert.deepEqual([...atHost.slice(4)], [1, 2, 3, 4]);
  // Host → peer: host includes the channel prefix and the peer sees only the payload.
  const back = new Uint8Array(8);
  new DataView(back.buffer).setUint32(0, opened.ch);
  back.set([9, 8, 7, 6], 4);
  const peerFrameBack = binaryEvent(peer.socket);
  host.socket.send(back);
  assert.deepEqual([...(await peerFrameBack)], [9, 8, 7, 6]);

  peer.socket.close();
  host.socket.close();
});

test("APNs JWTs verify, dry-run sends the encrypted contract, and 410 removes the registration", async () => {
  const { generateKeyPairSync, verify } = await import("node:crypto");
  const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const p8 = pair.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  const { signApnsJwt, createApnsPusher } = await import("../cloud/apns.mjs");
  const jwt = signApnsJwt({ keyP8: p8, keyId: "KEY1234567", teamId: "TEAM123456" });
  const [head, claims, signature] = jwt.split(".");
  assert.equal(JSON.parse(Buffer.from(head, "base64url").toString()).alg, "ES256");
  assert.equal(JSON.parse(Buffer.from(head, "base64url").toString()).kid, "KEY1234567");
  assert.equal(JSON.parse(Buffer.from(claims, "base64url").toString()).iss, "TEAM123456");
  assert.equal(verify("sha256", Buffer.from(`${head}.${claims}`), { key: pair.publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url")), true);

  const unit = createApnsPusher({ keyP8: p8, keyId: "KEY1234567", teamId: "TEAM123456", bundleId: "dev.pipi.app", dryRun: true });
  const pushed = await unit.send({ token: "a".repeat(64), payload: JSON.stringify({ aps: { alert: { title: "pipi", body: "New activity" } } }), collapseId: "c1", priority: 10 });
  assert.equal(pushed.status, 200);
  assert.equal(unit.requests[0].headers["apns-topic"], "dev.pipi.app");
  assert.equal(unit.requests[0].headers["apns-push-type"], "alert");
  assert.equal(unit.requests[0].headers["apns-collapse-id"], "c1");
  assert.equal(unit.requests[0].headers["apns-priority"], "10");

  const cloud = await startCloud({
    APNS_KEY_P8: p8.replace(/\n/g, "\\n"),
    APNS_KEY_ID: "KEY1234567",
    APNS_TEAM_ID: "TEAM123456",
    APNS_BUNDLE_ID: "dev.pipi.app",
    APNS_DRY_RUN: "1",
  });
  const phone = await cloud.signIn("owner@example.com", "Phone");
  const desktop = await cloud.signIn("owner@example.com", "Studio Mac");
  const hostKey = keyOf("push-host");
  const host = await wsHello(`${cloud.ws}/v1/host`, {
    t: "auth",
    token: desktop,
    host: { id: "h_push01", name: "Push Mac", platform: "macos", role: "headless", capabilities: ["push"], addresses: [], key: hostKey },
  });
  assert.equal(host.answer.t, "ready");
  const pushToken = "b".repeat(64);
  const registered = await cloud.api("POST", "/v1/push/register", { deviceId: "iphone-main", platform: "ios", pushToken, bundleId: "dev.pipi.app", sandbox: true, hostIds: ["h_push01"] }, phone);
  assert.equal(registered.status, 200);
  assert.equal(registered.body.registration.deviceId, "iphone-main");
  assert.equal(registered.body.registration.pushToken, undefined);

  const ciphertext = "AQ" + "x".repeat(100);
  const sent = await cloud.api("POST", "/v1/push/send", {
    targetDeviceId: "iphone-main",
    hostId: "h_push01",
    hostKey,
    collapseId: "session-1",
    threadId: "session-1",
    priority: 10,
    badge: 2,
    encryptedPayload: ciphertext,
    mutableContent: true,
  });
  assert.equal(sent.status, 200);
  assert.equal(sent.body.ok, true);
  assert.equal(sent.body.dryRun, true);

  host.socket.close();
  const dead = await startCloud({
    APNS_KEY_P8: p8.replace(/\n/g, "\\n"),
    APNS_KEY_ID: "KEY1234567",
    APNS_TEAM_ID: "TEAM123456",
    APNS_BUNDLE_ID: "dev.pipi.app",
    APNS_DRY_RUN: "1",
    APNS_DRY_RUN_STATUS: "410",
  });
  const phone2 = await dead.signIn("owner@example.com", "Phone");
  const desktop2 = await dead.signIn("owner@example.com", "Studio Mac");
  const host2 = await wsHello(`${dead.ws}/v1/host`, {
    t: "auth",
    token: desktop2,
    host: { id: "h_push02", name: "Push Mac", platform: "macos", addresses: [], key: hostKey },
  });
  assert.equal(host2.answer.t, "ready");
  await dead.api("POST", "/v1/push/register", { deviceId: "iphone-main", platform: "ios", pushToken, bundleId: "dev.pipi.app" }, phone2);
  const gone = await dead.api("POST", "/v1/push/send", { targetDeviceId: "iphone-main", hostId: "h_push02", hostKey, encryptedPayload: ciphertext });
  assert.equal(gone.status, 410);
  assert.equal(gone.body.error, "push_unregistered");
  const again = await dead.api("POST", "/v1/push/send", { targetDeviceId: "iphone-main", hostId: "h_push02", hostKey, encryptedPayload: ciphertext });
  assert.equal(again.status, 404);
  host2.socket.close();
});
