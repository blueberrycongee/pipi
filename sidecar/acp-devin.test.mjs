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
  const env = { ...process.env, PIPI_HOME: path.join(home, "pipi"), PI_CODING_AGENT_DIR: path.join(home, "agent"), FAKE_DEVIN_ACP_LOG: path.join(home, "fake.jsonl"), ...extraEnv };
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

test("failed set_model and set_thinking_level roll back currentModel and thinkingLevel so subsequent calls stay on the healthy model", async (t) => {
  const fusionId = "fusion-claude-opus-5-5-medium-sidekick-swe-2-high";
  const bridge = startBridge(t, {
    FAKE_DEVIN_DEFAULT_MODEL: "swe-2-1-medium",
    FAKE_DEVIN_REJECT_MODEL: fusionId,
    FAKE_DEVIN_REJECT_EFFORT: "xhigh",
  });
  await bridge.ok({ type: "get_available_models" });
  await bridge.ok({ type: "set_thinking_level", level: "high" });
  let state = await bridge.ok({ type: "get_state" });
  assert.equal(state.model.id, "swe-2-1-medium");
  assert.equal(state.thinkingLevel, "high");

  // Switching to Fusion fails at AssignModel; currentModel & thinkingLevel must roll back.
  const failedModel = await bridge.send({ type: "set_model", provider: "devin", modelId: fusionId });
  assert.equal(failedModel.success, false);
  assert.match(failedModel.error, /Could not determine pairing/);

  state = await bridge.ok({ type: "get_state" });
  assert.equal(state.model.id, "swe-2-1-medium", "currentModel must roll back to the previous working model");
  assert.equal(state.thinkingLevel, "high", "thinkingLevel must remain unchanged after failed set_model");

  // A rejected set_thinking_level must also roll back cleanly.
  const failedEffort = await bridge.send({ type: "set_thinking_level", level: "xhigh" });
  assert.equal(failedEffort.success, false);
  assert.match(failedEffort.error, /Rejected thinking level/);
  state = await bridge.ok({ type: "get_state" });
  assert.equal(state.thinkingLevel, "high", "thinkingLevel must roll back after failed set_thinking_level");

  // Adjusting thinking level and sending a prompt afterwards continue using the original healthy model.
  await bridge.ok({ type: "set_thinking_level", level: "max" });
  state = await bridge.ok({ type: "get_state" });
  assert.equal(state.model.id, "swe-2-1-medium");
  assert.equal(state.thinkingLevel, "max");

  await bridge.ok({ type: "prompt", message: "verify healthy model" });
  const deadline = Date.now() + 5000;
  let echoed;
  while (Date.now() < deadline) {
    const update = bridge.records.find(
      (r) => r.type === "message_update" && r.assistantMessageEvent?.type === "text_delta" && r.assistantMessageEvent.delta?.includes("verify healthy model"),
    );
    if (update) {
      echoed = JSON.parse(update.assistantMessageEvent.delta);
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(echoed, "prompt succeeded on the original healthy model");
  assert.equal(echoed.model, "swe-2-1-medium", "prompt must run on the rolled-back healthy model, never the failed Fusion model");
  assert.equal(echoed.effort, "max");
});

test("partial set_model failure (model succeeds, effort rejected) compensates back to previous model, effort, and speed config", async (t) => {
  const bridge = startBridge(t, {
    FAKE_DEVIN_DEFAULT_MODEL: "gpt-6-sol-medium",
    FAKE_DEVIN_REJECT_EFFORT: "xhigh",
  });
  await bridge.ok({ type: "get_available_models" });
  await bridge.ok({ type: "set_thinking_level", level: "high" });
  await bridge.ok({ type: "set_model_config", configId: "speed", value: "fast" });
  let state = await bridge.ok({ type: "get_state" });
  assert.equal(state.model.id, "gpt-6-sol-medium");
  assert.equal(state.thinkingLevel, "high");
  assert.equal(state.modelConfigs.find((c) => c.id === "speed")?.currentValue, "fast");
  const beforeModelsChanged = bridge.records.filter((r) => r.type === "models_changed").length;

  // Switching to claude-fable-5-2 with alias effort `xhigh` succeeds on model switch (resetting speed to standard),
  // then fails on thought_level=xhigh. Compensating rollback must restore model, effort, AND speed=fast!
  const res = await bridge.send({ type: "set_model", provider: "devin", modelId: "claude-fable-5-2-xhigh" });
  assert.equal(res.success, false);
  assert.match(res.error, /Rejected thinking level xhigh/);

  state = await bridge.ok({ type: "get_state" });
  assert.equal(state.model.id, "gpt-6-sol-medium", "compensating rollback restores previous model");
  assert.equal(state.thinkingLevel, "high", "compensating rollback restores previous thinking level");
  assert.equal(state.modelConfigs.find((c) => c.id === "speed")?.currentValue, "fast", "compensating rollback restores speed=fast");
  const afterModelsChanged = bridge.records.filter((r) => r.type === "models_changed").length;
  assert.ok(afterModelsChanged - beforeModelsChanged <= 1, "intermediate switched model must not leak extra models_changed broadcasts");

  await bridge.ok({ type: "prompt", message: "confirm compensated server model" });
  const deadline = Date.now() + 5000;
  let echoed;
  while (Date.now() < deadline) {
    const update = bridge.records.find(
      (r) => r.type === "message_update" && r.assistantMessageEvent?.type === "text_delta" && r.assistantMessageEvent.delta?.includes("confirm compensated server model"),
    );
    if (update) {
      echoed = JSON.parse(update.assistantMessageEvent.delta);
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(echoed?.model, "gpt-6-sol-medium", "remote engine itself rolled back to gpt-6-sol-medium");
  assert.equal(echoed?.effort, "high");
  assert.equal(echoed?.speed, "fast", "remote engine itself restored speed=fast");
});

test("partial set_model rollback failure reports truthfully and keeps local state synced to live engine model", async (t) => {
  const bridge = startBridge(t, {
    FAKE_DEVIN_DEFAULT_MODEL: "swe-2-1-medium",
    // Reject switching BACK to swe-2-1-medium during compensation, and reject effort xhigh.
    FAKE_DEVIN_REJECT_MODEL: "swe-2-1-medium",
    FAKE_DEVIN_REJECT_EFFORT: "xhigh",
  });
  await bridge.ok({ type: "get_available_models" });
  const res = await bridge.send({ type: "set_model", provider: "devin", modelId: "gpt-6-sol-xhigh" });
  assert.equal(res.success, false);
  assert.match(res.error, /model rollback failed; engine remains on gpt-6-sol-medium/);
  const state = await bridge.ok({ type: "get_state" });
  assert.equal(state.model.id, "gpt-6-sol-medium", "local state must truthfully match the live engine model when rollback fails");
});

test("concurrent failing set_model calls serialize cleanly and switch_session guards stale commits/rollbacks", async (t) => {
  const fusionId = "fusion-claude-opus-5-5-medium-sidekick-swe-2-high";
  const bridge = startBridge(t, {
    FAKE_DEVIN_DEFAULT_MODEL: "swe-2-1-medium",
    FAKE_DEVIN_REJECT_MODEL: `${fusionId},claude-fable-5-2-medium`,
    FAKE_DEVIN_MODEL_DELAY_MS: "60",
  });
  await bridge.ok({ type: "get_available_models" });

  // Concurrent failing set_model(B) + set_model(C): both reject and leave model A intact.
  const [resB, resC] = await Promise.all([
    bridge.send({ type: "set_model", provider: "devin", modelId: fusionId }),
    bridge.send({ type: "set_model", provider: "devin", modelId: "claude-fable-5-2-medium" }),
  ]);
  assert.equal(resB.success, false);
  assert.equal(resC.success, false);
  assert.equal((await bridge.ok({ type: "get_state" })).model.id, "swe-2-1-medium");

  // Switching session while BOTH an in-flight set_model AND a queued backlog set_model
  // exist must reject both stale calls without polluting the newly switched session.
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-devin-epoch-"));
  t.after(() => fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const otherSession = path.join(work, "other.pipi-agent.jsonl");
  fs.writeFileSync(
    otherSession,
    `${JSON.stringify({ type: "pipi_external_session", version: 2, id: "other", driver: "acp", agentId: "devin", cwd: work, model: { provider: "devin", id: "gemini-4-carbon-medium" } })}\n`,
  );
  const inFlight = bridge.send({ type: "set_model", provider: "devin", modelId: "gpt-6-sol-medium" });
  const queuedBacklog = bridge.send({ type: "set_model", provider: "devin", modelId: "adaptive" });
  await new Promise((resolve) => setTimeout(resolve, 15));
  await bridge.ok({ type: "switch_session", sessionPath: otherSession });
  const [staleRes, backlogRes] = await Promise.all([inFlight, queuedBacklog]);
  assert.equal(staleRes.success, false, "in-flight set_model across switch_session must reject instead of committing");
  assert.equal(backlogRes.success, false, "queued backlog set_model enqueued before switch_session must reject on dequeue");
  assert.equal((await bridge.ok({ type: "get_state" })).model.id, "gemini-4-carbon-medium", "new session keeps its own model untouched");
});

test("cold-restored bad model never deadlocks explicit set_model or catalog recovery", async (t) => {
  const fusionId = "fusion-claude-opus-5-5-medium-sidekick-swe-2-high";
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-devin-bad-restore-"));
  t.after(() => fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const badSession = path.join(work, "bad-fusion.pipi-agent.jsonl");
  fs.writeFileSync(
    badSession,
    `${JSON.stringify({ type: "pipi_external_session", version: 2, id: "bad", driver: "acp", agentId: "devin", cwd: work, model: { provider: "devin", id: fusionId } })}\n`,
  );

  // Path 1: Cold-restored broken Fusion model -> user immediately switches to healthy GPT-6 Sol.
  {
    const bridge = startBridge(t, {
      FAKE_DEVIN_DEFAULT_MODEL: "swe-2-1-medium",
      FAKE_DEVIN_REJECT_MODEL: fusionId,
    });
    await bridge.ok({ type: "switch_session", sessionPath: badSession });
    const chosen = await bridge.ok({ type: "set_model", provider: "devin", modelId: "gpt-6-sol-medium" });
    assert.equal(chosen.id, "gpt-6-sol-medium", "explicit set_model must succeed even when the restored model is rejected");
    assert.equal((await bridge.ok({ type: "get_state" })).model.id, "gpt-6-sol-medium");
  }

  // Path 2: Cold-restored broken Fusion model -> catalog load self-heals to engine's confirmed default.
  {
    const bridge = startBridge(t, {
      FAKE_DEVIN_DEFAULT_MODEL: "swe-2-1-medium",
      FAKE_DEVIN_REJECT_MODEL: fusionId,
    });
    await bridge.ok({ type: "switch_session", sessionPath: badSession });
    const { models } = await bridge.ok({ type: "get_available_models" });
    assert.ok(models.length > 0);
    assert.equal((await bridge.ok({ type: "get_state" })).model.id, "swe-2-1-medium", "self-heals to engine default model");
  }
});
