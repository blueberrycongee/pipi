// Devin's ACP model dialect through the bridge: model values are family/default
// carriers, thought_level is the effective per-model ladder (with `none` read as
// pipi's off), speed is a model_config selector, and a user's abstract effort
// pick is restored after Devin resets it on a model switch.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE = path.join(__dirname, "external-agent.mjs");
const FAKE = path.join(__dirname, "..", "dev", "fake-devin-acp.mjs");

function startBridge(t, extraEnv = {}, extraConfig = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-devin-acp-"));
  const config = {
    cwd: home,
    agentId: "devin",
    driver: "acp",
    runtimeMode: "full-access",
    customAgent: { id: "devin", name: "Devin", command: process.execPath, args: [FAKE] },
    ...extraConfig,
  };
  const env = { ...process.env, PI_CODING_AGENT_DIR: path.join(home, "agent"), FAKE_DEVIN_ACP_LOG: path.join(home, "fake.jsonl"), ...extraEnv };
  delete env.PI_CODING_AGENT_SESSION_DIR;
  const child = spawn(process.execPath, [BRIDGE, JSON.stringify(config)], { cwd: home, env, stdio: ["pipe", "pipe", "ignore"] });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill();
      await exited;
    }
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const waits = new Map();
  const records = [];
  let seq = 0;
  let buffer = "";
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      let record;
      try { record = JSON.parse(line); } catch { continue; }
      if (record.type === "response" && waits.has(record.id)) {
        waits.get(record.id)(record);
        waits.delete(record.id);
      } else {
        records.push(record);
      }
    }
  });
  const send = (command) => new Promise((resolve, reject) => {
    const id = `t${++seq}`;
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${command.type}`)), 8000);
    waits.set(id, (record) => {
      clearTimeout(timer);
      resolve(record);
    });
    child.stdin.write(`${JSON.stringify({ id, ...command })}\n`);
  });
  const ok = async (command) => {
    const res = await send(command);
    assert.equal(res.success, true, res.error);
    return res.data;
  };
  const write = (record) => child.stdin.write(`${JSON.stringify(record)}\n`);
  return { ok, send, write, records };
}

test("Devin's model catalog is shown as model families, with image reach and fusion grouping honest", async (t) => {
  const bridge = startBridge(t);
  const { models } = await bridge.ok({ type: "get_available_models" });
  const byId = new Map(models.map((m) => [m.id, m]));

  assert.equal(byId.get("swe-2-1-medium")?.name, "SWE-2.1");
  assert.equal(byId.get("swe-2-1-low-lightning")?.name, "SWE-2.1 Ultrafast");
  assert.equal(byId.get("fusion-claude-opus-5-5-medium-sidekick-swe-2-high")?.name, "Fusion (Claude Opus 5.5 + SWE-2)");
  assert.equal(byId.get("fusion-claude-opus-5-5-medium-sidekick-swe-2-high")?.group, "Fusion");
  assert.deepEqual(byId.get("swe-2-flash-medium")?.input, ["text"]);
  assert.deepEqual(byId.get("swe-2-1-medium")?.input, ["text", "image"]);
  assert.ok(!models.some((m) => /^(SWE-2\.1|SWE-2) (Medium|High|Max)$/.test(m.name)));

  const state = await bridge.ok({ type: "get_state" });
  assert.equal(state.model.id, "swe-2-1-medium");
  assert.equal(state.model.name, "SWE-2.1");
  assert.equal(state.model.reasoning, true);
  assert.equal(state.thinkingLevel, "medium");
  const { levels } = await bridge.ok({ type: "get_available_thinking_levels" });
  assert.deepEqual(levels, ["low", "medium", "high", "xhigh", "max"]);
});

test("a picked effort is clamped truthfully per model and restored when the model supports it again", async (t) => {
  const bridge = startBridge(t);
  await bridge.ok({ type: "get_available_models" });
  await bridge.ok({ type: "set_thinking_level", level: "max" });
  assert.equal((await bridge.ok({ type: "get_state" })).thinkingLevel, "max");

  await bridge.ok({ type: "set_model", provider: "devin", modelId: "gemini-4-carbon-medium" });
  let state = await bridge.ok({ type: "get_state" });
  assert.equal(state.thinkingLevel, "high", "gemini tops out at high; state must not keep claiming max");
  assert.deepEqual((await bridge.ok({ type: "get_available_thinking_levels" })).levels, ["low", "medium", "high"]);

  await bridge.ok({ type: "set_model", provider: "devin", modelId: "swe-2-1-medium" });
  state = await bridge.ok({ type: "get_state" });
  assert.equal(state.thinkingLevel, "max", "the abstract max pick survives the clamped detour");
});

test("Devin's none rung is pipi's off, and speed is a settable model_config", async (t) => {
  const bridge = startBridge(t);
  await bridge.ok({ type: "get_available_models" });
  await bridge.ok({ type: "set_model", provider: "devin", modelId: "gpt-6-sol-medium" });

  assert.deepEqual((await bridge.ok({ type: "get_available_thinking_levels" })).levels, ["off", "low", "medium", "high", "xhigh", "max"]);
  await bridge.ok({ type: "set_thinking_level", level: "off" });
  let state = await bridge.ok({ type: "get_state" });
  assert.equal(state.thinkingLevel, "off");

  assert.deepEqual(
    state.modelConfigs.map((cfg) => [cfg.id, cfg.currentValue, cfg.options?.map((o) => o.value)]),
    [["speed", "standard", ["standard", "fast"]]],
  );
  await bridge.ok({ type: "set_model_config", configId: "speed", value: "fast" });
  state = await bridge.ok({ type: "get_state" });
  assert.equal(state.modelConfigs[0]?.currentValue, "fast");

  await bridge.ok({ type: "set_model", provider: "devin", modelId: "adaptive" });
  state = await bridge.ok({ type: "get_state" });
  assert.equal(state.model.reasoning, false);
  assert.deepEqual(state.modelConfigs, [], "speed disappears with the models that do not advertise it");
  assert.deepEqual((await bridge.ok({ type: "get_available_thinking_levels" })).levels, ["off"]);
});

test("set_model negotiates before the first catalog read, resolves Devin's max alias, and rejects unknown models", async (t) => {
  const bridge = startBridge(t, { FAKE_DEVIN_DEFAULT_MODEL: "adaptive" });
  const chosen = await bridge.ok({ type: "set_model", provider: "devin", modelId: "swe-2-1-max" });
  assert.equal(chosen.id, "swe-2-1-medium");
  let state = await bridge.ok({ type: "get_state" });
  assert.equal(state.model.id, "swe-2-1-medium");
  assert.equal(state.thinkingLevel, "max");
  assert.ok(!state.model.id.includes("lightning"));
  await bridge.ok({ type: "set_thinking_level", level: "high" });
  assert.equal((await bridge.ok({ type: "get_state" })).thinkingLevel, "high");
  const failure = await bridge.send({ type: "set_model", provider: "devin", modelId: "not-a-model" });
  assert.equal(failure.success, false);
  assert.match(failure.error, /Model not found/);
  state = await bridge.ok({ type: "get_state" });
  assert.equal(state.model.id, "swe-2-1-medium");
});

test("set_model resolves Devin family, effort, providerless and display aliases", async (t) => {
  const bridge = startBridge(t, { FAKE_DEVIN_DEFAULT_MODEL: "adaptive" });
  const choose = async (command, effort, model = "swe-2-1-medium") => {
    const chosen = await bridge.ok({ type: "set_model", ...command });
    assert.equal(chosen.id, model);
    const state = await bridge.ok({ type: "get_state" });
    assert.equal(state.model.id, model);
    assert.equal(state.thinkingLevel, effort);
  };

  await choose({ provider: "devin", modelId: "swe-2-1-max" }, "max");
  await choose({ modelId: "swe-2-1-high" }, "high");
  await choose({ provider: "devin", modelId: "SWE-2.1 Max" }, "max");
  await bridge.ok({ type: "set_thinking_level", level: "low" });
  await choose({ provider: "devin", modelId: "SWE-2.1" }, "low");
  await choose({ modelId: "swe-2-1" }, "low");
  await choose({ modelId: "devin/SWE-2.1 Max" }, "max");
  await choose({ modelId: "gpt-6-sol-max" }, "max", "gpt-6-sol-medium");

  const failure = await bridge.send({ type: "set_model", modelId: "SWE-2.2 Max" });
  assert.equal(failure.success, false);
  assert.match(failure.error, /Model not found/);
  const state = await bridge.ok({ type: "get_state" });
  assert.equal(state.model.id, "gpt-6-sol-medium");
  assert.equal(state.thinkingLevel, "max");
});

test("initial Devin choices resolve aliases before negotiation, with explicit thinking authoritative", async (t) => {
  const cases = [
    [{ model: { id: "swe-2-1" }, thinkingLevel: "max" }, "swe-2-1-medium", "max"],
    [{ model: { id: "swe-2-1-max" } }, "swe-2-1-medium", "max"],
    [{ model: { id: "SWE-2.1 Max" }, thinkingLevel: "high" }, "swe-2-1-medium", "high"],
    [{ model: { provider: "devin", id: "SWE-2.1" } }, "swe-2-1-medium", "medium"],
  ];
  for (const [initialChoice, model, effort] of cases) {
    const bridge = startBridge(t, { FAKE_DEVIN_DEFAULT_MODEL: "adaptive" }, { initialChoice });
    await bridge.ok({ type: "get_available_models" });
    const state = await bridge.ok({ type: "get_state" });
    assert.equal(state.model.id, model);
    assert.equal(state.thinkingLevel, effort);
  }
});

test("Devin's past-tense titles yield to the real tool names riding in _meta", async (t) => {
  const bridge = startBridge(t);
  const waitFor = (pred, ms = 8000, label = "condition") =>
    new Promise((resolve, reject) => {
      const at = Date.now();
      const poll = () => {
        if (pred()) return resolve();
        if (Date.now() - at > ms) return reject(new Error(`waited ${ms}ms for ${label}`));
        setTimeout(poll, 20);
      };
      poll();
    });

  await bridge.send({ type: "prompt", message: "please run a command for me" });
  await waitFor(
    () => bridge.records.some((r) => r.type === "agent_settled"),
    8000,
    "exec turn settle",
  );
  const execStart = bridge.records.find((r) => r.type === "tool_execution_start");
  assert.equal(execStart?.toolName, "exec", "the row is the tool, not the English title");
  assert.notEqual(execStart?.toolName, "Ran echo");

  await bridge.send({ type: "prompt", message: "please ask a question" });
  await waitFor(
    () => bridge.records.some((r) => r.type === "tool_execution_start" && r.toolName?.includes("ask")),
    8000,
    "ask tool start",
  );
  const askStart = bridge.records.find((r) => r.type === "tool_execution_start" && r.toolName?.includes("ask"));
  assert.equal(askStart?.toolName, "ask_user_question");
  assert.ok(Array.isArray(askStart?.args?.questions), "the questions ride in the row's arguments");

  const dialog = bridge.records.find((r) => r.type === "extension_ui_request" && r.method === "form");
  assert.ok(dialog, "the elicitation still surfaces as a form dialog");
  bridge.write({ type: "extension_ui_response", id: dialog.id, answers: { q0: "Red" } });
  await waitFor(
    () => bridge.records.filter((r) => r.type === "agent_settled").length >= 2,
    8000,
    "ask turn settle",
  );
});


function writeDevinAuthFixture(file, rpcLog) {
  fs.writeFileSync(
    file,
    `#!/usr/bin/env node
import fs from "node:fs";
const LOG = process.env.FAKE_DEVIN_AUTH_LOG || "RPC_LOG_PLACEHOLDER";
const log = (row) => { try { fs.appendFileSync(LOG, JSON.stringify(row) + "\\n"); } catch {} };
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
const replyErr = (id, code, message) => send({ jsonrpc: "2.0", id, error: { code, message } });
let authenticated = false;
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  for (let at = buf.indexOf("\\n"); at >= 0; at = buf.indexOf("\\n")) {
    const line = buf.slice(0, at);
    buf = buf.slice(at + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.id === undefined || msg.method === undefined) continue;
    const p = msg.params || {};
    log({ method: msg.method, params: p });
    if (msg.method === "initialize") {
      reply(msg.id, {
        protocolVersion: 1,
        authMethods: [{ id: "devin-key", name: "Devin API key" }],
        agentCapabilities: { loadSession: true },
        agentInfo: { name: "affogato", title: "Devin Agent", version: "3000.14.30821" },
      });
    } else if (msg.method === "authenticate") {
      authenticated = p.methodId === "devin-key";
      reply(msg.id, {});
    } else if (msg.method === "session/load") {
      if (!authenticated) replyErr(msg.id, -32000, "AUTH_REQUIRED");
      else reply(msg.id, { sessionId: p.sessionId, configOptions: [] });
    } else if (msg.method === "session/new") {
      reply(msg.id, { sessionId: "unexpected-new-session", configOptions: [] });
    } else if (msg.method === "session/prompt") {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: p.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "authenticated reply" } } } });
      reply(msg.id, { stopReason: "end_turn" });
    } else if (msg.method === "session/close" || msg.method === "session/delete") {
      reply(msg.id, {});
    } else {
      replyErr(msg.id, -32601, "unknown method " + msg.method);
    }
  }
});
`,
    { mode: 0o755 },
  );
}

test("Devin session/load AUTH_REQUIRED authenticates and retries the same thread instead of blanking it", async (t) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-devin-auth-load-"));
  t.after(() => fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const fixture = path.join(work, "fake-devin-auth.mjs");
  const rpcLog = path.join(work, "auth-rpc.jsonl");
  writeDevinAuthFixture(fixture, rpcLog);
  fs.writeFileSync(fixture, fs.readFileSync(fixture, "utf8").replace("RPC_LOG_PLACEHOLDER", rpcLog.replace(/\\/g, "\\\\")), { mode: 0o755 });
  const savedNativeId = "devin-thread-saved";
  const sessionFile = path.join(work, "saved.pipi-agent.jsonl");
  fs.writeFileSync(
    sessionFile,
    `${JSON.stringify({ type: "pipi_external_session", version: 2, id: "saved", driver: "acp", agentId: "devin", nativeThreadId: savedNativeId, cwd: work })}\n`,
  );
  const bridge = startBridge(
    t,
    { FAKE_DEVIN_AUTH_LOG: rpcLog },
    { cwd: work, customAgent: { id: "devin", name: "Devin", command: process.execPath, args: [fixture] } },
  );
  await bridge.ok({ type: "switch_session", sessionPath: sessionFile });
  await bridge.ok({ type: "prompt", message: "hello" });

  const deadline = Date.now() + 6000;
  let calls = [];
  while (Date.now() < deadline) {
    if (fs.existsSync(rpcLog)) {
      calls = fs.readFileSync(rpcLog, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line).method);
      if (calls.includes("session/prompt")) break;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const loadIndexes = calls.map((method, index) => (method === "session/load" ? index : -1)).filter((index) => index >= 0);
  assert.equal(loadIndexes.length, 2, `session/load must be retried after authenticate; saw ${calls.join(",")}`);
  assert.equal(calls[loadIndexes[0] + 1], "authenticate", "authenticate must sit between the failed load and its retry");
  assert.equal(calls.filter((method) => method === "authenticate").length, 1);
  assert.equal(calls.includes("session/new"), false, `must not blank the saved thread through session/new: ${calls.join(",")}`);
  assert.equal(calls.at(-1), "session/prompt");
});
