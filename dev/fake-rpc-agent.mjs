// A scripted agent as a real process: what `dev/fake-pi.ts` is inside the app,
// for tests that need a child to pipe (the session daemon's and the remote
// host's, `dev/remote.test.mjs` and `Mobile.test.tsx`).
//
//   PIPI_REMOTE_TEST_AGENT=dev/fake-rpc-agent.mjs node sidecar/remote-host.mjs …
//
// It speaks the JSONL RPC of `docs/pi/rpc.md` from memory: answers the commands
// the store sends as a session opens, keeps its sessions as Pi keeps them
// (`docs/pi/session-format.md`, under `<agent-dir>/sessions/`, so
// `sidecar/list-sessions.mjs` lists them), and plays a reply when prompted
// (`FAKE_AGENT_PACE` ms between records, 0 by default). What a prompt contains
// chooses the reply:
//
//   "long"      many pieces, for tests that cut the connection mid-reply
//   "slow"      the same, ten times slower: a run to steer and queue behind
//   "tools"     thinking, a tool call, then Markdown (a list, code, a table)
//   "approve"   a shell command that asks first (`extension_ui_request`)
//   "delegate"  starts a session under this one (`session_start` over the
//               daemon's MCP endpoint) and reports what it answers
//   "error"     the model fails
//   images      says what arrived: how many, their types, sizes and digests
//
// The daemon hands it what a real launcher gets as its first argument: the
// MCP endpoint and this session's token.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const PACE = Number(process.env.FAKE_AGENT_PACE) || 0;
const launch = (() => {
  try {
    return JSON.parse(process.argv[2] || "{}");
  } catch {
    return {};
  }
})();
const MODEL = { id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", api: "anthropic-messages", provider: "anthropic", reasoning: true, input: ["text", "image"], contextWindow: 200000, maxTokens: 16384, cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } };
const MODELS = [MODEL, { ...MODEL, id: "claude-haiku-4-5", name: "Claude Haiku 4.5" }];
let model = MODEL;
const usage = { input: 1820, output: 180, cacheRead: 0, cacheWrite: 0, totalTokens: 2000, cost: { input: 0.005, output: 0.003, cacheRead: 0, cacheWrite: 0, total: 0.008 } };

const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
// The folder as the app names it: a process's own working directory is that folder's real path, which
// under a symlink (macOS's temporary directory) is another name, and the sessions are listed by the app's.
const cwd = path.resolve(launch.cwd || process.cwd());
const sessionsDir = path.join(
  process.env.PI_CODING_AGENT_SESSION_DIR || path.join(agentDir, "sessions"),
  `--${cwd.replace(/^[\\/]+/, "").replace(/[\\/:]/g, "-")}--`,
);

let messages = [];
let sessionId;
let sessionFile;
let sessionName;
let written = false;
let lastEntry = null;
let thinkingLevel = "medium";
let isStreaming = false;
let aborted = false;
const queued = { steering: [], followUp: [] };
const uiWaiters = new Map();

const emit = (record) => process.stdout.write(`${JSON.stringify(record)}\n`);
const later = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function freshSession() {
  messages = [];
  sessionName = undefined;
  written = false;
  lastEntry = null;
  sessionId = crypto.randomUUID();
  sessionFile = path.join(sessionsDir, `${new Date().toISOString().replace(/[:.]/g, "-")}_${sessionId}.jsonl`);
}
freshSession();

/** Appends to the session's file, writing its header first: a session nothing was said in leaves no file. */
function persist(entry) {
  try {
    if (!written) {
      fs.mkdirSync(sessionsDir, { recursive: true });
      fs.writeFileSync(sessionFile, `${JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: new Date().toISOString(), cwd })}\n`);
      written = true;
    }
    const id = crypto.randomBytes(4).toString("hex");
    fs.appendFileSync(sessionFile, `${JSON.stringify({ ...entry, id, parentId: lastEntry, timestamp: new Date().toISOString() })}\n`);
    lastEntry = id;
  } catch {
    // A session that cannot be written still answers.
  }
}

function remember(message) {
  messages.push(message);
  persist({ type: "message", message });
}

function openSession(file) {
  const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
  const header = JSON.parse(lines[0]);
  if (header?.type !== "session") throw new Error("Not a session file");
  messages = [];
  sessionName = undefined;
  lastEntry = null;
  for (const line of lines.slice(1)) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry.type === "message" && entry.message) messages.push(entry.message);
    if (entry.type === "session_info" && entry.name) sessionName = entry.name;
    if (entry.id) lastEntry = entry.id;
  }
  sessionId = header.id;
  sessionFile = file;
  written = true;
}

const textOf = (message) => (typeof message.content === "string" ? message.content : message.content.filter((block) => block.type === "text").map((block) => block.text).join("\n"));

/** One call of the daemon's session tools, as an agent makes it: this session's token says who is asking. */
async function sessionTool(name, args) {
  if (!launch.orchestratorUrl || !launch.orchestratorToken) throw new Error("This session was given no session tools");
  const response = await fetch(launch.orchestratorUrl, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${launch.orchestratorToken}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const answer = await response.json();
  const text = answer?.result?.content?.[0]?.text ?? "";
  if (answer?.error || answer?.result?.isError) throw new Error(answer?.error?.message || text || "The tool failed");
  return JSON.parse(text);
}

/** What a session started by "delegate" is asked: it answers it, and its parent reports the answer. */
const HELPER_TASK = "Say hello from the helper";

const MARKDOWN = [
  "Here is what I found.",
  "",
  "## The plan",
  "",
  "1. Read the manifest\n2. Change one line\n3. Run the tests",
  "",
  "```ts\nexport const answer = 42;\n```",
  "",
  "| File | Lines |\n| --- | --- |\n| `src/index.ts` | 12 |\n| `package.json` | 30 |",
  "",
  "That is **all** of it.",
].join("\n");

async function turn(sent, images) {
  // What the daemon puts ahead of a Super Agent's first message is not what the person said.
  const prompt = sent.startsWith("<pipi-persona") ? sent.replace(/^<pipi-persona[\s\S]*?<\/pipi-persona>\s*/, "") : sent;
  const trigger = prompt.toLowerCase();
  const pace = PACE * (trigger.includes("slow") ? 10 : 1);
  const step = async (record) => {
    emit(record);
    if (pace) await later(pace);
  };
  const user = {
    role: "user",
    content: images?.length ? [{ type: "text", text: sent }, ...images.map((image) => ({ type: "image", data: image.data, mimeType: image.mimeType }))] : sent,
    timestamp: Date.now(),
  };
  const base = { role: "assistant", api: model.api, provider: model.provider, model: model.id, usage, timestamp: Date.now() };
  await step({ type: "turn_start" });
  await step({ type: "message_start", message: user });
  await step({ type: "message_end", message: user });
  remember(user);

  /** Streams one assistant message of prose (and, before it, thought) and a tool call after it. */
  const say = async (text, { thinking, tool } = {}) => {
    const content = [];
    await step({ type: "message_start", message: { ...base, content: [], stopReason: "pending" } });
    const update = (event) => step({ type: "message_update", message: { ...base, content: [], stopReason: "pending" }, assistantMessageEvent: event });
    if (thinking) {
      const at = content.length;
      content.push({ type: "thinking", thinking });
      await update({ type: "thinking_start", contentIndex: at });
      await update({ type: "thinking_delta", contentIndex: at, delta: thinking });
      await update({ type: "thinking_end", contentIndex: at, content: thinking });
    }
    if (text) {
      const at = content.length;
      let streamed = "";
      await update({ type: "text_start", contentIndex: at });
      for (const piece of text.match(/[\s\S]{1,24}/g) ?? []) {
        if (aborted) break;
        streamed += piece;
        await update({ type: "text_delta", contentIndex: at, delta: piece });
      }
      content.push({ type: "text", text: streamed });
      await update({ type: "text_end", contentIndex: at, content: streamed });
    }
    if (tool && !aborted) {
      const at = content.length;
      const toolCall = { type: "toolCall", id: tool.id, name: tool.name, arguments: tool.args };
      content.push(toolCall);
      await update({ type: "toolcall_start", contentIndex: at, id: tool.id, toolName: tool.name });
      await update({ type: "toolcall_delta", contentIndex: at, delta: JSON.stringify(tool.args) });
      await update({ type: "toolcall_end", contentIndex: at, toolCall });
    }
    const done = { ...base, content, stopReason: aborted ? "aborted" : tool ? "toolUse" : "stop", timestamp: Date.now() };
    await step({ type: "message_end", message: done });
    remember(done);
  };
  const ran = async (tool, output, isError = false) => {
    const result = { role: "toolResult", toolCallId: tool.id, toolName: tool.name, content: [{ type: "text", text: output }], isError, timestamp: Date.now() };
    await step({ type: "tool_execution_end", toolCallId: tool.id, toolName: tool.name, result: { content: result.content }, isError, durationMs: 40 });
    await step({ type: "message_start", message: result });
    await step({ type: "message_end", message: result });
    remember(result);
  };

  if (images?.length) {
    const seen = images.map((image) => {
      const bytes = Buffer.from(String(image.data), "base64");
      return `${image.mimeType} ${bytes.length} bytes ${crypto.createHash("sha256").update(bytes).digest("hex").slice(0, 12)}`;
    });
    await say(`You sent ${images.length} ${images.length === 1 ? "image" : "images"}: ${seen.join("; ")}`);
  } else if (prompt.trimStart().startsWith("<pipi-message")) {
    // What a session this one started hands back: the daemon delivers it as a prompt.
    const body = (/<pipi-message[^>]*>\n?([\s\S]*?)\n?<\/pipi-message>/.exec(prompt)?.[1] ?? "").trim();
    if (body.includes("error")) {
      const failed = { ...base, content: [], stopReason: "error", errorMessage: "The model is overloaded.", timestamp: Date.now() };
      await step({ type: "message_start", message: { ...base, content: [], stopReason: "pending" } });
      await step({ type: "message_end", message: failed });
      remember(failed);
    } else {
      await say(body === HELPER_TASK ? "Hello from the helper." : `The helper reports: ${body.slice(0, 200)}`);
    }
  } else if (trigger.includes("delegate")) {
    const helperMessage = trigger.includes("delegate failure") ? "error" : HELPER_TASK;
    const tool = { id: `call_${crypto.randomBytes(3).toString("hex")}`, name: "session_start", args: { title: "Helper", agent: "pi", message: helperMessage } };
    await say("", { thinking: "This is a job for a second session.", tool });
    await step({ type: "tool_execution_start", toolCallId: tool.id, toolName: tool.name, args: tool.args });
    try {
      const started = await sessionTool("session_start", tool.args);
      await ran(tool, JSON.stringify(started));
      await say(`Started a helper session (${started.id}). Its answer comes back here.`);
    } catch (error) {
      await ran(tool, error.message, true);
      await say(`The helper could not be started: ${error.message}`);
    }
  } else if (trigger.includes("approve")) {
    const tool = { id: `call_${crypto.randomBytes(3).toString("hex")}`, name: "bash", args: { command: "npm test", description: "Run the test suite" } };
    await say("", { thinking: "The tests will tell.", tool });
    await step({ type: "tool_execution_start", toolCallId: tool.id, toolName: tool.name, args: tool.args });
    const id = `ui_${crypto.randomBytes(4).toString("hex")}`;
    const answer = await new Promise((resolve) => {
      uiWaiters.set(id, resolve);
      emit({ type: "extension_ui_request", id, method: "confirm", title: "Allow bash?", message: JSON.stringify(tool.args) });
    });
    if (answer.confirmed) {
      await ran(tool, "12 passed, 0 failed");
      await say("The tests pass: 12 of 12.");
    } else {
      await ran(tool, "Not allowed", true);
      await say("Understood, I did not run it.");
    }
  } else if (trigger.includes("host media")) {
    // Real host paths in the reply are the point of the phone media test: the
    // device cannot stat them locally and must ask the computer for them.
    const notePath = path.join(cwd, "host-notes.md");
    const imagePath = path.join(cwd, "host-shot.png");
    fs.writeFileSync(notePath, [
      "# Remote reading works",
      "",
      "This note was written on the computer, yet the phone is reading it natively.",
      "",
      "## Checklist",
      "",
      "1. Headings render",
      "2. Lists render",
      "3. Code and tables keep their shape",
      "",
      "```ts",
      "export const remote = true;",
      "```",
      "",
      "| Surface | State |",
      "| --- | --- |",
      "| Phone reader | Open |",
    ].join("\n"));
    fs.writeFileSync(imagePath, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64"));
    await say(["Here are the host files.", "", `[Host notes](file://${notePath})`, "", `![Host shot](${imagePath})`].join("\n"));
  } else if (trigger.includes("tools")) {
    const tool = { id: `call_${crypto.randomBytes(3).toString("hex")}`, name: "read", args: { path: "package.json" } };
    await say("Let me look at the manifest first.", { thinking: "The manifest says what this project is.", tool });
    await step({ type: "tool_execution_start", toolCallId: tool.id, toolName: tool.name, args: tool.args });
    await ran(tool, '{\n  "name": "demo-project",\n  "version": "1.0.0"\n}');
    await say(MARKDOWN);
  } else if (trigger.includes("error")) {
    const failed = { ...base, content: [], stopReason: "error", errorMessage: "The model is overloaded.", timestamp: Date.now() };
    await step({ type: "message_start", message: { ...base, content: [], stopReason: "pending" } });
    await step({ type: "message_end", message: failed });
    remember(failed);
  } else if (trigger.includes("long") || trigger.includes("slow")) {
    const pieces = trigger.includes("endless") ? 600 : 60;
    await say(Array.from({ length: pieces }, (_, at) => `Piece ${at + 1} of the answer. `).join(""));
  } else {
    await say(`You said: ${prompt}`);
  }
  await step({ type: "turn_end" });
}

/** A run: the prompt's turn, then whatever was sent meanwhile, steering before follow-ups. */
async function run(prompt, images) {
  isStreaming = true;
  aborted = false;
  emit({ type: "agent_start" });
  try {
    await turn(prompt, images);
    while (!aborted && (queued.steering.length || queued.followUp.length)) {
      const next = queued.steering.length ? queued.steering.shift() : queued.followUp.shift();
      emit({ type: "queue_update", steering: queued.steering, followUp: queued.followUp });
      await turn(next);
    }
  } catch (error) {
    process.stderr.write(`fake agent: ${error.stack || error}\n`);
  }
  isStreaming = false;
  emit({ type: "agent_end", willRetry: false });
  emit({ type: "agent_settled", aborted });
}

function answer(command) {
  switch (command.type) {
    case "get_state":
      return { model, thinkingLevel, isStreaming, isCompacting: false, steeringMode: "one-at-a-time", followUpMode: "one-at-a-time", sessionId, sessionFile, sessionName, autoCompactionEnabled: true, messageCount: messages.length, pendingMessageCount: queued.steering.length + queued.followUp.length };
    case "get_entries": {
      const entries = messages.map((message, i) => ({
        id: String(i),
        parentId: i ? String(i - 1) : null,
        type: "message",
        message,
      }));
      return { entries, leafId: entries.at(-1)?.id ?? null };
    }
    case "get_messages":
      return { messages };
    case "get_available_models":
      return { models: MODELS };
    case "get_available_thinking_levels":
      return { levels: ["off", "low", "medium", "high"] };
    case "get_commands":
      return { commands: [] };
    case "get_session_stats":
      return { sessionId, sessionFile, userMessages: 0, assistantMessages: 0, toolCalls: 0, toolResults: 0, totalMessages: messages.length, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, cost: 0, contextUsage: { tokens: 0, contextWindow: 200000, percent: 0 } };
    case "get_last_assistant_text": {
      const last = [...messages].reverse().find((message) => message.role === "assistant");
      return { text: last ? textOf(last) : null };
    }
    case "prompt": {
      const text = String(command.message);
      // The app's own extension command (`pipi-runtime-mode`): taken, and no run.
      if (text.startsWith("/pipi-runtime-mode")) return { disposition: "handled" };
      if (isStreaming) {
        (command.streamingBehavior === "followUp" ? queued.followUp : queued.steering).push(text);
        emit({ type: "queue_update", steering: queued.steering, followUp: queued.followUp });
        return { disposition: "queued" };
      }
      void run(text, Array.isArray(command.images) ? command.images : undefined);
      return { disposition: "started" };
    }
    case "abort":
      aborted = isStreaming;
      for (const [id, resolve] of uiWaiters) {
        uiWaiters.delete(id);
        resolve({ cancelled: true });
      }
      return undefined;
    case "clear_queue": {
      const cleared = { steering: [...queued.steering], followUp: [...queued.followUp] };
      queued.steering.length = 0;
      queued.followUp.length = 0;
      emit({ type: "queue_update", steering: [], followUp: [] });
      return cleared;
    }
    case "new_session":
      freshSession();
      return { cancelled: false };
    case "switch_session":
      openSession(String(command.sessionPath));
      return { cancelled: false };
    case "set_thinking_level":
      thinkingLevel = command.level;
      return undefined;
    case "set_session_name":
      sessionName = String(command.name);
      persist({ type: "session_info", name: sessionName });
      emit({ type: "session_info_changed", name: sessionName });
      return undefined;
    case "set_model":
      model = MODELS.find((candidate) => candidate.provider === command.provider && candidate.id === command.modelId) ?? MODEL;
      return model;
    default:
      return undefined;
  }
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (let end = buffer.indexOf("\n"); end !== -1; end = buffer.indexOf("\n")) {
    const line = buffer.slice(0, end);
    buffer = buffer.slice(end + 1);
    if (!line.trim()) continue;
    const command = JSON.parse(line);
    if (command.type === "extension_ui_response") {
      const waiting = uiWaiters.get(command.id);
      uiWaiters.delete(command.id);
      waiting?.(command);
      continue;
    }
    setTimeout(() => {
      try {
        emit({ id: command.id, type: "response", command: command.type, success: true, data: answer(command) });
      } catch (error) {
        emit({ id: command.id, type: "response", command: command.type, success: false, error: error.message });
      }
    }, 0);
  }
});
process.stdin.on("end", () => process.exit(0));
