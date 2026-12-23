// Three-layer ACP protocol model-readiness state machine tests:
// - Layer 1: bounded event-driven readiness gate waiting for async `config_option_update`
//            before model/effort binding and `session/prompt` (zero wait for model-less peers).
// - Layer 2: advertised-whitelist validation & self-healing for empty/retired server model keys
//            on both `configOptions` and ACP spec `models` channels.
// - Layer 3: state-driven 1-shot cold-first-turn safety net plus bounded hot-session
//            pre-execution executor recovery, with strict negative guards.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE = path.join(__dirname, "external-agent.mjs");

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

/**
 * Writes a configurable mock ACP peer into `dir/mock-acp.mjs`.
 * Every inbound RPC and outbound `config_option_update` is logged to `MOCK_TRACE`.
 */
function writeMockAcpPeer(dir) {
  const peerPath = path.join(dir, "mock-acp.mjs");
  const source = `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";

const cfg = JSON.parse(process.env.MOCK_ACP_CFG || "{}");
const tracePath = process.env.MOCK_TRACE;
const sharedStatePath = process.env.MOCK_STATE;
const sharedStateEnabled = cfg.sharedState === true && sharedStatePath;
const sharedState = sharedStateEnabled && fs.existsSync(sharedStatePath) ? JSON.parse(fs.readFileSync(sharedStatePath, "utf8")) : undefined;
const log = (entry) => {
  if (!tracePath) return;
  fs.appendFileSync(tracePath, JSON.stringify({ t: Date.now(), ...entry }) + "\\n");
};
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
const replyErr = (id, code, message) => send({ jsonrpc: "2.0", id, error: { code, message } });
const sendText = (sessionId, text) => send({
  jsonrpc: "2.0",
  method: "session/update",
  params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } },
});

const state = {
  sessionId: sharedState?.sessionId || cfg.sessionId || "mock-sess-1",
  model: sharedState?.model ?? cfg.initialModel ?? "",
  effort: sharedState?.effort ?? cfg.initialEffort ?? "medium",
  promptCount: Number(sharedState?.promptCount || 0),
  modelsPushed: sharedState?.modelsPushed === true,
  advertisedModels: Array.isArray(sharedState?.advertisedModels) ? [...sharedState.advertisedModels] : Array.isArray(cfg.models) ? [...cfg.models] : [],
  executorTextFailed: sharedState?.executorTextFailed === true,
  generation: Number(sharedState?.generation ?? -1) + 1,
};
if (state.generation > 0 && Array.isArray(cfg.reconnectModels)) {
  state.advertisedModels = [...cfg.reconnectModels];
  state.modelsPushed = true;
}
const saveSharedState = () => {
  if (!sharedStateEnabled) return;
  fs.writeFileSync(sharedStatePath, JSON.stringify({
    sessionId: state.sessionId,
    model: state.model,
    effort: state.effort,
    promptCount: state.promptCount,
    modelsPushed: state.modelsPushed,
    advertisedModels: state.advertisedModels,
    executorTextFailed: state.executorTextFailed,
    generation: state.generation,
  }));
};
saveSharedState();

function configuredModels() {
  return state.advertisedModels.length > 0 ? state.advertisedModels : cfg.delayedModels || cfg.models || [];
}

function makeConfigOptions(modelList = configuredModels(), currentValue = state.model) {
  const opts = [];
  if (modelList.length > 0 || cfg.includeEmptyModelOption) {
    opts.push({
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue,
      options: modelList.map((m) => (typeof m === "string" ? { value: m, name: m } : m)),
    });
  }
  if (Array.isArray(cfg.efforts) && cfg.efforts.length > 0) {
    opts.push({
      id: "reasoning_effort",
      name: "Reasoning Effort",
      category: "thought_level",
      type: "select",
      currentValue: state.effort,
      options: cfg.efforts.map((e) => ({ value: e, name: e })),
    });
  }
  return opts;
}

function scheduleDelayedConfigUpdate(sessionId, delayMs, list, currentValue) {
  setTimeout(() => {
    state.modelsPushed = true;
    state.advertisedModels = [...list];
    const configOptions = makeConfigOptions(list, currentValue ?? state.model);
    log({ event: "config_option_update", sessionId, count: list.length });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId, update: { sessionUpdate: "config_option_update", configOptions } },
    });
  }, delayMs);
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (typeof msg.method !== "string") return;
  log({ method: msg.method, params: msg.params });

  if (msg.method === "initialize") {
    reply(msg.id, {
      protocolVersion: cfg.protocolVersion ?? 2,
      agentCapabilities: cfg.agentCapabilities ?? {
        loadSession: true,
        promptCapabilities: { image: true },
        sessionCapabilities: { load: {}, list: {} },
      },
      agentInfo: cfg.agentInfo ?? { name: "Antigravity ACP Server", title: "Mock Agy", version: "1.6.0" },
    });
    return;
  }

  if (msg.method === "session/new" || msg.method === "session/load" || msg.method === "session/resume") {
    const attach = msg.method !== "session/new";
    if (attach && cfg.failReconnect) {
      replyErr(msg.id, -32603, cfg.failReconnectMessage || "session is not resumable");
      return;
    }
    if (attach && cfg.requireSameThread && msg.params?.sessionId !== state.sessionId) {
      replyErr(msg.id, -32602, "unknown session thread");
      return;
    }
    const sid = msg.params?.sessionId || state.sessionId;
    state.sessionId = sid;
    saveSharedState();
    const result = { sessionId: sid };
    if (attach && cfg.omitAttachSessionId) delete result.sessionId;
    const initialModels = configuredModels();
    if (cfg.initialConfigOptions !== undefined) {
      result.configOptions = cfg.initialConfigOptions;
    } else if (initialModels.length > 0 && !cfg.delayedModels) {
      result.configOptions = makeConfigOptions(initialModels, state.model);
      state.modelsPushed = true;
      saveSharedState();
    }
    if (cfg.specModels) {
      result.models = cfg.specModels;
      state.modelsPushed = true;
    }
    reply(msg.id, result);

    if (cfg.exitAfterNegotiateMs > 0) {
      setTimeout(() => {
        process.stderr.write("peer crashed before models ready\\n");
        process.exit(1);
      }, cfg.exitAfterNegotiateMs);
      return;
    }
    if (Array.isArray(cfg.delayedModels) && cfg.delayedModels.length > 0 && cfg.delayConfigUpdateMs >= 0) {
      scheduleDelayedConfigUpdate(sid, cfg.delayConfigUpdateMs, cfg.delayedModels, cfg.delayedCurrentValue ?? state.model);
    }
    return;
  }

  if (msg.method === "session/set_config_option") {
    const { configId, value } = msg.params || {};
    const activeList = configuredModels();
    const validModels = activeList.map((m) => (typeof m === "string" ? m : m.value));
    if (configId === "model") {
      if (!validModels.includes(value)) {
        replyErr(msg.id, -32602, "unknown model option: " + value);
        return;
      }
      state.model = value;
      if (cfg.resetEffortOnModelSet) state.effort = cfg.resetEffortTo ?? cfg.initialEffort ?? "medium";
    } else if (configId === "reasoning_effort") {
      state.effort = value;
    }
    saveSharedState();
    const respond = () => {
      if (cfg.omitConfigOptionsOnSet) reply(msg.id, {});
      else reply(msg.id, { configOptions: makeConfigOptions(activeList, state.model) });
    };
    if (Number(cfg.delaySetConfigMs) > 0) setTimeout(respond, Number(cfg.delaySetConfigMs));
    else respond();
    return;
  }

  if (msg.method === "session/set_model") {
    state.model = msg.params?.modelId || "";
    reply(msg.id, {});
    return;
  }

  if (msg.method === "session/prompt") {
    state.promptCount++;
    saveSharedState();
    const sid = msg.params?.sessionId || state.sessionId;
    const turn = state.promptCount;
    const promptText = (Array.isArray(msg.params?.prompt) ? msg.params.prompt : []).map((b) => b?.type === "text" ? b.text || "" : "").join("\\n");
    const hasImages = Array.isArray(msg.params?.prompt) && msg.params.prompt.some((b) => b?.type === "image");
    log({ event: "prompt_exec", turn, model: state.model, effort: state.effort, hasImages });

    const activeList = configuredModels().length > 0 ? configuredModels() : (cfg.specModels?.availableModels || []).map((m) => m.modelId);
    const validModels = activeList.map((m) =>
      typeof m === "string" ? m : m.value,
    );

    if (cfg.requireValidModel && (!state.model || !validModels.includes(state.model))) {
      sendText(sid, "⚠ failed to construct executor: invalid or missing model (" + state.model + ")");
      reply(msg.id, { stopReason: "end_turn" });
      if (cfg.pushModelsAfterFirstFailMs >= 0 && !state.modelsPushed && Array.isArray(cfg.postFailModels)) {
        scheduleDelayedConfigUpdate(sid, cfg.pushModelsAfterFirstFailMs, cfg.postFailModels, "");
      }
      return;
    }

    if (cfg.alwaysFailWarning) {
      sendText(sid, cfg.alwaysFailWarning);
      reply(msg.id, cfg.failUsage ? { stopReason: "end_turn", usage: cfg.failUsage } : { stopReason: "end_turn" });
      if (cfg.pushModelsAfterFirstFailMs >= 0 && Array.isArray(cfg.postFailModels) && turn === 1) {
        scheduleDelayedConfigUpdate(sid, cfg.pushModelsAfterFirstFailMs, cfg.postFailModels, state.model);
      }
      return;
    }

    if (cfg.failTurnNumber === turn) {
      sendText(sid, cfg.failTurnWarning || "⚠ transient failure on turn " + turn);
      reply(msg.id, cfg.failTurnUsage ? { stopReason: "end_turn", usage: cfg.failTurnUsage } : { stopReason: "end_turn" });
      if (cfg.pushModelsAfterFailTurnMs >= 0 && Array.isArray(cfg.postFailModels)) {
        scheduleDelayedConfigUpdate(sid, cfg.pushModelsAfterFailTurnMs, cfg.postFailModels, state.model);
      }
      return;
    }

    if (typeof cfg.replyWhenIncludes === "string" && promptText.includes(cfg.replyWhenIncludes)) {
      const chunks = Array.isArray(cfg.replyChunks) ? cfg.replyChunks : [cfg.replyText || "OK"];
      for (const text of chunks) sendText(sid, text);
      reply(msg.id, { stopReason: "end_turn", usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 } });
      return;
    }

    const executorTurnHit = (Array.isArray(cfg.executorFailTurns) && cfg.executorFailTurns.includes(turn)) || (Number(cfg.executorFailFromTurn) > 0 && turn >= Number(cfg.executorFailFromTurn));
    const executorTextHit = typeof cfg.executorFailWhenIncludes === "string" && promptText.includes(cfg.executorFailWhenIncludes);
    const executorAlwaysTextHit = typeof cfg.executorFailAlwaysWhenIncludes === "string" && promptText.includes(cfg.executorFailAlwaysWhenIncludes);
    const executorHit = executorTurnHit || executorAlwaysTextHit || (executorTextHit && (!cfg.executorFailOnce || !state.executorTextFailed));
    if (executorHit) {
      if (executorTextHit) {
        state.executorTextFailed = true;
        saveSharedState();
      }
      if (Array.isArray(cfg.degradedModelsOnExecutorFailure)) {
        state.advertisedModels = [...cfg.degradedModelsOnExecutorFailure];
        saveSharedState();
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: sid, update: { sessionUpdate: "config_option_update", configOptions: makeConfigOptions(state.advertisedModels, state.advertisedModels[0] || "") } },
        });
        if (Number(cfg.restoreModelsAfterExecutorFailureMs) >= 0 && Array.isArray(cfg.restoreModelsOnExecutorFailure)) {
          scheduleDelayedConfigUpdate(sid, Number(cfg.restoreModelsAfterExecutorFailureMs), cfg.restoreModelsOnExecutorFailure, state.model);
        }
      }
      if (cfg.executorFailProtocol) {
        replyErr(msg.id, -32603, cfg.executorFailProtocolMessage || "failed to construct executor: unknown model key MODEL_PLACEHOLDER_M532: model not found");
        return;
      }
      if (cfg.executorFailLeadingText) sendText(sid, cfg.executorFailLeadingText);
      if (cfg.executorFailAfterTool) {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "executor-side-effect",
              title: "Run command",
              kind: "execute",
              status: "completed",
              content: [{ type: "text", text: "side effect completed" }],
            },
          },
        });
      }
      const warningChunks = Array.isArray(cfg.executorFailWarningChunks)
        ? cfg.executorFailWarningChunks
        : [cfg.executorFailWarning || "⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M532: model not found"];
      for (const text of warningChunks) sendText(sid, text);
      reply(msg.id, cfg.executorFailUsage ? { stopReason: "end_turn", usage: cfg.executorFailUsage } : { stopReason: "end_turn" });
      return;
    }

    const answer = "OK model=" + state.model + " effort=" + state.effort + " images=" + (hasImages ? "1" : "0");
    sendText(sid, answer);
    reply(msg.id, { stopReason: "end_turn", usage: { inputTokens: 120, outputTokens: 25, totalTokens: 145 } });
    return;
  }

  if (msg.method === "session/cancel") {
    return;
  }

  replyErr(msg.id, -32601, "Method not found: " + msg.method);
});
`;
  fs.writeFileSync(peerPath, source, { mode: 0o755 });
  return peerPath;
}

function startBridge(t, { mockCfg, agentId = "antigravity", extraConfig = {}, extraEnv = {} }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-acp-ready-"));
  const peerPath = writeMockAcpPeer(home);
  const tracePath = path.join(home, "trace.jsonl");
  const config = {
    cwd: home,
    agentId,
    driver: "acp",
    runtimeMode: "full-access",
    customAgent: { id: agentId, name: "Mock ACP", command: process.execPath, args: [peerPath] },
    ...extraConfig,
  };
  const env = {
    ...process.env,
    PIPI_HOME: path.join(home, "pipi"),
    PI_CODING_AGENT_DIR: path.join(home, "agent"),
    MOCK_ACP_CFG: JSON.stringify(mockCfg),
    MOCK_TRACE: tracePath,
    MOCK_STATE: path.join(home, "mock-state.json"),
    ...extraEnv,
  };
  delete env.PI_CODING_AGENT_SESSION_DIR;

  const child = spawn(process.execPath, [BRIDGE, JSON.stringify(config)], {
    cwd: home,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (c) => {
    stderr += c;
  });

  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill();
      await exited;
    }
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const records = [];
  const waits = new Map();
  let watchers = [];
  let buffer = "";
  let seq = 0;

  child.stdout.setEncoding("utf8");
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
      if (record.type === "response" && waits.has(record.id)) {
        waits.get(record.id)(record);
        waits.delete(record.id);
        continue;
      }
      records.push(record);
      watchers = watchers.filter((w) => !w());
    }
  });

  const send = (command) =>
    new Promise((resolve, reject) => {
      const id = `r${++seq}`;
      const timer = setTimeout(() => reject(new Error(`timeout waiting for response to ${command.type}; stderr=${stderr}`)), 10_000);
      waits.set(id, (rec) => {
        clearTimeout(timer);
        resolve(rec);
      });
      child.stdin.write(`${JSON.stringify({ id, ...command })}\n`);
    });

  const ok = async (command) => {
    const res = await send(command);
    assert.equal(res.success, true, res.error || `command ${command.type} failed`);
    return res.data;
  };

  const waitFor = (pred, label, ms = 10_000) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`timed out (${ms}ms) waiting for ${label}; saw=${JSON.stringify(records.map((r) => r.type))}; stderr=${stderr}`));
      }, ms);
      const check = () => {
        if (!pred()) return false;
        clearTimeout(timer);
        resolve();
        return true;
      };
      if (!check()) watchers.push(check);
    });

  const settles = (count, ms = 10_000) =>
    waitFor(() => records.filter((r) => r.type === "agent_settled").length >= count, `agent_settled #${count}`, ms);

  const readTrace = () => {
    if (!fs.existsSync(tracePath)) return [];
    return fs
      .readFileSync(tracePath, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  };

  return { home, records, send, ok, waitFor, settles, readTrace, prompt: (message, extra = {}) => send({ type: "prompt", message, ...extra }) };
}

test("Scenario A1: cold session/new waits for delayed config_option_update and binds model/effort before session/prompt", async (t) => {
  const bridge = startBridge(t, {
    mockCfg: {
      initialConfigOptions: [],
      delayedModels: ["MODEL_ALPHA", "MODEL_BETA"],
      efforts: ["low", "medium", "high"],
      delayConfigUpdateMs: 150,
      requireValidModel: true,
    },
    extraConfig: {
      initialChoice: {
        model: { provider: "antigravity", id: "MODEL_BETA" },
        thinkingLevel: "high",
      },
    },
    extraEnv: { PIPI_ACP_MODEL_READY_WAIT_MS: "3000" },
  });

  assert.equal((await bridge.prompt("hello cold world")).success, true);
  await bridge.settles(1);

  const trace = bridge.readTrace();
  const idxNew = trace.findIndex((e) => e.method === "session/new");
  const idxUpdate = trace.findIndex((e) => e.event === "config_option_update");
  const idxSetModel = trace.findIndex((e) => e.method === "session/set_config_option" && e.params?.configId === "model");
  const idxSetEffort = trace.findIndex((e) => e.method === "session/set_config_option" && e.params?.configId === "reasoning_effort");
  const idxPrompt = trace.findIndex((e) => e.method === "session/prompt");

  assert.ok(idxNew >= 0 && idxUpdate > idxNew, `expected config_option_update after session/new: ${JSON.stringify(trace)}`);
  assert.ok(idxSetModel > idxUpdate, `expected set_config_option(model) after config_option_update: ${JSON.stringify(trace)}`);
  assert.ok(idxSetEffort > idxSetModel, `expected set_config_option(effort) after model binding: ${JSON.stringify(trace)}`);
  assert.ok(idxPrompt > idxSetEffort, `expected session/prompt strictly after model & effort binding: ${JSON.stringify(trace)}`);
  assert.equal(trace[idxSetModel].params.value, "MODEL_BETA");
  assert.equal(trace[idxSetEffort].params.value, "high");
  assert.equal(trace.filter((e) => e.method === "session/prompt").length, 1, "first prompt succeeds on first try");

  const { messages } = await bridge.ok({ type: "get_messages" });
  const assistant = messages.find((m) => m.role === "assistant");
  assert.equal(assistant?.stopReason, "stop");
  assert.equal(assistant?.content?.[0]?.text, "OK model=MODEL_BETA effort=high images=0");
});

test("Scenario A2: cold session/load waits for delayed config_option_update, reconciles restored model, then prompts", async (t) => {
  const bridge = startBridge(t, {
    mockCfg: {
      initialConfigOptions: [],
      delayedModels: ["MODEL_ALPHA", "MODEL_BETA"],
      delayedCurrentValue: "MODEL_ALPHA",
      efforts: ["low", "medium", "high"],
      delayConfigUpdateMs: 150,
      requireValidModel: true,
    },
    extraEnv: { PIPI_ACP_MODEL_READY_WAIT_MS: "3000" },
  });

  const savedPath = path.join(bridge.home, "saved-session.pipi-agent.jsonl");
  const header = {
    type: "pipi_external_session",
    version: 2,
    id: "saved-1",
    driver: "acp",
    agentId: "antigravity",
    nativeThreadId: "resumed-thread-42",
    cwd: bridge.home,
    model: { id: "MODEL_BETA", name: "MODEL_BETA", api: "acp", provider: "antigravity" },
    thinkingLevel: "high",
  };
  fs.writeFileSync(savedPath, `${JSON.stringify(header)}\n`);

  await bridge.ok({ type: "switch_session", sessionPath: savedPath });
  assert.equal((await bridge.prompt("resume cleanly")).success, true);
  await bridge.settles(1);

  const trace = bridge.readTrace();
  const idxLoad = trace.findIndex((e) => e.method === "session/load");
  const idxUpdate = trace.findIndex((e) => e.event === "config_option_update");
  const idxSetModel = trace.findIndex((e) => e.method === "session/set_config_option" && e.params?.configId === "model");
  const idxPrompt = trace.findIndex((e) => e.method === "session/prompt");

  assert.ok(idxLoad >= 0, "should call session/load");
  assert.ok(idxUpdate > idxLoad && idxSetModel > idxUpdate && idxPrompt > idxSetModel, JSON.stringify(trace));
  assert.equal(trace[idxSetModel].params.value, "MODEL_BETA");
  assert.equal(trace.filter((e) => e.method === "session/prompt").length, 1);

  const { messages } = await bridge.ok({ type: "get_messages" });
  const assistant = messages.find((m) => m.role === "assistant");
  assert.equal(assistant?.content?.[0]?.text, "OK model=MODEL_BETA effort=high images=0");
});

test("Scenario B1: session/load with retired server model key forces rebind to valid whitelisted model", async (t) => {
  const bridge = startBridge(t, {
    mockCfg: {
      models: ["MODEL_CURRENT_1", "MODEL_CURRENT_2"],
      initialModel: "LEGACY_KEY_OLD",
      efforts: ["low", "medium", "high"],
      omitConfigOptionsOnSet: true,
      requireValidModel: true,
    },
  });

  const savedPath = path.join(bridge.home, "legacy-key.pipi-agent.jsonl");
  const header = {
    type: "pipi_external_session",
    version: 2,
    id: "legacy-1",
    driver: "acp",
    agentId: "antigravity",
    nativeThreadId: "legacy-thread-99",
    cwd: bridge.home,
    // Both saved header AND peer report the same retired key — must NOT skip self-healing!
    model: { id: "LEGACY_KEY_OLD", name: "Legacy Model", api: "acp", provider: "antigravity" },
    thinkingLevel: "high",
  };
  fs.writeFileSync(savedPath, `${JSON.stringify(header)}\n`);

  await bridge.ok({ type: "switch_session", sessionPath: savedPath });
  assert.equal((await bridge.prompt("heal retired key")).success, true);
  await bridge.settles(1);

  const trace = bridge.readTrace();
  const setModelCalls = trace.filter((e) => e.method === "session/set_config_option" && e.params?.configId === "model");
  assert.equal(setModelCalls.length, 1, `expected forced model rebind: ${JSON.stringify(trace)}`);
  assert.equal(setModelCalls[0].params.value, "MODEL_CURRENT_1");
  assert.equal(trace.filter((e) => e.method === "session/prompt").length, 1);

  const state = await bridge.ok({ type: "get_state" });
  assert.equal(state.model.id, "MODEL_CURRENT_1");

  const { messages } = await bridge.ok({ type: "get_messages" });
  const assistant = messages.find((m) => m.role === "assistant");
  assert.equal(assistant?.content?.[0]?.text, "OK model=MODEL_CURRENT_1 effort=high images=0");
});

test("Scenario B2: blank server currentValue and retired ACP spec currentModelId both self-heal before prompt", async (t) => {
  // 1) configOptions with blank currentValue while bridge starts on "default"
  const bridge1 = startBridge(t, {
    mockCfg: {
      models: ["MODEL_VALID_A", "MODEL_VALID_B"],
      initialModel: "",
      requireValidModel: true,
    },
  });
  assert.equal((await bridge1.prompt("heal empty current")).success, true);
  await bridge1.settles(1);
  const trace1 = bridge1.readTrace();
  const setCalls1 = trace1.filter((e) => e.method === "session/set_config_option" && e.params?.configId === "model");
  assert.equal(setCalls1.length, 1);
  assert.equal(setCalls1[0].params.value, "MODEL_VALID_A");
  assert.equal((await bridge1.ok({ type: "get_messages" })).messages.find((m) => m.role === "assistant")?.content?.[0]?.text, "OK model=MODEL_VALID_A effort=medium images=0");

  // 2) ACP spec `models` channel with retired currentModelId
  const bridge2 = startBridge(t, {
    mockCfg: {
      initialModel: "RETIRED_SPEC_KEY",
      specModels: {
        currentModelId: "RETIRED_SPEC_KEY",
        availableModels: [{ modelId: "LIVE_SPEC_MODEL", name: "Live Spec Model" }],
      },
      requireValidModel: true,
    },
  });
  assert.equal((await bridge2.prompt("heal spec model")).success, true);
  await bridge2.settles(1);
  const trace2 = bridge2.readTrace();
  const setSpecCalls = trace2.filter((e) => e.method === "session/set_model");
  assert.equal(setSpecCalls.length, 1);
  assert.equal(setSpecCalls[0].params.modelId, "LIVE_SPEC_MODEL");
  assert.equal((await bridge2.ok({ type: "get_messages" })).messages.find((m) => m.role === "assistant")?.content?.[0]?.text, "OK model=LIVE_SPEC_MODEL effort=medium images=0");
});

test("Scenario C: simple custom ACP engine without model catalog sends prompt immediately with zero extra wait", async (t) => {
  const bridge = startBridge(t, {
    agentId: "custom-minimal",
    mockCfg: {
      agentInfo: { name: "MinimalCustomACP", title: "Minimal", version: "0.1.0" },
      agentCapabilities: { loadSession: false, sessionCapabilities: {} },
      models: [],
      requireValidModel: false,
    },
    extraEnv: { PIPI_ACP_MODEL_READY_WAIT_MS: "4000" },
  });

  const startedAt = Date.now();
  assert.equal((await bridge.prompt("instant ping")).success, true);
  await bridge.settles(1);
  const elapsedMs = Date.now() - startedAt;

  assert.ok(elapsedMs < 1200, `expected zero model-readiness wait for minimal custom engine, took ${elapsedMs}ms`);
  const { messages } = await bridge.ok({ type: "get_messages" });
  assert.equal(messages.find((m) => m.role === "assistant")?.content?.[0]?.text, "OK model= effort=medium images=0");
});

test("Scenario D1: state-driven cold-first-turn safety net retries once silently with images preserved and zero dirty bubbles", async (t) => {
  const bridge = startBridge(t, {
    mockCfg: {
      initialConfigOptions: [],
      postFailModels: ["MODEL_LATE_LIVE"],
      pushModelsAfterFirstFailMs: 80,
      requireValidModel: true,
    },
    extraEnv: {
      // Force Layer 1 gate to time out before the peer pushes models after the cold fail.
      PIPI_ACP_MODEL_READY_WAIT_MS: "40",
      PIPI_ACP_COLD_RETRY_WAIT_MS: "1500",
    },
  });

  const img = { type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" };
  assert.equal((await bridge.prompt("analyze this screenshot", { images: [img] })).success, true);
  await bridge.settles(1);

  const trace = bridge.readTrace();
  const promptExecs = trace.filter((e) => e.event === "prompt_exec");
  assert.equal(promptExecs.length, 2, `expected 1 initial attempt + 1 silent retry: ${JSON.stringify(trace)}`);
  assert.equal(promptExecs[0].hasImages, true);
  assert.equal(promptExecs[1].hasImages, true, "retry must preserve original images");
  assert.equal(promptExecs[1].model, "MODEL_LATE_LIVE");

  // Live stdout stream must NEVER have emitted the discarded cold warning text.
  const allStreamedText = bridge.records
    .filter((r) => r.type === "message_update" && r.assistantMessageEvent?.type === "text_delta")
    .map((r) => r.assistantMessageEvent.delta)
    .join("");
  assert.equal(allStreamedText, "OK model=MODEL_LATE_LIVE effort=medium images=1");
  assert.equal(allStreamedText.includes("⚠"), false);

  // In-memory messages AND persisted `.jsonl` must contain zero dirty bubbles.
  const { messages } = await bridge.ok({ type: "get_messages" });
  const assistants = messages.filter((m) => m.role === "assistant");
  assert.equal(assistants.length, 1);
  assert.equal(assistants[0].content.map((b) => b.text).join(""), "OK model=MODEL_LATE_LIVE effort=medium images=1");

  const flushed = await bridge.ok({ type: "flush" });
  assert.ok(flushed.file && fs.existsSync(flushed.file), "session file should be persisted");
  const diskText = fs.readFileSync(flushed.file, "utf8");
  assert.equal(diskText.includes("failed to construct executor"), false, "persisted .jsonl must contain zero dirty error bubbles");
});

test("Scenario D2: safety net never retries genuine errors, token-consuming turns, non-first turns, or past 1 retry", async (t) => {
  // 1) Real warning error on turn 0 when models are already ready & synced (e.g. 429 quota) -> NO retry
  const bQuota = startBridge(t, {
    mockCfg: {
      models: ["MODEL_OK"],
      initialModel: "MODEL_OK",
      alwaysFailWarning: "⚠ 429 rate limit exceeded",
    },
    extraEnv: { PIPI_ACP_COLD_RETRY_WAIT_MS: "150" },
  });
  assert.equal((await bQuota.prompt("quota test")).success, true);
  await bQuota.settles(1);
  assert.equal(bQuota.readTrace().filter((e) => e.method === "session/prompt").length, 1, "genuine error must not retry");
  assert.equal(
    (await bQuota.ok({ type: "get_messages" })).messages.find((m) => m.role === "assistant")?.content?.[0]?.text,
    "⚠ 429 rate limit exceeded",
  );

  // 2) Turn 0 that consumed tokens (totalTokens > 0) even if a config_option_update arrives -> NO retry
  const bTokens = startBridge(t, {
    mockCfg: {
      models: ["MODEL_OK"],
      initialModel: "MODEL_OK",
      alwaysFailWarning: "⚠ partial warning after real work",
      failUsage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 },
      postFailModels: ["MODEL_OK", "MODEL_NEW"],
      pushModelsAfterFirstFailMs: 20,
    },
    extraEnv: { PIPI_ACP_COLD_RETRY_WAIT_MS: "200" },
  });
  assert.equal((await bTokens.prompt("token work")).success, true);
  await bTokens.settles(1);
  assert.equal(bTokens.readTrace().filter((e) => e.method === "session/prompt").length, 1, "token-consuming turn must not retry");

  // 3) Non-first turn (turn #2) returning 0-token warning + config_option_update -> NO retry
  const bSecond = startBridge(t, {
    mockCfg: {
      models: ["MODEL_OK"],
      initialModel: "MODEL_OK",
      failTurnNumber: 2,
      failTurnWarning: "⚠ second turn failure",
      postFailModels: ["MODEL_OK", "MODEL_EXTRA"],
      pushModelsAfterFailTurnMs: 20,
    },
    extraEnv: { PIPI_ACP_COLD_RETRY_WAIT_MS: "200" },
  });
  assert.equal((await bSecond.prompt("turn one")).success, true);
  await bSecond.settles(1);
  assert.equal((await bSecond.prompt("turn two")).success, true);
  await bSecond.settles(2);
  assert.equal(bSecond.readTrace().filter((e) => e.method === "session/prompt").length, 2, "turn #2 must not trigger cold-first-turn retry");

  // 4) Retry attempt 1 also fails -> hard cap at 2 prompt calls total, error surfaced faithfully
  const bCap = startBridge(t, {
    mockCfg: {
      initialConfigOptions: [],
      alwaysFailWarning: "⚠ persistent failure after rebind",
      postFailModels: ["MODEL_LATE"],
      pushModelsAfterFirstFailMs: 30,
    },
    extraEnv: {
      PIPI_ACP_MODEL_READY_WAIT_MS: "30",
      PIPI_ACP_COLD_RETRY_WAIT_MS: "500",
    },
  });
  assert.equal((await bCap.prompt("hard cap")).success, true);
  await bCap.settles(1);
  assert.equal(bCap.readTrace().filter((e) => e.method === "session/prompt").length, 2, "must cap retries at 1");
  assert.equal(
    (await bCap.ok({ type: "get_messages" })).messages.find((m) => m.role === "assistant")?.content?.[0]?.text,
    "⚠ persistent failure after rebind",
  );
});

const EXECUTOR_FAILURE_MESSAGE = "当前模型未能正常执行，本次回复未成功生成。请检查网络连接，刷新模型列表后重试。";

function assistantEnds(bridge) {
  return bridge.records.filter((r) => r.type === "message_end" && r.message?.role === "assistant").map((r) => r.message);
}

test("Scenario F1: hot-session pre-execution executor failure rebinds the original model and effort, then retries once", async (t) => {
  const bridge = startBridge(t, {
    mockCfg: {
      models: ["MODEL_ALPHA", "MODEL_BETA"],
      initialModel: "MODEL_ALPHA",
      efforts: ["low", "medium", "high"],
      initialEffort: "medium",
      resetEffortOnModelSet: true,
      omitConfigOptionsOnSet: true,
      executorFailTurns: [2],
      executorFailWarningChunks: [
        "\n⚠ ",
        "failed to construct executor: ",
        "unknown model key MODEL_PLACEHOLDER_M532: model not found",
        "\nError ID: mock-error-id",
      ],
    },
    extraConfig: {
      initialChoice: {
        model: { provider: "antigravity", id: "MODEL_ALPHA" },
        thinkingLevel: "high",
      },
    },
  });

  assert.equal((await bridge.prompt("warm the session")).success, true);
  await bridge.settles(1);
  assert.equal((await bridge.prompt("hot executor recovery")).success, true);
  await bridge.settles(2);

  const trace = bridge.readTrace();
  const promptExecs = trace.filter((e) => e.event === "prompt_exec");
  assert.equal(promptExecs.length, 3, `expected warm success + failed hot attempt + one retry: ${JSON.stringify(trace)}`);
  assert.deepEqual(promptExecs.map((e) => e.model), ["MODEL_ALPHA", "MODEL_ALPHA", "MODEL_ALPHA"]);
  assert.deepEqual(promptExecs.map((e) => e.effort), ["high", "high", "high"]);
  const modelSets = trace.filter((e) => e.method === "session/set_config_option" && e.params?.configId === "model");
  assert.equal(modelSets.length, 1, "only the forced original-model rebind should run");
  assert.equal(modelSets[0].params.value, "MODEL_ALPHA");
  assert.equal(modelSets.some((e) => e.params.value === "MODEL_BETA"), false, "recovery must never fall back to another model");
  const effortSets = trace.filter((e) => e.method === "session/set_config_option" && e.params?.configId === "reasoning_effort");
  assert.equal(effortSets.at(-1)?.params.value, "high", "original thinking level must be restored after the forced rebind");

  const streamed = bridge.records
    .filter((r) => r.type === "message_update" && r.assistantMessageEvent?.type === "text_delta")
    .map((r) => r.assistantMessageEvent.delta)
    .join("");
  assert.equal(streamed.includes("⚠"), false, "not even the warning sigil may leak from a sharded control-plane banner");
  assert.equal(streamed.includes("failed to construct executor"), false);
  assert.equal(streamed.includes("unknown model key"), false);
  assert.equal(streamed.includes("mock-error-id"), false);
  const { messages } = await bridge.ok({ type: "get_messages" });
  const assistants = messages.filter((m) => m.role === "assistant");
  assert.equal(assistants.length, 2);
  assert.equal(assistants.at(-1)?.stopReason, "stop");
  assert.equal(assistants.at(-1)?.content?.[0]?.text, "OK model=MODEL_ALPHA effort=high images=0");
});

test("Scenario F1b: a sharded bare pre-execution executor error is suppressed and recovered once", async (t) => {
  const bridge = startBridge(t, {
    mockCfg: {
      models: ["MODEL_ALPHA"],
      initialModel: "MODEL_ALPHA",
      executorFailTurns: [2],
      executorFailWarningChunks: [
        "failed to constru",
        "ct executor: unknown model key MODEL_PLACEHOLDER_M532: model not found",
        "\nError ID: bare-mock-error-id",
      ],
    },
  });

  assert.equal((await bridge.prompt("warm the bare-error session")).success, true);
  await bridge.settles(1);
  assert.equal((await bridge.prompt("hot bare executor recovery")).success, true);
  await bridge.settles(2);

  assert.equal(bridge.readTrace().filter((e) => e.method === "session/prompt").length, 3, "bare zero-work executor failures may retry exactly once");
  const streamed = bridge.records
    .filter((r) => r.type === "message_update" && r.assistantMessageEvent?.type === "text_delta")
    .map((r) => r.assistantMessageEvent.delta)
    .join("");
  assert.equal(streamed.includes("failed to construct executor"), false);
  assert.equal(streamed.includes("unknown model key"), false);
  assert.equal(streamed.includes("bare-mock-error-id"), false);
  const assistants = (await bridge.ok({ type: "get_messages" })).messages.filter((m) => m.role === "assistant");
  assert.equal(assistants.at(-1)?.stopReason, "stop");
  assert.equal(assistants.at(-1)?.content?.[0]?.text, "OK model=MODEL_ALPHA effort=medium images=0");
});

test("Scenario F2: hot-session executor retry failure is capped once and surfaces an honest Chinese failure", async (t) => {
  const bridge = startBridge(t, {
    mockCfg: {
      models: ["MODEL_ALPHA", "MODEL_BETA"],
      initialModel: "MODEL_ALPHA",
      efforts: ["low", "medium", "high"],
      executorFailFromTurn: 2,
    },
    extraConfig: {
      initialChoice: {
        model: { provider: "antigravity", id: "MODEL_ALPHA" },
        thinkingLevel: "high",
      },
    },
  });

  assert.equal((await bridge.prompt("warm the session")).success, true);
  await bridge.settles(1);
  assert.equal((await bridge.prompt("hot permanent executor failure")).success, true);
  await bridge.settles(2);

  const trace = bridge.readTrace();
  assert.equal(trace.filter((e) => e.method === "session/prompt").length, 3, "the hot turn may retry exactly once");
  const ends = assistantEnds(bridge);
  const failure = ends.at(-1);
  assert.equal(failure?.stopReason, "error");
  assert.equal(failure?.errorMessage, EXECUTOR_FAILURE_MESSAGE);
  const failureText = (failure?.content || []).map((b) => b.text || "").join("");
  assert.equal(failureText.includes("failed to construct executor"), false);
  assert.equal(failureText.includes("unknown model key"), false);
  const streamed = bridge.records
    .filter((r) => r.type === "message_update" && r.assistantMessageEvent?.type === "text_delta")
    .map((r) => r.assistantMessageEvent.delta)
    .join("");
  assert.equal(streamed.includes("failed to construct executor"), false);
  assert.equal(streamed.includes("unknown model key"), false);
});

test("Scenario F3: executor failure after valid output or a tool side effect is honest but never retried", async (t) => {
  const bridge = startBridge(t, {
    mockCfg: {
      models: ["MODEL_ALPHA", "MODEL_BETA"],
      initialModel: "MODEL_ALPHA",
      executorFailTurns: [2],
      executorFailLeadingText: "partial answer before failure",
      executorFailAfterTool: true,
    },
  });

  assert.equal((await bridge.prompt("warm the session")).success, true);
  await bridge.settles(1);
  assert.equal((await bridge.prompt("hot failure after work")).success, true);
  await bridge.settles(2);

  assert.equal(bridge.readTrace().filter((e) => e.method === "session/prompt").length, 2, "a turn with execution side effects must not be retried");
  const failure = assistantEnds(bridge).at(-1);
  assert.equal(failure?.stopReason, "error");
  assert.equal(failure?.errorMessage, EXECUTOR_FAILURE_MESSAGE);
  assert.equal((failure?.content || []).some((b) => b.type === "toolCall"), true, "the completed side effect stays visible in the failed turn");
  const failureText = (failure?.content || []).map((b) => b.text || "").join("");
  assert.equal(failureText.includes("partial answer before failure"), true, "valid output already produced remains visible");
  assert.equal(failureText.includes("unknown model key"), false);

  const textOnly = startBridge(t, {
    mockCfg: {
      models: ["MODEL_ALPHA"],
      initialModel: "MODEL_ALPHA",
      executorFailTurns: [2],
      executorFailLeadingText: "⚠ partial warning before failure",
      executorFailWarningChunks: [
        "⚠ ",
        "error while constructing: failed ",
        "to construct executor: unknown model key MODEL_PLACEHOLDER_M532: model not found",
        "\nError ID: sharded-after-output",
      ],
    },
  });
  assert.equal((await textOnly.prompt("warm the text session")).success, true);
  await textOnly.settles(1);
  assert.equal((await textOnly.prompt("hot failure after valid text")).success, true);
  await textOnly.settles(2);
  assert.equal(textOnly.readTrace().filter((e) => e.method === "session/prompt").length, 2, "valid assistant output must not be retried");
  const textFailure = assistantEnds(textOnly).at(-1);
  assert.equal(textFailure?.stopReason, "error");
  const textFailureContent = (textFailure?.content || []).map((b) => b.text || "").join("");
  assert.equal(textFailureContent.includes("⚠ partial warning before failure"), true);
  assert.equal(textFailureContent.includes("failed to construct executor"), false);
  assert.equal(textFailureContent.includes("sharded-after-output"), false);
});

test("Scenario F4: protocol-level hot-session executor failure also recovers through the same bounded rebind", async (t) => {
  const bridge = startBridge(t, {
    mockCfg: {
      models: ["MODEL_ALPHA", "MODEL_BETA"],
      initialModel: "MODEL_ALPHA",
      initialEffort: "high",
      efforts: ["low", "medium", "high"],
      resetEffortOnModelSet: true,
      resetEffortTo: "medium",
      executorFailTurns: [2],
      executorFailProtocol: true,
    },
    extraConfig: {
      initialChoice: { model: { provider: "antigravity", id: "MODEL_ALPHA" } },
    },
  });

  assert.equal((await bridge.prompt("warm the session")).success, true);
  await bridge.settles(1);
  assert.equal((await bridge.prompt("hot protocol executor failure")).success, true);
  await bridge.settles(2);

  const trace = bridge.readTrace();
  assert.equal(trace.filter((e) => e.method === "session/prompt").length, 3);
  assert.equal(trace.filter((e) => e.method === "session/set_config_option" && e.params?.configId === "model").at(-1)?.params.value, "MODEL_ALPHA");
  const assistants = (await bridge.ok({ type: "get_messages" })).messages.filter((m) => m.role === "assistant");
  assert.equal(assistants.at(-1)?.stopReason, "stop");
  assert.equal(assistants.at(-1)?.content?.[0]?.text, "OK model=MODEL_ALPHA effort=high images=0");
});

test("Scenario F5: a degraded hot-session catalog never falls back to another model for recovery", async (t) => {
  const bridge = startBridge(t, {
    mockCfg: {
      sharedState: true,
      requireSameThread: true,
      models: ["MODEL_ALPHA", "MODEL_BETA"],
      initialModel: "MODEL_ALPHA",
      executorFailTurns: [2],
      degradedModelsOnExecutorFailure: ["MODEL_BETA"],
    },
    extraConfig: {
      initialChoice: { model: { provider: "antigravity", id: "MODEL_ALPHA" }, thinkingLevel: "medium" },
    },
    extraEnv: { PIPI_ACP_COLD_RETRY_WAIT_MS: "80" },
  });

  assert.equal((await bridge.prompt("warm the session")).success, true);
  await bridge.settles(1);
  assert.equal((await bridge.prompt("hot degraded catalog")).success, true);
  await bridge.settles(2);

  const trace = bridge.readTrace();
  assert.equal(trace.filter((e) => e.method === "session/prompt").length, 2, "missing original model must make the failure honest instead of retrying");
  assert.equal(trace.some((e) => e.method === "session/set_config_option" && e.params?.configId === "model" && e.params?.value === "MODEL_BETA"), false);
  const failure = assistantEnds(bridge).at(-1);
  assert.equal(failure?.stopReason, "error");
  assert.equal(failure?.errorMessage, EXECUTOR_FAILURE_MESSAGE);
});

test("Scenario F6: a late restored hot-session catalog permits exact-model recovery without fallback", async (t) => {
  const bridge = startBridge(t, {
    mockCfg: {
      models: ["MODEL_ALPHA", "MODEL_BETA"],
      initialModel: "MODEL_ALPHA",
      executorFailTurns: [2],
      degradedModelsOnExecutorFailure: ["MODEL_BETA"],
      restoreModelsOnExecutorFailure: ["MODEL_ALPHA", "MODEL_BETA"],
      restoreModelsAfterExecutorFailureMs: 80,
    },
    extraEnv: { PIPI_ACP_COLD_RETRY_WAIT_MS: "600" },
  });

  assert.equal((await bridge.prompt("warm the session")).success, true);
  await bridge.settles(1);
  assert.equal((await bridge.prompt("hot late catalog recovery")).success, true);
  await bridge.settles(2);

  const trace = bridge.readTrace();
  assert.equal(trace.filter((e) => e.method === "session/prompt").length, 3, "late exact-model catalog should allow one retry");
  assert.equal(trace.some((e) => e.method === "session/set_config_option" && e.params?.configId === "model" && e.params?.value === "MODEL_BETA"), false);
  assert.equal(trace.filter((e) => e.method === "session/set_config_option" && e.params?.configId === "model").at(-1)?.params.value, "MODEL_ALPHA");
  const assistants = (await bridge.ok({ type: "get_messages" })).messages.filter((m) => m.role === "assistant");
  assert.equal(assistants.at(-1)?.stopReason, "stop");
  assert.equal(assistants.at(-1)?.content?.[0]?.text, "OK model=MODEL_ALPHA effort=medium images=0");
});

test("Scenario F7: abort during the confirmed rebind cancels recovery without another prompt", async (t) => {
  const bridge = startBridge(t, {
    mockCfg: {
      models: ["MODEL_ALPHA", "MODEL_BETA"],
      initialModel: "MODEL_ALPHA",
      executorFailTurns: [2],
      delaySetConfigMs: 250,
    },
  });

  assert.equal((await bridge.prompt("warm the session")).success, true);
  await bridge.settles(1);
  assert.equal((await bridge.prompt("abort hot executor recovery")).success, true);
  {
    const deadline = Date.now() + 3000;
    while (!bridge.readTrace().some((e) => e.method === "session/set_config_option" && e.params?.configId === "model")) {
      if (Date.now() > deadline) throw new Error("timed out waiting for recovery rebind RPC");
      await new Promise((r) => setTimeout(r, 10));
    }
  }
  assert.equal((await bridge.send({ type: "abort" })).success, true);
  await bridge.settles(2);

  assert.equal(bridge.readTrace().filter((e) => e.method === "session/prompt").length, 2, "abort during recovery must never dispatch the retry prompt");
  const settled = bridge.records.filter((r) => r.type === "agent_settled").at(-1);
  assert.equal(settled?.aborted, true);
});

test("Scenario F8: a user model change during recovery wins and suppresses the retry", async (t) => {
  const bridge = startBridge(t, {
    mockCfg: {
      models: ["MODEL_ALPHA", "MODEL_BETA"],
      initialModel: "MODEL_ALPHA",
      executorFailTurns: [2],
      delaySetConfigMs: 180,
    },
  });

  assert.equal((await bridge.prompt("warm the session")).success, true);
  await bridge.settles(1);
  assert.equal((await bridge.prompt("hot recovery interrupted by user model change")).success, true);
  {
    const deadline = Date.now() + 3000;
    while (!bridge.readTrace().some((e) => e.method === "session/set_config_option" && e.params?.configId === "model")) {
      if (Date.now() > deadline) throw new Error("timed out waiting for recovery rebind RPC");
      await new Promise((r) => setTimeout(r, 10));
    }
  }
  const changed = bridge.ok({ type: "set_model", provider: "antigravity", modelId: "MODEL_BETA" });
  await bridge.settles(2);
  await changed;

  assert.equal(bridge.readTrace().filter((e) => e.method === "session/prompt").length, 2, "a user model change must suppress the recovery retry");
  const state = await bridge.ok({ type: "get_state" });
  assert.equal(state.model.id, "MODEL_BETA");
  const failure = assistantEnds(bridge).at(-1);
  assert.equal(failure?.stopReason, "error");
  assert.equal(failure?.errorMessage, EXECUTOR_FAILURE_MESSAGE);
});

test("Scenario F9: normal reply prose quoting executor errors is never swallowed or marked failed", async (t) => {
  const bridge = startBridge(t, {
    mockCfg: {
      models: ["MODEL_ALPHA"],
      initialModel: "MODEL_ALPHA",
      replyWhenIncludes: "discuss executor prose",
      replyChunks: [
        "Here is the diagnosis. ",
        "unknown model key MODEL_PLACEHOLDER_M532 appears only as quoted log prose. ",
        "failed to construct executor is also quoted, not a control-plane banner.",
      ],
    },
  });

  assert.equal((await bridge.prompt("warm the prose session")).success, true);
  await bridge.settles(1);
  assert.equal((await bridge.prompt("discuss executor prose")).success, true);
  await bridge.settles(2);

  const ends = assistantEnds(bridge);
  const reply = ends.at(-1);
  assert.equal(reply?.stopReason, "stop");
  assert.equal(reply?.errorMessage, undefined);
  const text = (reply?.content || []).map((b) => b.text || "").join("");
  assert.equal(text.includes("unknown model key MODEL_PLACEHOLDER_M532"), true);
  assert.equal(text.includes("failed to construct executor"), true);
  assert.equal(bridge.readTrace().filter((e) => e.method === "session/prompt").length, 2, "ordinary prose must never trigger a recovery retry");
});

test("Scenario F10: a reasoning-only model without an off rung recovers when effort was never manually chosen", async (t) => {
  const bridge = startBridge(t, {
    mockCfg: {
      models: ["MODEL_ALPHA", "MODEL_BETA"],
      initialModel: "MODEL_ALPHA",
      efforts: ["low", "medium", "high", "xhigh"],
      initialEffort: "",
      executorFailTurns: [2],
    },
    extraConfig: {
      initialChoice: { model: { provider: "antigravity", id: "MODEL_ALPHA" } },
    },
  });

  assert.equal((await bridge.prompt("warm the reasoning-only session")).success, true);
  await bridge.settles(1);
  assert.equal((await bridge.prompt("hot reasoning-only executor recovery")).success, true);
  await bridge.settles(2);

  const trace = bridge.readTrace();
  assert.equal(trace.filter((e) => e.method === "session/prompt").length, 3, "missing off must not block the single exact-model recovery");
  const assistants = (await bridge.ok({ type: "get_messages" })).messages.filter((m) => m.role === "assistant");
  assert.equal(assistants.at(-1)?.stopReason, "stop");
  assert.equal((assistants.at(-1)?.content?.[0]?.text || "").includes("model=MODEL_ALPHA"), true);
});

test("Scenario F11: a poisoned process catalog recovers through a strict same-thread load without session/new", async (t) => {
  const bridge = startBridge(t, {
    mockCfg: {
      sharedState: true,
      requireSameThread: true,
      omitAttachSessionId: true,
      models: ["MODEL_ALPHA", "MODEL_BETA"],
      reconnectModels: ["MODEL_ALPHA", "MODEL_BETA"],
      initialModel: "MODEL_ALPHA",
      efforts: ["low", "medium", "high"],
      initialEffort: "low",
      resetEffortOnModelSet: true,
      omitConfigOptionsOnSet: true,
      executorFailTurns: [2],
      degradedModelsOnExecutorFailure: ["MODEL_BETA"],
    },
    extraConfig: {
      initialChoice: { model: { provider: "antigravity", id: "MODEL_ALPHA" }, thinkingLevel: "high" },
    },
    extraEnv: { PIPI_ACP_COLD_RETRY_WAIT_MS: "80" },
  });

  assert.equal((await bridge.prompt("warm the reconnectable session")).success, true);
  await bridge.settles(1);
  assert.equal((await bridge.prompt("hot strict reconnect recovery")).success, true);
  await bridge.settles(2);

  const trace = bridge.readTrace();
  assert.equal(trace.filter((e) => e.method === "session/prompt").length, 3, "same-thread remount should permit exactly one retry");
  assert.equal(trace.filter((e) => e.method === "session/new").length, 1, "recovery must never open a replacement blank session");
  const loads = trace.filter((e) => e.method === "session/load" || e.method === "session/resume");
  assert.equal(loads.length, 1, "the poisoned process should be replaced by one same-thread attach");
  assert.equal(loads[0].params?.sessionId, "mock-sess-1");
  assert.equal(trace.some((e) => e.method === "session/set_config_option" && e.params?.configId === "model" && e.params?.value === "MODEL_BETA"), false);
  const assistants = (await bridge.ok({ type: "get_messages" })).messages.filter((m) => m.role === "assistant");
  assert.equal(assistants.at(-1)?.stopReason, "stop");
  assert.equal(assistants.at(-1)?.content?.[0]?.text, "OK model=MODEL_ALPHA effort=high images=0");
});

test("Scenario F12: a failed same-thread resume never falls back to session/new or retries into a blank session", async (t) => {
  const bridge = startBridge(t, {
    mockCfg: {
      sharedState: true,
      requireSameThread: true,
      failReconnect: true,
      agentCapabilities: { loadSession: false, promptCapabilities: { image: true }, sessionCapabilities: { resume: {}, list: {} } },
      models: ["MODEL_ALPHA", "MODEL_BETA"],
      reconnectModels: ["MODEL_ALPHA", "MODEL_BETA"],
      initialModel: "MODEL_ALPHA",
      executorFailTurns: [2],
      degradedModelsOnExecutorFailure: ["MODEL_BETA"],
    },
    extraEnv: { PIPI_ACP_COLD_RETRY_WAIT_MS: "80" },
  });

  assert.equal((await bridge.prompt("warm the unresumable session")).success, true);
  await bridge.settles(1);
  assert.equal((await bridge.prompt("hot failed strict reconnect")).success, true);
  await bridge.settles(2);

  const trace = bridge.readTrace();
  assert.equal(trace.filter((e) => e.method === "session/new").length, 1, "failed resume/load must never silently open a blank replacement session");
  const resumes = trace.filter((e) => e.method === "session/resume");
  assert.equal(resumes.length, 1, "a resume-capable agent should use the strict same-thread resume path");
  assert.equal(resumes[0].params?.sessionId, "mock-sess-1");
  assert.equal(trace.filter((e) => e.method === "session/prompt").length, 2, "failed same-thread remount must not dispatch the retry");
  const failure = assistantEnds(bridge).at(-1);
  assert.equal(failure?.stopReason, "error");
  assert.equal(failure?.errorMessage, EXECUTOR_FAILURE_MESSAGE);
});

test("Scenario E1: abort during Layer 1 model-readiness wait releases immediately without sending prompt, and next turn still waits cleanly", async (t) => {
  const bridge = startBridge(t, {
    mockCfg: {
      initialConfigOptions: [],
      delayedModels: ["MODEL_AFTER_ABORT"],
      delayConfigUpdateMs: 260,
      requireValidModel: true,
    },
    extraEnv: { PIPI_ACP_MODEL_READY_WAIT_MS: "5000" },
  });

  const startedAt = Date.now();
  assert.equal((await bridge.prompt("will abort while waiting")).success, true);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal((await bridge.send({ type: "abort" })).success, true);
  await bridge.settles(1);
  const elapsedMs = Date.now() - startedAt;

  assert.ok(elapsedMs < 1000, `abort should wake model-readiness wait immediately, took ${elapsedMs}ms`);
  const settled = bridge.records.find((r) => r.type === "agent_settled");
  assert.equal(settled?.aborted, true);
  assert.equal(bridge.readTrace().filter((e) => e.method === "session/prompt").length, 0, "aborted wait must never dispatch session/prompt");

  // A subsequent prompt still gates on model readiness, binds the model, and succeeds on try 1.
  assert.equal((await bridge.prompt("second try after abort")).success, true);
  await bridge.settles(2);
  const trace = bridge.readTrace();
  assert.equal(trace.filter((e) => e.method === "session/prompt").length, 1);
  const { messages } = await bridge.ok({ type: "get_messages" });
  const assistants = messages.filter((m) => m.role === "assistant");
  assert.equal(assistants.at(-1)?.content?.[0]?.text, "OK model=MODEL_AFTER_ABORT effort=medium images=0");
});

test("Scenario E2: peer exit during Layer 1 model-readiness wait releases immediately with exit error", async (t) => {
  const bridge = startBridge(t, {
    mockCfg: {
      initialConfigOptions: [],
      exitAfterNegotiateMs: 100,
    },
    extraEnv: { PIPI_ACP_MODEL_READY_WAIT_MS: "5000" },
  });

  const startedAt = Date.now();
  assert.equal((await bridge.prompt("peer will crash")).success, true);
  await bridge.settles(1);
  const elapsedMs = Date.now() - startedAt;

  assert.ok(elapsedMs < 1500, `peer exit should wake model-readiness wait immediately, took ${elapsedMs}ms`);
  const end = bridge.records.find((r) => r.type === "message_end" && r.message?.role === "assistant");
  assert.equal(end?.message?.stopReason, "error");
  assert.match(String(end?.message?.errorMessage || ""), /exited|code 1/i);
});

test("Late idle config_option_update syncs invalid server model while non-streaming", async (t) => {
  const bridge = startBridge(t, {
    mockCfg: {
      initialConfigOptions: [],
      delayedModels: ["MODEL_SYNCED"],
      delayedCurrentValue: "LEGACY_INVALID",
      delayConfigUpdateMs: 180,
      requireValidModel: true,
    },
    extraEnv: { PIPI_ACP_MODEL_READY_WAIT_MS: "40" },
  });

  // Negotiates session during catalog read and times out Layer 1 at 40ms.
  await bridge.ok({ type: "get_available_models" });
  // Wait for the late config_option_update (180ms) and idle background sync.
  await bridge.waitFor(() => {
    const trace = bridge.readTrace();
    return trace.some((e) => e.method === "session/set_config_option" && e.params?.configId === "model" && e.params?.value === "MODEL_SYNCED");
  }, "idle late model sync", 3000);

  // Subsequent prompt uses the already-synced model with no extra set_config_option needed.
  assert.equal((await bridge.prompt("after idle sync")).success, true);
  await bridge.settles(1);
  const { messages } = await bridge.ok({ type: "get_messages" });
  assert.equal(messages.find((m) => m.role === "assistant")?.content?.[0]?.text, "OK model=MODEL_SYNCED effort=medium images=0");
});

test("Scenario G1: daemon + mock WeChat deliver bounded hot-session recovery and failure honestly", async (t) => {
  const { createServer } = await import("node:http");
  const { connectDaemon } = await import("./daemon-client.mjs");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-acp-wechat-"));
  const home = path.join(tmp, "home");
  const work = path.join(tmp, "work");
  fs.mkdirSync(work, { recursive: true });
  fs.mkdirSync(path.join(home, "channels"), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(home, "channels", "weixin.json"), JSON.stringify({
    version: 1,
    accountId: "bot-1",
    userId: "owner-1",
    token: "bot-token",
    baseUrl: null,
    boundPersonaId: "wechat-companion",
    pairedPeers: ["peer-acp"],
    pairing: { code: "654321", createdAt: 1, expiresAt: Date.now() + 60_000, failedAttempts: 0, lockedUntil: 0, rotation: 1 },
    contextTokens: { "bot-1:peer-acp": "ctx-acp" },
    getUpdatesBuf: "cursor-0",
    status: "connected",
    updatedAt: 1,
  }), { mode: 0o600 });

  const inbound = [];
  const outbound = [];
  const ilink = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : {};
      const answer = (payload) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      if (req.url === "/ilink/bot/getupdates") {
        if (inbound.length) {
          answer({ ret: 0, get_updates_buf: "cursor-acp", msgs: inbound.splice(0) });
        } else setTimeout(() => answer({ ret: 0, get_updates_buf: body.get_updates_buf || "", msgs: [] }), 20);
      } else if (req.url === "/ilink/bot/getconfig") answer({ ret: 0, typing_ticket: "ticket-acp" });
      else if (req.url === "/ilink/bot/sendtyping") answer({ ret: 0 });
      else if (req.url === "/ilink/bot/sendmessage") {
        outbound.push(body);
        answer({ ret: 0, message_id: `out-${outbound.length}` });
      } else answer({ ret: 0 });
    });
  });
  await new Promise((resolve) => ilink.listen(0, "127.0.0.1", resolve));
  const ilinkUrl = `http://127.0.0.1:${ilink.address().port}`;

  const peerPath = writeMockAcpPeer(tmp);
  const tracePath = path.join(tmp, "trace.jsonl");
  const recoverMarker = "wechat-hot-executor-recovers";
  const marker = "wechat-hot-executor-failure";
  const envKeys = ["PIPI_WEIXIN_BASE_URL", "PIPI_DAEMON_IDLE_EXIT_MS", "PIPI_DAEMON_HOME_WATCHDOG_MS", "MOCK_ACP_CFG", "MOCK_TRACE"];
  const oldEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  process.env.PIPI_WEIXIN_BASE_URL = ilinkUrl;
  process.env.PIPI_DAEMON_IDLE_EXIT_MS = "5000";
  process.env.PIPI_DAEMON_HOME_WATCHDOG_MS = "1000";
  process.env.MOCK_ACP_CFG = JSON.stringify({
    models: ["MODEL_ALPHA", "MODEL_BETA"],
    initialModel: "MODEL_ALPHA",
    efforts: ["low", "medium", "high"],
    executorFailWhenIncludes: recoverMarker,
    executorFailOnce: true,
    executorFailAlwaysWhenIncludes: marker,
  });
  process.env.MOCK_TRACE = tracePath;

  let client;
  try {
    client = await connectDaemon({ home });
  } finally {
    for (const key of envKeys) {
      if (oldEnv[key] === undefined) delete process.env[key];
      else process.env[key] = oldEnv[key];
    }
  }

  const events = [];
  const pending = new Map();
  let seq = 0;
  client.onLine((msg) => {
    events.push(msg);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.type === "error" ? reject(new Error(msg.error)) : resolve(msg);
    }
  });
  const call = (type, args = {}) => new Promise((resolve, reject) => {
    const id = `aw_${++seq}`;
    pending.set(id, { resolve, reject });
    client.send({ id, type, ...args });
  });
  const until = async (predicate, label) => {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const value = await predicate();
      if (value) return value;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`timed out waiting for ${label}`);
  };

  try {
    await call("config", {
      agents: [{
        id: "antigravity",
        name: "Antigravity",
        driver: "acp",
        available: true,
        enabled: true,
        customAgent: { id: "antigravity", name: "Mock Agy", command: process.execPath, args: [peerPath] },
        supportedRuntimeModes: ["full-access"],
      }],
      allowAgentTools: false,
      sendScope: "all",
      maxDepth: 1,
      maxRunning: 2,
      worktreeDefault: false,
      linger: false,
    });
    const adopted = await call("persona_adopt_preset", { input: { presetId: "wechat-companion", name: "ACP WeChat Test", agentId: "antigravity", runtimeMode: "full-access" } });
    assert.equal(adopted.session.personaId, "wechat-companion");
    await until(() => events.some((event) => event.type === "session" && event.session?.id === adopted.session.id && event.session.status === "idle"), "initial ACP persona settle");

    inbound.push({ message_id: "in-acp-recover", from_user_id: "peer-acp", message_type: 1, context_token: "ctx-acp", item_list: [{ type: 1, text_item: { text: recoverMarker } }] });
    const recovered = await until(() => outbound.find((body) => body.msg?.to_user_id === "peer-acp"), "WeChat recovered reply delivery");
    const recoveredText = recovered.msg.item_list?.[0]?.text_item?.text || "";
    assert.equal(recoveredText.includes("OK model=MODEL_ALPHA"), true);
    assert.equal(recoveredText.includes("The pipi task failed:"), false);
    assert.equal(outbound.length, 1, "the silently recovered turn must be delivered exactly once");

    const outboundBefore = outbound.length;
    inbound.push({ message_id: "in-acp-hot", from_user_id: "peer-acp", message_type: 1, context_token: "ctx-acp", item_list: [{ type: 1, text_item: { text: marker } }] });
    const sent = await until(() => outbound.slice(outboundBefore).find((body) => body.msg?.to_user_id === "peer-acp"), "WeChat failure delivery");
    const text = sent.msg.item_list?.[0]?.text_item?.text || "";
    assert.equal(text, `The pipi task failed: ${EXECUTOR_FAILURE_MESSAGE}`);
    assert.equal(text.includes("failed to construct executor"), false);
    assert.equal(text.includes("unknown model key"), false);
    assert.equal(outbound.slice(outboundBefore).length, 1, "the failed turn must be delivered exactly once");

    const trace = fs.existsSync(tracePath) ? fs.readFileSync(tracePath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
    const recoveredPrompts = trace.filter((entry) => entry.method === "session/prompt" && JSON.stringify(entry.params || {}).includes(recoverMarker));
    assert.equal(recoveredPrompts.length, 2, "the recoverable WeChat turn retries exactly once before its single successful delivery");
    const markerPrompts = trace.filter((entry) => entry.method === "session/prompt" && JSON.stringify(entry.params || {}).includes(marker));
    assert.equal(markerPrompts.length, 2, "the failing WeChat turn may retry exactly once after the confirmed original-model rebind");
    assert.equal(trace.some((entry) => entry.method === "session/set_config_option" && entry.params?.configId === "model" && entry.params?.value === "MODEL_ALPHA"), true);
    assert.equal(trace.some((entry) => entry.method === "session/set_config_option" && entry.params?.configId === "model" && entry.params?.value === "MODEL_BETA"), false);
  } finally {
    client.close();
    try {
      const instance = JSON.parse(fs.readFileSync(path.join(home, "daemon.json"), "utf8"));
      process.kill(instance.pid, "SIGTERM");
    } catch {}
    await new Promise((resolve) => {
      ilink.close(() => resolve());
      ilink.closeAllConnections?.();
    });
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
