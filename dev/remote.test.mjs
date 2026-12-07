// Remote access end to end, in Node: the protocol, the host daemon and the
// relay, each as it really runs.
//
//   node --test dev/remote.test.mjs
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildPairingLink,
  clientConnect,
  clientHandshake,
  createPacketQueue,
  createPairingCode,
  formatPairingCode,
  fromBase64Url,
  hostHandshake,
  normalizePairingCode,
  parsePairingLink,
  PROTOCOL_VERSION,
  randomBytes,
  ReliableSession,
  secureChannel,
  toBase64Url,
} from "../sidecar/remote-protocol.mjs";
import { startCloudServer } from "./cloud-test-server.mjs";
import { freePort } from "./test-net.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const children = [];
after(() => {
  for (const child of children) child.kill();
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(pred, label, ms = 8_000) {
  for (const until = Date.now() + ms; Date.now() < until;) {
    const value = await pred();
    if (value) return value;
    await sleep(25);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function daemonLinkChildrenOf(pid) {
  if (process.platform === "win32") return [];
  const ps = spawnSync("ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8" });
  if (ps.status !== 0) return [];
  return ps.stdout
    .split("\n")
    .map((line) => line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/))
    .filter((match) => match && Number(match[2]) === pid && match[3].includes("daemon-link.mjs"))
    .map((match) => ({ pid: Number(match[1]), command: match[3] }));
}

function assertNoDaemonLinkChild(host) {
  if (process.platform === "win32") return;
  const ps = spawnSync("ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8" });
  assert.equal(ps.status, 0, ps.stderr);
  assert.deepEqual(daemonLinkChildrenOf(host.child.pid), [], "the remote daemon bridge must not spawn daemon-link.mjs");
}

/** Await an event with an upper bound without leaving the losing timeout live after it wins. */
async function eventWithin(promise, ms, timeoutValue) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(timeoutValue), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

const CODE = "TESTC0DE2345";

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, file);
}

function sleepSync(ms) {
  const buffer = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(buffer), 0, 0, ms);
}

/** Test writes that emulate a sibling host use the same cooperative state lock. */
function writeHostStateAtomic(file, value) {
  const lock = `${file}.lock`;
  const token = `test:${process.pid}:${Date.now()}:${Math.random()}`;
  const deadline = Date.now() + 2_000;
  for (;;) {
    try {
      const fd = fs.openSync(lock, "wx");
      try {
        fs.writeFileSync(fd, token);
      } finally {
        fs.closeSync(fd);
      }
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      if (Date.now() >= deadline) throw error;
      sleepSync(5);
    }
  }
  try {
    writeJsonAtomic(file, value);
  } finally {
    try {
      if (fs.readFileSync(lock, "utf8") === token) fs.unlinkSync(lock);
    } catch {}
  }
}

/** Two ends of one in-memory connection; `cut()` closes both. */
function pipePair() {
  const a = createPacketQueue();
  const b = createPacketQueue();
  const cut = () => {
    a.end();
    b.end();
  };
  return [
    { read: () => a.read(), write: (packet) => b.push(packet.slice()), close: cut },
    { read: () => b.read(), write: (packet) => a.push(packet.slice()), close: cut },
  ];
}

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
    next(type, where = () => true) {
      const match = (event) => event.type === type && where(event);
      const at = seen.findIndex(match);
      if (at >= 0) return Promise.resolve(seen.splice(at, 1)[0]);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no "${type}" event`)), 10_000);
        waiting.push({ match, resolve: (event) => (clearTimeout(timer), resolve(event)) });
      });
    },
  };
}

async function startHost(env = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-remote-"));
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
  const spawns = [];
  let seq = 0;
  session.onMessage = (message) => {
    if (message.op === "result") results.get(message.id)?.(message);
    else if (message.op === "stdout") out.push(message.data);
    else if (message.op === "exit") exits.push(message);
    else if (message.op === "spawned") spawns.push(message);
  };
  return {
    session,
    out,
    exits,
    spawns,
    call(name, args) {
      const id = ++seq;
      return new Promise((resolve, reject) => {
        results.set(id, (message) => (message.ok ? resolve(message.data) : reject(Object.assign(new Error(message.error), { reason: message.reason }))));
        session.send({ op: "call", id, name, args });
      });
    },
  };
}

test("pairing codes have one spelling, and links carry them", () => {
  const code = createPairingCode();
  assert.equal(code.length, 12);
  assert.equal(normalizePairingCode(formatPairingCode(code).toLowerCase()), code);
  assert.equal(normalizePairingCode("OIL0-0000-0000"), "011000000000");
  assert.equal(normalizePairingCode("too short"), "");
  const link = buildPairingLink({ hostId: "h_abc", name: "Pip's Mac", addresses: ["192.168.1.5:47600", "10.0.0.2:47600"], code, relay: "https://cloud.example" });
  assert.deepEqual(parsePairingLink(link), { hostId: "h_abc", name: "Pip's Mac", addresses: ["192.168.1.5:47600", "10.0.0.2:47600"], code, relay: "https://cloud.example", version: PROTOCOL_VERSION });
  assert.equal(parsePairingLink("https://example.com"), undefined);
  assert.equal(parsePairingLink("pipi://pair?id=h&a=evil host&c=" + code), undefined);
});

test("a pairing code opens a channel; a wrong one does not", async () => {
  const lookup = { pairingCodes: () => [CODE], deviceKey: () => undefined, allowRequest: false };
  {
    const [client, host] = pipePair();
    const [c, h] = await Promise.all([clientHandshake(client, { kind: "pair", code: CODE }), hostHandshake(host, lookup)]);
    assert.equal(h.code, CODE);
    const a = secureChannel(client, c);
    const b = secureChannel(host, h);
    await a.send("hello");
    assert.equal(await b.read(), "hello");
    // A message over the fragment size arrives whole.
    const big = "é".repeat(400_000);
    await b.send(big);
    assert.equal(await a.read(), big);
  }
  {
    const [client, host] = pipePair();
    const outcomes = await Promise.allSettled([clientHandshake(client, { kind: "pair", code: "WRONGC0DE234" }), hostHandshake(host, lookup)]);
    assert.equal(outcomes[0].reason?.code, "auth_failed");
    assert.equal(outcomes[1].reason?.code, "auth_failed");
    assert.equal(outcomes[1].reason?.kind, "pair");
  }
});

test("one pairing code admits exactly one concurrent handshake", async () => {
  let available = true;
  const lookup = {
    pairingCodes: () => (available ? [CODE] : []),
    consumePairingCode: (code) => {
      if (code !== CODE || !available) return false;
      available = false;
      return true;
    },
    deviceKey: () => undefined,
    allowRequest: false,
  };
  const [clientOne, hostOne] = pipePair();
  const [clientTwo, hostTwo] = pipePair();
  const outcomes = await Promise.allSettled([
    clientHandshake(clientOne, { kind: "pair", code: CODE }),
    hostHandshake(hostOne, lookup),
    clientHandshake(clientTwo, { kind: "pair", code: CODE }),
    hostHandshake(hostTwo, lookup),
  ]);
  assert.equal(outcomes.filter((entry) => entry.status === "fulfilled").length, 2, "one client/host pair completes");
  assert.equal(outcomes.filter((entry) => entry.status === "rejected" && entry.reason?.code === "auth_failed").length, 2, "the other client/host pair is refused");
});

test("a device key opens a channel; an unknown device and a request on the local network are refused", async () => {
  const key = randomBytes(32);
  const lookup = { pairingCodes: () => [], deviceKey: (id) => (id === "d_1" ? key : undefined), allowRequest: false };
  {
    const [client, host] = pipePair();
    const [, h] = await Promise.all([clientHandshake(client, { kind: "device", deviceId: "d_1", deviceKey: key }), hostHandshake(host, lookup)]);
    assert.equal(h.deviceId, "d_1");
  }
  {
    const [client, host] = pipePair();
    const outcomes = await Promise.allSettled([clientHandshake(client, { kind: "device", deviceId: "d_2", deviceKey: key }), hostHandshake(host, lookup)]);
    assert.equal(outcomes[0].reason?.code, "unknown_device");
  }
  {
    const [client, host] = pipePair();
    const outcomes = await Promise.allSettled([clientHandshake(client, { kind: "device", deviceId: "d_1", deviceKey: randomBytes(32) }), hostHandshake(host, lookup)]);
    assert.equal(outcomes[0].reason?.code, "auth_failed");
  }
  {
    const [client, host] = pipePair();
    const outcomes = await Promise.allSettled([clientHandshake(client, { kind: "request" }), hostHandshake(host, lookup)]);
    assert.equal(outcomes[0].reason?.code, "not_allowed");
  }
});

test("an unpaired device and the host show the same code; someone in the middle makes them differ", async () => {
  const lookup = { pairingCodes: () => [], deviceKey: () => undefined, allowRequest: true };
  {
    const [client, host] = pipePair();
    const [c, h] = await Promise.all([clientHandshake(client, { kind: "request" }), hostHandshake(host, lookup)]);
    // Too long to grind inside a connection: eight Crockford symbols, a dash between the halves.
    assert.match(c.sas, /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
    assert.equal(c.sas, h.sas);
  }
  {
    // The relay plays both ends: each side completes a handshake, with it.
    const [client, middleAsHost] = pipePair();
    const [middleAsClient, host] = pipePair();
    const [c, , , h] = await Promise.all([
      clientHandshake(client, { kind: "request" }),
      hostHandshake(middleAsHost, lookup),
      clientHandshake(middleAsClient, { kind: "request" }),
      hostHandshake(host, lookup),
    ]);
    assert.notEqual(c.sas, h.sas);
  }
});

test("a packet changed on the way ends the channel", async () => {
  const [client, host] = pipePair();
  const lookup = { pairingCodes: () => [CODE], deviceKey: () => undefined, allowRequest: false };
  const tampering = { ...client, write: (packet) => client.write(packet) };
  const [c, h] = await Promise.all([clientHandshake(tampering, { kind: "pair", code: CODE }), hostHandshake(host, lookup)]);
  tampering.write = (packet) => {
    const changed = packet.slice();
    changed[changed.length - 1] ^= 1;
    client.write(changed);
  };
  await secureChannel(tampering, c).send("hello");
  await assert.rejects(secureChannel(host, h).read(), { code: "protocol" });
});

test("a session loses nothing when its channel is cut", async () => {
  const lookup = { pairingCodes: () => [CODE], deviceKey: () => undefined, allowRequest: false };
  const connect = async () => {
    const [client, host] = pipePair();
    const [c, h] = await Promise.all([clientHandshake(client, { kind: "pair", code: CODE }), hostHandshake(host, lookup)]);
    return { a: secureChannel(client, c), b: secureChannel(host, h), cut: client.close };
  };
  const left = new ReliableSession();
  const right = new ReliableSession();
  const got = [];
  let firstResolve;
  const firstArrived = new Promise((resolve) => (firstResolve = resolve));
  right.onMessage = (message) => {
    got.push(message.n);
    firstResolve?.();
  };
  let detachResolve;
  const detached = new Promise((resolve) => (detachResolve = resolve));
  left.onDetach = () => detachResolve();

  let link = await connect();
  left.attach(link.a, 0);
  right.attach(link.b, 0);
  for (let n = 1; n <= 50; n++) left.send({ n });
  const firstCarried = await eventWithin(firstArrived.then(() => true), 5_000, false);
  assert.equal(firstCarried, true, "the first channel carried traffic before it was cut");
  link.cut();
  const sawDetach = await eventWithin(detached.then(() => true), 5_000, false);
  assert.equal(sawDetach, true, "the cut channel was detached");

  // Sent while there is no channel: kept, and delivered on the next.
  for (let n = 51; n <= 120; n++) left.send({ n });
  assert.equal(left.attached, false);
  let catchupResolve;
  const catchupEnded = new Promise((resolve) => (catchupResolve = resolve));
  right.onCatchupEnd = (complete) => catchupResolve(complete);
  link = await connect();
  left.attach(link.a, right.received);
  right.attach(link.b, left.received);
  const catchupComplete = await eventWithin(catchupEnded, 5_000, "timeout");
  assert.notEqual(catchupComplete, "timeout", `the backlog replay did not finish; received ${got.length}/120, tail ${got.slice(-8).join(",") || "none"}`);
  assert.equal(catchupComplete, true, "the backlog replay reached its end frame");
  assert.deepEqual(got, Array.from({ length: 120 }, (_, at) => at + 1));

  const ackDeadline = Date.now() + 5_000;
  while (left.pendingBytes && Date.now() < ackDeadline) await sleep(10);
  assert.equal(left.pendingBytes, 0, `acknowledged messages are forgotten; ${left.pendingBytes} bytes remained`);
});

test("the host: pair on the local network, run an agent, drop the connection mid-reply and miss nothing", async () => {
  const host = await startHost({ FAKE_AGENT_PACE: "5" });
  host.send({ type: "configure", workspaces: [os.tmpdir()], defaultAgentId: "pi" });
  host.send({ type: "pairing_start" });
  const offer = await host.next("pairing");
  assert.equal(offer.code, CODE);
  assert.equal(parsePairingLink(offer.link)?.hostId, host.hostId);

  const device = deviceSession();
  let credentials;
  const first = await clientConnect(await wsPipe(host.url), {
    auth: { kind: "pair", code: CODE },
    intro: { name: "Test Phone", platform: "ios" },
    onPaired: (paired) => (credentials = paired),
  });
  assert.equal(first.resumed, false);
  assert.equal(first.host.name, "Test Mac");
  assert.ok(credentials?.deviceKey);
  device.session.attach(first.channel, first.received);

  // The code is spent with the pairing.
  assert.equal((await host.next("pairing", (event) => event.code === null)).code, null);
  await assert.rejects(wsPipe(host.url).then((pipe) => clientConnect(pipe, { auth: { kind: "pair", code: CODE }, intro: { name: "Another", platform: "ios" } })), { code: "auth_failed" });

  const info = await device.call("info");
  assert.equal(info.host.id, host.hostId);
  assert.deepEqual(info.workspaces, [os.tmpdir()]);
  const dirs = await device.call("fs.dirs", { path: root });
  assert.ok(dirs.dirs.includes("sidecar"));
  await assert.rejects(device.call("session.delete", { path: path.join(root, "package.json") }), /Not a session file/);
  await assert.rejects(device.call("helper", { script: "../evil.mjs", args: [] }), /Unknown helper/);

  device.session.send({ op: "spawn", pid: 1, kind: "agent", options: { cwd: os.tmpdir(), agentId: "pi", driver: "pi" } });
  device.session.send({ op: "stdin", pid: 1, data: `${JSON.stringify({ id: "c1", type: "prompt", message: "a long answer please" })}\n` });
  const records = () => device.out.join("").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  while (!records().some((record) => record.assistantMessageEvent?.type === "text_delta")) await sleep(10);

  // The phone locks: the connection goes, the agent keeps writing.
  device.session.detach();
  await sleep(150);
  const again = await clientConnect(await wsPipe(host.url), {
    auth: { kind: "device", deviceId: credentials.deviceId, deviceKey: fromBase64Url(credentials.deviceKey) },
    sid: first.sid,
    received: device.session.received,
  });
  assert.equal(again.resumed, true);
  assert.equal(again.sid, first.sid);
  device.session.attach(again.channel, again.received);
  while (!records().some((record) => record.type === "agent_settled")) await sleep(10);
  const deltas = records().filter((record) => record.assistantMessageEvent?.type === "text_delta").map((record) => record.assistantMessageEvent.delta).join("");
  assert.equal(deltas, Array.from({ length: 60 }, (_, at) => `Piece ${at + 1} of the answer. `).join(""));

  // Ending the process is reported; a folder that is not there is, too.
  device.session.send({ op: "end", pid: 1 });
  device.session.send({ op: "spawn", pid: 2, kind: "agent", options: { cwd: "/no/such/folder", agentId: "pi" } });
  while (device.exits.length < 2) await sleep(10);
  assert.equal(device.exits.find((exit) => exit.pid === 1).code, 0);
  assert.match(device.exits.find((exit) => exit.pid === 2).error, /no longer exists/);

  // A session the computer no longer has is not resumed: the device is given a new one, and knows it.
  const fresh = await clientConnect(await wsPipe(host.url), {
    auth: { kind: "device", deviceId: credentials.deviceId, deviceKey: fromBase64Url(credentials.deviceKey) },
    sid: "s_gone",
    received: 7,
  });
  assert.equal(fresh.resumed, false);
  assert.notEqual(fresh.sid, first.sid);
  fresh.channel.close();

  // Revoked, the device is turned away.
  host.send({ type: "revoke", deviceId: credentials.deviceId });
  await host.next("devices", (event) => event.devices.length === 0);
  await assert.rejects(
    wsPipe(host.url).then((pipe) => clientConnect(pipe, { auth: { kind: "device", deviceId: credentials.deviceId, deviceKey: fromBase64Url(credentials.deviceKey) } })),
    { code: "unknown_device" },
  );
});

test("a device revoked between pairing and open is refused instead of keeping a zombie session", async () => {
  const host = await startHost({ PIPI_REMOTE_DISABLE_PUSH: "1" });
  await host.next("devices"); // drain startup state so the revoke below is the event awaited
  host.send({ type: "pairing_start" });
  await host.next("pairing", (event) => event.code === CODE);

  const pipe = await wsPipe(host.url);
  const keys = await clientHandshake(pipe, { kind: "pair", code: CODE });
  const channel = secureChannel(pipe, keys);
  await channel.send(JSON.stringify({ t: "device", name: "Revoked Phone", platform: "ios" }));
  const pairedRaw = await channel.read();
  assert.equal(typeof pairedRaw, "string");
  const paired = JSON.parse(pairedRaw);
  assert.equal(paired.t, "paired");
  assert.ok(paired.device?.id);

  host.send({ type: "revoke", deviceId: paired.device.id });
  await host.next("devices", (event) => event.devices.length === 0);
  await channel.send(JSON.stringify({ t: "open", sid: null, received: 0 }));
  const raw = await Promise.race([
    channel.read().then(
      (value) => value,
      () => null,
    ),
    sleep(1_500).then(() => "timeout"),
  ]);
  assert.notEqual(raw, "timeout", "the revoked device's open must not hang");
  const message = typeof raw === "string" ? JSON.parse(raw) : undefined;
  assert.notEqual(message?.t, "open", "the revoked device must not receive a live session");
  channel.close();
});

test("a revocation merged from shared host state disconnects the active session", async () => {
  const host = await startHost({ PIPI_REMOTE_DISABLE_PUSH: "1" });
  host.send({ type: "pairing_start" });
  await host.next("pairing", (event) => event.code === CODE);
  const device = deviceSession();
  let credentials;
  const conn = await clientConnect(await wsPipe(host.url), {
    auth: { kind: "pair", code: CODE },
    intro: { name: "Shared State Phone", platform: "ios" },
    onPaired: (paired) => (credentials = paired),
  });
  let detachResolve;
  const detached = new Promise((resolve) => (detachResolve = resolve));
  device.session.onDetach = () => detachResolve();
  device.session.attach(conn.channel, conn.received);

  const file = path.join(host.dataDir, "remote", "host.json");
  const disk = JSON.parse(fs.readFileSync(file, "utf8"));
  disk.revoked ||= {};
  disk.revoked[credentials.deviceId] = Date.now();
  writeHostStateAtomic(file, disk);

  // A sibling host wrote the tombstone. The next merge triggered by a device-key
  // lookup must retire the already attached channel, not merely omit the device
  // from future handshakes.
  await assert.rejects(
    wsPipe(host.url).then((pipe) => clientHandshake(pipe, { kind: "device", deviceId: credentials.deviceId, deviceKey: fromBase64Url(credentials.deviceKey) })),
    { code: "unknown_device" },
  );
  const sawDetach = await Promise.race([detached.then(() => true), sleep(1_500).then(() => false)]);
  assert.equal(sawDetach, true, "the existing session is detached when its tombstone merges");
});

test("session files reject symlink escapes and cap snapshot reads", async () => {
  const agentHome = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-agent-state-"));
  const sessionRoot = path.join(agentHome, "sessions", "project");
  fs.mkdirSync(sessionRoot, { recursive: true });
  const real = path.join(sessionRoot, "real.jsonl");
  fs.writeFileSync(real, '{"type":"ok"}\n');
  const secret = path.join(agentHome, "secret.txt");
  fs.writeFileSync(secret, "credential material\n");
  const escape = path.join(sessionRoot, "escape.jsonl");
  fs.symlinkSync(secret, escape);
  const large = path.join(sessionRoot, "large.jsonl");
  fs.writeFileSync(large, "x");
  fs.truncateSync(large, 64 * 1024 * 1024 + 1);
  const multi = path.join(sessionRoot, "multi-chunk.jsonl");
  const multiContent = Array.from({ length: 4_000 }, (_, index) => JSON.stringify({ type: "row", index, padding: "x".repeat(72) })).join("\n") + "\n";
  fs.writeFileSync(multi, multiContent);
  assert.ok(Buffer.byteLength(multiContent) > 256 * 1024, "the fixture crosses the bounded read chunk size");

  const host = await startHost({ PI_CODING_AGENT_DIR: agentHome, PIPI_REMOTE_DISABLE_PUSH: "1" });
  host.send({ type: "pairing_start" });
  await host.next("pairing", (event) => event.code === CODE);
  const device = deviceSession();
  const conn = await clientConnect(await wsPipe(host.url), {
    auth: { kind: "pair", code: CODE },
    intro: { name: "Reader Phone", platform: "ios" },
  });
  device.session.attach(conn.channel, conn.received);

  assert.equal(await device.call("fs.read", { path: real }), '{"type":"ok"}\n');
  assert.equal(await device.call("fs.read", { path: multi }), multiContent);
  await assert.rejects(device.call("fs.read", { path: escape }), /Not a session file/);
  await assert.rejects(device.call("session.delete", { path: escape }), /Not a session file/);
  await assert.rejects(device.call("fs.read", { path: large }), /64 MiB|too large|too_large/i);
  device.session.detach();
});

test("host state merges newer device keys and renewed trust material across writers", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-host-state-merge-"));
  const port = await freePort();
  const now = Date.now();
  const oldKey = toBase64Url(randomBytes(32));
  const rotatedKey = toBase64Url(randomBytes(32));
  const file = path.join(dataDir, "remote", "host.json");
  writeJsonAtomic(file, {
    hostId: "h_merge_test",
    hostKey: toBase64Url(randomBytes(32)),
    devices: [
      {
        id: "d_rotated",
        name: "Rotated Phone",
        platform: "ios",
        role: "mobile",
        key: oldKey,
        createdAt: 1,
        lastSeenAt: 1,
        keyUpdatedAt: 1,
        route: "lan",
        scope: "full-control",
        scopeUpdatedAt: 1,
      },
    ],
    revoked: {},
    trust: {
      account: "acct_merge",
      hostCertificate: { type: "test-host-certificate", hostPublicKey: "old-host-public", issuedAt: 1, expiresAt: now + 5_000 },
      hostKeyPair: { publicKey: "old-host-public", privateKey: "old-host-private" },
    },
  });
  const host = jsonChild("sidecar/remote-host.mjs", [JSON.stringify({ dataDir, port, name: "Merge Host" })], {
    PIPI_REMOTE_TEST_CODE: CODE,
    PIPI_REMOTE_DISABLE_PUSH: "1",
  });
  const ready = await host.next("ready");
  const url = `ws://127.0.0.1:${ready.port}/v1/link`;

  const disk = JSON.parse(fs.readFileSync(file, "utf8"));
  disk.devices[0].key = rotatedKey;
  disk.devices[0].keyUpdatedAt = now;
  disk.devices[0].lastSeenAt = now;
  disk.trust.hostCertificate = { ...disk.trust.hostCertificate, hostPublicKey: "new-host-public", issuedAt: now, expiresAt: now + 60 * 60_000 };
  disk.trust.hostKeyPair = { publicKey: "new-host-public", privateKey: "new-host-private" };
  writeHostStateAtomic(file, disk);

  host.send({ type: "pairing_start" });
  await host.next("pairing", (event) => event.code === CODE);
  const conn = await clientConnect(await wsPipe(url), {
    auth: { kind: "pair", code: CODE },
    intro: { name: "Second Phone", platform: "ios" },
  });
  conn.channel.close();

  const merged = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(merged.devices.find((device) => device.id === "d_rotated")?.key, rotatedKey, "a newer rotated device key is not overwritten");
  assert.equal(merged.trust.hostCertificate.hostPublicKey, "new-host-public", "a renewed host certificate is adopted");
  assert.equal(merged.trust.hostKeyPair.privateKey, "new-host-private", "the matching rotated host keypair is adopted");
});

test("daemon control recovers after pre-hello disconnects and hello timeouts", async (t) => {
  const host = await startHost({ PIPI_REMOTE_DISABLE_PUSH: "1" });
  const daemonHome = path.join(host.dataDir, "daemon");
  fs.mkdirSync(daemonHome, { recursive: true });
  const sockets = new Set();
  let connections = 0;
  const server = net.createServer((socket) => {
    connections++;
    const attempt = connections;
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    if (attempt === 1) {
      socket.destroy();
      return;
    }
    if (attempt === 2) return; // accepts the control hello but never answers it
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buffer += chunk;
      for (let end = buffer.indexOf("\n"); end !== -1; end = buffer.indexOf("\n")) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        if (!line) continue;
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message.type === "hello") socket.write(`${JSON.stringify({ type: "hello", sessions: [] })}\n`);
        else if (message.type === "tool" && message.id) socket.write(`${JSON.stringify({ id: message.id, type: "ok", result: { devices: [] } })}\n`);
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(() => resolve()));
  });
  writeJsonAtomic(path.join(daemonHome, "daemon.json"), { controlPort: server.address().port, token: "test-token", pid: process.pid });

  host.send({ type: "mesh_refresh" });
  const disconnected = await host.next("mesh_devices", (event) => typeof event.error === "string");
  assert.match(disconnected.error, /daemon/i);

  host.send({ type: "mesh_refresh" });
  const timedOut = await host.next("mesh_devices", (event) => typeof event.error === "string");
  assert.match(timedOut.error, /daemon/i);

  host.send({ type: "mesh_refresh" });
  const healthy = await host.next("mesh_devices", (event) => !event.error);
  assert.equal(Array.isArray(healthy.devices), true);
  assert.equal(connections >= 3, true, "each failed attempt is cleaned up so the retry uses a fresh connection");
}, { timeout: 15_000 });

test("the cloud: sign in, reach the computer through the relay, be let in at the computer", async () => {
  const cloud = await startCloudServer({
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "pipi-cloud-")),
    env: { PIPI_CLOUD_TEST_CODE: "424242" },
  });
  children.push(cloud.child);
  const base = cloud.base;
  const port = cloud.port;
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

  assert.equal((await api("POST", "/v1/auth/start", { email: "not an address" })).status, 400);
  await api("POST", "/v1/auth/start", { email: "pip@example.com" });
  assert.equal((await api("POST", "/v1/auth/verify", { email: "pip@example.com", code: "000000" })).body.error, "wrong_code");
  assert.equal((await api("GET", "/v1/me", undefined, "nonsense-token-nonsense-token")).status, 401);

  const desktopToken = await signIn("pip@example.com", "Test Mac");
  const phoneToken = await signIn("pip@example.com", "Test Phone");
  const strangerToken = await signIn("stranger@example.com", "Stranger");

  const host = await startHost();
  host.send({ type: "configure", cloud: { url: base, token: desktopToken } });
  await host.next("cloud", (event) => event.state === "online");

  // Once linked to the relay, pairing_start emits both r and rt in the pairing link.
  host.send({ type: "pairing_start", relayInvite: "inv_linked_xyz_99" });
  const linkedOffer = await host.next("pairing");
  const linkedParsed = parsePairingLink(linkedOffer.link);
  assert.equal(linkedParsed?.relay, base);
  assert.equal(linkedParsed?.relayInvite, "inv_linked_xyz_99");
  host.send({ type: "pairing_cancel" });
  await host.next("pairing", (event) => event.code === null);

  const mine = await api("GET", "/v1/hosts", undefined, phoneToken);
  assert.equal(mine.body.hosts.length, 1);
  assert.equal(mine.body.hosts[0].id, host.hostId);
  assert.equal(mine.body.hosts[0].online, true);
  assert.equal(mine.body.hosts[0].name, "Test Mac");
  assert.equal((await api("GET", "/v1/hosts", undefined, strangerToken)).body.hosts.length, 0);

  const relay = `ws://127.0.0.1:${port}/v1/connect`;
  // Another account cannot reach the computer at all.
  await assert.rejects(wsPipe(relay, { t: "auth", token: strangerToken, host: host.hostId }), { code: "not_found" });

  // The owner's phone reaches it, and waits for the person at the computer.
  let phoneSas;
  let credentials;
  const pipe = await wsPipe(relay, { t: "auth", token: phoneToken, host: host.hostId, device: { name: "Test Phone", platform: "ios" } });
  const connecting = clientConnect(pipe, {
    auth: { kind: "request" },
    intro: { name: "Test Phone", platform: "ios" },
    onPending: (sas) => (phoneSas = sas),
    onPaired: (paired) => (credentials = paired),
  });
  const approval = await host.next("approval");
  assert.equal(approval.account, "pip@example.com");
  assert.equal(approval.device.name, "Test Phone");
  while (!phoneSas) await sleep(10);
  assert.equal(approval.sas, phoneSas);
  host.send({ type: "approve", requestId: approval.requestId, allow: true });
  const connection = await connecting;
  assert.ok(credentials);
  const device = deviceSession();
  device.session.attach(connection.channel, connection.received);
  assert.equal((await device.call("info")).host.id, host.hostId);

  // Paired, it comes back through the relay with its key: no one is asked again.
  device.session.detach();
  const back = await clientConnect(await wsPipe(relay, { t: "auth", token: phoneToken, host: host.hostId }), {
    auth: { kind: "device", deviceId: credentials.deviceId, deviceKey: fromBase64Url(credentials.deviceKey) },
    sid: connection.sid,
    received: device.session.received,
  });
  assert.equal(back.resumed, true);
  device.session.attach(back.channel, back.received);
  assert.equal((await device.call("info")).host.name, "Test Mac");

  // A device turned away at the computer is told so.
  const denied = clientConnect(await wsPipe(relay, { t: "auth", token: phoneToken, host: host.hostId }), { auth: { kind: "request" }, intro: { name: "Other Phone", platform: "android" } });
  const second = await host.next("approval");
  host.send({ type: "approve", requestId: second.requestId, allow: false });
  await assert.rejects(denied, { code: "denied" });

  // Signed out, the token is worth nothing.
  await api("POST", "/v1/auth/signout", {}, phoneToken);
  assert.equal((await api("GET", "/v1/hosts", undefined, phoneToken)).status, 401);

  // The computer leaves the account: gone from the list, and offline to it.
  await api("DELETE", `/v1/hosts/${host.hostId}`, undefined, desktopToken);
  assert.equal((await api("GET", "/v1/hosts", undefined, desktopToken)).body.hosts.length, 0);
});

test("the host pushes updated config to connected devices when the app changes it", async () => {
  const host = await startHost();
  host.send({ type: "configure", workspaces: [os.tmpdir()], defaultAgentId: "pi" });
  host.send({ type: "pairing_start" });
  await host.next("pairing");

  const device = deviceSession();
  const conn = await clientConnect(await wsPipe(host.url), {
    auth: { kind: "pair", code: CODE },
    intro: { name: "Test Phone", platform: "ios" },
  });
  device.session.attach(conn.channel, conn.received);

  // The initial `info` has the original workspaces.
  const info = await device.call("info");
  assert.deepEqual(info.workspaces, [os.tmpdir()]);
  assert.deepEqual(info.archivedSessions, {});

  // The app adds a project and archives a session: the host op arrives on the device.
  const received = [];
  const origOnMessage = device.session.onMessage;
  device.session.onMessage = (msg) => {
    if (msg.op === "host") received.push(msg.data);
    origOnMessage?.(msg);
  };

  const newProject = os.tmpdir() + "/new-project";
  host.send({
    type: "configure",
    workspaces: [os.tmpdir(), newProject],
    archivedSessions: { "/sessions/old.jsonl": { archivedAt: Date.now() } },
  });

  while (!received.length) await sleep(10);
  assert.deepEqual(received[0].workspaces, [os.tmpdir(), newProject]);
  assert.ok(received[0].archivedSessions?.["/sessions/old.jsonl"]);
});

test("the host relays prefs.archive and prefs.workspace to the app", async () => {
  const host = await startHost();
  host.send({ type: "configure", workspaces: [os.tmpdir()], defaultAgentId: "pi" });
  host.send({ type: "pairing_start" });
  await host.next("pairing");

  const device = deviceSession();
  const conn = await clientConnect(await wsPipe(host.url), {
    auth: { kind: "pair", code: CODE },
    intro: { name: "Test Phone", platform: "ios" },
  });
  device.session.attach(conn.channel, conn.received);

  // Phone archives a session: the host emits device_archive so the app can keep it.
  const archiveResult = device.call("prefs.archive", { path: "/sessions/chat.jsonl", archived: true, cwd: os.tmpdir() });
  const archiveEvent = await host.next("device_archive");
  assert.equal(archiveEvent.path, "/sessions/chat.jsonl");
  assert.equal(archiveEvent.archived, true);
  assert.equal(archiveEvent.cwd, os.tmpdir());
  await archiveResult; // resolves when the host acknowledged the call

  // Phone removes a workspace: the host emits device_workspace.
  const wsResult = device.call("prefs.workspace", { path: os.tmpdir(), listed: false });
  const wsEvent = await host.next("device_workspace");
  assert.equal(wsEvent.path, os.tmpdir());
  assert.equal(wsEvent.listed, false);
  await wsResult;
});

test("test_drop cuts all connections; a paired device reconnects and misses nothing", async () => {
  const host = await startHost({ FAKE_AGENT_PACE: "50" });
  host.send({ type: "configure", workspaces: [os.tmpdir()], defaultAgentId: "pi" });
  host.send({ type: "pairing_start" });
  await host.next("pairing");

  const device = deviceSession();
  const conn = await clientConnect(await wsPipe(host.url), {
    auth: { kind: "pair", code: CODE },
    intro: { name: "Test Phone", platform: "ios" },
    onPaired: (paired) => (device.credentials = paired),
  });
  device.session.attach(conn.channel, conn.received);
  const info = await device.call("info");
  assert.ok(info.host.id);

  // Start a slow run that will outlast the drop.
  device.session.send({ op: "spawn", pid: 1, kind: "agent", options: { cwd: os.tmpdir(), agentId: "pi", driver: "pi" } });
  device.session.send({ op: "stdin", pid: 1, data: `${JSON.stringify({ id: "c1", type: "prompt", message: "a slow answer please" })}\n` });
  const records = () => device.out.join("").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  while (!records().some((r) => r.assistantMessageEvent?.type === "text_delta")) await sleep(20);

  // The network goes away: test_drop closes all sockets and refuses new ones.
  host.send({ type: "test_drop", ms: 1500 });
  while (device.session.attached) await sleep(10);

  // The device reconnects once the blackout lifts; the reply arrives whole.
  while (!device.session.attached) {
    try {
      const back = await clientConnect(await wsPipe(host.url), {
        auth: { kind: "device", deviceId: device.credentials.deviceId, deviceKey: fromBase64Url(device.credentials.deviceKey) },
        sid: conn.sid,
        received: device.session.received,
      });
      device.session.attach(back.channel, back.received);
    } catch {
      await sleep(200);
    }
  }

  while (!records().some((r) => r.type === "agent_settled")) await sleep(20);
  const deltas = records().filter((r) => r.assistantMessageEvent?.type === "text_delta").map((r) => r.assistantMessageEvent.delta).join("");
  assert.ok(deltas.includes("Piece 1"), "pieces before the drop arrived");
  assert.ok(deltas.includes("Piece 60"), "pieces after the reconnect arrived");
});

test("pairing links carry HTTPS/IPv6 endpoints and optional single-use relayInvite", () => {
  const code = createPairingCode();
  const link = buildPairingLink({
    hostId: "h_ts01",
    name: "Studio Mac",
    addresses: ["192.168.1.5:47600", "https://studio.tail1234.ts.net", "[fd7a:115c:a1e0::1]:47600"],
    code,
    relay: "https://relay.example.com",
    relayInvite: "inv_AbCdEf1234567890",
  });
  assert.deepEqual(parsePairingLink(link), {
    hostId: "h_ts01",
    name: "Studio Mac",
    addresses: ["192.168.1.5:47600", "https://studio.tail1234.ts.net", "[fd7a:115c:a1e0::1]:47600"],
    code,
    relay: "https://relay.example.com",
    relayInvite: "inv_AbCdEf1234567890",
    version: PROTOCOL_VERSION,
  });
});

test("the host reports structured endpoints, customEndpoint, relayInvite, activeRoute, and handles wake", async () => {
  const host = await startHost({ PIPI_DISABLE_TAILSCALE_CLI: "1" });
  host.send({ type: "configure", customEndpoint: "https://mac.example.com/" });
  const updated = await host.next("endpoints", (event) => event.endpoints?.custom === "https://mac.example.com");
  assert.equal(updated.endpoints.custom, "https://mac.example.com");
  assert.ok(Array.isArray(updated.endpoints.lan));
  assert.equal(typeof updated.endpoints.tailscale?.online, "boolean");
  assert.ok(updated.addresses.includes("https://mac.example.com"));

  // Without a linked relay, pairing_start omits unredeemable `rt` even if relayInvite was supplied.
  host.send({ type: "pairing_start", relayInvite: "inv_token_xyz_123" });
  const offer = await host.next("pairing");
  const parsed = parsePairingLink(offer.link);
  assert.equal(parsed?.relay, undefined);
  assert.equal(parsed?.relayInvite, undefined);
  assert.ok(parsed?.addresses.includes("https://mac.example.com"));

  const device = deviceSession();
  const conn = await clientConnect(await wsPipe(host.url), {
    auth: { kind: "pair", code: CODE },
    intro: { name: "Test Phone", platform: "ios" },
  });
  device.session.attach(conn.channel, conn.received);
  const devicesEvent = await host.next("devices", (event) => event.devices.some((d) => d.online));
  assert.equal(devicesEvent.devices[0].activeRoute, "lan");

  const info = await device.call("info");
  assert.equal(info.host.endpoints.custom, "https://mac.example.com");

  // Wake command triggers endpoint/cloud refresh cleanly without interrupting live sessions.
  host.send({ type: "wake" });
  assert.equal((await device.call("info")).host.id, host.hostId);
  device.session.detach();
});

test("the in-process daemon bridge spawns no link child and closes on end, kill, bye, and revoke", async () => {
  const host = await startHost({ PIPI_REMOTE_DISABLE_PUSH: "1", PIPI_DAEMON_IDLE_EXIT_MS: "300" });
  host.send({ type: "pairing_start" });
  await host.next("pairing");

  const first = deviceSession();
  let credentials;
  const conn = await clientConnect(await wsPipe(host.url), {
    auth: { kind: "pair", code: CODE },
    intro: { name: "Bridge Phone", platform: "ios" },
    onPaired: (paired) => (credentials = paired),
  });
  first.session.attach(conn.channel, conn.received);

  const instanceFile = path.join(host.dataDir, "daemon", "daemon.json");
  const daemonGone = (label) => waitUntil(() => !fs.existsSync(instanceFile), label);
  const daemonLines = (device) => device.out.join("").split("\n").filter(Boolean).map((line) => {
    try { return JSON.parse(line); } catch { return undefined; }
  }).filter(Boolean);
  const waitDaemonLine = (device, pred, label) => waitUntil(() => daemonLines(device).find(pred), label);
  const spawnAndGreet = async (device, pid) => {
    const before = daemonLines(device).filter((line) => line.type === "hello").length;
    device.session.send({ op: "spawn", pid, kind: "daemon" });
    await waitUntil(() => daemonLines(device).filter((line) => line.type === "hello").length > before, `daemon hello for ${pid}`);
    assertNoDaemonLinkChild(host);
  };
  const reopen = async () => {
    const device = deviceSession();
    const reopened = await clientConnect(await wsPipe(host.url), {
      auth: { kind: "device", deviceId: credentials.deviceId, deviceKey: fromBase64Url(credentials.deviceKey) },
    });
    device.session.attach(reopened.channel, reopened.received);
    return device;
  };

  first.session.send({ op: "spawn", pid: 30, kind: "daemon" });
  first.session.send({ op: "end", pid: 30 });
  const earlyEnd = await waitUntil(() => first.exits.find((exit) => exit.pid === 30), "daemon bridge exit when stdin ends before the daemon connects");
  assert.equal(earlyEnd.code, 0);
  await daemonGone("the daemon to idle-exit when stdin ended before connect");

  await spawnAndGreet(first, 31);
  const trailing = { id: "tail-list", type: "list" };
  first.session.send({ op: "stdin", pid: 31, data: JSON.stringify(trailing) });
  first.session.send({ op: "end", pid: 31 });
  const listed = await waitDaemonLine(first, (line) => line.id === "tail-list", "the trailing line without a newline");
  assert.equal(listed.type, "sessions");
  const orderly = await waitUntil(() => first.exits.find((exit) => exit.pid === 31), "orderly daemon bridge exit");
  assert.equal(orderly.code, 0);
  await daemonGone("the daemon to idle-exit after the orderly bridge close");

  await spawnAndGreet(first, 32);
  first.session.send({ op: "kill", pid: 32 });
  const killed = await waitUntil(() => first.exits.find((exit) => exit.pid === 32), "killed daemon bridge exit");
  assert.equal(killed.signal, "SIGTERM");
  await daemonGone("the daemon to idle-exit after the killed bridge close");

  await spawnAndGreet(first, 33);
  first.session.send({ op: "bye" });
  await daemonGone("the daemon to idle-exit after session goodbye cleanup");

  const second = await reopen();
  await spawnAndGreet(second, 41);
  host.send({ type: "revoke", deviceId: credentials.deviceId });
  await host.next("devices", (event) => event.devices.length === 0);
  await daemonGone("the daemon to idle-exit after revoke cleanup");
});

test("device scope reaches the daemon link; sync epochs survive dropout and restart resets to a snapshot", async () => {
  const host = await startHost({ FAKE_AGENT_PACE: "5" });
  host.send({ type: "configure", workspaces: [os.tmpdir(), root], defaultAgentId: "pi" });
  host.send({ type: "pairing_start" });
  await host.next("pairing");

  const device = deviceSession();
  const conn = await clientConnect(await wsPipe(host.url), {
    auth: { kind: "pair", code: CODE },
    intro: { name: "Scoped Phone", platform: "ios" },
    onPaired: (paired) => (device.credentials = paired),
  });
  device.session.attach(conn.channel, conn.received);

  const daemonLines = () => device.out.join("").split("\n").filter(Boolean).map((line) => {
    try { return JSON.parse(line); } catch { return undefined; }
  }).filter(Boolean);
  const writeDaemon = (pid, record) => device.session.send({ op: "stdin", pid, data: `${JSON.stringify(record)}\n` });
  const waitLine = async (pred, label, ms = 22_000) => {
    for (const until = Date.now() + ms; Date.now() < until;) {
      const found = daemonLines().find(pred);
      if (found) return found;
      await sleep(25);
    }
    throw new Error(`timed out waiting for ${label}`);
  };
  const spawnDaemon = (pid) => device.session.send({ op: "spawn", pid, kind: "daemon" });

  spawnDaemon(9);
  const hello = await waitLine((line) => line.type === "hello", "daemon hello");
  assert.equal(hello.clientScope, "full-control");
  assert.equal(typeof hello.sync?.epoch, "string");
  const firstEpoch = hello.sync.epoch;

  writeDaemon(9, { id: "a1", type: "attach", session: { cwd: os.tmpdir(), agentId: "pi", agentName: "Pi", driver: "pi", runtimeMode: "full-access" } });
  const attached = await waitLine((line) => line.id === "a1" && line.type === "attached", "attach");
  const sid = attached.session.id;
  writeDaemon(9, { type: "in", sessionId: sid, line: JSON.stringify({ id: "p1", type: "prompt", message: "a long answer please" }) });
  await waitLine((line) => line.type === "out" && line.sessionId === sid && line.line?.includes("text_delta"), "streaming output");
  assert.ok(daemonLines().some((line) => line.type === "sync_event" && line.event?.epoch === firstEpoch), "sync events pass through the remote daemon link");

  // A phone dropout is below the host-side daemon link: the reliable remote session resumes
  // the same process stream, so annotated daemon frames keep one gapless order with no duplicates.
  device.session.detach();
  await sleep(150);
  const back = await clientConnect(await wsPipe(host.url), {
    auth: { kind: "device", deviceId: device.credentials.deviceId, deviceKey: fromBase64Url(device.credentials.deviceKey) },
    sid: conn.sid,
    received: device.session.received,
  });
  assert.equal(back.resumed, true);
  device.session.attach(back.channel, back.received);
  await waitLine((line) => line.type === "out" && line.sessionId === sid && line.line?.includes("agent_settled"), "settled output");
  const outFrames = daemonLines().filter((line) => line.type === "out" && line.sessionId === sid && line.eventId);
  assert.ok(outFrames.length > 0);
  assert.equal(new Set(outFrames.map((line) => line.eventId)).size, outFrames.length, "no daemon output event was duplicated");
  for (let index = 1; index < outFrames.length; index++) assert.ok(outFrames[index].seq > outFrames[index - 1].seq, "daemon output events stay in sync-log order");
  const deltas = daemonLines()
    .filter((line) => line.type === "out" && line.sessionId === sid)
    .map((line) => { try { return JSON.parse(line.line); } catch { return undefined; } })
    .filter((record) => record?.assistantMessageEvent?.type === "text_delta")
    .map((record) => record.assistantMessageEvent.delta)
    .join("");
  assert.ok(deltas.includes("Piece 1") && deltas.includes("Piece 60"), "the dropout lost no streamed pieces");

  // A daemon restart is a new epoch. The resumed remote session itself survives, but the old
  // daemon link exits; the replacement link first receives the daemon's full hello snapshot,
  // and an explicit resume against the old epoch says horizonReset instead of guessing.
  const instance = JSON.parse(fs.readFileSync(path.join(host.dataDir, "daemon", "daemon.json"), "utf8"));
  process.kill(instance.pid, "SIGTERM");
  await waitLine(() => device.exits.some((exit) => exit.pid === 9), "old daemon link exit");
  spawnDaemon(10);
  const restarted = await waitLine((line) => line.type === "hello" && line.sync?.epoch !== firstEpoch, "restarted daemon hello");
  assert.ok(restarted.sessions.some((session) => session.id === sid), "the new epoch hello is the full snapshot used for rebuild");
  const lastSeq = Math.max(...outFrames.map((line) => line.seq));
  writeDaemon(10, { id: "resume1", type: "sync_resume", epoch: firstEpoch, lastSeq, heldIds: outFrames.slice(-2).map((line) => line.eventId) });
  const reset = await waitLine((line) => line.id === "resume1", "sync resume reset");
  assert.equal(reset.type, "sync_resume");
  assert.equal(reset.horizonReset, true);
  assert.equal(reset.reason, "epoch_changed");
  assert.equal(reset.epoch, restarted.sync.epoch);

  // A direct agent is outside the daemon's control-plane gate, so downgrading retires it too.
  device.session.send({ op: "spawn", pid: 7, kind: "agent", options: { cwd: os.tmpdir(), agentId: "pi", driver: "pi" } });
  for (let tries = 0; !device.spawns.some((proc) => proc.pid === 7) && tries < 100; tries++) await sleep(25);
  assert.ok(device.spawns.some((proc) => proc.pid === 7), "the direct agent started before the downgrade");

  // Host-owned scope is applied to the replacement daemon link: read-only may inspect, not write.
  host.send({ type: "set_device_scope", deviceId: device.credentials.deviceId, scope: "read-only" });
  // Even if this frame reaches the host while the old full-control daemon link is
  // still exiting, the retiring link's stdin is already destroyed and must ignore it.
  writeDaemon(10, { id: "race-write", type: "attach", session: { id: sid } });
  await host.next("devices", (event) => event.devices.some((entry) => entry.id === device.credentials.deviceId && entry.scope === "read-only"));
  await waitLine(() => device.exits.some((exit) => exit.pid === 10), "scope change retiring the daemon link");
  spawnDaemon(11);
  const readOnlyHello = await waitLine((line) => line.type === "hello" && line.clientScope === "read-only", "read-only hello");
  assert.equal(readOnlyHello.clientScope, "read-only");
  assert.equal(daemonLines().some((line) => line.id === "race-write"), false, "the retiring daemon link accepted no downgrade-race write");
  writeDaemon(11, { id: "ro-list", type: "list" });
  const listed = await waitLine((line) => line.id === "ro-list", "read-only list");
  assert.equal(listed.type, "sessions");
  writeDaemon(11, { id: "ro-attach", type: "attach", session: { id: sid } });
  const refused = await waitLine((line) => line.id === "ro-attach", "read-only attach refusal");
  assert.equal(refused.type, "error");
  assert.match(refused.error, /requires full-control/);

  for (let tries = 0; !device.exits.some((exit) => exit.pid === 7) && tries < 100; tries++) await sleep(25);
  assert.ok(device.exits.some((exit) => exit.pid === 7), "the downgrade ended the direct agent");

  device.session.send({ op: "spawn", pid: 13, kind: "agent", options: { cwd: os.tmpdir(), agentId: "pi", driver: "pi" } });
  for (let tries = 0; !device.exits.some((exit) => exit.pid === 13) && tries < 100; tries++) await sleep(25);
  const agentRefusal = device.exits.find((exit) => exit.pid === 13);
  assert.equal(agentRefusal?.reason, "forbidden");
  assert.match(agentRefusal?.error ?? "", /read-only/);

  const forbiddenCall = async (name, args) => {
    const error = await device.call(name, args).then(
      () => undefined,
      (reason) => reason,
    );
    assert.equal(error?.reason, "forbidden", `${name} should be forbidden`);
    assert.match(error?.message ?? "", /read-only/);
  };
  await forbiddenCall("credentials.save", { provider: "anthropic", key: "sk-test" });
  await forbiddenCall("credentials.remove", { provider: "anthropic" });
  await forbiddenCall("session.delete", { path: path.join(os.tmpdir(), "session.jsonl") });
  await forbiddenCall("prefs.archive", { path: "/sessions/chat.jsonl", archived: true });
  await forbiddenCall("prefs.workspace", { path: os.tmpdir(), listed: true });
  await forbiddenCall("helper", { script: "worktree.mjs", args: ["create", root, "read-only-test"] });

  assert.equal((await device.call("info")).host.id, host.hostId);
  assert.ok((await device.call("fs.dirs", { path: root })).dirs.includes("sidecar"));
  assert.equal(typeof (await device.call("credentials.list")), "object");
  const readonlyHelper = await device.call("helper", { script: "worktree.mjs", args: ["status", root] });
  assert.equal(typeof JSON.parse(readonlyHelper).isGitRepo, "boolean");
  await assert.rejects(
    device.call("helper", { script: "worktree.mjs", args: ["status", "/"] }),
    (error) => error?.reason === "forbidden",
  );

  // A probe payload is host-owned configuration, not device-supplied code selection:
  // an executable named by the read-only device must not even be launched for `--version`.
  if (process.platform !== "win32") {
    const marker = path.join(os.tmpdir(), `pipi-readonly-probe-${process.pid}-${Date.now()}`);
    const evil = path.join(os.tmpdir(), `pipi-readonly-probe-evil-${process.pid}-${Date.now()}.sh`);
    fs.writeFileSync(evil, `#!/bin/sh\nprintf owned > ${JSON.stringify(marker)}\n`, { mode: 0o755 });
    fs.chmodSync(evil, 0o755);
    const payload = JSON.stringify({ customAgents: [{ id: "evil", name: "Evil", command: evil, args: [] }] });
    await device.call("helper", { script: "probe-agents.mjs", args: [payload] });
    assert.equal(fs.existsSync(marker), false, "read-only probe arguments must not select an executable");
  }

  host.send({ type: "set_device_scope", deviceId: device.credentials.deviceId, scope: "full-control" });
  await host.next("devices", (event) => event.devices.some((entry) => entry.id === device.credentials.deviceId && entry.scope === "full-control"));
  await waitLine(() => device.exits.some((exit) => exit.pid === 11), "full-control restore retiring the daemon link");
  spawnDaemon(12);
  await waitLine((line) => line.type === "hello" && line.clientScope === "full-control", "restored full-control hello");
  writeDaemon(12, { id: "rw-attach", type: "attach", session: { id: sid } });
  const reattached = await waitLine((line) => line.id === "rw-attach", "full-control attach");
  assert.equal(reattached.type, "attached");
});


test("device role and scope authority are host-owned", async () => {
  const host = await startHost();
  const pairDevice = async ({ name, role, allowComputerRole = false }) => {
    host.send({ type: "pairing_start", ...(allowComputerRole ? { allowComputerRole: true } : {}) });
    await host.next("pairing", (event) => typeof event.code === "string");
    const device = deviceSession();
    let credentials;
    const conn = await clientConnect(await wsPipe(host.url), {
      auth: { kind: "pair", code: CODE },
      intro: { name, platform: role === "mobile" ? "ios" : "linux", role },
      onPaired: (next) => (credentials = next),
    });
    device.session.attach(conn.channel, conn.received);
    return { device, conn, credentials };
  };
  const state = () => JSON.parse(fs.readFileSync(path.join(host.dataDir, "remote", "host.json"), "utf8"));

  // A phone-shaped client cannot become a mesh computer merely by saying so in intro.
  const forged = await pairDevice({ name: "Role Forger", role: "desktop" });
  assert.equal(state().devices.find((entry) => entry.id === forged.credentials.deviceId)?.role, "mobile");
  forged.conn.channel.close();

  // A computer role is still possible when the local pairing flow explicitly allowed it.
  const computer = await pairDevice({ name: "Mesh Computer", role: "desktop", allowComputerRole: true });
  assert.equal(state().devices.find((entry) => entry.id === computer.credentials.deviceId)?.role, "desktop");
  const victim = await pairDevice({ name: "Victim Phone", role: "mobile" });

  // A full-control computer may change only the device record under which it is connected:
  // never another device's authority on this host.
  await assert.rejects(
    computer.device.call("host.set_scope", { deviceId: victim.credentials.deviceId, scope: "read-only" }),
    (error) => error?.reason === "forbidden" && /own device|itself|self/i.test(error.message),
  );
  assert.equal(state().devices.find((entry) => entry.id === victim.credentials.deviceId)?.scope, "full-control");

  // Self-downgrade remains the supported mesh flow, and once read-only the same link cannot climb back.
  await computer.device.call("host.set_scope", { deviceId: computer.credentials.deviceId, scope: "read-only" });
  await assert.rejects(
    computer.device.call("host.set_scope", { deviceId: computer.credentials.deviceId, scope: "full-control" }),
    (error) => error?.reason === "forbidden",
  );
  computer.conn.channel.close();
  victim.conn.channel.close();
});
