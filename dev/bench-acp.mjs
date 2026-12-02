#!/usr/bin/env node
// A timestamping ACP engine for `perf/send-latency.mjs`: it answers at once and
// says, inside the reply itself, when it got the prompt and when it wrote each
// chunk — so the benchmark reads the time pipi's own path took off the wire.
//
// A prompt carrying `bench:{"chunks":N,"gapMs":G,"firstMs":F}` streams N chunks,
// the first F ms after the prompt arrived and one every G ms after (0: one
// burst). Each chunk reads `[[e=<ms>]] `, the first `[[r=<ms>;e=<ms>]] `, where
// `r` is the prompt's arrival and `e` the chunk's write, on the machine's
// monotonic clock (`process.hrtime`, shared by every process).
// `BENCH_ACP_RPC_MS` delays `initialize`, `session/new` and config writes the
// way a real engine's startup does.
const now = () => Number(process.hrtime.bigint()) / 1e6;
const RPC_MS = Number(process.env.BENCH_ACP_RPC_MS || 0);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const send = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
const chunk = (sessionId, text) =>
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });

let seq = 0;
const sessions = new Set();
let inflight;

async function runPrompt(id, sessionId, text, received) {
  let spec = {};
  const at = text.lastIndexOf("bench:");
  if (at >= 0) {
    try {
      spec = JSON.parse(text.slice(at + 6));
    } catch {}
  }
  const chunks = Math.max(1, Number(spec.chunks) || 1);
  const gapMs = Math.max(0, Number(spec.gapMs) || 0);
  const firstMs = Math.max(0, Number(spec.firstMs) || 0);
  const turn = { id, cancelled: false };
  inflight = turn;
  if (firstMs) await sleep(firstMs);
  for (let i = 0; i < chunks && !turn.cancelled; i++) {
    if (i > 0 && gapMs) await sleep(gapMs);
    chunk(sessionId, i === 0 ? `[[r=${received.toFixed(3)};e=${now().toFixed(3)}]] ` : `[[e=${now().toFixed(3)}]] `);
  }
  if (inflight === turn) inflight = undefined;
  reply(id, { stopReason: turn.cancelled ? "cancelled" : "end_turn" });
}

async function handle(msg, received) {
  const p = msg.params || {};
  if (msg.method === "session/cancel") {
    if (inflight) inflight.cancelled = true;
    return;
  }
  if (msg.id === undefined) return;
  switch (msg.method) {
    case "initialize":
      if (RPC_MS) await sleep(RPC_MS);
      reply(msg.id, {
        protocolVersion: 1,
        agentCapabilities: { loadSession: false, promptCapabilities: { image: false }, sessionCapabilities: { list: {}, close: {} } },
        agentInfo: { name: "bench-acp", title: "Bench ACP", version: "0.0.0" },
      });
      return;
    case "session/new": {
      if (RPC_MS) await sleep(RPC_MS);
      const sessionId = `bench-sess-${++seq}`;
      sessions.add(sessionId);
      reply(msg.id, { sessionId });
      return;
    }
    case "session/list":
      reply(msg.id, { sessions: [...sessions].map((sessionId) => ({ sessionId, cwd: p.cwd, title: "bench", updatedAt: Date.now() })), nextCursor: null });
      return;
    case "session/close":
      sessions.delete(p.sessionId);
      reply(msg.id, {});
      return;
    case "session/prompt": {
      const text = (p.prompt || []).map((c) => c?.text || "").join("\n");
      void runPrompt(msg.id, p.sessionId, text, received);
      return;
    }
    default:
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
  }
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (data) => {
  const received = now();
  buf += data;
  let nl = buf.indexOf("\n");
  while (nl !== -1) {
    const line = buf.slice(0, nl).replace(/\r$/, "");
    buf = buf.slice(nl + 1);
    nl = buf.indexOf("\n");
    if (!line.trim()) continue;
    try {
      void handle(JSON.parse(line), received);
    } catch {}
  }
});
process.stdin.on("end", () => process.exit(0));
