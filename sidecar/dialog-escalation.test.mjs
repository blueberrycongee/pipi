import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tempDir } from "../tests/node-temp.mjs";
import { connectDaemon } from "./daemon-client.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const FAKE_ACP_SCRIPT = fileURLToPath(new URL("../dev/fake-acp.mjs", import.meta.url));

function writeMockAgent(dir) {
  const scriptPath = path.join(dir, "dialog-mock-pi.mjs");
  const sessionDir = path.join(dir, "sessions");
  const responseLog = path.join(dir, "dialog-responses.jsonl");
  fs.mkdirSync(sessionDir, { recursive: true });
  const code = `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

if (process.argv[2] === "--version") {
  process.stdout.write("1.8.0\\n");
  process.exit(0);
}

const SESSION_DIR = ${JSON.stringify(sessionDir)};
const RESPONSE_LOG = ${JSON.stringify(responseLog)};
fs.mkdirSync(SESSION_DIR, { recursive: true });
let seq = 0;
let sessionFile = path.join(SESSION_DIR, "sess-" + process.pid + "-" + Date.now() + ".jsonl");
let messages = [];
let streaming = false;
const queued = [];
const pendingUi = new Map();

try {
  fs.writeFileSync(
    path.join(SESSION_DIR, "env-" + String(process.env.PIPI_SESSION_ID || "unknown") + ".json"),
    JSON.stringify({ url: process.env.PIPI_ORCHESTRATOR_URL || "", token: process.env.PIPI_ORCHESTRATOR_TOKEN || "" }),
  );
} catch {}

function saveMessages() {
  fs.writeFileSync(sessionFile, messages.map((message) => JSON.stringify({ type: "message", message })).join("\\n") + (messages.length ? "\\n" : ""));
}

function emit(record) {
  process.stdout.write(JSON.stringify(record) + "\\n");
}

function visibleText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.filter((block) => block && block.type === "text").map((block) => block.text || "").join("\\n");
  return "";
}

function commandText(text) {
  let out = String(text || "");
  if (out.startsWith("<pipi-persona") && out.includes("</pipi-persona>")) out = out.slice(out.indexOf("</pipi-persona>") + "</pipi-persona>".length).trim();
  if (out.startsWith("<pipi-message") && out.includes("</pipi-message>")) {
    const gt = out.indexOf(">");
    const end = out.lastIndexOf("</pipi-message>");
    if (gt >= 0 && end > gt) out = out.slice(gt + 1, end).trim();
  }
  return out;
}

function waitDialog(id) {
  return new Promise((resolve) => pendingUi.set(id, resolve));
}

function finishTurn(text, aborted) {
  const assistant = { role: "assistant", content: [{ type: "text", text }], stopReason: aborted ? "aborted" : "stop", timestamp: Date.now() };
  messages.push(assistant);
  saveMessages();
  emit({ type: "message_start", message: assistant });
  emit({ type: "message_end", message: assistant });
  emit({ type: "turn_end" });
  emit({ type: "agent_end", willRetry: false });
}

async function runSingleTurn(promptText) {
  const user = { role: "user", content: promptText, timestamp: Date.now() };
  messages.push(user);
  saveMessages();
  emit({ type: "agent_start" });
  emit({ type: "turn_start" });
  emit({ type: "message_start", message: user });
  emit({ type: "message_end", message: user });

  const cmd = commandText(promptText);
  if (cmd.startsWith("block-select:")) {
    const parts = cmd.slice("block-select:".length).split("|");
    const id = "dlg_select_" + (++seq);
    emit({ type: "extension_ui_request", id, method: "select", title: parts[0] || "Choose", options: parts.slice(1).filter(Boolean) });
    const answer = await waitDialog(id);
    finishTurn("select:" + JSON.stringify({ value: answer.value, cancelled: answer.cancelled === true }));
    return;
  }
  if (cmd.startsWith("block-confirm:")) {
    const parts = cmd.slice("block-confirm:".length).split("|");
    const id = "dlg_confirm_" + (++seq);
    emit({ type: "extension_ui_request", id, method: "confirm", title: parts[0] || "Confirm", message: parts.slice(1).join("|") });
    const answer = await waitDialog(id);
    finishTurn("confirm:" + JSON.stringify({ confirmed: answer.confirmed, cancelled: answer.cancelled === true }));
    return;
  }
  if (cmd.startsWith("block-input:")) {
    const parts = cmd.slice("block-input:".length).split("|");
    const id = "dlg_input_" + (++seq);
    emit({ type: "extension_ui_request", id, method: "input", title: parts[0] || "Input", placeholder: parts[1] || "" });
    const answer = await waitDialog(id);
    finishTurn("input:" + JSON.stringify({ value: answer.value, cancelled: answer.cancelled === true }));
    return;
  }
  if (cmd.startsWith("block-editor:")) {
    const parts = cmd.slice("block-editor:".length).split("|");
    const id = "dlg_editor_" + (++seq);
    emit({ type: "extension_ui_request", id, method: "editor", title: parts[0] || "Editor", prefill: parts[1] || "" });
    const answer = await waitDialog(id);
    finishTurn("editor:" + JSON.stringify({ value: answer.value, cancelled: answer.cancelled === true }));
    return;
  }
  if (cmd.startsWith("block-form:")) {
    const parts = cmd.slice("block-form:".length).split("|");
    const id = "dlg_form_" + (++seq);
    const labels = parts.slice(1).filter(Boolean);
    emit({
      type: "extension_ui_request",
      id,
      method: "form",
      title: "Question",
      message: "",
      fields: [{ id: "answer", label: parts[0] || "Choose", required: true, kind: "choice", options: labels.map((label, index) => ({ value: "opt" + (index + 1), label })) }],
    });
    const answer = await waitDialog(id);
    finishTurn("form:" + JSON.stringify({ answers: answer.answers, cancelled: answer.cancelled === true }));
    return;
  }
  if (cmd.startsWith("block-permission:")) {
    const id = "dlg_permission_" + (++seq);
    emit({
      type: "extension_ui_request",
      id,
      method: "confirm",
      title: "Allow bash?",
      message: JSON.stringify({ command: cmd.slice("block-permission:".length) || "rm -rf build" }),
      kind: "permission",
      approvalKind: "command",
    });
    const answer = await waitDialog(id);
    finishTurn("permission:" + JSON.stringify({ confirmed: answer.confirmed, cancelled: answer.cancelled === true }));
    return;
  }
  if (cmd.startsWith("block-acp-select:")) {
    const id = "dlg_acp_select_" + (++seq);
    emit({
      type: "extension_ui_request",
      id,
      method: "select",
      title: cmd.slice("block-acp-select:".length) || "ACP choice",
      options: [
        { optionId: "allow_once_id", name: "Allow once", kind: "allow_once" },
        { optionId: "reject_once_id", name: "Reject once", kind: "reject_once" },
      ],
    });
    const answer = await waitDialog(id);
    finishTurn("acp-select:" + JSON.stringify({ value: answer.value, cancelled: answer.cancelled === true }));
    return;
  }
  if (cmd.startsWith("block-crash")) {
    const id = "dlg_crash_" + (++seq);
    fs.writeFileSync(path.join(SESSION_DIR, "crash-pid-" + process.pid), String(process.pid));
    emit({ type: "extension_ui_request", id, method: "confirm", title: "Crash while waiting" });
    await new Promise(() => {});
    return;
  }
  finishTurn("echo:" + visibleText(promptText).slice(0, 500));
}

async function runTurns(first) {
  streaming = true;
  let next = first;
  while (next !== undefined) {
    await runSingleTurn(next);
    next = queued.shift();
  }
  streaming = false;
  emit({ type: "agent_settled", aborted: false });
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  for (;;) {
    const at = buf.indexOf("\\n");
    if (at < 0) break;
    const line = buf.slice(0, at).replace(/\\r$/, "");
    buf = buf.slice(at + 1);
    if (!line.trim()) continue;
    let cmd;
    try { cmd = JSON.parse(line); } catch { continue; }
    if (cmd.type === "extension_ui_response") {
      try { fs.appendFileSync(RESPONSE_LOG, JSON.stringify(cmd) + "\\n"); } catch {}
      const resolve = pendingUi.get(cmd.id);
      if (resolve) {
        pendingUi.delete(cmd.id);
        resolve(cmd);
      }
      continue;
    }
    if (cmd.type === "get_state") {
      emit({ id: cmd.id, type: "response", command: "get_state", success: true, data: { sessionFile, isStreaming: streaming, messageCount: messages.length, pendingMessageCount: queued.length, model: { id: "mock-1", name: "Mock", provider: "mock", input: ["text"] } } });
      continue;
    }
    if (cmd.type === "get_messages") {
      emit({ id: cmd.id, type: "response", command: "get_messages", success: true, data: { messages } });
      continue;
    }
    if (cmd.type === "prompt" || cmd.type === "steer" || cmd.type === "follow_up") {
      const text = String(cmd.message || "");
      if (streaming) {
        queued.push(text);
        emit({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { disposition: "queued" } });
      } else {
        emit({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { disposition: "started" } });
        void runTurns(text);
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

function writeFakeAcpLauncher(dir, { agy = false } = {}) {
  const launcher = path.join(dir, agy ? "fake-acp-agy.mjs" : "fake-acp-dsh.mjs");
  const logFile = path.join(dir, agy ? "fake-acp-agy-log.jsonl" : "fake-acp-dsh-log.jsonl");
  const code = `#!/usr/bin/env node
${agy ? 'process.env.FAKE_ACP_AGY = "1";' : 'delete process.env.FAKE_ACP_AGY;'}
process.env.FAKE_ACP_LOG = ${JSON.stringify(logFile)};
await import(${JSON.stringify(pathToFileURL(FAKE_ACP_SCRIPT).href)});
`;
  fs.writeFileSync(launcher, code, { mode: 0o755 });
  return launcher;
}

async function openControl(homeDir, envOverrides = {}) {
  const saved = {};
  const testEnv = { PIPI_DAEMON_IDLE_EXIT_MS: "5000", PIPI_DAEMON_HOME_WATCHDOG_MS: "1000", PIPI_DAEMON_POOL: "0", ...envOverrides };
  for (const [key, value] of Object.entries(testEnv)) {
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

  let reqSeq = 0;
  const pending = new Map();
  const events = [];
  const sessions = new Map();
  let helloResolve;
  const helloDone = new Promise((resolve) => (helloResolve = resolve));
  client.onLine((msg) => {
    events.push(msg);
    if (msg.type === "hello") {
      for (const session of msg.sessions ?? []) sessions.set(session.id, session);
      helloResolve(msg);
      return;
    }
    if ((msg.type === "session" || msg.type === "attach_start") && msg.session && !msg.id) sessions.set(msg.session.id, msg.session);
    if (msg.type === "session_removed" && msg.sessionId) sessions.delete(msg.sessionId);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.type === "error") reject(new Error(msg.error || "daemon error"));
      else resolve(msg);
    }
  });
  await helloDone;

  const call = (type, args = {}) => {
    const id = `t_${++reqSeq}`;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      client.send({ id, type, ...args });
    });
  };
  const waitUntil = async (pred, timeoutMs = 10_000, label = "condition") => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = await pred();
      if (value) return value;
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`);
      await sleep(25);
    }
  };
  return { client, call, events, sessions, waitUntil };
}

async function configure(ctrl, mockBin, acpBin) {
  await ctrl.call("config", {
    agents: [
      {
        id: "pi",
        name: "Pi",
        driver: "pi",
        available: true,
        enabled: true,
        binaryPath: mockBin,
        models: [{ id: "mock-1", name: "Mock", provider: "mock", input: ["text"] }],
        supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
        supportsWorktree: false,
      },
      {
        id: "fake-acp",
        name: "Fake ACP",
        driver: "acp",
        available: true,
        enabled: true,
        customAgent: { id: "fake-acp", name: "Fake ACP", command: process.execPath, args: [acpBin] },
        models: [{ id: "default", name: "Fake ACP Default", provider: "fake-acp", input: ["text"] }],
        supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
        supportsWorktree: false,
      },
    ],
    overrides: { pi: { binaryPath: mockBin } },
    allowAgentTools: true,
    sendScope: "all",
    maxDepth: 3,
    maxRunning: 8,
    worktreeDefault: false,
    mobileBeta: true,
    linger: true,
  });
}

async function setup(t, parentMode = "full-access", { agy = false } = {}) {
  const tmp = tempDir("pipi-dialog-escalation-");
  const homeDir = path.join(tmp, "home");
  const workDir = path.join(tmp, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const mockBin = writeMockAgent(tmp);
  const acpBin = writeFakeAcpLauncher(tmp, { agy });
  const ctrl = await openControl(homeDir, { HOME: tmp, PIPI_ISOLATED_EXTERNAL_BRIDGE: "1" });
  t.after(async () => {
    ctrl.client.close();
    try {
      const instance = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8"));
      process.kill(instance.pid, "SIGTERM");
    } catch {}
  });
  await configure(ctrl, mockBin, acpBin);
  const started = await ctrl.call("start_session", { input: { title: "Parent", agentId: "pi", cwd: workDir, runtimeMode: parentMode } });
  const parent = started.session;
  await ctrl.waitUntil(() => ctrl.sessions.get(parent.id)?.loaded === true && ctrl.sessions.get(parent.id)?.status === "idle", 10_000, "parent to load");
  return { tmp, homeDir, workDir, ctrl, parent };
}

async function startLoadedSession(h, title, parentId, agentId = "pi", runtimeMode) {
  const started = await h.ctrl.call("start_session", {
    input: { title, agentId, cwd: h.workDir, ...(parentId ? { parentId } : {}), ...(runtimeMode ? { runtimeMode } : {}) },
  });
  const session = started.session;
  await h.ctrl.waitUntil(() => h.ctrl.sessions.get(session.id)?.loaded === true, 10_000, `${title} to load`);
  return session;
}

async function startChild(h, title = "Child", { agentId = "pi", runtimeMode } = {}) {
  const child = await startLoadedSession(h, title, h.parent.id, agentId, runtimeMode);
  const driver = agentId === "pi" ? "pi" : "acp";
  await h.ctrl.call("attach", { session: { id: child.id, cwd: h.workDir, agentId, driver } });
  return child;
}

async function promptDialog(h, session, command) {
  await h.ctrl.call("send", { sessionId: session.id, message: command });
  await h.ctrl.waitUntil(() => h.ctrl.sessions.get(session.id)?.status === "blocked", 10_000, `${session.title || session.id} to block`);
  const read = (await h.ctrl.call("tool", { name: "session_read", args: { session: session.id } })).result;
  assert.ok(Array.isArray(read.pendingDialogs), "session_read exposes pendingDialogs");
  assert.equal(read.pendingDialogs.length, 1);
  return read.pendingDialogs[0];
}

async function envForSession(h, sessionId) {
  const file = path.join(h.tmp, "sessions", `env-${sessionId}.json`);
  await h.ctrl.waitUntil(() => fs.existsSync(file), 10_000, `MCP env for ${sessionId}`);
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

async function mcpRequest(h, sessionId, method, params = {}) {
  const env = await envForSession(h, sessionId);
  const res = await fetch(env.url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${env.token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: `test_${Date.now()}_${Math.random()}`, method, params }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  if (body.error) throw new Error(body.error.message || "MCP error");
  return body.result;
}

async function mcpTool(h, sessionId, name, args = {}) {
  const result = await mcpRequest(h, sessionId, "tools/call", { name, arguments: args });
  const text = result?.content?.[0]?.text || "";
  let parsed = {};
  try { parsed = JSON.parse(text); } catch {}
  return { result, structured: result?.structuredContent, text, parsed, isError: result?.isError === true };
}

function rawUserTexts(h, sessionId) {
  const file = h.ctrl.sessions.get(sessionId)?.file;
  if (!file || !fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      try { return JSON.parse(line); } catch { return undefined; }
    })
    .filter((record) => record?.type === "message" && record.message?.role === "user")
    .map((record) => typeof record.message.content === "string" ? record.message.content : "");
}

async function waitParentNotification(h, parentId, dialogId) {
  let summary = "(no transcript yet)";
  try {
    return await h.ctrl.waitUntil(() => {
      const texts = rawUserTexts(h, parentId);
      summary = JSON.stringify(texts.map((text) => text.slice(0, 240)));
      return texts.find((text) => text.includes(dialogId) && text.includes("pipi_dialog_pending"));
    }, 10_000, `parent notification for ${dialogId}`);
  } catch (error) {
    throw new Error(`${error.message}\nparent user transcript: ${summary}`);
  }
}

async function waitIdle(h, sessionId) {
  await h.ctrl.waitUntil(() => h.ctrl.sessions.get(sessionId)?.status === "idle", 10_000, `${sessionId} to idle`);
}

async function answerHuman(h, sessionId, answer) {
  h.ctrl.client.send({ type: "in", sessionId, line: JSON.stringify({ type: "extension_ui_response", ...answer }) });
}

test("select dialogs escalate once to the parent, are readable, answerable numerically, and keep the tool surface bounded", async (t) => {
  const h = await setup(t);
  const child = await startChild(h);

  await promptDialog(h, child, "block-select:Choose color|Red|Blue");
  const read = (await h.ctrl.call("tool", { name: "session_read", args: { session: child.id } })).result;
  const dialog = read.pendingDialogs[0];
  assert.equal(dialog.method, "select");
  assert.equal(dialog.title, "Choose color");
  assert.deepEqual(dialog.options, ["Red", "Blue"]);
  assert.equal(dialog.kind, "question");
  assert.equal(dialog.requiresUserApproval, false);
  assert.equal(typeof dialog.createdAt, "number");

  const notification = await waitParentNotification(h, h.parent.id, dialog.id);
  assert.match(notification, new RegExp(`<pipi-message from="${child.id}"`));
  assert.match(notification, /status="blocked"/);
  assert.match(notification, /session_send\(\{"session":"/);
  assert.match(notification, /Red/);
  assert.match(notification, /Blue/);
  assert.match(notification, /requiresUserApproval/);

  const parentRead = await mcpTool(h, h.parent.id, "session_read", { session: child.id });
  assert.equal(parentRead.structured.pendingDialogs[0].id, dialog.id);
  assert.equal(parentRead.structured.pendingDialogs[0].requiresUserApproval, false);

  const tools = await mcpRequest(h, h.parent.id, "tools/list", {});
  const names = tools.tools.map((tool) => tool.name);
  assert.ok(names.length <= 10, `coding tool surface grew beyond 10: ${names.join(",")}`);
  assert.equal(names.some((name) => /dialog/i.test(name)), false, "no dedicated dialog tool may appear");
  const sendSchema = tools.tools.find((tool) => tool.name === "session_send")?.inputSchema;
  assert.equal(Boolean(sendSchema?.properties?.dialogId), true);
  assert.equal(Boolean(sendSchema?.properties?.answer), true);
  assert.equal(Boolean(sendSchema?.properties?.cancelled), true);

  const answered = await mcpTool(h, h.parent.id, "session_send", { session: child.id, dialogId: dialog.id, answer: "2" });
  assert.deepEqual(answered.structured, { ok: true, resolved: true, dialogId: dialog.id, session: child.id });
  await waitIdle(h, child.id);

  const childRead = (await h.ctrl.call("tool", { name: "session_read", args: { session: child.id } })).result;
  assert.equal(childRead.pendingDialogs, undefined);
  assert.match(childRead.lastAnswer, /"value":"Blue"/);
  assert.ok(
    h.ctrl.events.some((event) => event.type === "out" && event.sessionId === child.id && event.line?.includes('"extension_ui_response"') && event.line.includes('"value":"Blue"')),
    "attached UI clients receive the response frame that retires the dialog",
  );
  const statuses = h.ctrl.events.filter((event) => event.type === "session" && event.session?.id === child.id).map((event) => event.session.status);
  assert.ok(statuses.includes("blocked") && statuses.indexOf("working", statuses.indexOf("blocked")) > statuses.indexOf("blocked"), "the child returns through working after the answer");

  await sleep(200);
  const copies = rawUserTexts(h, h.parent.id).filter((text) => text.includes(dialog.id) && text.includes("pipi_dialog_pending"));
  assert.equal(copies.length, 1, "the same dialog is escalated exactly once");
});

test("confirm, input, and editor dialogs accept boolean/string answers and cancellation through the parent", async (t) => {
  const h = await setup(t);
  const child = await startChild(h);

  const confirm = await promptDialog(h, child, "block-confirm:Continue with the safe plan?|This only updates the plan document");
  const confirmAnswer = await mcpTool(h, h.parent.id, "session_send", { session: child.id, dialogId: confirm.id, answer: false });
  assert.equal(confirmAnswer.structured.resolved, true);
  await waitIdle(h, child.id);
  assert.match((await h.ctrl.call("tool", { name: "session_read", args: { session: child.id } })).result.lastAnswer, /"confirmed":false/);

  const input = await promptDialog(h, child, "block-input:What should the branch be called?|feature-branch");
  const inputAnswer = await mcpTool(h, h.parent.id, "session_send", { session: child.id, dialogId: input.id, answer: "dialog-escalation" });
  assert.equal(inputAnswer.structured.resolved, true);
  await waitIdle(h, child.id);
  assert.match((await h.ctrl.call("tool", { name: "session_read", args: { session: child.id } })).result.lastAnswer, /"value":"dialog-escalation"/);

  const editor = await promptDialog(h, child, "block-editor:Write the release note|draft");
  const cancelled = await mcpTool(h, h.parent.id, "session_send", { session: child.id, dialogId: editor.id, cancelled: true });
  assert.equal(cancelled.structured.resolved, true);
  await waitIdle(h, child.id);
  assert.match((await h.ctrl.call("tool", { name: "session_read", args: { session: child.id } })).result.lastAnswer, /"cancelled":true/);

  const form = await promptDialog(h, child, "block-form:Pick a color|Red|Blue");
  assert.equal(form.method, "form");
  assert.equal(form.fields[0].options[1].value, "opt2");
  assert.equal(form.fields[0].options[1].label, "Blue");
  const formAnswer = await mcpTool(h, h.parent.id, "session_send", { session: child.id, dialogId: form.id, answer: "Blue" });
  assert.equal(formAnswer.structured.resolved, true);
  await waitIdle(h, child.id);
  assert.match((await h.ctrl.call("tool", { name: "session_read", args: { session: child.id } })).result.lastAnswer, /"answer":"opt2"/);
});

test("a late parent answer after the human UI wins is a clean already_resolved no-op", async (t) => {
  const h = await setup(t);
  const child = await startChild(h);
  const dialog = await promptDialog(h, child, "block-select:Pick one|Red|Blue");

  answerHuman(h, child.id, { id: dialog.id, value: "Red" });
  await waitIdle(h, child.id);
  const late = await mcpTool(h, h.parent.id, "session_send", { session: child.id, dialogId: dialog.id, answer: "Blue" });
  assert.deepEqual(late.structured, { ok: true, resolved: false, reason: "already_resolved", dialogId: dialog.id });

  await sleep(150);
  const responses = fs.readFileSync(path.join(h.tmp, "dialog-responses.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(responses.filter((response) => response.id === dialog.id).length, 1, "the harness receives exactly one response for the raced dialog");
  assert.match((await h.ctrl.call("tool", { name: "session_read", args: { session: child.id } })).result.lastAnswer, /"value":"Red"/);
});

test("only ancestors may answer: unrelated peers and descendants are rejected", async (t) => {
  const h = await setup(t);
  const child = await startChild(h);
  const peer = await startLoadedSession(h, "Peer");

  const parentDialog = await promptDialog(h, h.parent, "block-select:Parent decision|A|B");
  const upward = await mcpTool(h, child.id, "session_send", { session: h.parent.id, dialogId: parentDialog.id, answer: "A" });
  assert.equal(upward.isError, true);
  assert.match(upward.text, /ancestor session|full control plane/);
  answerHuman(h, h.parent.id, { id: parentDialog.id, value: "A" });
  await waitIdle(h, h.parent.id);

  const dialog = await promptDialog(h, child, "block-select:Child decision|Red|Blue");
  const rejected = await mcpTool(h, peer.id, "session_send", { session: child.id, dialogId: dialog.id, answer: "Red" });
  assert.equal(rejected.isError, true);
  assert.match(rejected.text, /ancestor session|full control plane/);
  const selfRejected = await mcpTool(h, child.id, "session_send", { session: child.id, dialogId: dialog.id, answer: "Red" });
  assert.equal(selfRejected.isError, true);
  assert.match(selfRejected.text, /ancestor session|full control plane/);
  const stillPending = await mcpTool(h, h.parent.id, "session_read", { session: child.id });
  assert.equal(stillPending.structured.pendingDialogs[0].id, dialog.id);

  const accepted = await mcpTool(h, h.parent.id, "session_send", { session: child.id, dialogId: dialog.id, answer: "Red" });
  assert.equal(accepted.structured.resolved, true);
  await waitIdle(h, child.id);
});

test("approval-required parents cannot approve sensitive permission dialogs; the human answer still resolves them", async (t) => {
  const h = await setup(t, "approval-required");
  const child = await startChild(h);
  const dialog = await promptDialog(h, child, "block-permission:rm -rf build");

  assert.equal(dialog.method, "confirm");
  assert.equal(dialog.kind, "permission");
  const parentView = await mcpTool(h, h.parent.id, "session_read", { session: child.id });
  assert.equal(parentView.structured.pendingDialogs[0].requiresUserApproval, true);
  const notification = await waitParentNotification(h, h.parent.id, dialog.id);
  assert.match(notification, /sensitive permission approval/);
  assert.match(notification, /waiting for human approval/);
  assert.match(notification, /Do not approve it with session_send/);

  const rejected = await mcpTool(h, h.parent.id, "session_send", { session: child.id, dialogId: dialog.id, answer: true });
  assert.equal(rejected.isError, true);
  assert.match(rejected.text, /sensitive permission|user must approve/);
  const pending = await mcpTool(h, h.parent.id, "session_read", { session: child.id });
  assert.equal(pending.structured.pendingDialogs[0].id, dialog.id, "the rejected approval leaves the dialog pending");

  answerHuman(h, child.id, { id: dialog.id, confirmed: true });
  await waitIdle(h, child.id);
  assert.match((await h.ctrl.call("tool", { name: "session_read", args: { session: child.id } })).result.lastAnswer, /"confirmed":true/);
});

test("raw ACP-shaped allow/reject options stay readable, classify as permission, and answer by name, optionId, or index", async (t) => {
  const h = await setup(t);
  const child = await startChild(h);
  const dialog = await promptDialog(h, child, "block-acp-select:Approve this command?");

  assert.equal(dialog.method, "select");
  assert.equal(dialog.kind, "permission");
  assert.equal(dialog.requiresUserApproval, false);
  assert.deepEqual(dialog.options.map((option) => [option.value, option.label, option.kind]), [
    ["allow_once_id", "Allow once", "allow_once"],
    ["reject_once_id", "Reject once", "reject_once"],
  ]);
  const notification = await waitParentNotification(h, h.parent.id, dialog.id);
  assert.equal(notification.includes("[object Object]"), false);
  assert.match(notification, /Allow once/);
  assert.match(notification, /reject_once_id/);

  const answered = await mcpTool(h, h.parent.id, "session_send", { session: child.id, dialogId: dialog.id, answer: "2" });
  assert.equal(answered.structured.resolved, true);
  await waitIdle(h, child.id);
  assert.match((await h.ctrl.call("tool", { name: "session_read", args: { session: child.id } })).result.lastAnswer, /"value":"reject_once_id"/);
});

test("a real ACP permission request round-trips through parent escalation and answerback", async (t) => {
  const h = await setup(t, "full-access");
  const child = await startChild(h, "ACP permission child", { agentId: "fake-acp", runtimeMode: "approval-required" });

  const dialog = await promptDialog(h, child, "please run ls for me");
  assert.equal(dialog.method, "confirm");
  assert.equal(dialog.kind, "permission");
  assert.equal(dialog.requiresUserApproval, false);
  assert.match(dialog.message, /ls -la/);
  const notification = await waitParentNotification(h, h.parent.id, dialog.id);
  assert.equal(notification.includes("[object Object]"), false);

  const answered = await mcpTool(h, h.parent.id, "session_send", { session: child.id, dialogId: dialog.id, answer: "allow" });
  assert.deepEqual(answered.structured, { ok: true, resolved: true, dialogId: dialog.id, session: child.id });
  await waitIdle(h, child.id);
  const read = (await h.ctrl.call("tool", { name: "session_read", args: { session: child.id } })).result;
  assert.equal(read.status, "idle");
  assert.match(read.lastAnswer, /bash finished/i);
  assert.ok(
    h.ctrl.events.some((event) => event.type === "out" && event.sessionId === child.id && event.line?.includes('"extension_ui_response"') && event.line.includes('"confirmed":true')),
    "the parent answer is written in the exact extension_ui_response shape a GUI click produces",
  );
});

test("approval-required parents cannot approve a real ACP permission but can reject it", async (t) => {
  const h = await setup(t, "approval-required");
  const child = await startChild(h, "ACP approval child", { agentId: "fake-acp", runtimeMode: "approval-required" });

  const dialog = await promptDialog(h, child, "please run ls for me");
  const parentView = await mcpTool(h, h.parent.id, "session_read", { session: child.id });
  assert.equal(parentView.structured.pendingDialogs[0].requiresUserApproval, true);

  const approved = await mcpTool(h, h.parent.id, "session_send", { session: child.id, dialogId: dialog.id, answer: "allow" });
  assert.equal(approved.isError, true);
  assert.match(approved.text, /sensitive permission|user must approve/);
  assert.equal((await mcpTool(h, h.parent.id, "session_read", { session: child.id })).structured.pendingDialogs[0].id, dialog.id);

  const rejected = await mcpTool(h, h.parent.id, "session_send", { session: child.id, dialogId: dialog.id, answer: "reject" });
  assert.equal(rejected.structured.resolved, true);
  await waitIdle(h, child.id);
  assert.match((await h.ctrl.call("tool", { name: "session_read", args: { session: child.id } })).result.lastAnswer, /declined the action/i);
});

test("a real Antigravity-style ACP fixed-choice question is readable and answers by label, optionId, and index", async (t) => {
  const h = await setup(t, "full-access", { agy: true });
  const child = await startChild(h, "ACP question child", { agentId: "fake-acp", runtimeMode: "full-access" });

  const askOnce = async (answer, expected) => {
    const dialog = await promptDialog(h, child, "ask me");
    assert.equal(dialog.method, "form");
    assert.equal(dialog.kind, "question");
    assert.equal(dialog.requiresUserApproval, false);
    assert.deepEqual(dialog.fields[0].options.map((option) => [option.value, option.label]), [
      ["opt_a", "Option A"],
      ["opt_b", "Option B"],
    ]);
    const notification = await waitParentNotification(h, h.parent.id, dialog.id);
    assert.equal(notification.includes("[object Object]"), false);
    assert.match(notification, /Option A/);
    assert.match(notification, /opt_b/);

    const answered = await mcpTool(h, h.parent.id, "session_send", { session: child.id, dialogId: dialog.id, answer });
    assert.equal(answered.structured.resolved, true);
    await waitIdle(h, child.id);
    assert.match((await h.ctrl.call("tool", { name: "session_read", args: { session: child.id } })).result.lastAnswer, new RegExp(`You picked ${expected}`));
    assert.ok(
      h.ctrl.events.some((event) => event.type === "out" && event.sessionId === child.id && event.line?.includes('"extension_ui_response"') && event.line.includes(`"answer":"${expected}"`)),
      `GUI-shaped form response for ${expected}`,
    );
  };

  await askOnce("Option B", "opt_b");
  await askOnce("opt_a", "opt_a");
  await askOnce("2", "opt_b");
});

test("graceful and force session_stop retire blocked dialogs and dismiss attached UI cards", async (t) => {
  const h = await setup(t);
  const child = await startChild(h);

  const first = await promptDialog(h, child, "block-select:Choose color|Red|Blue");
  h.ctrl.events.length = 0;
  const stopped = await mcpTool(h, h.parent.id, "session_stop", { session: child.id });
  assert.equal(stopped.structured.stopped, true);
  await waitIdle(h, child.id);
  assert.equal((await h.ctrl.call("tool", { name: "session_read", args: { session: child.id } })).result.pendingDialogs, undefined);
  assert.ok(h.ctrl.events.some((event) => event.type === "out" && event.sessionId === child.id && event.line?.includes('"extension_ui_response"') && event.line.includes(first.id) && event.line.includes('"cancelled":true')), "graceful stop synthesizes the cancellation answer");
  assert.ok(h.ctrl.events.some((event) => event.type === "out" && event.sessionId === child.id && event.line?.includes('"extension_ui_request"') && event.line.includes(first.id) && event.line.includes('"method":"dismiss"')), "graceful stop dismisses attached cards");

  const second = await promptDialog(h, child, "block-select:Choose again|Red|Blue");
  h.ctrl.events.length = 0;
  const forced = await mcpTool(h, h.parent.id, "session_stop", { session: child.id, force: true });
  assert.equal(forced.structured.stopped, true);
  await waitIdle(h, child.id);
  assert.equal((await h.ctrl.call("tool", { name: "session_read", args: { session: child.id } })).result.pendingDialogs, undefined);
  assert.ok(h.ctrl.events.some((event) => event.type === "out" && event.sessionId === child.id && event.line?.includes('"extension_ui_request"') && event.line.includes(second.id) && event.line.includes('"method":"dismiss"')), "force stop also dismisses attached cards");
});

test("a child process crashing while blocked clears the dialog instead of wedging in blocked state", async (t) => {
  const h = await setup(t);
  const child = await startChild(h);
  const dialog = await promptDialog(h, child, "block-crash");
  h.ctrl.events.length = 0;
  const crashFile = await h.ctrl.waitUntil(() => {
    const dir = path.join(h.tmp, "sessions");
    return fs.existsSync(dir) ? fs.readdirSync(dir).find((name) => name.startsWith("crash-pid-")) : undefined;
  }, 10_000, "crash helper pid file");
  process.kill(Number(crashFile.slice("crash-pid-".length)), "SIGKILL");

  await h.ctrl.waitUntil(() => {
    const current = h.ctrl.sessions.get(child.id);
    return current && current.status !== "blocked" && current.loaded === false;
  }, 10_000, "crashed child to leave blocked state");
  const current = h.ctrl.sessions.get(child.id);
  assert.notEqual(current.status, "blocked");
  assert.equal((await h.ctrl.call("tool", { name: "session_read", args: { session: child.id } })).result.pendingDialogs, undefined);
  await h.ctrl.waitUntil(() => h.ctrl.events.some((event) => event.type === "out" && event.sessionId === child.id && event.line?.includes(dialog.id) && event.line.includes('"method":"dismiss"')), 10_000, "crash dialog dismissal");
});
