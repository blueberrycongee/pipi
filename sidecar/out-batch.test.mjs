// Batched `out_batch` framing (W2.3): a control client that advertises
// `outBatch` in its handshake gets one session's streamed deltas coalesced into
// one WebSocket frame, while a client that does not advertise keeps receiving
// exactly the plain `out` frames it always did. Both must carry the same
// records, in the same order, with U+2028/U+2029 intact inside a line (INV-13)
// — and control records must never wait behind their own stream.
//
//   node --test sidecar/out-batch.test.mjs
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { tempDir } from "../tests/node-temp.mjs";
import { connectDaemon } from "./daemon-client.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(pred, timeoutMs = 10_000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await pred();
    if (value) return value;
    await sleep(10);
  }
  throw new Error(`timed out waiting for ${label}`);
}

const removeTree = (dir) => {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {}
};

async function stopDaemon(homeDir) {
  try {
    const instance = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
    process.kill(instance.pid, "SIGTERM");
  } catch {}
  await waitFor(() => !fs.existsSync(path.join(homeDir, "daemon.json")), 5000, "the daemon to stop").catch(() => undefined);
}

/**
 * A mock engine speaking Pi's JSONL RPC on stdin/stdout. `stream:<n>|<text>`
 * answers with `n` text deltas written in one synchronous loop (the shape a real
 * stream has: one burst per flush of the model), then the turn's control records.
 */
function writeMockAgent(dir) {
  const scriptPath = path.join(dir, "mock-stream-agent.mjs");
  const code = `#!/usr/bin/env node
const emit = (record) => process.stdout.write(JSON.stringify(record) + "\\n");
let buf = "";
function turn(cmd) {
  const text = String(cmd.message ?? "");
  const match = /^stream:(\\d+)(?:\\|([\\s\\S]*))?$/.exec(text);
  // \`flood:<count>|<size>|<holdMs>|<burst>\`: a stream far larger than any socket
  // buffer, then — after the hold — the turn's last few deltas and its control
  // records in one write, the shape that races a coalesced window.
  const flood = /^flood:(\\d+)\\|(\\d+)\\|(\\d+)\\|(\\d+)$/.exec(text);
  emit({ type: "agent_start" });
  emit({ type: "turn_start" });
  if (flood) {
    const count = Number(flood[1]);
    const size = Number(flood[2]);
    const holdMs = Number(flood[3]);
    const burst = Number(flood[4]);
    emit({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { disposition: "started" } });
    const user = { role: "user", content: text, timestamp: Date.now() };
    emit({ type: "message_start", message: user });
    emit({ type: "message_end", message: user });
    const assistant = { role: "assistant", content: [{ type: "text", text: "" }], timestamp: Date.now() };
    emit({ type: "message_start", message: assistant });
    const padding = "z".repeat(size);
    for (let i = 0; i < count; i++) {
      emit({ type: "message_update", message: assistant, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: \`d\${i}:\${padding}\` } });
    }
    // One write: the last deltas and the records that end them must reach the
    // daemon together, so no timer can flush the window in between.
    const tailRecords = [];
    for (let i = 0; i < burst; i++) {
      tailRecords.push({ type: "message_update", message: assistant, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: \`f\${i}:\${padding.slice(0, 32)}\` } });
    }
    tailRecords.push({ type: "message_end", message: { ...assistant, content: [{ type: "text", text: "done" }] } });
    tailRecords.push({ type: "turn_end" });
    tailRecords.push({ type: "agent_end", willRetry: false });
    const tail = tailRecords.map((record) => JSON.stringify(record) + "\\n").join("");
    setTimeout(() => process.stdout.write(tail), holdMs);
    return;
  }
  if (!match) {
    emit({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { disposition: "started" } });
    emit({ type: "turn_end" });
    emit({ type: "agent_end", willRetry: false });
    return;
  }
  const count = Number(match[1]);
  const body = match[2] || "delta";
  emit({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { disposition: "started" } });
  const user = { role: "user", content: text, timestamp: Date.now() };
  emit({ type: "message_start", message: user });
  emit({ type: "message_end", message: user });
  const assistant = { role: "assistant", content: [{ type: "text", text: "" }], timestamp: Date.now() };
  emit({ type: "message_start", message: assistant });
  for (let i = 0; i < count; i++) {
    emit({ type: "message_update", message: assistant, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: body } });
  }
  emit({ type: "message_end", message: { ...assistant, content: [{ type: "text", text: body.repeat(count) }] } });
  emit({ type: "turn_end" });
  emit({ type: "agent_end", willRetry: false });
}
function handle(cmd) {
  if (!cmd || typeof cmd !== "object") return;
  if (cmd.type === "prompt" || cmd.type === "steer" || cmd.type === "follow_up") {
    turn(cmd);
    return;
  }
  if (cmd.id) emit({ id: cmd.id, type: "response", command: cmd.type, success: true, data: {} });
}
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  for (;;) {
    const at = buf.indexOf("\\n");
    if (at === -1) break;
    const line = buf.slice(0, at).replace(/\\r$/, "");
    buf = buf.slice(at + 1);
    if (!line) continue;
    let cmd;
    try {
      cmd = JSON.parse(line);
    } catch {
      continue;
    }
    handle(cmd);
  }
});
process.stdin.on("end", () => process.exit(0));
`;
  fs.writeFileSync(scriptPath, code, { mode: 0o755 });
  return scriptPath;
}

/** Connects the test's own (TCP) control client: config and setup only. */
async function openControl(homeDir, envOverrides) {
  const saved = {};
  for (const [key, value] of Object.entries(envOverrides ?? {})) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
  let client;
  try {
    client = await connectDaemon({ home: homeDir });
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  let hello;
  let resolveHello;
  const helloPromise = new Promise((resolve) => (resolveHello = resolve));
  const pending = new Map();
  let seq = 0;
  client.onLine((msg) => {
    if (msg.type === "hello" && !hello) {
      hello = msg;
      resolveHello(msg);
      return;
    }
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.type === "error") reject(new Error(msg.error || "daemon error"));
      else resolve(msg);
    }
  });
  await helloPromise;
  return {
    client,
    hello,
    call(type, args = {}) {
      const id = `c_${++seq}`;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        client.send({ id, type, ...args });
      });
    },
  };
}

/** One raw WebSocket control client: the app's own transport, without the shim. */
async function openSocket(instance, hello, { outBatch }) {
  const url = `ws://127.0.0.1:${instance.httpPort ?? instance.mcpPort}/control`;
  const ws = new WebSocket(url);
  const frames = [];
  const listeners = new Set();
  let dropped = false;
  const dispatch = (msg, at) => {
    frames.push({ msg, at });
    for (const listener of [...listeners]) listener(msg, at);
  };
  let buffer = "";
  ws.onmessage = (event) => {
    if (typeof event.data !== "string") return;
    buffer += event.data;
    let pos = 0;
    for (;;) {
      const at = buffer.indexOf("\n", pos);
      if (at === -1) break;
      const line = buffer.slice(pos, at);
      pos = at + 1;
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      dispatch(msg, performance.now());
    }
    if (pos > 0) buffer = buffer.slice(pos);
  };
  ws.onclose = () => {
    dropped = true;
  };
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error("websocket control did not open"));
  });
  ws.send(`${JSON.stringify({ ...hello, ...(outBatch ? { outBatch: true } : {}) })}\n`);
  let seq = 0;
  const client = {
    frames,
    send: (record) => ws.send(`${JSON.stringify(record)}\n`),
    call(type, payload = {}, timeoutMs = 15_000) {
      const id = `ws_${++seq}`;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          listeners.delete(listener);
          reject(new Error(`${type}: no answer on the websocket`));
        }, timeoutMs);
        const listener = (msg) => {
          if (msg.id !== id) return;
          clearTimeout(timer);
          listeners.delete(listener);
          if (msg.type === "error") reject(new Error(msg.error || "daemon error"));
          else resolve(msg);
        };
        listeners.add(listener);
        ws.send(`${JSON.stringify({ id, type, ...payload })}\n`);
      });
    },
    /** Every engine record this client received, in arrival order. */
    records() {
      const out = [];
      for (const { msg } of frames) {
        if (msg.type === "out") out.push(JSON.parse(msg.line));
        else if (msg.type === "out_batch") for (const line of msg.lines) out.push(JSON.parse(line));
      }
      return out;
    },
    /** Every engine line this client received, verbatim, in arrival order. */
    lines() {
      const out = [];
      for (const { msg } of frames) {
        if (msg.type === "out") out.push(msg.line);
        else if (msg.type === "out_batch") out.push(...msg.lines);
      }
      return out;
    },
    close() {
      try {
        ws.close();
      } catch {}
    },
    get dropped() {
      return dropped;
    },
  };
  await client.call("ping");
  return client;
}

const updatesIn = (lines) => lines.filter((line) => JSON.parse(line).type === "message_update");
const carriesUpdate = (record) =>
  record.msg.type === "out"
    ? JSON.parse(record.msg.line).type === "message_update"
    : record.msg.type === "out_batch" && record.msg.lines.some((line) => JSON.parse(line).type === "message_update");

// ── A client that can stop reading ──────────────────────────────────────────

/** One masked client text frame (RFC 6455: the client direction is always masked). */
function clientFrame(text) {
  const payload = Buffer.from(text, "utf8");
  const mask = crypto.randomBytes(4);
  let header;
  if (payload.length < 126) {
    header = Buffer.alloc(2);
    header[1] = 0x80 | payload.length;
  } else if (payload.length < 65_536) {
    header = Buffer.alloc(4);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  header[0] = 0x81; // FIN + text
  const masked = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i % 4];
  return Buffer.concat([header, mask, masked]);
}

/**
 * The control channel over a hand-rolled WebSocket client, so its reads can be
 * paused. `socket.write()` answers false only once the peer's receive window is
 * closed, and the global `WebSocket` reads eagerly with no way to stop it — a
 * client that stops reading is the one state that makes the daemon's own write
 * backpressure deterministic.
 */
async function openPausableSocket(instance, hello) {
  const port = instance.httpPort ?? instance.mcpPort;
  const socket = net.connect({ host: "127.0.0.1", port });
  socket.setNoDelay(true);
  const frames = [];
  const listeners = new Set();
  const dispatch = (msg) => {
    frames.push(msg);
    for (const listener of [...listeners]) listener(msg);
  };
  let readBuf = Buffer.alloc(0);
  const onFrame = (opcode, payload) => {
    if (opcode !== 0x1) return;
    for (const line of payload.toString("utf8").split("\n")) {
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      dispatch(msg);
    }
  };
  const onBytes = (chunk) => {
    readBuf = readBuf.length ? Buffer.concat([readBuf, chunk]) : chunk;
    for (;;) {
      if (readBuf.length < 2) return;
      const opcode = readBuf[0] & 0x0f;
      let length = readBuf[1] & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (readBuf.length < 4) return;
        length = readBuf.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (readBuf.length < 10) return;
        length = Number(readBuf.readBigUInt64BE(2));
        offset = 10;
      }
      if (readBuf.length < offset + length) return;
      onFrame(opcode, readBuf.subarray(offset, offset + length));
      readBuf = Buffer.from(readBuf.subarray(offset + length));
    }
  };
  await new Promise((resolve, reject) => {
    let handshake = Buffer.alloc(0);
    const onHandshake = (chunk) => {
      handshake = Buffer.concat([handshake, chunk]);
      const end = handshake.indexOf("\r\n\r\n");
      if (end === -1) return;
      const head = handshake.subarray(0, end).toString("latin1");
      if (!/^HTTP\/1\.1 101/.test(head)) {
        socket.destroy();
        reject(new Error(`the control upgrade was refused: ${head.split("\r\n")[0]}`));
        return;
      }
      socket.off("data", onHandshake);
      socket.on("data", onBytes);
      const rest = handshake.subarray(end + 4);
      if (rest.length) onBytes(Buffer.from(rest));
      resolve();
    };
    socket.once("error", reject);
    socket.on("data", onHandshake);
    socket.write(
      `GET /control HTTP/1.1\r\nhost: 127.0.0.1:${port}\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-key: ${crypto.randomBytes(16).toString("base64")}\r\nsec-websocket-version: 13\r\n\r\n`,
    );
  });
  let seq = 0;
  const client = {
    frames,
    send: (record) => socket.write(clientFrame(`${JSON.stringify(record)}\n`)),
    call(type, payload = {}, timeoutMs = 20_000) {
      const id = `raw_${++seq}`;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          listeners.delete(listener);
          reject(new Error(`${type}: no answer on the raw websocket`));
        }, timeoutMs);
        const listener = (msg) => {
          if (msg.id !== id) return;
          clearTimeout(timer);
          listeners.delete(listener);
          if (msg.type === "error") reject(new Error(msg.error || "daemon error"));
          else resolve(msg);
        };
        listeners.add(listener);
        client.send({ id, type, ...payload });
      });
    },
    pause: () => socket.pause(),
    resume: () => socket.resume(),
    /** Every engine record this client received, in arrival order. */
    records() {
      const out = [];
      for (const msg of frames) {
        if (msg.type === "out") out.push(JSON.parse(msg.line));
        else if (msg.type === "out_batch") for (const line of msg.lines) out.push(JSON.parse(line));
      }
      return out;
    },
    close() {
      try {
        socket.destroy();
      } catch {}
    },
  };
  client.send({ ...hello, outBatch: true });
  await client.call("ping");
  return client;
}

test("out_batch coalesces a session's deltas for an advertising client and never changes the records", async (t) => {
  const { instance, ctrl, workDir } = await boot();
  t.after(() => {
    ctrl.client.close();
  });
  const hello = { type: "auth", token: instance.token, kind: "ui" };

  const plain = await openSocket(instance, hello, { outBatch: false });
  const batched = await openSocket(instance, hello, { outBatch: true });
  t.after(() => {
    plain.close();
    batched.close();
  });

  const attachPlain = await plain.call("attach", { session: { cwd: workDir, agentId: "pi" } });
  const sessionId = attachPlain.session.id;
  const attachBatched = await batched.call("attach", { session: { id: sessionId } });
  assert.equal(attachBatched.session.id, sessionId, "both clients watch the same session");

  // A delta body carrying the two Unicode line separators: JSON only ends a
  // record at LF, so these must travel inside one line (INV-13).
  const body = "sep\u2028mid\u2029end ";
  const deltas = 40;
  plain.send({ type: "in", sessionId, line: JSON.stringify({ id: "p1", type: "prompt", message: `stream:${deltas}|${body}` }) });

  const finish = (client) => waitFor(() => client.records().some((record) => record.type === "agent_end"), 20_000, "agent_end");
  await Promise.all([finish(plain), finish(batched)]);
  // The 6 ms trailing window of the final delta may still be open.
  await sleep(150);

  const broadcastLines = (lines) => lines.filter((line) => JSON.parse(line).type !== "response");
  const plainLines = plain.lines();
  const batchedLines = batched.lines();
  assert.deepEqual(batchedLines, broadcastLines(plainLines), "the coalesced stream carries the identical broadcast records, in order");

  assert.equal(updatesIn(plainLines).length, deltas, "a client without the capability sees every delta as its own out frame");
  assert.equal(updatesIn(batchedLines).length, deltas, "coalescing loses no delta");
  assert.equal(plain.frames.filter(({ msg }) => msg.type === "out_batch").length, 0, "the capability is required — nothing is re-framed unasked");
  assert.equal(plain.frames.filter(({ msg }) => msg.type === "out").length, plainLines.length, "one out frame per line for a legacy client");

  const batches = batched.frames.filter(({ msg }) => msg.type === "out_batch");
  assert.ok(batches.length > 0, "the advertising client received coalesced frames");
  assert.ok(batches.length <= 5, `${deltas} deltas arrived in ${batches.length} frames — the window did not coalesce`);
  assert.ok(
    batches.some(({ msg }) => msg.lines.length >= 8),
    `no window coalesced: ${batches.map(({ msg }) => msg.lines.length).join(",")}`,
  );
  const batchedUpdates = updatesIn(batchedLines).map((line) => JSON.parse(line));
  assert.ok(
    batchedUpdates.every((record) => record.assistantMessageEvent?.delta === body),
    "every delta keeps its text through the envelope, U+2028/U+2029 included",
  );

  // Control records end the window: `turn_end`/`agent_end` never wait for it.
  const frameWith = (type) =>
    batched.frames.find(({ msg }) => msg.type === "out" && JSON.parse(msg.line).type === type) ??
    batched.frames.find(({ msg }) => msg.type === "out_batch" && msg.lines.some((line) => JSON.parse(line).type === type));
  const turnEndFrame = frameWith("turn_end");
  const messageEndFrame = frameWith("message_end");
  assert.ok(turnEndFrame, "turn_end arrived");
  assert.ok(messageEndFrame, "message_end arrived");
  const lastUpdateFrame = batched.frames.filter(carriesUpdate).at(-1);
  assert.ok(lastUpdateFrame, "the deltas arrived on the websocket");
  assert.ok(
    turnEndFrame.at - lastUpdateFrame.at < 300,
    `turn_end waited ${Math.round(turnEndFrame.at - lastUpdateFrame.at)}ms behind the stream`,
  );

  // A window that closes on one line is sent as the plain `out` frame it was.
  plain.frames.length = 0;
  batched.frames.length = 0;
  plain.send({ type: "in", sessionId, line: JSON.stringify({ id: "p2", type: "prompt", message: "stream:1|solo " }) });
  await waitFor(() => batched.records().some((record) => record.type === "agent_end"), 20_000, "the second turn");
  await sleep(150);
  const soloBatches = batched.frames.filter((record) => record.msg.type === "out_batch" && carriesUpdate(record));
  const soloPlain = batched.frames.filter((record) => record.msg.type === "out" && carriesUpdate(record));
  assert.equal(soloBatches.length, 0, "a single-line window is not wrapped in a batch");
  assert.equal(soloPlain.length, 1, "the lone delta arrived as a plain out frame");
  assert.deepEqual(batched.lines(), broadcastLines(plain.lines()), "both clients still agree line for line on broadcast records");
});

test("out_batch is a strict FIFO ordering barrier under socket backpressure (P0-1)", async (t) => {
  const { instance, ctrl, workDir } = await boot();
  t.after(() => ctrl.client.close());
  const hello = { type: "auth", token: instance.token, kind: "ui" };

  const raw = await openPausableSocket(instance, hello);
  t.after(() => raw.close());
  const attached = await raw.call("attach", { session: { cwd: workDir, agentId: "pi" } });
  const sessionId = attached.session.id;

  // Several megabytes into a client that has stopped reading: the daemon's
  // `socket.write()` answers false and stays false (only `drain` clears it, and
  // no read is coming), which is the state that used to invert the wire.
  const deltas = 900;
  const size = 8_192;
  const burst = 6;
  raw.pause();
  raw.send({ type: "in", sessionId, line: JSON.stringify({ id: "flood", type: "prompt", message: `flood:${deltas}|${size}|250|${burst}` }) });
  await sleep(1_800);
  raw.resume();
  await waitFor(() => raw.records().some((record) => record.type === "agent_end"), 60_000, "the flooded turn to finish");
  await sleep(150);

  const records = raw.records();
  const updates = records.filter((record) => record.type === "message_update");
  const bytes = updates.reduce((total, record) => total + String(record.assistantMessageEvent?.delta ?? "").length, 0);
  assert.ok(bytes > 4 * 1024 * 1024, `the flood really pressed ${bytes} bytes through a stopped socket`);
  assert.equal(updates.length, deltas + burst, "every delta crossed the backpressure boundary");

  // The deltas of the message must all precede the record that ends it, and the
  // turn's end must come after its own last delta: a `message_end`/`turn_end`
  // that overtakes a still-queued window hands the client a finished turn whose
  // text is still arriving.
  const lastDelta = records.lastIndexOf(updates.at(-1));
  const messageEnd = records.findIndex((record) => record.type === "message_end" && record.message?.role === "assistant");
  const turnEnd = records.findIndex((record) => record.type === "turn_end");
  const agentEnd = records.findIndex((record) => record.type === "agent_end");
  assert.ok(lastDelta >= 0 && messageEnd > lastDelta, `the assistant message_end (${messageEnd}) came before its last delta (${lastDelta})`);
  assert.ok(turnEnd > lastDelta, `turn_end (${turnEnd}) came before the turn's last delta (${lastDelta})`);
  assert.ok(agentEnd > lastDelta, `agent_end (${agentEnd}) came before the turn's last delta (${lastDelta})`);
  assert.ok(messageEnd < turnEnd && turnEnd < agentEnd, "the turn's control records keep their own order");

  // The final burst — written by the agent in one go with `message_end` — is in
  // order among the deltas, and every one of its lines precedes the message end.
  const tail = updates.slice(-burst).map((record) => String(record.assistantMessageEvent?.delta).split(":")[0]);
  assert.deepEqual(tail, Array.from({ length: burst }, (_, at) => `f${at}`), "the final burst arrived as written");
  const lastUpdateFrame = raw.frames.findLastIndex((msg) =>
    msg.type === "out" ? JSON.parse(msg.line).type === "message_update" : msg.type === "out_batch" && msg.lines.some((line) => JSON.parse(line).type === "message_update"),
  );
  const messageEndFrame = raw.frames.findIndex((msg) => msg.type === "out" && JSON.parse(msg.line).type === "message_end" && JSON.parse(msg.line).message?.role === "assistant");
  assert.ok(messageEndFrame > lastUpdateFrame, `the message_end frame (${messageEndFrame}) overtook the last delta frame (${lastUpdateFrame})`);
});

let shared;

/** One daemon for the file's cases: boot, take the mock agent, hand out its instance file. */
async function boot() {
  if (shared) return shared;
  const tmp = tempDir("pipi-out-batch-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const mockBin = writeMockAgent(tmp);
  const ctrl = await openControl(homeDir, { HOME: tmp, PI_CODING_AGENT_DIR: path.join(tmp, "agent"), PIPI_DAEMON_POOL: "0" });
  await ctrl.call("config", {
    agents: [
      {
        id: "pi",
        name: "Pi",
        driver: "pi",
        available: true,
        enabled: true,
        binaryPath: mockBin,
        models: [{ id: "mock-1", name: "Mock 1", provider: "mock", input: ["text"] }],
        supportedRuntimeModes: ["full-access"],
        supportsWorktree: false,
      },
    ],
    overrides: { pi: { binaryPath: mockBin } },
    allowAgentTools: false,
    linger: true,
  });
  const instance = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
  shared = { tmp, homeDir, workDir, instance, ctrl };
  return shared;
}

test.after(async () => {
  if (!shared) return;
  shared.ctrl.client.close();
  await stopDaemon(shared.homeDir);
  removeTree(shared.tmp);
});

test("a `capabilities` frame upgrades a live connection, and a read-only client cannot ask for it", async (t) => {
  const { instance, ctrl, workDir } = await boot();
  t.after(() => ctrl.client.close());
  const hello = { type: "auth", token: instance.token, kind: "ui" };

  const late = await openSocket(instance, hello, { outBatch: false });
  t.after(() => late.close());
  const attached = await late.call("attach", { session: { cwd: workDir, agentId: "pi" } });
  const sessionId = attached.session.id;
  const runTurn = async (message) => {
    late.frames.length = 0;
    late.send({ type: "in", sessionId, line: JSON.stringify({ id: `p_${message}`, type: "prompt", message }) });
    await waitFor(() => late.records().some((record) => record.type === "agent_end"), 20_000, "agent_end");
    await sleep(150);
  };

  // Before the upgrade the connection is a legacy one: one `out` frame per line.
  await runTurn("stream:12|legacy ");
  assert.equal(late.frames.filter(({ msg }) => msg.type === "out_batch").length, 0, "no batches before the upgrade");
  assert.equal(updatesIn(late.lines()).length, 12, "every delta arrives as its own out frame");

  const upgraded = await late.call("capabilities", { outBatch: true });
  assert.equal(upgraded.type, "capabilities");
  assert.equal(upgraded.outBatch, true, "the daemon confirms the capability");

  await runTurn("stream:20|upgraded ");
  assert.ok(
    late.frames.some(({ msg }) => msg.type === "out_batch"),
    "the same live connection now receives coalesced frames",
  );
  assert.equal(updatesIn(late.lines()).length, 20, "the upgrade loses no delta");

  // A read-only client keeps the old framing: the upgrade needs full control (INV-23).
  const reader = await openSocket(instance, { ...hello, clientScope: "read-only" }, { outBatch: false });
  t.after(() => reader.close());
  const refused = await reader.call("capabilities", { outBatch: true }).then(
    () => undefined,
    (error) => error.message,
  );
  assert.match(refused ?? "", /requires full-control/, "a read-only client cannot re-frame its stream");
});
