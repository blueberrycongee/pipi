// Headless remote-host acceptance: standalone lifecycle, desktop bridge detach
// and re-attach without dropping a phone, and host-triggered offline E2EE push.
//
//   node --test dev/headless-daemon.test.mjs
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { connectDaemon } from "../sidecar/daemon-client.mjs";
import { clientConnect, createPacketQueue, ReliableSession } from "../sidecar/remote-protocol.mjs";
import { RemoteHostControl } from "../sidecar/remote-host-client.mjs";
import { unsealPushPayload } from "../sidecar/push-crypto.mjs";
import { freePort } from "./test-net.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const children = [];
after(() => {
  for (const child of children) child.kill();
});
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const CODE = "TESTC0DE2345";

function wsAccept(key) {
  return crypto.createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
}
function wsFrame(text) {
  const payload = Buffer.from(text);
  const head = payload.length < 126 ? Buffer.from([0x81, payload.length]) : Buffer.from([0x81, 126, payload.length >> 8, payload.length & 255]);
  return Buffer.concat([head, payload]);
}
function wsParser(onText) {
  let buffer = Buffer.alloc(0);
  return (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      if (buffer.length < 2) return;
      const masked = Boolean(buffer[1] & 0x80);
      let length = buffer[1] & 0x7f;
      let at = 2;
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        at = 4;
      } else if (length === 127) return;
      const maskLength = masked ? 4 : 0;
      if (buffer.length < at + maskLength + length) return;
      const opcode = buffer[0] & 0x0f;
      let payload = buffer.subarray(at + maskLength, at + maskLength + length);
      if (masked) {
        const mask = buffer.subarray(at, at + 4);
        payload = Buffer.from(payload.map((byte, index) => byte ^ mask[index % 4]));
      }
      buffer = buffer.subarray(at + maskLength + length);
      if (opcode !== 0x08 && payload.length) onText(payload.toString("utf8"));
    }
  };
}

/** A minimal relay: accepts the host websocket and records `/v1/push/send` ciphertext. */
async function startRelay() {
  const pushes = [];
  const hostAuths = [];
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, service: "pipi-cloud" }));
      return;
    }
    if (req.method === "POST" && req.url === "/v1/push/send") {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        pushes.push(JSON.parse(body));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, dryRun: true }));
      });
      return;
    }
    res.writeHead(404).end();
  });
  server.on("upgrade", (req, socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    if (!req.url?.startsWith("/v1/host")) return socket.destroy();
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${wsAccept(req.headers["sec-websocket-key"])}\r\n\r\n`);
    let parse = wsParser((text) => {
      const msg = JSON.parse(text);
      if (msg.t === "auth") {
        hostAuths.push(msg);
        socket.write(wsFrame(JSON.stringify({ t: "ready" })));
      }
    });
    socket.on("data", (chunk) => parse(chunk));
    socket.on("error", () => {});
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, sockets, pushes, hostAuths, url: `http://127.0.0.1:${server.address().port}` };
}

function lines(child) {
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
      try { event = JSON.parse(line); } catch { continue; }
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

function spawnJson(script, args, env = {}) {
  const child = spawn(process.execPath, [path.join(root, script), ...args], {
    env: { ...process.env, PIPI_REMOTE_TEST_CODE: CODE, PIPI_REMOTE_TEST_AGENT: path.join(root, "dev/fake-rpc-agent.mjs"), ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  children.push(child);
  return { child, ...lines(child) };
}

async function wsPipe(url) {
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

async function daemonOp(daemon, type, payload = {}, timeoutMs = 10_000) {
  const id = `t${Math.random().toString(36).slice(2)}`;
  const result = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`daemon did not answer ${type}`)), timeoutMs);
    daemon.onLine((msg) => {
      if (msg.id !== id) return;
      clearTimeout(timer);
      if (msg.type === "error") reject(new Error(msg.error));
      else resolve(msg.result ?? msg);
    });
  });
  daemon.send({ id, type, ...payload });
  return result;
}

async function waitFor(fn, label, timeoutMs = 8_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = await fn();
    if (value) return value;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${label}`);
}

test("standalone host survives desktop bridge turnover and pushes encrypted offline notices", async (t) => {
  const relay = await startRelay();
  t.after(async () => {
    for (const socket of relay.sockets) socket.destroy();
    relay.server.closeIdleConnections?.();
    await new Promise((resolve) => relay.server.close(() => resolve()));
  });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-headless-"));
  const port = await freePort();
  const workspace = path.join(dataDir, "project");
  fs.mkdirSync(workspace, { recursive: true });
  const host = spawnJson("sidecar/remote-host.mjs", [JSON.stringify({ dataDir, port, name: "Headless Mac" }), "--standalone"]);
  const ready = await host.next("ready");
  assert.equal(ready.role, "headless");
  assert.ok(ready.capabilities.includes("mesh"));
  const controlRecord = JSON.parse(fs.readFileSync(path.join(dataDir, "remote", "host-control.json"), "utf8"));
  assert.equal(controlRecord.pid, host.child.pid);
  assert.equal(controlRecord.hostId, ready.hostId);
  assert.equal(controlRecord.listenPort, ready.port);
  assert.ok(controlRecord.port > 0 && controlRecord.token && controlRecord.started > 0);

  const control = await RemoteHostControl.connect(dataDir);
  t.after(() => control.close());
  control.send({ type: "configure", workspaces: [workspace], cloud: { url: relay.url, token: "test-account-token" }, name: "Headless Mac" });
  control.send({ type: "pairing_start" });
  await host.next("pairing");
  await host.next("cloud", 8_000).catch(() => undefined);

  // Pair a phone directly, then attach the first desktop bridge. The bridge sees
  // the already-live standalone host through the same stdout contract a managed child had.
  let pairedCredentials;
  const phoneConn = await clientConnect(await wsPipe(`ws://127.0.0.1:${ready.port}/v1/link`), {
    auth: { kind: "pair", code: CODE },
    intro: { name: "Offline Phone", platform: "ios", role: "mobile" },
    onPaired: (credentials) => (pairedCredentials = credentials),
  });
  const phone = new ReliableSession();
  let phoneDetached = false;
  phone.onDetach = () => (phoneDetached = true);
  phone.attach(phoneConn.channel, phoneConn.received);
  assert.ok(pairedCredentials?.deviceKey);
  const deviceKey = pairedCredentials.deviceKey;
  const deviceId = pairedCredentials.deviceId;
  t.after(() => {
    phone.detach();
    phoneConn.channel.close();
  });

  const bridge1 = spawnJson("sidecar/remote-host-client.mjs", [JSON.stringify({ dataDir, port, name: "Headless Mac" })]);
  const attached1 = await bridge1.next("ready");
  assert.equal(attached1.hostId, ready.hostId);
  bridge1.child.stdin.end();
  await waitFor(() => bridge1.child.exitCode !== null, "the first bridge to detach");
  assert.equal(host.child.exitCode, null, "standalone host survives the desktop bridge closing");
  assert.equal(phoneDetached, false, "the phone channel stays attached");
  assert.equal(fs.existsSync(path.join(dataDir, "remote", "host-control.json")), true);

  const bridge2 = spawnJson("sidecar/remote-host-client.mjs", [JSON.stringify({ dataDir, port, name: "Headless Mac" })]);
  const attached2 = await bridge2.next("ready");
  assert.equal(attached2.hostId, ready.hostId);
  assert.equal(phoneDetached, false, "reattaching the desktop does not kick the phone");

  // The phone goes offline. A session that becomes blocked in the local daemon
  // is noticed by the host monitor and pushed through the relay as ciphertext only.
  phone.detach();
  await sleep(250);
  const daemonHome = path.join(dataDir, "daemon");
  const daemon = await connectDaemon({ home: daemonHome, kind: "cli" });
  t.after(async () => {
    let instance = {};
    try {
      instance = JSON.parse(fs.readFileSync(path.join(daemonHome, "daemon.json"), "utf8"));
    } catch {}
    await daemonOp(daemon, "shutdown_now", {}, 2_500).catch(() => undefined);
    daemon.close();
    if (instance.pid) {
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline) {
        try {
          process.kill(instance.pid, 0);
        } catch {
          return;
        }
        await sleep(50);
      }
      try {
        process.kill(instance.pid, "SIGTERM");
      } catch {}
    }
  });
  await daemonOp(daemon, "config", {
    agents: [{ id: "pi", name: "Pi", driver: "pi", available: true, enabled: true, supportedRuntimeModes: ["approval-required", "full-access"] }],
    worktreeDefault: false,
  });
  const started = await daemonOp(daemon, "tool", {
    name: "session_start",
    args: { agent: "pi", cwd: workspace, message: "approve this step", runtimeMode: "approval-required", detached: true, worktree: false },
  });
  assert.ok(started.result?.id || started.result?.sessionId || started.id);
  const found = await waitFor(async () => {
    let first;
    for (const candidate of relay.pushes) {
      const opened = await unsealPushPayload(deviceKey, candidate.encryptedPayload).catch(() => undefined);
      if (!opened) continue;
      first ||= { push: candidate, opened };
      if (opened.kind === "approval") return { push: candidate, opened };
    }
    return first;
  }, "an encrypted offline push");
  const { push, opened } = found;
  assert.equal(push.hostId, ready.hostId);
  assert.equal(push.targetDeviceId, deviceId);
  assert.match(push.encryptedPayload, /^[A-Za-z0-9_-]+$/);
  assert.ok(!JSON.stringify(push).includes("approve this step"), "the relay sees no plaintext");
  assert.ok(["approval", "finished"].includes(opened.kind));
  assert.equal(opened.hostId, ready.hostId);
  assert.equal(opened.hostName, "Headless Mac");
  assert.equal(opened.preview, undefined);

  // Explicit shutdown is the one desktop command that ends a standalone host.
  bridge2.send({ type: "shutdown" });
  await waitFor(() => host.child.exitCode !== null, "the standalone host to exit");
  assert.equal(fs.existsSync(path.join(dataDir, "remote", "host-control.json")), false);
}, { timeout: 35_000 });
