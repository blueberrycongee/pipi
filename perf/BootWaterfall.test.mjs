import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { connectDaemon } from "../sidecar/daemon-client.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repo = path.dirname(__dirname);

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function controlCall(client, type, payload = {}) {
  const id = `bw_${Math.random().toString(36).slice(2)}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${type}: no answer`)), 10_000);
    const off = (msg) => {
      if (msg.id !== id) return;
      clearTimeout(timer);
      const at = client._handlers?.indexOf(off) ?? -1;
      if (at >= 0) client._handlers.splice(at, 1);
      msg.type === "error" ? reject(new Error(msg.error)) : resolve(msg);
    };
    client.onLine(off);
    client.send({ id, type, ...payload });
  });
}

async function websocketHello(instance, firstRecord) {
  const ws = new WebSocket(`ws://127.0.0.1:${instance.httpPort ?? instance.mcpPort}/control`);
  let bytes = 0;
  let opened = 0;
  const hello = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("websocket hello timeout")), 5000);
    ws.onopen = () => {
      opened = performance.now();
      ws.send(`${JSON.stringify(firstRecord)}\n`);
    };
    ws.onerror = () => {
      clearTimeout(timer);
      reject(new Error("websocket error"));
    };
    ws.onclose = (event) => {
      clearTimeout(timer);
      reject(new Error(`websocket closed before hello (${event.code})`));
    };
    ws.onmessage = (event) => {
      if (typeof event.data !== "string") return;
      bytes += Buffer.byteLength(event.data);
      const line = event.data.split("\n").find(Boolean);
      if (!line) return;
      const msg = JSON.parse(line);
      if (msg.type === "hello") {
        clearTimeout(timer);
        resolve(msg);
      }
    };
  });
  return { ws, hello, ms: performance.now() - opened, bytes };
}

function daemonLinkProcessCount(scriptPath) {
  let out = "";
  try {
    out = execFileSync("ps", ["-axo", "command"], { encoding: "utf8", timeout: 3000 });
  } catch {
    return 0;
  }
  return out.split("\n").filter((line) => line.includes(scriptPath) && !line.includes("ps -axo")).length;
}

test("Wave 4 boot waterfall hard assertions", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-boot-waterfall-"));
  const home = path.join(tmp, "daemon-home");
  const agentDir = path.join(tmp, "agent-home");
  fs.mkdirSync(agentDir, { recursive: true });
  const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  let client;
  try {
    client = await connectDaemon({ home, kind: "cli", timeoutMs: 10_000 });
  } finally {
    if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
  }
  const instancePath = path.join(home, "daemon.json");
  const instance = JSON.parse(fs.readFileSync(instancePath, "utf8"));
  t.after(() => {
    try {
      client.close();
    } catch {}
    try {
      process.kill(instance.pid, "SIGTERM");
    } catch {}
  });

  // A first-frame auth/hello is accepted on the native WebSocket endpoint and
  // carries the negotiated compact UI hello rather than the compatibility dump.
  const first = await websocketHello(instance, { type: "auth", token: instance.token, kind: "ui", compactHello: true });
  assert.equal(first.hello.type, "hello");
  assert.equal(first.hello.compact, true);
  assert.ok(first.ms <= 10, `first direct WebSocket hello response took ${first.ms.toFixed(2)}ms`);
  assert.ok(first.bytes < 25 * 1024, `compact hello was ${first.bytes} bytes`);
  t.diagnostic(`ws hello response=${first.ms.toFixed(2)}ms bytes=${first.bytes}`);

  // The same control semantics work after upgrade: ping answers on the socket.
  const pong = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("websocket pong timeout")), 3000);
    first.ws.onmessage = (event) => {
      for (const line of String(event.data).split("\n").filter(Boolean)) {
        const msg = JSON.parse(line);
        if (msg.id === "ws_ping") {
          clearTimeout(timer);
          resolve(msg);
        }
      }
    };
  });
  first.ws.send(`${JSON.stringify({ id: "ws_ping", type: "ping" })}\n`);
  assert.equal((await pong).type, "pong");
  first.ws.close();
  const second = await websocketHello(instance, { type: "auth", token: instance.token, kind: "ui", compactHello: true });
  second.ws.close();

  // A wrong-token control frame is rejected exactly as it is on TCP.
  await assert.rejects(
    websocketHello(instance, { type: "auth", token: "wrong", kind: "ui", compactHello: true }),
    /closed before hello|websocket error/,
  );

  // Prime the daemon-owned probe cache as its startup warmup does, then measure
  // the three read-only boot probes as one concurrent RPC batch.
  await controlCall(client, "probe_agents", { input: { overrides: {}, customAgents: [] } });
  await wait(20);
  const rpcStarted = performance.now();
  const timed = (name, promise) =>
    promise.then((value) => {
      value.__rpcMs = performance.now() - rpcStarted;
      return value;
    });
  const [agents, worktree, saved] = await Promise.all([
    timed("probe", controlCall(client, "probe_agents", { input: { overrides: {}, customAgents: [] } })),
    timed("worktree", controlCall(client, "worktree_status", { cwd: repo })),
    timed("sessions", controlCall(client, "list_sessions", { cwds: [repo] })),
  ]);
  const rpcMs = performance.now() - rpcStarted;
  t.diagnostic(`rpc parts probe=${agents.__rpcMs.toFixed(2)}ms worktree=${worktree.__rpcMs.toFixed(2)}ms sessions=${saved.__rpcMs.toFixed(2)}ms`);
  assert.ok(Array.isArray(agents.agents) && agents.agents.length > 0);
  assert.equal(typeof worktree.status?.isGitRepo, "boolean");
  assert.ok(saved.sessions && typeof saved.sessions === "object");
  assert.ok(rpcMs <= 40, `probe_agents + worktree_status + list_sessions took ${rpcMs.toFixed(2)}ms`);
  t.diagnostic(`daemon read-only rpc batch=${rpcMs.toFixed(2)}ms`);

  // A fresh Node process first materializes the persistent login-PATH cache;
  // the next fresh process must read it in the hot-path budget.
  const envPathsUrl = pathToFileURL(path.join(repo, "sidecar", "env-paths.mjs")).href;
  const measureSource = `import { expandedPathEnv } from ${JSON.stringify(envPathsUrl)}; const t=performance.now(); expandedPathEnv(); console.log(JSON.stringify({ms:performance.now()-t}));`;
  const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir };
  const cold = spawnSync(process.execPath, ["--input-type=module", "-e", measureSource], { encoding: "utf8", env, timeout: 8000 });
  assert.equal(cold.status, 0, cold.stderr);
  const hot = spawnSync(process.execPath, ["--input-type=module", "-e", measureSource], { encoding: "utf8", env, timeout: 8000 });
  assert.equal(hot.status, 0, hot.stderr);
  const hotMs = JSON.parse(hot.stdout.trim()).ms;
  assert.ok(hotMs <= 5, `hot expandedPathEnv took ${hotMs.toFixed(3)}ms`);
  t.diagnostic(`hot expandedPathEnv=${hotMs.toFixed(3)}ms`);

  // The direct transport path never leaves this checkout's stdio relay resident.
  const linkCount = daemonLinkProcessCount(path.join(repo, "sidecar", "daemon-link.mjs"));
  assert.equal(linkCount, 0, `resident daemon-link processes for this checkout: ${linkCount}`);

  // Boot must not scan usage. This source assertion is the headless equivalent
  // of counting zero usage-stats helper invocations during boot().
  const appSource = fs.readFileSync(path.join(repo, "store", "app.ts"), "utf8");
  const bootStart = appSource.indexOf("export async function boot()");
  const bootEnd = appSource.indexOf("export async function refreshAgents()", bootStart);
  assert.ok(bootStart >= 0 && bootEnd > bootStart);
  const bootBody = appSource.slice(bootStart, bootEnd);
  assert.equal(bootBody.includes("refreshUsageStats"), false, "boot() must not invoke refreshUsageStats");
  assert.equal(bootBody.includes("usage-stats.mjs"), false, "boot() must not invoke usage-stats");
});
