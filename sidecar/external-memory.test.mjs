import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { tempDir } from "../tests/node-temp.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE = path.join(__dirname, "external-agent.mjs");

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

test("persisted oversized tool output and prompt images are trimmed only in memory, never rewritten back cropped", async (t) => {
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
  assert.equal(before.includes(imageData), true, "full image payload missing before rewrite");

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
  assert.equal(rewritten.includes(imageData), true, "structural rewrite lost the full image payload");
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
