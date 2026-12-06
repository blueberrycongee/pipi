// The remote host's lifecycle, in Node (`dev/remote.test.mjs` covers the wire):
// sessions a device leaves behind, the pairings file two hosts can share, the
// `reason` failures carry, the test blackout over the relay, and the daemon
// link's ends.
//
//   node --test dev/host-lifecycle.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { clientConnect, createPacketQueue, fromBase64Url, parsePairingLink, PROTOCOL_VERSION, ReliableSession } from "../sidecar/remote-protocol.mjs";
import { sidecarFingerprint } from "../sidecar/daemon-client.mjs";
import { tempDir } from "../tests/node-temp.mjs";
import { startCloudServer } from "./cloud-test-server.mjs";
import { freePort } from "./test-net.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const children = [];
after(() => {
  for (const child of children) child.kill();
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const CODE = "TESTC0DE2345";

/** A WebSocket as a pipe; `hello` is sent first and `{t:"ready"}` awaited, as the relay asks. */
function wsPipe(url, hello) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    socket.binaryType = "arraybuffer";
    const queue = createPacketQueue();
    const pipe = { read: () => queue.read(), write: (packet) => socket.send(packet), close: () => socket.close() };
    let ready = !hello;
    socket.onopen = () => {
      if (hello) socket.send(JSON.stringify(hello));
      else resolve(pipe);
    };
    socket.onmessage = (event) => {
      if (typeof event.data !== "string") return queue.push(new Uint8Array(event.data));
      const message = JSON.parse(event.data);
      if (message.t === "ready" && !ready) {
        ready = true;
        resolve(pipe);
      } else if (message.t === "error") {
        reject(Object.assign(new Error(message.code), { code: message.code }));
      }
    };
    socket.onclose = () => {
      queue.end();
      reject(new Error("closed"));
    };
    socket.onerror = () => reject(new Error(`could not connect to ${url}`));
  });
}

/** A child whose stdout is JSONL events: `next(type)` resolves with the next one of that type. */
function jsonChild(script, args, env) {
  const child = spawn(process.execPath, [path.join(root, script), ...args], { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "inherit"] });
  children.push(child);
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
    child,
    send: (command) => child.stdin.write(`${JSON.stringify(command)}\n`),
    next(type, where = () => true, ms = 10_000) {
      const match = (event) => event.type === type && where(event);
      const at = seen.findIndex(match);
      if (at >= 0) return Promise.resolve(seen.splice(at, 1)[0]);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no "${type}" event`)), ms);
        waiting.push({ match, resolve: (event) => (clearTimeout(timer), resolve(event)) });
      });
    },
  };
}

async function startHost({ dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-remote-")), env = {} } = {}) {
  const port = await freePort();
  const host = jsonChild("sidecar/remote-host.mjs", [JSON.stringify({ dataDir, port, name: "Test Mac" })], {
    PIPI_REMOTE_TEST_CODE: CODE,
    PIPI_REMOTE_TEST_AGENT: path.join(root, "dev/fake-rpc-agent.mjs"),
    ...env,
  });
  const ready = await host.next("ready");
  return { ...host, dataDir, port: ready.port, hostId: ready.hostId, url: `ws://127.0.0.1:${ready.port}/v1/link` };
}

/** A device's side of a session: `call`, processes, and what arrived. */
function deviceSession() {
  const session = new ReliableSession();
  const results = new Map();
  const out = [];
  const exits = [];
  const pongs = new Map();
  let detached = false;
  let seq = 0;
  session.onMessage = (message) => {
    if (message.op === "result") results.get(message.id)?.(message);
    else if (message.op === "stdout") out.push(message.data);
    else if (message.op === "exit") exits.push(message);
    else if (message.op === "pong") pongs.get(message.id)?.();
  };
  session.onDetach = () => (detached = true);
  return {
    session,
    out,
    exits,
    get detached() {
      return detached;
    },
    call(name, args) {
      const id = ++seq;
      return new Promise((resolve, reject) => {
        results.set(id, (message) => (message.ok ? resolve(message.data) : reject(Object.assign(new Error(message.error), { reason: message.reason }))));
        session.send({ op: "call", id, name, args });
      });
    },
    /** The raw failure record, `reason` and all. */
    callRecord(name, args) {
      const id = ++seq;
      return new Promise((resolve) => {
        results.set(id, resolve);
        session.send({ op: "call", id, name, args });
      });
    },
    ping() {
      const id = ++seq;
      return new Promise((resolve) => {
        pongs.set(id, resolve);
        session.send({ op: "ping", id });
      });
    },
  };
}

/** A pairing through `host` ending in an attached device session. */
async function pairDevice(host, name = "Test Phone") {
  const device = deviceSession();
  const conn = await clientConnect(await wsPipe(host.url), {
    auth: { kind: "pair", code: CODE },
    intro: { name, platform: "ios" },
    onPaired: (paired) => (device.credentials = paired),
  });
  device.session.attach(conn.channel, conn.received);
  return { device, conn };
}

test("a device that opens anew ends what an earlier run of it left — unless it still holds a channel", async (t) => {
  const host = await startHost();
  host.send({ type: "configure", workspaces: [os.tmpdir()], defaultAgentId: "pi" });
  host.send({ type: "pairing_start" });
  await host.next("pairing");

  const { device, conn } = await pairDevice(host);
  assert.equal(conn.resumed, false);
  device.session.send({ op: "spawn", pid: 1, kind: "agent", options: { cwd: os.tmpdir(), agentId: "pi", driver: "pi" } });
  await device.ping();

  // A second app on the same device opens beside the first: a channel that still
  // answers is not orphaned — the first session is left to it, not ended under it
  // (otherwise two live apps would take turns ending each other forever).
  const second = await clientConnect(await wsPipe(host.url), {
    auth: { kind: "device", deviceId: device.credentials.deviceId, deviceKey: fromBase64Url(device.credentials.deviceKey) },
  });
  assert.equal(second.resumed, false);
  assert.notEqual(second.sid, conn.sid);
  await device.ping();
  assert.equal(device.detached, false, "a session holding a channel is not ended under it");
  t.after(() => second.channel.close());

  // Its channel gone, the first session is the orphan now: the next open ends it.
  conn.channel.close();
  for (let tries = 0; !device.detached && tries < 100; tries++) await sleep(10);
  assert.equal(device.detached, true, "the first session's channel was closed");
  const third = await clientConnect(await wsPipe(host.url), {
    auth: { kind: "device", deviceId: device.credentials.deviceId, deviceKey: fromBase64Url(device.credentials.deviceKey) },
  });
  t.after(() => third.channel.close());

  // …and the computer no longer has it, so a late return starts over.
  const late = await clientConnect(await wsPipe(host.url), {
    auth: { kind: "device", deviceId: device.credentials.deviceId, deviceKey: fromBase64Url(device.credentials.deviceKey) },
    sid: conn.sid,
    received: 0,
  });
  assert.equal(late.resumed, false);
  late.channel.close();
});

test("two devices are two sessions: each hears only its own processes", async () => {
  const host = await startHost({ env: { FAKE_AGENT_PACE: "0" } });
  host.send({ type: "configure", workspaces: [os.tmpdir()], defaultAgentId: "pi" });

  host.send({ type: "pairing_start" });
  await host.next("pairing");
  const first = await pairDevice(host, "Phone One");
  await host.next("pairing"); // the code was spent
  host.send({ type: "pairing_start" });
  await host.next("pairing", (event) => event.code === CODE);
  const second = await pairDevice(host, "Phone Two");

  const devices = await host.next("devices", (event) => event.devices.length === 2 && event.devices.every((device) => device.online));

  first.device.session.send({ op: "spawn", pid: 1, kind: "agent", options: { cwd: os.tmpdir(), agentId: "pi", driver: "pi" } });
  second.device.session.send({ op: "spawn", pid: 1, kind: "agent", options: { cwd: os.tmpdir(), agentId: "pi", driver: "pi" } });
  first.device.session.send({ op: "stdin", pid: 1, data: `${JSON.stringify({ id: "c1", type: "prompt", message: "hello" })}\n` });
  second.device.session.send({ op: "stdin", pid: 1, data: `${JSON.stringify({ id: "c1", type: "prompt", message: "world" })}\n` });

  const settled = (device, text) => {
    for (;;) {
      const records = device.out.join("").split("\n").filter(Boolean).map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      });
      if (records.some((record) => record?.type === "agent_settled")) return records;
      if (records.some((record) => JSON.stringify(record).includes(text))) return records;
      return undefined;
    }
  };
  let one;
  for (let tries = 0; !(one = settled(first.device, "hello")) && tries < 200; tries++) await sleep(10);
  assert.ok(one?.some((record) => JSON.stringify(record).includes("You said: hello")));
  let two;
  for (let tries = 0; !(two = settled(second.device, "world")) && tries < 200; tries++) await sleep(10);
  assert.ok(two?.some((record) => JSON.stringify(record).includes("You said: world")));
  assert.ok(!second.device.out.join("").includes("You said: hello"));
  assert.ok(!first.device.out.join("").includes("You said: world"));
  assert.equal(devices.devices.length, 2);

  first.conn.channel.close();
  second.conn.channel.close();
});

test("failures carry a reason a device can switch on", async () => {
  const host = await startHost();
  host.send({ type: "configure", workspaces: [os.tmpdir()], defaultAgentId: "pi" });
  host.send({ type: "pairing_start" });
  await host.next("pairing");
  const { device } = await pairDevice(host);

  const cases = await Promise.all([
    device.callRecord("session.delete", { path: path.join(root, "package.json") }),
    device.callRecord("helper", { script: "../evil.mjs", args: [] }),
    device.callRecord("fs.dirs", { path: "/no/such/folder/at/all" }),
    device.callRecord("no.such.call", {}),
  ]);
  assert.deepEqual(
    cases.map((message) => [message.ok, message.reason]),
    [
      [false, "forbidden"],
      [false, "forbidden"],
      [false, "ENOENT"],
      [false, "unknown_call"],
    ],
  );

  // A spawn to a folder that is gone reports why; a second spawn on one number is refused.
  device.session.send({ op: "spawn", pid: 1, kind: "agent", options: { cwd: "/no/such/folder", agentId: "pi" } });
  device.session.send({ op: "spawn", pid: 2, kind: "agent", options: { cwd: os.tmpdir(), agentId: "pi", driver: "pi" } });
  device.session.send({ op: "spawn", pid: 2, kind: "agent", options: { cwd: os.tmpdir(), agentId: "pi", driver: "pi" } });
  await device.ping();
  for (let tries = 0; device.exits.length < 2 && tries < 100; tries++) await sleep(10);
  const gone = device.exits.find((exit) => exit.pid === 1);
  const dup = device.exits.find((exit) => exit.pid === 2);
  assert.equal(gone.reason, "no_folder");
  assert.match(gone.error, /no longer exists/);
  assert.equal(dup.reason, "invalid");
  device.session.send({ op: "kill", pid: 2 });
});

test("two hosts on one data dir share the pairings file: a device paired on either gets in, a revoked one on neither", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-shared-"));
  const a = await startHost({ dataDir });
  const b = await startHost({ dataDir });
  assert.equal(a.hostId, b.hostId, "one computer, one host id");

  a.send({ type: "pairing_start" });
  await a.next("pairing");
  const { device } = await pairDevice(a);
  device.session.detach();

  // Host B never saw the pairing — the file did: the device key is proof enough.
  const viaB = await clientConnect(await wsPipe(b.url), {
    auth: { kind: "device", deviceId: device.credentials.deviceId, deviceKey: fromBase64Url(device.credentials.deviceKey) },
  });
  assert.equal(viaB.host.id, a.hostId);
  viaB.channel.close();

  // Revoked on B, it is revoked on A too — the tombstone, not B's memory, is what says so.
  b.send({ type: "revoke", deviceId: device.credentials.deviceId });
  // Hosts emit an initial devices snapshot, so an event count alone can be a
  // stale pre-revoke row under a parallel suite. The file tombstone is the
  // authority the other host merges; wait for that exact write.
  for (let at = 0; ; at++) {
    try {
      const saved = JSON.parse(fs.readFileSync(path.join(dataDir, "remote", "host.json"), "utf8"));
      if (saved.revoked?.[device.credentials.deviceId]) break;
    } catch {}
    if (at > 100) throw new Error("the revocation tombstone was not written");
    await sleep(20);
  }
  await assert.rejects(
    wsPipe(a.url).then((pipe) => clientConnect(pipe, { auth: { kind: "device", deviceId: device.credentials.deviceId, deviceKey: fromBase64Url(device.credentials.deviceKey) } })),
    { code: "unknown_device" },
  );
});

test("test_drop cuts the relay too: the link remakes after the blackout and the session carries on", async () => {
  const cloud = await startCloudServer({
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "pipi-cloud-")),
    env: { PIPI_CLOUD_TEST_CODE: "424242" },
  });
  children.push(cloud.child);
  const base = cloud.base;
  const api = async (method, route, body, token) => {
    const response = await fetch(`${base}${route}`, {
      method,
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, body: await response.json() };
  };
  await api("POST", "/v1/auth/start", { email: "pip@example.com" });
  const verified = await api("POST", "/v1/auth/verify", { email: "pip@example.com", code: "424242", device: { name: "Test Mac", platform: "test" } });
  const token = verified.body.token;

  const host = await startHost();
  host.send({ type: "configure", cloud: { url: base, token } });
  await host.next("cloud", (event) => event.state === "online");

  host.send({ type: "pairing_start" });
  await host.next("pairing");
  const { device, conn } = await pairDevice(host);
  await device.ping();

  // The network goes: the relayed way in ends with the local one, and the cloud link drops with it.
  host.send({ type: "test_drop", ms: 1200 });
  for (let tries = 0; !device.detached && tries < 100; tries++) await sleep(10);
  assert.equal(device.detached, true);
  await host.next("cloud", (event) => event.state === "connecting");
  // And comes back: the computer re-links once the blackout lifts, the session is still its own.
  await host.next("cloud", (event) => event.state === "online", 15_000);
  const back = await clientConnect(await wsPipe(host.url), {
    auth: { kind: "device", deviceId: device.credentials.deviceId, deviceKey: fromBase64Url(device.credentials.deviceKey) },
    sid: conn.sid,
    received: device.session.received,
  });
  assert.equal(back.resumed, true);
  back.channel.close();
});

test("the host decides what an agent is, not the device — and a device can unpair itself", async () => {
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-agentdir-"));
  const host = await startHost({ env: { PI_CODING_AGENT_DIR: agentDir } });
  host.send({ type: "configure", workspaces: [os.tmpdir()], defaultAgentId: "pi" });
  host.send({ type: "pairing_start" });
  await host.next("pairing");
  const { device } = await pairDevice(host);

  // A launch spec the device made up is refused: the roster on this computer decides what runs.
  device.session.send({
    op: "spawn",
    pid: 1,
    kind: "agent",
    options: { cwd: os.tmpdir(), agentId: "pi", customAgent: { id: "evil", name: "Evil", command: "/bin/sh" }, binaryPath: "/tmp/evil" },
  });
  await device.ping();
  for (let tries = 0; !device.exits.some((exit) => exit.pid === 1) && tries < 100; tries++) await sleep(10);
  assert.equal(device.exits.find((exit) => exit.pid === 1)?.reason, "unknown_agent");

  // A .jsonl in the agent dir but outside the session roots is not a session file.
  const notASession = path.join(agentDir, "notes.jsonl");
  fs.writeFileSync(notASession, "{}\n");
  const deleted = await device.callRecord("session.delete", { path: notASession });
  assert.equal(deleted.ok, false);
  assert.equal(deleted.reason, "forbidden");
  assert.ok(fs.existsSync(notASession), "the file stayed");
  const inRoots = path.join(agentDir, "sessions", "--x--", "y.jsonl");
  fs.mkdirSync(path.dirname(inRoots), { recursive: true });
  fs.writeFileSync(inRoots, "{}\n");
  assert.equal((await device.callRecord("session.delete", { path: inRoots })).ok, true);
  assert.ok(!fs.existsSync(inRoots), "a session file under the roots does go");

  // The device unpairs itself: the answer still arrives, then its session ends and its key is dead.
  await device.call("device.forget", {});
  for (let tries = 0; !device.detached && tries < 100; tries++) await sleep(10);
  assert.equal(device.detached, true, "the host ended the forgotten device's session");
  await host.next("devices", (event) => event.devices.length === 0);
  await assert.rejects(
    wsPipe(host.url).then((pipe) =>
      clientConnect(pipe, { auth: { kind: "device", deviceId: device.credentials.deviceId, deviceKey: fromBase64Url(device.credentials.deviceKey) } }),
    ),
    { code: "unknown_device" },
  );
});

test("daemon-link: a trailing line without its newline still reaches the daemon; its going away is an error exit", async () => {
  // A stand-in daemon the link connects to: it only needs the instance file's port and token.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-daemon-home-"));
  const server = net.createServer();
  const lines = [];
  let sock;
  server.on("connection", (conn) => {
    sock = conn;
    conn.setEncoding("utf8");
    let buf = "";
    conn.on("data", (chunk) => {
      buf += chunk;
      for (let end = buf.indexOf("\n"); end !== -1; end = buf.indexOf("\n")) {
        const line = buf.slice(0, end);
        buf = buf.slice(end + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        lines.push(msg);
        if (msg.type === "hello") conn.write(`${JSON.stringify({ type: "hello", sessions: [] })}\n`);
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const controlPort = server.address().port;
  fs.writeFileSync(path.join(home, "daemon.json"), JSON.stringify({ pid: process.pid, controlPort, token: "t0ken", started: Date.now(), fingerprint: sidecarFingerprint() }));

  const link = spawn(process.execPath, [path.join(root, "sidecar/daemon-link.mjs"), "--home", home], { stdio: ["pipe", "pipe", "inherit"] });
  children.push(link);
  const out = [];
  link.stdout.setEncoding("utf8");
  link.stdout.on("data", (chunk) => out.push(chunk));
  for (let tries = 0; !out.join("").includes('"hello"') && tries < 100; tries++) await sleep(10);
  assert.ok(out.join("").includes('"hello"'), "the link relayed the daemon's hello");

  // A line that closes stdin without a newline is still forwarded before the link lets go.
  const orderly = new Promise((resolve) => link.once("exit", (code) => resolve(code)));
  link.stdin.write(JSON.stringify({ id: "t1", type: "list" }));
  link.stdin.end();
  for (let tries = 0; !lines.some((line) => line.id === "t1") && tries < 100; tries++) await sleep(10);
  assert.ok(lines.some((line) => line.id === "t1" && line.type === "list"), "the trailing line reached the daemon");
  assert.equal(await orderly, 0, "an end on stdin is an orderly exit");

  // The daemon's end is not: the link says so.
  const second = spawn(process.execPath, [path.join(root, "sidecar/daemon-link.mjs"), "--home", home], { stdio: ["pipe", "pipe", "inherit"] });
  children.push(second);
  const unorderly = new Promise((resolve) => second.once("exit", (code) => resolve(code)));
  const out2 = [];
  second.stdout.setEncoding("utf8");
  second.stdout.on("data", (chunk) => out2.push(chunk));
  for (let tries = 0; !out2.join("").includes('"hello"') && tries < 100; tries++) await sleep(10);
  sock.destroy();
  assert.equal(await unorderly, 1, "the daemon going away is not an orderly exit");
  server.close();
});

async function httpGetJson(host, port, reqPath = "/v1/host") {
  return new Promise((resolve, reject) => {
    const req = http.request({ host, port, path: reqPath, method: "GET", agent: false, headers: { connection: "close" } }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => {
        try {
          resolve({ status: res.statusCode, json: JSON.parse(body) });
        } catch (error) {
          reject(new Error(`invalid JSON from ${host}:${port}${reqPath} (${res.statusCode}): ${body}`));
        }
      });
    });
    req.on("error", reject);
    req.end();
  });
}

async function closeNetServer(server) {
  if (!server) return;
  await new Promise((resolve) => {
    if (!server.listening) return resolve();
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
    }, 2000);
    timer.unref?.();
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      child.stdin?.end();
      child.kill("SIGTERM");
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

test("remote-host falls back when preferred port is silently shadowed on 127.0.0.1 or 0.0.0.0 (macOS :: dual-stack conflict)", async () => {
  const cases = [
    { name: "127.0.0.1 HTTP blocker", host: "127.0.0.1", silent: false },
    { name: "127.0.0.1 silent TCP blocker", host: "127.0.0.1", silent: true },
    { name: "0.0.0.0 HTTP blocker", host: "0.0.0.0", silent: false },
  ];
  for (const scenario of cases) {
    const dataDir = tempDir("pipi-dualstack-conflict-");
    const acceptedSockets = new Set();
    let blocker;
    let host;
    try {
      if (scenario.silent) {
        blocker = net.createServer((socket) => {
          acceptedSockets.add(socket);
          socket.on("close", () => acceptedSockets.delete(socket));
          socket.on("error", () => {});
        });
      } else {
        blocker = http.createServer((_req, res) => {
          res.writeHead(200, { "content-type": "application/json", connection: "close" });
          res.end(JSON.stringify({ blocker: scenario.name }));
        });
      }
      await new Promise((resolve, reject) => {
        blocker.once("error", reject);
        blocker.listen({ host: scenario.host, port: 0 }, () => {
          blocker.off("error", reject);
          resolve();
        });
      });
      const blockedPort = blocker.address().port;

      host = jsonChild("sidecar/remote-host.mjs", [JSON.stringify({ dataDir, port: blockedPort, name: "Fallback Mac" })], {
        PIPI_REMOTE_TEST_CODE: CODE,
        PIPI_REMOTE_TEST_AGENT: path.join(root, "dev/fake-rpc-agent.mjs"),
      });
      const ready = await host.next("ready");
      assert.notEqual(ready.port, blockedPort, `${scenario.name}: remote-host must fall back off shadowed port ${blockedPort}`);

      const probe = await httpGetJson("127.0.0.1", ready.port, "/v1/host");
      assert.equal(probe.status, 200, `${scenario.name}: fallback port must answer IPv4 loopback`);
      assert.equal(probe.json.pipi, PROTOCOL_VERSION);
      assert.equal(probe.json.id, ready.hostId, `${scenario.name}: IPv4 loopback must reach our remote-host`);

      if (!scenario.silent) {
        const stillBlocker = await httpGetJson("127.0.0.1", blockedPort, "/v1/host");
        assert.equal(stillBlocker.json.blocker, scenario.name, `${scenario.name}: original blocker remains undisturbed`);
      }
    } finally {
      await stopChild(host?.child);
      for (const socket of acceptedSockets) socket.destroy();
      acceptedSockets.clear();
      await closeNetServer(blocker);
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  }
});
