// Qoder CLI's built-in ACP preset through the bridge: qodercli first / qoder
// fallback, `--acp`, pipi's MCP server, model discovery, and snake_case modes.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE = path.join(__dirname, "external-agent.mjs");
const QODER_ERROR = "ECONNRESET: The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()";

function writeFakeQoder(home) {
  const fake = path.join(home, "fake-qoder-acp.mjs");
  fs.writeFileSync(fake, `import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const logFile = process.env.FAKE_QODER_LOG;
const log = (rec) => fs.appendFileSync(logFile, JSON.stringify(rec) + "\\n");
log({ argv: process.argv.slice(2) });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
const echoError = "ECONNRESET: The socket connection was closed unexpectedly. For more information, pass \`verbose: true\` in the second argument to fetch()";
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  for (let at = buf.indexOf("\\n"); at >= 0; at = buf.indexOf("\\n")) {
    const line = buf.slice(0, at); buf = buf.slice(at + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (!msg.id) continue;
    log({ method: msg.method, params: msg.params });
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "qoder-cli", title: "Qoder CLI", version: "1.1.103" }, agentCapabilities: { loadSession: true, promptCapabilities: { image: true } } } });
    } else if (msg.method === "session/new") {
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "qoder-session", modes: { currentModeId: "default", availableModes: [
        { id: "default", name: "Default" }, { id: "accept_edits", name: "Accept Edits" }, { id: "bypass_permissions", name: "Bypass Permissions" }
      ] }, models: { currentModelId: "auto", availableModels: [{ modelId: "auto", name: "Auto" }] } } });
    } else if (msg.method === "session/set_mode") {
      send({ jsonrpc: "2.0", id: msg.id, result: { modeId: msg.params.modeId } });
    } else if (msg.method === "session/prompt") {
      const promptText = (msg.params.prompt || []).map((c) => c?.text || "").join("\\n");
      const say = (text) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
      const fail = () => send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: echoError } });
      if (promptText.includes("echo-error-only")) {
        say(\`**[Error] \${echoError}**\`);
        fail();
      } else if (promptText.includes("echo-error-after-prose")) {
        say(\`I checked the network first.\\n\\n**[Error] \${echoError}**\`);
        fail();
      } else if (promptText.includes("echo-error-different")) {
        say("The socket closed before the model answered, but this observation is not the provider error.");
        fail();
      } else if (promptText.includes("parallel-subagents")) {
        const sessionId = msg.params.sessionId;
        const slug = process.cwd().replace(/[^a-zA-Z0-9]/g, "-");
        const transcript = path.join(os.homedir(), ".qoder", "projects", slug, sessionId + ".jsonl");
        fs.mkdirSync(path.dirname(transcript), { recursive: true });
        const writeT = (record) => fs.appendFileSync(transcript, JSON.stringify(record) + "\\n");
        const assistant = (group, blocks) => writeT({ type: "assistant", isSidechain: false, responseGroupId: group, message: { role: "assistant", content: blocks } });
        const notice = (toolUseId) => writeT({ type: "user", isMeta: true, message: { role: "user", content: [{ type: "text", text: "[SYSTEM NOTIFICATION - NOT USER INPUT]\\n<task-notification>\\n<tool-use-id>" + toolUseId + "</tool-use-id>\\n<status>completed</status>\\n</task-notification>" }] } });
        const update = (update) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
        const chunk = (text) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
        const think = (text) => update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text } });
        const launch = (id, label) => {
          update({ sessionUpdate: "tool_call", toolCallId: id, status: "pending", title: "Agent", kind: "think", rawInput: { subagent_type: "Explore", description: label }, _meta: { qoder: { toolName: "Agent" } } });
          update({ sessionUpdate: "tool_call_update", toolCallId: id, status: "in_progress" });
          update({ sessionUpdate: "tool_call_update", toolCallId: id, status: "completed", content: [{ type: "content", content: { type: "text", text: "Async agent launched successfully.\\nagentId: agent-" + id + "\\nThe agent is working in the background. You will be notified automatically when it completes.\\noutput_file: /tmp/" + id + ".output" } }] });
        };
        writeT({ type: "user", message: { role: "user", content: [{ type: "text", text: promptText }] } });
        assistant("prelaunch", [{ type: "text", text: "Launching two Explore subagents in parallel." }]);
        assistant("prelaunch", [
          { type: "tool_use", id: "call_alpha", name: "Agent", input: { subagent_type: "Explore" } },
          { type: "tool_use", id: "call_beta", name: "Agent", input: { subagent_type: "Explore" } },
        ]);
        chunk("Launching two Explore subagents in parallel.");
        launch("call_alpha", "inspect alpha");
        launch("call_beta", "inspect beta");
        // This is the poisonous unmarked wire pattern captured from qodercli 1.1.103:
        // child thoughts and parent text byte-interleave, while leaked child tools never finish.
        think("Alpha child: scanning");
        chunk("Both subagents");
        think("Beta child: reading");
        chunk(" are running —");
        think("Alpha child: parseScope");
        chunk(" I'll combine their findings");
        think("Beta child: Composer tree");
        chunk(" once they report back.");
        update({ sessionUpdate: "tool_call", toolCallId: "leak_glob_alpha", status: "pending", title: "Glob", kind: "read", rawInput: { pattern: "**/alpha.txt" }, _meta: { qoder: { toolName: "Glob" } } });
        update({ sessionUpdate: "tool_call", toolCallId: "leak_glob_beta", status: "pending", title: "Glob", kind: "read", rawInput: { pattern: "**/beta.txt" }, _meta: { qoder: { toolName: "Glob" } } });
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        setTimeout(() => {
          // Late post-prompt sidechain frames: interleaved fragments of subagent results.
          think("Alpha result fragment: returns");
          chunk("undef");
          think("Beta result fragment: Composer");
          chunk("ined for unknown");
        }, 30);
        setTimeout(() => assistant("waiting", [
          { type: "thinking", thinking: "Both child agents are still running; wait for their notifications." },
          { type: "text", text: "Both subagents are running — I'll combine their findings once they report back." },
        ]), 70);
        setTimeout(() => notice("call_beta"), 110);
        setTimeout(() => notice("call_alpha"), 140);
        setTimeout(() => assistant("final", [
          { type: "thinking", thinking: "Both notifications are in; synthesize one clean parent answer." },
          { type: "text", text: "Alpha defines parseScope(value), which normalizes scope strings and returns undefined for unknown optional values, while beta describes a Composer tree containing SplitPane and StatusBar." },
        ]), 180);
      } else {
        say("ok");
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      }
    } else {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    }
  }
});
`);
  return fake;
}

function makeBin(home, fake, names) {
  const binDir = path.join(home, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  for (const name of names) {
    const file = path.join(binDir, name);
    fs.writeFileSync(file, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fake)} "$@"\n`, { mode: 0o755 });
  }
  return binDir;
}

function startBridge(t, { mode = "auto-accept-edits", names = ["qodercli"] } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-qoder-acp-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const fake = writeFakeQoder(home);
  const binDir = makeBin(home, fake, names);
  const logFile = path.join(home, "fake.jsonl");
  fs.writeFileSync(logFile, "");
  const config = { cwd: home, agentId: "qoder", driver: "acp", runtimeMode: mode, orchestratorUrl: "http://127.0.0.1:9999/mcp", orchestratorToken: "secret" };
  const env = { ...process.env, PATH: `${binDir}${path.delimiter}/usr/bin${path.delimiter}/bin`, PIPI_HOME: path.join(home, "pipi"), PI_CODING_AGENT_DIR: path.join(home, "agent"), HOME: home, FAKE_QODER_LOG: logFile, PIPI_QODER_TRANSCRIPT_POLL_MS: "20", PIPI_QODER_RELEASE_GRACE_MS: "30", PIPI_ACP_SUBAGENT_POLL_MS: "40", PIPI_ACP_WAKE_QUIET_MS: "250" };
  delete env.PI_CODING_AGENT_SESSION_DIR;
  const child = spawn(process.execPath, [BRIDGE, JSON.stringify(config)], { cwd: home, env, stdio: ["pipe", "pipe", "ignore"] });
  t.after(() => child.kill());
  const records = [];
  const waits = new Map();
  let watchers = [];
  let seq = 0, buffer = "";
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
      const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
      let rec; try { rec = JSON.parse(line); } catch { continue; }
      if (rec.type === "response" && waits.has(rec.id)) {
        waits.get(rec.id)(rec);
        waits.delete(rec.id);
        continue;
      }
      records.push(rec);
      watchers = watchers.filter((w) => !w());
    }
  });
  const send = (command) => new Promise((resolve, reject) => {
    const id = `q${++seq}`;
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${command.type}`)), 8000);
    waits.set(id, (rec) => { clearTimeout(timer); resolve(rec); });
    child.stdin.write(`${JSON.stringify({ id, ...command })}\n`);
  });
  const ok = async (command) => {
    const res = await send(command);
    assert.equal(res.success, true, res.error);
    return res.data;
  };
  const waitFor = (pred, label, ms = 8000) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`waited ${ms}ms for ${label}: ${JSON.stringify(records.map((r) => r.type))}`)), ms);
    const check = () => {
      if (!pred()) return false;
      clearTimeout(timer);
      resolve();
      return true;
    };
    if (!check()) watchers.push(check);
  });
  const settles = (count, ms = 8000) => waitFor(() => records.filter((r) => r.type === "agent_settled").length >= count, `settle #${count}`, ms);
  const logRecords = () => fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  return { ok, send, records, waitFor, settles, logRecords, binDir };
}

const assistantEnd = (bridge) => bridge.records.find((r) => r.type === "message_end" && r.message?.role === "assistant");
const textEnds = (bridge) => bridge.records.filter((r) => r.type === "message_update" && r.assistantMessageEvent?.type === "text_end").map((r) => r.assistantMessageEvent.content);
const savedAssistant = (bridge) => {
  const file = bridge.records.find((r) => r.type === "pipi_session_file")?.file;
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .find((rec) => rec.type === "message" && rec.message?.role === "assistant")?.message;
};

test("qodercli launches as qodercli --acp with pipi MCP and accept_edits mapped", async (t) => {
  const bridge = startBridge(t);
  const { models } = await bridge.ok({ type: "get_available_models" });
  assert.equal(models[0]?.id, "auto");
  const records = bridge.logRecords();
  assert.deepEqual(records.find((r) => r.argv)?.argv, ["--acp"]);
  const created = records.find((r) => r.method === "session/new");
  assert.equal(created?.params?.mcpServers?.[0]?.name, "pipi");
  assert.equal(created?.params?.mcpServers?.[0]?.env?.find((e) => e.name === "PIPI_ORCHESTRATOR_TOKEN")?.value, "secret");
  const mode = records.find((r) => r.method === "session/set_mode");
  assert.equal(mode?.params?.modeId, "accept_edits");
});

test("qoder is the fallback executable and bypass_permissions maps full-access", async (t) => {
  const bridge = startBridge(t, { mode: "full-access", names: ["qoder"] });
  await bridge.ok({ type: "get_available_models" });
  const records = bridge.logRecords();
  assert.deepEqual(records.find((r) => r.argv)?.argv, ["--acp"]);
  assert.equal(records.find((r) => r.method === "session/set_mode")?.params?.modeId, "bypass_permissions");
});

test("a Qoder error echoed as prose is kept only in errorMessage", async (t) => {
  const bridge = startBridge(t);
  assert.equal((await bridge.send({ type: "prompt", message: "echo-error-only" })).success, true);
  await bridge.settles(1);

  const end = assistantEnd(bridge);
  assert.equal(end.message.stopReason, "error");
  assert.equal(end.message.errorMessage, QODER_ERROR);
  assert.deepEqual(end.message.content, []);
  assert.equal(textEnds(bridge).at(-1), "");

  const { data } = await bridge.send({ type: "get_messages" });
  const assistant = data.messages.find((m) => m.role === "assistant");
  assert.equal(assistant.stopReason, "error");
  assert.equal(assistant.errorMessage, QODER_ERROR);
  assert.deepEqual(assistant.content, []);
  assert.deepEqual(savedAssistant(bridge)?.content, []);
});

test("real prose before a repeated Qoder error is preserved without the echoed tail", async (t) => {
  const bridge = startBridge(t);
  assert.equal((await bridge.send({ type: "prompt", message: "echo-error-after-prose" })).success, true);
  await bridge.settles(1);

  const end = assistantEnd(bridge);
  assert.equal(end.message.stopReason, "error");
  assert.equal(end.message.errorMessage, QODER_ERROR);
  assert.deepEqual(end.message.content, [{ type: "text", text: "I checked the network first." }]);
  assert.equal(textEnds(bridge).at(-1), "I checked the network first.");

  const { data } = await bridge.send({ type: "get_messages" });
  const assistant = data.messages.find((m) => m.role === "assistant");
  assert.deepEqual(assistant.content, [{ type: "text", text: "I checked the network first." }]);
  assert.deepEqual(savedAssistant(bridge)?.content, [{ type: "text", text: "I checked the network first." }]);
});

test("prose that differs from the Qoder errorMessage is left intact", async (t) => {
  const bridge = startBridge(t);
  assert.equal((await bridge.send({ type: "prompt", message: "echo-error-different" })).success, true);
  await bridge.settles(1);

  const body = "The socket closed before the model answered, but this observation is not the provider error.";
  const end = assistantEnd(bridge);
  assert.equal(end.message.stopReason, "error");
  assert.equal(end.message.errorMessage, QODER_ERROR);
  assert.deepEqual(end.message.content, [{ type: "text", text: body }]);
});

test("parallel Qoder subagents cannot interleave leaked child bytes into the parent reply", async (t) => {
  const bridge = startBridge(t);
  assert.equal((await bridge.send({ type: "prompt", message: "parallel-subagents" })).success, true);

  // Qoder's `session/prompt` has already returned by the time this projected
  // parent status appears, but both child agents are still unfinished. The
  // original run must remain open rather than idling and waking again later.
  await bridge.waitFor(
    () => bridge.records.some((r) => r.type === "message_update" && r.assistantMessageEvent?.type === "text_delta" && r.assistantMessageEvent.delta.includes("Both subagents are running")),
    "projected waiting status",
  );
  const { data: midState } = await bridge.send({ type: "get_state" });
  assert.equal(midState.isStreaming, true, "Qoder run must stay working while its background subagents run");
  assert.equal(bridge.records.filter((r) => r.type === "agent_settled").length, 0, "Qoder run settled while subagents were active");

  await bridge.settles(1, 10_000);

  const { data } = await bridge.send({ type: "get_messages" });
  const assistants = data.messages.filter((m) => m.role === "assistant");
  const texts = assistants.map((m) => m.content.filter((b) => b.type === "text").map((b) => b.text).join(""));
  assert.deepEqual(texts, [
    "Launching two Explore subagents in parallel.Both subagents are running — I'll combine their findings once they report back.",
    "Alpha defines parseScope(value), which normalizes scope strings and returns undefined for unknown optional values, while beta describes a Composer tree containing SplitPane and StatusBar.",
  ]);
  assert.equal(assistants[0]?.stopReason, "deferred", "a response-group checkpoint is a continuation fragment, not an answer");
  assert.equal(assistants[1]?.stopReason, "stop");
  assert.equal(assistants[1]?.turnStart, undefined, "the continuation after a fragment does not open another visual turn");

  const serialized = JSON.stringify(data.messages) + JSON.stringify(bridge.records);
  for (const leaked of ["Alpha child", "Beta child", "Alpha result fragment", "Beta result fragment", "leak_glob_alpha", "leak_glob_beta"]) {
    assert.equal(serialized.includes(leaked), false, `leaked subagent frame reached pipi: ${leaked}`);
  }
  assert.equal(serialized.includes("undefined for unknowned"), false, "character-interleaved text reached pipi");
  const agentEnds = bridge.records.filter((r) => r.type === "tool_execution_end" && r.toolName === "Agent");
  assert.equal(agentEnds.length, 2, "both parent Agent launch calls still close cleanly");

  const finalAnswer = "Alpha defines parseScope(value)";
  const finalEndIndex = bridge.records.findIndex(
    (r) => r.type === "message_end" && r.message?.role === "assistant" && JSON.stringify(r.message.content).includes(finalAnswer),
  );
  const settleIndex = bridge.records.findIndex((r) => r.type === "agent_settled");
  assert.ok(finalEndIndex >= 0, "clean final parent answer was not checkpointed");
  assert.ok(settleIndex > finalEndIndex, "run settled before the subagents' follow-up answer finished");
  assert.equal(bridge.records.filter((r) => r.type === "agent_start").length, 1, "subagent traffic must not open repeated post-settle wake runs");
  assert.equal(bridge.records.filter((r) => r.type === "agent_settled").length, 1);
});
