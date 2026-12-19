import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { tempDir } from "../tests/node-temp.mjs";
import { PERSISTED_TOOL_RESULT_TEXT_MAX_BYTES, truncateToolResultTextForPersistence } from "./external-agent.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE = path.join(__dirname, "external-agent.mjs");
const HOST = path.join(__dirname, "external-bridge-host.mjs");
const execFileAsync = promisify(execFile);

function startBridge(t, home, binaryPath, extraConfig = {}, extraEnv = {}) {
  const env = { ...process.env, HOME: home, PIPI_HOME: path.join(home, ".pipi"), PI_CODING_AGENT_DIR: path.join(home, "agent"), ...extraEnv };
  delete env.PI_CODING_AGENT_SESSION_DIR;
  const child = spawn(process.execPath, [BRIDGE, JSON.stringify({ cwd: home, agentId: "claude", driver: "claude", runtimeMode: "full-access", binaryPath, ...extraConfig })], {
    cwd: home,
    env,
    stdio: ["pipe", "pipe", "ignore"],
  });
  t.after(() => child.kill());
  const records = [];
  const waits = new Map();
  let buffer = "";
  let seq = 0;
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      records.push(record);
      if (record.type === "response" && waits.has(record.id)) {
        waits.get(record.id)(record);
        waits.delete(record.id);
      }
    }
  });
  const request = (type, args = {}) =>
    new Promise((resolve) => {
      const id = `m${++seq}`;
      waits.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ id, type, ...args })}\n`);
    });
  const notify = (payload) => child.stdin.write(`${JSON.stringify(payload)}\n`);
  const waitFor = async (pred, timeoutMs = 6000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const hit = records.find(pred);
      if (hit) return hit;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`timed out waiting for record: ${JSON.stringify(records.map((r) => r.type))}`);
  };
  return { records, request, notify, waitFor };
}

async function rssBytes(pid) {
  try {
    const { stdout } = await execFileAsync("ps", ["-o", "rss=", "-p", String(pid)], { timeout: 1000 });
    const kb = Number(stdout.trim());
    return Number.isFinite(kb) && kb > 0 ? kb * 1024 : undefined;
  } catch {
    return undefined;
  }
}

function startRssMonitor(pid) {
  const state = { peakBytes: 0, samples: 0, stopped: false };
  const loop = (async () => {
    while (!state.stopped) {
      const bytes = await rssBytes(pid);
      if (bytes) {
        state.samples++;
        state.peakBytes = Math.max(state.peakBytes, bytes);
      }
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
  })();
  return {
    state,
    async stop() {
      state.stopped = true;
      await loop;
      return state;
    },
  };
}

async function startHost(t, home) {
  const env = { ...process.env, HOME: home, PIPI_HOME: path.join(home, ".pipi"), PI_CODING_AGENT_DIR: path.join(home, "agent") };
  delete env.PI_CODING_AGENT_SESSION_DIR;
  const child = spawn(process.execPath, [HOST], { cwd: home, env, stdio: ["pipe", "pipe", "ignore"] });
  t.after(() => child.kill());
  let buffer = "";
  let seq = 0;
  const waits = new Map();
  const frames = [];
  let openedResolve;
  const opened = new Promise((resolve) => {
    openedResolve = resolve;
  });
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      let frame;
      try {
        frame = JSON.parse(line);
      } catch {
        continue;
      }
      frames.push(frame);
      if (frame.type === "opened") openedResolve(frame);
      if (frame.type !== "out" || typeof frame.line !== "string") continue;
      try {
        const record = JSON.parse(frame.line);
        if (record.type === "response" && waits.has(record.id)) {
          waits.get(record.id)(record);
          waits.delete(record.id);
        }
      } catch {}
    }
  });
  child.stdin.write(`${JSON.stringify({ op: "open", sessionId: "mem-host-session", config: { cwd: home, agentId: "claude", driver: "claude", runtimeMode: "full-access" } })}\n`);
  await opened;
  const request = (type, args = {}) =>
    new Promise((resolve) => {
      const id = `h${++seq}`;
      waits.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ op: "in", sessionId: "mem-host-session", line: JSON.stringify({ id, type, ...args }) })}\n`);
    });
  return { child, frames, request };
}

test("persisted oversized tool output survives rewrites while new prompt images persist as cachePath only", async (t) => {
  const home = tempDir("pipi-external-memory-");
  const bin = path.join(home, "mock-claude-memory.mjs");
  fs.writeFileSync(
    bin,
    `#!/usr/bin/env node
const big = "x".repeat(70000);
console.log(JSON.stringify({ type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "c1", name: "read", input: {} }] } }));
console.log(JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "c1", content: [{ type: "text", text: big }] }] } }));
console.log(JSON.stringify({ type: "assistant", message: { id: "m2", content: [{ type: "text", text: "Done." }] } }));
console.log(JSON.stringify({ type: "result", is_error: false }));
`,
    { mode: 0o755 },
  );
  const bridge = startBridge(t, home, bin);
  const imageData = "a".repeat(70_000);
  void bridge.request("prompt", { message: "memory pressure", images: [{ type: "image", data: imageData, mimeType: "image/png" }] });
  await bridge.waitFor((r) => r.type === "agent_settled");
  // Trimming is deliberately deferred until after the live user/tool frames have been emitted.
  await new Promise((resolve) => setTimeout(resolve, 50));

  const file = bridge.records.find((r) => r.type === "pipi_session_file")?.file;
  assert.ok(file, "bridge did not report its session file");
  const before = fs.readFileSync(file, "utf8");
  assert.equal(before.includes("x".repeat(70_000)), true, "full tool output missing before rewrite");
  assert.equal(before.includes(imageData), false, "new image payload was duplicated into the JSONL");
  const diskImage = before.split("\n").filter(Boolean).map((line) => JSON.parse(line)).find((line) => line.type === "message" && line.message?.role === "user")?.message?.content?.find((block) => block.type === "image");
  assert.equal(diskImage?.data, undefined);
  assert.ok(typeof diskImage?.cachePath === "string" && fs.existsSync(diskImage.cachePath), "new image persisted a readable cache file");
  assert.equal(fs.readFileSync(diskImage.cachePath).toString("base64"), imageData);

  const snapshot = await bridge.request("get_messages");
  const tool = snapshot.data.messages.find((m) => m.role === "toolResult");
  const user = snapshot.data.messages.find((m) => m.role === "user");
  const toolText = tool?.content?.find((b) => b.type === "text")?.text || "";
  assert.ok(toolText.length < 70_000, `tool output was not trimmed in memory (${toolText.length})`);
  assert.match(toolText, /complete output is in the session file/);
  const image = user?.content?.find((b) => b.type === "image");
  assert.equal(image?.data, undefined, "large image base64 stayed in memory after persistence");

  await bridge.request("set_session_name", { name: "rewritten header" });
  const rewritten = fs.readFileSync(file, "utf8");
  assert.equal(rewritten.includes("x".repeat(70_000)), true, "structural rewrite lost the full tool output");
  assert.equal(rewritten.includes(imageData), false, "structural rewrite resurrected inline image payload");
  assert.equal(rewritten.includes(diskImage.cachePath), true, "structural rewrite lost the image cachePath");
});

test("switch_session trims loaded transcript in memory without keeping diskLines, and full rewrite re-hydrates original payloads intact", async (t) => {
  const home = tempDir("pipi-external-memory-reload-");
  const sessionFile = path.join(home, "loaded-large.pipi-agent.jsonl");
  const bigTool = "T".repeat(90_000);
  const bigImage = Buffer.alloc(60_000, 0x42).toString("base64"); // 80_000 chars base64
  const now = Date.now();
  // Compact (unpadded) header guarantees a subsequent `set_session_name` triggers a full file rewrite
  // rather than an in-place header overwrite, exercising on-demand `hydrateDiskLines()`.
  const lines = [
    JSON.stringify({
      type: "pipi_external_session",
      version: 2,
      id: "reload-mem-1",
      driver: "claude",
      agentId: "claude",
      cwd: home,
      created: now,
      modified: now,
    }),
    JSON.stringify({
      type: "message",
      message: {
        role: "user",
        content: [
          { type: "text", text: "see image" },
          { type: "image", data: bigImage, mimeType: "image/png" },
        ],
        timestamp: now,
      },
    }),
    JSON.stringify({
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "tc-1",
        toolName: "read",
        content: [{ type: "text", text: bigTool }],
        isError: false,
        timestamp: now + 1,
      },
    }),
  ];
  fs.writeFileSync(sessionFile, `${lines.join("\n")}\n`, { mode: 0o600 });

  const bridge = startBridge(t, home, undefined, { agentId: "claude", driver: "claude" });
  const switched = await bridge.request("switch_session", { sessionPath: sessionFile });
  assert.equal(switched.success, true);

  // Wait for deferred post-load memory trim to finish.
  await new Promise((resolve) => setTimeout(resolve, 120));

  const snapshot = await bridge.request("get_messages");
  const tool = snapshot.data.messages.find((m) => m.role === "toolResult");
  const user = snapshot.data.messages.find((m) => m.role === "user");
  const toolText = tool?.content?.find((b) => b.type === "text")?.text || "";
  assert.ok(toolText.length < 70_000, `loaded tool output was not trimmed in memory (${toolText.length})`);
  assert.match(toolText, /complete output is in the session file/);
  const image = user?.content?.find((b) => b.type === "image");
  assert.equal(image?.data, undefined, "loaded oversized image stayed inline in memory");
  assert.ok(typeof image?.cachePath === "string" && fs.existsSync(image.cachePath), "trimmed image kept a readable cache file");

  // Force a full rewrite (unpadded header cannot be rewritten in place).
  const renamed = await bridge.request("set_session_name", { name: "after on-demand hydrate" });
  assert.equal(renamed.success, true);

  const rewritten = fs.readFileSync(sessionFile, "utf8");
  assert.equal(rewritten.includes("after on-demand hydrate"), true, "new session name was persisted");
  assert.equal(rewritten.includes(bigTool), true, "full rewrite after on-demand hydrate lost original tool output");
  assert.equal(rewritten.includes(bigImage), true, "full rewrite after on-demand hydrate lost original image payload");
});

test("ACP permission enrichment still works with compacted rawInput and drops completed tools", async (t) => {
  const home = tempDir("pipi-acp-recent-tools-");
  const fakeAcp = path.join(home, "fake-acp-tools.mjs");
  fs.writeFileSync(
    fakeAcp,
    `const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  for (let at = buf.indexOf("\\n"); at >= 0; at = buf.indexOf("\\n")) {
    const line = buf.slice(0, at);
    buf = buf.slice(at + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: {} }, agentInfo: { name: "fake-acp", version: "1" } } });
    } else if (msg.method === "session/new") {
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s1", models: { currentModelId: "m1", availableModels: [{ modelId: "m1", name: "M1" }] } } });
    } else if (msg.method === "session/prompt") {
      // Emit 300 completed tool calls with oversized rawInput, then 1 pending tool that requests permission.
      const huge = "W".repeat(40_000);
      for (let i = 0; i < 300; i++) {
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", toolCallId: "done-" + i, title: "write_file", kind: "write", rawInput: { path: "/tmp/f" + i, content: huge } } } });
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call_update", toolCallId: "done-" + i, status: "completed", rawOutput: "ok" } } });
      }
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", toolCallId: "perm-1", title: "run_command", kind: "execute", rawInput: { command: "echo hi", giantBlob: huge } } } });
      send({ jsonrpc: "2.0", id: "p-req-1", method: "session/request_permission", params: { sessionId: "s1", toolCall: { toolCallId: "perm-1" }, options: [{ optionId: "allow", kind: "allow_once", name: "Allow" }] } });
      globalThis.__promptId = msg.id;
    } else if (msg.id === "p-req-1") {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call_update", toolCallId: "perm-1", status: "completed", rawOutput: "hi" } } });
      send({ jsonrpc: "2.0", id: globalThis.__promptId, result: { stopReason: "end_turn" } });
    } else if (msg.id !== undefined) {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    }
  }
});
`,
    { mode: 0o755 },
  );

  const bridge = startBridge(t, home, undefined, {
    agentId: "fake-acp",
    driver: "acp",
    runtimeMode: "approval-required",
    customAgent: { id: "fake-acp", name: "Fake ACP", command: process.execPath, args: [fakeAcp] },
  });
  void bridge.request("prompt", { message: "run" });
  const dialog = await bridge.waitFor((r) => r.type === "extension_ui_request" && r.method === "confirm");
  assert.equal(dialog.title, "run_command");
  assert.match(dialog.message, /echo hi/);
  assert.ok(dialog.message.length <= 1200);
  bridge.notify({ type: "extension_ui_response", id: dialog.id, confirmed: true });
  await bridge.waitFor((r) => r.type === "agent_settled");
});

test("streamed session load preserves multibyte characters split at chunk boundaries, U+2028/U+2029, blank lines, and skips a torn tail", async (t) => {
  const home = tempDir("pipi-external-boundary-");
  const sessionFile = path.join(home, "boundary.pipi-agent.jsonl");
  const now = Date.now();
  const headerLine = JSON.stringify({
    type: "pipi_external_session",
    version: 2,
    id: "boundary-session",
    driver: "claude",
    agentId: "claude",
    cwd: home,
    created: now,
    modified: now,
  });
  const chunkBytes = 128 * 1024;
  const crossingRecord = (baseBytes, char, tag) => {
    const charBytes = Buffer.byteLength(char, "utf8");
    const build = (filler) => {
      const text = `${"f".repeat(filler)}${char}端点-${tag}\u2028中文\u2029🚀`;
      const line = JSON.stringify({
        type: "message",
        message: { role: "user", content: [{ type: "text", text }], timestamp: now + filler },
      });
      return { line, text };
    };
    const probe = build(0);
    const charIndex = probe.line.indexOf(char);
    const prefixBytes = Buffer.byteLength(probe.line.slice(0, charIndex), "utf8");
    const firstCrossingResidue = chunkBytes - (charBytes - 1);
    const filler = (firstCrossingResidue - ((baseBytes + prefixBytes) % chunkBytes) + chunkBytes) % chunkBytes;
    const built = build(filler);
    const builtIndex = built.line.indexOf(char);
    const residue = (baseBytes + Buffer.byteLength(built.line.slice(0, builtIndex), "utf8")) % chunkBytes;
    assert.ok(residue >= firstCrossingResidue, `${tag} did not land on a chunk boundary`);
    return { ...built, residue };
  };

  const firstBase = Buffer.byteLength(headerLine) + 1;
  const first = crossingRecord(firstBase, "中", "cjk");
  const secondBase = firstBase + Buffer.byteLength(first.line) + 1;
  const second = crossingRecord(secondBase, "🚀", "emoji");
  const tornTail = `{"type":"message","message":{"role":"user","content":[{"type":"text","text":"torn"}`;
  fs.writeFileSync(sessionFile, `${headerLine}\n${first.line}\n\n${second.line}\n${tornTail}`, { mode: 0o600 });

  const bridge = startBridge(t, home, undefined, { agentId: "claude", driver: "claude" });
  const switched = await bridge.request("switch_session", { sessionPath: sessionFile });
  assert.equal(switched.success, true);
  const snapshot = await bridge.request("get_messages");
  const users = snapshot.data.messages.filter((m) => m.role === "user");
  assert.equal(users.length, 2, "blank lines and the torn tail must not become messages");
  assert.equal(users[0].content[0].text, first.text);
  assert.equal(users[1].content[0].text, second.text);
  assert.ok(users[0].content[0].text.includes("\u2028"), "U+2028 stayed inside the record");
  assert.ok(users[0].content[0].text.includes("\u2029"), "U+2029 stayed inside the record");
  assert.equal(users[0].content[0].text.includes("\ufffd"), false, "split CJK bytes were corrupted");
  assert.equal(users[1].content[0].text.includes("\ufffd"), false, "split emoji bytes were corrupted");
});

test("host cold-load of a synthetic large transcript keeps RSS bounded and streaming rewrite preserves original payloads", async (t) => {
  const home = tempDir("pipi-external-large-load-");
  const sessionFile = path.join(home, "large-cold-load.pipi-agent.jsonl");
  const now = Date.now();
  const payload = `P${"L".repeat(4 * 1024 * 1024)}`;
  const targetBytes = 32 * 1024 * 1024;
  const headerLine = JSON.stringify({
    type: "pipi_external_session",
    version: 2,
    id: "large-cold-load",
    driver: "claude",
    agentId: "claude",
    cwd: home,
    created: now,
    modified: now,
  });
  let written = Buffer.byteLength(headerLine) + 1;
  let count = 0;
  const fd = fs.openSync(sessionFile, "w", 0o600);
  try {
    fs.writeSync(fd, `${headerLine}\n`);
    while (written < targetBytes) {
      const line = JSON.stringify({
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: `large-${count}`,
          toolName: "read",
          content: [{ type: "text", text: payload }],
          isError: false,
          timestamp: now + count,
        },
      });
      fs.writeSync(fd, `${line}\n`);
      written += Buffer.byteLength(line) + 1;
      count++;
    }
  } finally {
    fs.closeSync(fd);
  }
  assert.ok(count >= 7, `synthetic transcript too small (${count} lines)`);

  const host = await startHost(t, home);
  const baseline = await rssBytes(host.child.pid);
  const monitor = startRssMonitor(host.child.pid);
  const switched = await host.request("switch_session", { sessionPath: sessionFile });
  assert.equal(switched.success, true);
  const immediate = await rssBytes(host.child.pid);
  await new Promise((resolve) => setTimeout(resolve, 120));
  const settled = await rssBytes(host.child.pid);
  const sampled = await monitor.stop();
  const peak = Math.max(sampled.peakBytes, immediate || 0, settled || 0);
  if (baseline !== undefined && peak && settled !== undefined) {
    const peakDelta = peak - baseline;
    const settledDelta = settled - baseline;
    console.log(`[host-rss] baseline=${(baseline / 1024 / 1024).toFixed(1)} MiB peak=${(peak / 1024 / 1024).toFixed(1)} MiB settled=${(settled / 1024 / 1024).toFixed(1)} MiB settledDelta=${(settledDelta / 1024 / 1024).toFixed(1)} MiB`);
    assert.ok(peakDelta < 80 * 1024 * 1024, `cold-load peak RSS grew ${(peakDelta / 1024 / 1024).toFixed(1)} MB for a ${(written / 1024 / 1024).toFixed(1)} MB transcript`);
    assert.ok(settledDelta < 64 * 1024 * 1024, `post-load live RSS grew ${(settledDelta / 1024 / 1024).toFixed(1)} MB for a ${(written / 1024 / 1024).toFixed(1)} MB transcript`);
  }

  const snapshot = await host.request("get_messages");
  const tools = snapshot.data.messages.filter((m) => m.role === "toolResult");
  assert.equal(tools.length, count);
  for (const tool of tools) {
    const text = tool.content?.find((b) => b.type === "text")?.text || "";
    assert.ok(text.length < 70_000, `large tool output stayed untrimmed in memory (${text.length})`);
    assert.match(text, /complete output is in the session file/);
  }

  const renamed = await host.request("set_session_name", { name: "large rewrite preserves payloads" });
  assert.equal(renamed.success, true);
  const rewritten = fs.readFileSync(sessionFile, "utf8");
  assert.equal(rewritten.includes("large rewrite preserves payloads"), true, "new session name was not persisted");
  assert.equal(rewritten.split(payload).length - 1, count, "streaming rewrite did not preserve every original large payload");
});


test("bounded cold-load memory benchmark: 5,000 messages retain under 15% of the unbounded heap and rewrite loses no rows", async (t) => {
  const home = tempDir("pipi-external-window-bench-");
  const source = path.join(home, "large-5000.pipi-agent.jsonl");
  const now = Date.now();
  const fd = fs.openSync(source, "w", 0o600);
  try {
    fs.writeSync(fd, `${JSON.stringify({ type: "pipi_external_session", version: 2, id: "window-bench", driver: "test", agentId: "test", cwd: home, created: now, modified: now })}\n`);
    const payload = "x".repeat(4096);
    for (let index = 0; index < 5000; index++) {
      const assistant = index % 2 === 1;
      const message = {
        role: assistant ? "assistant" : "user",
        content: [{ type: "text", text: `${index}-${payload}` }],
        timestamp: now + index,
        ...(assistant ? { usage: { input: 0, output: 0, totalTokens: 0, cost: 0 }, stopReason: "stop" } : {}),
      };
      fs.writeSync(fd, `${JSON.stringify({ type: "message", message })}\n`);
    }
  } finally {
    fs.closeSync(fd);
  }

  const runner = path.join(home, "window-bench.mjs");
  fs.writeFileSync(
    runner,
    `import fs from "node:fs";
import { createExternalAgentSession } from ${JSON.stringify(pathToFileURL(BRIDGE).href)};
const [sessionFile, mode] = process.argv.slice(2);
const extra = mode === "unbounded" ? { memoryWindowMessages: 0 } : {};
globalThis.gc(); globalThis.gc();
const before = process.memoryUsage().heapUsed;
const waits = new Map();
let seq = 0;
const session = createExternalAgentSession(
  { cwd: ${JSON.stringify(home)}, agentId: "test", driver: "test", runtimeMode: "full-access", ...extra },
  { emit(record) { if (record.type === "response" && waits.has(record.id)) { waits.get(record.id)(record); waits.delete(record.id); } } },
);
const request = (type, args = {}) => new Promise((resolve) => {
  const id = "bench" + ++seq;
  waits.set(id, resolve);
  session.handleLine(JSON.stringify({ id, type, ...args }));
});
const switched = await request("switch_session", { sessionPath: sessionFile });
if (!switched.success) throw new Error(switched.error);
globalThis.gc(); globalThis.gc();
const after = process.memoryUsage().heapUsed;
const stats = (await request("get_session_stats")).data;
const all = (await request("get_messages")).data.messages.length;
const renamed = await request("set_session_name", { name: "rewrite-" + mode });
if (!renamed.success) throw new Error(renamed.error);
const diskMessages = fs.readFileSync(sessionFile, "utf8").split("\\n").filter((line) => line.startsWith('{"type":"message"')).length;
console.log(JSON.stringify({ before, after, retained: after - before, total: stats.totalMessages, all, diskMessages }));
session.close();
`,
  );

  async function measure(mode) {
    const copy = path.join(home, `${mode}.pipi-agent.jsonl`);
    fs.copyFileSync(source, copy);
    const { stdout } = await execFileAsync(process.execPath, ["--expose-gc", runner, copy, mode], { env: { ...process.env, PIPI_HOME: path.join(home, ".pipi") }, timeout: 20_000, maxBuffer: 1024 * 1024 });
    return JSON.parse(stdout.trim().split("\n").at(-1));
  }
  const unbounded = await measure("unbounded");
  const bounded = await measure("bounded");
  const reduction = (unbounded.retained - bounded.retained) / unbounded.retained;
  console.log(`[window-bench] unbounded=${(unbounded.retained / 1024 / 1024).toFixed(2)} MiB bounded=${(bounded.retained / 1024 / 1024).toFixed(2)} MiB reduction=${(reduction * 100).toFixed(2)}%`);
  assert.equal(unbounded.total, 5000);
  assert.equal(bounded.total, 5000);
  assert.equal(unbounded.all, 5000);
  assert.equal(bounded.all, 5000);
  assert.equal(unbounded.diskMessages, 5000);
  assert.equal(bounded.diskMessages, 5000);
  assert.ok(reduction >= 0.85, `bounded tail retained only ${(reduction * 100).toFixed(2)}% less heap than the unbounded baseline`);
}, { timeout: 45_000 });

test("a 1 MiB prompt screenshot adds under 4 KiB to JSONL and reloads through its readable cachePath", async (t) => {
  const home = tempDir("pipi-external-image-jsonl-");
  const bridge = startBridge(t, home, undefined, { agentId: "test", driver: "test" });
  bridge.notify({ type: "present_media", payload: { items: [{ path: path.join(home, "seed.png"), name: "seed.png" }] } });
  await bridge.waitFor((r) => r.type === "message_end" && r.message?.role === "assistant");
  const seeded = await bridge.request("flush");
  assert.equal(seeded.success, true);
  const file = bridge.records.find((r) => r.type === "pipi_session_file")?.file;
  assert.ok(file, "bridge did not report its session file");
  const beforeBytes = fs.statSync(file).size;

  const imageBytes = Buffer.alloc(1024 * 1024, 0x41);
  const imageData = imageBytes.toString("base64");
  void bridge.request("prompt", { message: "screenshot turn", images: [{ type: "image", data: imageData, mimeType: "image/png" }] });
  await bridge.waitFor((r) => r.type === "agent_settled");
  const flushed = await bridge.request("flush");
  assert.equal(flushed.success, true);
  const delta = fs.statSync(file).size - beforeBytes;
  console.log(`[image-jsonl] delta=${delta} bytes for a 1 MiB screenshot`);
  assert.ok(delta < 4096, `JSONL grew ${delta} bytes for a 1 MiB screenshot`);

  const diskUser = fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((line) => line.type === "message" && line.message?.role === "user")
    .at(-1)?.message;
  const diskImage = diskUser?.content?.find((block) => block.type === "image");
  assert.equal(diskImage?.data, undefined);
  assert.ok(typeof diskImage?.cachePath === "string", "new screenshot was not materialized to cachePath");
  assert.deepEqual(fs.readFileSync(diskImage.cachePath), imageBytes);

  const cold = startBridge(t, home, undefined, { agentId: "test", driver: "test" });
  const switched = await cold.request("switch_session", { sessionPath: file });
  assert.equal(switched.success, true);
  const history = await cold.request("get_messages");
  const loadedImage = history.data.messages.filter((m) => m.role === "user").at(-1)?.content?.find((block) => block.type === "image");
  assert.equal(loadedImage?.data, undefined);
  assert.equal(loadedImage?.cachePath, diskImage.cachePath);
  assert.deepEqual(fs.readFileSync(loadedImage.cachePath), imageBytes);
});

test("persisted toolResult text is byte-capped head-and-tail while user and assistant text stay intact", async (t) => {
  const home = tempDir("pipi-external-tool-cap-");
  const bin = path.join(home, "mock-claude-tool-cap.mjs");
  fs.writeFileSync(
    bin,
    `#!/usr/bin/env node
const big = "HEAD" + "x".repeat(300000) + "TAIL";
console.log(JSON.stringify({ type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "c1", name: "read", input: {} }] } }));
console.log(JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "c1", content: [{ type: "text", text: big }] }] } }));
console.log(JSON.stringify({ type: "assistant", message: { id: "m2", content: [{ type: "text", text: "Done." }] } }));
console.log(JSON.stringify({ type: "result", is_error: false }));
`,
    { mode: 0o755 },
  );
  const bridge = startBridge(t, home, bin);
  const imageData = "a".repeat(70_000);
  void bridge.request("prompt", { message: "normal user prompt", images: [{ type: "image", data: imageData, mimeType: "image/png" }] });
  await bridge.waitFor((r) => r.type === "agent_settled");
  await new Promise((resolve) => setTimeout(resolve, 80));

  const file = bridge.records.find((r) => r.type === "pipi_session_file")?.file;
  assert.ok(file, "bridge did not report its session file");
  const rows = fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const messages = rows.filter((row) => row.type === "message").map((row) => row.message);
  const tool = messages.find((message) => message.role === "toolResult");
  assert.ok(tool, "the tool result was not persisted");
  const toolText = tool.content.find((block) => block.type === "text")?.text || "";
  assert.ok(Buffer.byteLength(toolText, "utf8") <= PERSISTED_TOOL_RESULT_TEXT_MAX_BYTES, `persisted tool text is ${Buffer.byteLength(toolText)} bytes`);
  assert.match(toolText, /\[\d+ bytes of tool output omitted from the persisted session\]/);
  assert.equal(toolText.startsWith("HEAD"), true);
  assert.equal(toolText.endsWith("TAIL"), true);
  assert.equal(fs.readFileSync(file, "utf8").includes("x".repeat(300_000)), false, "the oversized middle never reached the JSONL");

  const user = messages.find((message) => message.role === "user");
  const assistant = messages.find((message) => message.role === "assistant" && message.content?.some((block) => block.type === "text"));
  assert.equal(user.content.find((block) => block.type === "text")?.text, "normal user prompt");
  assert.equal(assistant.content.find((block) => block.type === "text")?.text, "Done.");
  const image = user.content.find((block) => block.type === "image");
  assert.equal(image?.data, undefined, "inline image base64 is not persisted");
  assert.ok(typeof image?.cachePath === "string" && fs.existsSync(image.cachePath), "the image is materialized in media-cache");
  assert.equal(fs.readFileSync(image.cachePath).toString("base64"), imageData);

  const renamed = await bridge.request("set_session_name", { name: "truncation survives rewrite" });
  assert.equal(renamed.success, true);
  const rewritten = fs.readFileSync(file, "utf8");
  assert.equal(rewritten.includes("x".repeat(300_000)), false, "a structural rewrite does not resurrect the omitted middle");
  assert.equal(rewritten.includes("normal user prompt"), true);
  assert.equal(rewritten.includes("Done."), true);
});

test("toolResult truncation is UTF-8 boundary safe and leaves normal-sized text untouched", () => {
  const small = "ordinary tool output";
  assert.equal(truncateToolResultTextForPersistence(small), small);

  const maxBytes = 2048;
  const oversized = ` zač ${"界".repeat(1200)} KONIEC`;
  const truncated = truncateToolResultTextForPersistence(oversized, maxBytes);
  assert.ok(Buffer.byteLength(truncated, "utf8") <= maxBytes);
  assert.equal(truncated.includes("\ufffd"), false, "truncation never splits a UTF-8 code point");
  assert.match(truncated, /\[\d+ bytes of tool output omitted from the persisted session\]/);
  assert.equal(truncated.startsWith(" zač "), true);
  assert.equal(truncated.endsWith("KONIEC"), true);
});
