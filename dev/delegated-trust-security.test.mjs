// Strike-2 delegated-trust/pairing adversarial regression tests:
// relay host-key proof and pinning, anchor-host signing authority, trust-root
// continuity, delegated grant fail-closed role/scope, and relay-token handling.
//
//   node --test dev/delegated-trust-security.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildPairingLink,
  createDeviceGrant,
  createHostCertificate,
  createTrustAnchor,
  generateSigningKeyPair,
  parsePairingLink,
  signCertificate,
  validateDeviceGrant,
} from "../sidecar/remote-protocol.mjs";
import { startCloudServer } from "./cloud-test-server.mjs";
import { freePort } from "./test-net.mjs";
import { pairPeer } from "../sidecar/mesh-client.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const children = [];
const servers = [];
after(() => {
  for (const child of children) child.kill();
  for (const server of servers) server.close();
});
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const CODE = "TESTC0DE2345";

async function waitFor(check, label, timeoutMs = 10_000) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeoutMs) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await sleep(60);
  }
  throw new Error(`timed out waiting for ${label}${last ? `: ${last.message}` : ""}`);
}

function jsonLines(child) {
  const seen = [];
  const waiting = [];
  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    for (let end = buffer.indexOf("\n"); end !== -1; end = buffer.indexOf("\n")) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      const at = waiting.findIndex((waiter) => waiter.match(event));
      if (at >= 0) waiting.splice(at, 1)[0].resolve(event);
      else seen.push(event);
    }
  });
  return {
    send: (command) => child.stdin.write(`${JSON.stringify(command)}\n`),
    next(type, where = () => true, ms = 8_000) {
      const match = (event) => event.type === type && where(event);
      const at = seen.findIndex(match);
      if (at >= 0) return Promise.resolve(seen.splice(at, 1)[0]);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no ${type} event`)), ms);
        waiting.push({ match, resolve: (event) => (clearTimeout(timer), resolve(event)) });
      });
    },
  };
}

async function startCloud(dataDir) {
  const server = await startCloudServer({
    dataDir,
    env: { PIPI_CLOUD_SECRET: "trust-security-secret" },
  });
  children.push(server.child);
  const base = server.base;
  const response = await fetch(`${base}/v1/auth/secret`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ secret: "trust-security-secret", device: { name: "Trust security test", platform: "linux" } }),
  });
  assert.equal(response.ok, true, "secret sign-in succeeds");
  const body = await response.json();
  return { base, token: body.token, account: body.account, dataDir };
}

async function startHost(name, cloudBase, cloudToken = "fake-token") {
  const port = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `pipi-trustsec-${name}-`));
  const child = spawn(process.execPath, [path.join(root, "sidecar/remote-host.mjs"), JSON.stringify({ dataDir, port, name })], {
    env: {
      ...process.env,
      PIPI_MOBILE_BETA: "1",
      PIPI_REMOTE_TEST_CODE: CODE,
      PIPI_REMOTE_TEST_AGENT: path.join(root, "dev/fake-rpc-agent.mjs"),
      PIPI_TRUST_SYNC_MS: "200",
      PIPI_MESH_RETRY_MS: "100",
      PIPI_MESH_RETRY_CAP_MS: "500",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  children.push(child);
  const io = jsonLines(child);
  const ready = await io.next("ready");
  io.send({ type: "configure", cloud: { url: cloudBase, token: cloudToken } });
  return { ...io, child, dataDir, port: ready.port, hostId: ready.hostId, name };
}

function hostState(host) {
  return JSON.parse(fs.readFileSync(path.join(host.dataDir, "remote", "host.json"), "utf8"));
}

async function putTrustHostKey(cloud, body) {
  const response = await fetch(`${cloud.base}/v1/trust/host-key`, {
    method: "PUT",
    headers: { "content-type": "application/json", authorization: `Bearer ${cloud.token}` },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}

function registerCloudHost(cloud, host) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`${cloud.base.replace(/^http/i, "ws")}/v1/host`);
    socket.onopen = () => socket.send(JSON.stringify({ t: "auth", token: cloud.token, host }));
    socket.onmessage = (event) => {
      if (typeof event.data !== "string") return;
      const message = JSON.parse(event.data);
      if (message.t === "ready") {
        socket.close();
        resolve();
      } else if (message.t === "error") reject(new Error(message.code || "relay refused host"));
    };
    socket.onerror = () => reject(new Error("host socket failed"));
  });
}

async function startTrustRelay() {
  const state = {
    account: { id: "a_trustsec", email: "owner@trust.test" },
    anchor: undefined,
    hosts: {},
    devices: {},
  };
  const hostKeyPuts = [];
  const certificatePuts = [];
  const server = http.createServer((req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(body));
    };
    if (req.method === "GET" && req.url === "/v1/me") return send(200, { account: state.account, hosts: [] });
    if (req.method === "GET" && req.url === "/v1/trust/directory") {
      return send(200, { anchor: state.anchor, hosts: Object.values(state.hosts), devices: Object.values(state.devices) });
    }
    if (req.method !== "PUT") return send(404, { error: "not_found" });
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : {};
      if (req.url === "/v1/trust/host-key") {
        hostKeyPuts.push(body);
        state.hosts[body.hostId] = {
          ...(state.hosts[body.hostId] || {}),
          hostId: body.hostId,
          publicKey: body.publicKey,
          name: body.name,
          platform: body.platform,
          role: body.role,
          updatedAt: Date.now(),
        };
        return send(200, { ok: true, host: state.hosts[body.hostId] });
      }
      if (req.url === "/v1/trust/anchor") {
        const candidate = body.anchor;
        const created = !state.anchor;
        if (!state.anchor) state.anchor = candidate;
        const conflict = state.anchor?.anchorId !== candidate?.anchorId || state.anchor?.publicKey !== candidate?.publicKey;
        return send(200, { ok: true, created, conflict, anchor: state.anchor });
      }
      if (req.url === "/v1/trust/host-cert") {
        const certificate = body.certificate;
        certificatePuts.push(certificate);
        state.hosts[certificate.hostId] = { ...(state.hosts[certificate.hostId] || {}), hostId: certificate.hostId, publicKey: certificate.hostPublicKey, certificate };
        return send(200, { ok: true, host: state.hosts[certificate.hostId] });
      }
      if (req.url === "/v1/trust/device") {
        state.devices[body.grant.deviceId] = { deviceId: body.grant.deviceId, grant: body.grant };
        return send(200, { ok: true, device: state.devices[body.grant.deviceId] });
      }
      send(404, { error: "not_found" });
    });
  });
  servers.push(server);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return { base: `http://127.0.0.1:${port}`, state, hostKeyPuts, certificatePuts, server };
}

test("the relay requires host-key proof and pins a host's first delegated public key", async () => {
  const cloud = await startCloud(fs.mkdtempSync(path.join(os.tmpdir(), "pipi-trustsec-cloud-")));
  const hostId = "h_pinned01";
  const hostSecret = "pinned-host-secret_0123456789abcdef";
  await registerCloudHost(cloud, { id: hostId, key: hostSecret, name: "Pinned Host", platform: "linux", role: "headless", addresses: [] });
  const first = await generateSigningKeyPair();
  const replacement = await generateSigningKeyPair();

  assert.equal((await putTrustHostKey(cloud, { hostId, publicKey: first.publicKey, name: "Pinned Host", platform: "linux", role: "headless" })).status, 401);
  assert.equal((await putTrustHostKey(cloud, { hostId, publicKey: first.publicKey, hostKey: "wrong", name: "Pinned Host", platform: "linux", role: "headless" })).status, 401);
  assert.equal(
    (await putTrustHostKey(cloud, { hostId, publicKey: first.publicKey, hostKey: hostSecret, name: "Pinned Host", platform: "linux", role: "headless" })).status,
    200,
  );
  const conflict = await putTrustHostKey(cloud, { hostId, publicKey: replacement.publicKey, hostKey: hostSecret, name: "Pinned Host", platform: "linux", role: "headless" });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error, "host_key_conflict");
});

test("an anchor host signs only pinned host keys and refuses a trust-root continuity break", async () => {
  const relay = await startTrustRelay();
  const host = await startHost("Anchor", relay.base);
  const enrolled = await waitFor(() => {
    const trust = hostState(host).trust;
    return trust?.anchor && trust.hostCertificate && trust.anchorPrivateKey ? trust : undefined;
  }, "self-certified trust anchor");
  const originalAnchorId = enrolled.anchor.anchorId;

  const rogueKeys = await generateSigningKeyPair();
  relay.state.hosts.h_rogue0001 = {
    hostId: "h_rogue0001",
    publicKey: rogueKeys.publicKey,
    name: "Rogue",
    platform: "linux",
    role: "headless",
    updatedAt: Date.now(),
  };
  await sleep(750);
  assert.equal(relay.certificatePuts.some((certificate) => certificate?.hostId === "h_rogue0001"), false, "relay directory must not be able to solicit a blind host certificate");

  // Even after refusing to sign strangers, the host keeps publishing only its own
  // pinned key with the host-local proof the relay requires.
  assert.ok(relay.hostKeyPuts.some((body) => body.hostId === host.hostId && body.hostKey === hostState(host).hostKey), "host-key publication carries the host proof");

  const attackerRoot = await generateSigningKeyPair();
  relay.state.anchor = await createTrustAnchor({
    account: "a_trustsec",
    hostId: "h_attacker01",
    hostName: "Attacker",
    publicKey: attackerRoot.publicKey,
    privateKey: attackerRoot.privateKey,
  });
  await sleep(750);
  const after = hostState(host).trust;
  assert.equal(after.anchor?.anchorId, originalAnchorId, "a relay-supplied root must never replace the enrolled anchor");
  assert.equal(after.anchor?.publicKey, enrolled.anchor.publicKey);
  assert.equal(after.anchorPrivateKey, enrolled.anchorPrivateKey, "the local anchor signer is not deleted by a directory conflict");
}, { timeout: 20_000 });

test("delegated grants fail closed on unknown scope and role", async () => {
  const account = "a_grantsec";
  const rootPair = await generateSigningKeyPair();
  const anchor = await createTrustAnchor({ account, hostId: "h_root0001", hostName: "Root", publicKey: rootPair.publicKey, privateKey: rootPair.privateKey });
  const hostPair = await generateSigningKeyPair();
  const hostCertificate = await createHostCertificate({
    account,
    anchor,
    hostId: "h_root0001",
    hostName: "Root",
    platform: "linux",
    role: "headless",
    hostPublicKey: hostPair.publicKey,
    anchorPrivateKey: rootPair.privateKey,
  });
  const devicePair = await generateSigningKeyPair();
  const grant = await createDeviceGrant({
    account,
    anchor,
    hostCertificate,
    hostPrivateKey: hostPair.privateKey,
    deviceId: "d_grantsec1",
    deviceName: "Phone",
    platform: "ios",
    role: "mobile",
    devicePublicKey: devicePair.publicKey,
    scope: "read-only",
  });
  assert.equal(await validateDeviceGrant(grant, anchor, { account, deviceId: grant.deviceId }), true);
  const resign = (changes) => signCertificate({ ...grant, ...changes }, hostPair.privateKey);
  assert.equal(await validateDeviceGrant(await resign({ scope: "admin" }), anchor, { account, deviceId: grant.deviceId }), false);
  assert.equal(await validateDeviceGrant(await resign({ role: "root" }), anchor, { account, deviceId: grant.deviceId }), false);
});

test("pairing relay fields are URL-constrained, and an unredeemed invite is never persisted before pairing succeeds", async () => {
  const good = buildPairingLink({ hostId: "h_linksec1", name: "Mac", addresses: [], code: "7K2Q9XM4TB1R", relay: "https://relay.example.com" });
  assert.equal(parsePairingLink(good)?.relay, "https://relay.example.com");
  for (const relay of ["https://user:pass@relay.example.com", "https://relay.example.com/?token=1", "https://relay.example.com/#fragment", "javascript:alert(1)", "http://relay.example.com"]) {
    const crafted = good.replace(encodeURIComponent("https://relay.example.com"), encodeURIComponent(relay));
    assert.equal(parsePairingLink(crafted), undefined, relay);
  }

  const cloud = await startCloud(fs.mkdtempSync(path.join(os.tmpdir(), "pipi-pairsec-cloud-")));
  const inviteResponse = await fetch(`${cloud.base}/v1/auth/invite`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${cloud.token}` },
    body: "{}",
  });
  assert.equal(inviteResponse.ok, true);
  const invite = (await inviteResponse.json()).invite;
  const link = buildPairingLink({ hostId: "h_missing01", name: "Missing", addresses: [], code: "7K2Q9XM4TB1R", relay: cloud.base, relayInvite: invite });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-pairsec-mesh-"));
  await assert.rejects(pairPeer({ dataDir, input: link, role: "headless", name: "Pair Security" }));
  assert.equal(fs.existsSync(path.join(dataDir, "remote", "mesh-cloud.json")), false, "the relay account is durable only after the host pairing handshake succeeds");
}, { timeout: 20_000 });
