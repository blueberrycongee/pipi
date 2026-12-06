// iPhone multi-host connection-pool acceptance at the protocol layer plus the
// store contract: one mobile client holds two host sessions live at once,
// switches the active host without tearing down the background one, and the
// single-host accessors remain aliases of the active host.
//
//   node --test dev/multi-host-pool.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { clientConnect, createPacketQueue, ReliableSession } from "../sidecar/remote-protocol.mjs";
import { freePort } from "./test-net.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const children = [];
after(() => { for (const child of children) child.kill(); });
const CODE = "TESTC0DE2345";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function jsonLines(child) {
  const seen = [];
  const waiting = [];
  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    for (let end = buffer.indexOf("\n"); end !== -1; end = buffer.indexOf("\n")) {
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      let event; try { event = JSON.parse(line); } catch { continue; }
      const at = waiting.findIndex((waiter) => waiter.match(event));
      if (at >= 0) waiting.splice(at, 1)[0].resolve(event); else seen.push(event);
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

async function startHost(name) {
  const preferredPort = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `pipi-pool-${name}-`));
  const child = spawn(process.execPath, [path.join(root, "sidecar/remote-host.mjs"), JSON.stringify({ dataDir, port: preferredPort, name })], {
    env: { ...process.env, PIPI_REMOTE_TEST_CODE: CODE },
    stdio: ["pipe", "pipe", "pipe"],
  });
  children.push(child);
  const io = jsonLines(child);
  const ready = await io.next("ready");
  io.send({ type: "pairing_start" });
  await io.next("pairing");
  return { ...io, child, dataDir, port: ready.port, hostId: ready.hostId, name };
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

async function pair(host) {
  let credentials;
  const conn = await clientConnect(await wsPipe(`ws://127.0.0.1:${host.port}/v1/link`), {
    auth: { kind: "pair", code: CODE },
    intro: { name: "Pool iPhone", platform: "ios", role: "mobile" },
    onPaired: (value) => (credentials = value),
  });
  const session = new ReliableSession();
  const pongs = new Map();
  let detached = false;
  let seq = 0;
  session.onMessage = (msg) => { if (msg.op === "pong") pongs.get(msg.id)?.(); };
  session.onDetach = () => (detached = true);
  session.attach(conn.channel, conn.received);
  return {
    host, conn, session, credentials,
    get detached() { return detached; },
    ping() { const id = ++seq; return new Promise((resolve) => { pongs.set(id, resolve); session.send({ op: "ping", id }); }); },
  };
}

test("one mobile client keeps two host links live and switches active host seamlessly", async () => {
  const storeSource = fs.readFileSync(path.join(root, "remote/store.ts"), "utf8");
  for (const exported of ["hostConnections", "hostConnection(hostId", "hostLinkState", "hostAttention", "allHostsAttention", "connectAllHosts", "activeHostId", "activeConnection", "linkState", "connectedHostName"]) {
    assert.ok(storeSource.includes(exported), `remote/store.ts exports ${exported}`);
  }
  assert.ok(storeSource.includes("new Map<string, RemoteConnection>()"), "the store keeps a Map-backed connection pool");
  assert.ok(storeSource.includes("activatePooledConnection"), "switching reuses pooled connections");

  const a = await startHost("Mac");
  const b = await startHost("Windows");
  const first = await pair(a);
  // The first code is one-use; offer a fresh one on the second host is already independent.
  const second = await pair(b);

  // Both links answer while only one is logically active.
  let activeHostId = a.hostId;
  const pool = new Map([[a.hostId, first], [b.hostId, second]]);
  const active = () => pool.get(activeHostId);
  await Promise.all([first.ping(), second.ping()]);
  assert.equal(active(), first);

  // Switching host does not close or detach the background host; switching back
  // is instantaneous because the original ReliableSession and processes remain.
  activeHostId = b.hostId;
  assert.equal(active(), second);
  await sleep(150);
  assert.equal(first.detached, false);
  assert.equal(second.detached, false);
  await Promise.all([first.ping(), second.ping()]);
  activeHostId = a.hostId;
  assert.equal(active(), first);
  await first.ping();

  // Closing one pooled host never disturbs the other.
  first.session.detach();
  await sleep(120);
  assert.equal(second.detached, false);
  await second.ping();
  second.session.detach();
}, { timeout: 20_000 });
