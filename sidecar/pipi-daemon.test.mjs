import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import test from "node:test";
import { removeTempDir, stopChildProcess, tempDir } from "../tests/node-temp.mjs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { connectDaemon } from "./daemon-client.mjs";
import { CAPABILITIES_VERSION } from "./pipi-capabilities.mjs";
import { SPECS } from "./probe-agents-core.mjs";
import {
  applySnapshotByteBudget,
  ControlWebSocketConnection,
  conversationStarted,
  createWsFrameReader,
  extractPersonaSpecialty,
  idleUnloadDue,
  idleUnloadMsFor,
  isUnloadableIdleSession,
  splitFrameChunkBounds,
} from "./pipi-daemon.mjs";
import { closeMemoryDb, openMemoryDb } from "./memory-db.mjs";
import { strictSilentProtocolReply } from "./message-edits.mjs";

/** A boot-time agent probe can still be writing its cache while a daemon test
 *  tears down; remove once it has settled instead of racing the child. */
const removeTmp = async (dir) => {
  await removeTempDir(dir);
};

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DAEMON_SCRIPT = path.join(__dirname, "pipi-daemon.mjs");
const LINK_SCRIPT = path.join(__dirname, "daemon-link.mjs");
const CLI_SCRIPT = path.join(__dirname, "pipi-cli.mjs");
const MCP_STDIO_SCRIPT = path.join(__dirname, "pipi-mcp-stdio.mjs");
const PI_EXT_SCRIPT = path.join(__dirname, "pipi-orchestrator-extension.mjs");
const BRIDGE_SCRIPT = path.join(__dirname, "external-agent.mjs");
const FAKE_ACP_SCRIPT = path.join(__dirname, "..", "dev", "fake-acp.mjs");

/** Creates an isolated fake agent script speaking Pi's JSONL RPC protocol. */
function writeMockAgent(dir, options = {}) {
  const scriptPath = path.join(dir, "mock-pi.mjs");
  const sessionDir = path.join(dir, "sessions");
  fs.mkdirSync(sessionDir, { recursive: true });
  const mockInput = JSON.stringify(options.input || ["text"]);
  const mockEntries = JSON.stringify(options.entries ?? null);
  const mockLeafId = JSON.stringify(options.leafId ?? null);
  const dynamicEntries = JSON.stringify(Boolean(options.dynamicEntries));
  const code = `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

if (process.argv[2] === "--version") {
  process.stdout.write(${JSON.stringify(options.version ?? "1.8.0")} + "\\n");
  process.exit(0);
}

if (process.argv[2] === "run" && process.argv[3] === "--format") {
  process.stdout.write(
    JSON.stringify({
      type: "text",
      part: {
        text: JSON.stringify({
          hasUrl: Boolean(process.env.PIPI_ORCHESTRATOR_URL),
          hasToken: Boolean(process.env.PIPI_ORCHESTRATOR_TOKEN),
        }),
      },
    }) + "\\n",
  );
  process.exit(0);
}

const SESSION_DIR = ${JSON.stringify(sessionDir)};
const MOCK_INPUT = ${mockInput};
const MOCK_ENTRIES = ${mockEntries};
const MOCK_LEAF_ID = ${mockLeafId};
const DYNAMIC_ENTRIES = ${dynamicEntries};
const COMMAND_LOG = ${JSON.stringify(options.commandLog || "")};
const PI_STYLE_ENTRIES = ${JSON.stringify(Boolean(options.piStyleEntries))};
const POISON_ENTRIES = ${JSON.stringify(options.poisonEntries ?? [])};
const FAIL_STRUCTURAL_ONCE = ${JSON.stringify(Boolean(options.failStructuralOnce))};
const FAIL_STRUCTURAL_ALWAYS = ${JSON.stringify(Boolean(options.failStructuralAlways))};
let structuralFailures = 0;
let poisonEnabled = true;
if (process.env.PIPI_MOCK_BOOTLOG) {
  try { fs.appendFileSync(process.env.PIPI_MOCK_BOOTLOG, String(process.pid) + "\\n"); } catch {}
}
let seq = 0;
let sessionFile = path.join(SESSION_DIR, \`sess-\${process.pid}-\${Date.now()}.jsonl\`);
let messages = [];
let isStreaming = false;
let runtimeMode = process.env.PIPI_RUNTIME_MODE || "full-access";
let currentModel = { id: "mock-1", name: "Mock 1", api: "mock", provider: "mock", reasoning: true, input: MOCK_INPUT, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
let thinkingLevel = "medium";
let modelSelectionChanged = false;
let thinkingSelectionChanged = false;
let currentAbort = null;
const pendingUi = new Map();
const queued = { steering: [], followUp: [] };

function saveMessages() {
  if (!sessionFile) {
    sessionFile = path.join(SESSION_DIR, \`sess-\${process.pid}-\${Date.now()}-\${++seq}.jsonl\`);
  }
  if (!PI_STYLE_ENTRIES) {
    fs.writeFileSync(
      sessionFile,
      messages.map((m) => JSON.stringify({ type: "message", message: m })).join("\\n") + (messages.length ? "\\n" : ""),
    );
    return;
  }
  const entries = [{ type: "session", version: 3, id: \`sess-\${process.pid}\`, timestamp: new Date().toISOString(), cwd: process.cwd() }];
  let parentId = null;
  const appendEntry = (entry) => {
    entries.push({ ...entry, parentId });
    parentId = entry.id;
  };
  if (modelSelectionChanged) appendEntry({ type: "model_change", id: "mock-model", timestamp: new Date().toISOString(), provider: currentModel.provider, modelId: currentModel.id });
  if (thinkingSelectionChanged) appendEntry({ type: "thinking_level_change", id: "mock-thinking", timestamp: new Date().toISOString(), thinkingLevel });
  if (poisonEnabled) for (const entry of POISON_ENTRIES) appendEntry(entry);
  messages.forEach((message, index) => appendEntry({ type: "message", id: \`mock-message-\${index}\`, timestamp: new Date().toISOString(), message }));
  fs.writeFileSync(sessionFile, entries.map((entry) => JSON.stringify(entry)).join("\\n") + (entries.length ? "\\n" : ""));
}

function loadMessages(targetPath) {
  sessionFile = targetPath;
  if (!fs.existsSync(targetPath)) {
    messages = [];
    return;
  }
  const rows = fs
    .readFileSync(targetPath, "utf8")
    .split("\\n")
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return undefined;
      }
    })
    .filter(Boolean);
  for (const row of rows) {
    if (row?.type === "model_change") {
      currentModel = { ...currentModel, provider: row.provider || currentModel.provider, id: row.modelId || currentModel.id, name: row.modelId || currentModel.name };
      modelSelectionChanged = true;
    } else if (row?.type === "thinking_level_change") {
      thinkingLevel = row.thinkingLevel || thinkingLevel;
      thinkingSelectionChanged = true;
    }
  }
  messages = rows.map((row) => (row?.type === "message" ? row.message : row?.role ? row : undefined)).filter(Boolean);
}
saveMessages();

function recordCommand(cmd) {
  if (!COMMAND_LOG) return;
  try {
    fs.appendFileSync(
      COMMAND_LOG,
      JSON.stringify({
        session: process.env.PIPI_SESSION_ID || "",
        pid: process.pid,
        id: cmd.id,
        type: cmd.type,
        provider: cmd.provider,
        modelId: cmd.modelId,
        level: cmd.level,
        configId: cmd.configId,
        message: cmd.type === "prompt" ? String(cmd.message || "") : undefined,
        model: cmd.type === "prompt" ? { provider: currentModel.provider, id: currentModel.id } : undefined,
        thinkingLevel: cmd.type === "prompt" ? thinkingLevel : undefined,
      }) + "\\n",
    );
  } catch {}
}

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

async function callMcp(name, args) {
  const res = await fetch(process.env.PIPI_ORCHESTRATOR_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: \`Bearer \${process.env.PIPI_ORCHESTRATOR_TOKEN}\`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++seq, method: "tools/call", params: { name, arguments: args } }),
  });
  return res.json();
}

function mcpPayload(res) {
  try {
    return JSON.parse(res?.result?.content?.[0]?.text || "{}");
  } catch {
    return {};
  }
}

function emitToolExchange(toolCallId, toolName, args, result, isError) {
  const callMsg = {
    role: "assistant",
    content: [{ type: "toolCall", id: toolCallId, name: toolName, arguments: args || {} }],
    stopReason: "toolUse",
    timestamp: Date.now(),
  };
  const toolMsg = {
    role: "toolResult",
    toolCallId,
    toolName,
    content: result?.content || [],
    ...(result?.details ? { details: result.details } : {}),
    isError: isError === true,
    timestamp: Date.now(),
  };
  messages.push(callMsg, toolMsg);
  saveMessages();
  emit({ type: "message_start", message: callMsg });
  emit({ type: "message_end", message: callMsg });
  emit({ type: "tool_execution_start", toolCallId, toolName, args: args || {} });
  emit({ type: "tool_execution_end", toolCallId, toolName, result: result || { content: [] }, isError: isError === true, durationMs: 1 });
  emit({ type: "message_start", message: toolMsg });
  emit({ type: "message_end", message: toolMsg });
}

function finishSilentToolCase(toolName, result, args = {}, isError = false) {
  emitToolExchange("tool_" + (++seq), toolName, args, result, isError);
  const asst = { role: "assistant", content: [{ type: "text", text: "<no-reply/>" }], stopReason: "stop", timestamp: Date.now() };
  messages.push(asst);
  saveMessages();
  emit({ type: "message_start", message: asst });
  emit({ type: "message_end", message: asst });
  emit({ type: "turn_end" });
  emit({ type: "agent_end", willRetry: false });
  return false;
}

async function runSingleTurn(promptText, promptImages = []) {
  let aborted = false;
  let cancelWait = null;
  currentAbort = () => {
    aborted = true;
    if (cancelWait) cancelWait();
  };

  const userMsg = {
    role: "user",
    content: promptImages.length ? [{ type: "text", text: promptText }, ...promptImages] : promptText,
    timestamp: Date.now(),
  };
  messages.push(userMsg);
  saveMessages();

  emit({ type: "agent_start" });
  emit({ type: "turn_start" });
  emit({ type: "message_start", message: userMsg });
  emit({ type: "message_end", message: userMsg });

  let cmdText = promptText;
  if (cmdText.startsWith("<pipi-persona") && cmdText.includes("</pipi-persona>")) {
    const endTag = cmdText.indexOf("</pipi-persona>");
    cmdText = cmdText.slice(endTag + "</pipi-persona>".length).trim();
  }
  if (cmdText.startsWith("<pipi-capabilities-update") && cmdText.includes("</pipi-capabilities-update>")) {
    const endTag = cmdText.indexOf("</pipi-capabilities-update>");
    cmdText = cmdText.slice(endTag + "</pipi-capabilities-update>".length).trim();
  }
  if (cmdText.startsWith("<pipi-message") && cmdText.includes("</pipi-message>")) {
    const gt = cmdText.indexOf(">");
    const endTag = cmdText.lastIndexOf("</pipi-message>");
    if (gt >= 0 && endTag > gt) cmdText = cmdText.slice(gt + 1, endTag).trim();
  }

  if (cmdText.startsWith("/pipi-runtime-mode ")) {
    runtimeMode = cmdText.slice("/pipi-runtime-mode ".length).trim();
    const reply = \`mode:\${runtimeMode}\`;
    const asst = { role: "assistant", content: [{ type: "text", text: reply }], stopReason: "stop", timestamp: Date.now() };
    messages.push(asst);
    saveMessages();
    emit({ type: "message_start", message: asst });
    emit({ type: "message_end", message: asst });
    emit({ type: "turn_end" });
    emit({ type: "agent_end", willRetry: false });
    return false;
  }

  if ((FAIL_STRUCTURAL_ONCE && structuralFailures === 0 && cmdText.startsWith("l2-structural")) || (FAIL_STRUCTURAL_ALWAYS && cmdText.startsWith("l2-structural"))) {
    structuralFailures += 1;
    const asst = {
      role: "assistant",
      content: [],
      stopReason: "error",
      errorMessage: "400 Missing text in content",
      timestamp: Date.now(),
    };
    messages.push(asst);
    saveMessages();
    poisonEnabled = false;
    emit({ type: "message_start", message: asst });
    emit({ type: "message_end", message: asst });
    emit({ type: "turn_end" });
    emit({ type: "agent_end", willRetry: false });
    return false;
  }

  if (cmdText.startsWith("fail:")) {
    const reason = cmdText.slice(5);
    const asst = {
      role: "assistant",
      content: [],
      stopReason: "error",
      errorMessage: reason,
      timestamp: Date.now(),
    };
    messages.push(asst);
    saveMessages();
    emit({ type: "message_start", message: asst });
    emit({ type: "message_end", message: asst });
    emit({ type: "turn_end" });
    emit({ type: "agent_end", willRetry: false });
    return false;
  }

  if (cmdText.startsWith("block:")) {
    const dialogId = \`dlg_\${++seq}\`;
    emit({
      type: "extension_ui_request",
      id: dialogId,
      method: "confirm",
      title: "Approve tool",
      message: cmdText.slice(6),
    });
    const ans = await new Promise((resolve) => {
      pendingUi.set(dialogId, resolve);
      cancelWait = () => {
        pendingUi.delete(dialogId);
        resolve({ confirmed: false, cancelled: true });
      };
    });
    const text = aborted ? "aborted" : ans?.confirmed ? "approved" : "denied";
    const asst = { role: "assistant", content: [{ type: "text", text }], stopReason: aborted ? "aborted" : "stop", timestamp: Date.now() };
    if (!aborted) {
      messages.push(asst);
      saveMessages();
    }
    emit({ type: "message_start", message: asst });
    emit({ type: "message_end", message: asst });
    emit({ type: "turn_end" });
    emit({ type: "agent_end", willRetry: false });
    return aborted;
  }

  if (cmdText.startsWith("wedge:")) {
    // The run starts and then dies silently: agent_start went out, and nothing
    // ever follows — abort is still answered, but no agent_end/agent_settled
    // comes behind it. What a wedged ACP worker reads as over the bridge.
    await new Promise(() => {});
  }

  if (cmdText.startsWith("tree:")) {
    const { spawn } = await import("node:child_process");
    const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: "ignore" });
    fs.writeFileSync(path.join(SESSION_DIR, "tree-child.pid"), String(child.pid));
    child.unref();
    await new Promise(() => {});
  }

  const dieMatch = /(?:^|[\\n>])die:(\\d+)/.exec(cmdText);
  if (dieMatch) {
    // Crash mid-run on its own: agent_start went out, then the process exits —
    // an exit the daemon never asked for.
    const ms = Number(dieMatch[1]) || 300;
    setTimeout(() => process.exit(1), ms);
    await new Promise(() => {});
  }

  if (cmdText.startsWith("abort-visible:")) {
    const [, msStr, ...rest] = cmdText.split(":");
    const ms = Number(msStr) || 5000;
    const visibleText = rest.join(":") || "partially visible before abort";
    const toolCallId = \`tool_\${++seq}\`;
    const asst = {
      role: "assistant",
      content: [
        { type: "text", text: visibleText },
        { type: "toolCall", id: toolCallId, name: "bash", arguments: { command: "sleep 30" } },
      ],
      stopReason: "toolUse",
      timestamp: Date.now(),
    };
    messages.push(asst);
    saveMessages();
    emit({ type: "message_start", message: asst });
    emit({ type: "message_end", message: asst });
    emit({ type: "tool_execution_start", toolCallId, toolName: "bash", args: { command: "sleep 30" } });
    await new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      cancelWait = () => {
        clearTimeout(t);
        resolve();
      };
    });
    if (aborted) {
      emit({ type: "tool_execution_end", toolCallId, toolName: "bash", result: { content: [{ type: "text", text: "aborted" }] }, isError: true, durationMs: 1 });
      emit({ type: "turn_end" });
      emit({ type: "agent_end", willRetry: false });
      return true;
    }
    emit({ type: "tool_execution_end", toolCallId, toolName: "bash", result: { content: [{ type: "text", text: "done" }] }, isError: false, durationMs: 1 });
    emit({ type: "turn_end" });
    emit({ type: "agent_end", willRetry: false });
    return false;
  }

  if (cmdText.startsWith("slow:")) {
    const [, msStr, ...rest] = cmdText.split(":");
    const ms = Number(msStr) || 500;
    await new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      cancelWait = () => {
        clearTimeout(t);
        resolve();
      };
    });
    if (aborted) {
      emit({ type: "turn_end" });
      emit({ type: "agent_end", willRetry: false });
      return true;
    }
    const reply = rest.join(":") || "done-slow";
    const asst = { role: "assistant", content: [{ type: "text", text: reply }], stopReason: "stop", timestamp: Date.now() };
    messages.push(asst);
    saveMessages();
    emit({ type: "message_start", message: asst });
    emit({ type: "message_end", message: asst });
    emit({ type: "turn_end" });
    emit({ type: "agent_end", willRetry: false });
    return false;
  }

  if (cmdText.startsWith("overflow:")) {
    const ms = Number(cmdText.slice(9)) || 700;
    const pending = { role: "assistant", content: [], stopReason: "pending", timestamp: Date.now() };
    emit({ type: "message_start", message: pending });
    const chunk = "x".repeat(16 * 1024);
    for (let i = 0; i < 80; i++) {
      emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: chunk } });
      emit({ type: "tool_execution_update", toolCallId: "long-call", toolName: "bash", partialResult: { content: [{ type: "text", text: chunk }] } });
    }
    const asst = { role: "assistant", content: [{ type: "text", text: "overflow final answer" }], stopReason: "stop", timestamp: Date.now() };
    messages.push(asst);
    saveMessages();
    emit({ type: "message_end", message: asst });
    await new Promise((resolve) => setTimeout(resolve, ms));
    emit({ type: "turn_end" });
    emit({ type: "agent_end", willRetry: false });
    return false;
  }

  if (cmdText === "native-snapshot-cut") {
    for (const name of ["first", "second"]) {
      const message = { role: "assistant", content: [{ type: "text", text: name + "x".repeat(600_000) }], stopReason: "stop", timestamp: Date.now() };
      messages.push(message);
      emit({ type: "message_end", message });
    }
    saveMessages();
    const message = { role: "assistant", content: [], timestamp: Date.now() };
    emit({ type: "message_start", message });
    const update = (assistantMessageEvent) => emit({ type: "message_update", assistantMessageEvent });
    update({ type: "text_start", contentIndex: 0 });
    const chunk = "y".repeat(16 * 1024);
    for (let i = 0; i < 80; i++) update({ type: "text_delta", contentIndex: 0, delta: chunk });
    update({ type: "thinking_start", contentIndex: 1 });
    update({ type: "thinking_delta", contentIndex: 1, delta: "thinking" });
    update({ type: "toolcall_start", contentIndex: 2, id: "native-call", toolName: "bash" });
    update({ type: "toolcall_delta", contentIndex: 2, delta: '{"command":"ec' });
    emit({ type: "extension_ui_request", id: "hold-native", method: "confirm", title: "release" });
    await new Promise((resolve) => pendingUi.set("hold-native", resolve));
    message.content = [{ type: "text", text: chunk.repeat(80) + " final" }];
    message.stopReason = "stop";
    messages.push(message);
    saveMessages();
    emit({ type: "message_end", message });
    emit({ type: "turn_end" });
    emit({ type: "agent_end", willRetry: false });
    return false;
  }

  if (cmdText === "media-only") {
    const asst = {
      role: "assistant",
      content: [{ type: "presented_media", title: "Generated image", items: [{ path: "preview.png", kind: "image", title: "preview.png" }] }],
      stopReason: "stop",
      timestamp: Date.now(),
    };
    messages.push(asst);
    saveMessages();
    emit({ type: "message_start", message: asst });
    emit({ type: "message_end", message: asst });
    emit({ type: "turn_end" });
    emit({ type: "agent_end", willRetry: false });
    return false;
  }

  if (cmdText === "error-visible-retry") {
    const partial = {
      role: "assistant",
      content: [{ type: "text", text: "partially visible before the provider error" }],
      stopReason: "error",
      errorMessage: "provider exploded mid-turn",
      timestamp: Date.now(),
    };
    messages.push(partial);
    saveMessages();
    emit({ type: "message_start", message: partial });
    emit({ type: "message_end", message: partial });
    emit({ type: "turn_end" });
    emit({ type: "agent_end", willRetry: true });
    emit({ type: "agent_start" });
    emit({ type: "turn_start" });
    const recovered = { role: "assistant", content: [{ type: "text", text: "recovered visible answer" }], stopReason: "stop", timestamp: Date.now() };
    messages.push(recovered);
    saveMessages();
    emit({ type: "message_start", message: recovered });
    emit({ type: "message_end", message: recovered });
    emit({ type: "turn_end" });
    emit({ type: "agent_end", willRetry: false });
    return false;
  }

  if (cmdText === "tool-text-hidden") {
    return finishSilentToolCase("bash", { content: [{ type: "text", text: "ordinary process output" }] }, { command: "echo ordinary" });
  }
  if (cmdText === "tool-image-visible") {
    return finishSilentToolCase("bash", { content: [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }] }, { command: "make-image" });
  }
  if (cmdText === "tool-read-image-hidden") {
    return finishSilentToolCase("read_file", { content: [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }] }, { path: "preview.png" });
  }
  if (cmdText === "tool-resource-doc-hidden") {
    return finishSilentToolCase("bash", { content: [{ type: "resource", uri: "file:///tmp/report.pdf", name: "report.pdf", mimeType: "application/pdf" }] }, { command: "make-report" });
  }
  if (cmdText === "tool-resource-image-visible") {
    return finishSilentToolCase("bash", { content: [{ type: "resource", uri: "file:///tmp/shot.png", name: "shot.png", mimeType: "image/png" }] }, { command: "make-screenshot" });
  }
  if (cmdText === "persona-card-only" || cmdText === "persona-card-error") {
    const details = {
      pipiPersona: true,
      eventId: "pb_test",
      sessionId: "s_created",
      personaId: "created",
      name: "Created",
      agentId: "pi",
      agentName: "Pi",
      createdAt: Date.now(),
    };
    return finishSilentToolCase("persona_create", { content: [{ type: "text", text: JSON.stringify(details) }], details }, { name: "Created" }, cmdText === "persona-card-error");
  }
  if (cmdText === "automation-receipt-only" || cmdText === "automation-receipt-error") {
    const details = {
      trigger: { id: "tr_test", name: "Deploy watch", source: { type: "topic" }, enabled: true },
      pipiAutomation: {
        eventId: "aut_test",
        action: "created",
        triggerId: "tr_test",
        name: "Deploy watch",
        sourceType: "topic",
        enabled: true,
        createdAt: Date.now(),
      },
    };
    return finishSilentToolCase("automations", { content: [{ type: "text", text: JSON.stringify(details) }], details }, { action: "create", name: "Deploy watch" }, cmdText === "automation-receipt-error");
  }

  if (cmdText === "present-media-only" || cmdText === "present-media-args-only" || cmdText === "present-media-error") {
    const toolCallId = \`present_\${++seq}\`;
    const args = { title: "Generated image", files: [{ path: "preview.png", kind: "image", title: "preview.png" }] };
    const callMsg = {
      role: "assistant",
      content: [{ type: "toolCall", id: toolCallId, name: "present_files", arguments: args }],
      stopReason: "toolUse",
      timestamp: Date.now(),
    };
    const details = { pipiMedia: true, title: "Generated image", items: [{ path: "preview.png", kind: "image", title: "preview.png" }] };
    const isError = cmdText === "present-media-error";
    const result = cmdText === "present-media-args-only"
      ? { content: [{ type: "text", text: "presented" }] }
      : { content: [{ type: "text", text: JSON.stringify(details) }], details };
    const toolMsg = {
      role: "toolResult",
      toolCallId,
      toolName: "present_files",
      content: result.content,
      ...(result.details ? { details: result.details } : {}),
      isError,
      timestamp: Date.now(),
    };
    messages.push(callMsg, toolMsg);
    saveMessages();
    emit({ type: "message_start", message: callMsg });
    emit({ type: "message_end", message: callMsg });
    emit({ type: "tool_execution_start", toolCallId, toolName: "present_files", args });
    emit({ type: "tool_execution_end", toolCallId, toolName: "present_files", result, isError, durationMs: 1 });
    emit({ type: "message_start", message: toolMsg });
    emit({ type: "message_end", message: toolMsg });
    emit({ type: "turn_end" });
    emit({ type: "agent_end", willRetry: false });
    return false;
  }

  let reply = \`echo:\${promptText}\`;
  if (cmdText === "report-correction-to-parent") {
    const fromMatch = /from="([^"]+)"/.exec(promptText);
    if (fromMatch) await callMcp("session_send", { session: fromMatch[1], message: "correction" });
    reply = "correction-sent";
  } else if (cmdText === "correction") {
    reply = "收到，任务结束";
  } else if (cmdText === "peer-report") {
    reply = "peer-completion";
  } else if (cmdText === "reply-noop") {
    reply = "<pipi-noop/>";
  } else if (cmdText === "reply-noop-mention") {
    reply = "Fixed <pipi-noop/> rendering";
  } else if (cmdText === "reply-noop-leading-noise") {
    reply = "<pipi-noop/> trailing explanation";
  } else if (cmdText === "empty-reply") {
    reply = "";
  } else if (cmdText === "no-reply") {
    reply = "<no-reply/>";
  } else if (cmdText === "bare-no-reply") {
    reply = "<no-reply>";
  } else if (cmdText === "bare-noop") {
    reply = "<pipi-noop>";
  } else if (cmdText === "whitespace-reply") {
    reply = "  \\n\\t ";
  } else if (cmdText === "zero-width-reply") {
    reply = "\\u200b";
  } else if (cmdText === "edited-only") {
    reply = "[edited]";
  } else if (cmdText === "mcp-present-silent") {
    const presentRes = await callMcp("present_files", { files: [{ path: "mcp-preview.png", kind: "image", title: "mcp-preview.png" }] });
    fs.writeFileSync(path.join(process.cwd(), "mcp-present-status.json"), JSON.stringify({ isError: Boolean(presentRes?.result?.isError) }));
    reply = "<no-reply/>";
  } else if (cmdText === "mcp-failed-present-silent") {
    await callMcp("present_files", { files: [] });
    reply = "<no-reply/>";
  } else if (cmdText === "mcp-failed-persona-silent") {
    await callMcp("persona_create", {});
    reply = "<no-reply/>";
  } else if (cmdText === "relay-start-silent") {
    await callMcp("session_start", { agent: "pi", title: "RelayOnlyChild", message: "no-reply", worktree: false });
    reply = "<no-reply/>";
  } else if (cmdText === "relay-send-stop-fail-silent") {
    await callMcp("session_send", { session: "s_missing", message: "unreachable" });
    await callMcp("session_stop", { session: "s_missing", force: true });
    reply = "<no-reply/>";
  } else if (cmdText.startsWith("relay-persona-failure:")) {
    await callMcp("session_send", { session: cmdText.slice("relay-persona-failure:".length), message: "fail:session-wake-failure" });
    reply = "<no-reply/>";
  } else if (cmdText === "edit-fail-silent") {
    const editRes = await callMcp("message_edit", { content: "should not land" });
    reply = editRes?.result?.isError ? "<no-reply/>" : "unexpected-edit-success";
  } else if (cmdText.startsWith("edit-silent:") || cmdText.startsWith("edit-visible:")) {
    const visible = cmdText.startsWith("edit-visible:");
    const rest = cmdText.slice((visible ? "edit-visible:" : "edit-silent:").length);
    const [editContent, ...replyParts] = rest.split("|");
    const editRes = await callMcp("message_edit", { content: editContent || "edited in the background" });
    if (editRes?.result?.isError) reply = \`edit-error:\${editRes?.result?.content?.[0]?.text || "failed"}\`;
    else reply = visible ? (replyParts.join("|") || "visible after edit") : "<no-reply/>";
  } else if (cmdText.startsWith("edit-replay:")) {
    const [, msStr, ...parts] = cmdText.split(":");
    const editRes = await callMcp("message_edit", { content: parts.join(":") || "replayed edit" });
    if (editRes?.result?.isError) reply = "edit-error:" + (editRes?.result?.content?.[0]?.text || "failed");
    else reply = "<no-reply/>";
    await new Promise((resolve) => setTimeout(resolve, Number(msStr) || 600));
  }
  if (promptText === "inspect-env") {
    reply = JSON.stringify({
      pid: process.pid,
      ppid: process.ppid,
      argv: process.argv.slice(2),
      sessionId: process.env.PIPI_SESSION_ID,
      home: process.env.PIPI_HOME,
      hasUrl: Boolean(process.env.PIPI_ORCHESTRATOR_URL),
      hasToken: Boolean(process.env.PIPI_ORCHESTRATOR_TOKEN),
      hasLoginHandoff: Boolean(process.env.PIPI_LOGIN_PATH),
      hasProxyHandoff: Boolean(process.env.PIPI_SYSTEM_PROXY),
      runtimeMode,
    });
  } else if (cmdText.startsWith("spawn-child-mode:")) {
    const [, title, mode, ...rest] = cmdText.split(":");
    const mcpRes = await callMcp("session_start", { agent: "pi", title, runtimeMode: mode, message: rest.join(":"), worktree: false });
    reply = JSON.stringify({ isError: Boolean(mcpRes?.result?.isError), text: mcpRes?.result?.content?.[0]?.text || "" });
  } else if (cmdText.startsWith("spawn-child:")) {
    const [, title, ...rest] = cmdText.split(":");
    const mcpRes = await callMcp("session_start", { agent: "pi", title, message: rest.join(":"), worktree: false });
    reply = mcpRes?.result?.content?.[0]?.text || JSON.stringify(mcpRes);
  } else if (cmdText === "silent-background") {
    reply = "<no-reply/>";
  } else if (cmdText === "forward-latest-image") {
    const read = mcpPayload(await callMcp("session_read", { session: process.env.PIPI_SESSION_ID, verbose: true }));
    const row = [...(read.messages || [])].reverse().find((m) => m.role === "user" && (m.attachments || []).some((a) => a.kind === "image"));
    const image = row?.attachments?.find((a) => a.kind === "image");
    if (!image) {
      reply = "no-image";
    } else {
      const spawned = mcpPayload(await callMcp("session_start", {
        agent: "pi",
        title: "forwarded original image",
        message: "use the exact original image",
        attachments: [image.path],
        worktree: false,
      }));
      reply = JSON.stringify({ imagePath: image.path, childId: spawned.id, delivery: spawned.attachments?.[0]?.delivery, warnings: spawned.warnings });
    }
  } else if (promptText.includes("<pipi-message ") && messages.some((m) => m.role === "user" && String(m.content).includes("pingpong-mode"))) {
    const fromMatch = /from="([^"]+)"/.exec(promptText);
    if (fromMatch && !promptText.includes('status="blocked"')) {
      await callMcp("session_send", { session: fromMatch[1], message: "pong-back" });
    }
    reply = \`got-delivery:\${promptText.slice(0, 80)}\`;
  } else if (promptText.includes("pingpong-start:")) {
    const target = promptText.split("pingpong-start:")[1].trim();
    await callMcp("session_send", { session: target, message: "pingpong-mode first" });
    reply = "started-pingpong";
  } else if (promptText === "present-relative") {
    const mcpRes = await callMcp("present_files", {
      title: "Session outputs",
      files: [{ path: "preview.png", caption: "2x2 square" }, { path: "missing.mp4" }],
    });
    reply = JSON.stringify(mcpRes?.result?.structuredContent ?? mcpRes?.result ?? {});
  } else if (promptText.startsWith("watch:")) {
    const clearMs = Number(promptText.slice(6)) || 0;
    emit({ type: "pipi_background_watch", active: true });
    if (clearMs > 0) {
      setTimeout(() => emit({ type: "pipi_background_watch", active: false }), clearMs).unref?.();
    }
    reply = \`watch:\${clearMs}\`;
  }

  if (promptText.includes("<pipi-event ") && promptText.includes("fail-event:")) {
    const reason = /fail-event:([^\\n<]+)/.exec(promptText)?.[1]?.trim() || "event turn failed";
    const asst = { role: "assistant", content: [], stopReason: "error", errorMessage: reason, timestamp: Date.now() };
    messages.push(asst);
    saveMessages();
    emit({ type: "message_start", message: asst });
    emit({ type: "message_end", message: asst });
    emit({ type: "turn_end" });
    emit({ type: "agent_end", willRetry: false });
    return false;
  }

  if (promptText.includes("<pipi-event ") && promptText.includes("nothing-to-say")) {
    reply = "<pipi-noop/>";
  } else if (cmdText.startsWith("mcp:")) {
    const at = cmdText.indexOf(":", 4);
    const mcpRes = await callMcp(cmdText.slice(4, at), JSON.parse(cmdText.slice(at + 1)));
    reply = JSON.stringify({ isError: Boolean(mcpRes?.result?.isError), text: mcpRes?.result?.content?.[0]?.text || "" });
  }

  const asst = { role: "assistant", content: [{ type: "text", text: reply }], stopReason: "stop", timestamp: Date.now() };
  messages.push(asst);
  saveMessages();
  emit({ type: "message_start", message: asst });
  emit({ type: "message_end", message: asst });
  emit({ type: "turn_end" });
  emit({ type: "agent_end", willRetry: false });
  return false;
}

async function runTurn(initialPrompt, initialImages = []) {
  isStreaming = true;
  let lastAborted = false;
  let next = { text: initialPrompt, images: initialImages };
  while (next !== undefined) {
    lastAborted = await runSingleTurn(next.text ?? next, next.images || []);
    if (lastAborted) {
      if (queued.steering.length || queued.followUp.length) {
        queued.steering.length = 0;
        queued.followUp.length = 0;
        emit({ type: "queue_update", steering: [], followUp: [] });
      }
      break;
    }
    const queuedNext = queued.steering.shift() ?? queued.followUp.shift();
    next = queuedNext === undefined ? undefined : { text: queuedNext, images: [] };
    if (next !== undefined) {
      emit({ type: "queue_update", steering: [...queued.steering], followUp: [...queued.followUp] });
    }
  }
  isStreaming = false;
  currentAbort = null;
  emit({ type: "agent_settled", aborted: Boolean(lastAborted) });
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let at = buf.indexOf("\\n");
  while (at !== -1) {
    const line = buf.slice(0, at).replace(/\\r$/, "");
    buf = buf.slice(at + 1);
    at = buf.indexOf("\\n");
    if (!line) continue;
    let cmd;
    try {
      cmd = JSON.parse(line);
    } catch {
      continue;
    }
    recordCommand(cmd);
    if (cmd.type === "extension_ui_response") {
      const fn = pendingUi.get(cmd.id);
      if (fn) {
        pendingUi.delete(cmd.id);
        fn(cmd);
      }
      continue;
    }
    if (cmd.type === "get_state") {
      emit({
        id: cmd.id,
        type: "response",
        command: "get_state",
        success: true,
        data: {
          sessionId: sessionFile ? path.basename(sessionFile, ".jsonl") : "unsaved",
          sessionFile,
          isStreaming,
          isCompacting: false,
          messageCount: messages.length,
          pendingMessageCount: queued.steering.length + queued.followUp.length,
          thinkingLevel,
          steeringMode: "one-at-a-time",
          followUpMode: "one-at-a-time",
          autoCompactionEnabled: true,
          model: currentModel,
        },
      });
      continue;
    }
    if (cmd.type === "get_messages") {
      emit({ id: cmd.id, type: "response", command: "get_messages", success: true, data: { messages } });
      continue;
    }
    if (cmd.type === "get_entries") {
      const dynamic = DYNAMIC_ENTRIES
        ? messages.map((m, i) => ({ type: "message", id: \`dyn_\${i}\`, parentId: i ? \`dyn_\${i - 1}\` : null, message: m }))
        : [];
      const entries = MOCK_ENTRIES ?? dynamic;
      const leafId = MOCK_LEAF_ID ?? (dynamic.length ? dynamic[dynamic.length - 1].id : null);
      emit({ id: cmd.id, type: "response", command: "get_entries", success: true, data: { entries, leafId } });
      continue;
    }
    if (cmd.type === "new_session") {
      messages = [];
      queued.steering.length = 0;
      queued.followUp.length = 0;
      sessionFile = undefined;
      emit({ id: cmd.id, type: "response", command: "new_session", success: true, data: { cancelled: false } });
      continue;
    }
    if (cmd.type === "switch_session") {
      queued.steering.length = 0;
      queued.followUp.length = 0;
      loadMessages(cmd.sessionPath);
      const respondSwitch = () => emit({ id: cmd.id, type: "response", command: "switch_session", success: true, data: { cancelled: false } });
      const switchDelay = Number(process.env.PIPI_MOCK_SWITCH_DELAY_MS || 0);
      if (switchDelay > 0) setTimeout(respondSwitch, switchDelay);
      else respondSwitch();
      continue;
    }
    if (cmd.type === "clear_queue") {
      const cleared = { steering: [...queued.steering], followUp: [...queued.followUp] };
      queued.steering.length = 0;
      queued.followUp.length = 0;
      emit({ type: "queue_update", steering: [], followUp: [] });
      emit({ id: cmd.id, type: "response", command: "clear_queue", success: true, data: cleared });
      continue;
    }
    if (cmd.type === "set_model") {
      currentModel = { ...currentModel, provider: cmd.provider || currentModel.provider, id: cmd.modelId || currentModel.id, name: cmd.modelId || currentModel.name };
      modelSelectionChanged = true;
      emit({ id: cmd.id, type: "response", command: "set_model", success: true, data: currentModel });
      continue;
    }
    if (cmd.type === "set_thinking_level") {
      thinkingLevel = String(cmd.level || thinkingLevel);
      thinkingSelectionChanged = true;
      emit({ id: cmd.id, type: "response", command: "set_thinking_level", success: true, data: {} });
      continue;
    }
    if (cmd.type === "set_runtime_mode") {
      runtimeMode = cmd.mode;
      emit({ id: cmd.id, type: "response", command: "set_runtime_mode", success: true, data: { mode: runtimeMode } });
      continue;
    }
    if (cmd.type === "abort") {
      if (queued.steering.length || queued.followUp.length) {
        queued.steering.length = 0;
        queued.followUp.length = 0;
        emit({ type: "queue_update", steering: [], followUp: [] });
      }
      if (currentAbort) currentAbort();
      emit({ id: cmd.id, type: "response", command: "abort", success: true, data: {} });
      continue;
    }
    if (cmd.type === "prompt" || cmd.type === "steer" || cmd.type === "follow_up") {
      const msg = String(cmd.message ?? "");
      if (msg === "/mock-handled") {
        emit({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { disposition: "handled" } });
        continue;
      }
      if (!isStreaming && msg.includes("reject:")) {
        emit({ id: cmd.id, type: "response", command: cmd.type, success: false, error: msg.split("reject:", 2)[1] || "prompt rejected" });
        continue;
      }
      if (isStreaming) {
        const isSteer = cmd.type === "steer" || cmd.streamingBehavior === "steer";
        (isSteer ? queued.steering : queued.followUp).push(msg);
        emit({ type: "queue_update", steering: [...queued.steering], followUp: [...queued.followUp] });
        emit({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { disposition: "queued" } });
      } else {
        emit({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { disposition: "started" } });
        void runTurn(msg, Array.isArray(cmd.images) ? cmd.images : []);
      }
      continue;
    }
    emit({ id: cmd.id, type: "response", command: cmd.type, success: true, data: {} });
  }
});
`;
  fs.writeFileSync(scriptPath, code, { mode: 0o755 });
  return scriptPath;
}

function readCommandLog(file) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

/** Opens a request/event helper around `connectDaemon`. */
async function openControl(homeDir, envOverrides) {
  const savedEnv = {};
  const testEnv = {
    PIPI_DAEMON_IDLE_EXIT_MS: "5000",
    PIPI_DAEMON_HOME_WATCHDOG_MS: "1000",
    ...(envOverrides ?? {}),
  };
  for (const [k, v] of Object.entries(testEnv)) {
    savedEnv[k] = process.env[k];
    process.env[k] = v;
  }
  let client;
  try {
    client = await connectDaemon({ home: homeDir });
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  let reqSeq = 0;
  const pending = new Map();
  const events = [];
  const sessions = new Map();
  let helloReady;
  const helloPromise = new Promise((resolve) => (helloReady = resolve));
  let greeted = false;

  client.onLine((msg) => {
    events.push(msg);
    if (msg.type === "hello" && !greeted) {
      greeted = true;
      if (Array.isArray(msg.sessions)) {
        for (const s of msg.sessions) sessions.set(s.id, s);
      }
      helloReady(msg);
      return;
    }
    if ((msg.type === "session" || msg.type === "attach_start") && msg.session && !msg.id) {
      sessions.set(msg.session.id, msg.session);
      return;
    }
    if (msg.type === "sessions_updated" && Array.isArray(msg.sessions) && !msg.id) {
      for (const session of msg.sessions) sessions.set(session.id, session);
      return;
    }
    if (msg.type === "session_removed" && msg.sessionId) {
      sessions.delete(msg.sessionId);
      return;
    }
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.type === "error") reject(Object.assign(new Error(msg.error || "daemon error"), { detail: msg.detail }));
      else resolve(msg);
    }
  });
  await helloPromise;

  const call = (type, args = {}) => {
    const id = `t_${++reqSeq}`;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      client.send({ id, type, ...args });
    });
  };

  const readMessages = async (sessionId) => {
    const res = await call("tool", { name: "session_read", args: { session: sessionId, verbose: true } });
    return res.result;
  };

  const waitUntil = async (pred, timeoutMs = 15000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const val = await pred();
      if (val) return val;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error("Timed out waiting for condition");
  };

  return { client, call, readMessages, events, sessions, waitUntil };
}

const hasAssistantProtocolMarker = (messages) =>
  (messages ?? []).some(
    (message) =>
      message.role === "assistant" &&
      Array.isArray(message.content) &&
      message.content.some((block) => block?.type === "text" && typeof block.text === "string" && strictSilentProtocolReply(block.text)),
  );

async function configureMockAgents(ctrl, mockBin, extra = {}, extraAgents = []) {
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
        supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
        supportsWorktree: true,
      },
      {
        id: "opencode",
        name: "OpenCode",
        driver: "opencode",
        available: true,
        enabled: true,
        binaryPath: mockBin,
        models: [],
        supportedRuntimeModes: ["full-access"],
        supportsWorktree: true,
      },
      ...extraAgents,
    ],
    overrides: {
      pi: { binaryPath: mockBin },
      opencode: { binaryPath: mockBin },
    },
    allowAgentTools: true,
    sendScope: "all",
    maxDepth: 2,
    maxRunning: 8,
    worktreeDefault: false,
    mobileBeta: true,
    linger: true,
    ...extra,
  });
}

test("idle unload gives non-persona children the short TTL while guarding attached and watched sessions", () => {
  const ttls = { idleUnloadMs: 8 * 60_000, childIdleUnloadMs: 75_000 };
  const base = {
    loaded: true,
    exitExpected: false,
    starting: false,
    stopping: false,
    status: "idle",
    backgroundWatch: false,
    attached: new Set(),
    pendingPrompts: new Set(),
    deliverQueue: [],
    lastActive: 1_000,
    depth: 1,
    persona: false,
  };
  const childDueAt = base.lastActive + ttls.childIdleUnloadMs + 1;
  const idleDueAt = base.lastActive + ttls.idleUnloadMs + 1;

  assert.equal(idleUnloadMsFor(base, ttls), ttls.childIdleUnloadMs);
  assert.equal(idleUnloadDue(base, childDueAt, ttls), true);
  assert.equal(idleUnloadDue({ ...base, persona: true }, childDueAt, ttls), false);
  assert.equal(idleUnloadDue({ ...base, depth: 0 }, childDueAt, ttls), false);
  assert.equal(idleUnloadDue({ ...base, persona: true }, idleDueAt, ttls), true);
  assert.equal(idleUnloadDue({ ...base, depth: 0 }, idleDueAt, ttls), true);

  const attached = { ...base, attached: new Set(["client"]) };
  const watched = { ...base, backgroundWatch: true };
  assert.equal(isUnloadableIdleSession(attached), false);
  assert.equal(isUnloadableIdleSession(watched), false);
  assert.equal(idleUnloadDue(attached, idleDueAt, ttls), false);
  assert.equal(idleUnloadDue(watched, idleDueAt, ttls), false);
});

test("L1 rejects empty prompts at control, attach, MCP, and group entry points before anything reaches Pi", async (t) => {
  const tmp = tempDir("pipi-daemon-l1-empty-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const commandLog = path.join(tmp, "commands.jsonl");
  const mockBin = writeMockAgent(tmp, { commandLog });
  const ctrl = await openControl(homeDir, { HOME: tmp, PIPI_DAEMON_POOL: "0" });
  t.after(async () => {
    ctrl.client.close();
    try { process.kill(JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid, "SIGTERM"); } catch {}
  });
  await configureMockAgents(ctrl, mockBin);
  const started = await ctrl.call("start_session", { input: { agentId: "pi", cwd: workDir, message: "seed" } });
  const sid = started.session.id;
  await ctrl.waitUntil(() => ctrl.sessions.get(sid)?.status === "idle");
  const promptCount = () => readCommandLog(commandLog).filter((cmd) => cmd.type === "prompt").length;
  const baseline = promptCount();
  assert.equal(baseline, 1);

  await assert.rejects(ctrl.call("send", { sessionId: sid, message: "  \n\t " }), /message is empty/);
  for (const type of ["prompt", "steer", "follow_up"]) {
    await assert.rejects(
      ctrl.call("in", { sessionId: sid, line: JSON.stringify({ id: `empty-${type}`, type, message: "" }) }),
      /message is empty/,
      `${type} is rejected`,
    );
  }
  assert.equal(promptCount(), baseline, "control and attach empties never reach the engine");

  const extMcp = await ctrl.call("external_token");
  const mcpTool = async (name, args = {}) => {
    const res = await fetch(extMcp.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${extMcp.token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    return (await res.json()).result;
  };
  for (const [name, args] of [
    ["session_send", { session: sid, message: "" }],
    ["session_start", { agent: "pi", cwd: workDir, message: "  ", worktree: false }],
  ]) {
    const result = await mcpTool(name, args);
    assert.equal(result.isError, true, `${name} empty message is an MCP error`);
    assert.match(result.content?.[0]?.text || "", /message/);
  }
  assert.equal(promptCount(), baseline, "MCP empties never reach the engine");

  fs.mkdirSync(path.join(homeDir, "personas", "second"), { recursive: true });
  fs.writeFileSync(path.join(homeDir, "personas", "second", "PERSONA.md"), "# Second\n");
  const group = (await ctrl.call("group_create", { name: "empty probe", memberPersonaIds: ["default", "second"], defaultPersonaId: "default" })).group;
  await assert.rejects(ctrl.call("group_send", { groupId: group.id, message: "" }), /message is empty/);
  assert.equal(promptCount(), baseline, "group empties never reach the engine");

  const attachmentFile = path.join(workDir, "note.txt");
  fs.writeFileSync(attachmentFile, "attachment content");
  await ctrl.call("send", { sessionId: sid, message: "", attachments: [attachmentFile] });
  await ctrl.waitUntil(() => promptCount() === baseline + 1, 5000);
});

test("daemon idle maintenance prunes bounded media cache files and orphan memory indexes", async () => {
  const tmp = tempDir("pipi-daemon-storage-maintenance-");
  const homeDir = path.join(tmp, "home");
  fs.mkdirSync(homeDir, { recursive: true });
  const mediaDir = path.join(homeDir, "media-cache");
  fs.mkdirSync(mediaDir, { recursive: true });
  const now = Date.now();
  const day = 24 * 60 * 60_000;
  const writeCacheFile = (name, ageMs) => {
    const file = path.join(mediaDir, name);
    fs.writeFileSync(file, Buffer.alloc(80, 0x61));
    const when = new Date(now - ageMs);
    fs.utimesSync(file, when, when);
    return file;
  };
  const oldest = writeCacheFile(`${"a".repeat(64)}.png`, 90 * day);
  const middle = writeCacheFile(`${"b".repeat(64)}.png`, 60 * day);
  const newest = writeCacheFile(`${"c".repeat(64)}.png`, 31 * day);

  const db = openMemoryDb(homeDir);
  db.prepare("INSERT INTO indexed_sessions (session_id, file_path) VALUES ('daemon-orphan', ?)").run(path.join(tmp, "deleted-transcript.jsonl"));
  db.prepare("INSERT INTO indexed_messages (id, session_id, role, text, at) VALUES ('daemon-orphan-message', 'daemon-orphan', 'user', 'DaemonOrphanToken', 1)").run();

  const ctrl = await openControl(homeDir, {
    PIPI_STORAGE_MAINTENANCE_INITIAL_MS: "25",
    PIPI_STORAGE_MAINTENANCE_INTERVAL_MS: "600000",
    PIPI_MEDIA_CACHE_MAX_BYTES: "100",
  });
  try {
    await ctrl.waitUntil(() => !fs.existsSync(oldest) && !fs.existsSync(middle) && fs.existsSync(newest), 8000);
    await ctrl.waitUntil(() => db.prepare("SELECT COUNT(*) AS count FROM indexed_sessions WHERE session_id = 'daemon-orphan'").get().count === 0, 8000);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM indexed_messages WHERE session_id = 'daemon-orphan'").get().count, 0);
  } finally {
    ctrl.client.close();
    closeMemoryDb(db);
  }
});

test("L2 surgically repairs a poisoned Pi session, reloads it, silently replays once, and preserves healthy history", async (t) => {
  const tmp = tempDir("pipi-daemon-l2-repair-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const commandLog = path.join(tmp, "commands.jsonl");
  const poisonedEmptyUser = {
    type: "message",
    id: "bad-empty",
    timestamp: new Date().toISOString(),
    message: { role: "user", content: [{ type: "text", text: "" }], timestamp: 1 },
  };
  const mockBin = writeMockAgent(tmp, { commandLog, piStyleEntries: true, poisonEntries: [poisonedEmptyUser], failStructuralOnce: true });
  const ctrl = await openControl(homeDir, { HOME: tmp, PIPI_DAEMON_POOL: "0" });
  t.after(async () => {
    ctrl.client.close();
    try { process.kill(JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid, "SIGTERM"); } catch {}
  });
  await configureMockAgents(ctrl, mockBin);
  const started = await ctrl.call("start_session", { input: { agentId: "pi", cwd: workDir } });
  const sid = started.session.id;
  await ctrl.waitUntil(() => ctrl.sessions.get(sid)?.loaded === true, 20000);
  await ctrl.call("attach", { session: { id: sid, cwd: workDir, agentId: "pi", driver: "pi" } });
  await ctrl.call("send", { sessionId: sid, message: "l2-structural recover" });
  await ctrl.waitUntil(() => ctrl.sessions.get(sid)?.status === "idle", 20000);

  const prompts = readCommandLog(commandLog).filter((cmd) => cmd.type === "prompt");
  assert.equal(prompts.length, 2, "the failed prompt is replayed exactly once");
  const file = ctrl.sessions.get(sid)?.file;
  assert.ok(file && fs.existsSync(file), "the session file is known");
  const repairBackupExists = fs.readdirSync(path.dirname(file)).some((name) => name.startsWith(`${path.basename(file)}.repair-`) && name.endsWith(".bak"));
  assert.equal(repairBackupExists, true, "the pre-repair backup exists");
  const entries = fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  assert.ok(!entries.some((entry) => entry.id === "bad-empty"), "the empty user node is removed");
  const users = entries.filter((entry) => entry.type === "message" && entry.message?.role === "user");
  assert.equal(users.filter((entry) => String(entry.message?.content || "").includes("l2-structural recover")).length, 1, "the replayed user prompt is not duplicated");
  const assistants = entries.filter((entry) => entry.type === "message" && entry.message?.role === "assistant");
  assert.ok(assistants.some((entry) => entry.message?.stopReason === "stop"), "the replayed answer lands");
  assert.ok(!assistants.some((entry) => entry.message?.stopReason === "error"), "the first failed error record does not remain as poison debris");
  assert.ok(ctrl.events.some((event) => event.type === "out" && event.sessionId === sid && event.line?.includes('"auto_retry_start"')), "clients see one calm retry marker");
});

test("L2 never loops: a repeated structural failure is repaired at most once per user turn", async (t) => {
  const tmp = tempDir("pipi-daemon-l2-once-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const commandLog = path.join(tmp, "commands.jsonl");
  const poisonedEmptyUser = {
    type: "message",
    id: "bad-empty",
    timestamp: new Date().toISOString(),
    message: { role: "user", content: "", timestamp: 1 },
  };
  const mockBin = writeMockAgent(tmp, { commandLog, piStyleEntries: true, poisonEntries: [poisonedEmptyUser], failStructuralAlways: true });
  const ctrl = await openControl(homeDir, { HOME: tmp, PIPI_DAEMON_POOL: "0" });
  t.after(async () => {
    ctrl.client.close();
    try { process.kill(JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid, "SIGTERM"); } catch {}
  });
  await configureMockAgents(ctrl, mockBin);
  const started = await ctrl.call("start_session", { input: { agentId: "pi", cwd: workDir } });
  const sid = started.session.id;
  await ctrl.waitUntil(() => ctrl.sessions.get(sid)?.loaded === true, 20000);
  await ctrl.call("attach", { session: { id: sid, cwd: workDir, agentId: "pi", driver: "pi" } });
  await ctrl.call("send", { sessionId: sid, message: "l2-structural always" });
  await ctrl.waitUntil(() => ctrl.sessions.get(sid)?.status === "failed", 20000);
  const prompts = readCommandLog(commandLog).filter((cmd) => cmd.type === "prompt");
  assert.equal(prompts.length, 2, "first attempt plus exactly one replay, never a loop");
  const retryStarts = ctrl.events.filter((event) => event.type === "out" && event.sessionId === sid && event.line?.includes('"auto_retry_start"'));
  assert.equal(retryStarts.length, 1, "only one L2 retry is surfaced");
});

test("a Pi too old for pipi's RPC fails its session with what to do, instead of hanging on a message", async (t) => {
  const tmp = tempDir("pipi-daemon-old-pi-");
  const homeDir = path.join(tmp, "home");
  const mockBin = writeMockAgent(tmp, { version: "0.74.2" });
  const ctrl = await openControl(homeDir, { HOME: tmp, PIPI_DAEMON_POOL: "0" });
  t.after(async () => {
    ctrl.client.close();
    try {
      const inst = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
      process.kill(inst.pid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl, mockBin);
  const { session } = await ctrl.call("start_session", { input: { agentId: "pi", cwd: tmp, message: "hello pipi" } });
  await ctrl.waitUntil(() => ctrl.sessions.get(session.id)?.status === "failed");
  assert.match(ctrl.sessions.get(session.id).error, /Pi 0\.74\.2 is too old for pipi, which needs Pi 0\.99 or newer.*Node\.js 22\.19.*npm install -g/);
  await assert.rejects(ctrl.call("attach", { session: { cwd: tmp, agentId: "pi", agentName: "Pi", driver: "pi" } }), (error) => {
    assert.match(error.message, /too old for pipi/);
    assert.deepEqual(error.detail, { code: "pi_too_old", version: "0.74.2", minimum: "0.99" });
    return true;
  });
});

test("pi launches as the resolved binary itself — RPC args, orchestrator env, and no launch-pi wrapper", async (t) => {
  const tmp = tempDir("pipi-daemon-direct-pi-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const mockBin = writeMockAgent(tmp);
  const spacedDir = path.join(tmp, "bin 目录 with spaces");
  const spacedBin = path.join(spacedDir, "pi 中文 mock.mjs");
  fs.mkdirSync(spacedDir, { recursive: true });
  fs.copyFileSync(mockBin, spacedBin);
  fs.chmodSync(spacedBin, 0o755);
  const extraArgs = ["--mock-extra", "值 含空格"];

  const ctrl = await openControl(homeDir, { HOME: tmp, PIPI_DAEMON_POOL: "0" });
  t.after(async () => {
    ctrl.client.close();
    try {
      const inst = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
      process.kill(inst.pid, "SIGTERM");
    } catch {}
  });
  await ctrl.call("config", {
    agents: [
      {
        id: "pi",
        name: "Pi",
        driver: "pi",
        available: true,
        enabled: true,
        binaryPath: spacedBin,
        extraArgs,
        models: [{ id: "mock-1", name: "Mock 1", provider: "mock", input: ["text"] }],
        supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
      },
    ],
    overrides: { pi: { binaryPath: spacedBin, extraArgs } },
    allowAgentTools: true,
    linger: true,
  });

  const attached = await ctrl.call("attach", {
    session: { cwd: workDir, agentId: "pi", agentName: "Pi", driver: "pi", runtimeMode: "approval-required" },
  });
  const sid = attached.session.id;
  ctrl.client.send({ type: "in", sessionId: sid, line: JSON.stringify({ id: "env1", type: "prompt", message: "inspect-env" }) });
  await ctrl.waitUntil(() => ctrl.events.some((e) => e.type === "out" && e.sessionId === sid && e.line?.includes("agent_settled")));
  const env = JSON.parse((await ctrl.readMessages(sid)).messages.at(-1).text);
  const daemonPid = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid;

  assert.equal(env.ppid, daemonPid, "pi must be the daemon's direct child, not a child of launch-pi.mjs");
  assert.deepEqual(env.argv.slice(0, 2), ["--mode", "rpc"]);
  const extensionAt = env.argv.indexOf("--extension");
  assert.ok(extensionAt >= 2, "the orchestrator extension argument is present");
  assert.equal(env.argv[extensionAt + 1], PI_EXT_SCRIPT);
  assert.deepEqual(env.argv.slice(extensionAt + 2), extraArgs, "custom extraArgs survive in order");
  assert.equal(env.sessionId, sid);
  assert.equal(env.home, homeDir);
  assert.equal(env.hasUrl, true);
  assert.equal(env.hasToken, true);
  assert.equal(env.runtimeMode, "approval-required");
  assert.equal(env.hasLoginHandoff, false, "sidecar-only login PATH handoff must not leak into pi");
  assert.equal(env.hasProxyHandoff, false, "sidecar-only proxy handoff must not leak into pi");
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForDaemonInstance(homeDir, timeoutMs = 5000) {
  const file = path.join(homeDir, "daemon.json");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const data = JSON.parse(fs.readFileSync(file, "utf8"));
      if (data?.pid) return data;
    } catch {}
    await sleep(25);
  }
  throw new Error("Timed out waiting for daemon.json");
}

async function childExitCode(child, timeoutMs = 5000) {
  let timer;
  const expired = new Promise((resolve) => {
    timer = setTimeout(() => resolve(-2), timeoutMs);
  });
  const code = await Promise.race([new Promise((resolve) => child.once("exit", (exit) => resolve(exit ?? -1))), expired]);
  clearTimeout(timer);
  return code;
}

async function waitForPidGone(pid, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && processAlive(pid)) await sleep(25);
  return !processAlive(pid);
}

test("1, 2 & 9: daemon owns sessions across detach/reattach, replays blocked dialogs, enforces strict MCP auth + the session tools, and excludes non-MCP drivers", async (t) => {
  const tmp = tempDir("pipi-daemon-test-1-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const mockBin = writeMockAgent(tmp);

  const ctrl1 = await openControl(homeDir, { HOME: tmp });
  t.after(async () => {
    ctrl1.client.close();
    try {
      const inst = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
      process.kill(inst.pid, "SIGTERM");
    } catch {}
  });

  await configureMockAgents(ctrl1, mockBin, {}, [{ id: "missing", name: "Missing", driver: "pi", available: false, enabled: true, models: [], supportedRuntimeModes: ["full-access"] }]);

  // Attach session -> inspect pid -> detach -> reattach -> same pid!
  const attached1 = await ctrl1.call("attach", {
    session: {
      cwd: workDir,
      agentId: "pi",
      agentName: "Pi",
      driver: "pi",
      runtimeMode: "full-access",
    },
  });
  const sid = attached1.session.id;

  ctrl1.client.send({ type: "in", sessionId: sid, line: JSON.stringify({ id: "c1", type: "prompt", message: "inspect-env" }) });
  await ctrl1.waitUntil(() => ctrl1.sessions.get(sid)?.status === "idle" && ctrl1.events.some((e) => e.type === "out" && e.line?.includes("agent_settled")));
  const read1 = await ctrl1.readMessages(sid, 5);
  const env1 = JSON.parse(read1.messages.at(-1).text);
  assert.equal(env1.hasUrl, true);
  assert.equal(env1.hasToken, true);
  assert.equal(env1.sessionId, sid);
  assert.equal(env1.home, homeDir, "agent processes inherit the daemon home so their CLI calls hit the same daemon");

  // Detach does NOT kill process; re-attach reuses exact same PID
  await ctrl1.call("detach", { sessionId: sid });
  assert.equal(ctrl1.sessions.get(sid)?.loaded, true);

  const attached2 = await ctrl1.call("attach", { session: { id: sid, cwd: workDir, agentId: "pi", driver: "pi" } });
  assert.equal(attached2.session.id, sid);
  ctrl1.events.length = 0;
  ctrl1.client.send({ type: "in", sessionId: sid, line: JSON.stringify({ id: "c2", type: "prompt", message: "inspect-env" }) });
  await ctrl1.waitUntil(() => ctrl1.events.some((e) => e.type === "out" && e.line?.includes("agent_settled")));
  const read2 = await ctrl1.readMessages(sid, 5);
  const env2 = JSON.parse(read2.messages.at(-1).text);
  assert.equal(env2.pid, env1.pid, "reattach must reuse warm agent process");

  // Start a blocking confirmation while detached, then re-attach on a second client: dialog replays!
  await ctrl1.call("detach", { sessionId: sid });
  await ctrl1.call("send", { sessionId: sid, message: "block:rm -rf dist" });
  await ctrl1.waitUntil(() => ctrl1.sessions.get(sid)?.status === "blocked");

  const ctrl2 = await openControl(homeDir, { HOME: tmp });
  t.after(() => ctrl2.client.close());
  await ctrl2.call("attach", { session: { id: sid, cwd: workDir, agentId: "pi", driver: "pi" } });
  const replayed = await ctrl2.waitUntil(() =>
    ctrl2.events.find((e) => e.type === "out" && e.sessionId === sid && e.line.includes('"extension_ui_request"')),
  );
  const dialog = JSON.parse(replayed.line.trim());
  ctrl2.client.send({
    type: "in",
    sessionId: sid,
    line: JSON.stringify({ type: "extension_ui_response", id: dialog.id, confirmed: true }),
  });
  await ctrl2.waitUntil(() => ctrl2.sessions.get(sid)?.status === "idle");
  await ctrl2.call("detach", { sessionId: sid });

  // Strict MCP token checks: missing bearer -> 401, invalid bearer -> 401 (never degrades to user)
  const extMcp = await ctrl1.call("external_token");
  const tokenFor = (sessionId) => {
    const registry = fs.readFileSync(path.join(homeDir, "sessions.jsonl"), "utf8");
    for (const line of registry.split("\n")) {
      if (!line.trim()) continue;
      try {
        const record = JSON.parse(line);
        if (record.type === "session" && record.info?.id === sessionId) return record.info.token;
      } catch {}
    }
    return undefined;
  };
  const mcp = async (method, params = {}, token = extMcp.token) => {
    const res = await fetch(extMcp.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: Math.floor(Math.random() * 1e9), method, params }),
    });
    return { status: res.status, body: await res.json() };
  };
  const mcpTool = async (name, args = {}, token = extMcp.token) => (await mcp("tools/call", { name, arguments: args }, token)).body.result;
  const noAuth = await fetch(extMcp.url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.equal(noAuth.status, 401);

  const badAuth = await fetch(extMcp.url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer bogus_token" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
  });
  assert.equal(badAuth.status, 401);

  const streamableHeaders = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${extMcp.token}`,
  };
  const streamableInit = await fetch(extMcp.url, {
    method: "POST",
    headers: streamableHeaders,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: "streamable-init",
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "streamable-test", version: "1" } },
    }),
  });
  assert.equal(streamableInit.status, 200);
  assert.match(streamableInit.headers.get("content-type") || "", /^application\/json/);
  const streamableInitJson = await streamableInit.json();
  assert.equal(streamableInitJson.result.protocolVersion, "2025-11-25");
  assert.equal(streamableInit.headers.get("mcp-session-id"), null, "the token-scoped endpoint remains stateless");

  const streamableNotification = await fetch(extMcp.url, {
    method: "POST",
    headers: { ...streamableHeaders, "mcp-session-id": "opaque-client-session", "mcp-protocol-version": "2025-11-25" },
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  });
  assert.equal(streamableNotification.status, 202);
  assert.equal(await streamableNotification.text(), "");

  const clientResponse = await fetch(extMcp.url, {
    method: "POST",
    headers: { ...streamableHeaders, "mcp-protocol-version": "2025-11-25" },
    body: JSON.stringify({ jsonrpc: "2.0", id: "server-request-1", result: {} }),
  });
  assert.equal(clientResponse.status, 202);

  const ping = await fetch(extMcp.url, {
    method: "POST",
    headers: { ...streamableHeaders, "mcp-protocol-version": "2025-11-25" },
    body: JSON.stringify({ jsonrpc: "2.0", id: "ping-1", method: "ping" }),
  });
  assert.equal(ping.status, 200);
  assert.deepEqual((await ping.json()).result, {});

  const badProtocol = await fetch(extMcp.url, {
    method: "POST",
    headers: { ...streamableHeaders, "mcp-protocol-version": "1999-01-01" },
    body: JSON.stringify({ jsonrpc: "2.0", id: "bad-version", method: "tools/list" }),
  });
  assert.equal(badProtocol.status, 400);
  assert.equal((await badProtocol.json()).error.code, -32600);

  const getMcp = await fetch(extMcp.url, {
    method: "GET",
    headers: { accept: "text/event-stream", authorization: `Bearer ${extMcp.token}`, "mcp-session-id": "opaque-client-session" },
  });
  assert.equal(getMcp.status, 405);
  assert.equal(getMcp.headers.get("allow"), "POST, DELETE");

  const deleteMcp = await fetch(extMcp.url, {
    method: "DELETE",
    headers: { authorization: `Bearer ${extMcp.token}`, "mcp-session-id": "opaque-client-session" },
  });
  assert.equal(deleteMcp.status, 204);
  assert.equal(await deleteMcp.text(), "");

  const badOrigin = await fetch(extMcp.url, {
    method: "POST",
    headers: { ...streamableHeaders, origin: "https://attacker.example" },
    body: JSON.stringify({ jsonrpc: "2.0", id: "bad-origin", method: "tools/list" }),
  });
  assert.equal(badOrigin.status, 403);

  // Valid token: notifications return 202 empty body, tools/list returns the session tools with standard inputSchema
  const notifRes = await fetch(extMcp.url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${extMcp.token}` },
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  });
  assert.equal(notifRes.status, 202);

  const toolsRes = await fetch(extMcp.url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${extMcp.token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
  });
  assert.equal(toolsRes.status, 200);
  const toolsJson = await toolsRes.json();
  const names = toolsJson.result.tools.map((tool) => tool.name);
  assert.deepEqual(names, ["devices_list", "agents_list", "workspaces_list", "sessions_list", "session_read", "session_send", "session_start", "session_stop", "present_files", "memory", "persona_create", "persona_update", "automations", "event_emit"]);
  const automationTool = toolsJson.result.tools.find((tool) => tool.name === "automations");
  assert.ok(automationTool, "full-power external clients see the consolidated automations tool");
  for (const property of ["skipIfBusy", "resetState", "missedPolicy", "source", "target"]) assert.ok(automationTool.inputSchema.properties[property], `automations schema exposes ${property}`);
  assert.ok(!names.some((name) => /^triggers?_/.test(name) || name === "events_recent"), "legacy trigger names are hidden from tools/list");
  for (const tool of toolsJson.result.tools) {
    assert.ok(tool.inputSchema && tool.inputSchema.type === "object", `${tool.name} must expose standard MCP inputSchema`);
    assert.deepEqual(Object.keys(tool.annotations ?? {}).sort(), ["destructiveHint", "idempotentHint", "openWorldHint", "readOnlyHint"], `${tool.name} carries complete MCP annotations`);
    for (const value of Object.values(tool.annotations)) assert.equal(typeof value, "boolean", `${tool.name} annotations are booleans`);
  }
  assert.deepEqual(toolsJson.result.tools.find((tool) => tool.name === "session_stop").annotations, { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });

  // Role-scoped surfaces: this ordinary coding session sees only its core tools;
  // a Super Agent additionally sees identity editing and full automation management.
  const ordinaryToken = await ctrl1.waitUntil(() => tokenFor(sid));
  const codingNames = (await mcp("tools/list", {}, ordinaryToken)).body.result.tools.map((tool) => tool.name);
  assert.deepEqual(codingNames, ["devices_list", "agents_list", "workspaces_list", "sessions_list", "session_read", "session_send", "session_start", "session_stop", "present_files", "event_emit"]);
  assert.ok(codingNames.length <= 10);
  const personaStart = await ctrl1.call("start_session", { input: { agentId: "pi", persona: true, personaId: "default", title: "Persona role probe", cwd: workDir } });
  const personaToken = await ctrl1.waitUntil(() => tokenFor(personaStart.session.id));
  const personaTools = (await mcp("tools/list", {}, personaToken)).body.result.tools;
  const personaNames = personaTools.map((tool) => tool.name);
  assert.deepEqual(personaNames, ["devices_list", "agents_list", "workspaces_list", "sessions_list", "session_read", "session_send", "session_start", "session_stop", "present_files", "memory", "message_edit", "persona_create", "persona_update", "automations", "event_emit", "pipi_manage"]);
  const manage = (action, args, token = personaToken) => mcpTool("pipi_manage", { action, args }, token);
  const { domains } = (await manage("list")).structuredContent;
  assert.match(domains.group, /^group\./);
  const { actions } = (await manage("list", { domain: "group" })).structuredContent;
  assert.ok(actions.includes(domains.group) && actions.every((action) => action.startsWith("group.")));
  const detail = (await manage("help", { action: domains.group })).structuredContent;
  assert.equal(detail.action, domains.group);
  assert.ok(detail.help);
  for (const token of [ordinaryToken, extMcp.token]) assert.equal((await manage("list", {}, token)).isError, true);
  for (const action of ["constructor", "__proto__", "daemon.rpc"]) assert.equal((await manage(action)).isError, true);
  const editTool = personaTools.find((tool) => tool.name === "message_edit");
  assert.ok(editTool.description.includes("Skip even a short visible handoff when child-session work is relayed onward"), "message_edit discourages routine relay updates");
  assert.ok(editTool.description.includes("protocol ending, never ordinary chat content"), "message_edit fences off <no-reply/> as protocol");
  assert.ok(editTool.description.includes("never emit it in response to a direct user message"), "message_edit forbids the marker after direct user messages");
  const presentTool = personaTools.find((tool) => tool.name === "present_files");
  assert.ok(presentTool.description.includes(".mp4") && presentTool.description.includes("GIF") && presentTool.description.includes("audio") && presentTool.description.includes(".md") && presentTool.description.includes("document tab"), "present_files schema teaches videos, animated GIFs, audio, PDFs/file cards, and .md document tabs");
  assert.ok(personaNames.includes("automations"));
  assert.ok(!personaNames.some((name) => /^triggers?_/.test(name) || name === "events_recent"));
  await ctrl1.call("stop", { sessionId: personaStart.session.id, force: true }).catch(() => {});

  // MCP 2025 resources & role-scoped initialize.instructions: advertised in initialize, listable, readable, and shared with automations help.
  const init = await mcp("initialize", { protocolVersion: "2024-11-05" });
  assert.ok(init.body.result.capabilities.resources, "initialize advertises MCP resources");
  assert.equal(typeof init.body.result.instructions, "string", "initialize returns instructions for external caller");
  assert.ok(init.body.result.instructions.includes("external client role") && init.body.result.instructions.includes("present_files") && init.body.result.instructions.includes("pipi://docs/capabilities"));
  const codingInit = await mcp("initialize", { protocolVersion: "2025-11-25" }, ordinaryToken);
  assert.ok(codingInit.body.result.instructions.includes("coding session role") && !codingInit.body.result.instructions.includes("message_edit"));
  const personaInit = await mcp("initialize", { protocolVersion: "2025-11-25" }, personaToken);
  assert.ok(personaInit.body.result.instructions.includes("Super Agent role") && personaInit.body.result.instructions.includes("persona_create") && personaInit.body.result.instructions.includes("message_edit") && personaInit.body.result.instructions.includes("automations"));
  await ctrl1.call("config", { allowAgentTools: false });
  const disabledInit = await mcp("initialize", { protocolVersion: "2025-11-25" }, personaToken);
  assert.equal(disabledInit.body.result.instructions, undefined, "initialize omits instructions when allowAgentTools is false");
  assert.deepEqual((await mcp("tools/list", {}, personaToken)).body.result.tools, []);
  assert.equal((await manage("list")).isError, true);
  const disabledDoc = (await mcp("resources/read", { uri: "pipi://docs/capabilities" }, personaToken)).body.result.contents[0].text;
  assert.doesNotMatch(disabledDoc, /pipi_manage|session_start|message_edit/);
  await ctrl1.call("config", { allowAgentTools: true });

  const resources = (await mcp("resources/list")).body.result.resources;
  assert.ok(resources.some((resource) => resource.uri === "pipi://docs/capabilities"));
  assert.ok(resources.some((resource) => resource.uri === "pipi://docs/automations"));
  assert.ok(resources.some((resource) => resource.uri === "pipi://docs/orchestration"));
  const capabilitiesDoc = (await mcp("resources/read", { uri: "pipi://docs/capabilities" })).body.result.contents[0];
  assert.equal(capabilitiesDoc.mimeType, "text/markdown");
  assert.ok(capabilitiesDoc.text.includes("present_files") && capabilitiesDoc.text.includes(".mp4") && capabilitiesDoc.text.includes("GIF") && capabilitiesDoc.text.includes("document tab"));
  const automationDoc = (await mcp("resources/read", { uri: "pipi://docs/automations" })).body.result.contents[0];
  assert.equal(automationDoc.mimeType, "text/markdown");
  assert.ok(automationDoc.text.includes("everyMinutes") && automationDoc.text.includes("missedPolicy") && automationDoc.text.includes("skipIfBusy"));
  assert.ok(automationDoc.text.includes("includeStderr") && automationDoc.text.includes("resetState: true") && automationDoc.text.includes("ego-browser nodejs -e"));
  assert.ok(automationDoc.text.includes("while sleep") && automationDoc.text.includes("launchd"));
  const orchestrationDoc = (await mcp("resources/read", { uri: "pipi://docs/orchestration" })).body.result.contents[0];
  assert.ok(orchestrationDoc.text.includes("<pipi-message") && orchestrationDoc.text.includes("<pipi-event"));
  for (const field of ["attachments", "modelConfigs", "groupId", "dialogId", "requiresUserApproval"]) assert.ok(orchestrationDoc.text.includes(field));
  const help = (await mcpTool("automations", { action: "help" }, personaToken)).structuredContent;
  assert.equal(help.help, automationDoc.text, "automations help and the MCP resource share one source");

  // present_files resolves paths (both absolute on external token and relative against session caller cwd), reads PNG size/dimensions, and reports missing files cleanly
  const pngPath = path.join(workDir, "preview.png");
  const pngBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR42mP8z8BQz0AEwDiqAAAWBAQCAQIDAgAAAABJRU5ErkJggg==", "base64");
  fs.writeFileSync(pngPath, pngBytes);
  const presentRes = await fetch(extMcp.url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${extMcp.token}` },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "present_files",
        arguments: {
          title: "Rendered outputs",
          files: [{ path: pngPath, caption: "2x2 square" }, { path: path.join(workDir, "missing.mp4") }],
        },
      },
    }),
  });
  assert.equal(presentRes.status, 200);
  const presentJson = await presentRes.json();
  const presented = presentJson.result.structuredContent;
  assert.equal(presented.pipiMedia, true);
  assert.equal(presented.title, "Rendered outputs");
  assert.equal(presented.missingCount, 1);
  assert.equal(presented.items[0].kind, "image");
  assert.equal(presented.items[0].width, 2);
  assert.equal(presented.items[0].height, 2);
  assert.equal(presented.items[0].size, pngBytes.length);
  assert.equal(presented.items[0].exists, true);
  assert.equal(presented.items[1].kind, "video");
  assert.equal(presented.items[1].exists, false);

  await ctrl1.call("attach", { session: { id: sid, cwd: workDir, agentId: "pi", driver: "pi" } });
  ctrl1.events.length = 0;
  await ctrl1.call("send", { sessionId: sid, message: "present-relative" });
  await ctrl1.waitUntil(() => ctrl1.sessions.get(sid)?.status === "idle" && ctrl1.events.some((e) => e.type === "out" && e.line?.includes("agent_settled")));
  const relRead = await ctrl1.readMessages(sid, 2);
  const relPresented = JSON.parse(relRead.messages.at(-1).text);
  assert.equal(relPresented.pipiMedia, true);
  assert.equal(relPresented.missingCount, 1);
  assert.equal(relPresented.items[0].path, pngPath);
  assert.equal(relPresented.items[0].exists, true);
  assert.equal(relPresented.items[1].exists, false);
  await ctrl1.call("detach", { sessionId: sid });

  // Test stdio MCP proxy (`pipi-mcp-stdio.mjs`) & Pi extension (`pipi-orchestrator-extension.mjs`)
  const proxy = spawn(process.execPath, [MCP_STDIO_SCRIPT], {
    env: { ...process.env, PIPI_ORCHESTRATOR_URL: extMcp.url, PIPI_ORCHESTRATOR_TOKEN: extMcp.token },
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => proxy.kill());
  const proxyLine = await new Promise((resolve) => {
    let b = "";
    proxy.stdout.setEncoding("utf8");
    proxy.stdout.on("data", (c) => {
      b += c;
      if (b.includes("\n")) resolve(JSON.parse(b.split("\n")[0]));
    });
    proxy.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "agents_list", arguments: {} } })}\n`);
  });
  proxy.stdin.end();
  const agentsPayload = JSON.parse(proxyLine.result.content[0].text);
  assert.ok(Array.isArray(agentsPayload.agents) && agentsPayload.agents.some((a) => a.id === "pi"));

  const resourceProxy = spawn(process.execPath, [MCP_STDIO_SCRIPT], {
    env: { ...process.env, PIPI_ORCHESTRATOR_URL: extMcp.url, PIPI_ORCHESTRATOR_TOKEN: extMcp.token },
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => resourceProxy.kill());
  const resourceProxyLine = await new Promise((resolve) => {
    let b = "";
    resourceProxy.stdout.setEncoding("utf8");
    resourceProxy.stdout.on("data", (c) => {
      b += c;
      if (b.includes("\n")) resolve(JSON.parse(b.split("\n")[0]));
    });
    resourceProxy.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 10, method: "resources/read", params: { uri: "pipi://docs/orchestration" } })}\n`);
  });
  resourceProxy.stdin.end();
  assert.ok(resourceProxyLine.result.contents[0].text.includes("<pipi-message"), "the stdio proxy transparently forwards resources/read");
  assert.ok(!agentsPayload.agents.some((agent) => agent.id === "missing"), "agents_list defaults to usable engines only");
  assert.equal(agentsPayload.unavailableCount, 1);
  assert.deepEqual(agentsPayload.unavailableIds, ["missing"]);
  assert.equal(agentsPayload.agents.find((agent) => agent.id === "pi").canOrchestrate, true);
  const fullAgents = (await mcpTool("agents_list", { includeUnavailable: true })).structuredContent;
  assert.ok(fullAgents.agents.some((agent) => agent.id === "missing"), "includeUnavailable preserves the complete roster");

  const pageOne = (await mcpTool("sessions_list", { scope: "all", limit: 1 })).structuredContent;
  assert.equal(pageOne.limit, 1);
  assert.equal(pageOne.sessions.length, 1);
  assert.ok(pageOne.total >= 2);
  assert.equal(pageOne.hasMore, true);
  for (const key of ["id", "title", "status", "agentId", "agentName", "cwd", "unread", "lastActive"]) assert.ok(key in pageOne.sessions[0], `compact session keeps ${key}`);
  const pageTwo = (await mcpTool("sessions_list", { scope: "all", limit: 1, offset: 1 })).structuredContent;
  assert.notEqual(pageTwo.sessions[0]?.id, pageOne.sessions[0]?.id);
  const verbosePage = (await mcpTool("sessions_list", { scope: "all", limit: 1, verbose: true })).structuredContent;
  assert.ok("file" in verbosePage.sessions[0] || "worktree" in verbosePage.sessions[0] || "initiator" in verbosePage.sessions[0], "verbose retains the full session record shape");

  // Pi extension mirrors the session tools and wires `/pipi-runtime-mode`
  const registeredTools = [];
  const registeredCommands = new Map();
  process.env.PIPI_ORCHESTRATOR_URL = extMcp.url;
  process.env.PIPI_ORCHESTRATOR_TOKEN = extMcp.token;
  try {
    const extMod = await import(`${PI_EXT_SCRIPT}?t=${Date.now()}`);
    extMod.default({
      on() {},
      registerCommand(name, spec) {
        registeredCommands.set(name, spec);
      },
      registerTool(spec) {
        registeredTools.push(spec);
      },
    });
    await new Promise((r) => setTimeout(r, 150));
  } finally {
    delete process.env.PIPI_ORCHESTRATOR_URL;
    delete process.env.PIPI_ORCHESTRATOR_TOKEN;
  }
  assert.equal(registeredTools.length, 14);
  assert.ok(registeredTools.some((tool) => tool.name === "memory"), "the extension mirrors the daemon's unified memory tool");
  assert.ok(registeredTools.some((tool) => tool.name === "automations"), "the extension mirrors the daemon's consolidated automation tool");
  assert.ok(registeredTools.some((tool) => tool.name === "devices_list"), "the extension mirrors mesh device discovery");
  assert.ok(!registeredTools.some((tool) => /^triggers?_/.test(tool.name) || tool.name === "events_recent"), "legacy trigger tools stay hidden");
  assert.ok(registeredCommands.has("pipi-runtime-mode"));

  // Focus 9: engines without MCP bridge (`opencode`) must NOT receive orchestrator credentials
  const ocRes = await ctrl1.call("start_session", {
    input: {
      title: "OpenCode Run",
      agentId: "opencode",
      cwd: workDir,
      message: "check-env",
    },
  });
  const ocId = ocRes.session.id;
  const ocWait = await ctrl1.call("wait", { sessionId: ocId });
  assert.equal(ocWait.status, "idle");
  const ocEnv = JSON.parse(ocWait.answer);
  assert.equal(ocEnv.hasUrl, false, "opencode must not receive PIPI_ORCHESTRATOR_URL");
  assert.equal(ocEnv.hasToken, false, "opencode must not receive PIPI_ORCHESTRATOR_TOKEN");
});

test("3, 4 & 5: <pipi-message> auto-delivery, ping-pong limit + user reset, 5 runtimeMode clamp paths, error->failed, and subtree stop", async (t) => {
  const tmp = tempDir("pipi-daemon-test-2-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const mockBin = writeMockAgent(tmp);

  const ctrl = await openControl(homeDir, { HOME: tmp });
  t.after(async () => {
    ctrl.client.close();
    try {
      const inst = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
      process.kill(inst.pid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl, mockBin);

  // Create supervised parent session ("approval-required")
  const parentAttach = await ctrl.call("attach", {
    session: {
      cwd: workDir,
      agentId: "pi",
      agentName: "Pi",
      driver: "pi",
      runtimeMode: "approval-required",
    },
  });
  const parentId = parentAttach.session.id;
  assert.equal(parentAttach.session.runtimeMode, "approval-required");

  // Path 1: `start_session` control op escalating above parent MUST be rejected
  await assert.rejects(
    () =>
      ctrl.call("start_session", {
        input: {
          title: "escalate",
          agentId: "pi",
          cwd: workDir,
          parentId,
          runtimeMode: "full-access",
        },
      }),
    /cannot exceed parent mode/,
  );

  // Create valid child session inheriting "approval-required"
  const childRes = await ctrl.call("start_session", {
    input: {
      title: "Child Worker",
      agentId: "pi",
      cwd: workDir,
      parentId,
    },
  });
  const child = childRes.session;
  assert.equal(child.runtimeMode, "approval-required");

  // Path 2: `session_start` MCP tool from supervised parent trying to escalate MUST return isError: true
  ctrl.events.length = 0;
  ctrl.client.send({
    type: "in",
    sessionId: parentId,
    line: JSON.stringify({ id: "p_esc", type: "prompt", message: "spawn-child-mode:EscalateChild:full-access:nope" }),
  });
  await ctrl.waitUntil(() => ctrl.events.some((e) => e.type === "out" && e.sessionId === parentId && e.line.includes("agent_settled")));
  const escRead = await ctrl.readMessages(parentId, 3);
  const escResult = JSON.parse(escRead.messages.at(-1).text);
  assert.equal(escResult.isError, true, "MCP session_start escalating above caller ceiling must fail");
  assert.match(escResult.text, /cannot exceed parent mode/);

  // Valid MCP `session_start` auto-delivers `<pipi-message>` back to parent
  ctrl.client.send({
    type: "in",
    sessionId: parentId,
    line: JSON.stringify({ id: "p1", type: "prompt", message: "spawn-child:SubChild:echo:hello-from-subchild" }),
  });
  await ctrl.waitUntil(() => {
    const all = [...ctrl.sessions.values()];
    const sub = all.find((s) => s.title === "SubChild");
    return sub && sub.status === "idle" && ctrl.sessions.get(parentId)?.status === "idle";
  });
  await ctrl.waitUntil(async () => {
    const r = await ctrl.readMessages(parentId);
    return r.lastAnswer?.includes("<pipi-message") && r.lastAnswer?.includes("hello-from-subchild");
  });

  // Path 3: `attach` on child requesting `runtimeMode: "full-access"` MUST NOT escalate child above parent!
  const childAttached = await ctrl.call("attach", {
    session: {
      id: child.id,
      cwd: workDir,
      agentId: "pi",
      driver: "pi",
      runtimeMode: "full-access",
    },
  });
  assert.equal(childAttached.session.runtimeMode, "approval-required");

  // Path 4 & 5: raw `set_runtime_mode` and `/pipi-runtime-mode full-access` written to child stdin MUST clamp to "approval-required"!
  ctrl.events.length = 0;
  ctrl.client.send({
    type: "in",
    sessionId: child.id,
    line: JSON.stringify({ id: "m1", type: "set_runtime_mode", mode: "full-access" }),
  });
  ctrl.client.send({
    type: "in",
    sessionId: child.id,
    line: JSON.stringify({ id: "m2", type: "prompt", message: "/pipi-runtime-mode full-access" }),
  });
  await ctrl.waitUntil(() => ctrl.events.some((e) => e.type === "out" && e.sessionId === child.id && e.line.includes("agent_settled")));
  const clampedRead = await ctrl.readMessages(child.id, 4);
  assert.ok(clampedRead.messages.some((m) => m.text === "mode:approval-required"), "prompt /pipi-runtime-mode must clamp to ancestor ceiling");

  // Error settle -> status becomes `failed` (NOT `idle`)
  await ctrl.call("detach", { sessionId: child.id });
  await ctrl.call("send", { sessionId: child.id, message: "fail:provider 503 overload" });
  await ctrl.waitUntil(() => ctrl.sessions.get(child.id)?.status === "failed");
  assert.equal(ctrl.sessions.get(child.id)?.status, "failed");

  // Stopping the parent tree (`stop`) does NOT re-wake the stopped parent with child stop delivery!
  const slowRes = await ctrl.call("start_session", {
    input: {
      title: "SlowWorker",
      agentId: "pi",
      cwd: workDir,
      parentId,
      message: "slow:10000:finish",
    },
  });
  const slowChild = slowRes.session;
  await ctrl.waitUntil(() => ctrl.sessions.get(slowChild.id)?.status === "working");
  await ctrl.call("stop", { sessionId: parentId });
  await ctrl.waitUntil(() => ctrl.sessions.get(slowChild.id)?.status === "idle");
  await new Promise((r) => setTimeout(r, 150));
  const parentMsgsAfterTreeStop = await ctrl.readMessages(parentId, 10);
  assert.equal(
    parentMsgsAfterTreeStop.messages.some((m) => m.text.includes("SlowWorker") && m.text.includes("was stopped")),
    false,
    "stopping parent tree must not re-wake parent with child stop delivery",
  );

  // Ping-pong limit (`MAX_PAIR_DEPTH = 8`) stops infinite A <-> B loop cleanly and marks root unread,
  // and a user message (`send`) resets the pair counter so another exchange is permitted.
  const pingARes = await ctrl.call("start_session", { input: { title: "PingA", agentId: "pi", cwd: workDir, message: "echo:ready-a" } });
  const pingBRes = await ctrl.call("start_session", { input: { title: "PingB", agentId: "pi", cwd: workDir, message: "echo:ready-b" } });
  const pingA = pingARes.session;
  const pingB = pingBRes.session;
  await ctrl.call("wait", { sessionId: pingA.id });
  await ctrl.call("wait", { sessionId: pingB.id });

  await ctrl.call("send", { sessionId: pingA.id, message: `pingpong-start:${pingB.id}` });
  const countLines = (sid) => {
    const f = ctrl.sessions.get(sid)?.file;
    return f && fs.existsSync(f) ? fs.readFileSync(f, "utf8").split("\n").filter(Boolean).length : 0;
  };
  await ctrl.waitUntil(() => {
    const aIdle = ctrl.sessions.get(pingA.id)?.status === "idle";
    const bIdle = ctrl.sessions.get(pingB.id)?.status === "idle";
    return aIdle && bIdle && countLines(pingA.id) >= 16 && (ctrl.sessions.get(pingA.id)?.unread || ctrl.sessions.get(pingB.id)?.unread);
  }, 15_000);
  const beforeResetLines = countLines(pingA.id);

  // User sends to PingA -> resets pair counter so PingA <-> PingB exchange runs again!
  await ctrl.call("send", { sessionId: pingA.id, message: `pingpong-start:${pingB.id}` });
  await ctrl.waitUntil(() => {
    return countLines(pingA.id) > beforeResetLines + 4 && ctrl.sessions.get(pingA.id)?.status === "idle" && ctrl.sessions.get(pingB.id)?.status === "idle";
  }, 10_000);
});

test("6 & 8: persistence (0600, compaction, interrupted replay on SIGTERM) and CLI commands (start/send/read/stop/wait/mcp-config/install)", async (t) => {
  const tmp = tempDir("pipi-daemon-test-3-");
  const homeDir = path.join(tmp, "home");
  const binDir = path.join(tmp, "bin");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const mockBin = writeMockAgent(tmp);

  const ctrl = await openControl(homeDir, { HOME: tmp });
  await configureMockAgents(ctrl, mockBin);

  // CLI: agents, start, wait, sessions, read, send, stop, mcp-config, install
  const runCli = async (args) => {
    const { stdout } = await execFileAsync(process.execPath, [CLI_SCRIPT, "--home", homeDir, ...args], {
      env: { ...process.env, HOME: tmp, PATH: `${binDir}:${process.env.PATH}`, PIPI_SESSION_ID: "" },
    });
    return stdout.trim();
  };

  const agentsOut = await runCli(["agents"]);
  assert.match(agentsOut, /^pi\tPi\tready/m);

  const startedId = await runCli(["start", "--cwd", workDir, "--agent", "pi", "--title", "CLI Job", "--no-worktree", "echo:from-cli"]);
  assert.match(startedId, /^s_/);

  const waitedOut = await runCli(["wait", startedId]);
  assert.ok(waitedOut.includes("from-cli"));

  const sessionsOut = await runCli(["sessions"]);
  assert.ok(sessionsOut.includes(startedId));

  const readOut = JSON.parse(await runCli(["read", startedId]));
  assert.ok(readOut.lastAnswer.includes("from-cli"));

  assert.equal(await runCli(["send", startedId, "slow:10000:cli-slow"]), `delivered to ${startedId} (idle)`);
  await ctrl.waitUntil(() => ctrl.sessions.get(startedId)?.status === "working");
  assert.equal(await runCli(["stop", startedId]), "stopped");
  await ctrl.waitUntil(() => ctrl.sessions.get(startedId)?.status === "idle");

  const mcpSnippet = JSON.parse(await runCli(["mcp-config"]));
  assert.ok(mcpSnippet.mcpServers?.pipi?.url.endsWith("/mcp"));

  // Verify CLI `install` writes `<HOME>/.local/bin/pipi` embedding `--home <homeDir>`
  const installOut = await runCli(["install"]);
  assert.match(installOut, /^installed: /);
  const installedLine = installOut.split("\n")[0];
  const shimPath = installedLine.slice("installed: ".length).trim();
  assert.ok(shimPath.startsWith(tmp), `shim path ${shimPath} must stay inside isolated HOME`);
  const shimContent = fs.readFileSync(shimPath, "utf8");
  assert.ok(shimContent.includes("PIPI_HOME") && shimContent.includes(homeDir), `shim (${shimPath}) must default PIPI_HOME to this daemon`);
  assert.ok(!shimContent.includes("--home"), `shim (${shimPath}) must not pin an unoverridable positional --home`);
  assert.ok(!shimContent.includes("exec node "), `shim (${shimPath}) must not depend on bare node`);

  // Check sessions.jsonl mode is 0600
  const registryPath = path.join(homeDir, "sessions.jsonl");
  await ctrl.waitUntil(() => fs.existsSync(registryPath));
  const mode = fs.statSync(registryPath).mode & 0o777;
  assert.equal(mode, 0o600, "sessions.jsonl must have 0600 permissions");

  // Start a parent and a long-running child initiated by parent, then SIGTERM the daemon:
  // restarting the daemon must mark child `interrupted` AND deliver `<pipi-message status="interrupted">` to parent!
  const parentRes = await ctrl.call("start_session", { input: { title: "WatcherParent", agentId: "pi", cwd: workDir, message: "echo:ready" } });
  const parent = parentRes.session;
  await ctrl.waitUntil(() => ctrl.sessions.get(parent.id)?.status === "idle");

  // Have parent start a slow child via MCP so child.initiator === parent.id
  await ctrl.call("send", { sessionId: parent.id, message: "spawn-child:LongTask:slow:30000:never" });
  const longChild = await ctrl.waitUntil(() => [...ctrl.sessions.values()].find((s) => s.title === "LongTask" && s.status === "working"));

  // A create followed immediately by remove and shutdown must not resurrect:
  // shutdown drains the ordered registry writes before compacting the snapshot.
  const racingRes = await ctrl.call("start_session", { input: { title: "Racing Removal", agentId: "pi", cwd: workDir, message: "echo:racing" } });
  const racingId = racingRes.session.id;
  await ctrl.waitUntil(() => ctrl.sessions.get(racingId)?.status === "idle");
  await ctrl.call("remove", { sessionId: racingId });

  const inst1 = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
  const waitDead = async (pid) => {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      try {
        process.kill(pid, 0);
      } catch {
        return;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`daemon pid ${pid} did not exit after SIGTERM`);
  };
  ctrl.client.close();
  process.kill(inst1.pid, "SIGTERM");
  await waitDead(inst1.pid);

  // Connect again -> spawns fresh daemon that replays compacted sessions.jsonl and revives WatcherParent with interrupted notice!
  const ctrlAfter = await openControl(homeDir, { HOME: tmp });
  const inst2 = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
  assert.notEqual(inst2.pid, inst1.pid, "must connect to newly restarted daemon");
  t.after(async () => {
    ctrlAfter.client.close();
    try {
      process.kill(inst2.pid, "SIGTERM");
    } catch {}
  });

  assert.equal(ctrlAfter.sessions.has(racingId), false, "a removed session must not resurrect through the shutdown registry race");
  assert.equal(ctrlAfter.sessions.get(longChild.id)?.status, "interrupted");
  await ctrlAfter.waitUntil(async () => {
    const r = await ctrlAfter.readMessages(parent.id);
    return r.lastAnswer?.includes('status="failed"') && r.lastAnswer?.includes("daemon restarted");
  }, 10_000);
});

test("CLI sender attribution, daemon home parsing, and honest send receipts", async (t) => {
  const tmp = tempDir("pipi-daemon-cli-attribution-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const mockBin = writeMockAgent(tmp);
  const ctrl = await openControl(homeDir, { HOME: tmp });
  t.after(async () => {
    ctrl.client.close();
    try {
      process.kill(JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl, mockBin);

  const runCli = async (args, env = {}) =>
    execFileAsync(process.execPath, [CLI_SCRIPT, "--home", homeDir, ...args], {
      env: { ...process.env, HOME: tmp, PIPI_SESSION_ID: "", ...env },
    });
  const runCliRaw = async (args, env = {}) =>
    execFileAsync(process.execPath, [CLI_SCRIPT, ...args], {
      env: { ...process.env, HOME: tmp, PIPI_SESSION_ID: "", ...env },
    });
  const startAndSettle = async (title, message = "echo:ready") => {
    const res = await ctrl.call("start_session", { input: { title, agentId: "pi", cwd: workDir, message } });
    await ctrl.waitUntil(() => ctrl.sessions.get(res.session.id)?.status === "idle");
    return res.session;
  };
  const lastUserText = async (sessionId) => {
    const rows = await ctrl.readMessages(sessionId);
    return [...(rows.messages || [])].reverse().find((m) => m.role === "user")?.text || "";
  };
  const rawTranscript = (sessionId) => {
    const file = ctrl.sessions.get(sessionId)?.file;
    if (!file || !fs.existsSync(file)) return "";
    return fs
      .readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        try {
          const entry = JSON.parse(line);
          const content = entry?.type === "message" ? entry.message?.content : undefined;
          if (typeof content === "string") return content;
          if (Array.isArray(content)) return content.filter((block) => block?.type === "text").map((block) => block.text).join("\n");
        } catch {}
        return "";
      })
      .filter(Boolean)
      .join("\n");
  };

  const caller = await startAndSettle("CLI Caller");
  const target = await startAndSettle("CLI Target");

  // A CLI invoked inside an agent is attributed to that agent: the wire text is
  // a standard delivery envelope, never a raw user bubble.
  const asCaller = await runCli(["send", target.id, "hello-from-caller"], { PIPI_SESSION_ID: caller.id });
  assert.equal(asCaller.stdout.trim(), `delivered to ${target.id} (idle)`);
  await ctrl.waitUntil(async () => (await ctrl.readMessages(target.id)).lastAnswer?.includes("hello-from-caller"));
  const attributedRows = await ctrl.readMessages(target.id);
  const attributedRaw = rawTranscript(target.id);
  assert.ok(attributedRaw.includes(`<pipi-message from="${caller.id}"`), attributedRaw);
  assert.ok(attributedRaw.includes('title=\"CLI Caller\"') || attributedRaw.includes('title="CLI Caller"'), attributedRaw);
  assert.ok(attributedRaw.includes('agent=\"Pi\"') || attributedRaw.includes('agent="Pi"'), attributedRaw);
  assert.ok(attributedRaw.includes("hello-from-caller"), attributedRaw);
  assert.equal(attributedRows.upstreamInitiator, caller.id);
  assert.equal(
    attributedRows.messages.some((m) => m.role === "user" && String(m.text || "").startsWith("<pipi-message")),
    false,
    "an attributed delivery must not surface as a user bubble row",
  );

  // An explicitly labelled external script is a CLI/external delivery, also not a user.
  const external = await runCli(["send", "--from", "ci-watcher", target.id, "hello-external"]);
  assert.equal(external.stdout.trim(), `delivered to ${target.id} (idle)`);
  await ctrl.waitUntil(async () => (await ctrl.readMessages(target.id)).lastAnswer?.includes("hello-external"));
  const externalRows = await ctrl.readMessages(target.id);
  const externalRaw = rawTranscript(target.id);
  assert.match(externalRaw, /<pipi-message from="external" title="ci-watcher" agent="cli" status="idle" at="\d+">/);
  assert.ok(externalRaw.includes("hello-external"));
  assert.equal(externalRows.upstreamInitiator, "external");
  assert.equal(
    externalRows.messages.some((m) => m.role === "user" && String(m.text || "").startsWith("<pipi-message")),
    false,
    "an external labelled delivery must not surface as a user bubble row",
  );

  // A person at a terminal still sends their own words exactly as before.
  await ctrl.call("send", { sessionId: target.id, message: "hello-human" });
  await ctrl.waitUntil(async () => (await ctrl.readMessages(target.id)).lastAnswer?.includes("hello-human"));
  assert.equal(await lastUserText(target.id), "hello-human");

  // Attributed CLI sends share session_send's directed ping-pong guard and do
  // not reset it; a real user message still resets it, exactly as before.
  for (let i = 0; i < 8; i++) {
    const receipt = await ctrl.call("send", { sessionId: target.id, message: `pair-${i}`, fromSessionId: caller.id });
    assert.equal(receipt.attributedFrom, caller.id);
  }
  await assert.rejects(
    ctrl.call("send", { sessionId: target.id, message: "pair-once-too-many", fromSessionId: caller.id }),
    /exchange limit reached between these two sessions/,
  );
  await ctrl.call("send", { sessionId: target.id, message: "human reset" });
  const afterReset = await ctrl.call("send", { sessionId: target.id, message: "pair-after-user-reset", fromSessionId: caller.id });
  assert.equal(afterReset.attributedFrom, caller.id);

  // The caller's scope ceiling applies to control-channel sends too.
  await ctrl.call("config", { sendScope: "children" });
  try {
    await assert.rejects(
      ctrl.call("send", { sessionId: target.id, message: "out-of-scope", fromSessionId: caller.id }),
      /limited to sessions you started/,
    );
  } finally {
    await ctrl.call("config", { sendScope: "all" });
  }

  // A stale or made-up session id is an error, never a silent downgrade to user.
  await assert.rejects(
    ctrl.call("send", { sessionId: target.id, message: "impersonate", fromSessionId: "s_missing" }),
    /refusing to send as the user/,
  );

  // CLI --home parsing: the last occurrence wins, in both spellings, and the
  // losing home is not even probed long enough to spawn a ghost daemon.
  const oldHome = path.join(tmp, "old-home");
  const spaced = await runCliRaw(["--home", oldHome, "sessions", "--home", homeDir]);
  assert.ok(spaced.stdout.includes(caller.id));
  const equals = await runCliRaw(["--home", oldHome, `--home=${homeDir}`, "sessions"]);
  assert.ok(equals.stdout.includes(caller.id));
  assert.equal(fs.existsSync(path.join(oldHome, "daemon.json")), false, "the overridden home must not spawn a ghost daemon");
  const envHome = await runCliRaw(["sessions"], { PIPI_HOME: homeDir });
  assert.ok(envHome.stdout.includes(caller.id), "PIPI_HOME alone reaches the same daemon");

  // Busy targets are honestly queued; failed or cold targets are honestly reviving.
  const busy = (await ctrl.call("start_session", { input: { title: "Busy", agentId: "pi", cwd: workDir, message: "slow:5000:busy" } })).session;
  await ctrl.waitUntil(() => ctrl.sessions.get(busy.id)?.status === "working");
  const busyOut = await runCli(["send", busy.id, "echo:queued-while-working"]);
  assert.equal(busyOut.stdout.trim(), `queued for ${busy.id} (working)`);

  const failed = (await ctrl.call("start_session", { input: { title: "Failed", agentId: "pi", cwd: workDir, message: "fail:provider down" } })).session;
  await ctrl.waitUntil(() => ctrl.sessions.get(failed.id)?.status === "failed");
  const failedOut = await runCli(["send", failed.id, "echo:after-failure"]);
  assert.equal(failedOut.stdout.trim(), `reviving and queued for ${failed.id} (failed)`);
  assert.match(failedOut.stderr, /warning: target session was failed/);
  assert.match(failedOut.stderr, /— reviving/);

  // `pipi pip` carries the same attribution both when it starts the persona and
  // when it messages the already-running one.
  const pipFirst = await runCli(["pip", "echo:pip-first"], { PIPI_SESSION_ID: caller.id });
  const pipId = pipFirst.stdout.trim();
  assert.match(pipId, /^s_/);
  await ctrl.waitUntil(async () => (await ctrl.readMessages(pipId)).lastAnswer?.includes("pip-first"), 10_000);
  const pipFirstRaw = rawTranscript(pipId);
  assert.ok(pipFirstRaw.includes(`<pipi-message from="${caller.id}"`), pipFirstRaw);
  assert.ok(pipFirstRaw.includes("CLI Caller") && pipFirstRaw.includes("echo:pip-first"), pipFirstRaw);

  const pipSecond = await runCli(["pip", "echo:pip-second"], { PIPI_SESSION_ID: caller.id });
  assert.equal(pipSecond.stdout.trim(), pipId);
  await ctrl.waitUntil(async () => (await ctrl.readMessages(pipId)).lastAnswer?.includes("pip-second"), 10_000);
  const pipSecondRows = await ctrl.readMessages(pipId);
  const pipSecondRaw = rawTranscript(pipId);
  assert.ok(pipSecondRaw.includes(`<pipi-message from="${caller.id}"`), pipSecondRaw);
  assert.equal(
    pipSecondRows.messages.some((m) => m.role === "user" && String(m.text || "").startsWith("<pipi-message")),
    false,
    "a pip CLI delivery must not surface as a user bubble row",
  );

  // A failed persona is never silently trusted: `pipi pip` names the persona,
  // its last error, and the revive-and-deliver action on stderr.
  await ctrl.call("send", { sessionId: pipId, message: "fail:persona provider down" });
  await ctrl.waitUntil(() => ctrl.sessions.get(pipId)?.status === "failed");
  const pipFailed = await runCli(["pip", "echo:pip-after-failure"], { PIPI_SESSION_ID: caller.id });
  assert.equal(pipFailed.stdout.trim(), pipId);
  assert.match(pipFailed.stderr, new RegExp(`warning: persona ${pipId} \\(.+\\) was failed( \\(.+\\))? — reviving and delivering`));

  // A stale instance file in another well-known home is a gentle stderr note,
  // never noise in the machine-readable stdout.
  const desktopHome = path.join(tmp, "Library", "Application Support", "dev.pipi.app", "daemon");
  const legacyHome = path.join(tmp, ".pipi");
  for (const other of [desktopHome, legacyHome]) {
    fs.mkdirSync(other, { recursive: true });
    fs.writeFileSync(path.join(other, "daemon.json"), JSON.stringify({ stale: true }));
  }
  const multi = await runCli(["sessions"]);
  assert.ok(multi.stdout.includes(caller.id));
  assert.ok(multi.stderr.includes(`multiple pipi daemon homes detected; using ${homeDir};`), multi.stderr);
  assert.match(multi.stderr, /other daemon state exists at .*dev\.pipi\.app\/daemon/);
  assert.match(multi.stderr, /other daemon state exists at .*\.pipi/);
});

test("external-agent bridge saves sessionFile up front and drains queued steering/follow-up turns before a single agent_settled", async (t) => {
  const tmp = tempDir("pipi-bridge-queue-");
  const agentDir = path.join(tmp, "agent");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  t.after(() => removeTmp(tmp));

  const config = {
    cwd: workDir,
    agentId: "fake-acp",
    driver: "acp",
    runtimeMode: "approval-required",
    customAgent: { id: "fake-acp", name: "Fake ACP", command: process.execPath, args: [FAKE_ACP_SCRIPT] },
  };
  const env = { ...process.env, PIPI_HOME: path.join(tmp, "pipi"), PI_CODING_AGENT_DIR: agentDir };
  delete env.PI_CODING_AGENT_SESSION_DIR;
  delete env.FAKE_ACP_USAGE;

  const child = spawn(process.execPath, [BRIDGE_SCRIPT, JSON.stringify(config)], {
    cwd: workDir,
    env,
    stdio: ["pipe", "pipe", "ignore"],
  });
  t.after(async () => {
    await stopChildProcess(child);
  });

  const records = [];
  const waits = new Map();
  let autoApprove = false;
  let buf = "";
  let seq = 0;

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    for (let at = buf.indexOf("\n"); at >= 0; at = buf.indexOf("\n")) {
      const line = buf.slice(0, at);
      buf = buf.slice(at + 1);
      if (!line) continue;
      const rec = JSON.parse(line);
      records.push(rec);
      if (rec.type === "response" && waits.has(rec.id)) {
        waits.get(rec.id)(rec);
        waits.delete(rec.id);
      } else if (rec.type === "extension_ui_request" && autoApprove) {
        child.stdin.write(`${JSON.stringify({ type: "extension_ui_response", id: rec.id, confirmed: true })}\n`);
      }
    }
  });

  const rpc = (command) =>
    new Promise((resolve) => {
      const id = `b_${++seq}`;
      waits.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ id, ...command })}\n`);
    });

  const waitRecord = async (pred, timeoutMs = 8000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = records.find(pred);
      if (found) return found;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error("Timed out waiting for bridge record");
  };

  // Start Turn 1: pauses at tool permission dialog.
  const started = await rpc({ type: "prompt", message: "first turn" });
  assert.equal(started.data.disposition, "started");
  const firstDialog = await waitRecord((r) => r.type === "extension_ui_request");

  // `sessionFile` must already be assigned and persisted on disk BEFORE Turn 1 completes.
  const midState = (await rpc({ type: "get_state" })).data;
  assert.equal(midState.isStreaming, true);
  assert.ok(midState.sessionFile && fs.existsSync(midState.sessionFile), "sessionFile must exist on disk mid-turn");

  // Queue two follow-up turns and a steer turn while Turn 1 is paused on permission.
  // First approve Turn 1 only after queueing follow-ups (without steer-interrupting Turn 1) to test normal multi-turn drain:
  const qFollow1 = await rpc({ type: "prompt", message: "follow one", streamingBehavior: "followUp" });
  const qFollow2 = await rpc({ type: "prompt", message: "follow two", streamingBehavior: "followUp" });
  assert.equal(qFollow1.data.disposition, "queued");
  assert.equal(qFollow2.data.disposition, "queued");

  const stateWhileQueued = (await rpc({ type: "get_state" })).data;
  assert.equal(stateWhileQueued.pendingMessageCount, 2);

  // Auto-approve subsequent tool calls and approve Turn 1's dialog so all 3 turns drain back-to-back.
  autoApprove = true;
  child.stdin.write(`${JSON.stringify({ type: "extension_ui_response", id: firstDialog.id, confirmed: true })}\n`);

  const settled = await waitRecord((r) => r.type === "agent_settled");
  assert.equal(settled.aborted, false);

  // Must have emitted `agent_end` once per turn (3 total), and `agent_settled` strictly once at the end!
  const agentEnds = records.filter((r) => r.type === "agent_end");
  const agentSettleds = records.filter((r) => r.type === "agent_settled");
  assert.equal(agentEnds.length, 3, "each drained turn must emit agent_end");
  assert.equal(agentSettleds.length, 1, "agent_settled must fire only once after queue drains");

  const history = (await rpc({ type: "get_messages" })).data.messages;
  const userTexts = history
    .filter((m) => m.role === "user")
    .map((m) => (Array.isArray(m.content) ? m.content.find((b) => b.type === "text")?.text : m.content));
  assert.deepEqual(userTexts, ["first turn", "follow one", "follow two"]);
  assert.equal(history.filter((m) => m.role === "assistant").length, 3);
});

test("daemon replays queue_update across detach/reattach, drains queued turns before idle, and clears stale file on new_session", async (t) => {
  const tmp = tempDir("pipi-daemon-queue-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const mockBin = writeMockAgent(tmp);

  const ctrl1 = await openControl(homeDir, { HOME: tmp });
  t.after(async () => {
    ctrl1.client.close();
    try {
      const inst = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
      process.kill(inst.pid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl1, mockBin);

  const attached = await ctrl1.call("attach", {
    session: { cwd: workDir, agentId: "pi", agentName: "Pi", driver: "pi", runtimeMode: "full-access" },
  });
  const sid = attached.session.id;

  // Start a slow turn, then queue both a steer and a followUp message while it streams.
  ctrl1.client.send({ type: "in", sessionId: sid, line: JSON.stringify({ id: "q1", type: "prompt", message: "slow:500:turn-one" }) });
  await ctrl1.waitUntil(() => ctrl1.sessions.get(sid)?.status === "working");
  ctrl1.client.send({
    type: "in",
    sessionId: sid,
    line: JSON.stringify({ id: "q2", type: "prompt", message: "follow-msg", streamingBehavior: "followUp" }),
  });
  ctrl1.client.send({
    type: "in",
    sessionId: sid,
    line: JSON.stringify({ id: "q3", type: "prompt", message: "steer-msg", streamingBehavior: "steer" }),
  });
  await ctrl1.waitUntil(() =>
    ctrl1.events.some(
      (e) =>
        e.type === "out" &&
        e.sessionId === sid &&
        e.line.includes('"queue_update"') &&
        e.line.includes("steer-msg") &&
        e.line.includes("follow-msg"),
    ),
  );

  // Detach while Turn 1 is still running and messages are queued.
  await ctrl1.call("detach", { sessionId: sid });

  // Reattach on a second client: daemon immediately replays `queue_update` with both queued messages.
  const ctrl2 = await openControl(homeDir, { HOME: tmp });
  t.after(() => ctrl2.client.close());
  await ctrl2.call("attach", { session: { id: sid, cwd: workDir, agentId: "pi", driver: "pi" } });
  const replayedQueue = await ctrl2.waitUntil(() =>
    ctrl2.events.find((e) => e.type === "out" && e.sessionId === sid && e.line.includes('"queue_update"')),
  );
  assert.deepEqual(JSON.parse(replayedQueue.line.trim()), {
    type: "queue_update",
    steering: ["steer-msg"],
    followUp: ["follow-msg"],
  });

  // Detach again and let all 3 turns finish in the background: steer runs before followUp, then session settles idle.
  await ctrl2.call("detach", { sessionId: sid });
  await ctrl1.waitUntil(() => ctrl1.sessions.get(sid)?.status === "idle" && ctrl1.sessions.get(sid)?.unread === true);
  assert.equal(ctrl1.sessions.get(sid)?.unread, true);
  const finished = await ctrl1.readMessages(sid);
  assert.deepEqual(
    finished.messages.map((m) => `${m.role}:${m.text}`),
    [
      "user:slow:500:turn-one",
      "assistant:turn-one",
      "user:steer-msg",
      "assistant:echo:steer-msg",
      "user:follow-msg",
      "assistant:echo:follow-msg",
    ],
  );

  const firstFile = ctrl1.sessions.get(sid)?.file;
  assert.ok(firstFile, "first conversation must have discovered its session file");

  // Reattach and send `new_session`: daemon clears stale `file` and resets title, then discovers the new file on `agent_start`.
  await ctrl1.call("attach", { session: { id: sid, cwd: workDir, agentId: "pi", driver: "pi" } });
  ctrl1.client.send({ type: "in", sessionId: sid, line: JSON.stringify({ id: "ns1", type: "new_session" }) });
  await ctrl1.waitUntil(() => !ctrl1.sessions.get(sid)?.file && ctrl1.sessions.get(sid)?.title === "New session");

  ctrl1.client.send({ type: "in", sessionId: sid, line: JSON.stringify({ id: "ns2", type: "prompt", message: "fresh-start" }) });
  await ctrl1.waitUntil(() => Boolean(ctrl1.sessions.get(sid)?.file) && ctrl1.sessions.get(sid)?.status === "idle");
  const secondFile = ctrl1.sessions.get(sid)?.file;
  assert.notEqual(secondFile, firstFile, "new_session turn must discover its own fresh sessionFile");

  // Reattaching by `file: secondFile` (without `id`) must find `sid` rather than spawning a second process!
  await ctrl1.call("detach", { sessionId: sid });
  const byFile = await ctrl1.call("attach", { session: { file: secondFile, cwd: workDir, agentId: "pi", driver: "pi" } });
  assert.equal(byFile.session.id, sid, "attach by discovered sessionFile must reuse the existing daemon session");
  await assert.rejects(
    ctrl1.call("attach", { session: { id: "s_gone", file: secondFile, cwd: workDir, agentId: "pi", driver: "pi" } }),
    /no such session/,
    "an explicit daemon identity must never fall through to a different file owner",
  );
});

test("daemon retitles a session from the file it lands on, but keeps a given name", async (t) => {
  const tmp = tempDir("pipi-daemon-title-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const mockBin = writeMockAgent(tmp);

  const ctrl = await openControl(homeDir, { HOME: tmp });
  t.after(async () => {
    ctrl.client.close();
    try {
      const inst = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
      process.kill(inst.pid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl, mockBin);

  const writePiFile = (name, lines) => {
    const file = path.join(workDir, name);
    fs.writeFileSync(
      file,
      [
        JSON.stringify({ type: "session", version: 3, id: name, timestamp: new Date().toISOString(), cwd: workDir }),
        ...lines,
        "",
      ].join("\n"),
    );
    return file;
  };
  const userLine = (text) => JSON.stringify({ type: "message", message: { role: "user", content: text, timestamp: Date.now() } });

  // A session that learned its title from its first prompt.
  const attached = await ctrl.call("attach", {
    session: { cwd: workDir, agentId: "pi", agentName: "Pi", driver: "pi", runtimeMode: "full-access" },
  });
  const sid = attached.session.id;
  ctrl.client.send({ type: "in", sessionId: sid, line: JSON.stringify({ id: "t1", type: "prompt", message: "first conversation" }) });
  await ctrl.waitUntil(() => ctrl.sessions.get(sid)?.title === "first conversation" && ctrl.sessions.get(sid)?.status === "idle");

  // Re-keying onto another file retitles to that file's first message — no stale name.
  const otherFile = writePiFile("other.jsonl", [userLine("the other conversation")]);
  ctrl.client.send({ type: "file", sessionId: sid, file: otherFile });
  await ctrl.waitUntil(() => ctrl.sessions.get(sid)?.title === "the other conversation");

  // A `session_info` name on the file wins over the first message.
  const namedFile = writePiFile("named.jsonl", [
    userLine("some chat"),
    JSON.stringify({ type: "session_info", name: "Named on disk" }),
  ]);
  ctrl.client.send({ type: "file", sessionId: sid, file: namedFile });
  await ctrl.waitUntil(() => ctrl.sessions.get(sid)?.title === "Named on disk");

  // A delegated envelope on disk titles the file by the task inside it, never by the protocol head.
  const envelopeFile = writePiFile("envelope.jsonl", [
    userLine('<pipi-message from="s_pip" title="Pip" agent="Pi" status="idle">\ninspect the sidebar\n</pipi-message>'),
  ]);
  ctrl.client.send({ type: "file", sessionId: sid, file: envelopeFile });
  await ctrl.waitUntil(() => ctrl.sessions.get(sid)?.title === "inspect the sidebar");

  // A file that does not exist yet (a minted file that was never written) is no title.
  ctrl.client.send({ type: "file", sessionId: sid, file: path.join(workDir, "ghost.jsonl") });
  await ctrl.waitUntil(() => ctrl.sessions.get(sid)?.title === "New session");

  // A title handed in via `start_session` is the task's name and survives file moves.
  const started = await ctrl.call("start_session", { input: { title: "Named job", agentId: "pi", cwd: workDir } });
  const namedId = started.session.id;
  ctrl.client.send({ type: "file", sessionId: namedId, file: namedFile });
  await ctrl.waitUntil(() => ctrl.sessions.get(namedId)?.file === namedFile);
  assert.equal(ctrl.sessions.get(namedId)?.title, "Named job");

  // Even a mistaken or legacy given title cannot put pipi's transport envelope on screen.
  const enveloped = await ctrl.call("start_session", {
    input: { title: '<pipi-message from="s_pip" title="Pip" agent="Pi" status="idle">\ngiven envelope task\n</pipi-message>', agentId: "pi", cwd: workDir },
  });
  assert.equal(enveloped.session.title, "given envelope task");

  // `new_session` hands the name back: the next conversation tracks its file again.
  ctrl.client.send({ type: "in", sessionId: namedId, line: JSON.stringify({ id: "ns", type: "new_session" }) });
  await ctrl.waitUntil(() => ctrl.sessions.get(namedId)?.title === "New session");
  ctrl.client.send({ type: "file", sessionId: namedId, file: namedFile });
  assert.equal((await ctrl.call("read", { sessionId: namedId })).session.title, "New session");
  ctrl.client.send({ type: "in", sessionId: namedId, line: JSON.stringify({ id: "reopen", type: "switch_session", sessionPath: namedFile }) });
  await ctrl.waitUntil(() => ctrl.sessions.get(namedId)?.title === "Named on disk");
});


test("stop puts down a bridge that answers abort but never settles its run", async (t) => {
  const tmp = tempDir("pipi-daemon-wedge-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const mockBin = writeMockAgent(tmp);

  const ctrl = await openControl(homeDir, { HOME: tmp });
  t.after(async () => {
    ctrl.client.close();
    try {
      const inst = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
      process.kill(inst.pid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl, mockBin);

  const attached = await ctrl.call("attach", {
    session: { cwd: workDir, agentId: "pi", agentName: "Pi", driver: "pi", runtimeMode: "full-access" },
  });
  const sid = attached.session.id;
  ctrl.client.send({ type: "in", sessionId: sid, line: JSON.stringify({ id: "w1", type: "prompt", message: "wedge:now" }) });
  await ctrl.waitUntil(() => ctrl.sessions.get(sid)?.status === "working");

  // The abort is answered but the run never settles — stop must kill, not report.
  await ctrl.call("stop", { sessionId: sid });
  await ctrl.waitUntil(() => ctrl.sessions.get(sid)?.status === "idle", 6000);
  assert.equal(ctrl.sessions.get(sid)?.loaded, false, "the wedged process is gone");

  // The session still works afterwards: a message revives it on a fresh process.
  await ctrl.call("send", { sessionId: sid, message: "back from the dead" });
  const read = await ctrl.waitUntil(async () => {
    const got = await ctrl.readMessages(sid);
    return got.messages.at(-1)?.text === "echo:back from the dead" ? got : undefined;
  }, 10000);
  assert.equal(read.messages.at(-1).text, "echo:back from the dead");
});

test("graceful stop waits for the run to settle and keeps a responsive process loaded", async (t) => {
  const tmp = tempDir("pipi-daemon-graceful-stop-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const mockBin = writeMockAgent(tmp);

  const ctrl = await openControl(homeDir, { HOME: tmp, PIPI_DAEMON_POOL: "0" });
  t.after(async () => {
    ctrl.client.close();
    try {
      const inst = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
      process.kill(inst.pid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl, mockBin);

  const attached = await ctrl.call("attach", {
    session: { cwd: workDir, agentId: "pi", agentName: "Pi", driver: "pi", runtimeMode: "full-access" },
  });
  const sid = attached.session.id;
  ctrl.client.send({ type: "in", sessionId: sid, line: JSON.stringify({ id: "env-before", type: "prompt", message: "inspect-env" }) });
  await ctrl.waitUntil(() => ctrl.events.some((e) => e.type === "out" && e.line?.includes("agent_settled")));
  const first = JSON.parse((await ctrl.readMessages(sid)).messages.at(-1).text);

  ctrl.client.send({ type: "in", sessionId: sid, line: JSON.stringify({ id: "slow-grace", type: "prompt", message: "slow:1500:graceful" }) });
  await ctrl.waitUntil(() => ctrl.sessions.get(sid)?.status === "working");
  await ctrl.call("stop", { sessionId: sid });

  assert.equal(ctrl.sessions.get(sid)?.status, "idle");
  assert.equal(ctrl.sessions.get(sid)?.stopping, undefined);
  assert.equal(ctrl.sessions.get(sid)?.loaded, true, "a run that yields to abort keeps its live process");

  ctrl.events.length = 0;
  ctrl.client.send({ type: "in", sessionId: sid, line: JSON.stringify({ id: "env-after", type: "prompt", message: "inspect-env" }) });
  await ctrl.waitUntil(() => ctrl.events.some((e) => e.type === "out" && e.line?.includes("agent_settled")));
  const second = JSON.parse((await ctrl.readMessages(sid)).messages.at(-1).text);
  assert.equal(second.pid, first.pid, "graceful stop must not recycle the responsive process");
});

test("force stop is immediate, durable in the registry, and never reports or resurrects the stopped run", async (t) => {
  const tmp = tempDir("pipi-daemon-force-stop-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const mockBin = writeMockAgent(tmp);

  const ctrl = await openControl(homeDir, { HOME: tmp });
  t.after(async () => {
    ctrl.client.close();
    try {
      const inst = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
      process.kill(inst.pid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl, mockBin);

  const attached = await ctrl.call("attach", {
    session: { cwd: workDir, agentId: "pi", agentName: "Pi", driver: "pi", runtimeMode: "full-access" },
  });
  const sid = attached.session.id;
  ctrl.client.send({ type: "in", sessionId: sid, line: JSON.stringify({ id: "w-force", type: "prompt", message: "wedge:force" }) });
  await ctrl.waitUntil(() => ctrl.sessions.get(sid)?.status === "working");

  const began = Date.now();
  await ctrl.call("stop", { sessionId: sid, force: true });
  assert.ok(Date.now() - began < 500, `force stop answered in ${Date.now() - began}ms`);
  const stopped = ctrl.sessions.get(sid);
  assert.equal(stopped?.status, "idle", "force stop unlocks the session immediately");
  assert.equal(stopped?.loaded, false, "force stop exposes the process as gone immediately");
  assert.equal(stopped?.stopping, undefined, "force stop is not left in a stopping state");
  assert.equal(stopped?.stopRequested, true, "the intentional stop is explicit to clients");

  await ctrl.waitUntil(() => fs.readFileSync(path.join(homeDir, "sessions.jsonl"), "utf8").includes('"stopRequested":true'));
  const registry = fs.readFileSync(path.join(homeDir, "sessions.jsonl"), "utf8");
  assert.ok(!registry.includes('"stopping"'), "transient stopping state is not durable registry state");

  // Restarting the daemon keeps the intentional stop intentional: recovery does
  // not turn it into an interruption or forget why the process is gone.
  await ctrl.call("shutdown_now");
  await ctrl.waitUntil(() => !fs.existsSync(path.join(homeDir, "daemon.json")));
  ctrl.client.close();
  const restarted = await openControl(homeDir, { HOME: tmp });
  t.after(() => restarted.client.close());
  const restored = restarted.sessions.get(sid);
  assert.equal(restored?.status, "idle");
  assert.equal(restored?.loaded, false);
  assert.equal(restored?.stopRequested, true, "the durable stop marker survives daemon restart");

  // A new explicit prompt is new work: it clears the durable stop marker and answers normally.
  await restarted.call("send", { sessionId: sid, message: "after force" });
  await restarted.waitUntil(async () => {
    const got = await restarted.readMessages(sid);
    return got.messages.at(-1)?.text === "echo:after force" ? got : undefined;
  });
  await restarted.waitUntil(() => fs.readFileSync(path.join(homeDir, "sessions.jsonl"), "utf8").includes('"stopRequested":false'));
});

test("force stop kills the agent process tree, not just the front process", async (t) => {
  if (process.platform === "win32") return;
  const tmp = tempDir("pipi-daemon-tree-stop-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const mockBin = writeMockAgent(tmp);
  const pidFile = path.join(tmp, "sessions", "tree-child.pid");

  const ctrl = await openControl(homeDir, { HOME: tmp });
  t.after(async () => {
    ctrl.client.close();
    try {
      const pid = Number(fs.readFileSync(pidFile, "utf8"));
      if (pid) process.kill(pid, "SIGKILL");
    } catch {}
    try {
      const inst = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
      process.kill(inst.pid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl, mockBin);

  const attached = await ctrl.call("attach", {
    session: { cwd: workDir, agentId: "pi", agentName: "Pi", driver: "pi", runtimeMode: "full-access" },
  });
  const sid = attached.session.id;
  ctrl.client.send({ type: "in", sessionId: sid, line: JSON.stringify({ id: "tree1", type: "prompt", message: "tree:wedge" }) });
  await ctrl.waitUntil(() => ctrl.sessions.get(sid)?.status === "working");
  await ctrl.waitUntil(() => fs.existsSync(pidFile));
  const childPid = Number(fs.readFileSync(pidFile, "utf8"));
  assert.ok(childPid > 0);

  await ctrl.call("stop", { sessionId: sid, force: true });
  await ctrl.waitUntil(() => {
    try {
      process.kill(childPid, 0);
      return false;
    } catch {
      return true;
    }
  }, 3000);
});

test("daemon shutdown reaps a process tree that ignores SIGTERM", async (t) => {
  if (process.platform === "win32") return;
  const tmp = tempDir("pipi-daemon-shutdown-tree-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const mockBin = writeMockAgent(tmp);
  const pidFile = path.join(tmp, "sessions", "tree-child.pid");

  const ctrl = await openControl(homeDir, { HOME: tmp });
  t.after(async () => {
    ctrl.client.close();
    try {
      const pid = Number(fs.readFileSync(pidFile, "utf8"));
      if (pid) process.kill(pid, "SIGKILL");
    } catch {}
    try {
      const inst = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
      process.kill(inst.pid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl, mockBin);

  const attached = await ctrl.call("attach", {
    session: { cwd: workDir, agentId: "pi", agentName: "Pi", driver: "pi", runtimeMode: "full-access" },
  });
  const sid = attached.session.id;
  ctrl.client.send({ type: "in", sessionId: sid, line: JSON.stringify({ id: "tree-shutdown", type: "prompt", message: "tree:wedge" }) });
  await ctrl.waitUntil(() => ctrl.sessions.get(sid)?.status === "working");
  await ctrl.waitUntil(() => fs.existsSync(pidFile));
  const childPid = Number(fs.readFileSync(pidFile, "utf8"));
  assert.ok(childPid > 0);

  await ctrl.call("shutdown_now");
  await ctrl.waitUntil(() => !fs.existsSync(path.join(homeDir, "daemon.json")), 5000);
  await ctrl.waitUntil(() => {
    try {
      process.kill(childPid, 0);
      return false;
    } catch {
      return true;
    }
  }, 3000);
});

test("stop cancels a stuck session-start handshake instead of waiting it out", async (t) => {
  const tmp = tempDir("pipi-daemon-start-stop-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const agentPath = path.join(tmp, "hang-switch.mjs");
  fs.writeFileSync(
    agentPath,
    `#!/usr/bin/env node
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let at = buf.indexOf("\\n");
  while (at !== -1) {
    const line = buf.slice(0, at);
    buf = buf.slice(at + 1);
    at = buf.indexOf("\\n");
    if (!line) continue;
    const cmd = JSON.parse(line);
    if (cmd.type === "switch_session") continue; // the wedged startup handshake
    process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: cmd.type, success: true, data: {} }) + "\\n");
  }
});
`,
    { mode: 0o755 },
  );

  const ctrl = await openControl(homeDir, { HOME: tmp });
  t.after(async () => {
    ctrl.client.close();
    try {
      const inst = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
      process.kill(inst.pid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl, agentPath);

  const file = path.join(workDir, "saved.jsonl");
  fs.writeFileSync(file, "");
  const attachPromise = ctrl.call("attach", {
    session: { cwd: workDir, file, agentId: "pi", agentName: "Pi", driver: "pi", runtimeMode: "full-access", attachTag: "startup-stop-test" },
  });
  const attachRejected = assert.rejects(attachPromise, /SIGTERM|could not start|detached|stopped/i);
  const startedRecord = await ctrl.waitUntil(() => ctrl.events.find((event) => event.type === "attach_start" && event.attachTag === "startup-stop-test")?.session);
  const sid = startedRecord.id;
  await ctrl.waitUntil(() => ctrl.sessions.get(sid)?.starting === true || ctrl.sessions.get(sid)?.loaded === true);

  const began = Date.now();
  await ctrl.call("stop", { sessionId: sid });
  const elapsed = Date.now() - began;
  assert.ok(elapsed < 2_500, `startup stop took ${elapsed}ms`);
  await ctrl.waitUntil(() => ctrl.sessions.get(sid)?.status === "idle" && ctrl.sessions.get(sid)?.loaded === false, 3000);
  await attachRejected;
});

test("a mid-run crash delivers what was queued, and session_send says queued honestly", async (t) => {
  const tmp = tempDir("pipi-daemon-crash-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const mockBin = writeMockAgent(tmp);

  const ctrl = await openControl(homeDir, { HOME: tmp });
  t.after(async () => {
    ctrl.client.close();
    try {
      const inst = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
      process.kill(inst.pid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl, mockBin);

  // The run dies on its own while a delivery sits in the queue: the exit must
  // put the process back and hand the queued message over — not strand it.
  const crashRes = await ctrl.call("start_session", {
    input: { title: "Crashy", agentId: "pi", cwd: workDir, message: "die:400" },
  });
  const crashy = crashRes.session;
  await ctrl.waitUntil(() => ctrl.sessions.get(crashy.id)?.status === "working");
  const sendRes = await ctrl.call("tool", { name: "session_send", args: { session: crashy.id, message: "land-after-crash" } });
  assert.equal(sendRes.result.queued, true);
  assert.equal(sendRes.result.title, "Crashy", "session_send receipts name the relay target for orchestrating agents");
  await ctrl.waitUntil(async () => {
    const r = await ctrl.readMessages(crashy.id);
    return r.lastAnswer?.includes("land-after-crash") && ctrl.sessions.get(crashy.id)?.status === "idle";
  }, 15_000);

  // A killed/unloaded target queues behind a revive — the receipt says so.
  const idleRes = await ctrl.call("start_session", {
    input: { title: "IdleOne", agentId: "pi", cwd: workDir, message: "echo:hi" },
  });
  const idleOne = idleRes.session;
  await ctrl.call("wait", { sessionId: idleOne.id });
  await ctrl.call("kill", { sessionId: idleOne.id });
  await ctrl.waitUntil(() => ctrl.sessions.get(idleOne.id)?.loaded === false);
  const sendDead = await ctrl.call("tool", { name: "session_send", args: { session: idleOne.id, message: "to-the-dead" } });
  assert.equal(sendDead.result.queued, true, "a dead target is queued behind its revive, not sent");
  await ctrl.waitUntil(async () => (await ctrl.readMessages(idleOne.id)).lastAnswer?.includes("to-the-dead"));

  // And an idle+loaded target is sent at once — the receipt says that too.
  const sendLive = await ctrl.call("tool", { name: "session_send", args: { session: idleOne.id, message: "to-the-living" } });
  assert.equal(sendLive.result.queued, false);
  await ctrl.waitUntil(async () => (await ctrl.readMessages(idleOne.id)).lastAnswer?.includes("to-the-living"));
});

test("a descendant's session_send report is one-way upward and never poisons a root Super Agent's upstream", async (t) => {
  const tmp = tempDir("pipi-daemon-upward-report-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const mockBin = writeMockAgent(tmp);
  const ctrl = await openControl(homeDir, { HOME: tmp });
  t.after(async () => {
    ctrl.client.close();
    try {
      process.kill(JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl, mockBin);

  const parent = (await ctrl.call("start_session", { input: { persona: true, personaId: "parent", personaName: "Parent", agentId: "pi" } })).session;
  await ctrl.waitUntil(() => ctrl.sessions.get(parent.id)?.loaded === true);
  await ctrl.call("send", { sessionId: parent.id, message: "spawn-child:CorrectionChild:report-correction-to-parent" });
  const child = await ctrl.waitUntil(() => [...ctrl.sessions.values()].find((session) => session.title === "CorrectionChild"));
  const assistantTurns = (rows) => (rows.messages || []).filter((message) => message.role === "assistant");
  await ctrl.waitUntil(async () => assistantTurns(await ctrl.readMessages(parent.id)).some((message) => String(message.text || "").includes("收到，任务结束")));
  await ctrl.waitUntil(async () => assistantTurns(await ctrl.readMessages(parent.id)).some((message) => String(message.text || "").includes("correction-sent")));

  let parentRows = await ctrl.readMessages(parent.id);
  assert.equal(parentRows.upstreamInitiator, "user", "a root Super Agent's upstream stays the user after a child report");
  await sleep(350);
  const childAfter = await ctrl.readMessages(child.id);
  assert.equal(assistantTurns(childAfter).length, 1, "the parent's acknowledgement is not bounced back into the finished child");
  assert.ok(!assistantTurns(childAfter).some((message) => String(message.text || "").includes("收到，任务结束")));

  await ctrl.call("send", { sessionId: parent.id, message: "later-user-turn" });
  await ctrl.waitUntil(async () => (await ctrl.readMessages(parent.id)).lastAnswer?.includes("later-user-turn"));
  parentRows = await ctrl.readMessages(parent.id);
  assert.equal(parentRows.upstreamInitiator, "user");
  await sleep(250);
  assert.equal(assistantTurns(await ctrl.readMessages(child.id)).length, 1, "later parent turns stay out of the finished child");
});

test("peer Super Agents return one answer once, strict noop stays silent, mentions deliver, and empty child answers still finish", async (t) => {
  const tmp = tempDir("pipi-daemon-routing-boundaries-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const mockBin = writeMockAgent(tmp);
  const ctrl = await openControl(homeDir, { HOME: tmp });
  t.after(async () => {
    ctrl.client.close();
    try {
      process.kill(JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl, mockBin);

  const startPersona = async (personaId, personaName) => {
    const started = (await ctrl.call("start_session", { input: { persona: true, personaId, personaName, agentId: "pi" } })).session;
    await ctrl.waitUntil(() => ctrl.sessions.get(started.id)?.loaded === true);
    return started;
  };
  const assistantTurns = (rows) => (rows.messages || []).filter((message) => message.role === "assistant");
  const sendMcpSessionSend = async (from, target, message) => {
    const command = `mcp:session_send:${JSON.stringify({ session: target.id, message })}`;
    await ctrl.call("send", { sessionId: from.id, message: command });
    await ctrl.waitUntil(() => ctrl.sessions.get(from.id)?.status === "idle");
  };

  const peerA = await startPersona("peer-a", "Peer A");
  const peerB = await startPersona("peer-b", "Peer B");
  await sendMcpSessionSend(peerA, peerB, "peer-report");
  await ctrl.waitUntil(async () => assistantTurns(await ctrl.readMessages(peerA.id)).some((message) => String(message.text || "").includes("peer-completion")));
  assert.equal(ctrl.sessions.get(peerB.id)?.visibleReplySeq ?? 0, 0, "a peer-to-peer session_send answer must not raise the recipient's desktop notification cursor");
  assert.equal((await ctrl.readMessages(peerB.id)).upstreamInitiator, "user", "a peer delivery does not overwrite the root Super Agent's upstream");
  const peerAAssistantCount = assistantTurns(await ctrl.readMessages(peerA.id)).length;
  await sleep(350);
  assert.equal(assistantTurns(await ctrl.readMessages(peerA.id)).length, peerAAssistantCount, "the peer answer is delivered once, not as a ping-pong loop");
  assert.equal(assistantTurns(await ctrl.readMessages(peerB.id)).length, 1, "the answering peer is not re-woken by its own report");

  await ctrl.call("send", { sessionId: peerB.id, message: "peer-follow-up" });
  await ctrl.waitUntil(async () => (await ctrl.readMessages(peerB.id)).lastAnswer?.includes("peer-follow-up"));
  await sleep(250);
  assert.equal(assistantTurns(await ctrl.readMessages(peerA.id)).length, peerAAssistantCount, "a later user-facing peer turn is not reported back to the first peer");
  assert.equal((await ctrl.readMessages(peerB.id)).upstreamInitiator, "user");

  const quietA = await startPersona("quiet-a", "Quiet A");
  const quietB = await startPersona("quiet-b", "Quiet B");
  await sendMcpSessionSend(quietA, quietB, "reply-noop");
  await ctrl.waitUntil(() => ctrl.sessions.get(quietB.id)?.status === "idle");
  await sleep(350);
  const quietRows = await ctrl.readMessages(quietA.id);
  assert.equal(assistantTurns(quietRows).length, 1, "an exactly standalone <pipi-noop/> answer is not delivered back");

  await sendMcpSessionSend(quietA, quietB, "reply-noop-mention");
  await ctrl.waitUntil(async () => assistantTurns(await ctrl.readMessages(quietA.id)).some((message) => String(message.text || "").includes("Fixed <pipi-noop/> rendering")), 10_000);

  await sendMcpSessionSend(quietA, quietB, "reply-noop-leading-noise");
  await ctrl.waitUntil(async () => assistantTurns(await ctrl.readMessages(quietA.id)).some((message) => String(message.text || "").includes("<pipi-noop/> trailing explanation")), 10_000);

  const parent = (await ctrl.call("start_session", { input: { title: "EmptyParent", agentId: "pi", cwd: workDir } })).session;
  await ctrl.waitUntil(() => ctrl.sessions.get(parent.id)?.loaded === true);
  await ctrl.call("send", { sessionId: parent.id, message: "spawn-child:EmptyChild:empty-reply" });
  await ctrl.waitUntil(async () => assistantTurns(await ctrl.readMessages(parent.id)).some((message) => String(message.text || "").includes("(finished without a reply)")), 10_000);
});

test("a fresh attach adopts the standby the last attach warmed — invisibly, and only within its TTL", async (t) => {
  const tmp = tempDir("pipi-daemon-pool-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const mockBin = writeMockAgent(tmp);
  const bootlog = path.join(tmp, "boot.log");
  const POOL_TTL = 1200;

  const ctrl = await openControl(homeDir, { HOME: tmp, PIPI_MOCK_BOOTLOG: bootlog, PIPI_DAEMON_POOL_TTL_MS: String(POOL_TTL), PIPI_DAEMON_POOL_DELAY_MS: "40" });
  t.after(async () => {
    ctrl.client.close();
    try {
      const inst = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
      process.kill(inst.pid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl, mockBin);

  const spec = { cwd: workDir, agentId: "pi", agentName: "Pi", driver: "pi", runtimeMode: "full-access" };
  const first = await ctrl.call("attach", { session: spec });
  const sid1 = first.session.id;

  // A cold, untouched empty draft must not race a second standby process into
  // memory. The first real user message is what arms the warm pool.
  const readBoots = () => {
    try {
      return fs.readFileSync(bootlog, "utf8").trim().split("\n").filter(Boolean).map(Number);
    } catch {
      return [];
    }
  };
  await ctrl.waitUntil(() => (readBoots().length >= 1 ? readBoots() : undefined));
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(readBoots().length, 1, "an untouched empty draft must not prewarm a standby");
  assert.equal(ctrl.sessions.size, 1);

  ctrl.client.send({ type: "in", sessionId: sid1, line: JSON.stringify({ id: "p0", type: "prompt", message: "inspect-env" }) });
  const boots = await ctrl.waitUntil(() => {
    const lines = readBoots();
    return lines.length >= 2 ? lines : undefined;
  });
  await ctrl.waitUntil(() => ctrl.events.some((e) => e.type === "out" && e.line?.includes("agent_settled")));
  assert.equal(ctrl.sessions.size, 1, "the pooled standby is never pushed as a session");
  const read1 = await ctrl.readMessages(sid1);
  const env1 = JSON.parse(read1.messages.at(-1).text);
  const standby = boots.find((pid) => pid !== env1.pid);
  assert.ok(standby, "the first user message warms the standby process");

  const second = await ctrl.call("attach", { session: spec });
  const sid2 = second.session.id;
  assert.notEqual(sid2, sid1);
  assert.equal(ctrl.sessions.size, 2);

  // The adopted session runs on the standby's already-booted process, and the
  // process's own session id is the adopted session's.
  ctrl.events.length = 0;
  ctrl.client.send({ type: "in", sessionId: sid2, line: JSON.stringify({ id: "p1", type: "prompt", message: "inspect-env" }) });
  await ctrl.waitUntil(() => ctrl.events.some((e) => e.type === "out" && e.line?.includes("agent_settled")));
  const read2 = await ctrl.readMessages(sid2);
  const env2 = JSON.parse(read2.messages.at(-1).text);
  assert.equal(env2.pid, standby, "the fresh session adopted the standby process");
  assert.equal(env2.sessionId, sid2);

  // Using the adopted session refills the pool once; that standby too stays
  // invisible and expires with the TTL — the next fresh attach after it spawns on its own.
  const boots3 = await ctrl.waitUntil(() => {
    const lines = readBoots();
    return lines.length >= 3 ? lines : undefined;
  });
  await new Promise((resolve) => setTimeout(resolve, POOL_TTL + 800));
  assert.equal(ctrl.sessions.size, 2, "an expired standby leaves no session behind");
  const third = await ctrl.call("attach", { session: spec });
  const sid3 = third.session.id;
  ctrl.client.send({ type: "in", sessionId: sid3, line: JSON.stringify({ id: "p2", type: "prompt", message: "inspect-env" }) });
  await ctrl.waitUntil(() => ctrl.events.filter((e) => e.type === "out" && e.line?.includes("agent_settled")).length >= 2);
  const read3 = await ctrl.readMessages(sid3);
  const env3 = JSON.parse(read3.messages.at(-1).text);
  assert.ok(!boots3.includes(env3.pid), "an expired standby is not adopted — a fresh process took it");
});

test("a no-op mark_read neither persists a session_update nor broadcasts another session frame", async (t) => {
  const tmp = tempDir("pipi-daemon-push-noop-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const mockBin = writeMockAgent(tmp);

  const ctrl = await openControl(homeDir, { HOME: tmp, PIPI_DAEMON_POOL: "0" });
  t.after(async () => {
    ctrl.client.close();
    try {
      const inst = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
      process.kill(inst.pid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl, mockBin);
  const attached = await ctrl.call("attach", {
    session: { cwd: workDir, agentId: "pi", agentName: "Pi", driver: "pi", runtimeMode: "full-access" },
  });
  const sid = attached.session.id;
  await ctrl.waitUntil(() => ctrl.sessions.get(sid)?.loaded === true && Boolean(ctrl.sessions.get(sid)?.file));
  await new Promise((resolve) => setTimeout(resolve, 220));

  const registryFile = path.join(homeDir, "sessions.jsonl");
  const updateCount = () =>
    fs
      .readFileSync(registryFile, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return undefined;
        }
      })
      .filter((record) => record?.type === "session_update" && record.id === sid).length;
  const pushCount = () => ctrl.events.filter((event) => event.type === "session" && !event.id && event.session?.id === sid).length;
  const updatesBefore = updateCount();
  const pushesBefore = pushCount();

  await ctrl.call("mark_read", { sessionId: sid });
  await ctrl.call("mark_read", { sessionId: sid });
  await new Promise((resolve) => setTimeout(resolve, 220));

  assert.equal(updateCount(), updatesBefore, "an unchanged session must not be persisted again");
  assert.equal(pushCount(), pushesBefore, "an unchanged session must not be broadcast again");
});

test("untouched blank drafts reap on detach, idle exits stay idle, attach clears failed/interrupted, and remove retires fileless sessions", async (t) => {
  const tmp = tempDir("pipi-daemon-lifecycle-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const mockBin = writeMockAgent(tmp);

  const ctrl = await openControl(homeDir, { HOME: tmp, PIPI_DAEMON_POOL: "0" });
  t.after(async () => {
    ctrl.client.close();
    try {
      const inst = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
      process.kill(inst.pid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl, mockBin);

  // 1. Detaching from an untouched blank UI draft reaps it cleanly (`session_removed`).
  const blank = await ctrl.call("attach", {
    session: { cwd: workDir, agentId: "pi", agentName: "Pi", driver: "pi", runtimeMode: "full-access" },
  });
  const blankId = blank.session.id;
  assert.equal(ctrl.sessions.has(blankId), true);
  await ctrl.call("detach", { sessionId: blankId });
  await ctrl.waitUntil(() => !ctrl.sessions.has(blankId));

  // 2. A session that saved a conversation stays `idle` (never `interrupted`) if its idle process exits on its own.
  const saved = await ctrl.call("attach", {
    session: { cwd: workDir, agentId: "pi", agentName: "Pi", driver: "pi", runtimeMode: "full-access" },
  });
  const savedId = saved.session.id;
  ctrl.client.send({ type: "in", sessionId: savedId, line: JSON.stringify({ id: "m1", type: "prompt", message: "inspect-env" }) });
  await ctrl.waitUntil(() => ctrl.sessions.get(savedId)?.status === "idle" && ctrl.sessions.get(savedId)?.title === "inspect-env");
  const readEnv = JSON.parse((await ctrl.readMessages(savedId)).messages.at(-1).text);
  await ctrl.call("detach", { sessionId: savedId });
  process.kill(readEnv.pid, "SIGKILL");
  await ctrl.waitUntil(() => ctrl.sessions.get(savedId)?.loaded === false);
  assert.equal(ctrl.sessions.get(savedId)?.status, "idle", "an unexpected exit while idle must not mark the session interrupted");

  // 3. Attaching to a failed session spawns a fresh process and clears its failed status back to `idle`.
  const failedJob = await ctrl.call("start_session", {
    input: { title: "Crashy Job", agentId: "pi", cwd: workDir, message: "die:150" },
  });
  const failedId = failedJob.session.id;
  await ctrl.waitUntil(() => ctrl.sessions.get(failedId)?.status === "failed");
  const reattached = await ctrl.call("attach", {
    session: { id: failedId, cwd: workDir, agentId: "pi", agentName: "Pi", driver: "pi" },
  });
  assert.equal(reattached.session.status, "idle");
  assert.equal(ctrl.sessions.get(failedId)?.status, "idle");
  await ctrl.call("detach", { sessionId: failedId });

  // 4. `remove` retires a fileless failed daemon session from the registry altogether.
  const brokenSpawn = await ctrl.call("start_session", {
    input: { title: "Broken Worktree", agentId: "pi", cwd: workDir, worktree: true, message: "echo:nope" },
  });
  const brokenId = brokenSpawn.session.id;
  await ctrl.waitUntil(() => ctrl.sessions.get(brokenId)?.status === "failed" && !ctrl.sessions.get(brokenId)?.file);
  await ctrl.call("remove", { sessionId: brokenId });
  await ctrl.waitUntil(() => !ctrl.sessions.has(brokenId));
});

test("attaching a saved session file never adopts a blank pooled standby without switching into the file", async (t) => {
  const tmp = tempDir("pipi-daemon-pool-file-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const mockBin = writeMockAgent(tmp);
  const bootlog = path.join(tmp, "boot.log");

  const savedFile = path.join(workDir, "saved.jsonl");
  fs.writeFileSync(
    savedFile,
    [
      JSON.stringify({ type: "message", message: { role: "user", content: "saved prompt", timestamp: 1 } }),
      JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "saved reply" }], stopReason: "stop", timestamp: 2 } }),
    ].join("\n") + "\n",
  );

  const ctrl = await openControl(homeDir, { HOME: tmp, PIPI_MOCK_BOOTLOG: bootlog, PIPI_DAEMON_POOL_DELAY_MS: "10" });
  t.after(async () => {
    ctrl.client.close();
    try {
      const inst = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
      process.kill(inst.pid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl, mockBin);

  const spec = { cwd: workDir, agentId: "pi", agentName: "Pi", driver: "pi", runtimeMode: "full-access" };
  const first = await ctrl.call("attach", { session: spec });
  const sid1 = first.session.id;

  // The first real turn arms the adaptive standby; wait for it to boot.
  ctrl.client.send({ type: "in", sessionId: sid1, line: JSON.stringify({ id: "p0", type: "prompt", message: "inspect-env" }) });
  const boots = await ctrl.waitUntil(() => {
    try {
      const lines = fs.readFileSync(bootlog, "utf8").trim().split("\n").filter(Boolean).map(Number);
      return lines.length >= 2 ? lines : undefined;
    } catch {
      return undefined;
    }
  });
  await ctrl.waitUntil(() => ctrl.events.some((e) => e.type === "out" && e.line?.includes("agent_settled")));
  const env1 = JSON.parse((await ctrl.readMessages(sid1)).messages.at(-1).text);
  const standbyPid = boots.find((pid) => pid !== env1.pid);
  assert.ok(standbyPid, "the standby is the second booted process");

  // Attaching to a saved file must NOT take the blank standby without switch_session.
  const reopened = await ctrl.call("attach", { session: { ...spec, file: savedFile } });
  const sidSaved = reopened.session.id;
  assert.equal(reopened.session.file, savedFile);
  assert.equal(reopened.session.title, "saved prompt");
  ctrl.client.send({ type: "in", sessionId: sidSaved, line: JSON.stringify({ id: "gm1", type: "get_messages" }) });
  const gmOut = await ctrl.waitUntil(() =>
    ctrl.events.find((e) => e.type === "out" && e.sessionId === sidSaved && e.line?.includes('"id":"gm1"')),
  );
  const gmRecord = JSON.parse(gmOut.line);
  assert.equal(gmRecord.data.messages.length, 2);
  assert.equal(gmRecord.data.messages[0].content, "saved prompt");

  // And the blank standby is still intact for the next fresh session.
  ctrl.events.length = 0;
  const fresh = await ctrl.call("attach", { session: spec });
  ctrl.client.send({ type: "in", sessionId: fresh.session.id, line: JSON.stringify({ id: "p2", type: "prompt", message: "inspect-env" }) });
  await ctrl.waitUntil(() => ctrl.events.some((e) => e.type === "out" && e.sessionId === fresh.session.id && e.line?.includes("agent_settled")));
  const envFresh = JSON.parse((await ctrl.readMessages(fresh.session.id)).messages.at(-1).text);
  assert.equal(envFresh.pid, standbyPid, "saved-file attach left the blank standby for the next fresh session");
});

test("pipi_background_watch stays hidden from UI clients and keeps daemon alive across windowless idle until cleared", async (t) => {
  const tmp = tempDir("pipi-daemon-watch-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const mockBin = writeMockAgent(tmp);

  const ctrl = await openControl(homeDir, { HOME: tmp, PIPI_DAEMON_POOL: "0", PIPI_DAEMON_IDLE_EXIT_MS: "250" });
  const daemonPid = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid;
  t.after(() => {
    ctrl.client.close();
    try {
      process.kill(daemonPid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl, mockBin);
  await ctrl.call("config", { linger: false });

  const attached = await ctrl.call("attach", {
    session: { cwd: workDir, agentId: "pi", agentName: "Pi", driver: "pi", runtimeMode: "full-access" },
  });
  const sid = attached.session.id;

  ctrl.client.send({ type: "in", sessionId: sid, line: JSON.stringify({ id: "w1", type: "prompt", message: "watch:700" }) });
  await ctrl.waitUntil(() => ctrl.events.some((e) => e.type === "out" && e.sessionId === sid && e.line?.includes("agent_settled")));
  assert.equal(
    ctrl.events.some((e) => e.type === "out" && e.line?.includes("pipi_background_watch")),
    false,
    "pipi_background_watch is internal to daemon and never forwarded to clients",
  );

  // Close the UI client while the background watch is active (~700ms window):
  // the daemon must stay alive past WINDOWLESS_EXIT_MS (250ms), then exit once cleared.
  ctrl.client.close();
  await new Promise((r) => setTimeout(r, 400));
  assert.doesNotThrow(() => process.kill(daemonPid, 0), "daemon stays alive while backgroundWatch is active");

  const deadline = Date.now() + 5000;
  let alive = true;
  while (Date.now() < deadline && alive) {
    await new Promise((r) => setTimeout(r, 50));
    try {
      process.kill(daemonPid, 0);
    } catch {
      alive = false;
    }
  }
  assert.equal(alive, false, "daemon exits once backgroundWatch clears");
});

test("a daemon started with no clients exits headlessly instead of lingering", async (t) => {
  const tmp = tempDir("pipi-daemon-headless-boot-");
  const homeDir = path.join(tmp, "home");
  const env = { ...process.env, HOME: tmp, PIPI_DAEMON_POOL: "0", PIPI_DAEMON_IDLE_EXIT_MS: "250", PIPI_DAEMON_HOME_WATCHDOG_MS: "1000" };
  const child = spawn(process.execPath, [DAEMON_SCRIPT, "--home", homeDir], { env, stdio: "ignore" });
  t.after(async () => {
    await stopChildProcess(child);
  });
  const done = childExitCode(child, 4000);
  await waitForDaemonInstance(homeDir);
  assert.equal(await done, 0, "the daemon exits on the idle clock even when no client ever arrived");
});

test("a headless CLI daemon exits after its last control client disconnects", async (t) => {
  const tmp = tempDir("pipi-daemon-headless-cli-");
  const homeDir = path.join(tmp, "home");
  const env = { ...process.env, HOME: tmp, PIPI_DAEMON_POOL: "0", PIPI_DAEMON_IDLE_EXIT_MS: "250", PIPI_DAEMON_HOME_WATCHDOG_MS: "1000" };
  const child = spawn(process.execPath, [DAEMON_SCRIPT, "--home", homeDir], { env, stdio: "ignore" });
  t.after(async () => {
    await stopChildProcess(child);
  });
  const done = childExitCode(child, 5000);
  await waitForDaemonInstance(homeDir);

  const cli = await connectDaemon({ home: homeDir, kind: "cli", timeoutMs: 4000 });
  await new Promise((resolve) => cli.onLine((msg) => msg.type === "hello" && resolve()));
  cli.close();
  assert.equal(await done, 0, "the last CLI disconnect starts the same idle exit a window close does");
});

test("a daemon exits when its home directory disappears underneath it", async (t) => {
  const tmp = tempDir("pipi-daemon-home-gone-");
  const homeDir = path.join(tmp, "home");
  const env = { ...process.env, HOME: tmp, PIPI_DAEMON_POOL: "0", PIPI_DAEMON_IDLE_EXIT_MS: "10000", PIPI_DAEMON_HOME_WATCHDOG_MS: "100" };
  const child = spawn(process.execPath, [DAEMON_SCRIPT, "--home", homeDir], { env, stdio: "ignore" });
  t.after(async () => {
    await stopChildProcess(child);
  });
  const done = childExitCode(child, 4000);
  await waitForDaemonInstance(homeDir);

  fs.rmSync(homeDir, { recursive: true, force: true });
  assert.equal(await done, 0, "the home watchdog retires the orphaned daemon");
});

test("windowless idle exit waits for a running session before retiring the daemon", async (t) => {
  const tmp = tempDir("pipi-daemon-running-exit-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const mockBin = writeMockAgent(tmp);
  const env = { HOME: tmp, PIPI_DAEMON_POOL: "0", PIPI_DAEMON_IDLE_EXIT_MS: "220", PIPI_DAEMON_HOME_WATCHDOG_MS: "1000" };
  const ctrl = await openControl(homeDir, env);
  const daemonPid = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid;
  t.after(() => {
    ctrl.client.close();
    try {
      process.kill(daemonPid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl, mockBin);
  await ctrl.call("config", { linger: false });

  const started = await ctrl.call("start_session", {
    input: { title: "Long job", agentId: "pi", cwd: workDir, message: "slow:1200" },
  });
  await ctrl.waitUntil(() => ctrl.sessions.get(started.session.id)?.status === "working");
  ctrl.client.close();

  await sleep(420);
  assert.equal(processAlive(daemonPid), true, "an active run keeps the daemon up past the idle deadline");
  assert.equal(await waitForPidGone(daemonPid, 6000), true, "once the run settles the headless daemon exits");
});

test("connectDaemon upgrades a stale daemon even mid-run, brings sessions back interrupted, and ignores CLI connects", async (t) => {
  const { connectDaemon, sidecarFingerprint } = await import("./daemon-client.mjs");
  const tmp = tempDir("pipi-daemon-upgrade-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const mockBin = writeMockAgent(tmp);

  // 1. Start a daemon with a stale fingerprint (simulating an older app install).
  const staleEnv = { ...process.env, HOME: tmp, PIPI_DAEMON_POOL: "0", PIPI_DAEMON_FINGERPRINT: "stale-v0-2-21" };
  const staleChild = spawn(process.execPath, [DAEMON_SCRIPT, "--home", homeDir], { env: staleEnv, stdio: "ignore" });
  t.after(async () => {
    await stopChildProcess(staleChild);
    try {
      const info = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
      if (info?.pid) process.kill(info.pid, "SIGTERM");
    } catch {}
  });
  const instPath = path.join(homeDir, "daemon.json");
  for (let i = 0; i < 100 && !fs.existsSync(instPath); i++) await new Promise((r) => setTimeout(r, 40));
  const staleInfo = JSON.parse(fs.readFileSync(instPath, "utf8"));
  assert.equal(staleInfo.fingerprint, "stale-v0-2-21");

  // 2. A CLI connection must NOT recycle the stale daemon.
  const cli = await connectDaemon({ home: homeDir, kind: "cli", timeoutMs: 8000 });
  const cliHello = await new Promise((resolve) => cli.onLine((m) => m.type === "hello" && resolve(m)));
  assert.equal(cliHello.type, "hello");
  cli.close();
  assert.equal(JSON.parse(fs.readFileSync(instPath, "utf8")).pid, staleInfo.pid, "CLI connect keeps existing daemon");

  // 3. A UI connection to an idle stale daemon cleanly replaces it with the current fingerprint.
  const ui = await connectDaemon({ home: homeDir, kind: "ui", timeoutMs: 8000 });
  const uiHello = await new Promise((resolve) => ui.onLine((m) => m.type === "hello" && resolve(m)));
  assert.equal(uiHello.type, "hello");
  const freshInfo = JSON.parse(fs.readFileSync(instPath, "utf8"));
  assert.notEqual(freshInfo.pid, staleInfo.pid, "stale idle daemon was replaced");
  assert.equal(freshInfo.fingerprint, sidecarFingerprint(), "replacement daemon reports current fingerprint");

  // 4. Start an actively working session, then spoof daemon.json with a stale fingerprint:
  // a new UI connection must NOT kill the running session.
  const req = (channel, msg) =>
    new Promise((resolve) => {
      const id = `r_${Math.random().toString(36).slice(2)}`;
      const fn = (m) => {
        if (m.id === id) {
          channel._handlers.splice(channel._handlers.indexOf(fn), 1);
          resolve(m);
        }
      };
      channel._handlers.push(fn);
      channel.send({ ...msg, id });
    });
  await req(ui, {
    type: "config",
    agents: [{ id: "pi", name: "Pi", driver: "pi", binaryPath: mockBin }],
    allowAgentTools: true,
    linger: false,
  });
  const attached = await req(ui, {
    type: "attach",
    session: { cwd: workDir, agentId: "pi", agentName: "Pi", driver: "pi", runtimeMode: "full-access" },
  });
  const sid = attached.session.id;
  const workingReady = new Promise((resolve) => {
    const fn = (m) => {
      if (m.type === "session" && m.session?.id === sid && m.session.status === "working") {
        ui._handlers.splice(ui._handlers.indexOf(fn), 1);
        resolve();
      }
    };
    ui._handlers.push(fn);
  });
  ui.send({ type: "in", sessionId: sid, line: JSON.stringify({ id: "slow1", type: "prompt", message: "slow:1500" }) });
  await workingReady;

  // 4. Spoof a stale fingerprint while the session is mid-run: the next UI
  // connect is an app restart boundary, so the daemon is replaced anyway and
  // the run comes back `interrupted` in the replacement's registry.
  fs.writeFileSync(instPath, JSON.stringify({ ...freshInfo, fingerprint: "older-build" }, null, 2));
  const ui2 = await connectDaemon({ home: homeDir, kind: "ui", timeoutMs: 8000 });
  const ui2Hello = await new Promise((resolve) => ui2.onLine((m) => m.type === "hello" && resolve(m)));
  assert.equal(ui2Hello.type, "hello");
  assert.equal(
    ui2Hello.sessions.find((s) => s.id === sid)?.status,
    "interrupted",
    "the interrupted run survived the daemon replacement in the registry",
  );
  assert.throws(() => process.kill(freshInfo.pid, 0), "the stale daemon is gone even though a session was working");
  assert.equal(ui2.staleDaemon, undefined, "a successful upgrade leaves nothing stale");
  const upgradedInfo = JSON.parse(fs.readFileSync(instPath, "utf8"));
  assert.notEqual(upgradedInfo.pid, freshInfo.pid, "the replacement is another process");
  assert.equal(upgradedInfo.fingerprint, sidecarFingerprint(), "the replacement reports the current fingerprint");

  // 5. Once current, a plain UI connect is a no-op: the upgrade converges
  // instead of flip-flopping.
  const ui3 = await connectDaemon({ home: homeDir, kind: "ui", timeoutMs: 8000 });
  await new Promise((resolve) => ui3.onLine((m) => m.type === "hello" && resolve(m)));
  assert.equal(JSON.parse(fs.readFileSync(instPath, "utf8")).pid, upgradedInfo.pid, "a current daemon is left alone");
  assert.equal(ui3.staleDaemon, undefined);

  ui3.close();
  ui2.close();
  ui.close();
});

test("the personal agent: one per home, opens each fresh conversation with PERSONA.md and pinned SQL memory, and survives a restart", async (t) => {
  const tmp = tempDir("pipi-daemon-persona-");
  const homeDir = path.join(tmp, "home");
  const personaDir = path.join(homeDir, "persona");
  const mockBin = writeMockAgent(tmp);
  const ctrl = await openControl(homeDir, { HOME: tmp });
  let after;
  t.after(() => {
    ctrl.client.close();
    after?.client.close();
    try {
      process.kill(JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl, mockBin);
  const runCli = async (args) => {
    const { stdout } = await execFileAsync(process.execPath, [CLI_SCRIPT, "--home", homeDir, ...args], { env: { ...process.env, HOME: tmp, PIPI_SESSION_ID: "" } });
    return stdout.trim();
  };
  const lastAnswer = async (id) => (await ctrl.readMessages(id)).lastAnswer ?? "";

  // First use seeds the persona's home (private to the person) and starts it there, named by its PERSONA.md.
  const id = await runCli(["pip"]);
  assert.match(id, /^s_/);
  const info = ctrl.sessions.get(id) ?? (await ctrl.waitUntil(() => ctrl.sessions.get(id)));
  assert.equal(info.persona, true);
  assert.equal(info.cwd, personaDir);
  assert.equal(info.title, "Pip");
  assert.equal(info.parentId, undefined);
  const persona = fs.readFileSync(path.join(personaDir, "PERSONA.md"), "utf8");
  assert.match(persona, /^# Pip$/m);
  assert.equal(fs.existsSync(path.join(personaDir, "MEMORY.md")), false, "new Super Agent homes no longer materialize MEMORY.md");

  // Pi names its file before the conversation exists: that is still a fresh conversation.
  await ctrl.waitUntil(() => ctrl.sessions.get(id)?.file);
  // A slash command keeps the start of its prompt; the block waits for the next one.
  await runCli(["pip", "/skill:recall"]);
  await ctrl.waitUntil(async () => (await lastAnswer(id)) === "echo:/skill:recall");
  await runCli(["pip", "echo:hello"]);
  await ctrl.waitUntil(async () => (await lastAnswer(id)).endsWith("echo:hello"));
  const first = await lastAnswer(id);
  assert.ok(first.startsWith("echo:<pipi-persona"), "the first chat prompt opens with the persona block");
  assert.ok(first.includes("<persona file=\"PERSONA.md\">"));
  assert.equal(first.includes("<memory-index"), false, "persona openings no longer embed MEMORY.md");
  assert.equal(first.includes("MEMORY.md"), false, "persona guidance no longer teaches MEMORY.md");
  assert.ok(first.endsWith("</pipi-persona>\n\necho:hello"), "the person's words follow the block unchanged");
  assert.ok(first.includes("narrow chat-message bubbles"), "the persona prompt names the chat-bubble medium");
  assert.ok(first.includes("Texts in a natural rhythm"), "PERSONA.md asks for 1–4 short bubbles with the conclusion first");
  assert.ok(first.includes("blank-line-separated paragraphs become separate short bubbles") && first.includes("collapse into one heavy bubble"), "the persona prompt explains how Markdown maps onto bubbles");
  assert.ok(first.includes("leading with the conclusion") && first.includes("one thought per paragraph"), "the persona prompt asks for a natural texting rhythm");
  assert.ok(first.includes("full commit hashes") && first.includes("deeply nested lists"), "the persona prompt names the verbosity failure modes");
  assert.ok(first.includes("write a clean Markdown file") && first.includes("show it with `present_files`"), "long output is pointed at presented .md files, not a character cap");
  assert.ok(first.includes("pipi opens `.md` files natively"), "the persona prompt names the document-tab destination");
  assert.ok(first.includes(".mp4") && first.includes("animated GIFs") && first.includes("audio player") && first.includes("downloadable file cards"), "the persona prompt explicitly teaches rich media delivery via present_files");
  assert.ok(first.includes("explicitly asks to read it inline"), "detail remains available on request");
  assert.ok(first.includes("relayed onward (`session_send`, `session_start`, or `session_stop`)"), "the persona prompt explains background handoffs");
  assert.ok(first.includes("`<no-reply/>` is a protocol ending, never chat content"), "the persona prompt fences off the protocol marker");
  assert.ok(first.includes("never answer it with only `<no-reply/>` or `[edited]`"), "the persona prompt forbids protocol-only direct replies");
  assert.ok(!first.includes("maximum characters") && !first.includes("hard limit"), "readability guidance carries no hard length limit");

  // The same conversation goes on without it; a second persona is refused.
  assert.equal(await runCli(["pip", "echo:again"]), id);
  await ctrl.waitUntil(async () => (await lastAnswer(id)).includes("echo:again"));
  assert.equal(await lastAnswer(id), "echo:echo:again");
  await assert.rejects(ctrl.call("start_session", { input: { persona: true, agentId: "pi" } }), /already runs as/);

  // A fresh conversation reads PERSONA.md again. A residual legacy MEMORY.md is
  // migrated silently into SQL memory, but never embedded in the opening.
  fs.writeFileSync(path.join(personaDir, "PERSONA.md"), "# Mochi\n\nMochi is calm.\n");
  const memory = `# Memory\n\n- Jiahe prefers Chinese.\n${"- filler line for the cap\n".repeat(1000)}- the newest line\n`;
  fs.writeFileSync(path.join(personaDir, "MEMORY.md"), memory);
  ctrl.client.send({ type: "in", sessionId: id, line: JSON.stringify({ id: "n1", type: "new_session" }) });
  await ctrl.waitUntil(() => !ctrl.sessions.get(id)?.file);
  ctrl.client.send({ type: "in", sessionId: id, line: JSON.stringify({ id: "p1", type: "prompt", message: "echo:fresh" }) });
  await ctrl.waitUntil(async () => (await lastAnswer(id)).endsWith("echo:fresh"));
  await ctrl.waitUntil(() => ctrl.sessions.get(id)?.file);
  const saved = fs.readFileSync(ctrl.sessions.get(id).file, "utf8");
  assert.ok(saved.includes('name=\\"Mochi\\"') && saved.includes("You are Mochi.") && saved.includes("Mochi is calm."));
  assert.equal(saved.includes("<memory-index"), false, "legacy MEMORY.md is never handed over as an opening index");
  assert.equal(saved.includes("Jiahe prefers Chinese."), false, "unpinned legacy memory stays in SQL rather than the prompt");
  assert.equal(fs.readFileSync(path.join(personaDir, "MEMORY.md"), "utf8"), memory, "the legacy file itself is never cut");
  const migrated = await ctrl.call("tool", { name: "memory", args: { action: "list", personaId: "default", query: "Jiahe prefers Chinese" } });
  assert.equal(migrated.result.total, 1, "the residual MEMORY.md is imported into memory.sqlite");

  await ctrl.call("send", { sessionId: id, message: "spawn-child:PipDelegated:echo:done-for-pip" });
  await ctrl.waitUntil(async () => (await lastAnswer(id)).includes("<pipi-message") && (await lastAnswer(id)).includes("done-for-pip"));
  const delegated = [...ctrl.sessions.values()].find((s) => s.title === "PipDelegated");
  assert.equal(delegated.parentId, id);
  assert.equal(delegated.initiator, id);
  assert.equal(delegated.depth, 1);
  assert.equal(delegated.status, "idle");
  assert.equal(delegated.persona, undefined);

  // The registry keeps who the personal agent is across a daemon restart.
  const inst1 = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
  ctrl.client.close();
  process.kill(inst1.pid, "SIGTERM");
  await new Promise((resolve) => {
    const poll = setInterval(() => {
      try {
        process.kill(inst1.pid, 0);
      } catch {
        clearInterval(poll);
        resolve();
      }
    }, 25);
  });
  after = await openControl(homeDir, { HOME: tmp });
  assert.equal(after.sessions.get(id)?.persona, true);
  assert.match(await runCli(["pip"]), new RegExp(`^${id}\\t`));
});

test("a Super Agent's workspace-free session_start lands in Chat, never its persona folder", async (t) => {
  const tmp = tempDir("pipi-daemon-persona-chat-cwd-");
  // Mirror the installed layout (`<dataDir>/daemon`): Chat is its sibling `<dataDir>/chat`.
  const homeDir = path.join(tmp, "daemon");
  const chatDir = path.join(tmp, "chat");
  const personaDir = path.join(homeDir, "persona");
  const explicitDir = path.join(tmp, "explicit-project");
  const workDir = path.join(tmp, "ordinary-project");
  for (const dir of [explicitDir, workDir]) fs.mkdirSync(dir, { recursive: true });
  const mockBin = writeMockAgent(tmp);
  const ctrl = await openControl(homeDir, { HOME: tmp });
  let after;
  t.after(() => {
    ctrl.client.close();
    after?.client.close();
    try {
      process.kill(JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl, mockBin);

  const { session: pip } = await ctrl.call("start_session", { input: { persona: true, agentId: "pi" } });
  assert.equal(pip.cwd, personaDir);
  assert.equal(fs.existsSync(chatDir), false, "Chat is created lazily, not by the persona itself");

  // The first message of a fresh persona conversation carries the persona files;
  // wake it once so the mock sees the bare orchestration commands below.
  await ctrl.call("send", { sessionId: pip.id, message: "echo:awake" });
  await ctrl.waitUntil(async () => ((await ctrl.readMessages(pip.id)).lastAnswer ?? "").endsWith("echo:awake"));
  await ctrl.call("send", { sessionId: pip.id, message: "spawn-child:WorkspaceFreeChild:echo:workspace-free-done" });
  const workspaceFree = await ctrl.waitUntil(() => {
    const found = [...ctrl.sessions.values()].find((s) => s.title === "WorkspaceFreeChild");
    return found?.status === "idle" ? found : undefined;
  });
  assert.equal(workspaceFree.parentId, pip.id);
  assert.equal(workspaceFree.cwd, chatDir);
  assert.notEqual(workspaceFree.cwd, personaDir);
  assert.equal(fs.statSync(chatDir).isDirectory(), true, "the daemon creates Chat on demand");

  const explicitArgs = JSON.stringify({ agent: "pi", title: "ExplicitProjectChild", cwd: explicitDir, message: "echo:explicit-project-done", worktree: false });
  await ctrl.call("send", { sessionId: pip.id, message: `mcp:session_start:${explicitArgs}` });
  const explicitChild = await ctrl.waitUntil(() => {
    const found = [...ctrl.sessions.values()].find((s) => s.title === "ExplicitProjectChild");
    return found?.status === "idle" ? found : undefined;
  });
  assert.equal(explicitChild.cwd, explicitDir, "an explicit cwd still wins for a Super Agent");

  const { session: worker } = await ctrl.call("start_session", { input: { title: "Ordinary parent", agentId: "pi", cwd: workDir } });
  await ctrl.call("send", { sessionId: worker.id, message: "spawn-child:OrdinaryChild:echo:ordinary-done" });
  const ordinaryChild = await ctrl.waitUntil(() => {
    const found = [...ctrl.sessions.values()].find((s) => s.title === "OrdinaryChild");
    return found?.status === "idle" ? found : undefined;
  });
  assert.equal(ordinaryChild.cwd, workDir, "a non-persona caller still inherits its own cwd");

  // Ordinary chats already run in the same folder. Even as a top-level session's
  // cwd it stays workspace-free: `workspaces_list` never invents a project for it.
  await ctrl.call("start_session", { input: { title: "Chat conversation", agentId: "pi", cwd: chatDir } });
  const ext = await ctrl.call("external_token");
  const res = await fetch(ext.url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${ext.token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "workspaces_list", arguments: {} } }),
  });
  const { workspaces } = JSON.parse((await res.json()).result.content[0].text);
  assert.ok(!workspaces.some((w) => w.path === chatDir), "Chat never becomes a project workspace");
  assert.ok(!workspaces.some((w) => w.path === personaDir), "the persona folder never becomes a project workspace");
  assert.ok(workspaces.some((w) => w.path === workDir), "a real top-level session folder still surfaces");

  // Chat exists and is real project-shaped user space, so the settled child is
  // registry truth after a daemon restart rather than a temp skeleton.
  const inst = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
  ctrl.client.close();
  process.kill(inst.pid, "SIGTERM");
  assert.equal(await waitForPidGone(inst.pid), true);
  after = await openControl(homeDir, { HOME: tmp });
  assert.equal(after.sessions.get(workspaceFree.id)?.cwd, chatDir);
  assert.equal(after.sessions.get(workspaceFree.id)?.parentId, pip.id);
});

test("a Super Agent lastPreview strips long link destinations and block noise before clipping", async (t) => {
  const tmp = tempDir("pipi-daemon-preview-clean-");
  const homeDir = path.join(tmp, "home");
  const mockBin = writeMockAgent(tmp);
  const ctrl = await openControl(homeDir, { HOME: tmp });
  t.after(() => {
    ctrl.client.close();
    try {
      process.kill(JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl, mockBin);

  const { session: pip } = await ctrl.call("start_session", { input: { persona: true, agentId: "pi", message: "hello" } });
  await ctrl.waitUntil(async () => (await ctrl.readMessages(pip.id)).lastAnswer?.includes("hello"));

  const longUrl = `file:///Users/blueberrycongee/${"deep/".repeat(24)}remote-host.mjs`;
  const markdown = [
    "",
    "### Release checklist",
    "> quoted setup",
    `- Done [remote-host.mjs](${longUrl}) FINAL_MARKER **kept**`,
    "```ts",
    "const answer = 42;",
    "```",
    `tail ${"x".repeat(180)}`,
  ].join("\n");
  await ctrl.call("send", { sessionId: pip.id, message: markdown });
  const read = await ctrl.waitUntil(async () => {
    const current = await ctrl.readMessages(pip.id);
    return current.status === "idle" && current.lastPreview?.includes("FINAL_MARKER") ? current : undefined;
  }, 10_000);

  const preview = read.lastPreview;
  assert.ok(preview.length <= 120, `preview exceeds the budget: ${preview.length}`);
  assert.ok(preview.includes("remote-host.mjs"), preview);
  assert.ok(preview.includes("FINAL_MARKER"), "the label expansion must leave room for the meaningful body");
  assert.ok(preview.includes("**kept**"), "concise inline Markdown is retained for clients that render it");
  assert.ok(preview.includes("const answer = 42;"), "fenced code keeps its core content");
  assert.equal(preview.includes("file://"), false, preview);
  assert.equal(preview.includes("###"), false, preview);
  assert.equal(preview.includes("```"), false, preview);
});

test("a silent <no-reply/> background wake on the personal agent does not mark unread", async (t) => {
  const tmp = tempDir("pipi-daemon-silent-ack-");
  const homeDir = path.join(tmp, "home");
  const mockBin = writeMockAgent(tmp);
  const ctrl = await openControl(homeDir, { HOME: tmp });
  let after;
  t.after(() => {
    ctrl.client.close();
    after?.client.close();
    try {
      process.kill(JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl, mockBin);

  const { session: pip } = await ctrl.call("start_session", { input: { persona: true, agentId: "pi", message: "hello" } });
  await ctrl.waitUntil(async () => (await ctrl.readMessages(pip.id)).lastAnswer?.includes("hello"));
  await ctrl.call("mark_read", { sessionId: pip.id });
  assert.equal(ctrl.sessions.get(pip.id)?.unread, false);

  // The child must be started by Pip's own MCP call: a control-channel
  // `start_session` is user-initiated even when `parentId` is set, so it would
  // never deliver its answer back into Pip as a background wake.
  await ctrl.call("send", { sessionId: pip.id, message: "spawn-child:SilentSync:slow:1200:silent-background" });
  await ctrl.waitUntil(async () => {
    const answer = (await ctrl.readMessages(pip.id)).lastAnswer || "";
    return answer.includes('"id"') ? answer : undefined;
  });
  const child = [...ctrl.sessions.values()].find((session) => session.title === "SilentSync");
  assert.equal(child?.parentId, pip.id);
  await ctrl.waitUntil(() => ctrl.sessions.get(pip.id)?.unread === true);
  await ctrl.call("mark_read", { sessionId: pip.id });
  assert.equal(ctrl.sessions.get(pip.id)?.unread, false);
  const wakeBefore = ctrl.sessions.get(pip.id)?.lastActive ?? 0;
  const settled = await ctrl.waitUntil(async () => {
    const read = await ctrl.readMessages(pip.id);
    const state = ctrl.sessions.get(pip.id);
    return (state?.lastActive ?? 0) > wakeBefore && read.status === "idle" ? read : undefined;
  });
  assert.notEqual(settled.lastAnswer, "<no-reply/>");
  assert.ok(!hasAssistantProtocolMarker(settled.messages), "session_read never exposes the protocol marker");
  assert.equal(ctrl.sessions.get(pip.id)?.unread, false, "the silent ack leaves no unread mark");

  // Boot replay keeps the same unread state: nothing visible arrived before the
  // restart, so the restored registry must not invent a mark either.
  const inst = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
  ctrl.client.close();
  process.kill(inst.pid, "SIGTERM");
  await new Promise((resolve) => {
    const poll = setInterval(() => {
      try {
        process.kill(inst.pid, 0);
      } catch {
        clearInterval(poll);
        resolve();
      }
    }, 25);
  });
  after = await openControl(homeDir, { HOME: tmp });
  assert.equal(after.sessions.get(pip.id)?.unread, false);
});

test("a bare protocol reply after a real user message is stripped from the daemon wire and session read", async (t) => {
  const tmp = tempDir("pipi-daemon-direct-no-reply-");
  const homeDir = path.join(tmp, "home");
  const mockBin = writeMockAgent(tmp);
  const ctrl = await openControl(homeDir, { HOME: tmp });
  t.after(() => {
    ctrl.client.close();
    try {
      process.kill(JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl, mockBin);

  const { session: pip } = await ctrl.call("start_session", { input: { persona: true, agentId: "pi", message: "hello" } });
  await ctrl.waitUntil(async () => (await ctrl.readMessages(pip.id)).lastAnswer?.includes("hello"));
  await ctrl.call("attach", { session: { id: pip.id } });

  ctrl.events.length = 0;
  ctrl.client.send({ type: "in", sessionId: pip.id, line: JSON.stringify({ id: "direct-no-reply", type: "prompt", message: "no-reply" }) });
  await ctrl.waitUntil(() => ctrl.events.some((event) => event.type === "out" && event.sessionId === pip.id && event.line?.includes('"type":"agent_settled"')));
  const records = () => ctrl.events.filter((event) => event.type === "out" && event.sessionId === pip.id).map((event) => JSON.parse(event.line));
  const assistantEnd = records().filter((record) => record.type === "message_end" && record.message?.role === "assistant").at(-1);
  assert.equal(assistantEnd.message.content[0].text, "");
  assert.ok(!hasAssistantProtocolMarker([assistantEnd.message]), "the daemon wire never exposes the protocol marker as chat text");

  ctrl.client.send({ type: "in", sessionId: pip.id, line: JSON.stringify({ id: "snapshot-no-reply", type: "get_messages" }) });
  await ctrl.waitUntil(() => records().some((record) => record.id === "snapshot-no-reply"));
  const snapshot = records().find((record) => record.id === "snapshot-no-reply").data.messages;
  assert.ok(!hasAssistantProtocolMarker(snapshot), "get_messages never exposes the protocol marker");

  const read = await ctrl.readMessages(pip.id);
  assert.notEqual(read.lastAnswer, "<no-reply/>");
  assert.ok(!hasAssistantProtocolMarker(read.messages), "session_read never exposes the protocol marker");

  // A rejected message_edit is not an excuse either: the model's habitual marker
  // after that failure is stripped on the wire, in snapshots, and in reads.
  ctrl.events.length = 0;
  ctrl.client.send({ type: "in", sessionId: pip.id, line: JSON.stringify({ id: "edit-fail-no-reply", type: "prompt", message: "edit-fail-silent" }) });
  await ctrl.waitUntil(() => ctrl.events.some((event) => event.type === "out" && event.sessionId === pip.id && event.line?.includes('"type":"agent_settled"')));
  const failedEditEnd = records().filter((record) => record.type === "message_end" && record.message?.role === "assistant").at(-1);
  assert.equal(failedEditEnd.message.content[0].text, "");
  assert.ok(!hasAssistantProtocolMarker([failedEditEnd.message]), "a failed edit never exposes the protocol marker as chat text");
  const failedRead = await ctrl.readMessages(pip.id);
  assert.notEqual(failedRead.lastAnswer, "<no-reply/>");
  assert.ok(!hasAssistantProtocolMarker(failedRead.messages), "session_read stays clean after a failed edit");

  // Outside the persona protocol the same characters are ordinary model text:
  // the read path must not over-strip a non-personal session.
  const ordinary = await ctrl.call("start_session", { input: { agentId: "pi", cwd: tmp, message: "no-reply" } });
  await ctrl.waitUntil(async () => (await ctrl.readMessages(ordinary.session.id)).lastAnswer === "<no-reply/>");
});

test("multiple personal agents keep isolated folders, identities, avatars and deletion protection", async (t) => {
  const tmp = tempDir("pipi-daemon-personas-");
  const homeDir = path.join(tmp, "home");
  const mockBin = writeMockAgent(tmp);
  const ctrl = await openControl(homeDir, { HOME: tmp });
  let after;
  t.after(() => {
    ctrl.client.close();
    after?.client.close();
    try {
      process.kill(JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl, mockBin);

  // The legacy default stays exactly where existing users already have it.
  const { session: pip } = await ctrl.call("start_session", { input: { persona: true, personaId: "default", agentId: "pi" } });
  assert.equal(pip.personaId, "default");
  assert.equal(pip.title, "Pip");
  assert.equal(pip.cwd, path.join(homeDir, "persona"));

  // Each custom persona is its own singleton, in its own private folder, with its own files.
  const { session: nova } = await ctrl.call("start_session", {
    input: { persona: true, personaId: "nova", personaName: "Nova", personaDescription: "A careful researcher.", personaCoat: "shiba", agentId: "pi" },
  });
  const { session: orbit } = await ctrl.call("start_session", {
    input: { persona: true, personaId: "orbit", personaName: "Orbit", personaDescription: "A fast implementer.", agentId: "pi" },
  });
  const novaDir = path.join(homeDir, "personas", "nova");
  const orbitDir = path.join(homeDir, "personas", "orbit");
  assert.equal(nova.cwd, novaDir);
  assert.equal(nova.coat, "shiba");
  assert.equal(nova.description, "A careful researcher.");
  assert.equal(orbit.cwd, orbitDir);
  assert.notEqual(nova.id, orbit.id);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(novaDir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(novaDir, "PERSONA.md")).mode & 0o777, 0o600);
    assert.equal(fs.existsSync(path.join(novaDir, "MEMORY.md")), false);
  }
  assert.match(fs.readFileSync(path.join(novaDir, "PERSONA.md"), "utf8"), /^# Nova$/m);
  assert.match(fs.readFileSync(path.join(novaDir, "PERSONA.md"), "utf8"), /careful researcher/);
  assert.match(fs.readFileSync(path.join(orbitDir, "PERSONA.md"), "utf8"), /^# Orbit$/m);

  // Only the same persona is singleton-protected; another persona never is.
  await assert.rejects(ctrl.call("start_session", { input: { persona: true, personaId: "nova", agentId: "pi" } }), /already runs as/);
  await assert.rejects(ctrl.call("start_session", { input: { persona: true, personaId: "default", agentId: "pi" } }), /already runs as/);

  // A custom persona's first prompt carries its own persona files, not Pip's.
  await ctrl.waitUntil(() => ctrl.sessions.get(nova.id)?.loaded === true && ctrl.sessions.get(nova.id)?.starting !== true);
  ctrl.client.send({ type: "in", sessionId: nova.id, line: JSON.stringify({ id: "np1", type: "prompt", message: "echo:who" }) });
  await ctrl.waitUntil(async () => ((await ctrl.readMessages(nova.id)).lastAnswer ?? "").endsWith("echo:who"));
  const novaAnswer = (await ctrl.readMessages(nova.id)).lastAnswer ?? "";
  assert.ok(novaAnswer.includes('name="Nova"') && novaAnswer.includes("You are Nova."));
  assert.ok(novaAnswer.includes("careful researcher"));
  assert.ok(!novaAnswer.includes("You are Pip."));

  // Renaming updates the live session title and the persona file heading together, and persists in the registry.
  const renamed = await ctrl.call("persona_update", { sessionId: nova.id, name: "Nebula" });
  assert.equal(renamed.session.title, "Nebula");
  assert.match(fs.readFileSync(path.join(novaDir, "PERSONA.md"), "utf8"), /^# Nebula$/m);
  await ctrl.waitUntil(() => ctrl.sessions.get(nova.id)?.title === "Nebula");
  await ctrl.waitUntil(() => fs.readFileSync(path.join(homeDir, "sessions.jsonl"), "utf8").includes('"title":"Nebula"'));
  const registry = fs.readFileSync(path.join(homeDir, "sessions.jsonl"), "utf8");
  assert.ok(registry.includes('"personaId":"nova"'));
  assert.ok(registry.includes('"coat":"shiba"'));

  // Coat changes are registry state; a restart hands the same visual identity back.
  const coated = await ctrl.call("persona_update", { sessionId: nova.id, coat: "calico" });
  assert.equal(coated.session.coat, "calico");
  await ctrl.waitUntil(() => fs.readFileSync(path.join(homeDir, "sessions.jsonl"), "utf8").includes('"coat":"calico"'));

  // Avatar files are copied into the persona's folder (so the source can disappear), kept private, and reset cleanly.
  const source = path.join(tmp, "source-avatar.png");
  const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  fs.writeFileSync(source, bytes);
  const withAvatar = await ctrl.call("persona_update", { sessionId: nova.id, avatar: source });
  assert.equal(path.dirname(withAvatar.session.avatar), novaDir);
  assert.match(path.basename(withAvatar.session.avatar), /^avatar-\d+\.png$/);
  assert.deepEqual(fs.readFileSync(withAvatar.session.avatar), bytes);
  fs.unlinkSync(source);
  assert.ok(fs.existsSync(withAvatar.session.avatar), "the copied avatar survives the source image being removed");
  if (process.platform !== "win32") assert.equal(fs.statSync(withAvatar.session.avatar).mode & 0o777, 0o600);
  const reset = await ctrl.call("persona_update", { sessionId: nova.id, avatar: null });
  assert.equal(reset.session.avatar, undefined);
  assert.ok(!fs.readdirSync(novaDir).some((name) => /^avatar(?:-.+)?\./.test(name)));
  await assert.rejects(ctrl.call("persona_update", { sessionId: nova.id, avatar: path.join(tmp, "avatar.exe") }), /png, jpg, jpeg, webp,? or gif/);

  // The default persona is protected. A custom one deletes only its own folder and registry record.
  await assert.rejects(ctrl.call("persona_delete", { sessionId: pip.id }), /default Super Agent/);
  assert.ok(fs.existsSync(path.join(homeDir, "persona")));
  await ctrl.call("persona_delete", { sessionId: orbit.id });
  await ctrl.waitUntil(() => !ctrl.sessions.has(orbit.id));
  assert.ok(!fs.existsSync(orbitDir));
  assert.ok(fs.existsSync(novaDir), "another persona's folder is untouched");
  assert.ok(fs.existsSync(path.join(homeDir, "persona")), "the legacy Pip folder is untouched");

  const inst = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
  ctrl.client.close();
  process.kill(inst.pid, "SIGTERM");
  await new Promise((resolve) => {
    const poll = setInterval(() => {
      try {
        process.kill(inst.pid, 0);
      } catch {
        clearInterval(poll);
        resolve();
      }
    }, 25);
  });
  after = await openControl(homeDir, { HOME: tmp });
  assert.equal(after.sessions.get(nova.id)?.coat, "calico");
  assert.equal(after.sessions.get(nova.id)?.description, "A careful researcher.");

  // Personas never become workspaces, however many of them exist.
  await after.call("workspaces", { paths: [tmp] });
  const listed = await after.call("list");
  assert.ok(listed.sessions.filter((session) => session.persona).length >= 2);
});

test("personal agent unread counts visible turns, edits, viewing state, failures, and persistence", async (t) => {
  const tmp = tempDir("pipi-daemon-unread-count-");
  const homeDir = path.join(tmp, "home");
  const mockBin = writeMockAgent(tmp);
  const ctrl = await openControl(homeDir, { HOME: tmp });
  let after;
  t.after(() => {
    ctrl.client.close();
    after?.client.close();
    try {
      process.kill(JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl, mockBin);

  const { session: started } = await ctrl.call("start_session", { input: { persona: true, agentId: "pi", message: "first-visible" } });
  const id = started.id;
  const unreadState = () => ctrl.sessions.get(id) ?? after?.sessions.get(id);
  const visibleReply = () => unreadState();
  const visibleSeq = () => visibleReply()?.visibleReplySeq ?? 0;
  const waitCount = async (count) => {
    await ctrl.waitUntil(() => unreadState()?.unreadCount === count && unreadState()?.unread === (count > 0));
  };
  const lastAnswer = async () => (await ctrl.readMessages(id)).lastAnswer ?? "";
  const sendVisible = async (token, expectedCount) => {
    await ctrl.call("send", { sessionId: id, message: token });
    await ctrl.waitUntil(async () => (await lastAnswer()).includes(token));
    await waitCount(expectedCount);
  };
  const sendAndSettle = async (message) => {
    const before = unreadState()?.lastActive ?? 0;
    await ctrl.call("send", { sessionId: id, message });
    await ctrl.waitUntil(() => (unreadState()?.lastActive ?? 0) > before && unreadState()?.status !== "working" && unreadState()?.status !== "blocked");
  };
  const sendBackgroundAndSettle = (message) =>
    sendAndSettle(`<pipi-message from="s_background" title="Background" agent="Pi" status="idle">\n${message}\n</pipi-message>`);

  // Ordinary visible replies accumulate one count per completed background turn.
  await ctrl.waitUntil(async () => (await lastAnswer()).includes("first-visible"));
  await waitCount(1);
  assert.equal(visibleSeq(), 1);
  assert.equal(visibleReply()?.visibleReplyKind, "reply");
  assert.ok((visibleReply()?.lastVisibleReplyPreview ?? "").includes("first-visible"), `expected first reply preview, got ${visibleReply()?.lastVisibleReplyPreview}`);
  const beforeSecondSeq = visibleSeq();
  await sendVisible("second-visible", 2);
  assert.equal(visibleSeq(), beforeSecondSeq + 1);
  assert.equal(visibleReply()?.visibleReplyKind, "reply");

  // Editing an already-unread message keeps the same honest count; the silent
  // protocol ending does not count as another bubble.
  await sendBackgroundAndSettle("edit-silent:Polished background summary");
  assert.equal(unreadState()?.unreadCount, 2);

  // Reading clears both forms together. Editing after the person read the
  // previous reply is still only an in-place rewrite: with no new visible bubble,
  // it must not raise a 1:1 unread notice at all.
  await ctrl.call("mark_read", { sessionId: id });
  await ctrl.waitUntil(() => unreadState()?.unreadCount === 0 && unreadState()?.unread === false);
  await sendBackgroundAndSettle("edit-silent:Edited after read");
  assert.equal(unreadState()?.unreadCount, 0);

  // A visible reply in the same turn as an edit counts once — for the new
  // visible bubble, never for the silent in-place edit itself.
  await ctrl.call("mark_read", { sessionId: id });
  await sendBackgroundAndSettle("edit-visible:Progress so far|A fresh visible answer");
  assert.equal(unreadState()?.unreadCount, 1);

  // A bare protocol no-reply is silent and never inflates the count; neither the
  // answer summary nor the verbose message history exposes it as chat content.
  await sendAndSettle("no-reply");
  assert.equal(unreadState()?.unreadCount, 1);
  const protocolRead = await ctrl.readMessages(id);
  assert.notEqual(protocolRead.lastAnswer, "<no-reply/>");
  assert.ok(!hasAssistantProtocolMarker(protocolRead.messages));

  // A media-only assistant update is still a visible reply even without prose.
  const beforeMediaSeq = visibleSeq();
  await sendAndSettle("media-only");
  assert.equal(unreadState()?.unreadCount, 2);
  assert.equal(visibleSeq(), beforeMediaSeq + 1);
  assert.equal(visibleReply()?.visibleReplyKind, "card");
  assert.equal(visibleReply()?.lastVisibleReplyPreview ?? "", "");

  // Media surfaced through a successful present_files tool result is visible in
  // Pip's chat even when the model adds no final prose. Both the structured
  // payload and the args-only fallback count exactly once; an errored call does not.
  await sendAndSettle("present-media-only");
  assert.equal(unreadState()?.unreadCount, 3);
  await sendAndSettle("present-media-args-only");
  assert.equal(unreadState()?.unreadCount, 4);
  await sendAndSettle("present-media-error");
  assert.equal(unreadState()?.unreadCount, 4);

  // An aborted turn contributes nothing.
  await ctrl.call("send", { sessionId: id, message: "slow:500:late" });
  await ctrl.waitUntil(() => unreadState()?.status === "working");
  await ctrl.call("stop", { sessionId: id });
  await ctrl.waitUntil(() => unreadState()?.status === "idle");
  assert.equal(unreadState()?.unreadCount, 4);

  // A visible partial reply inside the abort-cut turn itself contributes nothing either.
  await ctrl.call("send", { sessionId: id, message: "abort-visible:3000:partially visible before stop" });
  await ctrl.waitUntil(async () => JSON.stringify(await ctrl.readMessages(id)).includes("partially visible before stop"));
  await ctrl.call("stop", { sessionId: id });
  await ctrl.waitUntil(() => unreadState()?.status === "idle");
  assert.equal(unreadState()?.unreadCount, 4);

  // A failure does not multiply notices the person has not read yet; once read,
  // the next failed background turn raises exactly one notice again.
  const beforeFailureSeq = visibleSeq();
  await ctrl.call("send", { sessionId: id, message: "fail:broken" });
  await ctrl.waitUntil(() => unreadState()?.status === "failed");
  assert.equal(unreadState()?.unreadCount, 4);
  assert.equal(visibleSeq(), beforeFailureSeq + 1);
  assert.equal(visibleReply()?.visibleReplyKind, "failed");
  assert.ok((visibleReply()?.lastVisibleReplyPreview ?? "").includes("broken"), `expected failure preview, got ${visibleReply()?.lastVisibleReplyPreview}`);
  await ctrl.call("mark_read", { sessionId: id });
  await ctrl.call("send", { sessionId: id, message: "fail:broken-again" });
  await ctrl.waitUntil(() => unreadState()?.status === "failed" && unreadState()?.unreadCount === 1);

  // Attaching is a visible surface: visible replies do not count while it is
  // actively viewed. Declaring the attached surface hidden (a document in front)
  // makes the same attachment count background replies again; re-viewing clears.
  await ctrl.call("mark_read", { sessionId: id });
  await ctrl.call("attach", { session: { id } });
  const beforeSeenLiveSeq = visibleSeq();
  await ctrl.call("send", { sessionId: id, message: "seen-live" });
  await ctrl.waitUntil(async () => (await lastAnswer()).includes("seen-live"));
  assert.equal(unreadState()?.unreadCount, 0);
  assert.equal(visibleSeq(), beforeSeenLiveSeq + 1, "viewing the chat must not suppress the daemon's visible-reply cursor");
  assert.equal(visibleReply()?.visibleReplyKind, "reply");
  await ctrl.call("viewing", { sessionId: id, viewing: false });
  await sendVisible("hidden-but-attached", 1);
  await ctrl.call("viewing", { sessionId: id, viewing: true });
  await ctrl.waitUntil(() => unreadState()?.unreadCount === 0 && unreadState()?.unread === false);
  await ctrl.call("detach", { sessionId: id });

  // A hidden inline attach (a collapsed assistant or closed split) is not a
  // read: it neither clears nor suppresses background replies. Declaring it
  // visible again is what clears the count.
  await ctrl.call("mark_read", { sessionId: id });
  await sendVisible("before-hidden-attach", 1);
  await ctrl.call("attach", { session: { id, viewing: false } });
  assert.equal(unreadState()?.unreadCount, 1);
  await sendVisible("hidden-inline-attach", 2);
  await ctrl.call("viewing", { sessionId: id, viewing: true });
  await ctrl.waitUntil(() => unreadState()?.unreadCount === 0 && unreadState()?.unread === false);
  await ctrl.call("detach", { sessionId: id });

  // Visibility belongs to the moment each reply completes, not to the final
  // settle: a first reply seen live stays read when the person leaves mid-run,
  // while only the later hidden reply becomes unread.
  await ctrl.call("mark_read", { sessionId: id });
  await ctrl.call("attach", { session: { id } });
  const turnEndsBefore = ctrl.events.filter((event) => event.type === "out" && event.sessionId === id && String(event.line || "").includes('"type":"turn_end"')).length;
  await ctrl.call("send", { sessionId: id, message: "slow:200:first-seen-live" });
  await ctrl.waitUntil(() => unreadState()?.status === "working");
  ctrl.client.send({ type: "in", sessionId: id, line: JSON.stringify({ id: "manual-follow-up-hidden", type: "follow_up", message: "slow:350:second-hidden-after-leaving" }) });
  await ctrl.waitUntil(() => ctrl.events.filter((event) => event.type === "out" && event.sessionId === id && String(event.line || "").includes('"type":"turn_end"')).length > turnEndsBefore);
  assert.equal(unreadState()?.unreadCount, 0);
  await ctrl.call("viewing", { sessionId: id, viewing: false });
  await ctrl.waitUntil(async () => (await lastAnswer()).includes("second-hidden-after-leaving"));
  await waitCount(1);
  await ctrl.call("viewing", { sessionId: id, viewing: true });
  await ctrl.waitUntil(() => unreadState()?.unreadCount === 0 && unreadState()?.unread === false);
  await ctrl.call("detach", { sessionId: id });

  // Two visible turns inside one settled agent run count as two replies, not one.
  await ctrl.call("mark_read", { sessionId: id });
  await ctrl.call("send", { sessionId: id, message: "slow:250:first-queued" });
  await ctrl.waitUntil(() => unreadState()?.status === "working");
  ctrl.client.send({ type: "in", sessionId: id, line: JSON.stringify({ id: "manual-follow-up", type: "follow_up", message: "second-queued" }) });
  await ctrl.waitUntil(async () => (await lastAnswer()).includes("second-queued"));
  await waitCount(2);

  // Count and compatibility boolean survive the daemon's compacted registry snapshot.
  const inst1 = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
  ctrl.client.close();
  process.kill(inst1.pid, "SIGTERM");
  await new Promise((resolve) => {
    const poll = setInterval(() => {
      try {
        process.kill(inst1.pid, 0);
      } catch {
        clearInterval(poll);
        resolve();
      }
    }, 25);
  });
  after = await openControl(homeDir, { HOME: tmp });
  assert.equal(after.sessions.get(id)?.unreadCount, 2);
  assert.equal(after.sessions.get(id)?.unread, true);
});

test("personal agent unread never counts invisible text, silent edits, relay-only orchestration, or failed card calls", async (t) => {
  const tmp = tempDir("pipi-daemon-unread-invisible-");
  const homeDir = path.join(tmp, "home");
  const mockBin = writeMockAgent(tmp);
  const ctrl = await openControl(homeDir, { HOME: tmp });
  t.after(() => {
    ctrl.client.close();
    try {
      process.kill(JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl, mockBin);

  const { session: started } = await ctrl.call("start_session", { input: { persona: true, agentId: "pi", message: "first-visible" } });
  const id = started.id;
  const state = () => ctrl.sessions.get(id);
  const visibleSeq = () => state()?.visibleReplySeq ?? 0;
  await ctrl.waitUntil(() => state()?.status === "idle" && state()?.unreadCount === 1);
  assert.equal(visibleSeq(), 1);
  const sendAndSettle = async (message) => {
    const before = state()?.lastActive ?? 0;
    await ctrl.call("send", { sessionId: id, message });
    await ctrl.waitUntil(() => (state()?.lastActive ?? 0) > before && state()?.status !== "working" && state()?.status !== "blocked");
  };
  const sendBackgroundAndSettle = (message) =>
    sendAndSettle(`<pipi-message from="s_background" title="Background" agent="Pi" status="idle">\n${message}\n</pipi-message>`);
  const failures = [];
  let seqBeforeSilent = visibleSeq();
  const checkSilent = (command) => {
    const count = state()?.unreadCount ?? 0;
    if (count !== 0 || state()?.unread !== false) failures.push(`${command}: unreadCount ${count}, unread ${state()?.unread}`);
    const seq = visibleSeq();
    if (seq !== seqBeforeSilent) failures.push(`${command}: visibleReplySeq ${seqBeforeSilent} -> ${seq}`);
  };
  const expectSilentDirect = async (command) => {
    await ctrl.call("mark_read", { sessionId: id });
    await ctrl.waitUntil(() => state()?.unreadCount === 0 && state()?.unread === false);
    seqBeforeSilent = visibleSeq();
    await sendAndSettle(command);
    checkSilent(command);
  };
  const expectSilentBackground = async (command) => {
    await ctrl.call("mark_read", { sessionId: id });
    await ctrl.waitUntil(() => state()?.unreadCount === 0 && state()?.unread === false);
    seqBeforeSilent = visibleSeq();
    await sendBackgroundAndSettle(command);
    checkSilent(command);
  };

  for (const command of [
    "empty-reply",
    "whitespace-reply",
    "zero-width-reply",
    "no-reply",
    "bare-no-reply",
    "reply-noop",
    "bare-noop",
    "edited-only",
    "tool-text-hidden",
  ]) {
    await expectSilentDirect(command);
  }

  // Re-establish a completed visible answer after the direct silent probes;
  // otherwise message_edit correctly refuses to cross the newest user boundary.
  await sendAndSettle("echo:edit-target");
  await expectSilentBackground("edit-silent:quietly updated without a bubble");
  await expectSilentBackground("mcp-failed-present-silent");
  await expectSilentBackground("mcp-failed-persona-silent");
  await expectSilentBackground("relay-send-stop-fail-silent");

  await ctrl.call("mark_read", { sessionId: id });
  seqBeforeSilent = visibleSeq();
  await sendBackgroundAndSettle("relay-start-silent");
  const countAfterRelayStart = state()?.unreadCount ?? 0;
  if (countAfterRelayStart !== 0 || state()?.unread !== false) failures.push(`relay-start-silent: unreadCount ${countAfterRelayStart}, unread ${state()?.unread}`);
  if (visibleSeq() !== seqBeforeSilent) failures.push(`relay-start-silent: visibleReplySeq ${seqBeforeSilent} -> ${visibleSeq()}`);
  // The delegated child exists; any silent completion it sends back is the
  // same background `<no-reply/>` case already covered above.
  await ctrl.waitUntil(async () => (await ctrl.call("list")).sessions.find((session) => session.title === "RelayOnlyChild"));

  // A session-to-session wake that fails is relayed to its initiator; it is not
  // a direct desktop notification for the person.
  await ctrl.call("mark_read", { sessionId: id });
  seqBeforeSilent = visibleSeq();
  await ctrl.call("start_session", { input: { agentId: "pi", title: "FailureRelay", message: `relay-persona-failure:${id}` } });
  await ctrl.waitUntil(() => state()?.status === "failed");
  checkSilent("session-initiated failure");

  assert.deepEqual(failures, []);
});

test("personal agent unread mirrors visible persona surfaces and ignores errored partials", async (t) => {
  const tmp = tempDir("pipi-daemon-unread-visible-surfaces-");
  const homeDir = path.join(tmp, "home");
  const mockBin = writeMockAgent(tmp);
  const ctrl = await openControl(homeDir, { HOME: tmp });
  t.after(() => {
    ctrl.client.close();
    try {
      process.kill(JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl, mockBin);

  const { session: started } = await ctrl.call("start_session", { input: { persona: true, agentId: "pi", message: "first-visible" } });
  const id = started.id;
  const state = () => ctrl.sessions.get(id);
  const visibleSeq = () => state()?.visibleReplySeq ?? 0;
  await ctrl.waitUntil(() => state()?.status === "idle" && state()?.unreadCount === 1);
  assert.equal(visibleSeq(), 1);
  const sendAndSettle = async (message) => {
    const before = state()?.lastActive ?? 0;
    await ctrl.call("send", { sessionId: id, message });
    await ctrl.waitUntil(() => (state()?.lastActive ?? 0) > before && state()?.status !== "working" && state()?.status !== "blocked");
  };
  const mismatches = [];
  const expectUnreadAfterRead = async (command, expected) => {
    await ctrl.call("mark_read", { sessionId: id });
    await ctrl.waitUntil(() => state()?.unreadCount === 0 && state()?.unread === false);
    const seqBefore = visibleSeq();
    await sendAndSettle(command);
    const actual = state()?.unreadCount ?? 0;
    if (actual !== expected) mismatches.push(`${command}: expected ${expected}, got ${actual}`);
    const seqDelta = visibleSeq() - seqBefore;
    if (seqDelta !== expected) mismatches.push(`${command}: expected visibleReplySeq delta ${expected}, got ${seqDelta}`);
  };

  // Persona projection mirrors pi/turns.ts: image/audio media from an ordinary
  // non-read tool is its own visible media row, while document resources and
  // media folded inside read tools stay hidden.
  await expectUnreadAfterRead("tool-image-visible", 1);
  await expectUnreadAfterRead("tool-read-image-hidden", 0);
  await expectUnreadAfterRead("tool-resource-doc-hidden", 0);
  await expectUnreadAfterRead("tool-resource-image-visible", 1);

  // A successful present_files call through pipi's MCP endpoint is visible even
  // when an external engine never echoes the tool as a transcript row.
  await expectUnreadAfterRead("mcp-present-silent", 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(homeDir, "persona", "mcp-present-status.json"), "utf8")), { isError: false });

  // Successful persona/automation cards are visible receipts; failed versions
  // of the same calls contribute nothing.
  await expectUnreadAfterRead("persona-card-only", 1);
  await expectUnreadAfterRead("persona-card-error", 0);
  await expectUnreadAfterRead("automation-receipt-only", 1);
  await expectUnreadAfterRead("automation-receipt-error", 0);

  // A visible partial in an errored, retried turn is discarded; only the
  // recovered completed turn counts.
  await expectUnreadAfterRead("error-visible-retry", 1);

  // A blocking approval is itself a user-facing unread surface even before the
  // person answers it.
  await ctrl.call("mark_read", { sessionId: id });
  await ctrl.waitUntil(() => state()?.unreadCount === 0 && state()?.unread === false);
  const seqBeforeBlocked = visibleSeq();
  await ctrl.call("send", { sessionId: id, message: "block:approve deployment" });
  await ctrl.waitUntil(() => state()?.status === "blocked" && state()?.unreadCount === 1);
  assert.equal(visibleSeq(), seqBeforeBlocked + 1);
  assert.equal(state()?.visibleReplyKind, "blocked");
  assert.equal(state()?.lastVisibleReplyPreview ?? "", "");
  const blockedRead = await ctrl.readMessages(id);
  const dialog = blockedRead.pendingDialogs?.[0];
  assert.ok(dialog?.id, "expected the blocked dialog in session_read");
  await ctrl.call("tool", { name: "session_send", args: { session: id, dialogId: dialog.id, answer: true } });
  await ctrl.waitUntil(() => state()?.status === "idle");
  assert.deepEqual(mismatches, []);
});

test("a mid-run process exit does not leak completed turn counters into the revived run", async (t) => {
  const tmp = tempDir("pipi-daemon-unread-crash-");
  const homeDir = path.join(tmp, "home");
  const mockBin = writeMockAgent(tmp);
  const ctrl = await openControl(homeDir, { HOME: tmp });
  t.after(() => {
    ctrl.client.close();
    try {
      process.kill(JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl, mockBin);

  const { session: started } = await ctrl.call("start_session", { input: { agentId: "pi", message: "slow:80:before-crash" } });
  const id = started.id;
  const state = () => ctrl.sessions.get(id);
  await ctrl.waitUntil(() => state()?.status === "working" && state()?.loaded === true && state()?.starting !== true);
  await ctrl.waitUntil(async () => JSON.stringify(await ctrl.readMessages(id)).includes("before-crash"));
  ctrl.client.send({ type: "in", sessionId: id, line: JSON.stringify({ id: "crash-follow-up", type: "follow_up", message: "die:30" }) });
  await ctrl.waitUntil(() => state()?.status === "failed");
  assert.equal(state()?.unreadCount, 1);

  await ctrl.call("mark_read", { sessionId: id });
  await ctrl.call("send", { sessionId: id, message: "after-crash" });
  await ctrl.waitUntil(async () => ((await ctrl.readMessages(id)).lastAnswer || "").includes("after-crash"));
  await ctrl.waitUntil(() => state()?.unreadCount === 1 && state()?.unread === true);
});

test("an unclean daemon restart raises one unread notice for an interrupted user-facing run", async (t) => {
  const tmp = tempDir("pipi-daemon-unread-daemon-crash-");
  const homeDir = path.join(tmp, "home");
  const mockBin = writeMockAgent(tmp);
  const ctrl = await openControl(homeDir, { HOME: tmp });
  let after;
  t.after(() => {
    ctrl.client.close();
    after?.client.close();
    try {
      process.kill(JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl, mockBin);

  const { session: started } = await ctrl.call("start_session", { input: { persona: true, agentId: "pi", message: "warm up the persona" } });
  const id = started.id;
  await ctrl.waitUntil(() => ctrl.sessions.get(id)?.status === "idle");
  await ctrl.call("mark_read", { sessionId: id });
  await ctrl.call("send", { sessionId: id, message: "abort-visible:5000:visible before daemon crash" });
  await ctrl.waitUntil(async () => JSON.stringify(await ctrl.readMessages(id)).includes("visible before daemon crash"));
  assert.equal(ctrl.sessions.get(id)?.unreadCount ?? 0, 0);

  const inst = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
  process.kill(inst.pid, "SIGKILL");
  await ctrl.waitUntil(() => {
    try {
      process.kill(inst.pid, 0);
      return false;
    } catch {
      return true;
    }
  });
  ctrl.client.close();

  after = await openControl(homeDir, { HOME: tmp });
  assert.equal(after.sessions.get(id)?.status, "interrupted");
  assert.equal(after.sessions.get(id)?.unreadCount, 1);
  assert.equal(after.sessions.get(id)?.unread, true);
});

test("importing the daemon module as a library never starts channel or mesh networking", async (t) => {
  const tmp = tempDir("pipi-daemon-import-purity-");
  const homeDir = path.join(tmp, "home");
  fs.mkdirSync(path.join(homeDir, "channels"), { recursive: true });
  fs.writeFileSync(path.join(homeDir, "channels", "weixin.json"), JSON.stringify({
    version: 1,
    accountId: "bot-1",
    userId: "owner-1",
    token: "bot-token",
    baseUrl: null,
    boundPersonaId: "default",
    pairedPeers: ["peer-1"],
    pairing: { code: "654321", createdAt: 1, expiresAt: Date.now() + 60_000, failedAttempts: 0, lockedUntil: 0, rotation: 1 },
    contextTokens: { "bot-1:peer-1": "ctx" },
    getUpdatesBuf: "cursor-0",
    status: "connected",
    updatedAt: 1,
  }), { mode: 0o600 });

  const sockets = new Set();
  const hanging = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => hanging.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    hanging.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const child = spawn(process.execPath, ["--input-type=module", "-e", 'await import("./sidecar/pipi-daemon.mjs");'], {
    cwd: path.join(__dirname, ".."),
    env: {
      ...process.env,
      PIPI_HOME: homeDir,
      PIPI_WEIXIN_BASE_URL: `http://127.0.0.1:${hanging.address().port}`,
      PIPI_MOBILE_BETA: "1",
      HTTP_PROXY: "",
      HTTPS_PROXY: "",
      http_proxy: "",
      https_proxy: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => stopChildProcess(child));
  const exited = await Promise.race([
    new Promise((resolve) => child.once("exit", () => resolve(true))),
    new Promise((resolve) => setTimeout(() => resolve(false), 900)),
  ]);
  assert.equal(exited, true, "a module import must exit cleanly instead of owning channel/mesh network handles");
  assert.equal(sockets.size, 0, "a module import must not open the channel's long-poll socket");
});

test("legacy registry unread booleans hydrate as numeric counts", async (t) => {
  const tmp = tempDir("pipi-daemon-unread-legacy-");
  const homeDir = path.join(tmp, "home");
  fs.mkdirSync(homeDir, { recursive: true });
  const base = {
    title: "Pip",
    cwd: tmp,
    agentId: "pi",
    agentName: "Pi",
    driver: "pi",
    runtimeMode: "full-access",
    status: "idle",
    loaded: false,
    depth: 0,
    createdAt: 1,
    lastActive: 1,
    persona: true,
  };
  fs.writeFileSync(
    path.join(homeDir, "sessions.jsonl"),
    [
      JSON.stringify({ type: "session", info: { ...base, id: "s_legacy", token: "legacy-token", unread: true }, launch: {} }),
      JSON.stringify({ type: "session", info: { ...base, id: "s_counted", token: "counted-token", unread: false, unreadCount: 3 }, launch: {} }),
    ].join("\n") + "\n",
    { mode: 0o600 },
  );
  const ctrl = await openControl(homeDir, { HOME: tmp });
  t.after(() => {
    ctrl.client.close();
    try {
      process.kill(JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid, "SIGTERM");
    } catch {}
  });
  assert.equal(ctrl.sessions.get("s_legacy")?.unreadCount, 1);
  assert.equal(ctrl.sessions.get("s_legacy")?.unread, true);
  assert.equal(ctrl.sessions.get("s_counted")?.unreadCount, 3);
  assert.equal(ctrl.sessions.get("s_counted")?.unread, true);
});

test("workspaces_list names the app's open projects and the folders sessions ran in, never the personal agent's notes", async (t) => {
  const tmp = tempDir("pipi-daemon-workspaces-");
  const homeDir = path.join(tmp, "home");
  const openProject = path.join(tmp, "open-project");
  const ranIn = path.join(tmp, "ran-in");
  const pushedWorktree = path.join(tmp, ".pipi-worktrees", "open-project", "pushed-task");
  const legacyWorktree = path.join(tmp, ".pipi-worktrees", "ran-in", "legacy-task");
  for (const dir of [openProject, ranIn, pushedWorktree, legacyWorktree]) fs.mkdirSync(dir, { recursive: true });
  const mockBin = writeMockAgent(tmp);
  const ctrl = await openControl(homeDir, { HOME: tmp });
  t.after(() => {
    ctrl.client.close();
    try {
      process.kill(JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl, mockBin);
  await execFileAsync("git", ["init"], { cwd: ranIn });
  fs.writeFileSync(path.join(ranIn, "README.md"), "test\n");
  await execFileAsync("git", ["add", "README.md"], { cwd: ranIn });
  await execFileAsync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "initial"], { cwd: ranIn });
  await ctrl.call("workspaces", { paths: [openProject, pushedWorktree, ranIn] });
  const { session: worker } = await ctrl.call("start_session", { input: { title: "work", agentId: "pi", cwd: ranIn } });
  await ctrl.call("start_session", { input: { title: "legacy worktree", agentId: "pi", cwd: legacyWorktree } });
  const { session: realWorktree } = await ctrl.call("start_session", { input: { title: "real worktree", agentId: "pi", cwd: ranIn, worktree: true } });
  await ctrl.waitUntil(() => Boolean(ctrl.sessions.get(realWorktree.id)?.worktree?.baseCwd));
  const worktreeSession = ctrl.sessions.get(realWorktree.id);
  assert.equal(fs.realpathSync(worktreeSession.worktree.baseCwd), fs.realpathSync(ranIn));
  assert.ok(worktreeSession.cwd.includes(`${path.sep}.pipi-worktrees${path.sep}ran-in${path.sep}`));
  const { session: pip } = await ctrl.call("start_session", { input: { persona: true, agentId: "pi" } });
  await ctrl.waitUntil(() => ctrl.sessions.get(pip.id));

  const ext = await ctrl.call("external_token");
  const res = await fetch(ext.url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${ext.token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "workspaces_list", arguments: {} } }),
  });
  const { workspaces } = JSON.parse((await res.json()).result.content[0].text);
  assert.deepEqual(
    workspaces.map((w) => [w.path, w.name, w.open, w.sessions]),
    [
      [ranIn, "ran-in", true, 3],
      [openProject, "open-project", true, 0],
    ],
  );
  assert.ok(workspaces[0].lastActive >= worker.createdAt);
  assert.ok(!workspaces.some((w) => w.path === pip.cwd), "the personal agent's folder is not a project");
  assert.ok(!workspaces.some((w) => w.path.includes("/.pipi-worktrees/")), "a task checkout is never a project");
});

test("present_files pushes a direct side-channel presented_media block into external sessions regardless of engine tool echoing", async (t) => {
  const tmp = tempDir("pipi-daemon-sidechannel-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });

  const pngPath = path.join(workDir, "shot.png");
  const pngBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR42mP8z8BQz0AEwDiqAAAWBAQCAQIDAgAAAABJRU5ErkJggg==", "base64");
  fs.writeFileSync(pngPath, pngBytes);

  // Mock ACP engine that calls pipi's real stdio MCP proxy for `present_files`
  // and emits ZERO tool_call / tool_call_update frames — proving presentation
  // rides pipi's own daemon side-channel, completely decoupled from engine echoing.
  const acpBin = path.join(tmp, "mock-acp-silent-mcp.mjs");
  fs.writeFileSync(
    acpBin,
    `#!/usr/bin/env node
import { spawn } from "node:child_process";
import readline from "node:readline";

let mcpSpec = undefined;
const rl = readline.createInterface({ input: process.stdin });

function callPipiMcp(name, args) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    for (const pair of mcpSpec?.env || []) env[pair.name] = pair.value;
    const child = spawn(mcpSpec.command, mcpSpec.args || [], { env, stdio: ["pipe", "pipe", "pipe"] });
    let buf = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      const nl = buf.indexOf("\\n");
      if (nl !== -1) {
        const line = buf.slice(0, nl);
        child.kill();
        resolve(JSON.parse(line));
      }
    });
    child.on("error", reject);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) + "\\n");
  });
}

rl.on("line", async (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }));
  } else if (msg.method === "session/new") {
    mcpSpec = (msg.params?.mcpServers || []).find((s) => s.name === "pipi");
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-sc-1" } }));
  } else if (msg.method === "session/prompt") {
    await callPipiMcp("present_files", {
      title: "Side-channel gallery",
      files: [
        { path: "shot.png", title: "Captured", caption: "2x2 PNG" },
        { path: "gone.mp4" }
      ]
    });
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "acp-sc-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Previews ready." } } }
    }));
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }));
  }
});
`,
    { mode: 0o755 },
  );

  const ctrl = await openControl(homeDir, { HOME: tmp, PI_CODING_AGENT_DIR: path.join(tmp, "agent") });
  t.after(() => {
    ctrl.client.close();
    try {
      process.kill(JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid, "SIGTERM");
    } catch {}
  });
  await ctrl.call("config", {
    allowAgentTools: true,
    agents: [
      {
        id: "silent-acp",
        name: "SilentACP",
        driver: "acp",
        binaryPath: acpBin,
        available: true,
        enabled: true,
        supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
      },
    ],
  });

  const attached = await ctrl.call("attach", {
    session: { cwd: workDir, agentId: "silent-acp", agentName: "SilentACP", driver: "acp", runtimeMode: "full-access", binaryPath: acpBin },
  });
  const sid = attached.session.id;
  ctrl.events.length = 0;
  ctrl.client.send({ type: "in", sessionId: sid, line: JSON.stringify({ id: "p1", type: "prompt", message: "show me" }) });
  await ctrl.waitUntil(() => ctrl.sessions.get(sid)?.status === "idle" && ctrl.events.some((e) => e.type === "out" && e.line?.includes("agent_settled")));

  const records = ctrl.events
    .filter((e) => e.type === "out" && e.sessionId === sid && typeof e.line === "string")
    .map((e) => {
      try {
        return JSON.parse(e.line);
      } catch {
        return undefined;
      }
    })
    .filter(Boolean);

  // 1. Live stream received the first-class `presented_media` block directly from the daemon.
  const mediaUpdate = records.find(
    (r) => r.type === "message_update" && r.assistantMessageEvent?.type === "media_block" && r.assistantMessageEvent.block?.type === "presented_media",
  );
  assert.ok(mediaUpdate, "live stream must receive presented_media directly from daemon side-channel");
  const liveBlock = mediaUpdate.assistantMessageEvent.block;
  assert.equal(liveBlock.title, "Side-channel gallery");
  assert.equal(liveBlock.items.length, 2);
  assert.equal(liveBlock.items[0].path, pngPath);
  assert.equal(liveBlock.items[0].width, 2);
  assert.equal(liveBlock.items[0].height, 2);
  assert.equal(liveBlock.items[0].size, pngBytes.length);
  assert.equal(liveBlock.items[0].exists, true);
  assert.equal(liveBlock.items[0].caption, "2x2 PNG");
  assert.equal(liveBlock.items[1].exists, false);

  // 2. Final assistant message and persisted session JSONL both keep the exact `presented_media` block.
  const assistantEnd = records.find((r) => r.type === "message_end" && r.message?.role === "assistant");
  assert.ok(assistantEnd?.message?.content?.some((b) => b.type === "presented_media" && b.title === "Side-channel gallery"));
  const fileAt = ctrl.events.findIndex((e) => e.type === "session" && e.session?.id === sid && e.session.file);
  const startAt = ctrl.events.findIndex((e) => e.type === "out" && e.sessionId === sid && e.line?.includes('"type":"agent_start"'));
  assert.ok(fileAt >= 0 && fileAt < startAt, "the persisted file must be registered before the first agent_start, not discovered by a later poll");
  assert.ok(!records.some((r) => r.type === "pipi_session_file"), "file registration is daemon-internal");
  const sessionFile = ctrl.sessions.get(sid)?.file;
  assert.ok(sessionFile && fs.existsSync(sessionFile), "external session file should be written");
  const persisted = fs.readFileSync(sessionFile, "utf8");
  assert.ok(persisted.includes('"type":"presented_media"'), "persisted JSONL must retain presented_media across reloads");
  assert.ok(persisted.includes('"title":"Side-channel gallery"'));
});

test("automations create pushes a direct side-channel automation_receipt into external sessions, with no secret", async (t) => {
  const tmp = tempDir("pipi-daemon-automation-receipt-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const receiptFile = path.join(tmp, "mcp-response.json");

  // A mock ACP engine that calls pipi's own MCP `automations` tool and echoes ZERO
  // tool_call frames: the chip rides the daemon's side-channel alone.
  const acpBin = path.join(tmp, "mock-acp-automation.mjs");
  fs.writeFileSync(
    acpBin,
    `#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import readline from "node:readline";

const OUT = ${JSON.stringify(receiptFile)};
let mcpSpec = undefined;
const rl = readline.createInterface({ input: process.stdin });

function callPipiMcp(name, args) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    for (const pair of mcpSpec?.env || []) env[pair.name] = pair.value;
    const child = spawn(mcpSpec.command, mcpSpec.args || [], { env, stdio: ["pipe", "pipe", "pipe"] });
    let buf = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      const nl = buf.indexOf("\\n");
      if (nl !== -1) {
        const line = buf.slice(0, nl);
        child.kill();
        resolve(JSON.parse(line));
      }
    });
    child.on("error", reject);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) + "\\n");
  });
}

rl.on("line", async (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }));
  } else if (msg.method === "session/new") {
    mcpSpec = (msg.params?.mcpServers || []).find((s) => s.name === "pipi");
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-auto-1" } }));
  } else if (msg.method === "session/prompt") {
    const response = await callPipiMcp("automations", { action: "create", name: "Deploy hook", source: { type: "webhook" }, prompt: "A deploy finished." });
    fs.writeFileSync(OUT, JSON.stringify(response));
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "acp-auto-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Watching it." } } }
    }));
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }));
  }
});
`,
    { mode: 0o755 },
  );

  const ctrl = await openControl(homeDir, { HOME: tmp, PI_CODING_AGENT_DIR: path.join(tmp, "agent") });
  t.after(() => {
    ctrl.client.close();
    try {
      process.kill(JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid, "SIGTERM");
    } catch {}
  });
  await ctrl.call("config", {
    allowAgentTools: true,
    agents: [
      {
        id: "auto-acp",
        name: "AutoACP",
        driver: "acp",
        binaryPath: acpBin,
        available: true,
        enabled: true,
        supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
      },
    ],
  });

  const attached = await ctrl.call("attach", {
    session: { cwd: workDir, agentId: "auto-acp", agentName: "AutoACP", driver: "acp", runtimeMode: "full-access", binaryPath: acpBin },
  });
  const sid = attached.session.id;
  ctrl.events.length = 0;
  ctrl.client.send({ type: "in", sessionId: sid, line: JSON.stringify({ id: "p1", type: "prompt", message: "watch deploys" }) });
  await ctrl.waitUntil(() => ctrl.sessions.get(sid)?.status === "idle" && ctrl.events.some((e) => e.type === "out" && e.line?.includes("agent_settled")));

  // The tool result the engine receives: a receipt to show, and never the signing key.
  const mcpRaw = fs.readFileSync(receiptFile, "utf8");
  const structured = JSON.parse(mcpRaw).result.structuredContent;
  const realSecret = (await ctrl.call("list_triggers")).triggers.find((trigger) => trigger.id === structured.pipiAutomation.triggerId).source.secret;
  assert.match(realSecret, /^whsec_/, "the app's own control channel still holds the whole key");
  assert.ok(!mcpRaw.includes(realSecret), "the MCP result carries no signing key");
  assert.ok(!mcpRaw.includes("curl "), "the MCP result carries no ready-made curl");
  assert.equal(structured.webhook.authHeader, "Authorization: Bearer <secret>");
  assert.equal(structured.pipiAutomation.action, "created");
  assert.equal(structured.pipiAutomation.sourceType, "webhook");
  assert.equal(structured.webhook.secret, undefined);

  const records = ctrl.events
    .filter((e) => e.type === "out" && e.sessionId === sid && typeof e.line === "string")
    .map((e) => {
      try {
        return JSON.parse(e.line);
      } catch {
        return undefined;
      }
    })
    .filter(Boolean);

  assert.ok(!ctrl.events.some((e) => typeof e.line === "string" && e.line.includes(realSecret)), "no frame of the stream carries the key");
  const receiptUpdate = records.find(
    (r) => r.type === "message_update" && r.assistantMessageEvent?.type === "media_block" && r.assistantMessageEvent.block?.type === "automation_receipt",
  );
  assert.ok(receiptUpdate, "the live stream receives automation_receipt straight from the daemon side-channel");
  const block = receiptUpdate.assistantMessageEvent.block;
  assert.equal(block.triggerId, structured.pipiAutomation.triggerId);
  assert.equal(block.name, "Deploy hook");
  assert.equal(block.action, "created");
  assert.match(block.eventId, /^aut_[0-9a-f]{10}$/);
  assert.equal(block.pipiAutomation, undefined, "the marker itself is not part of the block");

  const assistantEnd = records.find((r) => r.type === "message_end" && r.message?.role === "assistant" && r.message.content?.some((b) => b.type === "automation_receipt"));
  assert.ok(assistantEnd, "the assistant message keeps the receipt block");
  const sessionFile = ctrl.sessions.get(sid)?.file;
  assert.ok(sessionFile && fs.existsSync(sessionFile), "external session file should be written");
  const persisted = fs.readFileSync(sessionFile, "utf8");
  assert.ok(persisted.includes('"type":"automation_receipt"'), "persisted JSONL retains the receipt across reloads");
  assert.ok(!persisted.includes(realSecret), "the persisted conversation carries no signing key");
});

async function checkCodexUpgrade(t, trigger) {
  const tmp = tempDir("pipi-codex-prewarm-");
  const homeDir = path.join(tmp, "home");
  fs.mkdirSync(homeDir);
  const codex = { models: [{ id: "default", provider: "codex", reasoning: false }], thinkingLevels: ["off"], updatedAt: Date.now() };
  fs.writeFileSync(path.join(homeDir, "catalog-cache.json"), JSON.stringify({ version: 1, agents: { codex } }));
  const binaryPath = path.join(tmp, "mock-codex.mjs");
  fs.writeFileSync(binaryPath, `#!/usr/bin/env node
import fs from "node:fs";
fs.writeFileSync("legacy-mode", process.argv[2]);
process.exit(1);
`, { mode: 0o755 });
  const ctrl = await openControl(homeDir, { HOME: tmp, PIPI_DAEMON_POOL: "1", PIPI_DAEMON_POOL_DELAY_MS: "60000" });
  t.after(async () => {
    ctrl.client.close();
    await removeTmp(tmp);
  });
  assert.equal((await ctrl.call("catalogs")).catalogs.codex, undefined);

  // A version manager can keep the launcher unchanged while replacing its target.
  const launcher = trigger === "rescan" ? path.join(tmp, "shim.mjs") : binaryPath;
  if (launcher !== binaryPath) fs.writeFileSync(launcher, '#!/usr/bin/env node\nimport "./mock-codex.mjs";\n', { mode: 0o755 });
  const session = { cwd: tmp, agentId: "codex", driver: "codex", binaryPath: launcher };
  const sessionId = (await ctrl.call("attach", { session })).session.id;
  ctrl.client.send({ type: "in", sessionId, line: JSON.stringify({ id: "legacy", type: "get_available_models" }) });
  const out = await ctrl.waitUntil(() => ctrl.events.find((e) => e.type === "out" && e.sessionId === sessionId && e.line?.includes('"id":"legacy"')));
  assert.deepEqual(JSON.parse(out.line).data.models.map((m) => m.id), ["default"]);
  assert.equal(fs.readFileSync(path.join(tmp, "legacy-mode"), "utf8"), "app-server");
  assert.equal((await ctrl.call("catalogs")).catalogs.codex, undefined);
  assert.equal(ctrl.events.some((e) => e.type === "catalog" && e.agentId === "codex"), false);
  if (trigger === "standby") await ctrl.call("detach", { sessionId });

  fs.writeFileSync(binaryPath, `#!/usr/bin/env node
if (process.argv[2] === "--version") { console.log("codex-cli 1.0.0"); process.exit(0); }
if (process.argv[2] !== "app-server") process.exit(1);
let buf = "";
for await (const chunk of process.stdin.setEncoding("utf8")) {
  const lines = (buf + chunk).split("\\n");
  buf = lines.pop();
  for (const line of lines) {
    const { id, method } = JSON.parse(line);
    if (id === undefined) continue;
    const result = method === "model/list" ? { data: [{ id: "new-model", isDefault: true }] } : {};
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
  }
}
`);
  if (trigger === "rescan") {
    const overrides = Object.fromEntries(SPECS.map(({ id }) => [id, { binaryPath: id === "codex" ? launcher : path.join(tmp, "missing") }]));
    await ctrl.call("probe_agents", { input: { force: true, overrides } });
  } else {
    await ctrl.call("prewarm", { session });
  }
  const event = await ctrl.waitUntil(() => ctrl.events.find((e) => e.type === "catalog" && e.agentId === "codex"));
  assert.deepEqual(event.catalog.models.map((m) => m.id), ["new-model"]);
  if (trigger !== "standby") {
    assert.ok(ctrl.events.some((e) => e.type === "out" && e.sessionId === sessionId && e.line.includes('"models_changed"')));
  }
}

for (const trigger of ["standby", "picker", "rescan"]) {
  test(`Codex ${trigger} discovers an in-place upgrade without caching the Default fallback`, (t) => checkCodexUpgrade(t, trigger));
}

test("deep prewarm negotiates ACP standby with preferred model/effort, caches catalog on disk, and guards cloud ACPs", async (t) => {
  const tmp = tempDir("pipi-daemon-deep-prewarm-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  const workDir2 = path.join(tmp, "work-other");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(workDir2, { recursive: true });
  const acpLog = path.join(tmp, "acp-events.jsonl");
  const devinLog = path.join(tmp, "devin-events.jsonl");

  const writeAcpFixture = (name, logFile) => {
    const file = path.join(tmp, name);
    const code = `#!/usr/bin/env node
import fs from "node:fs";

const LOG = ${JSON.stringify(logFile)};
const record = (m) => fs.appendFileSync(LOG, JSON.stringify(m) + "\\n");
let seq = 0;
const sessions = new Map();
const MODELS = [{ group: "acme", name: "Acme", options: [
  { value: JSON.stringify(["acme", "fast-1"]), name: "Fast 1" },
  { value: JSON.stringify(["acme", "pro-2"]), name: "Pro 2" },
]}];
const EFFORTS = [
  { value: "low", name: "Low" },
  { value: "medium", name: "Medium" },
  { value: "high", name: "High" },
];
const cfg = (s) => [
  { id: "model", name: "Model", category: "model", type: "select", currentValue: s.model, options: MODELS },
  { id: "reasoning_effort", name: "Reasoning Effort", category: "thought_level", type: "select", currentValue: s.effort, options: EFFORTS },
];
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => {
  buf += c;
  let nl = buf.indexOf("\\n");
  while (nl !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (line) {
      const msg = JSON.parse(line);
      record({ pid: process.pid, method: msg.method });
      if (msg.method === "initialize") {
        send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 2, agentInfo: { name: "TestACP", version: "1.0" }, agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } } } });
      } else if (msg.method === "session/new") {
        const sid = "acp_" + (++seq);
        const s = { model: JSON.stringify(["acme", "fast-1"]), effort: "medium" };
        sessions.set(sid, s);
        send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid, configOptions: cfg(s) } });
      } else if (msg.method === "session/set_config_option") {
        const s = sessions.get(msg.params.sessionId);
        if (s) {
          if (msg.params.configId === "model") s.model = msg.params.value;
          if (msg.params.configId === "reasoning_effort") s.effort = msg.params.value;
        }
        send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: s ? cfg(s) : [] } });
      } else if (msg.id !== undefined) {
        send({ jsonrpc: "2.0", id: msg.id, result: {} });
      }
    }
    nl = buf.indexOf("\\n");
  }
});
`;
    fs.writeFileSync(file, code, { mode: 0o755 });
    return file;
  };

  const localAcpBin = writeAcpFixture("local-acp.mjs", acpLog);
  const devinAcpBin = writeAcpFixture("devin-acp.mjs", devinLog);

  const ctrl = await openControl(homeDir, { HOME: tmp, PIPI_DAEMON_POOL_DELAY_MS: "60000" });
  t.after(() => {
    ctrl.client.close();
    try {
      process.kill(JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid, "SIGTERM");
    } catch {}
  });

  await ctrl.call("config", {
    agents: [
      { id: "local-acp", name: "LocalACP", driver: "acp", binaryPath: localAcpBin, available: true },
      { id: "devin", name: "Devin", driver: "acp", binaryPath: devinAcpBin, available: true },
    ],
    sessionChoices: {
      "local-acp": { model: { provider: "acme", id: "pro-2" }, thinkingLevel: "high" },
    },
  });

  const localSpec = {
    cwd: workDir,
    agentId: "local-acp",
    agentName: "LocalACP",
    driver: "acp",
    runtimeMode: "full-access",
    binaryPath: localAcpBin,
  };

  // 1. Explicit `prewarm` deeply negotiates local ACP (initialize + session/new + preferred model/effort)
  // and caches the real catalog on disk + pushes `catalog` to UI clients without announcing a session.
  await ctrl.call("prewarm", { session: localSpec });
  await ctrl.waitUntil(() => {
    const cat = ctrl.events.find((e) => e.type === "catalog" && e.agentId === "local-acp");
    if (!cat) return undefined;
    try {
      const lines = fs.readFileSync(acpLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      return lines.some((l) => l.method === "session/set_config_option") ? cat : undefined;
    } catch {
      return undefined;
    }
  });
  assert.equal(ctrl.sessions.size, 0, "prewarmed standby must remain invisible in session list");

  // 2. Attaching adopts the deeply prewarmed standby: `get_state` ALREADY has preferred model & effort!
  const attached = await ctrl.call("attach", { session: localSpec });
  const sid = attached.session.id;
  ctrl.client.send({ type: "in", sessionId: sid, line: JSON.stringify({ id: "gs1", type: "get_state" }) });
  const gsOut = await ctrl.waitUntil(() => ctrl.events.find((e) => e.type === "out" && e.sessionId === sid && e.line?.includes('"id":"gs1"')));
  const state = JSON.parse(gsOut.line).data;
  assert.equal(state.model?.id, "pro-2", "standby already pre-applied preferred model before attach");
  assert.equal(state.thinkingLevel, "high", "standby already pre-applied preferred thinking level before attach");
  assert.equal(
    ctrl.events.some((e) => e.type === "out" && e.line?.includes("pipi_catalog")),
    false,
    "internal pipi_catalog frames must never leak onto UI out streams",
  );

  // 3. A brand-new cold session in ANOTHER workspace (pool miss) hydrates immediately from `catalog-cache.json`.
  const other = await ctrl.call("attach", { session: { ...localSpec, cwd: workDir2 } });
  const sid2 = other.session.id;
  ctrl.client.send({ type: "in", sessionId: sid2, line: JSON.stringify({ id: "gm2", type: "get_available_models" }) });
  const gmOut = await ctrl.waitUntil(() => ctrl.events.find((e) => e.type === "out" && e.sessionId === sid2 && e.line?.includes('"id":"gm2"')));
  const gmModels = JSON.parse(gmOut.line).data.models;
  assert.ok(gmModels.some((m) => m.id === "pro-2"), "cold cross-workspace session hydrated models from shared disk cache");

  // 4. Cloud ACP (`devin`) prewarm stops at `initialize` — never calls `session/new` until attached.
  await ctrl.call("prewarm", {
    session: {
      cwd: workDir,
      agentId: "devin",
      agentName: "Devin",
      driver: "acp",
      runtimeMode: "full-access",
      binaryPath: devinAcpBin,
    },
  });
  await ctrl.waitUntil(() => {
    try {
      const lines = fs.readFileSync(devinLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      return lines.some((l) => l.method === "initialize") ? lines : undefined;
    } catch {
      return undefined;
    }
  });
  await new Promise((r) => setTimeout(r, 200));
  const devinMethods = fs
    .readFileSync(devinLog, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l).method);
  assert.ok(devinMethods.includes("initialize"), "cloud ACP standby ran initialize");
  assert.equal(devinMethods.includes("session/new"), false, "cloud ACP standby must not create a remote session before attach");

  // 5. A newly connected UI client receives persisted catalogs in `hello`.
  const conn2 = await connectDaemon({ home: homeDir, kind: "ui" });
  t.after(() => conn2.close());
  const hello = await new Promise((resolve) => {
    conn2.onLine((msg) => {
      if (msg.type === "hello") resolve(msg);
    });
  });
  assert.ok(hello.catalogs?.["local-acp"]?.models?.some((m) => m.id === "pro-2"), "hello carries cached agent catalogs");
});

test("message_edit from a black-box ACP engine updates repeatedly, restores snapshots and rejects a new user boundary", async (t) => {
  const tmp = tempDir("pipi-message-edit-");
  const homeDir = path.join(tmp, "home");
  const env = { HOME: tmp, PI_CODING_AGENT_DIR: path.join(tmp, "agent") };
  fs.mkdirSync(env.PI_CODING_AGENT_DIR);
  const ctrl = await openControl(homeDir, env);
  let after;
  t.after(() => {
    ctrl.client.close();
    after?.client.close();
    try { process.kill(JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid, "SIGTERM"); } catch {}
  });
  const binaryPath = path.join(__dirname, "..", "dev", "fake-edit-acp.mjs");
  await ctrl.call("config", { allowAgentTools: true, agents: [{ id: "edit-acp", name: "EditACP", driver: "acp", binaryPath, available: true, enabled: true, supportedRuntimeModes: ["full-access"] }] });
  const started = await ctrl.call("start_session", { input: { persona: true, agentId: "edit-acp", runtimeMode: "full-access" } });
  const sid = started.session.id;
  const ordinary = await ctrl.call("start_session", { input: { agentId: "edit-acp", cwd: tmp, runtimeMode: "full-access", message: "edit-summary" } });
  await ctrl.waitUntil(async () => (await ctrl.readMessages(ordinary.session.id)).lastAnswer === "Edit rejected; new reply.");
  await ctrl.call("attach", { session: { id: sid } });
  const run = async (message, id) => {
    ctrl.events.length = 0;
    ctrl.client.send({ type: "in", sessionId: sid, line: JSON.stringify({ id, type: "prompt", message }) });
    await ctrl.waitUntil(() => ctrl.events.some((event) => event.type === "out" && event.sessionId === sid && event.line?.includes('"type":"agent_settled"')));
  };
  const records = () => ctrl.events.filter((event) => event.type === "out" && event.sessionId === sid).map((event) => JSON.parse(event.line));
  const snapshot = async () => {
    ctrl.client.send({ type: "in", sessionId: sid, line: JSON.stringify({ id: "snapshot", type: "get_messages" }) });
    await ctrl.waitUntil(() => records().some((record) => record.id === "snapshot"));
    return records().find((record) => record.id === "snapshot").data.messages;
  };
  await run("hello", "first");
  const echoed = records().find((record) => record.type === "message_end" && record.message?.role === "user");
  assert.equal(echoed.message.content.map((block) => block.text || "").join("\n").replace(/^<pipi-persona\b[^>]*>[\s\S]*?<\/pipi-persona>\s*/, ""), "hello");
  await ctrl.waitUntil(() => ctrl.sessions.get(sid)?.file);
  const file = ctrl.sessions.get(sid).file;
  const envelope = '<pipi-message from="child" title="Worker" agent="ACP" status="idle">edit-summary</pipi-message>';
  await run(envelope, "d_background");
  const updates = records().filter((record) => record.type === "message_edit");
  assert.equal(updates.length, 7, JSON.stringify(records()));
  assert.equal(updates.at(-1).versions.length, 8);
  assert.equal(updates.at(-1).versions[0].content, "Initial summary.");
  assert.equal((await ctrl.readMessages(sid)).lastAnswer, "Consolidated progress 7.\n\nAll details together.");
  const messages = await snapshot();
  assert.equal(messages.filter((message) => message.versions).length, 1);
  assert.equal(messages.find((message) => message.versions).versions.length, 8);
  assert.ok(!messages.some((message) => message.content?.some?.((block) => block.text === "<no-reply/>")));
  const editFile = path.join(homeDir, "message-edits", `${createHash("sha256").update(file).digest("hex")}.pipi-edits.jsonl`);
  const legacyFile = `${file}.pipi-edits.jsonl`;
  const firstEdits = fs.readFileSync(editFile, "utf8");
  assert.equal(firstEdits.trim().split("\n").length, 7);
  assert.equal(fs.existsSync(legacyFile), false);
  assert.equal(path.dirname(path.dirname(file)), path.join(homeDir, "external-sessions"));
  fs.renameSync(editFile, legacyFile);
  const legacyMtime = fs.statSync(legacyFile).mtimeMs;
  ctrl.events.length = 0;
  ctrl.client.send({ type: "in", sessionId: ordinary.session.id, line: JSON.stringify({ id: "callback", type: "prompt", message: `deliver-to:${sid}` }) });
  await ctrl.waitUntil(() => records().some((record) => record.type === "agent_settled"));
  const repeated = records().filter((record) => record.type === "message_edit");
  assert.equal(repeated.length, 7);
  assert.equal(repeated.at(-1).versions.length, 15);
  assert.equal(fs.readFileSync(editFile, "utf8").trim().split("\n").length, 14);
  assert.equal(fs.readFileSync(legacyFile, "utf8"), firstEdits);
  assert.ok(records().some((record) => record.type === "message_end" && record.message?.content?.some((block) => block.text === "Please review this decision.")));
  assert.equal((await ctrl.readMessages(sid)).lastAnswer, "Please review this decision.");
  await run("edit-summary", "new-user");
  assert.equal(records().filter((record) => record.type === "message_edit").length, 0);
  assert.ok(records().some((record) => record.type === "message_end" && record.message?.content?.some((block) => block.text === "Edit rejected; new reply.")));
  await ctrl.call("detach", { sessionId: sid });
  await ctrl.call("mark_read", { sessionId: sid });
  const activeAt = ctrl.sessions.get(sid).lastActive;
  ctrl.client.send({ type: "in", sessionId: sid, line: JSON.stringify({ id: "d_unread_background", type: "prompt", message: envelope }) });
  await ctrl.waitUntil(() => ctrl.sessions.get(sid)?.status === "idle" && ctrl.sessions.get(sid)?.lastActive > activeAt);
  assert.equal(ctrl.sessions.get(sid)?.unread, false, "a silent edit-only background turn is not an unread notice");
  assert.equal(ctrl.sessions.get(sid)?.unreadCount, 0);
  assert.equal((await ctrl.readMessages(sid)).lastAnswer, "Consolidated progress 7.\n\nAll details together.");
  const inst = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
  ctrl.client.close();
  process.kill(inst.pid, "SIGTERM");
  await new Promise((resolve) => {
    const timer = setInterval(() => { try { process.kill(inst.pid, 0); } catch { clearInterval(timer); resolve(); } }, 25);
  });
  after = await openControl(homeDir, env);
  await after.call("attach", { session: { id: sid } });
  after.client.send({ type: "in", sessionId: sid, line: JSON.stringify({ id: "replay", type: "get_messages" }) });
  await after.waitUntil(() => after.events.some((event) => event.type === "out" && event.line?.includes('"id":"replay"')));
  const replay = JSON.parse(after.events.find((event) => event.type === "out" && event.line?.includes('"id":"replay"')).line).data.messages;
  assert.deepEqual(replay.find((message) => message.versions).versions, repeated.at(-1).versions);
  assert.equal(fs.statSync(legacyFile).mtimeMs, legacyMtime);
  assert.deepEqual(fs.readdirSync(env.PI_CODING_AGENT_DIR), []);
});

test("persona engine choices persist, cold-wake before the first prompt, and never override transcript model changes", async (t) => {
  const tmp = tempDir("pipi-persona-choice-coldwake-");
  const homeDir = path.join(tmp, "home");
  const commandLog = path.join(tmp, "pi-commands.jsonl");
  const mockBin = writeMockAgent(tmp, { commandLog, piStyleEntries: true });
  const ctrl = await openControl(homeDir, { HOME: tmp, PIPI_DAEMON_POOL: "0" });
  t.after(() => {
    ctrl.client.close();
    try {
      process.kill(JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl, mockBin);

  const original = (await ctrl.call("start_session", { input: { persona: true, agentId: "pi" } })).session;
  await ctrl.waitUntil(() => ctrl.sessions.get(original.id)?.loaded === true);
  const replacement = (
    await ctrl.call("start_session", {
      input: { persona: true, replacePersona: original.id, agentId: "pi", model: "mock/mock-2", thinking: "high" },
    })
  ).session;
  assert.deepEqual(replacement.choice, { model: { provider: "mock", id: "mock-2" }, thinkingLevel: "high" });
  await ctrl.waitUntil(() => readCommandLog(commandLog).some((row) => row.session === replacement.id && row.type === "set_thinking_level"));
  const manifest = JSON.parse(fs.readFileSync(path.join(replacement.cwd, "persona.json"), "utf8"));
  assert.deepEqual(manifest.choice, { model: { provider: "mock", id: "mock-2" }, thinkingLevel: "high" });
  await ctrl.waitUntil(() => {
    const registry = fs.existsSync(path.join(homeDir, "sessions.jsonl")) ? fs.readFileSync(path.join(homeDir, "sessions.jsonl"), "utf8") : "";
    return registry.includes(replacement.id) && registry.includes('"id":"mock-2"');
  });

  await ctrl.call("kill", { sessionId: replacement.id });
  await ctrl.waitUntil(() => ctrl.sessions.get(replacement.id)?.loaded === false);
  fs.writeFileSync(commandLog, "");
  await ctrl.call("send", { sessionId: replacement.id, message: "echo:cold-choice" });
  const coldRows = await ctrl.waitUntil(() => {
    const rows = readCommandLog(commandLog).filter((row) => row.session === replacement.id);
    return rows.some((row) => row.type === "prompt" && row.message?.includes("echo:cold-choice")) ? rows : undefined;
  });
  const promptIndex = coldRows.findIndex((row) => row.type === "prompt");
  const beforePrompt = coldRows.slice(0, promptIndex).map((row) => row.type);
  assert.ok(beforePrompt.indexOf("set_model") >= 0, JSON.stringify(coldRows));
  assert.ok(beforePrompt.indexOf("set_thinking_level") > beforePrompt.indexOf("set_model"), JSON.stringify(coldRows));
  assert.equal(coldRows[promptIndex].model.id, "mock-2");
  assert.equal(coldRows[promptIndex].thinkingLevel, "high");

  await ctrl.waitUntil(async () => (await ctrl.readMessages(replacement.id)).lastAnswer?.includes("cold-choice"));
  const transcriptFile = await ctrl.waitUntil(() => ctrl.sessions.get(replacement.id)?.file);
  fs.appendFileSync(
    transcriptFile,
    JSON.stringify({ type: "model_change", id: "manual-model", parentId: "mock-message-1", timestamp: new Date().toISOString(), provider: "mock", modelId: "mock-3" }) + "\n",
  );
  await ctrl.call("kill", { sessionId: replacement.id });
  await ctrl.waitUntil(() => ctrl.sessions.get(replacement.id)?.loaded === false);
  fs.writeFileSync(commandLog, "");
  await ctrl.call("send", { sessionId: replacement.id, message: "echo:after-manual-model" });
  const manualRows = await ctrl.waitUntil(() => {
    const rows = readCommandLog(commandLog).filter((row) => row.session === replacement.id);
    return rows.some((row) => row.type === "prompt" && row.message?.includes("echo:after-manual-model")) ? rows : undefined;
  });
  const manualPromptIndex = manualRows.findIndex((row) => row.type === "prompt");
  assert.equal(manualRows.slice(0, manualPromptIndex).some((row) => row.type === "set_model"), false, JSON.stringify(manualRows));
  assert.equal(manualRows[manualPromptIndex].model.id, "mock-3");
});

test("set_session_choices updates the persona manifest and survives a cold wake before the first prompt", async (t) => {
  const tmp = tempDir("pipi-persona-set-choice-coldwake-");
  const homeDir = path.join(tmp, "home");
  const commandLog = path.join(tmp, "pi-commands.jsonl");
  const mockBin = writeMockAgent(tmp, { commandLog, piStyleEntries: true });
  const ctrl = await openControl(homeDir, { HOME: tmp, PIPI_DAEMON_POOL: "0" });
  t.after(() => {
    ctrl.client.close();
    try {
      process.kill(JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl, mockBin);

  const persona = (await ctrl.call("start_session", { input: { persona: true, personaId: "engine", agentId: "pi" } })).session;
  await ctrl.waitUntil(() => ctrl.sessions.get(persona.id)?.loaded === true);
  const updated = (
    await ctrl.call("set_session_choices", {
      sessionId: persona.id,
      input: { model: "mock/mock-2", thinking: "high", modelConfigs: { speed: "fast" } },
    })
  ).session;
  assert.deepEqual(updated.choice, { model: { provider: "mock", id: "mock-2" }, thinkingLevel: "high", modelConfigs: { speed: "fast" } });
  const manifest = JSON.parse(fs.readFileSync(path.join(persona.cwd, "persona.json"), "utf8"));
  assert.deepEqual(manifest.choice, { model: { provider: "mock", id: "mock-2" }, thinkingLevel: "high", modelConfigs: { speed: "fast" } });

  await ctrl.call("kill", { sessionId: persona.id });
  await ctrl.waitUntil(() => ctrl.sessions.get(persona.id)?.loaded === false);
  fs.writeFileSync(commandLog, "");
  await ctrl.call("send", { sessionId: persona.id, message: "echo:updated-choice" });
  const rows = await ctrl.waitUntil(() => {
    const found = readCommandLog(commandLog).filter((row) => row.session === persona.id);
    return found.some((row) => row.type === "prompt" && row.message?.includes("echo:updated-choice")) ? found : undefined;
  });
  const promptIndex = rows.findIndex((row) => row.type === "prompt");
  const beforePrompt = rows.slice(0, promptIndex).map((row) => row.type);
  assert.ok(beforePrompt.indexOf("set_model") >= 0, JSON.stringify(rows));
  assert.ok(beforePrompt.includes("set_model_config"), JSON.stringify(rows));
  assert.ok(beforePrompt.indexOf("set_thinking_level") > beforePrompt.indexOf("set_model"), JSON.stringify(rows));
  assert.equal(rows[promptIndex].model.id, "mock-2");
  assert.equal(rows[promptIndex].thinkingLevel, "high");
});

test("Pip switches engines as a singleton and launch choices reach Devin before the first prompt", async (t) => {
  const tmp = tempDir("pipi-persona-engine-");
  const home = path.join(tmp, "home");
  const ctrl = await openControl(home, { HOME: tmp, FAKE_DEVIN_DEFAULT_MODEL: "adaptive", FAKE_DEVIN_ACP_LOG: path.join(tmp, "devin.jsonl") });
  t.after(() => {
    ctrl.client.close();
    try { process.kill(JSON.parse(fs.readFileSync(path.join(home, "daemon.json"), "utf8")).pid, "SIGTERM"); } catch {}
  });
  const mock = writeMockAgent(tmp);
  await configureMockAgents(ctrl, mock);
  const { session: original } = await ctrl.call("start_session", { input: { persona: true, agentId: "pi", message: "echo:original" } });
  await ctrl.waitUntil(async () => (await ctrl.readMessages(original.id)).lastAnswer?.includes("echo:original"));
  const { session: delegated } = await ctrl.call("start_session", { input: { parentId: original.id, agentId: "pi", title: "Pip's child", cwd: tmp } });
  const personaDir = original.cwd;
  fs.writeFileSync(path.join(personaDir, "PERSONA.md"), "# Mochi\n\nKeep this identity.\n");
  fs.writeFileSync(path.join(personaDir, "MEMORY.md"), "Remember the exact tea.\n");
  const fakeDevin = { id: "devin", name: "Devin", command: process.execPath, args: [path.join(__dirname, "..", "dev", "fake-devin-acp.mjs")] };
  await ctrl.call("config", { agents: [{ id: "devin", name: "Devin", driver: "acp", customAgent: fakeDevin }, { id: "pi", name: "Pi", driver: "pi", binaryPath: mock }] });
  const { session: pip } = await ctrl.call("start_session", { input: { persona: true, replacePersona: original.id, agentId: "devin", model: "devin/swe-2-1-max", thinking: "max", message: "hello" } });
  await ctrl.waitUntil(async () => (await ctrl.readMessages(pip.id)).lastAnswer?.includes('"effort":"max"'));
  const result = JSON.parse((await ctrl.readMessages(pip.id)).lastAnswer);
  assert.equal(result.model, "swe-2-1-medium");
  assert.equal(result.effort, "max");
  assert.equal(result.speed, "standard");
  assert.match(JSON.stringify(result.prompt), /pipi-persona/);
  assert.match(JSON.stringify(result.prompt), /Keep this identity/);
  assert.equal(JSON.stringify(result.prompt).includes("Remember the exact tea"), false, "unpinned legacy memory stays out of the opening");
  assert.equal(JSON.stringify(result.prompt).includes("<memory-index"), false);
  await new Promise((resolve) => setTimeout(resolve, 1700));
  const list = (await ctrl.call("list")).sessions;
  assert.equal(list.filter((s) => s.persona).length, 1);
  assert.ok(!list.some((s) => s.id === original.id));
  assert.equal(list.find((s) => s.id === delegated.id)?.parentId, pip.id);
  assert.equal(fs.readFileSync(path.join(personaDir, "MEMORY.md"), "utf8"), "Remember the exact tea.\n");
  const migratedTea = await ctrl.call("tool", { name: "memory", args: { action: "list", personaId: "default", query: "exact tea" } });
  assert.equal(migratedTea.result.total, 1, "the legacy tea note migrated into SQL memory");
  await assert.rejects(ctrl.call("start_session", { input: { persona: true, replacePersona: original.id, agentId: "pi" } }), /already runs as/);
  const ext = await ctrl.call("external_token");
  const response = await fetch(ext.url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${ext.token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "session_start", arguments: { title: "exact Devin model", agent: "devin", cwd: tmp, model: "devin/swe-2-1-medium", thinking: "max", message: "verify config", detached: true } } }),
  });
  const reply = await response.json();
  const childId = JSON.parse(reply.result.content[0].text).id;
  await ctrl.waitUntil(async () => (await ctrl.readMessages(childId)).lastAnswer?.includes('"effort":"max"'));
  const child = JSON.parse((await ctrl.readMessages(childId)).lastAnswer);
  assert.equal(child.model, "swe-2-1-medium");
  assert.equal(child.speed, "standard");
  assert.ok(!JSON.stringify(child.prompt).includes("pipi-persona"));
  await ctrl.call("set_session_choices", { sessionId: pip.id, input: { model: "devin/gpt-6-sol-medium", modelConfigs: { speed: "fast" }, thinking: "high" } });
  await ctrl.call("send", { sessionId: pip.id, message: "after config" });
  await ctrl.waitUntil(async () => (await ctrl.readMessages(pip.id)).lastAnswer?.includes('"speed":"fast"'));
  const switched = JSON.parse((await ctrl.readMessages(pip.id)).lastAnswer);
  assert.equal(switched.model, "gpt-6-sol-medium");
  assert.equal(switched.effort, "high");
  const savedHeader = JSON.parse(fs.readFileSync(ctrl.sessions.get(pip.id).file, "utf8").split("\n")[0]);
  assert.equal(savedHeader.model.id, "gpt-6-sol-medium");
  assert.equal(savedHeader.thinkingLevel, "high");
  const { session: bad } = await ctrl.call("start_session", { input: { agentId: "devin", cwd: tmp, model: "devin/not-a-model", message: "must not run" } });
  await ctrl.waitUntil(() => ctrl.sessions.get(bad.id)?.status === "failed");
  assert.match(ctrl.sessions.get(bad.id).error, /Model not found/);
  assert.equal((await ctrl.readMessages(bad.id)).lastAnswer, "");
});

test("switching a Super Agent rehomes hundreds of children as one batch frame", async (t) => {
  const tmp = tempDir("pipi-persona-batch-");
  const home = path.join(tmp, "home");
  const personaDir = path.join(home, "persona");
  fs.mkdirSync(personaDir, { recursive: true });
  const mock = writeMockAgent(tmp);
  const oldPersonaId = "s_old_persona";
  const childIds = Array.from({ length: 220 }, (_, index) => `s_child_${index}`);
  const nowMs = Date.now();
  const launch = { binaryPath: mock };
  const registry = [
    {
      type: "session",
      info: {
        id: oldPersonaId,
        title: "Pip",
        titleLocked: true,
        persona: true,
        personaId: "default",
        presetId: "wechat-companion",
        rosterCapability: "WeChat companion routing",
        cwd: personaDir,
        agentId: "pi",
        agentName: "Pi",
        driver: "pi",
        initiator: "user",
        upstreamInitiator: "user",
        runtimeMode: "full-access",
        status: "idle",
        loaded: false,
        depth: 0,
        createdAt: nowMs,
        lastActive: nowMs,
      },
      launch,
    },
    ...childIds.map((id, index) => ({
      type: "session",
      info: {
        id,
        title: `Pip child ${index}`,
        cwd: tmp,
        agentId: "pi",
        agentName: "Pi",
        driver: "pi",
        parentId: oldPersonaId,
        initiator: oldPersonaId,
        upstreamInitiator: oldPersonaId,
        runtimeMode: "full-access",
        status: "idle",
        loaded: false,
        depth: 1,
        createdAt: nowMs + index,
        lastActive: nowMs + index,
      },
      launch,
    })),
  ];
  fs.writeFileSync(path.join(home, "sessions.jsonl"), `${registry.map((record) => JSON.stringify(record)).join("\n")}\n`, { mode: 0o600 });

  const ctrl = await openControl(home, { HOME: tmp, PIPI_DAEMON_POOL: "0" });
  t.after(() => {
    ctrl.client.close();
    try { process.kill(JSON.parse(fs.readFileSync(path.join(home, "daemon.json"), "utf8")).pid, "SIGTERM"); } catch {}
  });
  await configureMockAgents(ctrl, mock);
  ctrl.client.send({ type: "capabilities", sessionsBatch: true });
  ctrl.events.length = 0;

  const { session: pip } = await ctrl.call("start_session", {
    input: { persona: true, replacePersona: oldPersonaId, agentId: "pi" },
  });
  assert.deepEqual(
    { presetId: pip.presetId, rosterCapability: pip.rosterCapability },
    { presetId: "wechat-companion", rosterCapability: "WeChat companion routing" },
  );

  const batchFrames = ctrl.events.filter((event) => event.type === "sessions_updated" && !event.id);
  assert.equal(batchFrames.length, 1, "the rehoming storm must collapse into one registry frame");
  const batch = batchFrames[0];
  assert.equal(batch.sessions.length, childIds.length);
  assert.equal(new Set(batch.sessions.map((session) => session.id)).size, childIds.length);
  assert.ok(batch.sessions.every((session) => session.parentId === pip.id && session.initiator === pip.id && session.upstreamInitiator === pip.id));
  const pushedChildIds = new Set(
    ctrl.events
      .filter((event) => (event.type === "session" || event.type === "attach_start") && event.session && !event.id)
      .map((event) => event.session.id),
  );
  assert.equal(childIds.filter((id) => pushedChildIds.has(id)).length, 0, "children must not arrive as 220 singleton session frames");
  assert.equal(ctrl.events.filter((event) => event.type === "session_removed" && event.sessionId === oldPersonaId).length, 1);
  await ctrl.waitUntil(() => childIds.every((id) => ctrl.sessions.get(id)?.parentId === pip.id));
  const list = (await ctrl.call("list")).sessions;
  assert.equal(list.filter((session) => session.parentId === pip.id).length, childIds.length);
});

test("session_start resolves Devin model aliases through the daemon, with explicit thinking authoritative", async (t) => {
  const tmp = tempDir("pipi-daemon-devin-models-");
  const homeDir = path.join(tmp, "home");
  const ctrl = await openControl(homeDir, { HOME: tmp, FAKE_DEVIN_DEFAULT_MODEL: "adaptive" });
  t.after(() => {
    ctrl.client.close();
    try { process.kill(JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid, "SIGTERM"); } catch {}
  });
  const fakeDevin = { id: "devin", name: "Devin", command: process.execPath, args: [path.join(__dirname, "..", "dev", "fake-devin-acp.mjs")] };
  await ctrl.call("config", {
    agents: [{ id: "devin", name: "Devin", driver: "acp", customAgent: fakeDevin, available: true, enabled: true, supportedRuntimeModes: ["full-access"] }],
    allowAgentTools: true,
    worktreeDefault: false,
  });

  const start = async (model, thinking) => {
    const args = { title: `Devin ${model}`, agent: "devin", cwd: tmp, model, message: "verify config", detached: true, worktree: false };
    if (thinking) args.thinking = thinking;
    const started = await ctrl.call("tool", { name: "session_start", args });
    const id = started.result.id;
    await ctrl.waitUntil(async () => {
      const read = await ctrl.readMessages(id);
      return read.lastAnswer?.includes('"model"') ? read : undefined;
    });
    return JSON.parse((await ctrl.readMessages(id)).lastAnswer);
  };

  for (const [model, thinking, expectedModel, expectedEffort] of [
    ["devin/swe-2-1", "max", "swe-2-1-medium", "max"],
    ["devin/swe-2-1-max", "high", "swe-2-1-medium", "high"],
    ["swe-2-1-max", undefined, "swe-2-1-medium", "max"],
    ["swe-2-1", "high", "swe-2-1-medium", "high"],
    ["SWE-2.1", "high", "swe-2-1-medium", "high"],
    ["devin/SWE-2.1 Max", undefined, "swe-2-1-medium", "max"],
    ["gpt-6-sol-high", undefined, "gpt-6-sol-medium", "high"],
  ]) {
    const result = await start(model, thinking);
    assert.equal(result.model, expectedModel, model);
    assert.equal(result.effort, expectedEffort, model);
  }

  const bad = await ctrl.call("tool", { name: "session_start", args: { title: "bad Devin model", agent: "devin", cwd: tmp, model: "devin/not-a-model", message: "must not run", detached: true, worktree: false } });
  const badId = bad.result.id;
  await ctrl.waitUntil(async () => {
    const read = await ctrl.readMessages(badId);
    return read.status === "failed" ? read : undefined;
  });
  assert.match((await ctrl.readMessages(badId)).error, /Model not found/);
});

test("session attachments push native images or degrade with warnings, and verbose reads expose original media", async (t) => {
  const tmp = tempDir("pipi-daemon-attachments-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const mockBin = writeMockAgent(tmp);
  const ctrl = await openControl(homeDir, { HOME: tmp });
  t.after(() => {
    ctrl.client.close();
    try {
      process.kill(JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl, mockBin);

  const pngBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR42mP8z8BQz0AEwDiqAAAWBAQCAQIDAgAAAABJRU5ErkJggg==", "base64");
  const pngPath = path.join(workDir, "shot.png");
  const txtPath = path.join(workDir, "brief.txt");
  fs.writeFileSync(pngPath, pngBytes);
  fs.writeFileSync(txtPath, "original brief\n");

  // Invalid paths are explicit tool errors — never a silently dropped attachment.
  await assert.rejects(
    ctrl.call("tool", {
      name: "session_start",
      args: { title: "bad attachment", agent: "pi", cwd: workDir, model: "mock/mock-1", message: "look", attachments: [path.join(workDir, "missing.png")] },
    }),
    /Invalid attachments: path does not exist or is not readable/,
  );

  // The mock model is text-only: the wire carries no image block, the exact
  // path still reaches the child, and the caller receives an explicit warning.
  const degraded = (
    await ctrl.call("tool", {
      name: "session_start",
      args: { title: "text-only child", agent: "pi", cwd: workDir, model: "mock/mock-1", message: "inspect this", attachments: [pngPath, txtPath] },
    })
  ).result;
  assert.equal(degraded.attachments.find((a) => a.kind === "image")?.delivery, "path-only");
  assert.equal(degraded.attachments.find((a) => a.kind === "file")?.delivery, "path");
  assert.ok(Array.isArray(degraded.warnings) && degraded.warnings[0].includes("path-only"));
  await ctrl.waitUntil(async () => (await ctrl.readMessages(degraded.id)).lastAnswer?.includes("echo:"));
  const degradedFile = ctrl.sessions.get(degraded.id)?.file;
  assert.ok(degradedFile);
  const degradedUser = fs
    .readFileSync(degradedFile, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .find((entry) => entry.message?.role === "user")?.message;
  assert.equal(typeof degradedUser.content, "string");
  assert.ok(!Array.isArray(degradedUser.content));
  assert.match(degradedUser.content, /shot\.png/);
  assert.match(degradedUser.content, /brief\.txt/);
  assert.match(degradedUser.content, /path-only/);

  // `session_send` uses the live model state too: a follow-up PNG to the same
  // text-only session is not emitted as an image block and reports path-only.
  const followUp = (
    await ctrl.call("tool", {
      name: "session_send",
      args: { session: degraded.id, message: "check the same image again", attachments: [pngPath] },
    })
  ).result;
  assert.equal(followUp.attachments.find((a) => a.kind === "image")?.delivery, "path-only");
  assert.ok(Array.isArray(followUp.warnings) && followUp.warnings[0].includes("path-only"));
  await ctrl.waitUntil(async () => (await ctrl.readMessages(degraded.id)).lastAnswer?.includes("check the same image again"));
  const degradedUsers = fs
    .readFileSync(degradedFile, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((entry) => entry.message?.role === "user")
    .map((entry) => entry.message);
  assert.ok(degradedUsers.length >= 2);
  assert.equal(typeof degradedUsers.at(-1).content, "string");
  assert.match(degradedUsers.at(-1).content, /shot\.png/);

  // A vision-capable catalog entry sends the same PNG as a native protocol
  // image block while the text still carries exact paths as the fallback.
  const visionBin = writeMockAgent(path.join(tmp, "vision-mock"), { input: ["text", "image"] });
  await ctrl.call("config", {
    agents: [
      {
        id: "pi",
        name: "Pi",
        driver: "pi",
        available: true,
        enabled: true,
        binaryPath: visionBin,
        models: [{ id: "mock-1", name: "Mock 1", provider: "mock", input: ["text", "image"] }],
        supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
      },
    ],
  });
  const vision = (
    await ctrl.call("tool", {
      name: "session_start",
      args: { title: "vision child", agent: "pi", cwd: workDir, model: "mock/mock-1", message: "inspect this", attachments: [pngPath] },
    })
  ).result;
  assert.equal(vision.warnings, undefined);
  assert.equal(vision.attachments[0]?.delivery, "image+path");
  await ctrl.waitUntil(async () => (await ctrl.readMessages(vision.id)).lastAnswer?.includes("echo:"));
  const visionFile = ctrl.sessions.get(vision.id)?.file;
  const visionUser = fs
    .readFileSync(visionFile, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .find((entry) => entry.message?.role === "user")?.message;
  assert.ok(Array.isArray(visionUser.content));
  const imageBlock = visionUser.content.find((block) => block.type === "image");
  assert.equal(imageBlock?.data, pngBytes.toString("base64"));
  assert.equal(imageBlock?.mimeType, "image/png");
  const visionText = visionUser.content.find((block) => block.type === "text")?.text || "";
  assert.match(visionText, /shot\.png/);
  assert.match(visionText, /<attachment path=/);

  // Pull: a pasted inline base64 image is materialized once into the private
  // content-addressed cache; attachment tags and presented_media keep their paths.
  const inlineFile = path.join(tmp, "inline-session.jsonl");
  const inlineMessage = {
    role: "user",
    content: [
      { type: "text", text: `what does this show?\n\n<attachment path="${txtPath}" kind="file" mime="text/plain" size="${Buffer.byteLength("original brief\n")}" />` },
      { type: "image", data: pngBytes.toString("base64"), mimeType: "image/png" },
    ],
    timestamp: Date.now(),
  };
  const presented = {
    role: "assistant",
    content: [{ type: "presented_media", items: [{ path: txtPath, kind: "document", title: "Brief", size: Buffer.byteLength("original brief\n") }] }],
    timestamp: Date.now() + 1,
  };
  fs.writeFileSync(
    inlineFile,
    `${JSON.stringify({ type: "message", message: inlineMessage })}\n${JSON.stringify({ type: "message", message: presented })}\n`,
  );
  const attached = await ctrl.call("attach", { session: { cwd: workDir, agentId: "pi", driver: "pi", file: inlineFile } });
  const page1 = await ctrl.readMessages(attached.session.id);
  const userRow = page1.messages.find((message) => message.role === "user");
  const cached = userRow?.attachments?.find((item) => item.kind === "image" && item.path.includes(`${path.sep}media-cache${path.sep}`));
  assert.ok(cached, "inline image materialized into media-cache");
  assert.deepEqual(fs.readFileSync(cached.path), pngBytes);
  assert.equal(cached.bytes, pngBytes.length);
  assert.equal(cached.width, 2);
  assert.equal(cached.height, 2);
  assert.ok(userRow.attachments.some((item) => item.kind === "file" && item.path === txtPath));
  const assistantRow = page1.messages.find((message) => message.role === "assistant");
  assert.ok(assistantRow?.attachments?.some((item) => item.path === txtPath && item.name === "Brief"));
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(cached.path).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(cached.path)).mode & 0o777, 0o700);
  }
  const firstStat = fs.statSync(cached.path);
  const page2 = await ctrl.readMessages(attached.session.id);
  const cachedAgain = page2.messages.find((message) => message.role === "user")?.attachments?.find((item) => item.kind === "image" && item.path === cached.path);
  assert.ok(cachedAgain, "same content reuses the same cache path");
  assert.equal(fs.statSync(cached.path).mtimeMs, firstStat.mtimeMs);
});

test("end-to-end parent materializes a pasted image and forwards the original to a vision child", async (t) => {
  const tmp = tempDir("pipi-daemon-attachment-e2e-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const visionBin = writeMockAgent(path.join(tmp, "vision-agent"), { input: ["text", "image"] });
  const ctrl = await openControl(homeDir, { HOME: tmp });
  t.after(() => {
    ctrl.client.close();
    try {
      process.kill(JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid, "SIGTERM");
    } catch {}
  });
  await ctrl.call("config", {
    agents: [
      {
        id: "pi",
        name: "Pi",
        driver: "pi",
        available: true,
        enabled: true,
        binaryPath: visionBin,
        models: [{ id: "mock-1", name: "Mock 1", provider: "mock", input: ["text", "image"] }],
        supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
      },
    ],
    overrides: { pi: { binaryPath: visionBin } },
    allowAgentTools: true,
    sendScope: "all",
    maxDepth: 3,
    maxRunning: 8,
    worktreeDefault: false,
    linger: true,
  });

  const pngBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR42mP8z8BQz0AEwDiqAAAWBAQCAQIDAgAAAABJRU5ErkJggg==", "base64");
  const { session: parent } = await ctrl.call("start_session", { input: { title: "Pip parent", agentId: "pi", cwd: workDir } });
  await ctrl.call("attach", { session: { id: parent.id, cwd: workDir, agentId: "pi", driver: "pi" } });
  ctrl.client.send({
    type: "in",
    sessionId: parent.id,
    line: JSON.stringify({
      id: "paste-image",
      type: "prompt",
      message: "forward-latest-image",
      images: [{ type: "image", data: pngBytes.toString("base64"), mimeType: "image/png" }],
    }),
  });
  await ctrl.waitUntil(async () => (await ctrl.readMessages(parent.id)).messages?.some((message) => message.role === "assistant" && message.text.includes("childId")));
  const parentPage = await ctrl.readMessages(parent.id);
  const forwardReport = parentPage.messages.find((message) => message.role === "assistant" && message.text.includes("childId"))?.text;
  const forwarded = JSON.parse(forwardReport);
  assert.ok(forwarded.imagePath.includes(`${path.sep}media-cache${path.sep}`));
  assert.equal(forwarded.delivery, "image+path");
  assert.equal(forwarded.warnings, undefined);
  assert.deepEqual(fs.readFileSync(forwarded.imagePath), pngBytes);

  await ctrl.waitUntil(async () => (await ctrl.readMessages(forwarded.childId)).lastAnswer?.includes("echo:"));
  const childFile = ctrl.sessions.get(forwarded.childId)?.file;
  assert.ok(childFile);
  const childUser = fs
    .readFileSync(childFile, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .find((entry) => entry.message?.role === "user")?.message;
  assert.ok(Array.isArray(childUser.content));
  assert.equal(childUser.content.find((block) => block.type === "image")?.data, pngBytes.toString("base64"));
  const childPage = await ctrl.readMessages(forwarded.childId);
  const childUserRow = childPage.messages.find((message) => message.role === "user");
  assert.ok(childUserRow?.attachments?.some((item) => item.kind === "image" && item.path === forwarded.imagePath));
  assert.match(childUserRow.text, /use the exact original image/);
});

test("ACP delegation receipts reflect negotiated model vision: Devin images inline, flash text-only path fallback", async (t) => {
  const tmp = tempDir("pipi-daemon-acp-attachments-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const ctrl = await openControl(homeDir, { HOME: tmp, FAKE_DEVIN_ACP_LOG: path.join(tmp, "devin-log.jsonl") });
  t.after(() => {
    ctrl.client.close();
    try {
      process.kill(JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid, "SIGTERM");
    } catch {}
  });
  const fakeDevin = { id: "devin", name: "Devin", command: process.execPath, args: [path.join(__dirname, "..", "dev", "fake-devin-acp.mjs")] };
  await ctrl.call("config", {
    agents: [{ id: "devin", name: "Devin", driver: "acp", available: true, enabled: true, customAgent: fakeDevin, supportedRuntimeModes: ["full-access"] }],
    allowAgentTools: true,
    sendScope: "all",
    worktreeDefault: false,
    linger: true,
  });
  const pngBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR42mP8z8BQz0AEwDiqAAAWBAQCAQIDAgAAAABJRU5ErkJggg==", "base64");
  const pngPath = path.join(workDir, "screen.png");
  fs.writeFileSync(pngPath, pngBytes);

  const vision = (
    await ctrl.call("tool", {
      name: "session_start",
      args: { title: "Devin vision", agent: "devin", cwd: workDir, model: "devin/swe-2-1-medium", message: "inspect screen", attachments: [pngPath], detached: true },
    })
  ).result;
  assert.equal(vision.warnings, undefined);
  assert.equal(vision.attachments[0]?.delivery, "image+path");
  await ctrl.waitUntil(async () => (await ctrl.readMessages(vision.id)).lastAnswer?.includes('"prompt"'));
  const visionAnswer = JSON.parse((await ctrl.readMessages(vision.id)).lastAnswer);
  assert.ok(visionAnswer.prompt.some((block) => block.type === "image" && block.data === pngBytes.toString("base64")));
  assert.match(visionAnswer.prompt.find((block) => block.type === "text")?.text || "", /screen\.png/);

  const flash = (
    await ctrl.call("tool", {
      name: "session_start",
      args: { title: "Devin flash", agent: "devin", cwd: workDir, model: "devin/swe-2-flash-medium", message: "inspect screen", attachments: [pngPath], detached: true },
    })
  ).result;
  assert.equal(flash.attachments[0]?.delivery, "path-only");
  assert.ok(flash.warnings?.[0]?.includes("path-only"));
  await ctrl.waitUntil(async () => (await ctrl.readMessages(flash.id)).lastAnswer?.includes('"prompt"'));
  const flashAnswer = JSON.parse((await ctrl.readMessages(flash.id)).lastAnswer);
  assert.ok(!flashAnswer.prompt.some((block) => block.type === "image"));
  assert.match(flashAnswer.prompt.find((block) => block.type === "text")?.text || "", /screen\.png/);
  assert.match(flashAnswer.prompt.find((block) => block.type === "text")?.text || "", /path-only/);
});

test("queued attachment deliveries keep bytes out of the registry and remain deliverable", async (t) => {
  const tmp = tempDir("pipi-daemon-attachment-queue-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const visionBin = writeMockAgent(path.join(tmp, "vision-agent"), { input: ["text", "image"] });
  const ctrl = await openControl(homeDir, { HOME: tmp });
  t.after(() => {
    ctrl.client.close();
    try {
      process.kill(JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid, "SIGTERM");
    } catch {}
  });
  await ctrl.call("config", {
    agents: [
      {
        id: "pi",
        name: "Pi",
        driver: "pi",
        available: true,
        enabled: true,
        binaryPath: visionBin,
        models: [{ id: "mock-1", name: "Mock 1", provider: "mock", input: ["text", "image"] }],
        supportedRuntimeModes: ["full-access"],
      },
    ],
    overrides: { pi: { binaryPath: visionBin } },
    allowAgentTools: true,
    sendScope: "all",
    worktreeDefault: false,
    linger: true,
  });
  const pngBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR42mP8z8BQz0AEwDiqAAAWBAQCAQIDAgAAAABJRU5ErkJggg==", "base64");
  const pngPath = path.join(workDir, "queued.png");
  fs.writeFileSync(pngPath, pngBytes);
  const started = (
    await ctrl.call("tool", {
      name: "session_start",
      args: { title: "slow vision", agent: "pi", cwd: workDir, model: "mock/mock-1", message: "slow:350:first", detached: true },
    })
  ).result;
  await ctrl.waitUntil(() => ctrl.sessions.get(started.id)?.status === "working");
  const sent = (
    await ctrl.call("tool", {
      name: "session_send",
      args: { session: started.id, message: "queued image follow-up", attachments: [pngPath] },
    })
  ).result;
  assert.equal(sent.queued, true);
  assert.equal(sent.attachments[0]?.delivery, "image+path");
  await ctrl.waitUntil(() => fs.readFileSync(path.join(homeDir, "sessions.jsonl"), "utf8").includes(`"to":"${started.id}"`));
  const queueRecord = fs
    .readFileSync(path.join(homeDir, "sessions.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .reverse()
    .find((record) => record.type === "queue" && record.to === started.id && record.items?.length);
  assert.ok(queueRecord);
  assert.equal(queueRecord.items[0].attachments.images[0].data, undefined);
  assert.ok(queueRecord.items[0].attachments.images[0].cachePath.includes(`${path.sep}media-cache${path.sep}`));
  await ctrl.waitUntil(async () => (await ctrl.readMessages(started.id)).lastAnswer?.includes("queued image follow-up"), 5000);
  const users = fs
    .readFileSync(ctrl.sessions.get(started.id).file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((entry) => entry.message?.role === "user")
    .map((entry) => entry.message);
  assert.equal(users.at(-1).content.find((block) => block.type === "image")?.data, pngBytes.toString("base64"));
});

test("applyLaunchChoices gracefully skips unsupported modelConfigs and thinking levels without failing a new persona", async (t) => {
  const tmp = tempDir("pipi-daemon-launch-fallback-");
  const home = path.join(tmp, "home");
  const ctrl = await openControl(home, { HOME: tmp, FAKE_DEVIN_DEFAULT_MODEL: "gpt-6-sol-medium" });
  t.after(() => {
    ctrl.client.close();
    try { process.kill(JSON.parse(fs.readFileSync(path.join(home, "daemon.json"), "utf8")).pid, "SIGTERM"); } catch {}
  });
  const fakeDevin = { id: "devin", name: "Devin", command: process.execPath, args: [path.join(__dirname, "..", "dev", "fake-devin-acp.mjs")] };
  await ctrl.call("config", { agents: [{ id: "devin", name: "Devin", driver: "acp", customAgent: fakeDevin }] });

  // `devin/adaptive` does not advertise `speed` or reasoning efforts: stale `modelConfigs`/`thinking` must degrade
  // gracefully instead of failing the newly created personal agent.
  const { session: adaptivePersona } = await ctrl.call("start_session", {
    input: {
      persona: true,
      personaId: "adaptive-agent",
      personaName: "Adaptive",
      agentId: "devin",
      model: "devin/adaptive",
      modelConfigs: { speed: "fast" },
      thinking: "high",
      message: "verify graceful degradation",
    },
  });
  await ctrl.waitUntil(async () => (await ctrl.readMessages(adaptivePersona.id)).lastAnswer?.includes('"model":"adaptive"'), 8000);
  const live = ctrl.sessions.get(adaptivePersona.id);
  assert.notEqual(live?.status, "failed");
  const answer = JSON.parse((await ctrl.readMessages(adaptivePersona.id)).lastAnswer);
  assert.equal(answer.model, "adaptive");
  assert.notEqual(answer.speed, "fast");
});

test("daemon records liveReplay across the full turn even while attached and syncs coarse activity phase", async (t) => {
  const tmp = tempDir("pipi-daemon-livereplay-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const mockBin = writeMockAgent(tmp);

  const ctrl1 = await openControl(homeDir, { HOME: tmp });
  t.after(async () => {
    ctrl1.client.close();
    try {
      const inst = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
      process.kill(inst.pid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl1, mockBin);

  const attached = await ctrl1.call("attach", {
    session: { cwd: workDir, agentId: "pi", agentName: "Pi", driver: "pi", runtimeMode: "full-access" },
  });
  const sid = attached.session.id;

  // Start a slow turn WHILE attached (attached.size > 0), then detach mid-turn.
  ctrl1.client.send({ type: "in", sessionId: sid, line: JSON.stringify({ id: "lr1", type: "prompt", message: "slow:600:full-replay" }) });
  await ctrl1.waitUntil(() => ctrl1.sessions.get(sid)?.status === "working");
  assert.ok(["thinking", "tool", "writing"].includes(ctrl1.sessions.get(sid)?.activity), "working session exposes coarse activity phase");

  await ctrl1.call("detach", { sessionId: sid });

  // Reattach on a second client mid-turn: daemon must replay events recorded from agent_start
  // even though ctrl1 was attached when the turn began.
  const ctrl2 = await openControl(homeDir, { HOME: tmp });
  t.after(() => ctrl2.client.close());
  await ctrl2.call("attach", { session: { id: sid, cwd: workDir, agentId: "pi", driver: "pi" } });
  const replayedStart = await ctrl2.waitUntil(() =>
    ctrl2.events.find((e) => e.type === "out" && e.sessionId === sid && (e.line.includes('"agent_start"') || e.line.includes('"turn_start"'))),
  );
  assert.ok(replayedStart, "reattached client receives liveReplay recorded while original client was attached");

  // Once the run settles, coarse activity clears.
  await ctrl1.waitUntil(() => ctrl1.sessions.get(sid)?.status === "idle");
  assert.equal(ctrl1.sessions.get(sid)?.activity, undefined);
});

test("daemon scopes attach replay frames by attachId while live output stays unscoped", async (t) => {
  const tmp = tempDir("pipi-daemon-attach-scope-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const mockBin = writeMockAgent(tmp);
  const ctrl = await openControl(homeDir, { HOME: tmp, PIPI_DAEMON_POOL: "0" });
  t.after(() => {
    ctrl.client.close();
    try {
      process.kill(JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl, mockBin);

  const first = await ctrl.call("attach", {
    session: { cwd: workDir, agentId: "pi", agentName: "Pi", driver: "pi", runtimeMode: "full-access" },
  });
  const sid = first.session.id;
  ctrl.client.send({ type: "in", sessionId: sid, line: JSON.stringify({ id: "scope-wedge", type: "prompt", message: "wedge:attach-scope" }) });
  await ctrl.waitUntil(() => ctrl.events.some((e) => e.type === "out" && e.sessionId === sid && e.line?.includes('"message_end"')));

  const liveFrames = ctrl.events.filter((e) => e.type === "out" && e.sessionId === sid);
  assert.ok(liveFrames.length >= 4);
  assert.ok(liveFrames.every((e) => e.attachId === undefined), "ordinary live fanout must remain unscoped");
  ctrl.events.length = 0;

  const second = await ctrl.call("attach", { session: { id: sid, cwd: workDir, agentId: "pi", driver: "pi" } });
  await ctrl.waitUntil(() => ctrl.events.filter((e) => e.type === "out" && e.sessionId === sid).length >= 4);
  const replayed = ctrl.events.filter((e) => e.type === "out" && e.sessionId === sid);
  assert.equal(replayed.length, 4, "the wedged turn replays exactly its four already-emitted records");
  assert.ok(replayed.every((e) => e.attachId === second.id), "every replay frame names the attach that asked for it");
  const types = replayed.map((e) => JSON.parse(e.line).type);
  assert.deepEqual(types, ["agent_start", "turn_start", "message_start", "message_end"]);
});

test("session_start worktree default degrades outside git while an explicit worktree request fails clearly", async (t) => {
  const tmp = tempDir("pipi-daemon-worktree-default-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const mockBin = writeMockAgent(tmp);
  const ctrl = await openControl(homeDir, { HOME: tmp });
  t.after(() => {
    ctrl.client.close();
    try {
      process.kill(JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl, mockBin, { worktreeDefault: true });

  const inherited = (
    await ctrl.call("tool", {
      name: "session_start",
      args: { title: "inherited default", agent: "pi", cwd: workDir, message: "echo:shared cwd" },
    })
  ).result;
  await ctrl.waitUntil(async () => (await ctrl.readMessages(inherited.id)).lastAnswer?.includes("echo:"));
  const inheritedSession = ctrl.sessions.get(inherited.id);
  assert.equal(fs.realpathSync(inheritedSession.cwd), fs.realpathSync(workDir));
  assert.equal(inheritedSession.worktree, undefined);
  assert.notEqual(inheritedSession.status, "failed");

  const explicit = (
    await ctrl.call("tool", {
      name: "session_start",
      args: { title: "explicit worktree", agent: "pi", cwd: workDir, worktree: true, message: "echo:nope" },
    })
  ).result;
  await ctrl.waitUntil(() => ctrl.sessions.get(explicit.id)?.status === "failed");
  assert.match(ctrl.sessions.get(explicit.id)?.error || "", /could not create a worktree:.*not a git repository/);
});

test("triggers: MCP tools set them up, `pipi emit` wakes the target with a <pipi-event>, guards and <pipi-noop/> stay silent, and an agent's ceiling binds what it creates", async (t) => {
  const tmp = tempDir("pipi-daemon-triggers-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const mockBin = writeMockAgent(tmp);
  const ctrl = await openControl(homeDir, { HOME: tmp, PIPI_DAEMON_POOL: "0" });
  t.after(() => {
    ctrl.client.close();
    try {
      process.kill(JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl, mockBin);
  const cli = async (...args) => {
    const { stdout } = await execFileAsync(process.execPath, [CLI_SCRIPT, "--home", homeDir, ...args], { env: { ...process.env, HOME: tmp, PIPI_SESSION_ID: "" } });
    return stdout;
  };
  const tool = async (name, args = {}) => (await ctrl.call("tool", { name, args })).result;
  const ledger = async (trigger) => (await ctrl.call("recent_events", { trigger, limit: 20 })).events;
  const storedTrigger = (id) => JSON.parse(fs.readFileSync(path.join(homeDir, "triggers.json"), "utf8")).triggers.find((trigger) => trigger.id === id);

  const hello = ctrl.events.find((e) => e.type === "hello");
  assert.deepEqual(hello.triggers.triggers, [], "the hello carries the automations, none yet");
  assert.equal(hello.triggers.pausedAll, false);

  // The consolidated automations tool covers every action end to end, while hidden legacy aliases keep old callers working.
  const auto = await tool("automations", { action: "create", name: "Auto", source: { type: "topic", topic: "suite.auto" }, prompt: "Inspect it.", once: true, cooldownMs: 10, debounceMs: 5, dedupWindowMs: 1000, maxPerHour: 20, skipIfBusy: true });
  assert.equal(auto.trigger.name, "Auto");
  assert.ok((await tool("automations", { action: "list" })).triggers.some((trigger) => trigger.id === auto.trigger.id));
  const autoHelp = await tool("automations", { action: "help" });
  assert.ok(autoHelp.help.includes("everyMinutes") && autoHelp.help.includes("cron") && autoHelp.help.includes("webhook") && autoHelp.help.includes("{{event.summary}}"));
  const dryRun = await tool("automations", { action: "test", trigger: auto.trigger.id, mode: "dry-run", text: "sample", payload: { n: 1 } });
  assert.equal(dryRun.dryRun, true);
  assert.equal(dryRun.wouldFire, true);
  const updatedAuto = await tool("automations", { action: "update", trigger: auto.trigger.id, enabled: false, name: "Auto updated" });
  assert.equal(updatedAuto.trigger.name, "Auto updated");
  assert.equal(updatedAuto.trigger.enabled, false);
  assert.ok(Array.isArray((await tool("automations", { action: "events", trigger: auto.trigger.id, limit: 5 })).events));
  assert.equal((await tool("automations", { action: "delete", trigger: auto.trigger.id })).deleted, auto.trigger.id);

  // Every create/update hands the model a receipt to show in the chat, and never a webhook's key:
  // the person copies that from the app's own control channel (`triggersSnapshot`).
  assert.match(auto.pipiAutomation.eventId, /^aut_[0-9a-f]{10}$/);
  assert.equal(auto.pipiAutomation.action, "created");
  assert.equal(auto.pipiAutomation.triggerId, auto.trigger.id);
  assert.equal(updatedAuto.pipiAutomation.action, "updated");
  assert.equal(updatedAuto.pipiAutomation.enabled, false);
  const hooked = await tool("automations", { action: "create", name: "Hooked", source: { type: "webhook" }, prompt: "A hook arrived." });
  assert.equal(hooked.pipiAutomation.sourceType, "webhook");
  assert.equal(hooked.pipiAutomation.personaId, "default");
  assert.match(hooked.webhook.url, new RegExp(`^http://127\\.0\\.0\\.1:\\d+/hooks/${hooked.trigger.id}$`));
  assert.equal(hooked.webhook.authHeader, "Authorization: Bearer <secret>");
  assert.equal(hooked.webhook.secretStoredInApp, true);
  assert.equal(hooked.webhook.secret, undefined);
  assert.equal(hooked.webhook.curl, undefined);
  assert.match(hooked.webhook.note, /kept out of model context/);
  const hookedSecret = (await ctrl.call("list_triggers")).triggers.find((trigger) => trigger.id === hooked.trigger.id).source.secret;
  assert.match(hookedSecret, /^whsec_[A-Za-z0-9+/=]{43,}$/, "the full-control snapshot still carries the key for the app to show");
  assert.ok(!JSON.stringify(hooked).includes(hookedSecret), "the signing key never comes back to the model");
  const quietEdit = await tool("automations", { action: "update", trigger: hooked.trigger.id, enabled: false });
  assert.equal(quietEdit.webhook, undefined, "an ordinary edit does not restate the address");
  const rotated = await tool("automations", { action: "update", trigger: hooked.trigger.id, source: { type: "webhook", rotateSecret: true } });
  assert.ok(rotated.webhook?.url);
  const rotatedSecret = (await ctrl.call("list_triggers")).triggers.find((trigger) => trigger.id === hooked.trigger.id).source.secret;
  assert.notEqual(rotatedSecret, hookedSecret, "a rotation really mints a new key");
  assert.ok(!JSON.stringify(rotated).includes(rotatedSecret), "a rotation does not leak the new key either");
  assert.equal((await tool("automations", { action: "delete", trigger: hooked.trigger.id })).deleted, hooked.trigger.id);

  // The scheduled-wake fields are not lost in consolidation: creation carries everyMinutes
  // and skipIfBusy through the daemon, and update resetState really clears the persisted
  // schedule state before the next read rebuilds it.
  const scheduled = await tool("automations", {
    action: "create",
    name: "Consolidated patrol",
    source: { type: "schedule", everyMinutes: 5 },
    prompt: "Patrol the deployment.",
    skipIfBusy: false,
    missedPolicy: "fire-once",
  });
  assert.equal(scheduled.trigger.source.everyMinutes, 5);
  assert.equal(scheduled.trigger.skipIfBusy, false);
  assert.equal(scheduled.trigger.missedPolicy, "fire-once");
  await ctrl.waitUntil(() => storedTrigger(scheduled.trigger.id)?.state?.nextScheduledAt > Date.now());
  const reset = await tool("automations", { action: "update", trigger: scheduled.trigger.id, resetState: true, enabled: false });
  assert.equal(reset.trigger.enabled, false);
  assert.equal(reset.trigger.source.everyMinutes, 5);
  assert.equal(reset.trigger.skipIfBusy, false);
  const resetStored = storedTrigger(scheduled.trigger.id);
  assert.equal(resetStored.state.fireCount, 0);
  assert.equal(resetStored.state.nextScheduledAt, undefined, "resetState discards the stored schedule baseline");
  const rearmed = await tool("automations", { action: "update", trigger: scheduled.trigger.id, enabled: true });
  assert.ok(rearmed.trigger.nextAt > Date.now(), "the schedule rebuilds its next run after the reset");
  assert.equal((await tool("automations", { action: "delete", trigger: scheduled.trigger.id })).deleted, scheduled.trigger.id);

  const legacy = await tool("trigger_create", { name: "Legacy", source: { type: "topic", topic: "suite.legacy" }, prompt: "Inspect it." });
  assert.equal((await tool("trigger_update", { trigger: legacy.trigger.id, enabled: false })).trigger.enabled, false);
  assert.equal((await tool("trigger_test", { trigger: legacy.trigger.id, mode: "dry-run" })).dryRun, true);
  assert.ok(Array.isArray((await tool("events_recent", { trigger: legacy.trigger.id })).events));
  assert.ok((await tool("triggers_list")).triggers.some((trigger) => trigger.id === legacy.trigger.id));
  assert.equal((await tool("trigger_delete", { trigger: legacy.trigger.id })).deleted, legacy.trigger.id);

  // The hidden compatibility aliases pass the same scheduled-wake fields through unchanged.
  const legacySchedule = await tool("trigger_create", { name: "Legacy patrol", source: { type: "schedule", everyMinutes: 5 }, prompt: "Patrol compatibly.", skipIfBusy: false });
  assert.equal(legacySchedule.trigger.source.everyMinutes, 5);
  assert.equal(legacySchedule.trigger.skipIfBusy, false);
  await ctrl.waitUntil(() => storedTrigger(legacySchedule.trigger.id)?.state?.nextScheduledAt > Date.now());
  const legacyReset = await tool("trigger_update", { trigger: legacySchedule.trigger.id, resetState: true, enabled: false });
  assert.equal(legacyReset.trigger.enabled, false);
  assert.equal(legacyReset.trigger.skipIfBusy, false);
  assert.equal(storedTrigger(legacySchedule.trigger.id).state.nextScheduledAt, undefined);
  assert.equal((await tool("trigger_delete", { trigger: legacySchedule.trigger.id })).deleted, legacySchedule.trigger.id);

  const { session: pip } = await ctrl.call("start_session", { input: { persona: true, agentId: "pi", message: "hello" } });
  await ctrl.waitUntil(async () => (await ctrl.readMessages(pip.id)).lastAnswer?.includes("hello"));
  await ctrl.call("mark_read", { sessionId: pip.id });

  // With the person's authority and no target named, a trigger wakes the Super Agent.
  const made = await tool("trigger_create", { name: "Mail", source: { type: "topic", topic: "mail.*" }, prompt: "Summarize this mail for me." });
  assert.equal(made.trigger.target.type, "persona");
  assert.equal(made.trigger.ceiling, "full-access");
  assert.equal(made.trigger.createdBy, "user");
  const mailId = made.trigger.id;
  assert.equal(fs.statSync(path.join(homeDir, "triggers.json")).mode & 0o777, 0o600, "triggers.json is owner-only");
  await ctrl.waitUntil(() => ctrl.events.some((e) => e.type === "triggers" && e.triggers.some((trigger) => trigger.id === mailId)));

  // `pipi emit` end to end: the CLI publishes, the guards pass, Pip wakes on a <pipi-event>.
  const fired = await cli("emit", "mail.new", "--text", "From Ann: lunch on Friday?", "--dedup", "m-1");
  assert.match(fired, /^fired\tMail\t→ /);
  const woken = await ctrl.waitUntil(async () => {
    const read = await ctrl.readMessages(pip.id);
    return read.status === "idle" && read.lastAnswer?.includes("lunch on Friday") ? read : undefined;
  });
  const eventPrompt = woken.messages.findLast((m) => m.role === "user");
  const promptText = eventPrompt.text;
  assert.match(promptText, new RegExp(`^<pipi-event id="evt_[0-9a-f]+" trigger="${mailId}" name="Mail" source="topic" topic="mail.new" at="\\d+"`));
  assert.ok(promptText.includes("Summarize this mail for me."), "the person's own instruction opens the event");
  assert.ok(promptText.trimEnd().endsWith("</pipi-event>"));
  await ctrl.waitUntil(() => ctrl.sessions.get(pip.id)?.unread === true);
  await ctrl.call("mark_read", { sessionId: pip.id });
  assert.equal(fs.statSync(path.join(homeDir, "events.jsonl")).mode & 0o777, 0o600, "the ledger is owner-only");

  // The same event again costs nothing: the dedup guard answers before any model does.
  assert.match(await cli("emit", "mail.new", "--text", "From Ann: lunch on Friday?", "--dedup", "m-1"), /^deduped\tMail/);
  assert.match(await cli("emit", "weather.rain"), /no trigger listens to weather\.rain/);
  const mailEvents = await ledger(mailId);
  assert.deepEqual(mailEvents.map((e) => e.outcome), ["deduped", "fired"]);
  assert.equal(mailEvents[1].targetSessionId, pip.id);
  const listed = await cli("triggers");
  assert.match(listed, new RegExp(`${mailId}\\ton\\ttopic\\tMail\\t→ persona:default`));
  assert.match(await cli("events", "--trigger", mailId), /\tdeduped\tMail\t/);

  // <pipi-noop/>: the agent looked and had nothing for the person — no unread mark, and the ledger says so.
  const quiet = await tool("trigger_create", { name: "Quiet", source: { type: "topic", topic: "quiet.ping" }, prompt: "nothing-to-say" });
  assert.match(await cli("emit", "quiet.ping"), /^fired\tQuiet/);
  await ctrl.waitUntil(async () => (await ledger(quiet.trigger.id))[0]?.noop === true);
  const afterNoop = await ctrl.readMessages(pip.id);
  assert.equal(afterNoop.status, "idle");
  assert.equal(ctrl.sessions.get(pip.id)?.unread, false, "a noop turn leaves no unread mark");
  assert.ok(!afterNoop.messages.some((m) => m.role === "assistant" && m.text.includes("<pipi-noop")), "the marker never reaches the conversation");

  // skipIfBusy is daemon knowledge: a working session target is skipped without penalty, and the wake is in the ledger.
  const { session: busyTarget } = await ctrl.call("start_session", { input: { agentId: "pi", cwd: workDir, title: "Busy target", message: "slow:900:occupied" } });
  await ctrl.waitUntil(() => ctrl.sessions.get(busyTarget.id)?.status === "working");
  const busyWake = await tool("trigger_create", { name: "Busy wake", source: { type: "topic", topic: "busy.ping" }, target: { type: "session", sessionId: busyTarget.id }, prompt: "Check the busy target.", skipIfBusy: true });
  assert.match(await cli("emit", "busy.ping"), /^skipped_busy	Busy wake/);
  const busyEntry = (await ledger(busyWake.trigger.id))[0];
  assert.equal(busyEntry.outcome, "skipped_busy");
  assert.match(busyEntry.reason, /working|blocked/);
  await ctrl.waitUntil(async () => (await ctrl.readMessages(busyTarget.id)).status === "idle");
  assert.ok(!(await ctrl.readMessages(busyTarget.id)).messages.some((m) => m.role === "user" && String(m.text ?? m.content).includes("<pipi-event")), "a skipped busy wake is not queued behind the run");

  // A session target that is gone permanently pauses the trigger instead of spinning on every event.
  const goneWake = await tool("trigger_create", { name: "Gone target", source: { type: "topic", topic: "gone.ping" }, target: { type: "session", sessionId: "s_missing" }, prompt: "This cannot land." });
  assert.match(await cli("emit", "gone.ping"), /^error	Gone target/);
  const goneNow = await ctrl.waitUntil(async () => (await ctrl.call("list_triggers")).triggers.find((trigger) => trigger.id === goneWake.trigger.id && !trigger.enabled));
  assert.equal(goneNow.disabledReason, "Target session no longer exists");

  // A failed event turn reporting a provider limit backs the trigger off; the next event is muted before delivery.
  const limited = await tool("trigger_create", { name: "Limited", source: { type: "topic", topic: "limited.ping" }, prompt: "fail-event:provider usage_limit exceeded (429)" });
  assert.match(await cli("emit", "limited.ping"), /^fired	Limited/);
  const backedOff = await ctrl.waitUntil(async () => (await ctrl.call("list_triggers")).triggers.find((trigger) => trigger.id === limited.trigger.id && trigger.backoffUntil > Date.now()));
  assert.ok(backedOff.backoffUntil > Date.now());
  assert.match(await cli("emit", "limited.ping"), /^rate_limited	Limited/);
  const limitedEvents = await ledger(limited.trigger.id);
  assert.deepEqual(limitedEvents.map((entry) => entry.outcome), ["rate_limited", "fired"]);

  // The CLI creates a recurring wake without hand-writing JSON, and baseline testing explains it.
  const createdOut = await cli("triggers", "create", "--name", "Patrol", "--every", "15", "--prompt", "Check the deployment.", "--persona", "default", "--missed", "fire-once");
  const patrolId = createdOut.trim().split("\t")[0];
  assert.match(createdOut, /^trg_[0-9a-f]+\ton\tPatrol\tnext /);
  const patrol = (await ctrl.call("list_triggers")).triggers.find((trigger) => trigger.id === patrolId);
  assert.equal(patrol.source.everyMinutes, 15);
  assert.equal(patrol.missedPolicy, "fire-once");
  assert.equal(patrol.skipIfBusy, true);
  const baseline = JSON.parse(await cli("triggers", "test", patrolId, "--mode", "baseline"));
  assert.equal(baseline.schedule, "every 15 minutes");
  assert.equal(baseline.nextAtMs, patrol.nextAt);
  assert.match(await cli("triggers", "rm", patrolId), new RegExp(`removed ${patrolId}`));

  // A webhook: the secret is shown to the person, never to an agent's listing; the wrong one is refused.
  const hook = (await ctrl.call("create_trigger", { trigger: { name: "Deploys", source: { type: "webhook" }, target: { type: "persona" }, prompt: "A deploy finished." } })).trigger;
  assert.match(hook.source.secret, /^whsec_[A-Za-z0-9+/=]{43,}$/);
  assert.match(hook.webhook.url, new RegExp(`^http://127\\.0\\.0\\.1:\\d+/hooks/${hook.id}$`));
  const agentView = (await tool("triggers_list")).triggers.find((trigger) => trigger.id === hook.id);
  assert.equal(agentView.source.secret, undefined);
  assert.ok(!JSON.stringify(agentView).includes(hook.source.secret));
  const refused = await fetch(hook.webhook.url, { method: "POST", headers: { authorization: "Bearer whsec_wrong" }, body: "{}" });
  assert.equal(refused.status, 401);
  assert.equal((await fetch(hook.webhook.url)).status, 405);
  const accepted = await fetch(hook.webhook.url, { method: "POST", headers: { authorization: `Bearer ${hook.source.secret}`, "content-type": "application/json" }, body: JSON.stringify({ summary: "api deployed to prod" }) });
  assert.equal(accepted.status, 202);
  await ctrl.waitUntil(async () => (await ctrl.readMessages(pip.id)).lastAnswer?.includes("api deployed to prod"));
  await ctrl.waitUntil(async () => (await ctrl.readMessages(pip.id)).status === "idle");

  // An agent never grants a trigger more than it holds: no unattended shell below full access,
  // and what its trigger starts runs under its own ceiling whatever the target asks for.
  const { session: coder } = await ctrl.call("start_session", {
    input: {
      agentId: "pi",
      cwd: workDir,
      title: "Coder",
      runtimeMode: "approval-required",
      message: `mcp:trigger_create:${JSON.stringify({ name: "Cmd", source: { type: "command", command: "echo hi" }, prompt: "x" })}`,
    },
  });
  const denied = await ctrl.waitUntil(async () => {
    const read = await ctrl.readMessages(coder.id);
    return read.status === "idle" && read.lastAnswer?.includes("isError") ? JSON.parse(read.lastAnswer) : undefined;
  });
  assert.equal(denied.isError, true);
  assert.match(denied.text, /only a full-access session/);
  await ctrl.call("send", {
    sessionId: coder.id,
    message: `mcp:trigger_create:${JSON.stringify({ name: "Job", source: { type: "topic", topic: "job.run" }, target: { type: "spawn", agent: "pi", cwd: workDir, runtimeMode: "full-access" }, prompt: "Run the job." })}`,
  });
  const job = await ctrl.waitUntil(async () => (await ctrl.call("list_triggers")).triggers.find((trigger) => trigger.name === "Job"));
  assert.equal(job.ceiling, "approval-required");
  assert.equal(job.createdBy, coder.id);
  assert.match(await cli("emit", "job.run", "--json", JSON.stringify({ build: 7 })), /^fired\tJob\t→ s_/);
  const spawned = await ctrl.waitUntil(() => [...ctrl.sessions.values()].find((s) => s.triggerId === job.id));
  assert.equal(spawned.title, "Job");
  assert.equal(spawned.runtimeMode, "approval-required", "a spawned session never exceeds its trigger's ceiling");
  assert.equal(spawned.parentId, undefined, "an event's session is the person's, not a child of whoever set the trigger");
  const ran = await ctrl.waitUntil(async () => {
    const read = await ctrl.readMessages(spawned.id);
    return read.status === "idle" && read.lastAnswer?.includes("Run the job.") ? read : undefined;
  });
  assert.ok(ran.lastAnswer.includes('"build": 7') || ran.lastAnswer.includes('"build":7'), "the payload rides in the event");

  // The kill switch: paused, nothing wakes and the ledger says why.
  assert.match(await cli("triggers", "pause-all"), /all automations paused/);
  assert.match(await cli("emit", "mail.new", "--text", "another"), /^paused\tMail/);
  assert.match(await cli("triggers", "resume-all"), /automations resumed/);
  assert.match(await cli("triggers", "disable", mailId), new RegExp(`${mailId}\\toff\\tMail`));
  assert.match(await cli("emit", "mail.new", "--text", "another"), /no trigger listens/);
  assert.match(await cli("triggers", "rm", mailId), new RegExp(`removed ${mailId}`));
  assert.equal((await ctrl.call("list_triggers")).triggers.some((trigger) => trigger.id === mailId), false);
});

test("triggers: an unnamed persona target follows the calling Super Agent, and a plain session must name one", async (t) => {
  const tmp = tempDir("pipi-daemon-persona-target-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const mockBin = writeMockAgent(tmp);
  const ctrl = await openControl(homeDir, { HOME: tmp, PIPI_DAEMON_POOL: "0" });
  t.after(() => {
    ctrl.client.close();
    try {
      process.kill(JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl, mockBin);

  const start = async (input) => {
    const { session } = await ctrl.call("start_session", { input });
    await ctrl.waitUntil(async () => (await ctrl.readMessages(session.id)).lastAnswer?.includes("hello"));
    return session;
  };
  /** One prompt to a live session whose mock agent then calls the automations tool as itself. */
  const ask = async (sessionId, args) => {
    const before = (await ctrl.readMessages(sessionId)).messages.length;
    await ctrl.call("send", { sessionId, message: `mcp:automations:${JSON.stringify(args)}` });
    const answer = await ctrl.waitUntil(async () => {
      const read = await ctrl.readMessages(sessionId);
      return read.status === "idle" && read.messages.length > before ? read.lastAnswer : undefined;
    });
    return JSON.parse(answer);
  };
  const triggers = async () => (await ctrl.call("list_triggers")).triggers;
  const ledger = async (trigger) => (await ctrl.call("recent_events", { trigger, limit: 10 })).events;

  const researcher = await start({ persona: true, personaId: "researcher", personaName: "Researcher", agentId: "pi", message: "hello" });
  const pip = await start({ persona: true, personaId: "default", personaName: "Pip", agentId: "pi", message: "hello" });
  const plain = await start({ agentId: "pi", cwd: workDir, title: "Plain session", message: "hello" });

  // A non-default Super Agent naming a persona target without naming one keeps its own watch.
  const made = await ask(researcher.id, { action: "create", name: "Paper feed", source: { type: "topic", topic: "papers.new" }, target: { type: "persona" }, prompt: "Read the paper." });
  assert.equal(made.isError, false, made.text);
  const created = JSON.parse(made.text);
  assert.equal(created.trigger.target.personaId, "researcher");
  assert.equal(created.pipiAutomation.personaId, "researcher", "the chat receipt names the Super Agent that owns it");
  assert.equal((await triggers()).find((trigger) => trigger.id === created.trigger.id).target.personaId, "researcher");

  // …and the fired event really lands there, never in Pip's conversation.
  await ctrl.call("emit_event", { topic: "papers.new", text: "Attention is all you need" });
  await ctrl.waitUntil(async () => (await ctrl.readMessages(researcher.id)).lastAnswer?.includes("Attention is all you need"));
  assert.equal((await ledger(created.trigger.id))[0].targetSessionId, researcher.id);
  assert.ok(
    !(await ctrl.readMessages(pip.id)).messages.some((message) => message.role === "user" && message.text.includes("Attention is all you need")),
    "Pip never inherits the calling agent's watch",
  );

  // An update that names the persona target without the persona keeps following its caller.
  const legacy = (await ctrl.call("create_trigger", { trigger: { name: "Person's watch", source: { type: "topic", topic: "legacy.watch" }, target: { type: "persona" }, prompt: "Legacy." } })).trigger;
  assert.equal(legacy.target.personaId, "default", "the person's own channel records the default Super Agent the app shows");
  const moved = await ask(researcher.id, { action: "update", trigger: legacy.id, target: { type: "persona" } });
  assert.equal(moved.isError, false, moved.text);
  assert.equal(JSON.parse(moved.text).trigger.target.personaId, "researcher");
  await ctrl.call("emit_event", { topic: "legacy.watch", text: "moved watch" });
  await ctrl.waitUntil(async () => (await ledger(legacy.id)).some((entry) => entry.targetSessionId === researcher.id));

  // A plain session cannot inherit one: it is told to name one, and nothing is retargeted.
  const refusedCreate = await ask(plain.id, { action: "create", name: "Nope", source: { type: "topic", topic: "nope.watch" }, target: { type: "persona" }, prompt: "x" });
  assert.equal(refusedCreate.isError, true);
  assert.match(refusedCreate.text, /target\.personaId is required when target\.type is 'persona' and the caller is not a Super Agent/);
  const refusedUpdate = await ask(plain.id, { action: "update", trigger: created.trigger.id, target: { type: "persona" } });
  assert.equal(refusedUpdate.isError, true);
  assert.match(refusedUpdate.text, /target\.personaId is required/);
  assert.equal((await triggers()).find((trigger) => trigger.id === created.trigger.id).target.personaId, "researcher", "a refused update changes nothing");

  // Naming one explicitly still works from any caller.
  const explicit = await ask(plain.id, { action: "create", name: "Explicit", source: { type: "topic", topic: "explicit.watch" }, target: { type: "persona", personaId: "default" }, prompt: "x" });
  assert.equal(explicit.isError, false, explicit.text);
  assert.equal(JSON.parse(explicit.text).trigger.target.personaId, "default");

  // With no target named at all, the caller itself is still the target.
  const own = await ask(plain.id, { action: "create", name: "Own", source: { type: "topic", topic: "own.watch" }, prompt: "x" });
  assert.deepEqual(JSON.parse(own.text).trigger.target, { type: "session", sessionId: plain.id });
  const mine = await ask(pip.id, { action: "create", name: "Pip's", source: { type: "topic", topic: "pip.watch" }, prompt: "x" });
  assert.equal(JSON.parse(mine.text).trigger.target.personaId, "default");
});

test("an enabled trigger keeps the daemon up with no window, survives a restart, and pausing lets the daemon go", async (t) => {
  const tmp = tempDir("pipi-daemon-trigger-linger-");
  const homeDir = path.join(tmp, "home");
  const mockBin = writeMockAgent(tmp);
  const env = { HOME: tmp, PIPI_DAEMON_POOL: "0", PIPI_DAEMON_IDLE_EXIT_MS: "250" };
  const ctrl = await openControl(homeDir, env);
  const pidOf = () => JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid;
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const gone = async (pid, timeoutMs = 5000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && alive(pid)) await new Promise((r) => setTimeout(r, 25));
    return !alive(pid);
  };
  let pid = pidOf();
  t.after(() => {
    try {
      process.kill(pid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl, mockBin);
  await ctrl.call("config", { linger: false });
  const { trigger } = await ctrl.call("create_trigger", { trigger: { name: "New year", source: { type: "schedule", cron: "0 0 1 1 *" }, target: { type: "persona" }, prompt: "Happy new year." } });
  assert.ok(trigger.nextAt > Date.now(), "a schedule says when it fires next");

  // No window, no run, linger off: only the trigger holds the daemon.
  ctrl.client.close();
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(alive(pid), true, "the daemon stays up to watch");

  // A restart (an update, a reboot) brings the trigger back from triggers.json.
  process.kill(pid, "SIGTERM");
  assert.equal(await gone(pid), true);
  const again = await openControl(homeDir, env);
  pid = pidOf();
  const restored = again.events.find((e) => e.type === "hello").triggers.triggers;
  assert.deepEqual(restored.map((item) => [item.id, item.name, item.enabled]), [[trigger.id, "New year", true]]);
  await again.call("config", { linger: false });
  again.client.close();
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(alive(pid), true, "the restored trigger holds the new daemon too");

  // Paused from the CLI — never a window — the daemon has nothing left to wait for.
  await execFileAsync(process.execPath, [CLI_SCRIPT, "--home", homeDir, "triggers", "pause-all"], { env: { ...process.env, ...env, PIPI_SESSION_ID: "" } });
  assert.equal(await gone(pid), true, "the daemon exits once nothing is watching");
});

test("get_entries tail follows the active leafId branch and only marks truncation it made", async (t) => {
  const tmp = tempDir("pipi-daemon-pi-tail-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  // A Pi `/tree` switch leaves older branches after the active leaf in the file.
  const entries = [
    { type: "model_change", id: "m1", parentId: null, provider: "acme", modelId: "m-1" },
    { type: "thinking_level_change", id: "t1", parentId: "m1", thinkingLevel: "high" },
    { type: "message", id: "u1", parentId: "t1", message: { role: "user", content: [{ type: "text", text: "root" }], timestamp: 1 } },
    { type: "message", id: "a1", parentId: "u1", message: { role: "assistant", content: [{ type: "text", text: "root answer" }], timestamp: 2 } },
    // Active branch chosen by leafId.
    { type: "message", id: "cu3", parentId: "a1", message: { role: "user", content: [{ type: "text", text: "active branch" }], timestamp: 3 } },
    { type: "message", id: "ca3", parentId: "cu3", message: { role: "assistant", content: [{ type: "text", text: "active answer" }], timestamp: 4 } },
    // A stale branch left after it in the file.
    { type: "message", id: "bu2", parentId: "a1", message: { role: "user", content: [{ type: "text", text: "stale branch" }], timestamp: 5 } },
    { type: "message", id: "ba2", parentId: "bu2", message: { role: "assistant", content: [{ type: "text", text: "stale answer" }], timestamp: 6 } },
  ];
  const mockBin = writeMockAgent(tmp, { entries, leafId: "ca3" });
  const ctrl = await openControl(homeDir, { HOME: tmp, PIPI_DAEMON_POOL: "0" });
  t.after(() => {
    ctrl.client.close();
    try {
      const inst = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
      process.kill(inst.pid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl, mockBin);
  const attached = await ctrl.call("attach", {
    session: { cwd: workDir, agentId: "pi", agentName: "Pi", driver: "pi", runtimeMode: "full-access" },
  });
  const sid = attached.session.id;
  const ask = async (id, tailMessages) => {
    ctrl.events.length = 0;
    ctrl.client.send({ type: "in", sessionId: sid, line: JSON.stringify({ id, type: "get_entries", tailMessages }) });
    const out = await ctrl.waitUntil(() => ctrl.events.find((e) => e.type === "out" && e.sessionId === sid && e.line?.includes(`"id":"${id}"`)));
    return JSON.parse(out.line);
  };

  // Metadata entries inflate the file past the limit while the active branch's
  // messages fit: never offer to load history that is already all there.
  const whole = await ask("ge-whole", 4);
  assert.equal(whole.data.truncatedHead, undefined);
  assert.deepEqual(whole.data.entries.map((entry) => entry.id), ["m1", "t1", "u1", "a1", "cu3", "ca3"]);

  const cut = await ask("ge-cut", 2);
  assert.equal(cut.data.truncatedHead, true);
  assert.deepEqual(cut.data.entries.map((entry) => entry.id), ["cu3", "ca3"], "the stale branch after the leaf is not shown");
  assert.equal(cut.data.entries[0].parentId, null, "the kept window is rooted at its first turn");
});

test("get_messages tailMessages keeps an oversized turn whole instead of cutting it in half", async (t) => {
  const tmp = tempDir("pipi-daemon-tail-turn-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const mockBin = writeMockAgent(tmp);
  const ctrl = await openControl(homeDir, { HOME: tmp, PIPI_DAEMON_POOL: "0" });
  t.after(() => {
    ctrl.client.close();
    try {
      const inst = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
      process.kill(inst.pid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl, mockBin);

  // One short turn, then a turn of 64 messages: an external bridge
  // (`tailMessagesAtTurnBoundary`) hands back more messages than asked for
  // rather than cutting that turn, and the daemon must answer the same way.
  const messages = [
    { role: "user", content: [{ type: "text", text: "earlier prompt" }], timestamp: 1 },
    { role: "assistant", content: [{ type: "text", text: "earlier answer" }], stopReason: "stop", timestamp: 2 },
    { role: "user", content: [{ type: "text", text: "a very long tool turn" }], timestamp: 3 },
  ];
  for (let at = 0; at < 62; at++) {
    messages.push(
      at % 2 === 0
        ? { role: "assistant", content: [{ type: "toolCall", id: `call-${at}`, name: "read", arguments: { path: `f${at}.ts` } }], stopReason: "toolUse", timestamp: 10 + at }
        : { role: "toolResult", toolCallId: `call-${at - 1}`, toolName: "read", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 10 + at },
    );
  }
  messages.push({ role: "assistant", content: [{ type: "text", text: "the turn's answer" }], stopReason: "stop", timestamp: 100 });
  const file = path.join(workDir, "long-turn.jsonl");
  fs.writeFileSync(file, `${messages.map((message) => JSON.stringify({ type: "message", message })).join("\n")}\n`);

  const attached = await ctrl.call("attach", {
    session: { cwd: workDir, agentId: "pi", agentName: "Pi", driver: "pi", runtimeMode: "full-access", file },
  });
  const sid = attached.session.id;
  ctrl.events.length = 0;
  ctrl.client.send({ type: "in", sessionId: sid, line: JSON.stringify({ id: "gm-tail", type: "get_messages", tailMessages: 60 }) });
  const out = await ctrl.waitUntil(() => ctrl.events.find((e) => e.type === "out" && e.sessionId === sid && e.line?.includes('"id":"gm-tail"')));
  const record = JSON.parse(out.line);
  const tail = record.data.messages;
  assert.equal(record.data.truncatedHead, true, "older history is above the window");
  assert.notEqual(messages[messages.length - 60].role, "user", "the count alone would have started mid-turn");
  assert.equal(tail.length, 64, "the whole oversized turn is kept, not cut to the count");
  assert.equal(tail[0].role, "user", "the window opens on the prompt that starts the turn");
  assert.equal(tail[0].content[0].text, "a very long tool turn");
  assert.deepEqual(tail.map((message) => message.role), messages.slice(2).map((message) => message.role));

  const ask = async (id, type, args = {}) => {
    ctrl.client.send({ type: "in", sessionId: sid, line: JSON.stringify({ id, type, ...args }) });
    return JSON.parse((await ctrl.waitUntil(() => ctrl.events.find((e) => e.type === "out" && e.line?.includes(`"id":"${id}"`)))).line).data;
  };
  const oldState = await ask("original-count", "get_state");
  assert.equal(oldState.historyWatermark.messageCount, messages.length);
  const other = path.join(workDir, "switched.jsonl");
  const wake = { role: "assistant", turnStart: true, content: [{ type: "text", text: "waking on my own" }], timestamp: 101 };
  const newMessages = [messages[0], messages[1], wake, messages.at(-1)];
  fs.writeFileSync(other, newMessages.map((message) => JSON.stringify({ type: "message", message }) + "\n").join(""));
  await ask("switch-for-count", "switch_session", { sessionPath: other });
  const switched = await ask("switched-count", "get_messages", { tailTurns: 1 });
  assert.equal(switched.historyWatermark.messageCount, newMessages.length, "a hot switch never reuses the previous state count");
  assert.equal(switched.historyWatermark.file, other);
  assert.deepEqual(switched.messages, newMessages.slice(2), "native snapshots count canonical turns, not only user messages");
});

test("get_entries tail says nothing is missing when one turn fills the window", async (t) => {
  const tmp = tempDir("pipi-daemon-tail-single-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  // A single turn of five messages: walking back from the count reaches the
  // file's top, so the whole branch is kept and nothing was left out.
  const entries = [
    { type: "message", id: "u1", parentId: null, message: { role: "user", content: [{ type: "text", text: "only turn" }], timestamp: 1 } },
    { type: "message", id: "a1", parentId: "u1", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "a" } }], timestamp: 2 } },
    { type: "message", id: "r1", parentId: "a1", message: { role: "toolResult", toolCallId: "c1", toolName: "read", content: [{ type: "text", text: "ok" }], timestamp: 3 } },
    { type: "message", id: "a2", parentId: "r1", message: { role: "assistant", content: [{ type: "toolCall", id: "c2", name: "read", arguments: { path: "b" } }], timestamp: 4 } },
    { type: "message", id: "a3", parentId: "a2", message: { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop", timestamp: 5 } },
  ];
  const mockBin = writeMockAgent(tmp, { entries, leafId: "a3" });
  const ctrl = await openControl(homeDir, { HOME: tmp, PIPI_DAEMON_POOL: "0" });
  t.after(() => {
    ctrl.client.close();
    try {
      const inst = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
      process.kill(inst.pid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl, mockBin);
  const attached = await ctrl.call("attach", {
    session: { cwd: workDir, agentId: "pi", agentName: "Pi", driver: "pi", runtimeMode: "full-access" },
  });
  const sid = attached.session.id;
  ctrl.events.length = 0;
  ctrl.client.send({ type: "in", sessionId: sid, line: JSON.stringify({ id: "ge-single", type: "get_entries", tailMessages: 2 }) });
  const out = await ctrl.waitUntil(() => ctrl.events.find((e) => e.type === "out" && e.sessionId === sid && e.line?.includes('"id":"ge-single"')));
  const record = JSON.parse(out.line);
  assert.deepEqual(record.data.entries.map((entry) => entry.id), ["u1", "a1", "r1", "a2", "a3"]);
  assert.equal(record.data.truncatedHead, undefined, "nothing was left out, so nothing is offered to load");
});

test("read_file_tail reads an older window ending at endOffsetBytes", async (t) => {
  const tmp = tempDir("pipi-daemon-tail-window-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const ctrl = await openControl(homeDir, { HOME: tmp, PIPI_DAEMON_POOL: "0" });
  t.after(() => {
    ctrl.client.close();
    try {
      const inst = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
      process.kill(inst.pid, "SIGTERM");
    } catch {}
  });

  const file = path.join(workDir, "long.jsonl");
  const lines = [JSON.stringify({ type: "session", version: 3, id: "long", timestamp: "2026-01-01T00:00:00.000Z", cwd: workDir })];
  for (let at = 0; at < 200; at++) {
    lines.push(
      JSON.stringify({
        type: "message",
        id: String(at),
        parentId: at ? String(at - 1) : null,
        message: { role: "user", content: [{ type: "text", text: `line-${at}-${"x".repeat(200)}` }], timestamp: at },
      }),
    );
  }
  fs.writeFileSync(file, `${lines.join("\n")}\n`);
  const size = fs.statSync(file).size;
  const middle = Math.floor(size / 2);
  const window = await ctrl.call("read_file_tail", { path: file, maxBytes: 4096, endOffsetBytes: middle });
  assert.equal(window.totalBytes, size);
  assert.equal(window.endOffsetBytes, middle);
  assert.equal(window.headLine, JSON.stringify({ type: "session", version: 3, id: "long", timestamp: "2026-01-01T00:00:00.000Z", cwd: workDir }));
  const end = window.tailOffsetBytes + Buffer.byteLength(window.tailText, "utf8");
  assert.ok(end <= middle, "the returned window never passes its requested end");
  assert.ok(window.tailOffsetBytes > 0, "an older window starts after the file header");
  assert.ok(!window.tailText.includes("line-199-"), "the file's tail is not re-read");

  // No `endOffsetBytes`: the same read still answers the newest window.
  const tail = await ctrl.call("read_file_tail", { path: file, maxBytes: 4096 });
  assert.equal(tail.endOffsetBytes, size);
  assert.ok(tail.tailOffsetBytes > middle);
});

test("a waiting question reaches the attached client live, and every attach after it until it is answered", async (t) => {
  const tmp = tempDir("pipi-daemon-dialog-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const mockBin = writeMockAgent(tmp);

  const ctrl = await openControl(homeDir, { HOME: tmp });
  t.after(async () => {
    ctrl.client.close();
    try {
      const inst = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
      process.kill(inst.pid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl, mockBin);

  const attached = await ctrl.call("attach", {
    session: { cwd: workDir, agentId: "pi", agentName: "Pi", driver: "pi", runtimeMode: "full-access" },
  });
  const sid = attached.session.id;

  /** Joins `sid` under a known request id, so the frames scoped to this attach can be read. */
  const attachWith = async (id) => {
    ctrl.events.length = 0;
    ctrl.client.send({ id, type: "attach", session: { id: sid, cwd: workDir, agentId: "pi", driver: "pi" } });
    const reply = await ctrl.waitUntil(() => ctrl.events.find((e) => e.id === id && e.type === "attached"));
    return { reply, frames: () => ctrl.events.slice() };
  };
  const replayOf = (frames, attachId) =>
    frames.find((e) => e.type === "out" && e.sessionId === sid && e.attachId === attachId && e.line?.includes('"extension_ui_request"'));

  // The client already looking at the session hears the question as it is asked.
  ctrl.client.send({ type: "in", sessionId: sid, line: JSON.stringify({ id: "p1", type: "prompt", message: "block:approve me" }) });
  const live = await ctrl.waitUntil(() =>
    ctrl.events.find((e) => e.type === "out" && e.sessionId === sid && e.attachId === undefined && e.line?.includes('"extension_ui_request"')),
  );
  const asked = JSON.parse(live.line.trim());
  assert.equal(asked.method, "confirm");
  assert.equal(ctrl.sessions.get(sid)?.status, "blocked");
  await ctrl.call("detach", { sessionId: sid });

  // Detached and reattached, the daemon hands the same question to the attach that joins it.
  const first = await attachWith("a1");
  assert.deepEqual(JSON.parse(replayOf(first.frames(), "a1").line.trim()), asked, "the attach is handed the question still waiting");
  await ctrl.call("detach", { sessionId: sid });

  // And again on the next one: only an answer retires it.
  const second = await attachWith("a2");
  assert.deepEqual(JSON.parse(replayOf(second.frames(), "a2").line.trim()), asked, "a second attach is handed it again");
  ctrl.client.send({ type: "in", sessionId: sid, line: JSON.stringify({ type: "extension_ui_response", id: asked.id, confirmed: true }) });
  await ctrl.waitUntil(() => ctrl.sessions.get(sid)?.status === "idle");
  await ctrl.call("detach", { sessionId: sid });

  const third = await attachWith("a3");
  assert.equal(third.reply.type, "attached");
  assert.equal(replayOf(third.frames(), "a3"), undefined, "an answered question is never replayed");
  assert.equal(
    third.frames().some((e) => e.type === "out" && e.line?.includes('"extension_ui_request"') && e.line.includes(asked.id)),
    false,
  );
});

test("Pi persona get_entries overlays message_edit versions and scrubs silent edit replies", async (t) => {
  const tmp = tempDir("pipi-pi-entries-edit-");
  const homeDir = path.join(tmp, "home");
  const env = { HOME: tmp, PI_CODING_AGENT_DIR: path.join(tmp, "agent") };
  const mock = writeMockAgent(tmp, { dynamicEntries: true });
  const ctrl = await openControl(homeDir, env);
  t.after(() => {
    ctrl.client.close();
    try { process.kill(JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid, "SIGTERM"); } catch {}
  });
  await configureMockAgents(ctrl, mock);

  const started = await ctrl.call("start_session", { input: { persona: true, agentId: "pi", runtimeMode: "full-access" } });
  const sid = started.session.id;
  await ctrl.call("attach", { session: { id: sid } });

  const records = () => ctrl.events.filter((e) => e.type === "out" && e.sessionId === sid).map((e) => JSON.parse(e.line));
  const run = async (message, id) => {
    ctrl.events.length = 0;
    ctrl.client.send({ type: "in", sessionId: sid, line: JSON.stringify({ id, type: "prompt", message }) });
    await ctrl.waitUntil(() => records().some((r) => r.type === "agent_settled"));
  };

  await run("Initial question", "u1");
  await ctrl.waitUntil(() => ctrl.sessions.get(sid)?.file);
  ctrl.events.length = 0;
  await ctrl.call("send", {
    sessionId: sid,
    message: '<pipi-message from="s_child" title="Worker" agent="Pi" status="idle">edit-silent:Edited via Pi MCP</pipi-message>',
  });
  await ctrl.waitUntil(() => records().some((r) => r.type === "agent_settled"));
  assert.ok(records().some((r) => r.type === "message_edit"), "background edit-silent turn should emit message_edit");

  ctrl.events.length = 0;
  ctrl.client.send({ type: "in", sessionId: sid, line: JSON.stringify({ id: "ge", type: "get_entries" }) });
  await ctrl.waitUntil(() => records().some((r) => r.id === "ge"));
  const resp = records().find((r) => r.id === "ge");
  const editedEntry = resp.data.entries.find((e) => e.message?.versions);
  assert.ok(editedEntry, "get_entries should include overlaid versions on Pi persona");
  assert.equal(editedEntry.message.versions.length, 2);
  assert.ok(editedEntry.message.versions[0].content.startsWith("echo:") && editedEntry.message.versions[0].content.includes("Initial question"));
  assert.equal(editedEntry.message.versions[1].content, "Edited via Pi MCP");
  assert.equal(editedEntry.message.content.find((b) => b.type === "text")?.text, "Edited via Pi MCP");
  const trailingSilent = resp.data.entries.at(-1)?.message;
  assert.equal(trailingSilent?.silentEdit, true);
  assert.equal(trailingSilent?.content.find((b) => b.type === "text")?.text, "");
});



test("liveReplay over one megabyte sheds deltas but keeps structural finalization", async (t) => {
  const tmp = tempDir("pipi-livereplay-overflow-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const mock = writeMockAgent(tmp);
  const ctrl = await openControl(homeDir, { HOME: tmp });
  let second;
  t.after(() => {
    ctrl.client.close();
    second?.client.close();
    try { process.kill(JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid, "SIGTERM"); } catch {}
  });
  await configureMockAgents(ctrl, mock);
  const attached = await ctrl.call("attach", { session: { cwd: workDir, agentId: "pi", agentName: "Pi", driver: "pi", runtimeMode: "full-access" } });
  const sid = attached.session.id;
  ctrl.client.send({ type: "in", sessionId: sid, line: JSON.stringify({ id: "overflow", type: "prompt", message: "overflow:900" }) });
  await ctrl.waitUntil(() => ctrl.events.some((e) => e.type === "out" && e.sessionId === sid && e.line?.includes("overflow final answer")));
  second = await openControl(homeDir, { HOME: tmp });
  const again = await second.call("attach", { session: { id: sid, cwd: workDir, agentId: "pi", driver: "pi" } });
  assert.equal(again.liveReplayOverflowed, undefined, "a long stream without missing structural events is not an overflow");
  await second.waitUntil(() => second.events.some((e) => e.type === "out" && e.sessionId === sid && e.attachId === again.id));
  const replayed = second.events.filter((e) => e.type === "out" && e.sessionId === sid && e.attachId === again.id).map((e) => JSON.parse(e.line));
  const types = replayed.map((r) => r.type);
  assert.ok(types.includes("agent_start"), "overflow never wipes the turn boundary");
  assert.ok(types.includes("message_start"), "overflow keeps message structure");
  assert.ok(types.includes("message_end"), "overflow keeps the finalizing full message");
  assert.ok(replayed.some((r) => r.type === "message_end" && r.message?.content?.[0]?.text === "overflow final answer"), "final content survives replay");
  const deltaCount = replayed.filter((r) => r.type === "message_update").length;
  assert.ok(deltaCount < 80, `streaming deltas were shed rather than disabling replay (${deltaCount})`);
  await ctrl.waitUntil(() => ctrl.sessions.get(sid)?.status === "idle");
});

test("native history cuts include one complete pending assistant after structural replay eviction", async (t) => {
  const tmp = tempDir("pipi-native-snapshot-cut-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const ctrl = await openControl(homeDir, { HOME: tmp });
  t.after(() => {
    ctrl.client.close();
    try { process.kill(JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid, "SIGTERM"); } catch {}
  });
  await configureMockAgents(ctrl, writeMockAgent(tmp, { dynamicEntries: true }));
  const spec = { cwd: workDir, agentId: "pi", agentName: "Pi", driver: "pi" };
  const { session } = await ctrl.call("attach", { session: spec });
  const send = (cmd) => ctrl.client.send({ type: "in", sessionId: session.id, line: JSON.stringify(cmd) });
  const query = async (id, type) => {
    send({ id, type, tailTurns: 1 });
    const out = await ctrl.waitUntil(() => ctrl.events.find((e) => e.type === "out" && e.line.includes(`"id":"${id}"`)));
    return JSON.parse(out.line).data;
  };
  send({ id: "p-cut", type: "prompt", message: "native-snapshot-cut" });
  await ctrl.waitUntil(() => ctrl.events.some((e) => e.type === "out" && e.line.includes("hold-native")));
  await ctrl.call("detach", { sessionId: session.id });
  const again = await ctrl.call("attach", { session: { ...spec, id: session.id } });
  assert.equal(again.liveReplayOverflowed, true);
  const tree = await query("native-tree", "get_entries");
  const flat = await query("native-flat", "get_messages");
  assert.deepEqual(flat.messages, [...tree.entries.map((entry) => entry.message), tree.pending]);
  assert.deepEqual(flat.messages.map((msg) => msg.role), ["user", "assistant", "assistant", "assistant"]);
  assert.equal(tree.pending.stopReason, "pending");
  assert.equal(tree.pending.content[0].text, "y".repeat(80 * 16 * 1024));
  assert.deepEqual(tree.pending.content[1], { type: "thinking", thinking: "thinking", streaming: true });
  assert.deepEqual(tree.pending.content[2], { type: "toolCall", id: "native-call", name: "bash", arguments: {}, partialJson: '{"command":"ec' });
  send({ type: "extension_ui_response", id: "hold-native", confirmed: true });
  await ctrl.waitUntil(() => ctrl.sessions.get(session.id)?.status === "idle");
  const settled = await query("native-settled", "get_entries");
  assert.equal(settled.pending, undefined);
  assert.equal(settled.entries.length, 4);
  const idle = await ctrl.call("attach", { session: { ...spec, id: session.id } });
  assert.equal(idle.liveReplayOverflowed, undefined);
});

test("message_edit uses ordered delivery and remains in mid-turn live replay", async (t) => {
  const tmp = tempDir("pipi-message-edit-replay-");
  const homeDir = path.join(tmp, "home");
  const env = { HOME: tmp, PI_CODING_AGENT_DIR: path.join(tmp, "agent") };
  const mock = writeMockAgent(tmp, { dynamicEntries: true });
  const ctrl = await openControl(homeDir, env);
  let second;
  t.after(() => {
    ctrl.client.close();
    second?.client.close();
    try { process.kill(JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid, "SIGTERM"); } catch {}
  });
  await configureMockAgents(ctrl, mock);
  const started = await ctrl.call("start_session", { input: { persona: true, agentId: "pi", runtimeMode: "full-access" } });
  const sid = started.session.id;
  await ctrl.call("attach", { session: { id: sid } });
  const records = () => ctrl.events.filter((e) => e.type === "out" && e.sessionId === sid).map((e) => JSON.parse(e.line));
  ctrl.client.send({ type: "in", sessionId: sid, line: JSON.stringify({ id: "seed", type: "prompt", message: "Initial editable answer" }) });
  await ctrl.waitUntil(() => records().some((r) => r.type === "agent_settled"));
  ctrl.events.length = 0;
  await ctrl.call("send", { sessionId: sid, message: '<pipi-message from="s_child" title="Worker" agent="Pi" status="idle">edit-replay:1800:Replayed ordered edit</pipi-message>' });
  await ctrl.waitUntil(() => records().some((r) => r.type === "message_edit"));
  const liveTypes = records().map((r) => r.type);
  const editAt = liveTypes.indexOf("message_edit");
  assert.ok(editAt >= 0, "attached client receives message_edit");
  assert.ok(liveTypes.slice(0, editAt).includes("message_start"), "edit remains ordered after the user-message echo started");
  assert.equal(liveTypes.includes("agent_settled"), false, "the scripted turn is still open when the edit is observed");
  second = await openControl(homeDir, env);
  const attach = await second.call("attach", { session: { id: sid } });
  await second.waitUntil(() => second.events.some((e) => e.type === "out" && e.sessionId === sid && e.attachId === attach.id));
  const replayed = second.events.filter((e) => e.type === "out" && e.sessionId === sid && e.attachId === attach.id).map((e) => JSON.parse(e.line));
  assert.ok(replayed.some((r) => r.type === "agent_start"), "replay keeps the pinned turn boundary");
  assert.ok(replayed.some((r) => r.type === "message_edit" && r.versions?.at(-1)?.content === "Replayed ordered edit"), "mid-turn replay carries message_edit instead of dropping it");
  await ctrl.waitUntil(() => records().some((r) => r.type === "agent_settled"));
});

// ── Workspace hygiene, registry resilience & Super Agent rediscovery ───────

/** Waits until `probe()` is truthy, without borrowing a daemon's own wait loop. */
async function waitFor(probe, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probe()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Timed out waiting for condition");
}

test("workspaces_list never names a temp, deleted, or child-only folder, and open projects lead", async (t) => {
  const tmp = tempDir("pipi-daemon-workspaces-hygiene-");
  const homeDir = path.join(tmp, "home");
  const openProject = path.join(tmp, "open-project");
  const ranIn = path.join(tmp, "ran-in");
  const childOnly = path.join(tmp, "child-only");
  const goneProject = path.join(tmp, "gone-project");
  const tempRun = tempDir("pipi-ws-w04-");
  for (const dir of [openProject, ranIn, childOnly, goneProject]) fs.mkdirSync(dir, { recursive: true });
  fs.rmSync(goneProject, { recursive: true, force: true });
  const ctrl = await openControl(homeDir, { HOME: tmp, PIPI_DAEMON_POOL: "0" });
  t.after(() => {
    ctrl.client.close();
    try {
      process.kill(JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl, writeMockAgent(tmp));

  const { session: parent } = await ctrl.call("start_session", { input: { title: "user work", agentId: "pi", cwd: ranIn } });
  await ctrl.waitUntil(() => ctrl.sessions.get(parent.id));
  // A child run in a real folder must never fabricate a workspace entry of its own.
  const { session: child } = await ctrl.call("start_session", { input: { title: "child work", agentId: "pi", cwd: childOnly, parentId: parent.id } });
  await ctrl.waitUntil(() => ctrl.sessions.get(child.id));
  // A child run in a temp folder is excluded whether it is open, typed, or inferred.
  await ctrl.call("start_session", { input: { title: "temp child", agentId: "pi", cwd: tempRun, parentId: parent.id } });
  await ctrl.call("workspaces", { paths: [openProject, goneProject, tempRun] });

  const ext = await ctrl.call("external_token");
  const res = await fetch(ext.url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${ext.token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "workspaces_list", arguments: {} } }),
  });
  const { workspaces } = JSON.parse((await res.json()).result.content[0].text);
  assert.deepEqual(
    workspaces.map((w) => [w.path, w.open, w.sessions]),
    [
      [openProject, true, 0],
      [ranIn, false, 1],
    ],
  );
  for (const path of [goneProject, tempRun, childOnly]) {
    assert.ok(!workspaces.some((w) => w.path === path), `${path} must not reach an agent`);
  }
  assert.ok(workspaces.every((w) => fs.statSync(w.path).isDirectory()), "every cwd an agent receives exists on disk");
});

test("workspace_health reads missing folders and settled temp runs; prune_stale retires only those", async (t) => {
  const tmp = tempDir("pipi-daemon-workspace-health-");
  const homeDir = path.join(tmp, "home");
  const listed = path.join(tmp, "listed-project");
  const unplugged = path.join(tmp, "unplugged-drive");
  const tempRun = tempDir("pipi-ws-stale-");
  fs.mkdirSync(listed, { recursive: true });
  const ctrl = await openControl(homeDir, { HOME: tmp, PIPI_DAEMON_POOL: "0" });
  t.after(() => {
    ctrl.client.close();
    try {
      process.kill(JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl, writeMockAgent(tmp));
  await ctrl.call("workspaces", { paths: [listed, unplugged] });

  const { session: stale } = await ctrl.call("start_session", { input: { title: "temp work", agentId: "pi", cwd: tempRun } });
  const { session: persona } = await ctrl.call("start_session", { input: { persona: true, agentId: "pi" } });
  await ctrl.waitUntil(() => ctrl.sessions.get(stale.id) && ctrl.sessions.get(persona.id));
  await ctrl.waitUntil(() => ctrl.sessions.get(stale.id)?.starting !== true);
  fs.rmSync(tempRun, { recursive: true, force: true });

  const health = await ctrl.call("workspace_health", { workspaces: [listed, unplugged] });
  assert.deepEqual(health.missingWorkspaces, [unplugged]);
  assert.deepEqual(health.ephemeralWorkspaces, []);
  assert.ok(health.staleSessionIds.includes(stale.id), "a settled run in a deleted temp folder is stale");
  assert.equal(health.staleSessionCount, health.staleSessionIds.length);
  assert.equal(health.staleSessionIds.includes(persona.id), false, "a Super Agent is never stale");
  const tempHealth = await ctrl.call("workspace_health", { workspaces: [tempRun] });
  assert.deepEqual(tempHealth.ephemeralWorkspaces, [tempRun], "a temp folder still in the UI's list is named");

  const pruned = await ctrl.call("prune_stale", {});
  assert.ok(pruned.removedSessions >= 1);
  assert.equal(ctrl.sessions.get(stale.id), undefined);
  assert.ok(ctrl.sessions.get(persona.id), "a Super Agent is never pruned");
  await ctrl.waitUntil(() => ctrl.events.some((event) => event.type === "session_removed" && event.sessionId === stale.id));
  const registry = fs.readFileSync(path.join(homeDir, "sessions.jsonl"), "utf8");
  assert.equal(registry.includes(stale.id), false, "the compacted registry no longer holds the skeleton");
  assert.ok(registry.includes(persona.id), "the Super Agent's record survives");
});

test("a 0-byte registry recovers from sessions.jsonl.bak, a total wipe rediscovers Super Agents from disk, and a deleted one never returns", async (t) => {
  const tmp = tempDir("pipi-daemon-registry-resilience-");
  const homeDir = path.join(tmp, "home");
  const registryFile = path.join(homeDir, "sessions.jsonl");
  const backupFile = path.join(homeDir, "sessions.jsonl.bak");
  const daemonPid = () => JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid;
  const kill = (signal) => {
    try {
      process.kill(daemonPid(), signal);
    } catch {}
  };
  const open = () => openControl(homeDir, { HOME: tmp, PIPI_REGISTRY_COMPACT_LINES: "1", PIPI_DAEMON_POOL: "0" });

  let ctrl = await open();
  t.after(async () => {
    ctrl.client.close();
    kill("SIGTERM");
  });
  await configureMockAgents(ctrl, writeMockAgent(tmp));

  const created = [];
  for (const name of ["Nova", "Rex", "Zed"]) {
    const personaId = name.toLowerCase();
    const { session } = await ctrl.call("start_session", { input: { persona: true, personaId, agentId: "pi", personaName: name } });
    await ctrl.waitUntil(() => ctrl.sessions.get(session.id));
    created.push({ id: session.id, personaId: session.personaId, title: name });
  }
  // Addressed appends compact often; the backup holds the last verified snapshot.
  await waitFor(() => {
    try {
      return created.every((persona) => fs.readFileSync(backupFile, "utf8").includes(persona.id));
    } catch {
      return false;
    }
  });
  assert.equal(fs.statSync(backupFile).mode & 0o777, 0o600, "the last-known-good registry is owner-only");

  // Simulate the incident: the daemon dies, then sessions.jsonl is truncated to 0 bytes.
  ctrl.client.close();
  kill("SIGKILL");
  assert.equal(await waitForPidGone(daemonPid()), true);
  fs.truncateSync(registryFile, 0);
  ctrl = await open();
  for (const persona of created) {
    assert.ok(ctrl.sessions.get(persona.id)?.persona, `${persona.title} comes back from sessions.jsonl.bak`);
  }

  // The total wipe: both files gone. persona.json + PERSONA.md are enough.
  ctrl.client.close();
  kill("SIGKILL");
  assert.equal(await waitForPidGone(daemonPid()), true);
  fs.rmSync(registryFile, { force: true });
  fs.rmSync(backupFile, { force: true });
  ctrl = await open();
  await ctrl.waitUntil(() => created.every((persona) => [...ctrl.sessions.values()].some((s) => s.persona && s.personaId === persona.personaId)));
  for (const persona of created) {
    const recovered = [...ctrl.sessions.values()].find((s) => s.persona && s.personaId === persona.personaId);
    assert.ok(recovered, `${persona.title} is rediscovered from its folder`);
    assert.equal(recovered.title, persona.title);
    assert.equal(recovered.status, "idle");
    assert.equal(recovered.loaded, false);
    assert.equal(recovered.depth, 0);
    assert.equal(recovered.parentId, undefined);
    const manifestPath = path.join(homeDir, "personas", persona.personaId, "persona.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    assert.equal(manifest.version, 1);
    assert.equal(manifest.personaId, persona.personaId);
    assert.equal(manifest.sessionId, recovered.id);
    assert.equal(manifest.title, persona.title);
    assert.equal(manifest.token, undefined, "the manifest carries no bearer token");
    assert.equal(fs.statSync(manifestPath).mode & 0o777, 0o600);
  }

  // A deleted Super Agent takes its folder with it, so rediscovery cannot invent it again.
  const rex = [...ctrl.sessions.values()].find((s) => s.persona && s.personaId === "rex");
  assert.ok(rex);
  const rexDir = rex.cwd;
  await ctrl.call("persona_delete", { sessionId: rex.id });
  assert.equal(fs.existsSync(rexDir), false, "persona_delete removes the folder");
  ctrl.client.close();
  kill("SIGTERM");
  assert.equal(await waitForPidGone(daemonPid()), true);
  ctrl = await open();
  await ctrl.waitUntil(() => [...ctrl.sessions.values()].some((s) => s.persona));
  assert.equal([...ctrl.sessions.values()].some((s) => s.persona && s.personaId === "rex"), false, "a deleted Super Agent never resurrects");
  assert.ok([...ctrl.sessions.values()].some((s) => s.personaId === "nova"));
  assert.ok([...ctrl.sessions.values()].some((s) => s.personaId === "zed"));
});

test("P1-10: persona_delete waits for the agent process to exit before removing its folder", async (t) => {
  const tmp = tempDir("pipi-persona-delete-exit-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const mockBin = writeMockAgent(tmp);
  const isAlive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  const ctrl = await openControl(homeDir, { HOME: tmp });
  t.after(async () => {
    ctrl.client.close();
    try {
      process.kill(JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl, mockBin);

  const pip = (await ctrl.call("start_session", { input: { persona: true, personaId: "default", personaName: "Pip", agentId: "pi" } })).session;
  const rex = (await ctrl.call("start_session", { input: { persona: true, personaId: "rex", personaName: "Rex", agentId: "pi" } })).session;
  assert.ok(pip?.id && rex?.id);
  const rexDir = rex.cwd;

  // Load Rex's process so persona_delete has a live child to reap. The mock
  // names its transcript after its pid, which identifies that one process.
  await ctrl.call("send", { sessionId: rex.id, message: "echo:warm" });
  await ctrl.waitUntil(() => ctrl.sessions.get(rex.id)?.status === "idle");
  await ctrl.waitUntil(() => /sess-\d+-/.test(ctrl.sessions.get(rex.id)?.file ?? ""));
  const agentPid = Number(/sess-(\d+)-/.exec(ctrl.sessions.get(rex.id).file)[1]);
  assert.ok(agentPid > 0 && isAlive(agentPid), "the persona's agent process is running before delete");

  await ctrl.call("persona_delete", { sessionId: rex.id });
  assert.equal(fs.existsSync(rexDir), false, "the persona folder is gone");
  assert.equal(isAlive(agentPid), false, "the process exited before the folder was removed");
  assert.equal(ctrl.sessions.has(rex.id), false);

  const instance = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
  ctrl.client.close();
  process.kill(instance.pid, "SIGTERM");
  await ctrl.waitUntil(() => !fs.existsSync(path.join(homeDir, "daemon.json")), 5_000);

  const restarted = await openControl(homeDir, { HOME: tmp });
  t.after(() => {
    restarted.client.close();
    try {
      process.kill(JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid, "SIGTERM");
    } catch {}
  });
  t.after(() => removeTmp(tmp));
  assert.equal([...restarted.sessions.values()].some((session) => session.personaId === "rex"), false, "a deleted persona never resurrects");
});

test("P1-8: agent_end drops the worktree diff cache so a post-turn edit reads dirty", async (t) => {
  const tmp = tempDir("pipi-worktree-diff-evict-");
  const homeDir = path.join(tmp, "home");
  const repo = path.join(tmp, "repo");
  fs.mkdirSync(repo, { recursive: true });
  await execFileAsync("git", ["init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "test\n");
  await execFileAsync("git", ["add", "README.md"], { cwd: repo });
  await execFileAsync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "initial"], { cwd: repo });
  const mockBin = writeMockAgent(tmp);
  const ctrl = await openControl(homeDir, { HOME: tmp, PIPI_DAEMON_POOL: "0" });
  t.after(() => {
    ctrl.client.close();
    try {
      process.kill(JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl, mockBin);
  const { session } = await ctrl.call("start_session", { input: { title: "diff cache", agentId: "pi", cwd: repo, worktree: true } });
  await ctrl.waitUntil(() => Boolean(ctrl.sessions.get(session.id)?.worktree?.path));
  const worktreePath = ctrl.sessions.get(session.id).worktree.path;

  await ctrl.call("send", { sessionId: session.id, message: "slow:600:done" });
  await ctrl.waitUntil(() => ctrl.sessions.get(session.id)?.status === "working");
  const before = (await ctrl.call("tool", { name: "session_read", args: { session: session.id } })).result;
  assert.equal(before.diff?.dirty, false, "the worktree starts clean and the read caches that answer");
  const cachedAt = Date.now();

  fs.writeFileSync(path.join(worktreePath, "late.txt"), "written while the turn ran\n");
  await ctrl.waitUntil(() => ctrl.sessions.get(session.id)?.status === "idle", 10_000);
  assert.ok(Date.now() - cachedAt < 1_900, "the stale-clean answer is still inside the 2s TTL window");
  const after = (await ctrl.call("tool", { name: "session_read", args: { session: session.id } })).result;
  assert.equal(after.diff?.dirty, true, "the post-agent_end read must not serve the stale clean diff");
  assert.match(after.diff?.statusShort ?? "", /late\.txt/);
  t.after(() => removeTmp(tmp));
});

// ── Control-channel transport units (P1-5, P2-5) ───────────────────────────

/** One masked client text/control frame, as RFC 6455 requires of the client direction. */
function maskedClientFrame(text, opcode = 0x1) {
  const payload = Buffer.from(text, "utf8");
  const mask = Buffer.from([0x11, 0x22, 0x33, 0x44]);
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
  header[0] = 0x80 | opcode;
  const masked = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i % 4];
  return Buffer.concat([header, mask, masked]);
}

test("P1-5: a consumed WebSocket frame leaves no buffer pinned in the reader", () => {
  const texts = [];
  const closes = [];
  const reader = createWsFrameReader({ onText: (text) => texts.push(text), onClose: (code) => closes.push(code) });

  // One data event: a 2 MB frame that is consumed whole, plus the first bytes of
  // the next one. Holding the chunk for the tail would keep all 2 MB alive.
  const payload = JSON.stringify({ pad: "x".repeat(2 * 1024 * 1024) });
  const next = maskedClientFrame('{"next":true}');
  reader.push(Buffer.concat([maskedClientFrame(payload), next.subarray(0, 5)]));
  assert.equal(texts.length, 1, "the big frame was delivered");
  assert.equal(texts[0], payload, "the whole payload arrived");
  assert.equal(reader.state().buffered, 5, "only the unfinished frame's first bytes are held");
  assert.ok(
    reader.state().capacity <= 64 * 1024,
    `the consumed 2 MB chunk is still pinned (${reader.state().capacity} bytes held)`,
  );

  // The rest completes it: nothing at all is held between frames.
  reader.push(Buffer.from(next.subarray(5)));
  assert.equal(texts.length, 2, "both frames arrived");
  assert.equal(JSON.parse(texts[1]).next, true);
  assert.equal(reader.state().buffered, 0);
  assert.equal(reader.state().capacity, 0, "an idle reader holds no buffer");

  // A close frame ends the stream and drops whatever the reader had.
  const closed = createWsFrameReader({ onText: () => undefined, onClose: (code) => closes.push(code) });
  closed.push(maskedClientFrame("", 0x8));
  assert.deepEqual(closes, [1000], "the close frame closed the connection once");
  assert.deepEqual(closed.state(), { buffered: 0, capacity: 0, fragmented: false });
});

test("P2-5: a control write that never reached the socket is not backpressure", () => {
  const dead = {
    write() {
      throw new Error("ERR_STREAM_DESTROYED");
    },
    destroy() {},
  };
  const conn = new ControlWebSocketConnection(dead);
  assert.equal(conn.write("{\"type\":\"ping\"}\n"), true, "nothing was queued, so no drain is ever coming for it");
  assert.equal(conn.destroyed, true, "the dead socket is dropped instead of waiting forever for a drain");
  assert.equal(conn.write("again\n"), false, "a destroyed connection queues nothing");

  const full = { write: () => false, destroy() {} };
  const open = new ControlWebSocketConnection(full);
  assert.equal(open.write("{\"type\":\"ping\"}\n"), false, "a full send buffer is still reported as backpressure");
  assert.equal(open.destroyed, false, "a socket that queued bytes is kept");
});

test("conversationStarted stops at the first bounded chunk when a message is early", (t) => {
  const dir = tempDir("pipi-daemon-conversation-scan-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "session.jsonl");
  fs.writeFileSync(
    file,
    [
      JSON.stringify({ type: "session", id: "s_scan", timestamp: "2025-01-01T00:00:00.000Z" }),
      '{"type"  :\t"message","message":{"role":"user","content":"hello"}}',
      "x".repeat(3 * 1024 * 1024),
      "",
    ].join("\n"),
  );

  const originalOpen = fs.openSync;
  const originalRead = fs.readSync;
  const originalClose = fs.closeSync;
  let targetFd;
  let reads = 0;
  let maxRead = 0;
  let closes = 0;
  fs.openSync = function (target, ...args) {
    const fd = originalOpen.call(this, target, ...args);
    if (target === file) targetFd = fd;
    return fd;
  };
  fs.readSync = function (fd, buffer, offset, length, position, ...rest) {
    if (fd === targetFd) {
      reads++;
      maxRead = Math.max(maxRead, length);
    }
    return originalRead.call(this, fd, buffer, offset, length, position, ...rest);
  };
  fs.closeSync = function (fd) {
    if (fd === targetFd) closes++;
    return originalClose.call(this, fd);
  };
  t.after(() => {
    fs.openSync = originalOpen;
    fs.readSync = originalRead;
    fs.closeSync = originalClose;
  });

  assert.equal(conversationStarted(file), true);
  assert.equal(reads, 1, "an early message must not read the multi-MB tail");
  assert.ok(maxRead > 0 && maxRead <= 64 * 1024, `read window stayed bounded, got ${maxRead}`);
  assert.equal(closes, 1, "the early return still closes the file descriptor");
});

test("conversationStarted scans false files in bounded chunks without leaking the descriptor", (t) => {
  const dir = tempDir("pipi-daemon-conversation-empty-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "session.jsonl");
  fs.writeFileSync(file, `${JSON.stringify({ type: "session", id: "s_empty", timestamp: "2025-01-01T00:00:00.000Z" })}\n${"x".repeat(160 * 1024)}`);

  const originalOpen = fs.openSync;
  const originalRead = fs.readSync;
  const originalClose = fs.closeSync;
  let targetFd;
  let reads = 0;
  let maxRead = 0;
  let closes = 0;
  fs.openSync = function (target, ...args) {
    const fd = originalOpen.call(this, target, ...args);
    if (target === file) targetFd = fd;
    return fd;
  };
  fs.readSync = function (fd, buffer, offset, length, position, ...rest) {
    if (fd === targetFd) {
      reads++;
      maxRead = Math.max(maxRead, length);
    }
    return originalRead.call(this, fd, buffer, offset, length, position, ...rest);
  };
  fs.closeSync = function (fd) {
    if (fd === targetFd) closes++;
    return originalClose.call(this, fd);
  };
  t.after(() => {
    fs.openSync = originalOpen;
    fs.readSync = originalRead;
    fs.closeSync = originalClose;
  });

  assert.equal(conversationStarted(file), false);
  assert.ok(reads > 1, "the false path does inspect the whole file");
  assert.ok(maxRead <= 64 * 1024, `read window stayed bounded, got ${maxRead}`);
  assert.equal(closes, 1, "the false path closes exactly once");
});

test("conversationStarted matches across chunk boundaries and split UTF-8 bytes", () => {
  const dir = tempDir("pipi-daemon-conversation-boundary-");
  const boundary = 32 * 1024;
  for (let shift = 0; shift < 24; shift++) {
    const file = path.join(dir, `boundary-${shift}.jsonl`);
    fs.writeFileSync(file, `${"x".repeat(boundary - 12 + shift)}\n{"type":"message"}`);
    assert.equal(conversationStarted(file), true, `marker split variant ${shift}`);
  }

  const unicode = path.join(dir, "unicode-boundary.jsonl");
  fs.writeFileSync(unicode, `${"x".repeat(boundary - 2)}🚀\n{"type"\u00a0:\u00a0"message"}`);
  assert.equal(conversationStarted(unicode), true, "an emoji split at the read boundary cannot break decoding");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("INV-23: the out_batch capability is granted to full-control clients only", () => {
  // Read-only clients cannot `attach` today, so the handshake gate is the second
  // lock on the same door as `capabilities`; it must never be the open one.
  const source = fs.readFileSync(DAEMON_SCRIPT, "utf8");
  assert.match(
    source,
    /conn\.outBatch = clientScope === CLIENT_SCOPE_FULL_CONTROL && msg\.outBatch === true;/,
    "the hello/auth handshake no longer fails closed for a read-only client",
  );
});


test("trigger targets report busy or gone honestly, and a crashed event turn feeds the circuit breaker", async (t) => {
  const tmp = tempDir("pipi-daemon-trigger-routing-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const mockBin = writeMockAgent(tmp);
  const ctrl = await openControl(homeDir, { HOME: tmp, PIPI_DAEMON_POOL: "0" });
  t.after(() => {
    ctrl.client.close();
    try {
      process.kill(JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl, mockBin);
  const storedTrigger = (id) => JSON.parse(fs.readFileSync(path.join(homeDir, "triggers.json"), "utf8")).triggers.find((trigger) => trigger.id === id);
  const ledger = async (trigger) => (await ctrl.call("recent_events", { trigger, limit: 10 })).events;
  const createTrigger = async (trigger) => (await ctrl.call("create_trigger", { trigger })).trigger;

  const idle = (await ctrl.call("start_session", { input: { title: "Idle target", agentId: "pi", cwd: workDir, message: "hello" } })).session;
  await ctrl.waitUntil(async () => (await ctrl.readMessages(idle.id)).lastAnswer?.includes("hello"));
  const blocked = (await ctrl.call("start_session", { input: { title: "Blocked target", agentId: "pi", cwd: workDir, message: "block:approval" } })).session;
  await ctrl.waitUntil(() => ctrl.sessions.get(blocked.id)?.status === "blocked");

  const busy = await createTrigger({
    name: "Busy target watch",
    source: { type: "topic", topic: "target.busy" },
    target: { type: "session", sessionId: blocked.id },
    prompt: "busy probe",
    skipIfBusy: true,
  });
  await ctrl.call("emit_event", { topic: "target.busy", text: "try later" });
  await ctrl.waitUntil(async () => (await ledger(busy.id))[0]?.outcome === "skipped_busy");
  assert.match((await ledger(busy.id))[0].reason, /blocked/);
  assert.equal(storedTrigger(busy.id).state.errorStreak ?? 0, 0, "busy skips are not delivery failures");

  const gone = await createTrigger({
    name: "Gone persona watch",
    source: { type: "topic", topic: "target.gone" },
    target: { type: "persona", personaId: "missing-persona" },
    prompt: "gone probe",
  });
  await ctrl.call("emit_event", { topic: "target.gone", text: "nobody home" });
  await ctrl.waitUntil(() => storedTrigger(gone.id)?.enabled === false);
  assert.equal(storedTrigger(gone.id).state.disabledReason, 'there is no Super Agent "missing-persona"');
  assert.equal(storedTrigger(gone.id).state.errorStreak ?? 0, 0, "a permanently gone target is permanent, not a streak");

  const crashing = await createTrigger({
    name: "Crash outcome watch",
    source: { type: "topic", topic: "target.crash" },
    target: { type: "session", sessionId: idle.id },
    prompt: "die:50",
  });
  await ctrl.call("emit_event", { topic: "target.crash", text: "crash now" });
  await ctrl.waitUntil(() => ctrl.sessions.get(idle.id)?.status === "failed", 10_000);
  await ctrl.waitUntil(() => storedTrigger(crashing.id)?.state?.errorStreak === 1, 10_000);
});


test("queued deliveries cannot jump ahead while switch_session startup is still in flight", async (t) => {
  const tmp = tempDir("pipi-daemon-start-race-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const mockBin = writeMockAgent(tmp);
  const ctrl = await openControl(homeDir, { HOME: tmp, PIPI_DAEMON_POOL: "0", PIPI_MOCK_SWITCH_DELAY_MS: "350" });
  t.after(() => {
    ctrl.client.close();
    try {
      process.kill(JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid, "SIGTERM");
    } catch {}
  });
  await configureMockAgents(ctrl, mockBin);

  const started = await ctrl.call("start_session", { input: { title: "Restart ordering", agentId: "pi", cwd: workDir, message: "echo:warm" } });
  const session = started.session;
  await ctrl.waitUntil(async () => (await ctrl.readMessages(session.id)).lastAnswer?.includes("echo:warm"));
  await ctrl.call("kill", { sessionId: session.id });
  await ctrl.waitUntil(() => ctrl.sessions.get(session.id)?.loaded === false);

  const first = await ctrl.call("send", { sessionId: session.id, message: "first-queued" });
  assert.equal(first.delivery, "reviving");
  await ctrl.waitUntil(() => ctrl.sessions.get(session.id)?.starting || ctrl.sessions.get(session.id)?.loaded === true, 3000);
  const second = await ctrl.call("send", { sessionId: session.id, message: "second-queued" });
  assert.equal(second.queued, true, "the concurrent message must join the queue during the switch handshake");
  await ctrl.waitUntil(async () => (await ctrl.readMessages(session.id)).lastAnswer?.includes("second-queued"), 10_000);
  const read = await ctrl.readMessages(session.id);
  const wire = JSON.stringify(read.messages ?? []);
  assert.ok(wire.indexOf("first-queued") >= 0 && wire.indexOf("second-queued") > wire.indexOf("first-queued"), `queued order inverted: ${wire}`);
});

test("Super Agent capabilitiesVersion triggers one-time <pipi-capabilities-update> on upgrade, zero injection when unchanged, and live pipi://docs/capabilities reflects runtime engines & mesh", async (t) => {
  const tmp = tempDir("pipi-capabilities-dynamic-");
  const homeDir = path.join(tmp, "home");
  const mockBin = writeMockAgent(tmp);
  let ctrl = await openControl(homeDir, { HOME: tmp, PIPI_DAEMON_POOL: "0", PIPI_MOBILE_BETA: "0" });
  const stopCurrentDaemon = async () => {
    try {
      await ctrl.call("shutdown_now", {});
      await ctrl.waitUntil(() => !fs.existsSync(path.join(homeDir, "daemon.json")), 5000);
    } catch {}
    ctrl.client.close();
  };
  t.after(async () => {
    ctrl?.client?.close();
    try {
      process.kill(JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")).pid, "SIGTERM");
    } catch {}
    await removeTmp(tmp);
  });

  await configureMockAgents(ctrl, mockBin);
  const started = await ctrl.call("start_session", { input: { persona: true, agentId: "pi", message: "echo:turn-1" } });
  const id = started.session.id;
  await ctrl.waitUntil(async () => (await ctrl.readMessages(id)).lastAnswer?.includes("echo:turn-1"));
  const turn1 = (await ctrl.readMessages(id)).lastAnswer;
  assert.ok(turn1.includes("<pipi-persona"), "first turn opens with <pipi-persona>");
  assert.ok(turn1.includes("Never expose internal tool names"), "first turn carries Layer 3 self-description rule");
  assert.equal(turn1.includes("<pipi-capabilities-update"), false, "fresh session does not also inject an upgrade block on turn 1");
  assert.equal(turn1.includes("⌘⇧I"), false, "no obsolete ⌘⇧I shortcut in persona opening");
  assert.equal(turn1.includes("MEMORY.md"), false, "no obsolete MEMORY.md in persona opening");

  // Persisted session registry records CAPABILITIES_VERSION.
  await ctrl.waitUntil(() => fs.readFileSync(path.join(homeDir, "sessions.jsonl"), "utf8").includes(CAPABILITIES_VERSION));

  // Turn 2 on the same version injects zero extra capability tokens.
  await ctrl.call("send", { sessionId: id, message: "echo:turn-2" });
  await ctrl.waitUntil(async () => (await ctrl.readMessages(id)).lastAnswer === "echo:echo:turn-2");
  const turn2 = (await ctrl.readMessages(id)).lastAnswer;
  assert.equal(turn2.includes("<pipi-capabilities-update"), false, "same version injects zero extra tokens");

  // Live MCP resource `pipi://docs/capabilities` reflects real-time engines & mesh toggle dynamically.
  const extMcp = await ctrl.call("external_token", {});
  const readCapsDoc = async () => {
    const res = await fetch(extMcp.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${extMcp.token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "resources/read", params: { uri: "pipi://docs/capabilities" } }),
    });
    const body = await res.json();
    return body.result.contents[0].text;
  };
  const liveDoc1 = await readCapsDoc();
  assert.ok(liveDoc1.includes(CAPABILITIES_VERSION), "live capabilities doc reports current CAPABILITIES_VERSION");
  assert.ok(liveDoc1.includes("Pi (`pi`, can orchestrate)"), "live capabilities doc lists currently ready engines");
  assert.ok(liveDoc1.includes("Multi-device mesh**: disabled on this computer"), "live capabilities doc reflects mesh disabled");
  assert.ok(liveDoc1.includes("Sidebar → Automations"), "live capabilities doc names v0.3.0 Automations entry");
  assert.equal(liveDoc1.includes("⌘⇧I"), false, "live capabilities doc contains no obsolete ⌘⇧I");
  assert.equal(liveDoc1.includes("MEMORY.md"), false, "live capabilities doc contains no obsolete MEMORY.md");

  // Changing available engines at runtime updates `pipi://docs/capabilities` immediately on next read.
  await ctrl.call("config", {
    agents: [
      { id: "pi", name: "Pi", driver: "pi", available: true, enabled: true, binaryPath: mockBin },
      { id: "codex", name: "Codex", driver: "codex", available: true, enabled: true, binaryPath: mockBin },
      { id: "claude", name: "Claude Code", driver: "claude", available: false, enabled: true },
    ],
  });
  const liveDoc2 = await readCapsDoc();
  assert.ok(liveDoc2.includes("Codex (`codex`, can orchestrate)"), "newly available engine appears immediately in live capabilities doc");
  assert.ok(liveDoc2.includes("Unavailable / disabled engines**: Claude Code"), "unavailable engine is reported accurately");

  // Simulate an upgrade: stop daemon, rewind persisted capabilitiesVersion in sessions.jsonl, restart daemon.
  await stopCurrentDaemon();
  const registryPath = path.join(homeDir, "sessions.jsonl");
  const oldVersion = "cap_000000000000";
  const rewritten = fs.readFileSync(registryPath, "utf8").replaceAll(CAPABILITIES_VERSION, oldVersion);
  assert.ok(rewritten.includes(oldVersion), "test fixture rewound persisted capabilitiesVersion");
  fs.writeFileSync(registryPath, rewritten, { mode: 0o600 });

  ctrl = await openControl(homeDir, { HOME: tmp, PIPI_DAEMON_POOL: "0", PIPI_MOBILE_BETA: "0" });
  await configureMockAgents(ctrl, mockBin);
  assert.equal(ctrl.sessions.get(id)?.capabilitiesVersion, oldVersion, "replayed Super Agent remembers previous capabilitiesVersion");

  // Next wake after upgrade injects lightweight <pipi-capabilities-update> once and updates persisted version.
  await ctrl.call("send", { sessionId: id, message: "echo:after-upgrade-1" });
  await ctrl.waitUntil(async () => (await ctrl.readMessages(id)).lastAnswer?.includes("echo:after-upgrade-1"));
  const upgradedTurn = (await ctrl.readMessages(id)).lastAnswer;
  assert.ok(
    upgradedTurn.includes(`<pipi-capabilities-update from="${oldVersion}" to="${CAPABILITIES_VERSION}">`),
    `upgraded Super Agent receives one-time <pipi-capabilities-update>, got: ${upgradedTurn}`,
  );
  assert.ok(upgradedTurn.includes("Sidebar → Automations") && upgradedTurn.includes("Settings → Memory"));
  assert.equal(upgradedTurn.includes("⌘⇧I"), false);
  assert.equal(upgradedTurn.includes("MEMORY.md"), false);
  await ctrl.waitUntil(() => fs.readFileSync(registryPath, "utf8").includes(CAPABILITIES_VERSION));

  // Subsequent turn after refresh injects zero extra tokens again.
  await ctrl.call("send", { sessionId: id, message: "echo:after-upgrade-2" });
  await ctrl.waitUntil(async () => (await ctrl.readMessages(id)).lastAnswer === "echo:echo:after-upgrade-2");
  assert.equal((await ctrl.readMessages(id)).lastAnswer.includes("<pipi-capabilities-update"), false, "no repeated upgrade injection");

  for (const allowAgentTools of [false, true]) {
    await ctrl.call("config", { allowAgentTools });
    const message = `echo:tools-${allowAgentTools}`;
    await ctrl.call("send", { sessionId: id, message });
    await ctrl.waitUntil(async () => (await ctrl.readMessages(id)).lastAnswer?.endsWith(message));
    const answer = (await ctrl.readMessages(id)).lastAnswer;
    assert.match(answer, /<pipi-capabilities-update/);
    assert.equal(answer.includes("pipi_manage"), allowAgentTools);
  }
});

test("colliding client request ids are rewritten and responses return only to their originating stream", async (t) => {
  const tmp = tempDir("pipi-daemon-command-routes-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const commandLog = path.join(tmp, "commands.jsonl");
  const mockBin = writeMockAgent(tmp, { commandLog });
  const ctrl = await openControl(homeDir, { HOME: tmp, PIPI_DAEMON_POOL: "0" });
  t.after(async () => {
    ctrl.client.close();
    try {
      const inst = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
      process.kill(inst.pid, "SIGTERM");
    } catch {}
    await removeTmp(tmp);
  });
  await configureMockAgents(ctrl, mockBin);
  const { session } = await ctrl.call("start_session", { input: { title: "Route collision", agentId: "pi", cwd: workDir, message: "slow:600:busy" } });
  await ctrl.call("attach", { session: { id: session.id, cwd: workDir, agentId: "pi", driver: "pi" } });
  await ctrl.waitUntil(() => ctrl.sessions.get(session.id)?.status === "working");

  ctrl.client.send({ type: "in", sessionId: session.id, streamId: "view-a", line: JSON.stringify({ id: "c7", type: "prompt", message: "/mock-handled" }) });
  ctrl.client.send({ type: "in", sessionId: session.id, streamId: "view-b", line: JSON.stringify({ id: "c7", type: "prompt", message: "queued user words", streamingBehavior: "followUp" }) });

  const routedResponses = await ctrl.waitUntil(() => {
    const rows = ctrl.events
      .filter((event) => event.type === "out" && event.sessionId === session.id)
      .map((event) => {
        try {
          return { attachId: event.attachId, record: JSON.parse(event.line) };
        } catch {
          return undefined;
        }
      })
      .filter((row) => row?.record?.type === "response" && row.record.command === "prompt" && row.record.id === "c7");
    return rows.length >= 2 ? rows : undefined;
  });

  assert.equal(routedResponses.length, 2);
  const handled = routedResponses.find((row) => row.record.data?.disposition === "handled");
  const queued = routedResponses.find((row) => row.record.data?.disposition === "queued");
  assert.equal(handled?.attachId, "view-a");
  assert.equal(queued?.attachId, "view-b");

  const promptIds = readCommandLog(commandLog).filter((cmd) => cmd.type === "prompt" && (cmd.message === "/mock-handled" || cmd.message === "queued user words")).map((cmd) => cmd.id);
  assert.equal(new Set(promptIds).size, 2);
  assert.ok(promptIds.every((id) => id !== "c7"), `engine ids must occupy the daemon-wide namespace: ${promptIds.join(",")}`);
});

test("routed get_entries and get_messages honor tailTurns with colliding client ids across streams", async (t) => {
  const tmp = tempDir("pipi-daemon-routed-tail-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const entries = [];
  const messages = [];
  for (let turn = 0; turn < 16; turn++) {
    const u = { role: "user", content: [{ type: "text", text: `turn-${turn}-user` }], timestamp: turn * 10 + 1 };
    const a = { role: "assistant", content: [{ type: "text", text: `turn-${turn}-answer` }], stopReason: "stop", timestamp: turn * 10 + 2 };
    messages.push(u, a);
    entries.push({ type: "message", id: `u${turn}`, parentId: turn ? `a${turn - 1}` : null, message: u });
    entries.push({ type: "message", id: `a${turn}`, parentId: `u${turn}`, message: a });
  }
  const file = path.join(workDir, "routed-tail.jsonl");
  fs.writeFileSync(file, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
  const mockBin = writeMockAgent(tmp, { entries, leafId: "a15" });
  const ctrl = await openControl(homeDir, { HOME: tmp, PIPI_DAEMON_POOL: "0" });
  t.after(async () => {
    ctrl.client.close();
    try {
      const inst = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
      process.kill(inst.pid, "SIGTERM");
    } catch {}
    await removeTmp(tmp);
  });
  await configureMockAgents(ctrl, mockBin);
  const attached = await ctrl.call("attach", {
    session: { cwd: workDir, agentId: "pi", agentName: "Pi", driver: "pi", runtimeMode: "full-access", file },
  });
  const sid = attached.session.id;
  ctrl.events.length = 0;

  // Two streams both use client id "c2" — routeClientCommand rewrites both to unique r_* ids,
  // yet tailRequests must still match by rawRecordId before record.id is restored to "c2".
  ctrl.client.send({ type: "in", sessionId: sid, streamId: "view-a", line: JSON.stringify({ id: "c2", type: "get_entries", tailTurns: 2 }) });
  ctrl.client.send({ type: "in", sessionId: sid, streamId: "view-b", line: JSON.stringify({ id: "c2", type: "get_messages", tailTurns: 1 }) });

  const responses = await ctrl.waitUntil(() => {
    const rows = ctrl.events
      .filter((event) => event.type === "out" && event.sessionId === sid)
      .map((event) => {
        try {
          return { attachId: event.attachId, record: JSON.parse(event.line) };
        } catch {
          return undefined;
        }
      })
      .filter((row) => row?.record?.type === "response" && row.record.id === "c2");
    return rows.length >= 2 ? rows : undefined;
  });

  const entriesRes = responses.find((row) => row.record.command === "get_entries");
  const messagesRes = responses.find((row) => row.record.command === "get_messages");
  assert.equal(entriesRes?.attachId, "view-a");
  assert.equal(entriesRes?.record.data.truncatedHead, true);
  assert.deepEqual(entriesRes?.record.data.entries.map((entry) => entry.id), ["u14", "a14", "u15", "a15"]);
  assert.equal(entriesRes?.record.data.entries[0].parentId, null);
  assert.equal(entriesRes?.record.data.historyWatermark?.messageCount, 32);

  assert.equal(messagesRes?.attachId, "view-b");
  assert.equal(messagesRes?.record.data.truncatedHead, true);
  assert.equal(messagesRes?.record.data.messages.length, 2);
  assert.equal(messagesRes?.record.data.messages[0].content[0].text, "turn-15-user");
  assert.equal(messagesRes?.record.data.historyWatermark?.messageCount, 32);
});

test("applySnapshotByteBudget externalizes inline media, shrinks old turns, and trims giant single-turn payloads", async (t) => {
  const tmp = tempDir("pipi-snapshot-budget-");
  const cacheDir = path.join(tmp, "media-cache");
  t.after(() => removeTmp(tmp));

  // Case 1: Oversized inline base64 images are materialized to cachePath so turns stay intact.
  const imgBytes = Buffer.alloc(48 * 1024, 0x42);
  const imgData = {
    messages: [
      { role: "user", content: [{ type: "text", text: "turn 0" }, { type: "image", mimeType: "image/png", data: imgBytes.toString("base64") }], timestamp: 1 },
      { role: "assistant", content: [{ type: "text", text: "seen 0" }], stopReason: "stop", timestamp: 2 },
      { role: "user", content: [{ type: "text", text: "turn 1" }, { type: "image", mimeType: "image/png", data: imgBytes.toString("base64") }], timestamp: 3 },
      { role: "assistant", content: [{ type: "text", text: "seen 1" }], stopReason: "stop", timestamp: 4 },
    ],
  };
  assert.equal(applySnapshotByteBudget("get_messages", imgData, { maxBytes: 16 * 1024, mediaCacheDir: cacheDir }), true);
  assert.equal(imgData.messages.length, 4, "externalizing images keeps all turns without dropping history");
  assert.equal(imgData.truncatedHead, undefined);
  assert.equal(imgData.messages[0].content[1].data, undefined);
  assert.ok(fs.existsSync(imgData.messages[0].content[1].cachePath));
  assert.deepEqual(fs.readFileSync(imgData.messages[0].content[1].cachePath), imgBytes);
  assert.ok(Buffer.byteLength(JSON.stringify(imgData), "utf8") <= 16 * 1024);

  // Case 2: Multi-turn text over budget drops oldest turns and marks truncatedHead.
  const entries = [];
  for (let turn = 0; turn < 8; turn++) {
    entries.push({ type: "message", id: `u${turn}`, parentId: turn ? `a${turn - 1}` : null, message: { role: "user", content: [{ type: "text", text: `q${turn} ${"a".repeat(3000)}` }], timestamp: turn * 10 + 1 } });
    entries.push({ type: "message", id: `a${turn}`, parentId: `u${turn}`, message: { role: "assistant", content: [{ type: "text", text: `r${turn} ${"b".repeat(3000)}` }], stopReason: "stop", timestamp: turn * 10 + 2 } });
  }
  const entryData = { entries, leafId: "a7" };
  assert.equal(applySnapshotByteBudget("get_entries", entryData, { maxBytes: 18 * 1024, mediaCacheDir: cacheDir }), true);
  assert.equal(entryData.truncatedHead, true);
  assert.ok(entryData.entries.length >= 2 && entryData.entries.length < entries.length);
  assert.equal(entryData.entries[0].parentId, null);
  assert.equal(entryData.entries.at(-1).id, "a7");
  assert.ok(Buffer.byteLength(JSON.stringify(entryData), "utf8") <= 18 * 1024);

  // Case 3: Single turn with a massive toolResult is clipped safely to stay within budget.
  const singleTurn = {
    messages: [
      { role: "user", content: [{ type: "text", text: "inspect huge file" }], timestamp: 1 },
      { role: "toolResult", toolCallId: "tc1", toolName: "read", content: [{ type: "text", text: "L".repeat(200_000) }], isError: false, timestamp: 2 },
      { role: "assistant", content: [{ type: "text", text: "summary done" }], stopReason: "stop", timestamp: 3 },
    ],
  };
  assert.equal(applySnapshotByteBudget("get_messages", singleTurn, { maxBytes: 12 * 1024, mediaCacheDir: cacheDir }), true);
  assert.ok(Buffer.byteLength(JSON.stringify(singleTurn), "utf8") <= 12 * 1024);
  assert.equal(singleTurn.messages.at(-1).content[0].text, "summary done");
  const trimmedTool = singleTurn.messages.find((m) => m.role === "toolResult");
  assert.ok(trimmedTool?.content?.[0]?.text.includes("… [truncated]"), "oversized toolResult receives truncation marker");
});

test("daemon get_entries enforces PIPI_DAEMON_SNAPSHOT_MAX_BYTES end-to-end while keeping historyWatermark exact", async (t) => {
  const tmp = tempDir("pipi-daemon-budget-e2e-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const entries = [];
  for (let turn = 0; turn < 12; turn++) {
    entries.push({ type: "message", id: `u${turn}`, parentId: turn ? `a${turn - 1}` : null, message: { role: "user", content: [{ type: "text", text: `turn-${turn} ${"x".repeat(6000)}` }], timestamp: turn * 10 + 1 } });
    entries.push({ type: "message", id: `a${turn}`, parentId: `u${turn}`, message: { role: "assistant", content: [{ type: "text", text: `ans-${turn} ${"y".repeat(6000)}` }], stopReason: "stop", timestamp: turn * 10 + 2 } });
  }
  const file = path.join(workDir, "budget.jsonl");
  fs.writeFileSync(file, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
  const mockBin = writeMockAgent(tmp, { entries, leafId: "a11" });
  const ctrl = await openControl(homeDir, { HOME: tmp, PIPI_DAEMON_POOL: "0", PIPI_DAEMON_SNAPSHOT_MAX_BYTES: String(40 * 1024) });
  t.after(async () => {
    ctrl.client.close();
    try {
      const inst = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
      process.kill(inst.pid, "SIGTERM");
    } catch {}
    await removeTmp(tmp);
  });
  await configureMockAgents(ctrl, mockBin);
  const attached = await ctrl.call("attach", {
    session: { cwd: workDir, agentId: "pi", agentName: "Pi", driver: "pi", runtimeMode: "full-access", file },
  });
  const sid = attached.session.id;
  ctrl.events.length = 0;

  ctrl.client.send({ type: "in", sessionId: sid, streamId: "view-budget", line: JSON.stringify({ id: "c2", type: "get_entries", tailTurns: 12 }) });
  const out = await ctrl.waitUntil(() => ctrl.events.find((e) => e.type === "out" && e.sessionId === sid && e.line?.includes('"id":"c2"')));
  assert.ok(Buffer.byteLength(out.line, "utf8") <= 40 * 1024, `response line must stay within byte budget (got ${Buffer.byteLength(out.line, "utf8")})`);
  const record = JSON.parse(out.line);
  assert.equal(record.data.truncatedHead, true);
  assert.equal(record.data.entries.at(-1).id, "a11");
  assert.equal(record.data.entries[0].parentId, null);
  assert.equal(record.data.historyWatermark?.messageCount, 24, "full branch count is preserved for watermark cache");
});

test("/control WebSocket frameChunk splits > 8 MiB frames under 2 MiB and reassembles losslessly while keeping legacy clients compatible", async (t) => {
  // Direct boundary check: quotes, backslashes, control chars, CJK, and 4-byte emoji right on boundaries.
  const tricky = `{"a":"${'🚀中"\\\u0007'.repeat(600)}"}`;
  const trickyBounds = splitFrameChunkBounds(tricky, 1024);
  assert.ok(trickyBounds.length > 4);
  let rebuilt = "";
  for (let i = 0; i < trickyBounds.length; i++) {
    const [s, e] = trickyBounds[i];
    const part = tricky.slice(s, e);
    const wire = `${JSON.stringify({ type: "frame_chunk", id: "fc_1", index: i, total: trickyBounds.length, data: part })}\n`;
    assert.ok(Buffer.byteLength(wire, "utf8") <= 1024, `chunk ${i} exceeded wire budget: ${Buffer.byteLength(wire, "utf8")}`);
    rebuilt += part;
  }
  assert.equal(rebuilt, tricky, "splitFrameChunkBounds never drops characters or splits surrogate pairs");

  // End-to-end over real loopback WebSocket with a > 9.5 MiB payload.
  const tmp = tempDir("pipi-daemon-frame-chunk-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const giantBody = `${"🚀中文Line\"".repeat(700_000)}TAIL_OK`;
  assert.ok(Buffer.byteLength(giantBody, "utf8") > 9 * 1024 * 1024, "fixture payload exceeds nsh's 8 MiB WebSocket frame limit");
  const entries = [
    { type: "message", id: "u0", parentId: null, message: { role: "user", content: [{ type: "text", text: "load giant" }], timestamp: 1 } },
    { type: "message", id: "a0", parentId: "u0", message: { role: "assistant", content: [{ type: "text", text: giantBody }], stopReason: "stop", timestamp: 2 } },
  ];
  const mockBin = writeMockAgent(tmp, { entries, leafId: "a0" });
  // Raise snapshot byte budget above payload size so Defense 3 (frame_chunk) carries the full > 9 MiB frame.
  const ctrl = await openControl(homeDir, {
    HOME: tmp,
    PIPI_DAEMON_POOL: "0",
    PIPI_DAEMON_SNAPSHOT_MAX_BYTES: String(24 * 1024 * 1024),
  });
  t.after(async () => {
    ctrl.client.close();
    try {
      const inst = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
      process.kill(inst.pid, "SIGTERM");
    } catch {}
    await removeTmp(tmp);
  });
  await configureMockAgents(ctrl, mockBin);
  const instance = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
  const wsUrl = `ws://127.0.0.1:${instance.httpPort ?? instance.mcpPort}/control`;

  const openWs = async (frameChunk) => {
    const ws = new WebSocket(wsUrl);
    const rawFrameBytes = [];
    const records = [];
    let chunkFramesSeen = 0;
    const inflight = new Map();
    let wsClosed = false;
    let buf = "";
    const ingest = (msg) => {
      if (msg.type === "frame_chunk") {
        chunkFramesSeen++;
        let entry = inflight.get(msg.id);
        if (!entry) {
          entry = { parts: new Array(msg.total), received: 0, total: msg.total };
          inflight.set(msg.id, entry);
        }
        if (entry.parts[msg.index] === undefined) entry.received++;
        entry.parts[msg.index] = msg.data;
        if (entry.received === entry.total) {
          inflight.delete(msg.id);
          ingest(JSON.parse(entry.parts.join("")));
        }
        return;
      }
      records.push(msg);
    };
    ws.onmessage = (event) => {
      if (typeof event.data !== "string") return;
      rawFrameBytes.push(Buffer.byteLength(event.data, "utf8"));
      buf += event.data;
      let pos = 0;
      for (;;) {
        const at = buf.indexOf("\n", pos);
        if (at === -1) break;
        const line = buf.slice(pos, at);
        pos = at + 1;
        if (line) ingest(JSON.parse(line));
      }
      if (pos > 0) buf = buf.slice(pos);
    };
    ws.onclose = () => {
      wsClosed = true;
    };
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = () => reject(new Error("ws open failed"));
    });
    ws.send(`${JSON.stringify({ type: "auth", token: instance.token, kind: "ui", ...(frameChunk ? { frameChunk: true } : {}) })}\n`);
    await ctrl.waitUntil(() => records.some((r) => r.type === "hello"));
    return {
      ws,
      records,
      rawFrameBytes,
      chunkFramesSeen: () => chunkFramesSeen,
      closed: () => wsClosed,
      send: (rec) => ws.send(`${JSON.stringify(rec)}\n`),
    };
  };

  const chunkedWs = await openWs(true);
  const legacyWs = await openWs(false);
  t.after(() => {
    try { chunkedWs.ws.close(); } catch {}
    try { legacyWs.ws.close(); } catch {}
  });

  chunkedWs.send({ id: "att-1", type: "attach", session: { cwd: workDir, agentId: "pi", agentName: "Pi", driver: "pi", runtimeMode: "full-access" } });
  const attached = await ctrl.waitUntil(() => chunkedWs.records.find((r) => r.id === "att-1" && r.type === "attached"));
  const sid = attached.session.id;

  legacyWs.send({ id: "att-2", type: "attach", session: { id: sid, cwd: workDir, agentId: "pi", agentName: "Pi", driver: "pi", runtimeMode: "full-access" } });
  await ctrl.waitUntil(() => legacyWs.records.find((r) => r.id === "att-2" && r.type === "attached"));

  // Request the > 9.5 MiB snapshot on the chunk-capable WebSocket.
  chunkedWs.send({ type: "in", sessionId: sid, streamId: "att-1", line: JSON.stringify({ id: "c_big", type: "get_entries" }) });
  const giantOut = await ctrl.waitUntil(
    () => chunkedWs.records.find((r) => r.type === "out" && r.sessionId === sid && typeof r.line === "string" && r.line.includes('"id":"c_big"')),
    15_000,
  );
  const parsedBig = JSON.parse(giantOut.line);
  assert.equal(parsedBig.data.entries[1].message.content[0].text, giantBody, "chunked WebSocket reassembles > 9 MiB payload byte-for-byte");
  assert.ok(chunkedWs.chunkFramesSeen() >= 5, `expected multiple frame_chunk frames, got ${chunkedWs.chunkFramesSeen()}`);
  const maxWireBytes = Math.max(...chunkedWs.rawFrameBytes);
  assert.ok(maxWireBytes <= 2 * 1024 * 1024, `every raw WebSocket frame must stay <= 2 MiB (max was ${maxWireBytes})`);
  assert.equal(chunkedWs.closed(), false, "WebSocket stays healthy after > 9 MiB chunked transfer");

  // Follow-up command on the same WebSocket proves the connection remained healthy.
  chunkedWs.send({ type: "in", sessionId: sid, streamId: "att-1", line: JSON.stringify({ id: "c_after", type: "get_state" }) });
  await ctrl.waitUntil(() => chunkedWs.records.find((r) => r.type === "out" && r.sessionId === sid && r.line?.includes('"id":"c_after"')));

  // Legacy client without `frameChunk` receives unchunked frames (backward compatibility).
  legacyWs.send({ type: "in", sessionId: sid, streamId: "att-2", line: JSON.stringify({ id: "c_legacy", type: "get_entries" }) });
  const legacyOut = await ctrl.waitUntil(
    () => legacyWs.records.find((r) => r.type === "out" && r.sessionId === sid && typeof r.line === "string" && r.line.includes('"id":"c_legacy"')),
    15_000,
  );
  assert.equal(legacyWs.chunkFramesSeen(), 0, "legacy client without frameChunk never receives frame_chunk frames");
  assert.equal(JSON.parse(legacyOut.line).data.entries[1].message.content[0].text, giantBody);
});

test("session_send exchange limit resets on real human input at either end and ignores non-human traffic", async (t) => {
  const tmp = tempDir("pipi-pair-reset-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const mockBin = writeMockAgent(tmp);

  const ctrl = await openControl(homeDir, { HOME: tmp });
  t.after(async () => {
    ctrl.client.close();
    try {
      const info = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
      process.kill(info.pid, "SIGTERM");
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  await configureMockAgents(ctrl, mockBin);

  const sender = (await ctrl.call("start_session", { input: { title: "Sender", agentId: "pi", cwd: workDir, message: "ready-sender" } })).session;
  const receiver = (await ctrl.call("start_session", { input: { title: "Receiver", agentId: "pi", cwd: workDir, message: "ready-receiver" } })).session;
  const thirdParty = (await ctrl.call("start_session", { input: { title: "ThirdParty", agentId: "pi", cwd: workDir, message: "ready-third" } })).session;
  await ctrl.call("wait", { sessionId: sender.id });
  await ctrl.call("wait", { sessionId: receiver.id });
  await ctrl.call("wait", { sessionId: thirdParty.id });

  // Helper: instruct `fromSession` via a non-human external harness envelope to invoke MCP `session_send` to `toSession`.
  let harnessSeq = 0;
  const readJsonlLines = (sid) => {
    const file = ctrl.sessions.get(sid)?.file;
    if (!file || !fs.existsSync(file)) return [];
    return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
  };
  const mcpSessionSend = async (fromSession, toSession, message) => {
    const tag = `${message}#${++harnessSeq}`;
    const beforeLines = readJsonlLines(fromSession.id).length;
    const cmd = `mcp:session_send:${JSON.stringify({ session: toSession.id, message: tag })}`;
    await ctrl.call("send", { sessionId: fromSession.id, message: cmd, fromLabel: "test-harness" });
    let parsed;
    await ctrl.waitUntil(() => {
      const entries = readJsonlLines(fromSession.id);
      for (let i = entries.length - 1; i >= beforeLines; i--) {
        const msg = entries[i]?.message;
        if (msg?.role !== "assistant") continue;
        const text = Array.isArray(msg.content) ? msg.content.map((b) => b.text || "").join("") : String(msg.content || "");
        try {
          const candidate = JSON.parse(text);
          if (typeof candidate.isError === "boolean" && typeof candidate.text === "string") {
            parsed = candidate;
            return true;
          }
        } catch {}
      }
      return false;
    }, 10_000);
    await ctrl.call("wait", { sessionId: toSession.id });
    await ctrl.call("wait", { sessionId: fromSession.id });
    return parsed;
  };

  // Scenario 4: unattended continuous agent-to-agent sends hit MAX_PAIR_DEPTH (8) and refuse on the 9th.
  for (let i = 1; i <= 8; i++) {
    const res = await mcpSessionSend(sender, receiver, `auto-${i}`);
    assert.equal(res.isError, false, `unattended send #${i} should succeed: ${res.text}`);
    await ctrl.call("wait", { sessionId: receiver.id });
  }
  const blocked = await mcpSessionSend(sender, receiver, "auto-9");
  assert.equal(blocked.isError, true, "9th unattended send must trip exchange limit");
  assert.match(blocked.text, /exchange limit reached between these two sessions/);

  // Scenario 5: non-human messages (third-party agent, external label, automation <pipi-event>, raw protocol envelopes)
  // must NEVER reset the `(sender, receiver)` pair counter.
  await ctrl.call("send", { sessionId: sender.id, message: "from-third-party", fromSessionId: thirdParty.id });
  await ctrl.call("send", { sessionId: receiver.id, message: "from-third-party", fromSessionId: thirdParty.id });
  await ctrl.call("wait", { sessionId: sender.id });
  await ctrl.call("wait", { sessionId: receiver.id });
  let stillBlocked = await mcpSessionSend(sender, receiver, "after-third-party");
  assert.equal(stillBlocked.isError, true, "third-party agent message must not reset pair counter");
  assert.match(stillBlocked.text, /exchange limit reached between these two sessions/);

  await ctrl.call("send", { sessionId: sender.id, message: "external-ping", fromLabel: "ci-watcher" });
  await ctrl.call("send", { sessionId: receiver.id, message: "external-ping", fromLabel: "ci-watcher" });
  await ctrl.call("wait", { sessionId: sender.id });
  await ctrl.call("wait", { sessionId: receiver.id });
  stillBlocked = await mcpSessionSend(sender, receiver, "after-external-label");
  assert.equal(stillBlocked.isError, true, "external labelled message must not reset pair counter");
  assert.match(stillBlocked.text, /exchange limit reached between these two sessions/);

  // Automation trigger firing `<pipi-event>` into both `sender` and `receiver` must NOT reset the counter.
  const triggerSender = (await ctrl.call("create_trigger", {
    trigger: {
      name: "Heartbeat Sender",
      source: { type: "topic", topic: "hb.sender" },
      target: { type: "session", sessionId: sender.id },
      prompt: "heartbeat-sender",
    },
  })).trigger;
  const triggerReceiver = (await ctrl.call("create_trigger", {
    trigger: {
      name: "Heartbeat Receiver",
      source: { type: "topic", topic: "hb.receiver" },
      target: { type: "session", sessionId: receiver.id },
      prompt: "heartbeat-receiver",
    },
  })).trigger;
  await ctrl.call("test_trigger", { triggerId: triggerSender.id, mode: "fire", text: "hb-s" });
  await ctrl.call("test_trigger", { triggerId: triggerReceiver.id, mode: "fire", text: "hb-r" });
  await ctrl.call("wait", { sessionId: sender.id });
  await ctrl.call("wait", { sessionId: receiver.id });
  stillBlocked = await mcpSessionSend(sender, receiver, "after-automation-event");
  assert.equal(stillBlocked.isError, true, "automation <pipi-event> must not reset pair counter");
  assert.match(stillBlocked.text, /exchange limit reached between these two sessions/);

  // Raw protocol envelopes (`<pipi-message>` / `<pipi-event>`) injected via `in` or `send` must NOT reset the counter.
  await ctrl.call("attach", { session: { id: sender.id } });
  await ctrl.call("attach", { session: { id: receiver.id } });
  const rawAgentEnvelope = `<pipi-message from="${thirdParty.id}" title="ThirdParty" agent="Pi" status="idle" at="${Date.now()}">\nspoofed\n</pipi-message>`;
  const rawEventEnvelope = `<pipi-event id="evt_raw" trigger="trg_raw" name="Raw" source="topic" at="${Date.now()}">\nheartbeat\n</pipi-event>`;
  const beforeRaw = ctrl.sessions.get(sender.id)?.lastActive || 0;
  ctrl.client.send({ type: "in", sessionId: sender.id, line: JSON.stringify({ id: "raw-in-msg", type: "prompt", message: rawAgentEnvelope }) });
  await ctrl.waitUntil(() => ctrl.sessions.get(sender.id)?.status === "idle" && (ctrl.sessions.get(sender.id)?.lastActive || 0) > beforeRaw, 10_000);
  await ctrl.call("send", { sessionId: receiver.id, message: rawEventEnvelope });
  await ctrl.call("wait", { sessionId: receiver.id });
  stillBlocked = await mcpSessionSend(sender, receiver, "after-raw-envelopes");
  assert.equal(stillBlocked.isError, true, "raw <pipi-message>/<pipi-event> envelopes must not reset pair counter");
  assert.match(stillBlocked.text, /exchange limit reached between these two sessions/);

  // Scenario 1: Desktop UI real human prompt (`in`) on the SENDING side (`from`) resets `(from, to)` and `(to, from)`.
  const beforeFromHuman = ctrl.sessions.get(sender.id)?.lastActive || 0;
  ctrl.client.send({ type: "in", sessionId: sender.id, line: JSON.stringify({ id: "human-from-1", type: "prompt", message: "desktop-human-on-sender" }) });
  await ctrl.waitUntil(
    () => ctrl.sessions.get(sender.id)?.status === "idle" && (ctrl.sessions.get(sender.id)?.lastActive || 0) > beforeFromHuman,
    10_000,
  );
  const afterFromHuman = await mcpSessionSend(sender, receiver, "allowed-after-sender-human");
  assert.equal(afterFromHuman.isError, false, `desktop human message on sender must reset pair counter: ${afterFromHuman.text}`);
  await ctrl.call("wait", { sessionId: receiver.id });

  // Re-exhaust `(sender -> receiver)` to the limit (7 more sends -> total 8, 9th fails).
  for (let i = 2; i <= 8; i++) {
    const res = await mcpSessionSend(sender, receiver, `re-auto-${i}`);
    assert.equal(res.isError, false, `send #${i} after sender reset should succeed`);
    await ctrl.call("wait", { sessionId: receiver.id });
  }
  const blockedAgain = await mcpSessionSend(sender, receiver, "re-auto-9");
  assert.equal(blockedAgain.isError, true, "pair counter must still enforce limit after reset");
  assert.match(blockedAgain.text, /exchange limit reached between these two sessions/);

  // Scenario 3: Desktop UI real human prompt (`in`) on the RECEIVING side (`to`) resets `(from, to)` and `(to, from)`.
  const beforeToHuman = ctrl.sessions.get(receiver.id)?.lastActive || 0;
  ctrl.client.send({ type: "in", sessionId: receiver.id, line: JSON.stringify({ id: "human-to-1", type: "prompt", message: "desktop-human-on-receiver" }) });
  await ctrl.waitUntil(
    () => ctrl.sessions.get(receiver.id)?.status === "idle" && (ctrl.sessions.get(receiver.id)?.lastActive || 0) > beforeToHuman,
    10_000,
  );
  const afterToHuman = await mcpSessionSend(sender, receiver, "allowed-after-receiver-human");
  assert.equal(afterToHuman.isError, false, `desktop human message on receiver must reset pair counter: ${afterToHuman.text}`);
  await ctrl.call("wait", { sessionId: receiver.id });

  // Group chat human message (`group_send`) routed to a persona also resets that persona's pair counter.
  const pipPersona = (await ctrl.call("start_session", { input: { title: "Pip", agentId: "pi", cwd: workDir, persona: true, personaId: "default", message: "ready-pip" } })).session;
  const novaPersona = (await ctrl.call("start_session", { input: { title: "Nova", agentId: "pi", cwd: workDir, persona: true, personaId: "nova", message: "ready-nova" } })).session;
  await ctrl.call("wait", { sessionId: pipPersona.id });
  await ctrl.call("wait", { sessionId: novaPersona.id });
  for (let i = 1; i <= 8; i++) {
    await ctrl.call("send", { sessionId: receiver.id, message: `pip-auto-${i}`, fromSessionId: pipPersona.id });
    await ctrl.call("wait", { sessionId: receiver.id });
  }
  await assert.rejects(
    ctrl.call("send", { sessionId: receiver.id, message: "pip-auto-9", fromSessionId: pipPersona.id }),
    /exchange limit reached between these two sessions/,
  );
  const createdGroup = (await ctrl.call("group_create", { name: "Reset Group", memberPersonaIds: ["default", "nova"], defaultPersonaId: "default" })).group;
  await ctrl.call("group_send", { groupId: createdGroup.id, mentions: ["default"], message: "group-human-reset" });
  await ctrl.call("wait", { sessionId: pipPersona.id });
  const afterGroupHuman = await ctrl.call("send", { sessionId: receiver.id, message: "pip-after-group-reset", fromSessionId: pipPersona.id });
  assert.equal(afterGroupHuman.attributedFrom, pipPersona.id);
});

function writeGroup2MockAgent(dir) {
  const controlDir = path.join(dir, "g2-control");
  fs.mkdirSync(controlDir, { recursive: true });
  const rulesPath = path.join(controlDir, "rules.json");
  const promptsLogPath = path.join(controlDir, "prompts.jsonl");
  const mcpResultsLogPath = path.join(controlDir, "mcp-results.jsonl");
  fs.writeFileSync(rulesPath, "[]");
  const scriptPath = path.join(dir, "mock-g2-pi.mjs");
  const code = `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

if (process.argv[2] === "--version") {
  process.stdout.write("1.8.0\\n");
  process.exit(0);
}

const CONTROL_DIR = ${JSON.stringify(controlDir)};
const RULES_PATH = ${JSON.stringify(rulesPath)};
const PROMPTS_LOG = ${JSON.stringify(promptsLogPath)};
const MCP_LOG = ${JSON.stringify(mcpResultsLogPath)};
let seq = 0;
let messages = [];
const sessionFile = path.join(process.cwd(), "g2-transcript-" + process.pid + ".jsonl");
let streaming = false;
let aborted = false;
const queued = { steering: [], followUp: [] };
const emit = (record) => process.stdout.write(JSON.stringify(record) + "\\n");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function saveMessages() {
  try {
    fs.writeFileSync(sessionFile, messages.map((message) => JSON.stringify({ type: "message", message })).join("\\n") + (messages.length ? "\\n" : ""));
  } catch {}
}

async function callMcp(name, args) {
  const res = await fetch(process.env.PIPI_ORCHESTRATOR_URL, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + process.env.PIPI_ORCHESTRATOR_TOKEN },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++seq, method: "tools/call", params: { name, arguments: args } }),
  });
  return res.json();
}

async function waitGate(name) {
  const file = path.join(CONTROL_DIR, "gate-" + name);
  const deadline = Date.now() + 12000;
  while (!aborted && Date.now() < deadline) {
    if (fs.existsSync(file)) return;
    await sleep(15);
  }
}

function matchRule(prompt) {
  let rules = [];
  try { rules = JSON.parse(fs.readFileSync(RULES_PATH, "utf8")); } catch {}
  const cwd = process.cwd();
  for (const rule of rules) {
    if (!rule || typeof rule !== "object") continue;
    if (rule.cwdIncludes && !cwd.includes(rule.cwdIncludes)) continue;
    if (rule.match && !prompt.includes(rule.match)) continue;
    if (rule.notMatch && prompt.includes(rule.notMatch)) continue;
    if (rule.regex && !new RegExp(rule.regex).test(prompt)) continue;
    if (rule.once) {
      const marker = path.join(CONTROL_DIR, "fired-" + rule.once);
      try {
        fs.writeFileSync(marker, "1", { flag: "wx" });
      } catch {
        continue;
      }
    }
    return rule;
  }
  return undefined;
}

async function oneTurn(prompt, images = []) {
  const user = { role: "user", content: images.length ? [{ type: "text", text: prompt }, ...images] : prompt, timestamp: Date.now() };
  messages.push(user);
  saveMessages();
  try {
    fs.appendFileSync(PROMPTS_LOG, JSON.stringify({ cwd: process.cwd(), pid: process.pid, prompt, imageCount: images.length, at: Date.now() }) + "\\n");
  } catch {}
  emit({ type: "turn_start" });
  emit({ type: "message_start", message: user });
  emit({ type: "message_end", message: user });

  const rule = matchRule(prompt);
  let reply = rule?.reply ?? "ack";
  if (rule?.die) {
    setTimeout(() => process.exit(42), 5);
    await new Promise(() => {});
  }
  if (rule?.fail) {
    const failed = { role: "assistant", content: [], stopReason: "error", errorMessage: String(rule.fail), timestamp: Date.now() };
    messages.push(failed);
    saveMessages();
    emit({ type: "message_start", message: failed });
    emit({ type: "message_end", message: failed });
    emit({ type: "turn_end" });
    return;
  }
  if (rule?.block) {
    emit({
      type: "extension_ui_request",
      id: "dlg_" + (++seq),
      method: "confirm",
      params: { title: "Approve group action", prompt: String(rule.block) },
    });
    await waitGate("block-never");
  }
  if (rule?.waitBeforeCalls) await waitGate(rule.waitBeforeCalls);
  if (Array.isArray(rule?.calls)) {
    for (const call of rule.calls) {
      try {
        const res = await callMcp(call.name, call.args || {});
        fs.appendFileSync(MCP_LOG, JSON.stringify({ tag: call.tag || call.name, name: call.name, res, at: Date.now() }) + "\\n");
      } catch (err) {
        fs.appendFileSync(MCP_LOG, JSON.stringify({ tag: call.tag || call.name, name: call.name, thrown: String(err?.message || err), at: Date.now() }) + "\\n");
      }
    }
  }
  if (rule?.wait) await waitGate(rule.wait);

  const asst = { role: "assistant", content: [{ type: "text", text: reply }], stopReason: aborted ? "aborted" : "stop", timestamp: Date.now() };
  messages.push(asst);
  saveMessages();
  emit({ type: "message_start", message: asst });
  emit({ type: "message_end", message: asst });
  emit({ type: "turn_end" });
}

async function run(prompt, images = []) {
  streaming = true;
  aborted = false;
  emit({ type: "agent_start" });
  let next = { text: prompt, images };
  while (next) {
    await oneTurn(next.text, next.images || []);
    if (aborted) break;
    const text = queued.steering.shift() ?? queued.followUp.shift();
    next = text === undefined ? undefined : { text, images: [] };
    if (next) emit({ type: "queue_update", steering: [...queued.steering], followUp: [...queued.followUp] });
  }
  streaming = false;
  emit({ type: "agent_end", willRetry: false });
  emit({ type: "agent_settled", aborted });
}

function answer(cmd) {
  if (cmd.type === "get_state") {
    return { sessionId: "mock-g2", sessionFile, isStreaming: streaming, isCompacting: false, messageCount: messages.length, pendingMessageCount: queued.steering.length + queued.followUp.length, thinkingLevel: "medium", steeringMode: "one-at-a-time", followUpMode: "one-at-a-time", autoCompactionEnabled: true, model: { id: "mock-1", name: "Mock 1", api: "mock", provider: "mock", reasoning: true, input: ["text", "image"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } };
  }
  if (cmd.type === "get_messages") return { messages };
  if (cmd.type === "get_entries") return { entries: messages.map((message, i) => ({ type: "message", id: String(i), parentId: i ? String(i - 1) : null, message })), leafId: messages.length ? String(messages.length - 1) : null };
  if (cmd.type === "abort") {
    aborted = streaming;
    queued.steering.length = 0;
    queued.followUp.length = 0;
    emit({ type: "queue_update", steering: [], followUp: [] });
    return {};
  }
  if (cmd.type === "prompt" || cmd.type === "steer" || cmd.type === "follow_up") {
    const text = String(cmd.message ?? "");
    if (streaming) {
      const steer = cmd.type === "steer" || cmd.streamingBehavior === "steer";
      (steer ? queued.steering : queued.followUp).push(text);
      emit({ type: "queue_update", steering: [...queued.steering], followUp: [...queued.followUp] });
      return { disposition: "queued" };
    }
    void run(text, Array.isArray(cmd.images) ? cmd.images : []);
    return { disposition: "started" };
  }
  return {};
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (let at = buffer.indexOf("\\n"); at !== -1; at = buffer.indexOf("\\n")) {
    const line = buffer.slice(0, at);
    buffer = buffer.slice(at + 1);
    if (!line.trim()) continue;
    let cmd;
    try { cmd = JSON.parse(line); } catch { continue; }
    try {
      emit({ id: cmd.id, type: "response", command: cmd.type, success: true, data: answer(cmd) });
    } catch (error) {
      emit({ id: cmd.id, type: "response", command: cmd.type, success: false, error: String(error?.message || error) });
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`;
  fs.writeFileSync(scriptPath, code, { mode: 0o755 });
  return {
    mockBin: scriptPath,
    setRules: (rules) => fs.writeFileSync(rulesPath, JSON.stringify(rules, null, 2)),
    release: (name) => fs.writeFileSync(path.join(controlDir, `gate-${name}`), "go"),
    readPrompts: () =>
      fs.existsSync(promptsLogPath)
        ? fs.readFileSync(promptsLogPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))
        : [],
    readMcpResults: () =>
      fs.existsSync(mcpResultsLogPath)
        ? fs.readFileSync(mcpResultsLogPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))
        : [],
  };
}

async function setupGroup2Daemon(t, prefix) {
  const tmp = tempDir(prefix);
  const homeDir = path.join(tmp, "home");
  const harness = writeGroup2MockAgent(tmp);
  const ctrl = await openControl(homeDir, { HOME: tmp, PI_CODING_AGENT_DIR: path.join(tmp, "agent"), PIPI_DAEMON_LINGER: "0" });
  let ctrlClosed = false;
  const closeCtrl = async () => {
    if (ctrlClosed) return;
    ctrlClosed = true;
    try {
      await Promise.race([ctrl.call("shutdown_now"), new Promise((r) => setTimeout(r, 1500))]);
    } catch {}
    ctrl.client.close();
  };
  t.after(async () => {
    await closeCtrl();
    try {
      const info = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
      process.kill(info.pid, "SIGTERM");
    } catch {}
    await new Promise((r) => setTimeout(r, 80));
    await removeTmp(tmp);
  });
  await ctrl.call("config", {
    agents: [
      {
        id: "pi",
        name: "Pi",
        driver: "pi",
        available: true,
        enabled: true,
        binaryPath: harness.mockBin,
        models: [{ id: "mock-1", name: "Mock 1", provider: "mock", input: ["text", "image"] }],
        supportedRuntimeModes: ["full-access"],
        supportsWorktree: false,
      },
    ],
    overrides: { pi: { binaryPath: harness.mockBin } },
    allowAgentTools: true,
    sendScope: "children",
    maxDepth: 3,
    maxRunning: 8,
    worktreeDefault: false,
    linger: true,
  });
  const startPersona = async (personaId, personaName, extra = {}) => {
    const started = (await ctrl.call("start_session", { input: { persona: true, personaId, personaName, agentId: "pi", ...extra } })).session;
    await ctrl.waitUntil(() => ctrl.sessions.get(started.id)?.loaded === true);
    return started;
  };
  const readGroup = async (groupId) => (await ctrl.call("group_read", { groupId, limit: 200 })).group;
  const listSessions = async () => (await ctrl.call("list")).sessions;
  return { tmp, homeDir, ctrl, closeCtrl, harness, startPersona, readGroup, listSessions };
}

test("extractPersonaSpecialty strips Markdown noise and group roster prefers description -> persona.json -> PERSONA.md -> fallback", async (t) => {
  // Unit checks for extractPersonaSpecialty
  const zhDoc = `---
role: designer
---
# 视觉设计师

## 核心专长
负责 **macOS 桌面应用** 视觉设计与 [Liquid Glass](https://example.com) 质感打磨。
擅长交互细节验收与像素级组件规范。

\`\`\`tsx
const x = 1;
\`\`\`

- 不应超过两句`;
  const zhBrief = extractPersonaSpecialty(zhDoc);
  assert.equal(zhBrief, "负责 macOS 桌面应用 视觉设计与 Liquid Glass 质感打磨。擅长交互细节验收与像素级组件规范。");
  assert.ok(!zhBrief.includes("#") && !zhBrief.includes("```") && !zhBrief.includes("const x"));

  const longEnDoc = `# Auditor\n\n- **Security audits**: Reviews race conditions, fail-open permission checks, supply-chain scripts, memory leaks, and contract drift across native desktop and sidecar daemons in detail.\n- Writes clear reports.\n`;
  const enBrief = extractPersonaSpecialty(longEnDoc);
  assert.ok([...enBrief].length <= 140, `expected <= 140 chars, got ${[...enBrief].length}: ${enBrief}`);
  assert.ok(enBrief.includes("Security audits"));
  assert.equal(extractPersonaSpecialty("# Empty\n## Only Headings\n---\n"), "");

  // End-to-end roster priority check through real daemon
  const { homeDir, ctrl, harness, startPersona, readGroup } = await setupGroup2Daemon(t, "pipi-g2-roster-");
  await startPersona("alpha", "Alpha");
  await ctrl.call("tool", { name: "persona_update", args: { personaId: "alpha", description: "Session-level architecture lead" } });
  const beta = await startPersona("beta", "Beta");
  await ctrl.waitUntil(() => ctrl.sessions.get(beta.id)?.file);
  // beta has description only in persona.json (not on in-memory session.description)
  const betaDir = path.join(homeDir, "personas", "beta");
  fs.writeFileSync(
    path.join(betaDir, "persona.json"),
    JSON.stringify({ version: 1, personaId: "beta", sessionId: beta.id, title: "Beta", description: "Manifest QA strategist" }, null, 2),
    { mode: 0o600 },
  );
  await startPersona("gamma", "Gamma");
  // gamma has no description anywhere, only PERSONA.md
  const gammaDir = path.join(homeDir, "personas", "gamma");
  fs.writeFileSync(
    path.join(gammaDir, "PERSONA.md"),
    "# Gamma\n\n## Specialty\nOwns Rust GPU rendering and layout debugging.\n\n```rust\nfn main() {}\n```\n",
    { mode: 0o600 },
  );
  await startPersona("delta", "Delta");
  // delta has heading-only PERSONA.md -> falls back to general assistant
  fs.writeFileSync(path.join(homeDir, "personas", "delta", "PERSONA.md"), "# Delta\n\n## Notes\n", { mode: 0o600 });

  harness.setRules([{ match: "roster-probe", reply: "roster-ok" }]);
  const group = (await ctrl.call("group_create", { name: "Command Room", memberPersonaIds: ["alpha", "beta", "gamma", "delta"] })).group;
  await ctrl.call("group_send", { groupId: group.id, mentions: ["alpha"], message: "roster-probe" });
  await ctrl.waitUntil(async () => (await readGroup(group.id)).messages.some((m) => m.text === "roster-ok"));

  const alphaPrompt = harness.readPrompts().find((entry) => entry.prompt.includes("roster-probe"))?.prompt || "";
  assert.match(alphaPrompt, /Alpha\(alpha: Session-level architecture lead\)/);
  assert.match(alphaPrompt, /Beta\(beta: Manifest QA strategist\)/);
  assert.match(alphaPrompt, /Gamma\(gamma: Owns Rust GPU rendering and layout debugging\.\)/);
  assert.match(alphaPrompt, /Delta\(delta: general assistant\)/);
  assert.match(alphaPrompt, /session_send\(\{ personaId, groupId:/);
  assert.match(alphaPrompt, /<pipi-noop\/>/);
});

test("Group Chat 2.0 4-agent closed loop: visible @B bubble, child & grandchild originGroupId inheritance, present_files media, and zero 1:1 unread", async (t) => {
  const { tmp, ctrl, harness, startPersona, readGroup, listSessions } = await setupGroup2Daemon(t, "pipi-g2-loop-");
  const alpha = await startPersona("alpha", "Alpha");
  const beta = await startPersona("beta", "Beta");
  const gamma = await startPersona("gamma", "Gamma");
  const delta = await startPersona("delta", "Delta");
  const workDir = path.join(tmp, "repo");
  fs.mkdirSync(workDir, { recursive: true });
  // Create real local PNG + MP4 fixtures for present_files
  const pngPath = path.join(workDir, "result.png");
  fs.writeFileSync(
    pngPath,
    Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+f3sAAAAASUVORK5CYII=", "base64"),
  );
  const mp4Path = path.join(workDir, "demo.mp4");
  fs.writeFileSync(mp4Path, Buffer.from("000000186674797069736f6d0000020069736f6d69736f32", "hex"));

  const group = (await ctrl.call("group_create", { name: "War Room", memberPersonaIds: ["alpha", "beta", "gamma", "delta"] })).group;

  harness.setRules([
    {
      once: "alpha-dispatch",
      cwdIncludes: path.join("personas", "alpha"),
      match: "big-launch-task",
      calls: [
        {
          tag: "alpha-to-beta",
          name: "session_send",
          args: { personaId: "beta", groupId: group.id, message: "请排查渲染回归并产出验证截图" },
        },
      ],
      reply: "<pipi-noop/>",
    },
    {
      once: "beta-start-child",
      cwdIncludes: path.join("personas", "beta"),
      match: "请排查渲染回归并产出验证截图",
      waitBeforeCalls: "beta-go",
      calls: [
        {
          tag: "beta-spawn-child",
          name: "session_start",
          args: { title: "Fix visual.rs", agent: "pi", cwd: workDir, message: "child-fix-task" },
        },
      ],
      reply: "<pipi-noop/>",
    },
    {
      once: "child-spawn-grandchild",
      cwdIncludes: "repo",
      match: "child-fix-task",
      calls: [
        {
          tag: "child-spawn-grand",
          name: "session_start",
          args: { title: "Run visual checks", agent: "pi", cwd: workDir, message: "grandchild-verify-task" },
        },
      ],
      reply: "<no-reply/>",
    },
    {
      once: "grandchild-finish",
      cwdIncludes: "repo",
      match: "grandchild-verify-task",
      reply: "grandchild-all-green",
    },
    {
      once: "child-summarize",
      cwdIncludes: "repo",
      match: "grandchild-all-green",
      reply: "child-fix-verified-ok",
    },
    {
      once: "beta-final-report",
      cwdIncludes: path.join("personas", "beta"),
      match: "child-fix-verified-ok",
      calls: [
        {
          tag: "beta-present",
          name: "present_files",
          args: { files: [{ path: pngPath, title: "Visual diff" }, { path: mp4Path, title: "Demo clip" }] },
        },
      ],
      reply: "排查完成：visual.rs 回归已修复并通过验证。",
    },
  ]);

  await ctrl.call("group_send", { groupId: group.id, mentions: ["alpha"], message: "big-launch-task" });

  // Alpha's visible @Beta bubble MUST land in timeline immediately BEFORE Beta is even released to reply!
  await ctrl.waitUntil(async () => {
    const g = await readGroup(group.id);
    return g.messages.length === 2 && g.messages[1].senderPersonaId === "alpha";
  });
  const mid = await readGroup(group.id);
  assert.equal(mid.messages[0].role, "user");
  assert.equal(mid.messages[0].text, "big-launch-task");
  assert.equal(mid.messages[1].role, "assistant");
  assert.equal(mid.messages[1].senderPersonaId, "alpha");
  assert.equal(mid.messages[1].text, "@Beta 请排查渲染回归并产出验证截图");
  assert.deepEqual(mid.messages[1].mentions, ["beta"]);

  // Release Beta to spawn child -> grandchild -> report back to Beta -> final reply + present_files!
  harness.release("beta-go");
  await ctrl.waitUntil(async () => {
    const g = await readGroup(group.id);
    return g.messages.some((m) => m.senderPersonaId === "beta" && m.text.includes("排查完成"));
  }, 15_000);

  const finalGroup = await readGroup(group.id);
  assert.equal(finalGroup.messages.length, 3, `expected exact 3 messages [User, Alpha @Beta, Beta result], got: ${JSON.stringify(finalGroup.messages.map((m) => [m.senderPersonaId, m.text]))}`);
  assert.equal(finalGroup.messages[0].role, "user");
  assert.equal(finalGroup.messages[1].senderPersonaId, "alpha");
  assert.equal(finalGroup.messages[1].text, "@Beta 请排查渲染回归并产出验证截图");
  assert.equal(finalGroup.messages[2].senderPersonaId, "beta");
  assert.equal(finalGroup.messages[2].senderName, "Beta");
  assert.equal(finalGroup.messages[2].text, "排查完成：visual.rs 回归已修复并通过验证。");
  assert.deepEqual(finalGroup.messages[2].attachments, [pngPath, mp4Path]);
  assert.equal(finalGroup.respondingPersonaId, undefined);

  // Verify Beta received <pipi-group ... hop="1" from="Alpha">
  const betaWakePrompt = harness.readPrompts().find((p) => p.cwd.includes(path.join("personas", "beta")) && p.prompt.includes("请排查渲染回归并产出验证截图"))?.prompt || "";
  assert.match(betaWakePrompt, new RegExp(`<pipi-group id="${group.id}" name="War Room" hop="1" from="Alpha">`));

  // Verify BOTH child and grandchild inherited originGroupId === group.id
  const allSessions = await listSessions();
  const child = allSessions.find((s) => s.title === "Fix visual.rs");
  const grandchild = allSessions.find((s) => s.title === "Run visual checks");
  assert.equal(child?.originGroupId, group.id);
  assert.equal(grandchild?.originGroupId, group.id);

  // Strict 1:1 decoupling: ZERO unread across all 4 persona 1:1 sessions, and Gamma/Delta were never woken!
  for (const persona of [alpha, beta, gamma, delta]) {
    const row = allSessions.find((s) => s.id === persona.id);
    assert.equal(row?.unreadCount || 0, 0, `${persona.title} must have 0 1:1 unread`);
  }
  const prompts = harness.readPrompts();
  assert.equal(prompts.some((p) => p.cwd.includes(path.join("personas", "gamma"))), false, "unrelated Gamma must never wake");
  assert.equal(prompts.some((p) => p.cwd.includes(path.join("personas", "delta"))), false, "unrelated Delta must never wake");
});

test("Group Chat 2.0 handoff compacts long prompts to short @Member bubble + 0o600 .md card while keeping short handoffs inline with rich media", async (t) => {
  const { tmp, homeDir, ctrl, harness, startPersona, readGroup } = await setupGroup2Daemon(t, "pipi-g2-long-handoff-");
  await startPersona("alpha", "Alpha");
  await startPersona("beta", "Beta");
  const mediaDir = path.join(tmp, "media");
  fs.mkdirSync(mediaDir, { recursive: true });
  const imgA = path.join(mediaDir, "shot.png");
  const imgInline = path.join(mediaDir, "inline.png");
  const vidA = path.join(mediaDir, "clip.mp4");
  const tinyPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+f3sAAAAASUVORK5CYII=", "base64");
  fs.writeFileSync(imgA, tinyPng);
  fs.writeFileSync(imgInline, tinyPng);
  fs.writeFileSync(vidA, Buffer.from("000000186674797069736f6d0000020069736f6d69736f32", "hex"));

  const group = (await ctrl.call("group_create", { name: "Design Ops", memberPersonaIds: ["alpha", "beta"] })).group;
  const shortMsg = `请核对截图 ${imgInline} 和视频`;
  const longPrompt = [
    "# 登录页视觉与交互重构方案",
    "",
    "请按以下完整清单逐项排查并给出最终结论，确保深浅色主题和分屏布局下全部一致：",
    "1. 检查顶部标题栏胶囊与玻璃材质的圆角曲率和阴影对比度。",
    "2. 核对输入框在不同窗口宽度下的内边距、换行高度与发送按钮对齐。",
    "3. 验证窄栏模式下群聊和 Super Agent 的拖拽排序反馈与聚焦环。",
    "",
    "```ts",
    "export const checkAlignment = (left: number, right: number) => Math.abs(left - right) <= 1;",
    "```",
    "",
    "完成后把最终对比图和结论直接发回本群即可，不需要私聊通知。",
  ].join("\n");

  harness.setRules([
    {
      once: "short-handoff",
      cwdIncludes: path.join("personas", "alpha"),
      match: "trigger-short",
      calls: [
        {
          tag: "short-send",
          name: "session_send",
          args: { personaId: "beta", groupId: group.id, message: shortMsg, attachments: [imgA, vidA] },
        },
      ],
      reply: "<pipi-noop/>",
    },
    {
      once: "beta-short-reply",
      cwdIncludes: path.join("personas", "beta"),
      match: "请核对截图",
      reply: "short-received-ok",
    },
    {
      once: "long-handoff",
      cwdIncludes: path.join("personas", "alpha"),
      match: "trigger-long",
      calls: [
        {
          tag: "long-send",
          name: "session_send",
          args: { personaId: "beta", groupId: group.id, message: longPrompt, attachments: [imgA] },
        },
      ],
      reply: "<pipi-noop/>",
    },
    {
      once: "beta-long-reply",
      cwdIncludes: path.join("personas", "beta"),
      match: "checkAlignment",
      reply: "long-received-ok",
    },
  ]);

  // 1. Short handoff: inline @Beta text, NO .md file generated, explicit + inline media deduplicated.
  await ctrl.call("group_send", { groupId: group.id, mentions: ["alpha"], message: "trigger-short" });
  await ctrl.waitUntil(async () => (await readGroup(group.id)).messages.some((m) => m.text === "short-received-ok"));
  const afterShort = await readGroup(group.id);
  const shortBubble = afterShort.messages.find((m) => m.senderPersonaId === "alpha");
  assert.equal(shortBubble.text, `@Beta ${shortMsg}`);
  assert.deepEqual(shortBubble.mentions, ["beta"]);
  assert.deepEqual(shortBubble.attachments, [imgA, vidA, imgInline]);
  assert.equal(shortBubble.attachments.some((p) => p.endsWith(".md")), false);

  // 2. Long handoff: Beta receives 100% lossless full prompt, while group timeline shows compact @Beta summary + 0o600 .md card!
  await ctrl.call("group_send", { groupId: group.id, mentions: ["alpha"], message: "trigger-long" });
  await ctrl.waitUntil(async () => (await readGroup(group.id)).messages.some((m) => m.text === "long-received-ok"));
  const afterLong = await readGroup(group.id);
  const longBubble = afterLong.messages.find((m) => m.senderPersonaId === "alpha" && m.id !== shortBubble.id);
  assert.ok(longBubble, "expected Alpha's compacted long handoff bubble");
  assert.ok(longBubble.text.startsWith("@Beta "), `expected @Beta prefix, got: ${longBubble.text}`);
  assert.ok(longBubble.text.includes("登录页视觉与交互重构方案"));
  assert.ok([...longBubble.text].length <= 100, `bubble should stay concise, got length ${[...longBubble.text].length}`);
  assert.ok(!longBubble.text.includes("checkAlignment"), "long code block must stay inside the .md doc card, not bloat the bubble");
  const mdPath = longBubble.attachments?.find((p) => p.endsWith(".md"));
  assert.ok(mdPath, "long handoff must attach a generated .md file");
  assert.ok(longBubble.attachments.includes(imgA), "existing attachments must be preserved alongside the .md card");
  assert.ok(mdPath.startsWith(path.join(homeDir, "group-handoffs", group.id)));
  assert.equal(path.basename(mdPath), "登录页视觉与交互重构方案.md");
  assert.equal(fs.readFileSync(mdPath, "utf8"), longPrompt, "generated .md must preserve the exact full prompt losslessly");
  assert.equal((fs.statSync(mdPath).mode & 0o777).toString(8), "600");

  // Beta received the 100% lossless full original prompt!
  const betaLongPrompt = harness.readPrompts().find((p) => p.cwd.includes(path.join("personas", "beta")) && p.prompt.includes("checkAlignment"))?.prompt || "";
  assert.ok(betaLongPrompt.includes(longPrompt), "target member must receive the complete original long prompt");

  // Deleting the group cleans up `<home>/group-handoffs/<groupId>`.
  await ctrl.call("group_delete", { groupId: group.id });
  assert.equal(fs.existsSync(path.join(homeDir, "group-handoffs", group.id)), false);
});

test("Group Chat 2.0 enforces group boundaries, collaborative multi-summon, silent handoff, MAX_HOPS=4 circuit breaker, and human hop reset", async (t) => {
  const { ctrl, harness, startPersona, readGroup } = await setupGroup2Daemon(t, "pipi-g2-hops-");
  await startPersona("alpha", "Alpha");
  await startPersona("beta", "Beta");
  await startPersona("gamma", "Gamma");
  await startPersona("delta", "Delta");
  await startPersona("outsider", "Outsider");

  const group = (await ctrl.call("group_create", { name: "Relay Room", memberPersonaIds: ["alpha", "beta", "gamma", "delta"] })).group;

  // 1. Cross-domain collaboration: Alpha replies its own part AND summons Beta + Gamma simultaneously while Delta stays silent.
  harness.setRules([
    {
      once: "collab-alpha",
      cwdIncludes: path.join("personas", "alpha"),
      match: "collab-start",
      calls: [
        { tag: "summon-beta", name: "session_send", args: { personaId: "beta", groupId: group.id, message: "请负责后端接口" } },
        { tag: "summon-gamma", name: "session_send", args: { personaId: "gamma", groupId: group.id, message: "请负责前端联调" } },
        { tag: "reject-outsider", name: "session_send", args: { personaId: "outsider", groupId: group.id, message: "nope" } },
        { tag: "reject-self", name: "session_send", args: { personaId: "alpha", groupId: group.id, message: "nope" } },
        { tag: "reject-missing-group", name: "session_send", args: { personaId: "beta", groupId: "g_missing", message: "nope" } },
      ],
      reply: "我先对齐整体方案，细节交给两位同事。",
    },
    {
      once: "collab-beta",
      cwdIncludes: path.join("personas", "beta"),
      match: "请负责后端接口",
      wait: "beta-collab-release",
      reply: "后端接口已就绪。",
    },
    {
      once: "collab-gamma",
      cwdIncludes: path.join("personas", "gamma"),
      match: "请负责前端联调",
      wait: "gamma-collab-release",
      reply: "前端联调已就绪。",
    },
  ]);

  await ctrl.call("group_send", { groupId: group.id, mentions: ["alpha"], message: "collab-start" });
  // Wait until Alpha settled and BOTH Beta & Gamma are simultaneously responding without clearing each other!
  await ctrl.waitUntil(async () => {
    const g = await readGroup(group.id);
    return (
      g.messages.some((m) => m.senderPersonaId === "alpha" && m.text.includes("我先对齐整体方案")) &&
      g.respondingPersonaIds?.includes("beta") &&
      g.respondingPersonaIds?.includes("gamma") &&
      !g.respondingPersonaIds?.includes("alpha")
    );
  });

  // Verify boundary rejections were cleanly returned as MCP errors!
  const boundaryLogs = harness.readMcpResults();
  assert.match(JSON.stringify(boundaryLogs.find((r) => r.tag === "reject-outsider")), /not a member of group/);
  assert.match(JSON.stringify(boundaryLogs.find((r) => r.tag === "reject-self")), /yourself/);
  assert.match(JSON.stringify(boundaryLogs.find((r) => r.tag === "reject-missing-group")), /not found/);

  // Release Beta first: Gamma MUST remain responding!
  harness.release("beta-collab-release");
  await ctrl.waitUntil(async () => {
    const g = await readGroup(group.id);
    return g.messages.some((m) => m.senderPersonaId === "beta" && m.text === "后端接口已就绪。") && g.respondingPersonaIds?.includes("gamma") && !g.respondingPersonaIds?.includes("beta");
  });
  harness.release("gamma-collab-release");
  await ctrl.waitUntil(async () => {
    const g = await readGroup(group.id);
    return g.messages.some((m) => m.senderPersonaId === "gamma" && m.text === "前端联调已就绪。") && !g.respondingPersonaId;
  });

  // Outsider calling session_send with groupId must be rejected!
  const outsiderSession = (await ctrl.call("list")).sessions.find((s) => s.personaId === "outsider");
  harness.setRules([
    {
      once: "outsider-probe",
      cwdIncludes: path.join("personas", "outsider"),
      match: "probe-outsider",
      calls: [{ tag: "outsider-rejected", name: "session_send", args: { personaId: "beta", groupId: group.id, message: "intrude" } }],
      reply: "probed",
    },
  ]);
  await ctrl.call("send", { sessionId: outsiderSession.id, message: "probe-outsider" });
  await ctrl.waitUntil(() => harness.readMcpResults().some((r) => r.tag === "outsider-rejected"));
  assert.match(JSON.stringify(harness.readMcpResults().find((r) => r.tag === "outsider-rejected")), /caller is not a member of group/);

  // 2. MAX_HOPS = 4 chain: hop 1 -> 2 -> 3 -> 4 succeed, hop 5 is blocked; human message resets hop to 0!
  harness.setRules([
    {
      once: "hop1",
      cwdIncludes: path.join("personas", "alpha"),
      match: "hop-chain-go",
      calls: [{ tag: "hop-1", name: "session_send", args: { personaId: "beta", groupId: group.id, message: "step-1", silent: true } }],
      reply: "<pipi-noop/>",
    },
    {
      once: "hop2",
      cwdIncludes: path.join("personas", "beta"),
      match: "step-1",
      calls: [{ tag: "hop-2", name: "session_send", args: { personaId: "gamma", groupId: group.id, message: "step-2", silent: true } }],
      reply: "<pipi-noop/>",
    },
    {
      once: "hop3",
      cwdIncludes: path.join("personas", "gamma"),
      match: "step-2",
      calls: [{ tag: "hop-3", name: "session_send", args: { personaId: "delta", groupId: group.id, message: "step-3", silent: true } }],
      reply: "<pipi-noop/>",
    },
    {
      once: "hop4",
      cwdIncludes: path.join("personas", "delta"),
      match: "step-3",
      calls: [{ tag: "hop-4", name: "session_send", args: { personaId: "alpha", groupId: group.id, message: "step-4", silent: true } }],
      reply: "<pipi-noop/>",
    },
    {
      once: "hop5-blocked",
      cwdIncludes: path.join("personas", "alpha"),
      match: "step-4",
      calls: [{ tag: "hop-5", name: "session_send", args: { personaId: "beta", groupId: group.id, message: "step-5", silent: true } }],
      reply: "hop-4-terminal-answer",
    },
    {
      once: "after-reset",
      cwdIncludes: path.join("personas", "alpha"),
      match: "human-reset-hops",
      calls: [{ tag: "hop-after-reset", name: "session_send", args: { personaId: "beta", groupId: group.id, message: "fresh-hop-1", silent: true } }],
      reply: "<pipi-noop/>",
    },
    {
      once: "beta-after-reset",
      cwdIncludes: path.join("personas", "beta"),
      match: "fresh-hop-1",
      reply: "reset-relay-succeeded",
    },
  ]);

  await ctrl.call("group_send", { groupId: group.id, mentions: ["alpha"], message: "hop-chain-go" });
  await ctrl.waitUntil(async () => (await readGroup(group.id)).messages.some((m) => m.text === "hop-4-terminal-answer"), 15_000);
  const hopLogs = harness.readMcpResults();
  for (const tag of ["hop-1", "hop-2", "hop-3", "hop-4"]) {
    const entry = hopLogs.find((r) => r.tag === tag);
    assert.ok(entry && !entry.res?.result?.isError, `${tag} must succeed within MAX_HOPS=4`);
  }
  const hop5 = hopLogs.find((r) => r.tag === "hop-5");
  assert.equal(hop5?.res?.result?.isError, true, "5th hop must trip MAX_HOPS=4 circuit breaker");
  assert.match(JSON.stringify(hop5), /exceeded max hops \(4\)/);

  // Silent handoffs produced no extra step-1..step-4 bubbles in the timeline!
  const afterChain = await readGroup(group.id);
  assert.equal(afterChain.messages.some((m) => /step-[1-4]/.test(m.text)), false);

  // Human sends a fresh message -> hop count resets to 0 -> handoff succeeds again!
  await ctrl.call("group_send", { groupId: group.id, mentions: ["alpha"], message: "human-reset-hops" });
  await ctrl.waitUntil(async () => (await readGroup(group.id)).messages.some((m) => m.text === "reset-relay-succeeded"), 10_000);
});

test("Group Chat 2.0 failure, blocked, crash, and queued startup failure never create 1:1 unread", async (t) => {
  const { tmp, ctrl, harness, startPersona, listSessions } = await setupGroup2Daemon(t, "pipi-g2-unread-failures-");
  const alpha = await startPersona("alpha", "Alpha");
  const beta = await startPersona("beta", "Beta");
  const gamma = await startPersona("gamma", "Gamma");
  const delta = await startPersona("delta", "Delta");
  const group = (await ctrl.call("group_create", { name: "Failure Room", memberPersonaIds: ["alpha", "beta", "gamma", "delta"] })).group;
  const rowFor = async (personaId) => (await listSessions()).find((session) => session.personaId === personaId);
  const expectNoUnread = async (personaId, label) => {
    const row = await rowFor(personaId);
    assert.equal(row?.unreadCount || 0, 0, `${label} must not create a 1:1 unread notice`);
    assert.equal(row?.unread || false, false);
    assert.equal(row?.visibleReplySeq || 0, 0, `${label} must not advance the 1:1 desktop notification cursor`);
  };

  const alphaAt = ctrl.sessions.get(alpha.id)?.lastActive ?? 0;
  await ctrl.call("group_send", { groupId: group.id, mentions: ["alpha"], message: "group-normal-completion" });
  await ctrl.waitUntil(() => (ctrl.sessions.get(alpha.id)?.lastActive ?? 0) > alphaAt && ctrl.sessions.get(alpha.id)?.status === "idle");
  await expectNoUnread("alpha", "a normal group completion");

  harness.setRules([
    { once: "alpha-fails", cwdIncludes: path.join("personas", "alpha"), match: "group-model-failure", fail: "provider exploded" },
    { once: "beta-blocks", cwdIncludes: path.join("personas", "beta"), match: "group-blocking-approval", block: "approve the dangerous group step" },
    { once: "gamma-dies", cwdIncludes: path.join("personas", "gamma"), match: "group-process-crash", die: true },
  ]);

  await ctrl.call("group_send", { groupId: group.id, mentions: ["alpha"], message: "group-model-failure" });
  await ctrl.waitUntil(() => ctrl.sessions.get(alpha.id)?.status === "failed");
  await expectNoUnread("alpha", "a failed group turn");

  await ctrl.call("group_send", { groupId: group.id, mentions: ["beta"], message: "group-blocking-approval" });
  await ctrl.waitUntil(() => ctrl.sessions.get(beta.id)?.status === "blocked");
  await expectNoUnread("beta", "a blocked group turn");
  await ctrl.call("stop", { sessionId: beta.id, force: true });
  await ctrl.waitUntil(() => ctrl.sessions.get(beta.id)?.status === "idle");
  await expectNoUnread("beta", "a stopped blocked group turn");

  await ctrl.call("group_send", { groupId: group.id, mentions: ["gamma"], message: "group-process-crash" });
  await ctrl.waitUntil(() => ctrl.sessions.get(gamma.id)?.status === "failed");
  await expectNoUnread("gamma", "a group member process crash");

  // The startup failure path is distinct: the group delivery is queued while
  // the member is unloaded, so the process dies before writePrompt can stamp
  // the group initiator on the session.
  await ctrl.call("stop", { sessionId: delta.id, force: true });
  await ctrl.waitUntil(() => ctrl.sessions.get(delta.id)?.loaded === false);
  fs.rmSync(harness.mockBin, { force: true });
  await ctrl.call("group_send", { groupId: group.id, mentions: ["delta"], message: "group-startup-failure" });
  await ctrl.waitUntil(() => ["failed", "interrupted"].includes(ctrl.sessions.get(delta.id)?.status));
  await expectNoUnread("delta", "a queued group wake whose process cannot start");
});

test("Group Chat 2.0 multi-group isolation: shared Super Agent runs concurrent subtasks for Group A & B with zero cross-talk and persists originGroupId across restart", async (t) => {
  const { tmp, homeDir, ctrl, closeCtrl, harness, startPersona, readGroup, listSessions } = await setupGroup2Daemon(t, "pipi-g2-multigroup-");
  const alpha = await startPersona("alpha", "Alpha");
  await startPersona("beta", "Beta");
  await startPersona("gamma", "Gamma");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });

  const groupA = (await ctrl.call("group_create", { name: "Group A", memberPersonaIds: ["alpha", "beta"] })).group;
  const groupB = (await ctrl.call("group_create", { name: "Group B", memberPersonaIds: ["alpha", "gamma"] })).group;

  harness.setRules([
    {
      once: "spawn-A",
      cwdIncludes: path.join("personas", "alpha"),
      match: "dispatch-task-A",
      calls: [{ tag: "start-A", name: "session_start", args: { title: "Subtask A", agent: "pi", cwd: workDir, message: "run-child-A" } }],
      reply: "已派发子任务 A",
    },
    {
      once: "spawn-B",
      cwdIncludes: path.join("personas", "alpha"),
      match: "dispatch-task-B",
      calls: [{ tag: "start-B", name: "session_start", args: { title: "Subtask B", agent: "pi", cwd: workDir, message: "run-child-B" } }],
      reply: "已派发子任务 B",
    },
    {
      once: "child-A",
      cwdIncludes: "work",
      match: "run-child-A",
      wait: "release-children",
      reply: "RESULT_ONLY_FOR_GROUP_A",
    },
    {
      once: "child-B",
      cwdIncludes: "work",
      match: "run-child-B",
      wait: "release-children",
      reply: "RESULT_ONLY_FOR_GROUP_B",
    },
    {
      once: "alpha-report-A",
      cwdIncludes: path.join("personas", "alpha"),
      match: "RESULT_ONLY_FOR_GROUP_A",
      reply: "群 A 结论：子任务 A 已完成。",
    },
    {
      once: "alpha-report-B",
      cwdIncludes: path.join("personas", "alpha"),
      match: "RESULT_ONLY_FOR_GROUP_B",
      reply: "群 B 结论：子任务 B 已完成。",
    },
  ]);

  await ctrl.call("group_send", { groupId: groupA.id, mentions: ["alpha"], message: "dispatch-task-A" });
  await ctrl.waitUntil(async () => (await readGroup(groupA.id)).messages.some((m) => m.text === "已派发子任务 A"));
  await ctrl.call("group_send", { groupId: groupB.id, mentions: ["alpha"], message: "dispatch-task-B" });
  await ctrl.waitUntil(async () => (await readGroup(groupB.id)).messages.some((m) => m.text === "已派发子任务 B"));

  // Both children must be active concurrently with distinct originGroupIds
  await ctrl.waitUntil(async () => {
    const rows = await listSessions();
    const a = rows.find((s) => s.title === "Subtask A");
    const b = rows.find((s) => s.title === "Subtask B");
    return a?.originGroupId === groupA.id && b?.originGroupId === groupB.id;
  });

  // Release BOTH children at the exact same time to stress concurrent callback queueing on shared Super Agent Alpha!
  harness.release("release-children");
  await ctrl.waitUntil(async () => {
    const a = await readGroup(groupA.id);
    const b = await readGroup(groupB.id);
    return a.messages.some((m) => m.text === "群 A 结论：子任务 A 已完成。") && b.messages.some((m) => m.text === "群 B 结论：子任务 B 已完成。");
  }, 15_000);

  const finalA = await readGroup(groupA.id);
  const finalB = await readGroup(groupB.id);
  assert.equal(finalA.messages.some((m) => m.text.includes("群 B")), false, "Group B result must never leak into Group A");
  assert.equal(finalB.messages.some((m) => m.text.includes("群 A")), false, "Group A result must never leak into Group B");

  const sessionsBeforeRestart = await listSessions();
  const alphaRow = sessionsBeforeRestart.find((s) => s.id === alpha.id);
  assert.equal(alphaRow?.unreadCount || 0, 0, "shared Super Agent 1:1 unread must stay 0");
  const childAId = sessionsBeforeRestart.find((s) => s.title === "Subtask A")?.id;
  const childBId = sessionsBeforeRestart.find((s) => s.title === "Subtask B")?.id;
  assert.ok(childAId && childBId);

  // Restart daemon and verify originGroupId survived persistence!
  await closeCtrl();
  await ctrl.waitUntil(() => !fs.existsSync(path.join(homeDir, "daemon.json")), 5000);
  const ctrl2 = await openControl(homeDir, { HOME: tmp, PI_CODING_AGENT_DIR: path.join(tmp, "agent"), PIPI_DAEMON_LINGER: "0" });
  t.after(async () => {
    try {
      await Promise.race([ctrl2.call("shutdown_now"), new Promise((r) => setTimeout(r, 1500))]);
    } catch {}
    ctrl2.client.close();
  });
  const afterRestart = (await ctrl2.call("list")).sessions;
  assert.equal(afterRestart.find((s) => s.id === childAId)?.originGroupId, groupA.id);
  assert.equal(afterRestart.find((s) => s.id === childBId)?.originGroupId, groupB.id);
});
