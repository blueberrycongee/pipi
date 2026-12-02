#!/usr/bin/env node
// End-to-end latency of pipi's own path, measured headless on the real chain:
//
//   node perf/send-latency.mjs [--turns 20] [--cold 5] [--sidecar <dir>] [--json]
//
// The driver stands where the app does — it spawns `sidecar/daemon-link.mjs`
// and speaks NDJSON over its stdio — and a timestamping engine
// (`dev/bench-acp.mjs`) stands where the model does. Between them is everything
// pipi owns: link → daemon → `external-agent.mjs` bridge → engine and back.
// The engine writes its clock into the reply, so each figure is read off the
// wire, not inferred:
//
//   send → engine        the prompt leaving the app to the engine reading it
//   send → agent_start   the app hearing the run began
//   first chunk → app    the engine's first chunk to the app holding its delta
//   delta p50/p95/max    every later chunk, engine write → app read
//   engine done → settled the engine's last word to `agent_settled` in the app
//   local overhead       send→engine + first chunk→app + done→settled
//
// Cold turns are the first prompt of a fresh session sent the moment the
// attach answers (the engine is not up yet: spawn, `initialize` and
// `session/new` are in the figure); warm turns follow in the same session.
// Stream turns pace chunks like a model; burst turns write them in one breath.
// Launch turns open a session the way the app does — state, models and
// thinking levels asked together, the prompt once all three answered — and
// add `attach → ready`, the wait before a new session takes its first send.
//
// `--sidecar <dir>` measures another checkout's sidecar with this driver and
// engine, which is how a before/after pair is taken:
//
//   git archive <base> sidecar | tar -x -C /tmp/base
//   node perf/send-latency.mjs --sidecar /tmp/base/sidecar
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const ENGINE = path.join(here, "..", "dev", "bench-acp.mjs");

const argv = process.argv.slice(2);
const sidecarAt = argv.indexOf("--sidecar");
const SIDECAR = sidecarAt >= 0 ? path.resolve(argv[sidecarAt + 1]) : path.join(here, "..", "sidecar");
const LINK = path.join(SIDECAR, "daemon-link.mjs");
const flag = (name, fallback) => {
  const at = argv.indexOf(`--${name}`);
  return at >= 0 ? Number(argv[at + 1]) : fallback;
};
const TURNS = flag("turns", 20);
const COLD = flag("cold", 5);
const STREAM_CHUNKS = flag("chunks", 300);
const STREAM_GAP_MS = flag("gap", 2);
const RPC_MS = flag("rpc", 0);
const AS_JSON = argv.includes("--json");

const now = () => Number(process.hrtime.bigint()) / 1e6;
const round = (n) => Math.round(n * 100) / 100;
const sorted = (xs) => [...xs].sort((a, b) => a - b);
const pick = (xs, q) => {
  const s = sorted(xs);
  return s.length ? s[Math.min(s.length - 1, Math.max(0, Math.ceil(s.length * q) - 1))] : 0;
};
const stats = (xs) => ({ p50: round(pick(xs, 0.5)), p95: round(pick(xs, 0.95)), max: round(xs.length ? Math.max(...xs) : 0) });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-latency-"));
const home = path.join(tmp, "daemon");
const workDir = path.join(tmp, "work");
fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(workDir, { recursive: true });

const env = {
  ...process.env,
  PI_CODING_AGENT_DIR: path.join(tmp, "agent"),
  // A standby process would race the cold turns being measured.
  PIPI_DAEMON_POOL: "0",
  BENCH_ACP_RPC_MS: String(RPC_MS),
};
delete env.PI_CODING_AGENT_SESSION_DIR;

const link = spawn(process.execPath, [LINK, "--home", home], { env, stdio: ["pipe", "pipe", "inherit"] });
const sessionTaps = new Map(); // sessionId → (record, at) => void
const pending = new Map();
const answers = new Map(); // a session command's id → resolve
let helloSeen;
const hello = new Promise((resolve) => (helloSeen = resolve));
let reqSeq = 0;

link.stdout.setEncoding("utf8");
let buf = "";
link.stdout.on("data", (data) => {
  const at = now();
  buf += data;
  for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line) continue;
    // As the app reads it: the daemon's frame, then the session's own record.
    const frame = JSON.parse(line);
    if (frame.type === "hello") helloSeen(frame);
    else if (frame.type === "out") {
      const record = JSON.parse(frame.line);
      const answered = record.type === "response" ? answers.get(record.id) : undefined;
      if (answered) {
        answers.delete(record.id);
        answered(record);
      } else sessionTaps.get(frame.sessionId)?.(record, at);
    }
    else if (frame.id && pending.has(frame.id)) {
      pending.get(frame.id)(frame);
      pending.delete(frame.id);
    }
  }
});

const write = (record) => link.stdin.write(`${JSON.stringify(record)}\n`);
const request = (record) =>
  new Promise((resolve) => {
    const id = `b${++reqSeq}`;
    pending.set(id, resolve);
    write({ ...record, id });
  });

/** A command to the session's agent, as the app's client writes one. */
const command = (sessionId, type) =>
  new Promise((resolve) => {
    const id = `c${++reqSeq}`;
    answers.set(id, resolve);
    write({ type: "in", sessionId, line: JSON.stringify({ id, type }) });
  });

const customAgent = { id: "bench-acp", name: "Bench ACP", command: process.execPath, args: [ENGINE] };
const spec = { cwd: workDir, agentId: "bench-acp", agentName: "Bench ACP", driver: "acp", runtimeMode: "full-access", customAgent };

async function attach() {
  const started = now();
  const answer = await request({ type: "attach", session: { ...spec } });
  if (answer.type !== "attached") throw new Error(`attach failed: ${JSON.stringify(answer)}`);
  return { id: answer.session.id, attachMs: now() - started };
}

/** One prompt through the whole chain; resolves with the turn's figures once `agent_settled` lands. */
function turn(sessionId, shape) {
  return new Promise((resolve, reject) => {
    const seen = { deltas: [], stamps: 0 };
    const timer = setTimeout(() => reject(new Error("turn timed out")), 60_000);
    sessionTaps.set(sessionId, (record, at) => {
      if (record.type === "agent_start") seen.agentStart ??= at;
      else if (record.type === "message_start" && record.message?.role === "user") seen.userEcho ??= at;
      else if (record.type === "message_update" && record.assistantMessageEvent?.type === "text_delta") {
        for (const m of String(record.assistantMessageEvent.delta).matchAll(/\[\[(?:r=([\d.]+);)?e=([\d.]+)\]\]/g)) {
          if (m[1]) seen.received = Number(m[1]);
          const emitted = Number(m[2]);
          if (seen.stamps++ === 0) seen.first = at - emitted;
          else seen.deltas.push(at - emitted);
          seen.lastEmit = emitted;
        }
      } else if (record.type === "agent_end") seen.agentEnd ??= at;
      else if (record.type === "agent_settled") {
        clearTimeout(timer);
        sessionTaps.delete(sessionId);
        const sendToEngine = seen.received - seen.sent;
        const doneToSettled = at - seen.lastEmit;
        resolve({
          sendToEngine,
          sendToAgentStart: seen.agentStart - seen.sent,
          sendToUserEcho: seen.userEcho - seen.sent,
          firstChunkToApp: seen.first,
          deltas: seen.deltas,
          doneToAgentEnd: seen.agentEnd - seen.lastEmit,
          doneToSettled,
          localOverhead: sendToEngine + seen.first + doneToSettled,
          chunks: seen.stamps,
        });
      }
    });
    const message = `Say something. bench:${JSON.stringify(shape)}`;
    const line = JSON.stringify({ id: `p${++reqSeq}`, type: "prompt", message });
    seen.sent = now();
    write({ type: "in", sessionId, line });
  });
}

const summarize = (turns) => ({
  "send → engine": stats(turns.map((t) => t.sendToEngine)),
  "send → agent_start": stats(turns.map((t) => t.sendToAgentStart)),
  "send → user echo": stats(turns.map((t) => t.sendToUserEcho)),
  "first chunk → app": stats(turns.map((t) => t.firstChunkToApp)),
  "engine done → agent_end": stats(turns.map((t) => t.doneToAgentEnd)),
  "engine done → settled": stats(turns.map((t) => t.doneToSettled)),
  "local overhead": stats(turns.map((t) => t.localOverhead)),
});

async function main() {
  await hello;
  await request({ type: "config", agents: [{ id: "bench-acp", name: "Bench ACP", driver: "acp", customAgent, available: true, enabled: true }], allowAgentTools: false, linger: false });

  const short = { chunks: 8, gapMs: 2, firstMs: 20 };
  const cold = [];
  const attachMs = [];
  let session;
  for (let i = 0; i < COLD; i++) {
    session = await attach();
    attachMs.push(session.attachMs);
    cold.push(await turn(session.id, short));
  }

  const launch = [];
  const readyMs = [];
  for (let i = 0; i < COLD; i++) {
    const started = now();
    session = await attach();
    await Promise.all(["get_state", "get_available_models", "get_available_thinking_levels"].map((type) => command(session.id, type)));
    readyMs.push(now() - started);
    launch.push(await turn(session.id, short));
  }

  const warm = [];
  for (let i = 0; i < TURNS; i++) warm.push(await turn(session.id, short));

  const stream = [];
  for (let i = 0; i < 5; i++) stream.push(await turn(session.id, { chunks: STREAM_CHUNKS, gapMs: STREAM_GAP_MS, firstMs: 20 }));
  const burst = [];
  for (let i = 0; i < 5; i++) burst.push(await turn(session.id, { chunks: STREAM_CHUNKS, gapMs: 0, firstMs: 20 }));

  const result = {
    node: process.version,
    sidecar: SIDECAR,
    turns: { cold: cold.length, launch: launch.length, warm: warm.length, stream: stream.length, burst: burst.length, chunksPerStream: STREAM_CHUNKS, gapMs: STREAM_GAP_MS, engineRpcMs: RPC_MS },
    attach: stats(attachMs),
    cold: summarize(cold),
    launch: { "attach → ready": stats(readyMs), ...summarize(launch) },
    warm: summarize(warm),
    stream: { ...summarize(stream), "delta engine → app": stats(stream.flatMap((t) => t.deltas)) },
    burst: { ...summarize(burst), "delta engine → app": stats(burst.flatMap((t) => t.deltas)) },
  };
  return result;
}

function table(result) {
  const rows = [];
  const line = (scenario, name, s) => rows.push(`${scenario.padEnd(8)}${name.padEnd(28)}${String(s.p50).padStart(9)}${String(s.p95).padStart(9)}${String(s.max).padStart(9)}`);
  rows.push(`${"".padEnd(8)}${"ms".padEnd(28)}${"p50".padStart(9)}${"p95".padStart(9)}${"max".padStart(9)}`);
  line("attach", "fresh session", result.attach);
  for (const scenario of ["cold", "launch", "warm", "stream", "burst"]) {
    for (const [name, s] of Object.entries(result[scenario])) line(scenario, name, s);
  }
  return rows.join("\n");
}

let code = 0;
try {
  const result = await main();
  if (AS_JSON) console.log(`LATENCY ${JSON.stringify(result)}`);
  else console.log(table(result));
} catch (error) {
  console.error(error);
  code = 1;
} finally {
  try {
    const info = JSON.parse(fs.readFileSync(path.join(home, "daemon.json"), "utf8"));
    if (info?.pid) process.kill(info.pid, "SIGTERM");
  } catch {}
  link.kill();
  await new Promise((resolve) => setTimeout(resolve, 300));
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(code);
}
