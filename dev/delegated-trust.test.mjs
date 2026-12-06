// Delegated device trust acceptance: one manually paired phone uses a signed
// account trust chain to enroll on a second same-account host without an
// approval prompt; host-local scopes and revocation tombstones remain decisive;
// the relay stores public certificates only; same-account computers auto-mesh.
//
//   node --test dev/delegated-trust.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  clientConnect,
  createPacketQueue,
  generateSigningKeyPair,
  meshDelegatedDeviceId,
  validateDelegatedChain,
} from "../sidecar/remote-protocol.mjs";
import { pairPeer } from "../sidecar/mesh-client.mjs";
import { startCloudServer } from "./cloud-test-server.mjs";
import { freePort } from "./test-net.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const children = [];
after(() => {
  for (const child of children) child.kill();
});
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const CODE = "TESTC0DE2345";

async function waitFor(check, label, timeoutMs = 12_000) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeoutMs) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await sleep(80);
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
    next(type, ms = 8_000) {
      const match = (event) => event.type === type;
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
    env: { PIPI_CLOUD_SECRET: "stage4a-secret" },
  });
  children.push(server.child);
  const base = server.base;
  const response = await fetch(`${base}/v1/auth/secret`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ secret: "stage4a-secret", device: { name: "Stage 4A test", platform: "linux" } }),
  });
  assert.equal(response.ok, true, "secret sign-in succeeds");
  const body = await response.json();
  return { base, token: body.token, account: body.account, dataDir };
}

async function startHost(name, cloud) {
  const port = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `pipi-delegated-${name}-`));
  const child = spawn(process.execPath, [path.join(root, "sidecar/remote-host.mjs"), JSON.stringify({ dataDir, port, name })], {
    env: {
      ...process.env,
      PIPI_MOBILE_BETA: "1",
      PIPI_REMOTE_TEST_CODE: CODE,
      PIPI_REMOTE_TEST_AGENT: path.join(root, "dev/fake-rpc-agent.mjs"),
      PIPI_TRUST_SYNC_MS: "250",
      PIPI_MESH_RETRY_MS: "100",
      PIPI_MESH_RETRY_CAP_MS: "600",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  children.push(child);
  const io = jsonLines(child);
  const ready = await io.next("ready");
  io.send({ type: "configure", cloud: { url: cloud.base, token: cloud.token } });
  return { ...io, child, dataDir, port: ready.port, hostId: ready.hostId, name };
}

function hostState(host) {
  return JSON.parse(fs.readFileSync(path.join(host.dataDir, "remote", "host.json"), "utf8"));
}

function wsPipe(url) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    socket.binaryType = "arraybuffer";
    const queue = createPacketQueue();
    const pipe = { read: () => queue.read(), write: (packet) => socket.send(packet), close: () => socket.close() };
    socket.onopen = () => resolve(pipe);
    socket.onmessage = (event) => queue.push(typeof event.data === "string" ? event.data : new Uint8Array(event.data));
    socket.onclose = () => queue.end();
    socket.onerror = () => reject(new Error(`could not connect to ${url}`));
  });
}

async function trustDirectory(cloud) {
  const response = await fetch(`${cloud.base}/v1/trust/directory`, { headers: { authorization: `Bearer ${cloud.token}` } });
  assert.equal(response.ok, true);
  return response.json();
}

test("delegated device trust enrolls pair-approved same-account hosts, honors scope/revocation, keeps relay keyless, and auto-meshes computers", async () => {
  const cloudDir = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-delegated-cloud-"));
  const cloud = await startCloud(cloudDir);
  const primary = await startHost("Primary", cloud);

  // The first enrolled host becomes the account trust anchor and certifies itself.
  await waitFor(() => {
    const trust = hostState(primary).trust;
    return trust?.anchor && trust.hostCertificate && trust.hostKeyPair?.privateKey ? trust : undefined;
  }, "primary trust anchor");

  const secondary = await startHost("Secondary", cloud);

  // First enrollment of another computer is explicit: one local mesh pairing pins
  // the secondary's delegated host key on the anchor. After that approval the
  // certificate and mesh discovery are automatic; a relay/account token alone is not.
  await waitFor(() => hostState(secondary).trust?.hostKeyPair?.publicKey, "secondary delegated key");
  primary.send({ type: "pairing_start", allowComputerRole: true });
  await primary.next("pairing");
  await pairPeer({ dataDir: secondary.dataDir, input: "", address: `127.0.0.1:${primary.port}`, code: CODE, role: "headless", name: "Secondary" });

  const directory = await waitFor(async () => {
    const current = await trustDirectory(cloud);
    const hosts = new Map(current.hosts.map((entry) => [entry.hostId, entry]));
    const devices = new Map(current.devices.map((entry) => [entry.deviceId, entry]));
    return hosts.get(primary.hostId)?.certificate &&
      hosts.get(secondary.hostId)?.certificate &&
      devices.get(meshDelegatedDeviceId(primary.hostId)) &&
      devices.get(meshDelegatedDeviceId(secondary.hostId))
      ? current
      : undefined;
  }, "signed host certificates and mesh device grants");

  // Manual first pairing on the trusted primary issues a signed device grant to the phone.
  primary.send({ type: "pairing_start" });
  await primary.next("pairing");
  const phoneIdentity = await generateSigningKeyPair();
  let paired;
  const first = await clientConnect(await wsPipe(`ws://127.0.0.1:${primary.port}/v1/link`), {
    auth: { kind: "pair", code: CODE },
    intro: { name: "Stage4A iPhone", platform: "ios", role: "mobile", delegatedPublicKey: phoneIdentity.publicKey },
    onPaired: (credentials) => (paired = credentials),
  });
  first.channel.close();
  assert.ok(paired?.delegation?.grant, "primary pairing carries a delegated device grant");
  assert.equal(paired.delegation.grant.devicePublicKey, phoneIdentity.publicKey);
  assert.equal(paired.delegation.grant.deviceId, paired.deviceId);
  assert.equal(
    await validateDelegatedChain({
      grant: paired.delegation.grant,
      hostCertificate: paired.delegation.hostCertificate,
      anchor: paired.delegation.anchor,
      account: paired.delegation.account,
      hostId: primary.hostId,
      deviceId: paired.deviceId,
    }),
    true,
  );

  // The target host must first adopt its own signed enrollment certificate locally.
  await waitFor(() => hostState(secondary).trust?.hostCertificate, "secondary local host certificate");

  // The same phone enrolls on the second host by certificate chain and transcript
  // signatures only: no pairing code, no approval prompt, no manual click.
  const secondaryCert = directory.hosts.find((entry) => entry.hostId === secondary.hostId).certificate;
  let delegatedPaired;
  const delegated = await clientConnect(await wsPipe(`ws://127.0.0.1:${secondary.port}/v1/link`), {
    auth: {
      kind: "delegated",
      deviceId: paired.deviceId,
      devicePrivateKey: phoneIdentity.privateKey,
      account: paired.delegation.account,
      hostId: secondary.hostId,
      anchor: paired.delegation.anchor,
      hostCertificate: secondaryCert,
      grant: paired.delegation.grant,
    },
    intro: { name: "Stage4A iPhone", platform: "ios", role: "mobile", delegatedPublicKey: phoneIdentity.publicKey },
    onPaired: (credentials) => (delegatedPaired = credentials),
  });
  delegated.channel.close();
  assert.equal(delegatedPaired.deviceId, paired.deviceId, "the stable delegated device id is reused across hosts");
  assert.notEqual(delegatedPaired.deviceKey, paired.deviceKey, "each host still issues its own E2EE device key");

  // Scope is host-owned and independent: secondary can be read-only while primary remains full-control.
  secondary.send({ type: "set_device_scope", deviceId: paired.deviceId, scope: "read-only" });
  await waitFor(() => hostState(secondary).devices.find((device) => device.id === paired.deviceId)?.scope === "read-only", "secondary read-only scope");
  assert.equal(hostState(primary).devices.find((device) => device.id === paired.deviceId)?.scope, "full-control");

  // A revocation tombstone on the target host is terminal for delegated enrollment:
  // the same otherwise-valid certificate chain must never silently resurrect it.
  secondary.send({ type: "revoke", deviceId: paired.deviceId });
  await waitFor(() => hostState(secondary).revoked?.[paired.deviceId], "secondary revocation tombstone");
  await assert.rejects(
    clientConnect(await wsPipe(`ws://127.0.0.1:${secondary.port}/v1/link`), {
      auth: {
        kind: "delegated",
        deviceId: paired.deviceId,
        devicePrivateKey: phoneIdentity.privateKey,
        account: paired.delegation.account,
        hostId: secondary.hostId,
        anchor: paired.delegation.anchor,
        hostCertificate: secondaryCert,
        grant: paired.delegation.grant,
      },
      intro: { name: "Stage4A iPhone", platform: "ios", role: "mobile", delegatedPublicKey: phoneIdentity.publicKey },
    }),
    (error) => error?.code === "revoked",
  );

  // Same-account desktop/headless hosts discover one another through the trust
  // directory and write ordinary mesh peers without any manual `pipi pair`.
  await waitFor(() => {
    for (const host of [primary, secondary]) {
      const file = path.join(host.dataDir, "remote", "peers.json");
      if (!fs.existsSync(file)) return false;
      const peers = JSON.parse(fs.readFileSync(file, "utf8")).peers ?? [];
      const other = host === primary ? secondary : primary;
      if (!peers.some((peer) => peer.id === other.hostId && peer.deviceId === meshDelegatedDeviceId(host.hostId))) return false;
    }
    return true;
  }, "delegated mesh peers", 15_000);

  // The relay directory carries public keys/signatures/metadata only: neither the
  // phone's signing secret nor either host's signing secret or host-issued device key appears.
  await sleep(300);
  const cloudBytes = fs.readFileSync(path.join(cloudDir, "cloud.json"), "utf8");
  assert.equal(cloudBytes.includes("privateKey"), false);
  assert.equal(cloudBytes.includes(phoneIdentity.privateKey), false);
  for (const host of [primary, secondary]) {
    const state = hostState(host);
    assert.equal(cloudBytes.includes(state.trust.hostKeyPair.privateKey), false);
    assert.equal(cloudBytes.includes(state.trust.anchorPrivateKey ?? "not-present"), false);
    for (const device of state.devices) assert.equal(cloudBytes.includes(device.key), false);
  }
}, { timeout: 45_000 });
