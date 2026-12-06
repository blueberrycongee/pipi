// Personal multi-computer Agent Mesh acceptance: two standalone remote hosts pair
// over the same E2EE channel phones use, one daemon sees the other in
// devices_list, and session tools route across the mesh with scope enforced.
//
//   node --test dev/mesh-mcp.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { connectDaemon } from "../sidecar/daemon-client.mjs";
import { pairPeer } from "../sidecar/mesh-client.mjs";
import { RemoteHostControl } from "../sidecar/remote-host-client.mjs";
import { tempDir } from "../tests/node-temp.mjs";
import { freePort } from "./test-net.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const children = [];
const controls = [];
const tempDirs = [];
const daemonHomes = [];
after(async () => {
  for (const control of controls) {
    try { control.close(); } catch {}
  }
  for (const child of children) {
    try { child.kill(); } catch {}
  }
  for (const home of daemonHomes) {
    try {
      const info = JSON.parse(fs.readFileSync(path.join(home, "daemon.json"), "utf8"));
      if (info?.pid) process.kill(info.pid, "SIGTERM");
    } catch {}
  }
  await sleep(100);
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const CODE = "TESTC0DE2345";

function jsonChild(args, env) {
  const child = spawn(process.execPath, [path.join(root, "sidecar/remote-host.mjs"), ...args], {
    env: { ...process.env, PIPI_REMOTE_TEST_CODE: CODE, PIPI_REMOTE_TEST_AGENT: path.join(root, "dev/fake-rpc-agent.mjs"), ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  children.push(child);
  const lines = [];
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
      else lines.push(event);
    }
  });
  return {
    child,
    stderr: async () => new Promise((resolve) => child.stderr.on("close", () => resolve(""))),
    next(type, ms = 8_000) {
      const match = (event) => event.type === type;
      const at = lines.findIndex(match);
      if (at >= 0) return Promise.resolve(lines.splice(at, 1)[0]);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no ${type} event`)), ms);
        waiting.push({ match, resolve: (event) => (clearTimeout(timer), resolve(event)) });
      });
    },
  };
}

async function startNode(name) {
  const preferredPort = await freePort();
  const dataDir = tempDir(`pipi-mesh-${name}-`);
  tempDirs.push(dataDir);
  const workspace = path.join(dataDir, "project");
  const daemonHome = path.join(dataDir, "daemon");
  daemonHomes.push(daemonHome);
  fs.mkdirSync(workspace, { recursive: true });
  // Give each simulated computer its own sandboxed HOME so the daemon's
  // workspace-hygiene filter treats `<dataDir>/project` as a real project
  // instead of an ephemeral `$TMPDIR` scratch directory.
  const host = jsonChild([JSON.stringify({ dataDir, port: preferredPort, name }), "--standalone"], { HOME: dataDir });
  const ready = await host.next("ready");
  assert.equal(ready.role, "headless");
  const control = await RemoteHostControl.connect(dataDir);
  controls.push(control);
  control.send({ type: "configure", workspaces: [workspace], defaultAgentId: "pi", name });
  const prevHome = process.env.HOME;
  process.env.HOME = dataDir;
  let daemon;
  try {
    daemon = await connectDaemon({ home: daemonHome, kind: "cli" });
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
  }
  controls.push(daemon);
  await daemonOp(daemon, "config", {
    agents: [{ id: "pi", name: "Pi", driver: "pi", available: true, enabled: true, supportedRuntimeModes: ["full-access"] }],
    allowAgentTools: true,
    worktreeDefault: false,
    mobileBeta: true,
  });
  return { ...host, dataDir, workspace, control, daemon, port: ready.port, hostId: ready.hostId };
}

async function daemonOp(daemon, type, payload = {}, timeoutMs = 15_000) {
  const id = `t${Math.random().toString(36).slice(2)}`;
  const result = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`daemon did not answer ${type}`)), timeoutMs);
    const onLine = (msg) => {
      if (msg.id !== id) return;
      clearTimeout(timer);
      if (msg.type === "error") reject(new Error(msg.error));
      else resolve(msg.result ?? msg);
    };
    daemon.onLine(onLine);
  });
  daemon.send({ id, type, ...payload });
  return result;
}

async function daemonTool(daemon, name, args = {}) {
  return daemonOp(daemon, "tool", { name, args });
}

async function waitFor(fn, label, timeoutMs = 10_000) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeoutMs) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) { last = error; }
    await sleep(150);
  }
  throw new Error(`timed out waiting for ${label}${last ? `: ${last.message}` : ""}`);
}

test("mesh peers pair, appear in devices_list, and session tools route end-to-end", async () => {
  const a = await startNode("MeshA");
  const b = await startNode("MeshB");

  b.control.send({ type: "pairing_start", allowComputerRole: true });
  const pairing = await b.next("pairing");
  assert.equal(pairing.code, CODE);
  const peer = await pairPeer({ dataDir: a.dataDir, input: "", address: `127.0.0.1:${b.port}`, code: CODE, role: "headless", name: "MeshA" });
  assert.equal(peer.id, b.hostId);
  assert.equal(peer.role, "headless");
  assert.ok(fs.existsSync(path.join(a.dataDir, "remote", "peers.json")));

  const devices = await waitFor(async () => {
    const result = await daemonTool(a.daemon, "devices_list");
    const remote = result.devices.find((device) => device.id === b.hostId);
    return remote?.online ? result.devices : undefined;
  }, "the mesh peer to come online");
  const remote = devices.find((device) => device.id === b.hostId);
  assert.equal(remote.name, "MeshB");
  assert.equal(remote.role, "headless");
  assert.equal(remote.scope, "full-control");
  assert.equal(remote.online, true);
  assert.equal(remote.route, "lan");
  assert.ok(devices.some((device) => device.self));

  const workspaces = await daemonTool(a.daemon, "workspaces_list", { device: "MeshB" });
  assert.equal(workspaces.remote, true);
  assert.equal(workspaces.device, b.hostId);
  const serialized = JSON.stringify(workspaces);
  assert.ok(serialized.includes("project"), serialized);

  const agents = await daemonTool(a.daemon, "agents_list", { device: b.hostId });
  assert.equal(agents.remote, true);
  assert.ok(Array.isArray(agents.agents) || Array.isArray(agents.result?.agents));

  const started = await daemonTool(a.daemon, "session_start", {
    device: "MeshB",
    agent: "pi",
    cwd: b.workspace,
    message: "hello mesh",
    title: "Mesh acceptance",
    worktree: false,
    detached: true,
  });
  assert.equal(started.remote, true);
  assert.equal(started.device, b.hostId);
  const sessionId = started.sessionId || started.id || started.result?.id || started.result?.sessionId;
  assert.ok(sessionId, JSON.stringify(started));

  const read = await waitFor(async () => {
    const result = await daemonTool(a.daemon, "session_read", { device: "MeshB", session: sessionId });
    return JSON.stringify(result).length > 20 ? result : undefined;
  }, "a remote session_read result");
  assert.equal(read.remote, true);
  assert.equal(read.device, b.hostId);

  const sent = await daemonTool(a.daemon, "session_send", { device: "MeshB", session: sessionId, message: "still there?" });
  assert.equal(sent.remote, true);
  const stopped = await daemonTool(a.daemon, "session_stop", { device: "MeshB", session: sessionId });
  assert.equal(stopped.remote, true);

  // A host-owned read-only scope is enforced at the receiving host, not merely
  // hidden by the caller: remote writes are refused while reads still work.
  b.control.send({ type: "set_device_scope", deviceId: peer.deviceId, scope: "read-only" });
  await sleep(150);
  await assert.rejects(
    daemonTool(a.daemon, "session_start", { device: "MeshB", agent: "pi", cwd: b.workspace, message: "must not run", worktree: false, detached: true }),
    /forbidden|read-only|full-control/i,
  );
  const remoteSessions = await daemonTool(a.daemon, "sessions_list", { device: "MeshB" });
  assert.equal(remoteSessions.remote, true);
}, { timeout: 45_000 });
