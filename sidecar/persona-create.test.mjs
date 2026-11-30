import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { connectDaemon } from "./daemon-client.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_SCRIPT = path.join(__dirname, "external-agent.mjs");

function writeProbeAgent(dir, logFile) {
  const bin = path.join(dir, "probe-pi.mjs");
  const code = `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const LOG = ${JSON.stringify(logFile)};
const sessionDir = path.join(${JSON.stringify(dir)}, "sessions");
fs.mkdirSync(sessionDir, { recursive: true });
let sessionFile = path.join(sessionDir, "session-" + process.pid + ".jsonl");
let messages = [];
let streaming = false;
const save = () => fs.writeFileSync(sessionFile, messages.map((message) => JSON.stringify({ type: "message", message })).join("\\n") + (messages.length ? "\\n" : ""));
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const append = (obj) => fs.appendFileSync(LOG, JSON.stringify(obj) + "\\n");
async function mcp(method, params) {
  const res = await fetch(process.env.PIPI_ORCHESTRATOR_URL, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + process.env.PIPI_ORCHESTRATOR_TOKEN },
    body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method, params }),
  });
  return res.json();
}
async function probe(prompt) {
  const command = prompt.includes("\\ncreate:") ? prompt.slice(prompt.lastIndexOf("\\ncreate:") + 1) : prompt;
  const out = { prompt, command };
  out.tools = (await mcp("tools/list", {}))?.result?.tools?.map((tool) => tool.name) || [];
  if (command.startsWith("create:")) {
    const args = JSON.parse(command.slice("create:".length));
    const res = await mcp("tools/call", { name: "persona_create", arguments: args });
    out.create = res?.result?.structuredContent ?? null;
    out.errorText = res?.result?.isError ? res?.result?.content?.[0]?.text || "" : "";
  } else if (prompt === "try-create") {
    const res = await mcp("tools/call", { name: "persona_create", arguments: { name: "Forbidden" } });
    out.create = res?.result?.structuredContent ?? null;
    out.errorText = res?.result?.content?.[0]?.text || "";
  }
  append(out);
  const text = JSON.stringify({ hasPersonaCreate: out.tools.includes("persona_create"), errorText: out.errorText || "" });
  const asst = { role: "assistant", content: [{ type: "text", text }], stopReason: "stop", timestamp: Date.now() };
  messages.push(asst); save();
  emit({ type: "agent_start" });
  emit({ type: "turn_start" });
  emit({ type: "message_start", message: asst });
  emit({ type: "message_end", message: asst });
  emit({ type: "turn_end" });
  emit({ type: "agent_end", willRetry: false });
  emit({ type: "agent_settled", aborted: false });
  streaming = false;
}
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  for (let at = buf.indexOf("\\n"); at >= 0; at = buf.indexOf("\\n")) {
    const line = buf.slice(0, at); buf = buf.slice(at + 1);
    if (!line.trim()) continue;
    let cmd; try { cmd = JSON.parse(line); } catch { continue; }
    if (cmd.type === "get_state") {
      emit({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { sessionId: path.basename(sessionFile, ".jsonl"), sessionFile, isStreaming: streaming, isCompacting: false, messageCount: messages.length, pendingMessageCount: 0, thinkingLevel: "medium", steeringMode: "one-at-a-time", followUpMode: "one-at-a-time", autoCompactionEnabled: true, model: { provider: "mock", id: "mock-1", name: "Mock 1", input: ["text"] } } });
    } else if (cmd.type === "get_messages") {
      emit({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { messages } });
    } else if (cmd.type === "switch_session") {
      sessionFile = cmd.sessionPath;
      messages = fs.existsSync(sessionFile) ? fs.readFileSync(sessionFile, "utf8").split("\\n").filter(Boolean).map((line) => JSON.parse(line)?.message ?? JSON.parse(line)) : [];
      emit({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { cancelled: false } });
    } else if (cmd.type === "prompt" || cmd.type === "steer" || cmd.type === "follow_up") {
      streaming = true;
      const user = { role: "user", content: String(cmd.message || ""), timestamp: Date.now() };
      messages.push(user); save();
      emit({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { disposition: "started" } });
      void probe(user.content);
    } else {
      emit({ id: cmd.id, type: "response", command: cmd.type, success: true, data: {} });
    }
  }
});
save();
`;
  fs.writeFileSync(bin, code, { mode: 0o755 });
  return bin;
}

async function openControl(homeDir) {
  const client = await connectDaemon({ home: homeDir });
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
      for (const session of msg.sessions ?? []) sessions.set(session.id, session);
      helloReady(msg);
      return;
    }
    if ((msg.type === "session" || msg.type === "attach_start") && msg.session) sessions.set(msg.session.id, msg.session);
    if (msg.type === "session_removed" && msg.sessionId) sessions.delete(msg.sessionId);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.type === "error") reject(new Error(msg.error || "daemon error"));
      else resolve(msg);
    }
  });
  await helloPromise;
  const call = (type, args = {}) => {
    const id = `pc_${++reqSeq}`;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      client.send({ id, type, ...args });
    });
  };
  const waitUntil = async (pred, timeoutMs = 8000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await pred();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error("timed out waiting for condition");
  };
  return { client, call, events, sessions, waitUntil };
}

function readLog(logFile) {
  if (!fs.existsSync(logFile)) return [];
  return fs.readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

test("persona_create is persona-only, validates inputs, dedupes disk+memory ids, persists choices, and lazy-starts top-level personas", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-persona-create-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const logFile = path.join(home, "probe-log.jsonl");
  const mockBin = writeProbeAgent(home, logFile);
  const ctrl = await openControl(home);
  t.after(() => ctrl.client.close());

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
      },
    ],
    overrides: { pi: { binaryPath: mockBin } },
    allowAgentTools: true,
    sendScope: "all",
    maxDepth: 2,
    maxRunning: 8,
    worktreeDefault: false,
    linger: true,
  });

  const ordinary = (await ctrl.call("start_session", { input: { agentId: "pi", title: "Ordinary", cwd: home } })).session;
  await ctrl.waitUntil(() => ctrl.sessions.get(ordinary.id)?.loaded === true);
  await ctrl.call("send", { sessionId: ordinary.id, message: "try-create" });
  await ctrl.waitUntil(() => readLog(logFile).some((row) => row.prompt === "try-create"));
  const forbidden = readLog(logFile).find((row) => row.prompt === "try-create");
  assert.equal(forbidden.tools.includes("persona_create"), false);
  assert.equal(forbidden.create, null);
  assert.match(forbidden.errorText, /available only to personal agent sessions/);

  const pip = (
    await ctrl.call("start_session", {
      input: { agentId: "pi", persona: true, personaId: "default", personaName: "Pip", cwd: path.join(home, "persona") },
    })
  ).session;
  await ctrl.waitUntil(() => ctrl.sessions.get(pip.id)?.loaded === true);
  const createArgs = {
    name: "Nova",
    description: "Research companion",
    persona: "# Wrong Heading\n\nYou are Nova.",
    model: "mock-1",
    thinking: "high",
    modelConfigs: { speed: "fast", strict: true },
  };
  await ctrl.call("send", { sessionId: pip.id, message: `create:${JSON.stringify(createArgs)}` });
  try {
    await ctrl.waitUntil(() => readLog(logFile).some((row) => row.command?.startsWith("create:")), 5000);
  } catch (error) {
    console.error("probe log", readLog(logFile));
    console.error("sessions", [...ctrl.sessions.values()].map((session) => ({ id: session.id, title: session.title, persona: session.persona, status: session.status, loaded: session.loaded, error: session.error })));
    console.error("events tail", ctrl.events.slice(-20));
    throw error;
  }
  const createdProbe = readLog(logFile).find((row) => row.command?.startsWith("create:"));
  assert.equal(createdProbe.tools.includes("persona_create"), true);
  assert.ok(createdProbe.create?.pipiPersona);
  assert.equal(createdProbe.create.personaId, "nova");
  assert.deepEqual(createdProbe.create.model, { provider: "mock", id: "mock-1" });
  assert.equal(createdProbe.create.thinkingLevel, "high");
  assert.deepEqual(createdProbe.create.modelConfigs, { speed: "fast", strict: true });

  const created = await ctrl.waitUntil(() => [...ctrl.sessions.values()].find((session) => session.personaId === "nova"));
  assert.equal(created.persona, true);
  assert.equal(created.parentId, undefined);
  assert.equal(created.createdBy, pip.id);
  assert.equal(created.loaded, false);
  assert.equal(created.status, "idle");
  assert.deepEqual(created.choice, { model: { provider: "mock", id: "mock-1" }, thinkingLevel: "high", modelConfigs: { speed: "fast", strict: true } });
  assert.ok(created.cwd.endsWith(path.join("personas", "nova")));
  assert.equal(fs.readFileSync(path.join(created.cwd, "PERSONA.md"), "utf8").startsWith("# Nova\n"), true);
  assert.ok(fs.existsSync(path.join(created.cwd, "MEMORY.md")));

  const second = (await ctrl.call("tool", { name: "persona_create", args: { name: "Nova", agent: "pi", coat: "ghost" } })).result;
  assert.equal(second.personaId, "nova-2");
  assert.equal(second.coat, "ghost");
  assert.ok(fs.existsSync(path.join(home, "personas", "nova-2", "PERSONA.md")));

  await assert.rejects(ctrl.call("tool", { name: "persona_create", args: { name: "Bad", agent: "missing" } }), /unknown agent/);
  await assert.rejects(ctrl.call("tool", { name: "persona_create", args: { name: "Bad", agent: "pi", model: "not-in-catalog" } }), /unknown model/);
  await assert.rejects(ctrl.call("tool", { name: "persona_create", args: { name: "Bad", agent: "pi", thinking: "deep" } }), /unknown thinking level/);

  const registry = await ctrl.waitUntil(() => {
    const text = fs.existsSync(path.join(home, "sessions.jsonl")) ? fs.readFileSync(path.join(home, "sessions.jsonl"), "utf8") : "";
    return text.includes('"personaId":"nova"') && text.includes('"thinkingLevel":"high"') ? text : undefined;
  });
  assert.match(registry, /"personaId":"nova"/);
  assert.match(registry, /"choice":\{"model":\{"provider":"mock","id":"mock-1"\},"thinkingLevel":"high","modelConfigs":\{"speed":"fast","strict":true\}\}/);
});

test("present_persona side-channel enters an external bridge turn as a created_persona media block", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-persona-sidechannel-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const bin = path.join(home, "hold-acp.mjs");
  fs.writeFileSync(
    bin,
    `#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }));
  else if (msg.method === "session/new") console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-hold" } }));
  else if (msg.method === "session/prompt") {
    console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-hold", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Working..." } } } }));
    setTimeout(() => console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } })), 250);
  }
});
`,
    { mode: 0o755 },
  );
  const { spawn } = await import("node:child_process");
  const child = spawn(process.execPath, [BRIDGE_SCRIPT, JSON.stringify({ cwd: home, agentId: "antigravity", driver: "acp", runtimeMode: "full-access", binaryPath: bin })], {
    cwd: home,
    env: { ...process.env, PI_CODING_AGENT_DIR: path.join(home, "agent") },
    stdio: ["pipe", "pipe", "ignore"],
  });
  t.after(() => child.kill());
  const records = [];
  const waits = new Map();
  let seq = 0;
  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      try {
        const rec = JSON.parse(line);
        records.push(rec);
        if (rec.type === "response" && waits.has(rec.id)) {
          waits.get(rec.id)(rec);
          waits.delete(rec.id);
        }
      } catch {}
    }
  });
  const request = (type, args = {}) => {
    const id = `rq${++seq}`;
    return new Promise((resolve) => {
      waits.set(id, resolve);
      child.stdin.write(JSON.stringify({ id, type, ...args }) + "\n");
    });
  };
  await request("prompt", { message: "create" });
  await new Promise((resolve) => setTimeout(resolve, 60));
  child.stdin.write(
    JSON.stringify({
      type: "present_persona",
      payload: {
        pipiPersona: true,
        eventId: "pb_s_x",
        sessionId: "s_x",
        personaId: "nova",
        name: "Nova",
        agentId: "pi",
        agentName: "Pi",
        createdAt: Date.now(),
      },
    }) + "\n",
  );
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && !records.some((rec) => rec.type === "message_update" && rec.assistantMessageEvent?.block?.type === "created_persona")) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const blockEvent = records.find((rec) => rec.type === "message_update" && rec.assistantMessageEvent?.block?.type === "created_persona");
  assert.ok(blockEvent);
  assert.equal(blockEvent.assistantMessageEvent.block.eventId, "pb_s_x");
  assert.equal(blockEvent.assistantMessageEvent.block.pipiPersona, undefined);
  await new Promise((resolve) => setTimeout(resolve, 300));
  const messages = await request("get_messages");
  const assistant = messages.data.messages.find((message) => message.role === "assistant" && Array.isArray(message.content));
  assert.ok(assistant.content.some((block) => block.type === "created_persona" && block.sessionId === "s_x"));
});
