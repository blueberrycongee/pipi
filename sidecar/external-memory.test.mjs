import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE = path.join(__dirname, "external-agent.mjs");

function startBridge(t, home, binaryPath) {
  const env = { ...process.env, PI_CODING_AGENT_DIR: path.join(home, "agent") };
  delete env.PI_CODING_AGENT_SESSION_DIR;
  const child = spawn(process.execPath, [BRIDGE, JSON.stringify({ cwd: home, agentId: "claude", driver: "claude", runtimeMode: "full-access", binaryPath })], {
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
  const waitFor = async (pred, timeoutMs = 6000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const hit = records.find(pred);
      if (hit) return hit;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`timed out waiting for record: ${JSON.stringify(records.map((r) => r.type))}`);
  };
  return { records, request, waitFor };
}

test("persisted oversized tool output and prompt images are trimmed only in memory, never rewritten back cropped", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-external-memory-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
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
