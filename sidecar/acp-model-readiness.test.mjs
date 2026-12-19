// Three-layer ACP protocol model-readiness state machine tests:
// - Layer 1: bounded event-driven readiness gate waiting for async `config_option_update`
//            before model/effort binding and `session/prompt` (zero wait for model-less peers).
// - Layer 2: advertised-whitelist validation & self-healing for empty/retired server model keys
//            on both `configOptions` and ACP spec `models` channels.
// - Layer 3: state-driven 1-shot cold-first-turn safety net (zero error-text regex, zero
//            dirty bubbles in live events or persisted `.jsonl`, strict negative guards).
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
const log = (entry) => {
  if (!tracePath) return;
  fs.appendFileSync(tracePath, JSON.stringify({ t: Date.now(), ...entry }) + "\\n");
};
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
const replyErr = (id, code, message) => send({ jsonrpc: "2.0", id, error: { code, message } });

const state = {
  sessionId: cfg.sessionId || "mock-sess-1",
  model: cfg.initialModel ?? "",
  effort: cfg.initialEffort ?? "medium",
  promptCount: 0,
  modelsPushed: false,
  advertisedModels: Array.isArray(cfg.models) ? [...cfg.models] : [],
};

function makeConfigOptions(modelList = cfg.delayedModels || cfg.models || [], currentValue = state.model) {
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
    const sid = msg.params?.sessionId || state.sessionId;
    state.sessionId = sid;
    const result = { sessionId: sid };
    if (cfg.initialConfigOptions !== undefined) {
      result.configOptions = cfg.initialConfigOptions;
    } else if (Array.isArray(cfg.models) && cfg.models.length > 0 && !cfg.delayedModels) {
      result.configOptions = makeConfigOptions(cfg.models, state.model);
      state.modelsPushed = true;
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
    const activeList = state.advertisedModels.length > 0 ? state.advertisedModels : cfg.delayedModels || cfg.models || [];
    const validModels = activeList.map((m) => (typeof m === "string" ? m : m.value));
    if (configId === "model") {
      if (!validModels.includes(value)) {
        replyErr(msg.id, -32602, "unknown model option: " + value);
        return;
      }
      state.model = value;
    } else if (configId === "reasoning_effort") {
      state.effort = value;
    }
    if (cfg.omitConfigOptionsOnSet) {
      reply(msg.id, {});
    } else {
      reply(msg.id, { configOptions: makeConfigOptions(activeList, state.model) });
    }
    return;
  }

  if (msg.method === "session/set_model") {
    state.model = msg.params?.modelId || "";
    reply(msg.id, {});
    return;
  }

  if (msg.method === "session/prompt") {
    state.promptCount++;
    const sid = msg.params?.sessionId || state.sessionId;
    const turn = state.promptCount;
    const hasImages = Array.isArray(msg.params?.prompt) && msg.params.prompt.some((b) => b?.type === "image");
    log({ event: "prompt_exec", turn, model: state.model, effort: state.effort, hasImages });

    const activeList = state.advertisedModels.length > 0 ? state.advertisedModels : cfg.delayedModels || cfg.models || (cfg.specModels?.availableModels || []).map((m) => m.modelId);
    const validModels = activeList.map((m) =>
      typeof m === "string" ? m : m.value,
    );

    if (cfg.requireValidModel && (!state.model || !validModels.includes(state.model))) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "⚠ failed to construct executor: invalid or missing model (" + state.model + ")" },
          },
        },
      });
      reply(msg.id, { stopReason: "end_turn" });
      if (cfg.pushModelsAfterFirstFailMs >= 0 && !state.modelsPushed && Array.isArray(cfg.postFailModels)) {
        scheduleDelayedConfigUpdate(sid, cfg.pushModelsAfterFirstFailMs, cfg.postFailModels, "");
      }
      return;
    }

    if (cfg.alwaysFailWarning) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: cfg.alwaysFailWarning },
          },
        },
      });
      reply(msg.id, cfg.failUsage ? { stopReason: "end_turn", usage: cfg.failUsage } : { stopReason: "end_turn" });
      if (cfg.pushModelsAfterFirstFailMs >= 0 && Array.isArray(cfg.postFailModels) && turn === 1) {
        scheduleDelayedConfigUpdate(sid, cfg.pushModelsAfterFirstFailMs, cfg.postFailModels, state.model);
      }
      return;
    }

    if (cfg.failTurnNumber === turn) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: cfg.failTurnWarning || "⚠ transient failure on turn " + turn },
          },
        },
      });
      reply(msg.id, cfg.failTurnUsage ? { stopReason: "end_turn", usage: cfg.failTurnUsage } : { stopReason: "end_turn" });
      if (cfg.pushModelsAfterFailTurnMs >= 0 && Array.isArray(cfg.postFailModels)) {
        scheduleDelayedConfigUpdate(sid, cfg.pushModelsAfterFailTurnMs, cfg.postFailModels, state.model);
      }
      return;
    }

    const answer = "OK model=" + state.model + " effort=" + state.effort + " images=" + (hasImages ? "1" : "0");
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: answer } },
      },
    });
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
