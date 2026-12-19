import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { connectDaemon } from "./daemon-client.mjs";
import { removeTempDir } from "../tests/node-temp.mjs";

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
let currentModel = { provider: "mock", id: "mock-1", name: "Mock 1", input: ["text"] };
let thinkingLevel = "medium";
const save = () => fs.writeFileSync(sessionFile, messages.map((message) => JSON.stringify({ type: "message", message })).join("\\n") + (messages.length ? "\\n" : ""));
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const append = (obj) => fs.appendFileSync(LOG, JSON.stringify(obj) + "\\n");
const recordCommand = (cmd) => append({ probeCommand: cmd.type, session: process.env.PIPI_SESSION_ID || "", pid: process.pid, provider: cmd.provider, modelId: cmd.modelId, level: cmd.level, configId: cmd.configId, promptCommand: cmd.type === "prompt" ? String(cmd.message || "") : undefined, promptModel: cmd.type === "prompt" ? { provider: currentModel.provider, id: currentModel.id } : undefined, promptThinkingLevel: cmd.type === "prompt" ? thinkingLevel : undefined });
async function mcp(method, params) {
  const res = await fetch(process.env.PIPI_ORCHESTRATOR_URL, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + process.env.PIPI_ORCHESTRATOR_TOKEN },
    body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method, params }),
  });
  return res.json();
}
async function probe(prompt) {
  if (prompt.includes("hold-child")) await new Promise((resolve) => setTimeout(resolve, 400));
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
    recordCommand(cmd);
    if (cmd.type === "get_available_models") {
      const models = ["mock-1", "mock-2"].map(id => ({ id, provider: "mock" }));
      emit({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { models } });
    } else if (cmd.type === "get_available_thinking_levels") {
      emit({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { levels: ["low", "medium", "high", "xhigh"] } });
    } else if (cmd.type === "set_model") {
      currentModel = { ...currentModel, provider: cmd.provider || currentModel.provider, id: cmd.modelId || currentModel.id, name: cmd.modelId || currentModel.name };
      emit({ id: cmd.id, type: "response", command: cmd.type, success: true, data: currentModel });
    } else if (cmd.type === "set_thinking_level") {
      if (cmd.level !== "xhigh" && !fs.existsSync(${JSON.stringify(path.join(dir, "ignore-thinking"))})) thinkingLevel = String(cmd.level || thinkingLevel);
      emit({ id: cmd.id, type: "response", command: cmd.type, success: true, data: {} });
    } else if (cmd.type === "get_state") {
      emit({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { sessionId: path.basename(sessionFile, ".jsonl"), sessionFile, isStreaming: streaming, isCompacting: false, messageCount: messages.length, pendingMessageCount: 0, thinkingLevel, steeringMode: "one-at-a-time", followUpMode: "one-at-a-time", autoCompactionEnabled: true, model: currentModel } });
    } else if (cmd.type === "get_messages") {
      emit({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { messages } });
    } else if (cmd.type === "switch_session") {
      sessionFile = cmd.sessionPath;
      messages = fs.existsSync(sessionFile) ? fs.readFileSync(sessionFile, "utf8").split("\\n").filter(Boolean).map((line) => JSON.parse(line)?.message ?? JSON.parse(line)) : [];
      const branch = messages.at(-1)?.id ? [] : messages;
      for (let node = messages.at(-1); node?.id; node = messages.find(item => item.id === node.parentId)) branch.unshift(node);
      for (const entry of branch) {
        if (entry.type === "model_change") currentModel = { ...currentModel, provider: entry.provider, id: entry.modelId };
        if (entry.type === "thinking_level_change") thinkingLevel = entry.thinkingLevel;
      }
      messages = messages.filter((entry) => entry.role);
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
  const logFile = path.join(home, "probe-log.jsonl");
  const mockBin = writeProbeAgent(home, logFile);
  const ctrl = await openControl(home);
  t.after(async () => {
    ctrl.client.close();
    await removeTempDir(home);
  });

  await ctrl.call("config", {
    agents: [
      {
        id: "pi",
        name: "Pi",
        driver: "pi",
        available: true,
        enabled: true,
        binaryPath: mockBin,
        models: [{ id: "mock-1", name: "Mock 1", provider: "mock", input: ["text"] }, { id: "mock-2", name: "Mock 2", provider: "mock", input: ["text"] }],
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
  assert.match(forbidden.errorText, /available only to Super Agent sessions/);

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
    model: "mock-2",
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
  assert.deepEqual(createdProbe.create.model, { provider: "mock", id: "mock-2" });
  assert.equal(createdProbe.create.thinkingLevel, "high");
  assert.deepEqual(createdProbe.create.modelConfigs, { speed: "fast", strict: true });

  const created = await ctrl.waitUntil(() => [...ctrl.sessions.values()].find((session) => session.personaId === "nova"));
  assert.equal(created.persona, true);
  assert.equal(created.parentId, undefined);
  assert.equal(created.createdBy, pip.id);
  assert.equal(created.loaded, false);
  assert.equal(created.status, "idle");
  assert.deepEqual(created.choice, { model: { provider: "mock", id: "mock-2" }, thinkingLevel: "high", modelConfigs: { speed: "fast", strict: true } });
  assert.ok(created.cwd.endsWith(path.join("personas", "nova")));
  assert.equal(fs.readFileSync(path.join(created.cwd, "PERSONA.md"), "utf8").startsWith("# Nova\n"), true);
  assert.equal(fs.existsSync(path.join(created.cwd, "MEMORY.md")), false, "new Super Agents do not get a MEMORY.md template");

  const second = (await ctrl.call("tool", { name: "persona_create", args: { name: "Nova", agent: "pi", coat: "ghost" } })).result;
  assert.equal(second.personaId, "nova-2");
  assert.equal(second.coat, "ghost");
  assert.ok(fs.existsSync(path.join(home, "personas", "nova-2", "PERSONA.md")));

  const classicSiamese = (await ctrl.call("tool", { name: "persona_create", args: { name: "Siam", agent: "pi", coat: "classic-siamese" } })).result;
  assert.equal(classicSiamese.coat, "classic-siamese");
  const siamSession = await ctrl.waitUntil(() => [...ctrl.sessions.values()].find((session) => session.personaId === classicSiamese.personaId));
  assert.equal(siamSession.coat, "classic-siamese");
  // Automatic coat assignment when `coat` is omitted remains strictly within the modern set.
  assert.equal(created.coat.startsWith("classic"), false);
  assert.notEqual(created.coat, "ghost");

  await assert.rejects(ctrl.call("tool", { name: "persona_create", args: { name: "Bad", agent: "missing" } }), /unknown agent/);
  await assert.rejects(ctrl.call("tool", { name: "persona_create", args: { name: "Bad", agent: "pi", model: "not-in-catalog" } }), /unknown model/);
  await assert.rejects(ctrl.call("tool", { name: "persona_create", args: { name: "Bad", agent: "pi", thinking: "deep" } }), /unknown thinking level/);

  const registry = await ctrl.waitUntil(() => {
    const text = fs.existsSync(path.join(home, "sessions.jsonl")) ? fs.readFileSync(path.join(home, "sessions.jsonl"), "utf8") : "";
    return text.includes('"personaId":"nova"') && text.includes('"thinkingLevel":"high"') ? text : undefined;
  });
  assert.match(registry, /"personaId":"nova"/);
  assert.match(registry, /"choice":\{"model":\{"provider":"mock","id":"mock-2"\},"thinkingLevel":"high","modelConfigs":\{"speed":"fast","strict":true\}\}/);

  await ctrl.call("tool", { name: "session_send", args: { personaId: "nova", message: "first-nova" } });
  const novaCommands = await ctrl.waitUntil(() => {
    const rows = readLog(logFile).filter((row) => row.probeCommand && row.session === created.id);
    return rows.some((row) => row.probeCommand === "prompt" && row.promptCommand?.includes("first-nova")) ? rows : undefined;
  });
  const promptIndex = novaCommands.findIndex((row) => row.probeCommand === "prompt");
  const beforePrompt = novaCommands.slice(0, promptIndex).map((row) => row.probeCommand);
  assert.ok(beforePrompt.includes("set_model"), JSON.stringify(novaCommands));
  assert.ok(beforePrompt.includes("set_model_config"), JSON.stringify(novaCommands));
  assert.ok(beforePrompt.includes("set_thinking_level"), JSON.stringify(novaCommands));
  assert.equal(novaCommands[promptIndex].promptModel.id, "mock-2");
  assert.equal(novaCommands[promptIndex].promptThinkingLevel, "high");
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
    env: { ...process.env, PIPI_HOME: path.join(home, "pipi"), PI_CODING_AGENT_DIR: path.join(home, "agent") },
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


async function personaUpdateFixture(t, extraAgents = () => []) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-persona-update-"));
  const logFile = path.join(home, "probe-log.jsonl");
  const mockBin = writeProbeAgent(home, logFile);
  let ctrl = await openControl(home);
  const stopDaemon = async () => {
    try {
      const inst = JSON.parse(fs.readFileSync(path.join(home, "daemon.json"), "utf8"));
      process.kill(inst.pid, "SIGTERM");
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        try {
          process.kill(inst.pid, 0);
        } catch {
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    } catch {}
  };
  t.after(async () => {
    ctrl.client.close();
    await stopDaemon();
    fs.rmSync(home, { recursive: true, force: true });
  });

  const config = {
    agents: [
      ...extraAgents(home, logFile),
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
  };
  await ctrl.call("config", config);

  const ordinary = (await ctrl.call("start_session", { input: { agentId: "pi", title: "Ordinary", cwd: home } })).session;
  const pip = (await ctrl.call("start_session", { input: { agentId: "pi", persona: true, personaId: "default", personaName: "Pip" } })).session;
  await ctrl.waitUntil(() => ctrl.sessions.get(ordinary.id)?.loaded === true && ctrl.sessions.get(pip.id)?.loaded === true);

  const tokenFor = (sessionId) => {
    const text = fs.existsSync(path.join(home, "sessions.jsonl")) ? fs.readFileSync(path.join(home, "sessions.jsonl"), "utf8") : "";
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const record = JSON.parse(line);
        if (record.type === "session" && record.info?.id === sessionId) return record.info.token;
      } catch {}
    }
    return undefined;
  };
  const instance = () => JSON.parse(fs.readFileSync(path.join(home, "daemon.json"), "utf8"));
  const mcp = async (token, method, params) => {
    const res = await fetch(`http://127.0.0.1:${instance().mcpPort}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
    });
    return res.json();
  };
  const callTool = async (token, name, args) => (await mcp(token, "tools/call", { name, arguments: args }))?.result ?? {};
  const ordinaryToken = await ctrl.waitUntil(() => tokenFor(ordinary.id));
  const pipToken = await ctrl.waitUntil(() => tokenFor(pip.id));
  const restart = async () => {
    ctrl.client.close();
    await stopDaemon();
    ctrl = await openControl(home);
    return ctrl;
  };
  return { home, logFile, ctrl, config, pip, ordinaryToken, pipToken, tokenFor, mcp, callTool, restart };
}

test("persona_update is persona-scoped, updates identity and avatars end to end, rejects bad images, and survives restart", async (t) => {
  let { home, ctrl, pip, ordinaryToken, pipToken, mcp, callTool, restart } = await personaUpdateFixture(t);
  const ordinaryTools = (await mcp(ordinaryToken, "tools/list"))?.result?.tools ?? [];
  assert.equal(ordinaryTools.some((tool) => tool.name === "persona_update"), false);
  const denied = await callTool(ordinaryToken, "persona_update", { name: "Forbidden" });
  assert.equal(denied.isError, true);
  assert.match(denied.content?.[0]?.text ?? "", /available only to Super Agent sessions/);

  const pipTools = (await mcp(pipToken, "tools/list"))?.result?.tools ?? [];
  const createTool = pipTools.find((tool) => tool.name === "persona_create");
  const updateTool = pipTools.find((tool) => tool.name === "persona_update");
  assert.ok(createTool, "persona sessions see persona_create");
  assert.ok(updateTool, "persona sessions see persona_update");
  for (const key of ["personaId", "name", "avatar", "clearAvatar", "coat", "description", "persona"]) assert.ok(updateTool.inputSchema.properties[key], key);
  const classicCoatIds = [
    "classic",
    "classic-cow",
    "classic-calico",
    "classic-ginger",
    "classic-black",
    "classic-blue",
    "classic-siamese",
    "classic-shiba",
    "classic-husky",
    "classic-border",
    "classic-shepherd",
    "classic-golden",
    "classic-rottweiler",
    "classic-dalmatian",
  ];
  assert.equal(createTool.inputSchema.properties.coat.enum.length, 28);
  assert.equal(updateTool.inputSchema.properties.coat.enum.length, 28);
  for (const id of classicCoatIds) {
    assert.ok(createTool.inputSchema.properties.coat.enum.includes(id), `persona_create schema includes ${id}`);
    assert.ok(updateTool.inputSchema.properties.coat.enum.includes(id), `persona_update schema includes ${id}`);
  }
  for (const id of classicCoatIds) {
    const res = await callTool(pipToken, "persona_update", { coat: id });
    assert.equal(res.isError, undefined, `persona_update accepts ${id}: ${res.content?.[0]?.text}`);
    assert.equal(res.structuredContent.coat, id);
  }

  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  const localA = path.join(home, "local-a.png");
  const localB = path.join(home, "local-b.png");
  fs.writeFileSync(localA, png);
  fs.writeFileSync(localB, png);

  const personaDir = pip.cwd;
  fs.writeFileSync(path.join(personaDir, "MEMORY.md"), "# Memory\n\n- legacy update-preservation probe\n", { mode: 0o600 });
  const memoryBefore = fs.readFileSync(path.join(personaDir, "MEMORY.md"), "utf8");
  const body = "# Mochi\n\nMochi is calm.\n";
  const firstResult = await callTool(pipToken, "persona_update", {
    name: "Mochi",
    avatar: localA,
    description: "A calm companion.",
    coat: "calico",
    persona: body,
  });
  assert.equal(firstResult.isError, undefined, firstResult.content?.[0]?.text);
  const first = firstResult.structuredContent;
  assert.equal(first.name, "Mochi");
  assert.equal(first.session.title, "Mochi");
  assert.equal(first.description, "A calm companion.");
  assert.equal(first.coat, "calico");
  assert.equal(path.dirname(first.avatar), personaDir);
  assert.match(path.basename(first.avatar), /^avatar-\d+\.png$/);
  assert.deepEqual(fs.readFileSync(first.avatar), png);
  assert.equal(fs.readFileSync(path.join(personaDir, "PERSONA.md"), "utf8"), body);
  assert.equal(fs.readFileSync(path.join(personaDir, "MEMORY.md"), "utf8"), memoryBefore);
  await ctrl.waitUntil(() => ctrl.sessions.get(pip.id)?.title === "Mochi" && ctrl.sessions.get(pip.id)?.avatar === first.avatar);
  await ctrl.waitUntil(() => fs.readFileSync(path.join(home, "sessions.jsonl"), "utf8").includes('"title":"Mochi"'));

  const secondResult = await callTool(pipToken, "persona_update", { avatar: pathToFileURL(localB).href });
  const second = secondResult.structuredContent;
  assert.ok(second.avatar, "file:// avatar accepted");
  assert.notEqual(second.avatar, first.avatar);
  assert.match(path.basename(second.avatar), /^avatar-\d+\.png$/);
  assert.equal(fs.existsSync(first.avatar), false, "the replaced avatar file is cleaned up");
  assert.deepEqual(fs.readFileSync(second.avatar), png);

  const big = Buffer.alloc(10 * 1024 * 1024 + 1, 1);
  const server = http.createServer((req, res) => {
    if (req.url === "/image.png") {
      res.writeHead(200, { "content-type": "image/png", "content-length": png.length });
      res.end(png);
    } else if (req.url === "/big.png") {
      res.writeHead(200, { "content-type": "image/png", "content-length": big.length });
      res.end(big);
    } else {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html>not an image</html>");
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const deadServer = http.createServer();
  await new Promise((resolve) => deadServer.listen(0, "127.0.0.1", resolve));
  const deadPort = deadServer.address().port;
  await new Promise((resolve) => deadServer.close(resolve));

  const remoteResult = await callTool(pipToken, "persona_update", { avatar: `${base}/image.png` });
  assert.equal(remoteResult.isError, undefined, remoteResult.content?.[0]?.text);
  const remote = remoteResult.structuredContent;
  assert.match(path.basename(remote.avatar), /^avatar-\d+\.png$/);
  assert.deepEqual(fs.readFileSync(remote.avatar), png);
  assert.notEqual(remote.avatar, second.avatar);
  assert.equal(fs.existsSync(second.avatar), false);

  const refused = await callTool(pipToken, "persona_update", { avatar: `http://127.0.0.1:${deadPort}/image.png` });
  assert.equal(refused.isError, true);
  assert.match(refused.content?.[0]?.text ?? "", /could not download the avatar image/);
  assert.match(refused.content?.[0]?.text ?? "", /ECONNREFUSED|connect/);


  for (const [url, pattern] of [
    [`${base}/html`, /not return a real png|returned text\/html/],
    [`${base}/big.png`, /10 MB/],
  ]) {
    const rejected = await callTool(pipToken, "persona_update", { avatar: url });
    assert.equal(rejected.isError, true);
    assert.match(rejected.content?.[0]?.text ?? "", pattern);
    assert.equal(ctrl.sessions.get(pip.id)?.avatar, remote.avatar, "a rejected download leaves the current avatar alone");
    assert.equal(fs.existsSync(remote.avatar), true);
  }

  const clearedResult = await callTool(pipToken, "persona_update", { clearAvatar: true, coat: "shiba" });
  const cleared = clearedResult.structuredContent;
  assert.equal(cleared.avatar, undefined);
  assert.equal(cleared.coat, "shiba");
  assert.equal(fs.readdirSync(personaDir).some((name) => /^avatar(?:-.+)?\./.test(name)), false);

  const newBody = "# Solo\n\nA new personality.\n";
  const revisedResult = await callTool(pipToken, "persona_update", { description: "A careful researcher.", persona: newBody });
  const revised = revisedResult.structuredContent;
  assert.equal(revised.name, "Solo");
  assert.equal(revised.description, "A careful researcher.");
  assert.equal(fs.readFileSync(path.join(personaDir, "PERSONA.md"), "utf8"), newBody);
  assert.equal(fs.readFileSync(path.join(personaDir, "MEMORY.md"), "utf8"), memoryBefore);

  const orbit = (await ctrl.call("start_session", { input: { agentId: "pi", persona: true, personaId: "orbit", personaName: "Orbit" } })).session;
  const otherResult = await callTool(pipToken, "persona_update", { personaId: "orbit", name: "Orbitron" });
  assert.equal(otherResult.structuredContent.session.id, orbit.id);
  assert.equal(otherResult.structuredContent.session.title, "Orbitron");
  await ctrl.waitUntil(() => ctrl.sessions.get(orbit.id)?.title === "Orbitron");

  const createdResult = await callTool(pipToken, "persona_create", { name: "Scout", avatar: `${base}/image.png` });
  assert.equal(createdResult.isError, undefined, createdResult.content?.[0]?.text);
  const created = createdResult.structuredContent;
  assert.equal(created.name, "Scout");
  assert.match(path.basename(created.avatar), /^avatar-\d+\.png$/);
  assert.deepEqual(fs.readFileSync(created.avatar), png);

  const finalAvatarResult = await callTool(pipToken, "persona_update", { avatar: `${base}/image.png` });
  const finalAvatar = finalAvatarResult.structuredContent.avatar;
  ctrl = await restart();
  const restored = ctrl.sessions.get(pip.id);
  assert.equal(restored?.title, "Solo");
  assert.equal(restored?.description, "A careful researcher.");
  assert.equal(restored?.avatar, finalAvatar);
  assert.ok(fs.existsSync(finalAvatar));
  const scout = [...ctrl.sessions.values()].find((session) => session.personaId === "scout");
  assert.equal(scout?.avatar, created.avatar);
  assert.ok(fs.existsSync(created.avatar));
});

function probeEngines(home, logFile) {
  const binaryPath = path.join(home, "probe-codex.mjs");
  fs.writeFileSync(binaryPath, `#!/usr/bin/env node
import fs from "node:fs";
import { createInterface } from "node:readline";
const send = obj => console.log(JSON.stringify({ jsonrpc: "2.0", ...obj }));
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id == null) continue;
  let result = {};
  if (method === "initialize") result = { userAgent: "mock/1" };
  if (method === "model/list") {
    fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ method }) + "\\n");
    await new Promise(resolve => setTimeout(resolve, 150));
    result = { data: [
      { id: "small", model: "small", isDefault: true, defaultReasoningEffort: "low", supportedReasoningEfforts: ["low"] },
      { id: "gpt-6.3-astra", model: "gpt-6.3-astra", defaultReasoningEffort: "high", supportedReasoningEfforts: ["high", "persistent"] },
    ] };
    if (fs.existsSync(${JSON.stringify(path.join(home, "offline"))})) result.data = [];
  }
  if (method === "thread/start" || method === "thread/resume") result = { thread: { id: "thread1" } };
  if (method === "turn/start") {
    fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ method, params }) + "\\n");
    result = { turn: { id: "turn1", status: "inProgress" } };
  }
  send({ id, result });
  if (method === "turn/start") {
    send({ method: "turn/started", params: { threadId: "thread1", turn: result.turn } });
    send({ method: "item/agentMessage/delta", params: { threadId: "thread1", turnId: "turn1", itemId: "a", delta: "ok" } });
    send({ method: "turn/completed", params: { threadId: "thread1", turn: { id: "turn1", status: "completed" } } });
  }
}
`, { mode: 0o755 });
  const devin = { id: "devin", name: "Devin", command: process.execPath, args: [path.join(__dirname, "..", "dev", "fake-devin-acp.mjs")] };
  return [
    { id: "codex", name: "Codex", driver: "codex", enabled: true, available: true, binaryPath, models: [{ provider: "codex", id: "default" }] },
    { id: "devin", name: "Devin", driver: "acp", customAgent: devin },
  ];
}

test("persona_update verifies another idle Super Agent's choices and preserves work across engine changes and restart", async (t) => {
  let { home, logFile, ctrl, config, pip, ordinaryToken, pipToken, tokenFor, mcp, callTool, restart } = await personaUpdateFixture(t, probeEngines);
  const orbit = (await ctrl.call("start_session", { input: { agentId: "pi", persona: true, personaId: "orbit", personaName: "Orbit" } })).session;
  const idle = (id) => ctrl.waitUntil(() => {
    const s = ctrl.sessions.get(id);
    return s?.loaded && !s.starting && s.status === "idle" && s;
  });
  await idle(orbit.id);
  const manifest = () => JSON.parse(fs.readFileSync(path.join(orbit.cwd, "persona.json"), "utf8"));
  const schema = async (token) => (await mcp(token, "tools/list")).result.tools.find(t => t.name === "persona_update")?.inputSchema.properties;
  const external = (await ctrl.call("external_token")).token;
  const orbitToken = await ctrl.waitUntil(() => tokenFor(orbit.id));
  const memory = (await callTool(orbitToken, "memory", { action: "remember", title: "Notebook", content: "orbitnote42", scope: "persona", pinned: true })).structuredContent.memory;
  assert.ok((await schema(pipToken)).effort?.enum.includes("persistent"), "Super Agents can select persistent effort");
  assert.equal((await schema(external))?.agent, undefined);
  const update = async (args, expectedError, token = pipToken) => {
    const response = await callTool(token, "persona_update", { personaId: "orbit", ...args });
    if (expectedError) {
      assert.equal(response.isError, true, JSON.stringify(args));
      assert.match(response.content[0].text, expectedError);
      return;
    }
    assert.equal(response.isError, undefined, response.content[0].text);
    return response.structuredContent;
  };
  for (const token of [ordinaryToken, external]) await update({ model: "mock-2" }, /Super Agent/, token);
  await assert.rejects(ctrl.call("persona_update", { sessionId: orbit.id, model: "mock-2" }), /set_session_choices/);
  for (const personaId of [undefined, "default", "orbit!"]) await update({ personaId, effort: "high" }, /personaId/);
  await update({ agent: "pi", runtimeMode: "full-access" }, /only agent/);
  await update({ apiKey: "forbidden" }, /Unsupported persona_update field/);
  await update({ model: "mock-1", name: "Renamed" }, /only agent/);
  const limited = (await ctrl.call("start_session", { input: { agentId: "pi", persona: true, personaId: "limited", runtimeMode: "approval-required" } })).session;
  await update({ model: "mock-2" }, /runtime permissions/, await ctrl.waitUntil(() => tokenFor(limited.id)));
  await update({ thinking: "high", effort: "low" }, /conflicting/);
  await ctrl.call("config", { sendScope: "children" });
  assert.equal((await schema(pipToken)).effort, undefined);
  await update({ effort: "high" }, /sendScope/);
  await ctrl.call("config", { sendScope: "all" });
  const first = await update({ model: "mock/mock-2" });
  assert.equal(first.sessionId, orbit.id);
  assert.equal(first.effort, "medium");
  const second = await update({ effort: "high" });
  assert.equal(second.model.id, "mock-2");
  assert.notEqual(second.session.personaChoiceVersion, first.session.personaChoiceVersion);
  await ctrl.waitUntil(() => ctrl.sessions.get(orbit.id)?.personaChoiceVersion === second.session.personaChoiceVersion);
  await update({ model: "bogus/mock-1" }, /model/);
  await update({ model: "mock-1", thinking: "xhigh" }, /did not confirm/);
  await update({ effort: "persistent" }, /Unsupported effort/);
  assert.deepEqual(manifest().choice, second.session.choice);
  const send = (sessionId, message) => ctrl.call("send", { sessionId, message });
  await send(orbit.id, "remember-orbit");
  const prompt = await ctrl.waitUntil(() => readLog(logFile).find(r => r.promptCommand?.includes("remember-orbit")));
  assert.equal(prompt.promptModel.id, "mock-2");
  assert.equal(prompt.promptThinkingLevel, "high");
  await idle(orbit.id);
  const reopenPi = async (message, model, effort) => {
    ctrl = await restart();
    await ctrl.call("config", config);
    await send(orbit.id, message);
    const first = await ctrl.waitUntil(() => readLog(logFile).find(r => r.promptCommand?.includes(message)));
    assert.deepEqual([first.promptModel.id, first.promptThinkingLevel], [model, effort]);
    return idle(orbit.id);
  };
  ctrl = await restart();
  await ctrl.call("config", config);
  fs.writeFileSync(path.join(home, "ignore-thinking"), "");
  await send(orbit.id, "preserve-on-restore-failure");
  await ctrl.waitUntil(() => !ctrl.sessions.get(orbit.id)?.loaded && ctrl.sessions.get(orbit.id)?.status === "failed");
  assert.match(ctrl.sessions.get(orbit.id).error, /Could not restore/);
  assert.ok(!readLog(logFile).some(r => r.promptCommand?.includes("preserve-on-restore-failure")));
  fs.unlinkSync(path.join(home, "ignore-thinking"));
  await send(orbit.id, "retry-with-settings");
  await ctrl.waitUntil(() => readLog(logFile).some(r => r.promptCommand?.includes("retry-with-settings")));
  await idle(orbit.id);
  const delivered = readLog(logFile).filter(r => r.promptCommand?.includes("preserve-on-restore-failure"));
  assert.deepEqual(delivered.map(r => r.promptThinkingLevel), ["high"]);
  const resumed = await reopenPi("restore-missing-settings", "mock-2", "high");
  fs.appendFileSync(resumed.file, [
    { id: "manual", parentId: null, type: "thinking_level_change", thinkingLevel: "low" },
    { id: "other", parentId: "manual", type: "thinking_level_change", thinkingLevel: "high" },
    { id: "leaf", parentId: "manual", type: "custom", data: "back on the original branch" },
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  await reopenPi("honor-manual-effort", "mock-2", "low");
  fs.appendFileSync(resumed.file, JSON.stringify({ type: "model_change", provider: "mock", modelId: "mock-1" }) + "\n");
  await reopenPi("honor-manual-model", "mock-1", "medium");
  const child = (await ctrl.call("start_session", { input: { agentId: "pi", title: "child", parentId: orbit.id, cwd: home, message: "hold-child" } })).session;
  const choices = { engine: "codex", model: "gpt-6.3-astra", effort: "persistent" };
  await update(choices, /busy/);
  await idle(child.id);
  await idle(orbit.id);
  const group = (await ctrl.call("group_create", { name: "Test", memberPersonaIds: ["default", "orbit"] })).group;
  await ctrl.call("create_trigger", { trigger: { name: "Reminder", source: { type: "topic", topic: "test" }, target: { type: "session", sessionId: orbit.id }, prompt: "Remember" } });
  const inFlight = update(choices, /busy/);
  await ctrl.waitUntil(() => readLog(logFile).some(r => r.method === "model/list"));
  await update({ model: "mock-1" }, /busy/);
  assert.equal((await send(orbit.id, "arrived-during-switch")).delivery, "queued");
  await inFlight;
  await ctrl.waitUntil(() => readLog(logFile).some(r => r.promptCommand?.includes("arrived-during-switch")));
  await idle(orbit.id);
  fs.writeFileSync(path.join(home, "offline"), "");
  await update(choices, /no verified models/);
  fs.unlinkSync(path.join(home, "offline"));
  await update({ ...choices, model: "small" }, /Unsupported effort/);
  await update({ ...choices, model: "mock/mock-2" }, /model/);
  assert.equal(manifest().sessionId, orbit.id);
  const old = await idle(orbit.id);
  assert.ok(old.unreadCount > 0);
  const changed = await update(choices);
  assert.equal(changed.engine, "codex");
  assert.deepEqual(changed.model, { provider: "codex", id: choices.model });
  assert.equal(changed.effort, "persistent");
  assert.equal(changed.effectiveFrom, "next_prompt");
  assert.notEqual(changed.sessionId, orbit.id);
  await ctrl.waitUntil(() => !ctrl.sessions.has(orbit.id) && ctrl.sessions.has(changed.sessionId));
  await assert.rejects(ctrl.call("start_session", { input: { agentId: "pi", parentId: orbit.id, cwd: home } }), /parent session/);
  assert.equal(changed.session.lineage.at(-1).file, old.file);
  assert.equal(changed.session.unreadCount, old.unreadCount);
  assert.equal(manifest().personaChoiceVersion, changed.session.personaChoiceVersion);
  assert.deepEqual(manifest().choice, changed.session.choice);
  await update({ thinking: "low" }, /Unsupported effort/);
  ctrl = await restart();
  await ctrl.call("config", config);
  const restored = ctrl.sessions.get(changed.sessionId);
  assert.equal(restored.personaChoiceVersion, changed.session.personaChoiceVersion);
  assert.deepEqual(restored.choice, changed.session.choice);
  assert.equal(ctrl.sessions.get(pip.id).agentId, "pi");
  assert.equal(ctrl.sessions.get(child.id).parentId, restored.id);
  assert.equal(restored.unreadCount, old.unreadCount);
  const memories = await callTool(tokenFor(restored.id), "memory", { action: "search", query: "orbitnote42", includeMessages: false });
  assert.ok(memories.structuredContent.results.some(r => r.id === memory.id));
  assert.equal((await ctrl.call("list_triggers")).triggers[0].target.sessionId, restored.id);
  assert.ok((await ctrl.call("group_read", { groupId: group.id })).group.memberPersonaIds.includes("orbit"));
  await ctrl.call("emit_event", { topic: "test", text: "first-after-restart" });
  const turn = await ctrl.waitUntil(() => readLog(logFile).find(r => r.method === "turn/start"));
  assert.equal(turn.params.model, choices.model);
  assert.equal(turn.params.effort, choices.effort);
  assert.match(JSON.stringify(turn.params.input), /first-after-restart/);
  assert.match(JSON.stringify(turn.params.input), /remember-orbit/);
  assert.match(JSON.stringify(turn.params.input), /orbitnote42/);
  await idle(restored.id);
  const detour = await update({ agent: "pi" });
  assert.equal(detour.model.id, "mock-1");
  const returned = await update({ agent: "codex" });
  assert.equal(returned.session.file, detour.session.lineage.at(-1).file);
  assert.equal(returned.session.lineage.at(-1).file, old.file);
  assert.equal(returned.effort, "persistent");
  const acp = await update({ agent: "devin", model: "claude-fable-5-2-medium" });
  assert.equal(acp.effort, "medium");
  await update({ effort: "high" });
  await update({ effort: "persistent" }, /Unsupported effort/);
  await send(acp.sessionId, '<conversation_handoff from="Codex" to="Devin">UI context</conversation_handoff>\n\nUser message:\nread-settings');
  await idle(acp.sessionId);
  const actual = JSON.parse((await ctrl.call("read", { sessionId: acp.sessionId })).session.lastAnswer);
  assert.equal(actual.model, acp.model.id);
  assert.equal(actual.effort, "high");
  assert.equal(JSON.stringify(actual.prompt).match(/<conversation_handoff /g)?.length, 1);
});

test("persona avatar downloads use the daemon's inherited HTTP proxy", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-persona-proxy-"));
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  const proxySeen = [];
  const proxy = http.createServer((req, res) => {
    proxySeen.push(String(req.url));
    res.writeHead(200, { "content-type": "image/png", "content-length": png.length });
    res.end(png);
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  t.after(() => proxy.close());

  const saved = {
    HTTP_PROXY: process.env.HTTP_PROXY,
    http_proxy: process.env.http_proxy,
    NO_PROXY: process.env.NO_PROXY,
    no_proxy: process.env.no_proxy,
  };
  process.env.HTTP_PROXY = `http://127.0.0.1:${proxy.address().port}`;
  process.env.http_proxy = process.env.HTTP_PROXY;
  process.env.NO_PROXY = "";
  process.env.no_proxy = "";
  let ctrl;
  try {
    ctrl = await openControl(home);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  t.after(async () => {
    ctrl.client.close();
    await removeTempDir(home);
  });

  const mockBin = writeProbeAgent(home, path.join(home, "probe-log.jsonl"));
  await ctrl.call("config", {
    agents: [{ id: "pi", name: "Pi", driver: "pi", available: true, enabled: true, binaryPath: mockBin, models: [{ id: "mock-1", name: "Mock 1", provider: "mock", input: ["text"] }], supportedRuntimeModes: ["full-access"] }],
    overrides: { pi: { binaryPath: mockBin } },
    allowAgentTools: true,
    sendScope: "all",
    maxDepth: 2,
    maxRunning: 8,
    worktreeDefault: false,
    linger: true,
  });
  const pip = (await ctrl.call("start_session", { input: { agentId: "pi", persona: true, personaId: "default", personaName: "Pip" } })).session;
  await ctrl.waitUntil(() => ctrl.sessions.get(pip.id)?.loaded === true);
  const token = await ctrl.waitUntil(() => {
    const text = fs.existsSync(path.join(home, "sessions.jsonl")) ? fs.readFileSync(path.join(home, "sessions.jsonl"), "utf8") : "";
    for (const line of text.split("\n")) {
      try {
        const record = JSON.parse(line);
        if (record.type === "session" && record.info?.id === pip.id) return record.info.token;
      } catch {}
    }
    return undefined;
  });
  const instance = JSON.parse(fs.readFileSync(path.join(home, "daemon.json"), "utf8"));
  const res = await fetch(`http://127.0.0.1:${instance.mcpPort}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "persona_update", arguments: { avatar: "http://avatar.test/image.png" } } }),
  });
  const result = (await res.json())?.result ?? {};
  assert.equal(result.isError, undefined, result.content?.[0]?.text);
  assert.ok(proxySeen.some((url) => url.includes("avatar.test/image.png")), `proxy saw: ${proxySeen.join(", ")}`);
  assert.deepEqual(fs.readFileSync(result.structuredContent.avatar), png);
});
