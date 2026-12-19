import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE = path.join(__dirname, "external-agent.mjs");

function startBridge(t, driver, agentId, binaryPath, extraConfig = {}, extraEnv = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `pipi-ext-media-${driver}-`));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const config = {
    cwd: home,
    agentId,
    driver,
    runtimeMode: "full-access",
    binaryPath,
    ...extraConfig,
  };
  const env = { ...process.env, PIPI_HOME: path.join(home, "pipi"), PI_CODING_AGENT_DIR: path.join(home, "agent"), ...extraEnv };
  delete env.PI_CODING_AGENT_SESSION_DIR;
  const child = spawn(process.execPath, [BRIDGE, JSON.stringify(config)], { cwd: home, env, stdio: ["pipe", "pipe", "ignore"] });
  t.after(() => child.kill());
  const records = [];
  const waits = new Map();
  let watchers = [];
  let buffer = "";
  let seq = 0;
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      records.push(rec);
      if (rec.type === "response" && rec.id && waits.has(rec.id)) {
        const resolve = waits.get(rec.id);
        waits.delete(rec.id);
        resolve(rec);
      }
      for (const w of watchers) w();
    }
  });
  const request = (type, args = {}) => {
    const id = `r${++seq}`;
    return new Promise((resolve) => {
      waits.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ id, type, ...args })}\n`);
    });
  };
  const waitUntil = (pred, timeoutMs = 4000) =>
    new Promise((resolve, reject) => {
      const check = () => {
        if (pred()) {
          watchers = watchers.filter((w) => w !== check);
          clearTimeout(timer);
          resolve();
        }
      };
      const timer = setTimeout(() => {
        watchers = watchers.filter((w) => w !== check);
        reject(new Error(`timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      watchers.push(check);
      check();
    });
  return { home, records, request, waitUntil, sendRaw: (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`) };
}

test("Claude tool_result preserves image blocks alongside text", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-mock-claude-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "mock-claude.mjs");
  fs.writeFileSync(
    bin,
    `#!/usr/bin/env node
console.log(JSON.stringify({ type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "c1", name: "screenshot", input: {} }] } }));
console.log(JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "c1", content: [{ type: "text", text: "Captured" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "QUJD" } }] }] } }));
console.log(JSON.stringify({ type: "assistant", message: { id: "m2", content: [{ type: "text", text: "Done." }] } }));
console.log(JSON.stringify({ type: "result", is_error: false }));
`,
    { mode: 0o755 },
  );
  const bridge = startBridge(t, "claude", "claude", bin);
  await bridge.request("prompt", { message: "take shot" });
  await bridge.waitUntil(() => bridge.records.some((r) => r.type === "agent_settled"));
  const toolEnd = bridge.records.find((r) => r.type === "tool_execution_end");
  assert.ok(toolEnd);
  assert.deepEqual(toolEnd.result.content, [
    { type: "text", text: "Captured" },
    { type: "image", data: "QUJD", mimeType: "image/png" },
  ]);
});

test("Codex mcp_tool_call preserves structuredContent and media blocks", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-mock-codex-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "mock-codex.mjs");
  fs.writeFileSync(
    bin,
    `#!/usr/bin/env node
console.log(JSON.stringify({ type: "thread.started", thread_id: "t1" }));
console.log(JSON.stringify({
  type: "item.completed",
  item: {
    id: "m1",
    type: "mcp_tool_call",
    tool: "present_files",
    arguments: { files: [{ path: "demo.mp4" }] },
    result: {
      content: [{ type: "text", text: "{}" }],
      structuredContent: { pipiMedia: true, items: [{ path: "/tmp/demo.mp4", kind: "video", exists: true }] }
    }
  }
}));
console.log(JSON.stringify({ type: "item.completed", item: { id: "a1", type: "agent_message", text: "Ready" } }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }));
`,
    { mode: 0o755 },
  );
  const bridge = startBridge(t, "codex", "codex", bin);
  await bridge.request("prompt", { message: "render" });
  await bridge.waitUntil(() => bridge.records.some((r) => r.type === "agent_settled"));
  const toolEnd = bridge.records.find((r) => r.type === "tool_execution_end");
  assert.ok(toolEnd);
  assert.equal(toolEnd.result.details?.pipiMedia, true);
  assert.equal(toolEnd.result.details?.items?.[0]?.kind, "video");
});

test("ACP forwards image/resource blocks from tool_call_update and agent_message_chunk", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-mock-acp-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "mock-acp.mjs");
  fs.writeFileSync(
    bin,
    `#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }));
  } else if (msg.method === "session/new") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-1" } }));
  } else if (msg.method === "session/prompt") {
    console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-1", update: { sessionUpdate: "tool_call", toolCallId: "tc1", title: "present_files", status: "in_progress" } } }));
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "acp-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc1",
          status: "completed",
          content: [{ type: "resource_link", uri: "file:///tmp/clip.mp4", name: "clip.mp4", mimeType: "video/mp4" }],
          rawOutput: { structuredContent: { pipiMedia: true, items: [{ path: "/tmp/clip.mp4", kind: "video", exists: true }] } }
        }
      }
    }));
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "acp-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "audio", data: "SUQz", mimeType: "audio/mpeg" } } }
    }));
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "acp-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } } }
    }));
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }));
  }
});
`,
    { mode: 0o755 },
  );
  const bridge = startBridge(t, "acp", "dsh", bin);
  await bridge.request("prompt", { message: "show me" });
  await bridge.waitUntil(() => bridge.records.some((r) => r.type === "agent_settled"));
  const toolEnd = bridge.records.find((r) => r.type === "tool_execution_end");
  assert.equal(toolEnd.result.details?.pipiMedia, true);
  assert.equal(toolEnd.result.content.some((b) => b.type === "resource" && b.uri === "file:///tmp/clip.mp4"), true);
  const assistantEnd = bridge.records.find((r) => r.type === "message_end" && r.message?.role === "assistant");
  assert.ok(assistantEnd.message.content.some((b) => b.type === "audio" && b.mimeType === "audio/mpeg"));
});

test("Antigravity step outputs are tool text or assistant prose, not media", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-agy media-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const step = (root, n) => path.join(root, "brain", "acp-1", ".system_generated", "steps", String(n), "output.txt");
  const cli = path.join(home, ".gemini", "antigravity-cli");
  const legacy = path.join(home, ".gemini", "antigravity");
  const external = step(home, 1);
  const link = (file) => ({ type: "resource_link", uri: pathToFileURL(file).href });
  const cliLink = link(step(cli, 4595));
  const externalLink = link(external);
  for (const [file, body] of [[step(cli, 4595), "Restored CLI reply."], [step(legacy, 1), "Restored legacy reply."], [external, "Not a reply."]]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
  }
  const unreadable = step(cli, 2);
  if (process.platform !== "win32") {
    fs.mkdirSync(path.dirname(unreadable), { recursive: true });
    fs.symlinkSync(external, unreadable);
  }
  const updates = [
    { sessionUpdate: "tool_call", toolCallId: "tc", title: "Run command", status: "in_progress" },
    { sessionUpdate: "tool_call_update", toolCallId: "tc", status: "completed",
      content: [{ type: "content", content: cliLink }, externalLink],
      rawOutput: { content: [{ type: "text", text: "Command finished." }, { type: "resource", resource: { uri: cliLink.uri, text: "Tool detail." } }] } },
    { sessionUpdate: "agent_message_chunk", content: [
      cliLink, { type: "resource", resource: { uri: link(step(legacy, 1)).uri } },
      { type: "resource", resource: { uri: cliLink.uri, text: "Inline reply." } }, link(unreadable), externalLink,
    ] },
  ];
  const bin = path.join(home, "mock-acp.mjs");
  fs.writeFileSync(bin, `#!/usr/bin/env node
import readline from "node:readline";
const send = (msg) => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
for await (const line of readline.createInterface({ input: process.stdin })) {
  const { method, id } = JSON.parse(line);
  if (method === "initialize") send({ id, result: { protocolVersion: 1 } });
  if (method === "session/new") send({ id, result: { sessionId: "acp-1" } });
  if (method === "session/prompt") {
    for (const update of ${JSON.stringify(updates)}) send({ method: "session/update", params: { sessionId: "acp-1", update } });
    send({ id, result: { stopReason: "end_turn" } });
  }
}
`, { mode: 0o755 });
  const bridge = startBridge(t, "acp", "antigravity", bin, {}, { HOME: home, USERPROFILE: home, ANTIGRAVITY_CLI_HOME: "" });
  await bridge.request("prompt", { message: "go" });
  await bridge.waitUntil(() => bridge.records.some((r) => r.type === "agent_settled"));
  const ordinary = { type: "resource", uri: externalLink.uri };
  assert.deepEqual(bridge.records.find((r) => r.type === "tool_execution_end").result.content, [
    { type: "text", text: `Command finished.\n\n${cliLink.uri}\n\nTool detail.` }, ordinary,
  ]);
  const events = bridge.records.filter((r) => r.type === "message_update").map((r) => r.assistantMessageEvent);
  assert.deepEqual(events.filter((e) => e.type === "text_delta").map((e) => e.delta), [
    "Restored CLI reply.", "Restored legacy reply.", "Inline reply.", `Unable to display Antigravity step output: ${link(unreadable).uri}`,
  ]);
  assert.deepEqual(events.filter((e) => e.type === "media_block").map((e) => e.block), [ordinary]);
});

test("ACP normalizes Antigravity Run mcp_pipi_present_files and preserves args/rawOutput across updates", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-mock-acp-agy-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "mock-acp-agy.mjs");
  fs.writeFileSync(
    bin,
    `#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }));
  } else if (msg.method === "session/new") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-agy" } }));
  } else if (msg.method === "session/prompt") {
    // 1. Exact Antigravity shape: "Run mcp_pipi_present_files" with rawInput on tool_call and empty completed update.
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "acp-agy",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc_agy_1",
          title: "Run mcp_pipi_present_files",
          status: "in_progress",
          rawInput: {
            title: "Previews",
            files: [{ path: "/tmp/before.png", title: "Before" }, { path: "/tmp/after.png", title: "After" }]
          }
        }
      }
    }));
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "acp-agy",
        update: { sessionUpdate: "tool_call_update", toolCallId: "tc_agy_1", status: "completed" }
      }
    }));
    // 2. Generic title on tool_call, late name + rawInput + direct pipiMedia rawOutput on tool_call_update.
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "acp-agy",
        update: { sessionUpdate: "tool_call", toolCallId: "tc_agy_2", title: "Show artifacts", status: "pending" }
      }
    }));
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "acp-agy",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc_agy_2",
          name: "mcp_pipi_present_files",
          status: "completed",
          rawInput: { files: [{ path: "/tmp/late.png" }] },
          rawOutput: { pipiMedia: true, items: [{ path: "/tmp/late.png", kind: "image", exists: true }] }
        }
      }
    }));
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "acp-agy", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Shown above." } } }
    }));
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }));
  }
});
`,
    { mode: 0o755 },
  );
  const bridge = startBridge(t, "acp", "antigravity", bin);
  await bridge.request("prompt", { message: "show previews" });
  await bridge.waitUntil(() => bridge.records.some((r) => r.type === "agent_settled"));

  const ends = bridge.records.filter((r) => r.type === "tool_execution_end");
  assert.equal(ends.length, 2);
  assert.equal(ends[0].toolName, "present_files");
  assert.equal(ends[1].toolName, "present_files");
  assert.equal(ends[1].result.details?.pipiMedia, true);

  const assistantEnd = bridge.records.find((r) => r.type === "message_end" && r.message?.role === "assistant");
  const calls = assistantEnd.message.content.filter((b) => b.type === "toolCall");
  assert.equal(calls[0].name, "present_files");
  assert.equal(calls[0].arguments.files.length, 2);
  assert.equal(calls[1].name, "present_files");
  assert.deepEqual(calls[1].arguments.files, [{ path: "/tmp/late.png" }]);
});

test("external-agent accepts daemon present_media side-channel mid-turn, exposes it in pending(), and persists it", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-mock-acp-sc-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "mock-acp-hold.mjs");
  fs.writeFileSync(
    bin,
    `#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }));
  } else if (msg.method === "session/new") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-hold" } }));
  } else if (msg.method === "session/prompt") {
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "acp-hold", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Working..." } } }
    }));
    setTimeout(() => {
      console.log(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "acp-hold", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: " All done." } } }
      }));
      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }));
    }, 250);
  }
});
`,
    { mode: 0o755 },
  );
  const bridge = startBridge(t, "acp", "antigravity", bin);
  await bridge.request("prompt", { message: "show gallery" });
  await bridge.waitUntil(() =>
    bridge.records.some((r) => r.type === "message_update" && r.assistantMessageEvent?.type === "text_delta"),
  );

  // Daemon pushes side-channel `present_media` while the turn is still streaming.
  bridge.sendRaw({
    type: "present_media",
    payload: {
      pipiMedia: true,
      title: "Direct Gallery",
      items: [{ path: "/tmp/direct.png", kind: "image", width: 320, height: 240, size: 1024, exists: true }],
    },
  });
  await bridge.waitUntil(() =>
    bridge.records.some((r) => r.type === "message_update" && r.assistantMessageEvent?.type === "media_block"),
  );

  // Mid-turn `get_messages` carries the pending `presented_media` block for reattaching clients.
  const mid = await bridge.request("get_messages");
  const pendingMsg = mid.data.messages.find((m) => m.role === "assistant" && m.stopReason === "pending");
  assert.ok(pendingMsg?.content?.some((b) => b.type === "presented_media" && b.title === "Direct Gallery"));

  await bridge.waitUntil(() => bridge.records.some((r) => r.type === "agent_settled"));
  const finalMsgs = await bridge.request("get_messages");
  const doneAssistant = finalMsgs.data.messages.find((m) => m.role === "assistant");
  assert.ok(doneAssistant?.content?.some((b) => b.type === "presented_media" && b.items[0]?.width === 320));
});

test("external-agent accepts the daemon's present_automation side-channel and persists a receipt block", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-mock-acp-automation-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "mock-acp-hold.mjs");
  fs.writeFileSync(
    bin,
    `#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }));
  } else if (msg.method === "session/new") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-auto" } }));
  } else if (msg.method === "session/prompt") {
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "acp-auto", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Setting it up." } } }
    }));
    setTimeout(() => {
      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }));
    }, 250);
  }
});
`,
    { mode: 0o755 },
  );
  const bridge = startBridge(t, "acp", "antigravity", bin);
  await bridge.request("prompt", { message: "watch deploys" });
  await bridge.waitUntil(() =>
    bridge.records.some((r) => r.type === "message_update" && r.assistantMessageEvent?.type === "text_delta"),
  );

  bridge.sendRaw({
    type: "present_automation",
    payload: {
      pipiAutomation: true,
      eventId: "aut_00aabbccdd",
      action: "created",
      triggerId: "trg_deploys",
      name: "Deploy watch",
      sourceType: "webhook",
      enabled: true,
      personaId: "default",
      createdAt: 1_700_000_000_000,
    },
  });
  await bridge.waitUntil(() =>
    bridge.records.some((r) => r.type === "message_update" && r.assistantMessageEvent?.type === "media_block"),
  );

  const live = bridge.records.find((r) => r.type === "message_update" && r.assistantMessageEvent?.type === "media_block");
  assert.equal(live.assistantMessageEvent.block.type, "automation_receipt");
  assert.equal(live.assistantMessageEvent.block.triggerId, "trg_deploys");
  assert.equal(live.assistantMessageEvent.block.pipiAutomation, undefined, "the daemon's marker is not part of the block");
  const mid = await bridge.request("get_messages");
  const pendingMsg = mid.data.messages.find((m) => m.role === "assistant" && m.stopReason === "pending");
  assert.ok(pendingMsg?.content?.some((b) => b.type === "automation_receipt" && b.eventId === "aut_00aabbccdd"));

  await bridge.waitUntil(() => bridge.records.some((r) => r.type === "agent_settled"));
  const finalMsgs = await bridge.request("get_messages");
  const doneAssistant = finalMsgs.data.messages.find((m) => m.role === "assistant");
  assert.ok(doneAssistant?.content?.some((b) => b.type === "automation_receipt" && b.name === "Deploy watch"));

  // A malformed side-channel payload injects nothing at all.
  bridge.sendRaw({ type: "present_automation", payload: { pipiAutomation: true, action: "created" } });
  await new Promise((resolve) => setTimeout(resolve, 60));
  const blocks = bridge.records.filter((r) => r.type === "message_update" && r.assistantMessageEvent?.type === "media_block");
  assert.equal(blocks.length, 1);
});

function writeAcpPromptImageMock(file, logFile, { capability, modelImages = true, rejectImages = false }) {
  fs.writeFileSync(
    file,
    `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";
const CAPABILITY = ${JSON.stringify(capability)};
const MODEL_IMAGES = ${JSON.stringify(modelImages)};
const REJECT_IMAGES = ${JSON.stringify(rejectImages)};
const LOG = ${JSON.stringify(logFile)};
const rl = readline.createInterface({ input: process.stdin });
const send = (msg) => console.log(JSON.stringify(msg));
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: CAPABILITY }, sessionCapabilities: {} }, agentInfo: { name: "mock-acp", version: "1" } } });
    return;
  }
  if (msg.method === "session/new") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "acp-img",
        models: { currentModelId: "m1", availableModels: [{ modelId: "m1", name: "M1", _meta: { "cognition.ai/supportsImages": MODEL_IMAGES } }] },
      },
    });
    return;
  }
  if (msg.method === "session/prompt") {
    fs.appendFileSync(LOG, JSON.stringify(msg.params.prompt) + "\\n");
    if (REJECT_IMAGES && msg.params.prompt.some((block) => block.type === "image")) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "unsupported image input for this model" } });
      return;
    }
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-img", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } } } });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    return;
  }
  send({ jsonrpc: "2.0", id: msg.id, result: {} });
});
`,
    { mode: 0o755 },
  );
}

async function runAcpImageCase(t, options, images = [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-acp-image-cap-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "mock-acp.mjs");
  const logFile = path.join(dir, "prompts.jsonl");
  writeAcpPromptImageMock(bin, logFile, options);
  const bridge = startBridge(t, "acp", "dsh", bin, { mediaCacheDir: path.join(dir, "media-cache") });
  await bridge.request("prompt", { message: "look", images });
  await bridge.waitUntil(() => bridge.records.some((r) => r.type === "agent_settled"));
  const prompts = fs
    .readFileSync(logFile, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  return { bridge, prompts };
}

/** `get_messages` until the memory trim that follows a save has let the user image's bytes go. */
async function waitForTrimmedUserImage(bridge, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  let block;
  while (Date.now() < deadline) {
    const history = await bridge.request("get_messages");
    block = history.data.messages.find((message) => message.role === "user")?.content?.find((item) => item.type === "image");
    if (block && block.data === undefined) return block;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  assert.fail(`the prompt image was never trimmed in memory: ${JSON.stringify(block)}`);
}

test("ACP prompt images are forwarded when transport and model both accept images", async (t) => {
  const { prompts } = await runAcpImageCase(t, { capability: true, modelImages: true });
  assert.equal(prompts.length, 1);
  assert.ok(prompts[0].some((block) => block.type === "image" && block.data === "aGVsbG8="));
});

test("ACP prompt images are withheld when either prompt capability or model metadata is text-only", async (t) => {
  for (const options of [
    { capability: false, modelImages: true },
    { capability: true, modelImages: false },
  ]) {
    const { bridge, prompts } = await runAcpImageCase(t, options);
    assert.equal(prompts.length, 1);
    assert.ok(!prompts[0].some((block) => block.type === "image"));
    assert.equal(prompts[0][0]?.type, "text");
    assert.ok(!bridge.records.some((r) => r.type === "message_end" && r.message?.stopReason === "error"));
  }
});

test("ACP retries a rejected image prompt as text-only instead of failing the turn", async (t) => {
  const { bridge, prompts } = await runAcpImageCase(t, { capability: true, modelImages: true, rejectImages: true });
  assert.equal(prompts.length, 2);
  assert.ok(prompts[0].some((block) => block.type === "image"));
  assert.ok(!prompts[1].some((block) => block.type === "image"));
  assert.ok(!bridge.records.some((r) => r.type === "message_end" && r.message?.stopReason === "error"));
});

test("a prompt image keeps a readable cache file when the bridge lets its bytes go", async (t) => {
  // A screenshot's payload: well past what the bridge keeps inline once written.
  const data = Buffer.alloc(96 * 1024, 7).toString("base64");
  const { bridge, prompts } = await runAcpImageCase(t, { capability: true, modelImages: true }, [
    { type: "image", data, mimeType: "image/png" },
  ]);
  // The trim after the save takes the bytes out of the live history — and hands
  // the block the cache file that stands for them. Without that file the switch's
  // `get_messages` history carries an image block with nothing to draw, which the
  // app shows as a `1 image` pill where the first frame had the thumbnail.
  const block = await waitForTrimmedUserImage(bridge);
  assert.equal(block.data, undefined);
  assert.ok(block.cachePath, "the trimmed block names the file its bytes live in");
  assert.equal(fs.readFileSync(block.cachePath).toString("base64"), data);

  // The engine received the whole picture too: the turn's own prompt is built
  // after the save, so its bytes come from the cache file once memory let go.
  assert.ok(prompts[0].some((item) => item.type === "image" && item.data === data));

  // New writes do not duplicate the payload into the JSONL: the row names the
  // same cache file, while legacy inline rows remain readable untouched.
  const state = await bridge.request("get_state");
  const lines = fs
    .readFileSync(state.data.sessionFile, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const diskUser = lines.find((line) => line.type === "message" && line.message?.role === "user")?.message;
  const diskImage = diskUser.content.find((item) => item.type === "image");
  assert.equal(diskImage.data, undefined);
  assert.equal(diskImage.cachePath, block.cachePath);
  assert.equal(fs.readFileSync(diskImage.cachePath).toString("base64"), data);
});
