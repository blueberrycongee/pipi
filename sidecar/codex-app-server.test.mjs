import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { tempDir } from "../tests/node-temp.mjs";
import {
  buildCodexServiceTierConfig,
  buildCodexTurnInput,
  codexExecArgs,
  codexServiceTierWireValue,
  normalizeCodexServiceTiers,
  codexRuntimePolicy,
  createCodexAppServerClient,
  formatCodexUserInputResponse,
  normalizeCodexEffort,
  normalizeCodexModels,
  parseCodexApprovalRequest,
  parseCodexTokenUsage,
  parseCodexTransientError,
  parseCodexUserInputQuestions,
} from "./codex-app-server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE = path.join(__dirname, "external-agent.mjs");
// 1x1 transparent PNG
const TINY_PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

function startBridge(t, binaryPath, extraConfig = {}, extraEnv = {}) {
  const home = tempDir("pipi-codex-bridge-");
  const config = {
    cwd: home,
    agentId: "codex",
    driver: "codex",
    runtimeMode: "full-access",
    binaryPath,
    mediaCacheDir: path.join(home, "media-cache"),
    ...extraConfig,
  };
  const env = {
    ...process.env,
    HOME: home,
    PIPI_HOME: path.join(home, "pipi"),
    PI_CODING_AGENT_DIR: path.join(home, "agent"),
    ...extraEnv,
  };
  delete env.PI_CODING_AGENT_SESSION_DIR;
  if (!("OPENAI_API_KEY" in extraEnv)) delete env.OPENAI_API_KEY;
  if (!("CODEX_API_KEY" in extraEnv)) delete env.CODEX_API_KEY;
  const child = spawn(process.execPath, [BRIDGE, JSON.stringify(config)], {
    cwd: home,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => {
    try {
      child.kill("SIGKILL");
    } catch {}
  });
  const records = [];
  const waits = new Map();
  let watchers = [];
  let buffer = "";
  let stderr = "";
  let seq = 0;
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr = `${stderr}${chunk}`.slice(-4000);
  });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
      const line = buffer.slice(0, at).replace(/\r$/, "");
      buffer = buffer.slice(at + 1);
      if (!line.trim()) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      records.push(rec);
      if (rec.type === "response" && rec.id && waits.has(rec.id)) {
        const resolve = waits.get(rec.id);
        waits.delete(rec.id);
        resolve(rec);
      }
      watchers = watchers.filter((check) => !check());
    }
  });
  const request = (type, args = {}) =>
    new Promise((resolve, reject) => {
      const id = `c${++seq}`;
      const timer = setTimeout(() => reject(new Error(`timeout waiting for ${type}: ${stderr}`)), 10_000);
      waits.set(id, (rec) => {
        clearTimeout(timer);
        resolve(rec);
      });
      child.stdin.write(`${JSON.stringify({ id, type, ...args })}\n`);
    });
  const ok = async (type, args = {}) => {
    const res = await request(type, args);
    assert.equal(res.success, true, res.error || stderr);
    return res.data;
  };
  const sendRaw = (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`);
  const waitUntil = (pred, label = "condition", ms = 10_000) =>
    new Promise((resolve, reject) => {
      const check = () => {
        if (!pred()) return false;
        clearTimeout(timer);
        resolve();
        return true;
      };
      const timer = setTimeout(() => {
        watchers = watchers.filter((w) => w !== check);
        reject(new Error(`timeout waiting for ${label}; seen=${JSON.stringify(records.map((r) => r.type))}; stderr=${stderr}`));
      }, ms);
      if (!check()) watchers.push(check);
    });
  const stop = () =>
    new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
      child.once("exit", () => resolve());
      child.stdin.end();
      setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {}
      }, 500).unref?.();
    });
  return { home, child, records, request, ok, sendRaw, waitUntil, stop };
}

function writeMockCodexAppServer(dir, { legacyModelList = false } = {}) {
  const logFile = path.join(dir, "codex-app-server.log.jsonl");
  fs.writeFileSync(logFile, "");
  const bin = path.join(dir, "mock-codex.mjs");
  fs.writeFileSync(
    bin,
    `#!/usr/bin/env node
import fs from "node:fs";

const logFile = ${JSON.stringify(logFile)};
const configuredServiceTier = process.env.MOCK_CODEX_CONFIG_SERVICE_TIER || null;
const log = (entry) => fs.appendFileSync(logFile, JSON.stringify({ pid: process.pid, ...entry }) + "\\n");
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");

const argv = process.argv.slice(2);
log({ event: "spawn", argv, codexKey: process.env.CODEX_API_KEY || "", openaiKey: process.env.OPENAI_API_KEY || "", pipiToken: process.env.PIPI_ORCHESTRATOR_TOKEN || "" });

if (argv[0] !== "app-server") {
  process.stderr.write("unexpected mode: " + argv.join(" ") + "\\n");
  process.exit(2);
}

let buf = "";
let threadCounter = 0;
let turnCounter = 0;
let serverReqSeq = 100;
const pendingServerReqs = new Map();
let activeTurn = null;
let totalIn = 0;
let totalCached = 0;
let totalOut = 0;

function serverRequest(method, params) {
  const id = ++serverReqSeq;
  return new Promise((resolve) => {
    pendingServerReqs.set(id, resolve);
    send({ jsonrpc: "2.0", id, method, params });
  });
}

function finishTurn(turnId, threadId, status = "completed", error = undefined) {
  if (!activeTurn || activeTurn.turnId !== turnId) return;
  activeTurn = null;
  send({
    jsonrpc: "2.0",
    method: "turn/completed",
    params: { threadId, turn: { id: turnId, status, ...(error ? { error } : {}) } },
  });
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  for (let at = buf.indexOf("\\n"); at >= 0; at = buf.indexOf("\\n")) {
    const line = buf.slice(0, at).replace(/\\r$/, "");
    buf = buf.slice(at + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    log({ event: "recv", msg });

    // Response to server -> client request
    if (msg.id !== undefined && !msg.method && pendingServerReqs.has(msg.id)) {
      const resolve = pendingServerReqs.get(msg.id);
      pendingServerReqs.delete(msg.id);
      resolve(msg.result);
      continue;
    }

    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "codex-mock/1.0.0" } });
    } else if (msg.method === "initialized") {
      // notification; no response
    } else if (msg.method === "config/read") {
      send({ jsonrpc: "2.0", id: msg.id, result: { config: { service_tier: configuredServiceTier } } });
    } else if (msg.method === "model/list") {
      if (${legacyModelList}) {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
        continue;
      }
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          data: [
            {
              id: "gpt-5.4",
              model: "gpt-5.4",
              displayName: "GPT-5.4",
              isDefault: true,
              defaultReasoningEffort: "high",
              supportedReasoningEfforts: [
                { reasoningEffort: "low" },
                { reasoningEffort: "medium" },
                { reasoningEffort: "high" },
                { reasoningEffort: "xhigh" },
                { reasoningEffort: "max" },
                { reasoningEffort: "ultra" },
                { reasoningEffort: "persistent" },
              ],
              inputModalities: ["text", "image"],
              contextWindow: 400000,
              serviceTiers: [
                { id: "priority", name: "Fast", description: "1.5x usage when available" },
                { id: "ultrafast", name: "Ultrafast", description: "Fastest tier when available" },
              ],
              additionalSpeedTiers: ["fast"],
              defaultServiceTier: "priority",
            },
            {
              id: "gpt-5.3-codex-mini",
              model: "gpt-5.3-codex-mini",
              displayName: "GPT-5.3 Codex Mini",
              supportedReasoningEfforts: ["low", "medium"],
              inputModalities: ["text"],
              serviceTiers: [{ id: "priority", name: "Fast", description: "1.5x usage when available" }],
            },
            {
              id: "internal-hidden",
              model: "internal-hidden",
              displayName: "Hidden",
              hidden: true,
            },
          ],
        },
      });
    } else if (msg.method === "thread/start") {
      const id = "thr_" + (++threadCounter);
      send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id }, serviceTier: msg.params?.serviceTier ?? null } });
    } else if (msg.method === "thread/resume") {
      const id = msg.params?.threadId || "thr_resumed";
      send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id }, serviceTier: msg.params?.serviceTier ?? null } });
    } else if (msg.method === "turn/start") {
      const threadId = msg.params.threadId;
      const turnId = "turn_" + (++turnCounter);
      const text = (msg.params.input || []).filter((i) => i.type === "text").map((i) => i.text).join("\\n");
      const images = (msg.params.input || []).filter((i) => i.type === "localImage");
      activeTurn = { threadId, turnId };
      send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: turnId, status: "inProgress" } } });
      send({ jsonrpc: "2.0", method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress" } } });

      void (async () => {
        if (text.includes("[retry-then-ok]")) {
          send({ jsonrpc: "2.0", method: "error", params: { willRetry: true, error: { message: "Reconnecting... 1/5 (stream reset)" } } });
          await new Promise((r) => setTimeout(r, 20));
          send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "a1", delta: "Recovered!" } });
          send({ jsonrpc: "2.0", method: "item/completed", params: { threadId, turnId, item: { id: "a1", type: "agentMessage", text: "Recovered!" } } });
          finishTurn(turnId, threadId, "completed");
          return;
        }

        if (text.includes("[approval-flow]")) {
          const cmdDecision = await serverRequest("item/commandExecution/requestApproval", {
            threadId,
            turnId,
            itemId: "cmd_1",
            command: "rm -rf build",
            cwd: "/tmp/work",
            reason: "Clean build folder",
          });
          log({ event: "approval_result", kind: "cmd", result: cmdDecision });
          const fileDecision = await serverRequest("item/fileChange/requestApproval", {
            threadId,
            turnId,
            itemId: "fc_1",
            reason: "Update README.md",
            changes: [{ kind: "modify", path: "README.md" }],
          });
          log({ event: "approval_result", kind: "file", result: fileDecision });
          const legacyDecision = await serverRequest("execCommandApproval", {
            command: ["echo", "legacy"],
            cwd: "/tmp/work",
            reason: "Legacy v1 check",
          });
          log({ event: "approval_result", kind: "legacy_cmd", result: legacyDecision });
          send({
            jsonrpc: "2.0",
            method: "item/agentMessage/delta",
            params: {
              threadId,
              turnId,
              itemId: "a_app",
              delta: "decisions=" + [cmdDecision?.decision, fileDecision?.decision, legacyDecision?.decision].join(","),
            },
          });
          finishTurn(turnId, threadId, "completed");
          return;
        }

        if (text.includes("[user-input]")) {
          const answer = await serverRequest("item/tool/requestUserInput", {
            threadId,
            turnId,
            itemId: "ui_1",
            questions: [
              {
                id: "q_env",
                header: "Target environment",
                question: "Which environment should I deploy to?",
                isOther: true,
                options: [
                  { label: "staging", description: "Safe staging cluster" },
                  { label: "production", description: "Live users" },
                ],
              },
            ],
          });
          log({ event: "user_input_result", result: answer });
          const picked = answer?.answers?.q_env?.answers?.join(",") || "none";
          send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "a_ui", delta: "picked:" + picked } });
          finishTurn(turnId, threadId, "completed");
          return;
        }

        if (text.includes("[hold-for-steer]")) {
          send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "a_hold", delta: "working..." } });
          return; // stays open until turn/steer or turn/interrupt arrives!
        }

        if (text.includes("[unicode-sep]")) {
          const special = "before\\u2028middle\\u2029after";
          send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "a_u", delta: special } });
          finishTurn(turnId, threadId, "completed");
          return;
        }

        // Standard rich turn with reasoning, command output delta, file change, mcp tool, web search, plan, usage, and text deltas.
        send({ jsonrpc: "2.0", method: "item/started", params: { threadId, turnId, item: { id: "r1", type: "reasoning" } } });
        send({ jsonrpc: "2.0", method: "item/reasoning/summaryTextDelta", params: { threadId, turnId, itemId: "r1", delta: "Thinking " } });
        send({ jsonrpc: "2.0", method: "item/reasoning/summaryTextDelta", params: { threadId, turnId, itemId: "r1", delta: "hard" } });
        send({ jsonrpc: "2.0", method: "item/completed", params: { threadId, turnId, item: { id: "r1", type: "reasoning", summary: ["Thinking hard"] } } });

        send({ jsonrpc: "2.0", method: "item/started", params: { threadId, turnId, item: { id: "c1", type: "commandExecution", command: "npm test", cwd: "/repo" } } });
        send({ jsonrpc: "2.0", method: "item/commandExecution/outputDelta", params: { threadId, turnId, itemId: "c1", delta: "running...\\n" } });
        send({ jsonrpc: "2.0", method: "item/commandExecution/outputDelta", params: { threadId, turnId, itemId: "c1", delta: "all green\\n" } });
        send({ jsonrpc: "2.0", method: "item/completed", params: { threadId, turnId, item: { id: "c1", type: "commandExecution", command: "npm test", exitCode: 0, aggregatedOutput: "running...\\nall green\\n" } } });

        send({ jsonrpc: "2.0", method: "item/started", params: { threadId, turnId, item: { id: "m1", type: "mcpToolCall", server: "pipi", tool: "present_files", arguments: { files: [{ path: "out.png" }] } } } });
        send({ jsonrpc: "2.0", method: "item/completed", params: { threadId, turnId, item: { id: "m1", type: "mcpToolCall", server: "pipi", tool: "present_files", result: { content: [{ type: "text", text: "ok" }], structuredContent: { pipiMedia: true, items: [{ path: "/tmp/out.png", kind: "image" }] } } } } });

        send({ jsonrpc: "2.0", method: "item/started", params: { threadId, turnId, item: { id: "w1", type: "webSearch", query: "codex app-server" } } });
        send({ jsonrpc: "2.0", method: "item/completed", params: { threadId, turnId, item: { id: "w1", type: "webSearch", query: "codex app-server", status: "completed" } } });

        const reply = "Hello " + (images.length ? "with-image:" + images[0].path : "text") + " effort=" + (msg.params.effort || "default");
        send({ jsonrpc: "2.0", method: "item/started", params: { threadId, turnId, item: { id: "a1", type: "agentMessage" } } });
        send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "a1", delta: reply.slice(0, 6) } });
        send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "a1", delta: reply.slice(6) } });
        // Send full text on item/completed to verify zero duplication!
        send({ jsonrpc: "2.0", method: "item/completed", params: { threadId, turnId, item: { id: "a1", type: "agentMessage", text: reply } } });

        totalIn += 1200;
        totalCached += 400;
        totalOut += 80;
        send({
          jsonrpc: "2.0",
          method: "thread/tokenUsage/updated",
          params: {
            threadId,
            turnId,
            tokenUsage: {
              total: { inputTokens: totalIn, cachedInputTokens: totalCached, outputTokens: totalOut, totalTokens: totalIn + totalOut },
              last: { inputTokens: 1200, cachedInputTokens: 400, outputTokens: 80, totalTokens: 1280 },
              modelContextWindow: 400000,
            },
          },
        });
        finishTurn(turnId, threadId, "completed");
      })();
    } else if (msg.method === "turn/steer") {
      const steerText = (msg.params.input || []).filter((i) => i.type === "text").map((i) => i.text).join("\\n");
      const ack = { jsonrpc: "2.0", id: msg.id, result: { turnId: msg.params.expectedTurnId } };
      if (activeTurn && activeTurn.turnId === msg.params.expectedTurnId) {
        const { threadId, turnId } = activeTurn;
        const delta = { jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "a_steer", delta: " steered:" + steerText } };
        process.stdout.write(JSON.stringify(ack) + "\\n" + JSON.stringify(delta) + "\\n");
        finishTurn(turnId, threadId, "completed");
      } else send(ack);
    } else if (msg.method === "turn/interrupt") {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
      if (activeTurn && activeTurn.turnId === msg.params.turnId) {
        finishTurn(activeTurn.turnId, activeTurn.threadId, "interrupted");
      }
    } else if (msg.id !== undefined) {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    }
  }
});
`,
    { mode: 0o755 },
  );
  const readLog = () =>
    fs
      .readFileSync(logFile, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  return { bin, logFile, readLog };
}

function writeMockLegacyCodexExec(dir) {
  const logFile = path.join(dir, "legacy-codex.log.jsonl");
  fs.writeFileSync(logFile, "");
  const bin = path.join(dir, "mock-legacy-codex.mjs");
  fs.writeFileSync(
    bin,
    `#!/usr/bin/env node
import fs from "node:fs";

const logFile = ${JSON.stringify(logFile)};
const argv = process.argv.slice(2);
if (argv[0] === "app-server") {
  fs.appendFileSync(logFile, JSON.stringify({ mode: "app-server", argv }) + "\\n");
  process.stderr.write("error: unrecognized subcommand 'app-server'\\n");
  process.exit(2);
}

let stdinText = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => (stdinText += c));
process.stdin.on("end", () => {
  fs.appendFileSync(logFile, JSON.stringify({ mode: "exec", argv, stdin: stdinText }) + "\\n");
  // Simulate real Codex CLI rejecting -s / --sandbox on exec resume!
  if (argv.includes("resume") && (argv.includes("-s") || argv.includes("--sandbox"))) {
    process.stderr.write("error: unexpected argument '-s' found\\n");
    process.exit(2);
  }
  const resumed = argv.includes("resume");
  const out = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
  out({ type: "thread.started", thread_id: resumed ? argv[argv.indexOf("resume") + 1] : "exec_thr_1" });
  if (stdinText.includes("[transient-error]")) {
    out({ type: "error", message: "Reconnecting... 1/5 (stream disconnected)" });
    out({ type: "error", willRetry: true, message: "Reconnecting... 2/5" });
  }
  out({ type: "item.started", item: { id: "ws1", type: "web_search", query: "openai codex" } });
  out({ type: "item.completed", item: { id: "ws1", type: "web_search", query: "openai codex", result: "found" } });
  out({ type: "item.completed", item: { id: "td1", type: "todo_list", items: [{ text: "Fix bugs", completed: true }, { text: "Ship", completed: false }] } });
  out({ type: "item.completed", item: { id: "a1", type: "agent_message", text: "stdin=" + stdinText } });
  out({ type: "turn.completed", usage: { input_tokens: resumed ? 200 : 100, cached_input_tokens: 20, output_tokens: resumed ? 40 : 15 } });
});
`,
    { mode: 0o755 },
  );
  const readLog = () =>
    fs
      .readFileSync(logFile, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  return { bin, readLog };
}

// ── 1. Pure Protocol Helper Unit Tests ──────────────────────────────────────

test("codex protocol helpers: models, efforts (preserving xhigh), runtime policy, token usage, transient errors", () => {
  const { models, defaultModelId } = normalizeCodexModels({
    data: [
      {
        id: "gpt-5.4",
        model: "gpt-5.4",
        displayName: "GPT-5.4",
        isDefault: true,
        defaultReasoningEffort: "high",
        supportedReasoningEfforts: [
          { reasoningEffort: "low" },
          { reasoningEffort: "medium" },
          { reasoningEffort: "high" },
          { reasoningEffort: "xhigh" },
          { reasoningEffort: "ultra" },
          { reasoningEffort: "persistent" },
        ],
        inputModalities: ["text", "image"],
        contextWindow: 400_000,
      },
      { id: "text-only", displayName: "Text Only", supportedReasoningEfforts: [], inputModalities: ["text"] },
      { id: "secret", hidden: true },
    ],
  });
  assert.equal(defaultModelId, "gpt-5.4");
  assert.equal(models.length, 2);
  assert.deepEqual(models[0].effortLevels, ["low", "medium", "high", "xhigh", "ultra", "persistent"]);
  assert.equal(models[0].reasoning, true);
  assert.deepEqual(models[0].input, ["text", "image"]);
  assert.equal(models[0].contextWindow, 400_000);
  assert.deepEqual(models[1].input, ["text"]);
  assert.equal(models[1].reasoning, false);

  assert.equal(normalizeCodexEffort("xhigh"), "xhigh");
  assert.equal(normalizeCodexEffort("xhigh", ["low", "medium", "high", "xhigh"]), "xhigh");
  assert.equal(normalizeCodexEffort("xhigh", ["low", "medium", "high"]), "high");
  assert.equal(normalizeCodexEffort("off"), undefined);
  assert.equal(normalizeCodexEffort("off", ["low", "medium", "high"]), undefined);
  assert.equal(normalizeCodexEffort("off", ["none", "low"]), "none");
  assert.equal(normalizeCodexEffort("off", ["off", "minimal", "low", "xhigh"]), "none");
  assert.equal(normalizeCodexEffort("none", ["off", "minimal", "low", "xhigh"]), "none");
  // Open-string Codex efforts (ultra / persistent) pass through and preserve their position when clamped.
  assert.equal(normalizeCodexEffort("ultra"), "ultra");
  assert.equal(normalizeCodexEffort("persistent"), "persistent");
  assert.equal(normalizeCodexEffort("persistent", ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]), "persistent");
  assert.equal(normalizeCodexEffort("persistent", ["low", "medium", "high", "xhigh", "max", "ultra"]), "ultra");
  assert.equal(normalizeCodexEffort("persistent", ["low", "medium", "high", "xhigh", "max"]), "max");
  assert.equal(normalizeCodexEffort("ultra", ["low", "medium", "high", "xhigh", "max"]), "max");

  const withNone = normalizeCodexModels({
    data: [
      {
        id: "gpt-5.2",
        displayName: "GPT-5.2",
        defaultReasoningEffort: "medium",
        supportedReasoningEfforts: [{ reasoningEffort: "none" }, { reasoningEffort: "minimal" }, { reasoningEffort: "low" }, { reasoningEffort: "medium" }, { reasoningEffort: "high" }, { reasoningEffort: "xhigh" }],
      },
    ],
  });
  assert.deepEqual(withNone.models[0].effortLevels, ["off", "minimal", "low", "medium", "high", "xhigh"]);
  assert.equal(normalizeCodexEffort("off", withNone.models[0].effortLevels), "none");

  const tiered = normalizeCodexModels({
    data: [
      {
        id: "tiered",
        model: "tiered",
        serviceTiers: [
          { id: "priority", name: "Fast", description: "1.5x/2x speed, depending on usage" },
          { id: "ultrafast", name: "Ultrafast", description: "Fastest speed when available" },
        ],
        additionalSpeedTiers: ["fast"],
        defaultServiceTier: "priority",
      },
    ],
  }).models[0];
  assert.deepEqual(tiered.serviceTiers, [
    { id: "priority", name: "Fast", description: "1.5x/2x speed, depending on usage" },
    { id: "ultrafast", name: "Ultrafast", description: "Fastest speed when available" },
  ]);
  assert.equal(tiered.defaultServiceTier, "priority");
  assert.deepEqual(normalizeCodexServiceTiers({ additionalSpeedTiers: ["fast"] }), [{ id: "fast", name: "fast" }]);
  const tierConfig = buildCodexServiceTierConfig(tiered, { configuredValue: "fast" });
  assert.equal(tierConfig.id, "serviceTier");
  assert.equal(tierConfig.currentValue, "priority");
  assert.deepEqual(tierConfig.options.map((option) => option.value), ["default", "priority", "ultrafast"]);
  assert.equal(buildCodexServiceTierConfig(tiered, { selectedValue: "default" }).currentValue, "default");
  assert.equal(codexServiceTierWireValue("default", tiered), null);
  assert.equal(codexServiceTierWireValue("fast", tiered), "priority");
  assert.equal(codexServiceTierWireValue("ultrafast", tiered), "ultrafast");
  assert.equal(codexServiceTierWireValue("not-advertised", tiered), undefined);
  assert.equal(buildCodexServiceTierConfig({ id: "plain" }), undefined);

  assert.deepEqual(codexRuntimePolicy("full-access"), {
    approvalPolicy: "never",
    sandbox: "danger-full-access",
    sandboxPolicy: { type: "dangerFullAccess" },
  });
  assert.deepEqual(codexRuntimePolicy("auto-accept-edits"), {
    approvalPolicy: "on-request",
    sandbox: "workspace-write",
    sandboxPolicy: { type: "workspaceWrite" },
  });
  assert.deepEqual(codexRuntimePolicy("approval-required"), {
    approvalPolicy: "untrusted",
    sandbox: "workspace-write",
    sandboxPolicy: { type: "workspaceWrite" },
  });

  const usage = parseCodexTokenUsage({
    tokenUsage: {
      total: { inputTokens: 1500, cachedInputTokens: 500, outputTokens: 120 },
      last: { inputTokens: 900, cachedInputTokens: 300, outputTokens: 60, totalTokens: 960 },
      modelContextWindow: 256000,
    },
  });
  assert.deepEqual(usage, {
    total: { input_tokens: 1500, cached_input_tokens: 500, output_tokens: 120 },
    contextTokens: 960,
    contextWindow: 256000,
  });

  assert.deepEqual(parseCodexTransientError({ willRetry: true, error: { message: "Reconnecting... 2/5" } }), {
    attempt: 2,
    maxAttempts: 5,
    message: "Reconnecting... 2/5",
  });
  assert.deepEqual(parseCodexTransientError({ message: "Reconnecting... 3/5 (EOF)" }), {
    attempt: 3,
    maxAttempts: 5,
    message: "Reconnecting... 3/5 (EOF)",
  });
  assert.equal(parseCodexTransientError({ willRetry: false, message: "Invalid API key" }), undefined);

  assert.deepEqual(buildCodexTurnInput("look", ["/tmp/a.png"]), [
    { type: "text", text: "look" },
    { type: "localImage", path: "/tmp/a.png" },
  ]);
});

test("codex protocol helpers: approvals (v2 + legacy v1), requestUserInput form, and codexExecArgs clap order", () => {
  const v2Cmd = parseCodexApprovalRequest("item/commandExecution/requestApproval", { command: "git status", cwd: "/repo" });
  assert.equal(v2Cmd.kind, "command");
  assert.deepEqual(v2Cmd.decisionOf("accept"), { decision: "accept" });
  assert.deepEqual(v2Cmd.decisionOf("acceptForSession"), { decision: "acceptForSession" });
  assert.deepEqual(v2Cmd.decisionOf("decline"), { decision: "decline" });
  assert.deepEqual(v2Cmd.decisionOf("cancel"), { decision: "cancel" });

  const v1File = parseCodexApprovalRequest("applyPatchApproval", { fileChanges: { "a.ts": {} }, reason: "Edit a.ts" });
  assert.equal(v1File.kind, "fileChange");
  assert.equal(v1File.isLegacy, true);
  assert.deepEqual(v1File.decisionOf("accept"), { decision: "approved" });
  assert.deepEqual(v1File.decisionOf("decline"), { decision: "denied" });
  assert.deepEqual(v1File.decisionOf("cancel"), { decision: "abort" });

  const fields = parseCodexUserInputQuestions({
    questions: [
      { id: "env", header: "Env", question: "Pick env", isOther: true, options: [{ label: "dev" }, { label: "prod" }] },
      { id: "note", question: "Any note?" },
    ],
  });
  assert.equal(fields.length, 2);
  assert.equal(fields[0].kind, "choice");
  assert.equal(fields[0].other?.id, "env__other");
  assert.equal(fields[1].kind, "text");
  assert.deepEqual(formatCodexUserInputResponse(fields, { answers: { env: "dev", note: "fast" } }), {
    answers: { env: { answers: ["dev"] }, note: { answers: ["fast"] } },
  });
  assert.deepEqual(formatCodexUserInputResponse(fields, { cancelled: true }), { answers: {} });

  const resumedArgs = codexExecArgs({
    nativeThreadId: "thr_abc",
    modelId: "gpt-5.4",
    thinkingLevel: "xhigh",
    thinkingLevelSet: true,
    runtimeMode: "auto-accept-edits",
    imagePaths: ["/tmp/shot.png"],
  });
  assert.equal(resumedArgs.includes("-s"), false);
  assert.equal(resumedArgs.includes("--sandbox"), false);
  assert.ok(resumedArgs.includes('sandbox_mode="workspace-write"'));
  assert.ok(resumedArgs.includes('model_reasoning_effort="xhigh"'));
  assert.equal(resumedArgs[resumedArgs.indexOf("-i") + 1], "/tmp/shot.png");
  const tieredExecArgs = codexExecArgs({ serviceTier: "priority", runtimeMode: "full-access" });
  assert.ok(tieredExecArgs.includes('service_tier="priority"'));
  const resumeIdx = resumedArgs.indexOf("resume");
  assert.ok(resumeIdx > resumedArgs.indexOf("--json"), "options must precede resume <SESSION_ID>");
  assert.equal(resumedArgs[resumeIdx + 1], "thr_abc");
  assert.equal(resumedArgs.at(-1), "-");

  // Unset thinkingLevel must NOT emit model_reasoning_effort override.
  const unsetArgs = codexExecArgs({ thinkingLevel: "medium", thinkingLevelSet: false, runtimeMode: "full-access" });
  assert.equal(unsetArgs.some((a) => a.includes("model_reasoning_effort")), false);

  // Explicit "off" emits "none" only when the model advertises "none"/"off" effort support.
  const noneSupportedArgs = codexExecArgs({
    thinkingLevel: "off",
    thinkingLevelSet: true,
    supportedEfforts: ["off", "low", "medium", "high", "xhigh"],
    runtimeMode: "full-access",
  });
  assert.ok(noneSupportedArgs.includes('model_reasoning_effort="none"'));
  const noneUnsupportedArgs = codexExecArgs({
    thinkingLevel: "off",
    thinkingLevelSet: true,
    supportedEfforts: ["low", "medium", "high", "xhigh"],
    runtimeMode: "full-access",
  });
  assert.equal(noneUnsupportedArgs.some((a) => a.includes("model_reasoning_effort")), false);
  const persistentArgs = codexExecArgs({
    thinkingLevel: "persistent",
    thinkingLevelSet: true,
    supportedEfforts: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
    runtimeMode: "full-access",
  });
  assert.ok(persistentArgs.includes('model_reasoning_effort="persistent"'));
});

// ── 2. Direct Transport Client Test (INV-13 LF-only Framing) ────────────────

test("createCodexAppServerClient handshakes and preserves U+2028/U+2029 intact (INV-13)", async (t) => {
  const fixture = tempDir("pipi-codex-client-");
  const mock = writeMockCodexAppServer(fixture);
  const notifications = [];
  const client = createCodexAppServerClient({
    bin: mock.bin,
    cwd: fixture,
    env: process.env,
    onNotification: (n) => notifications.push(n),
  });
  t.after(() => client.close());

  const initRes = await client.initialize();
  assert.equal(initRes.userAgent, "codex-mock/1.0.0");
  assert.equal(client.initialized, true);

  const thread = await client.request("thread/start", { cwd: fixture });
  const done = new Promise((resolve) => {
    const check = setInterval(() => {
      if (notifications.some((n) => n.method === "turn/completed")) {
        clearInterval(check);
        resolve();
      }
    }, 10);
  });
  await client.request("turn/start", { threadId: thread.thread.id, input: [{ type: "text", text: "[unicode-sep]" }] });
  await done;
  const delta = notifications.find((n) => n.method === "item/agentMessage/delta");
  assert.equal(delta?.params?.delta, "before\u2028middle\u2029after");

  const log = mock.readLog();
  const initMsg = log.find((e) => e.event === "recv" && e.msg?.method === "initialize")?.msg;
  assert.equal(initMsg?.params?.clientInfo?.name, "pipi");
  assert.equal(initMsg?.params?.capabilities?.experimentalApi, true);
  assert.ok(log.some((e) => e.event === "recv" && e.msg?.method === "initialized"));
});

// ── 3. End-to-End Native `codex app-server` Bridge Integration Tests ────────

test("Codex ignores a fresh Default-only disk catalog and shares one live probe", async (t) => {
  const fixture = tempDir("pipi-codex-cache-");
  const mock = writeMockCodexAppServer(fixture);
  const catalogCacheFile = path.join(fixture, "catalog-cache.json");
  const codex = { models: [{ id: "default", provider: "codex", reasoning: false }], thinkingLevels: ["off"], updatedAt: Date.now() };
  fs.writeFileSync(catalogCacheFile, JSON.stringify({ version: 1, agents: { codex } }));
  const bridge = startBridge(t, mock.bin, { catalogCacheFile });
  const [{ models }, { levels }] = await Promise.all([bridge.ok("get_available_models"), bridge.ok("get_available_thinking_levels")]);
  assert.equal(models[0].id, "gpt-5.4");
  assert.ok(levels.includes("high"));
  assert.equal(mock.readLog().filter((e) => e.msg?.method === "model/list").length, 1);
  assert.ok(bridge.records.some((e) => e.type === "pipi_catalog" && e.models[0].id === "gpt-5.4"));
  await bridge.stop();
});

for (const missing of ["app-server", "model/list"]) {
  test(`Codex rediscovers models in the same session after replacing a CLI without ${missing}`, async (t) => {
    const fixture = tempDir("pipi-codex-replace-");
    const old = missing === "app-server" ? writeMockLegacyCodexExec(fixture) : writeMockCodexAppServer(fixture, { legacyModelList: true });
    const bridge = startBridge(t, old.bin);
    const { sessionId } = await bridge.ok("get_state");
    assert.deepEqual((await bridge.ok("get_available_models")).models.map((m) => m.id), ["default"]);
    await bridge.ok("get_available_thinking_levels");
    assert.equal(old.readLog().filter((e) => e.mode === "app-server" || e.event === "spawn").length, 1);

    const upgraded = writeMockCodexAppServer(tempDir("pipi-codex-new-"));
    fs.renameSync(upgraded.bin, old.bin);
    const { models } = await bridge.ok("get_available_models");
    assert.equal(models[0].id, "gpt-5.4");
    assert.equal((await bridge.ok("get_state")).sessionId, sessionId);
    assert.ok(bridge.records.some((e) => e.type === "models_changed"));
    assert.equal(upgraded.readLog().filter((e) => e.event === "spawn").length, 1);
    await bridge.stop();
  });
}

test("a verified Codex rescan during a failing probe retries an unchanged launcher", async (t) => {
  const dir = tempDir("pipi-codex-shim-");
  const mock = writeMockCodexAppServer(dir);
  const launcher = path.join(dir, "launcher.mjs");
  fs.writeFileSync(launcher, `#!/usr/bin/env node
import fs from "node:fs";
if (!fs.existsSync("first-launch")) {
  fs.writeFileSync("first-launch", "");
  process.exit(1);
}
await import("./mock-codex.mjs");
`, { mode: 0o755 });
  const bridge = startBridge(t, launcher);
  const first = bridge.ok("get_available_models");
  const rescan = bridge.ok("get_available_models", { verified: true });
  assert.equal((await first).models[0].id, "default");
  assert.equal((await rescan).models[0].id, "gpt-5.4");
  assert.equal(mock.readLog().filter((e) => e.event === "spawn").length, 1);
  await bridge.stop();
});

test("Codex defers replacing an old server until the active turn finishes, then resumes its thread", async (t) => {
  const old = writeMockCodexAppServer(tempDir("pipi-codex-old-"), { legacyModelList: true });
  const bridge = startBridge(t, old.bin);
  await bridge.ok("get_available_models");
  await bridge.ok("prompt", { message: "[hold-for-steer]" });
  await bridge.waitUntil(() => bridge.records.some((r) => r.assistantMessageEvent?.delta === "working..."));
  const upgraded = writeMockCodexAppServer(tempDir("pipi-codex-upgrade-"));
  fs.renameSync(upgraded.bin, old.bin);
  assert.equal((await bridge.ok("get_available_models")).models[0].id, "default");
  assert.equal(upgraded.readLog().length, 0);
  await bridge.ok("steer", { message: "finish" });
  await bridge.waitUntil(() => bridge.records.some((r) => r.type === "models_changed"));
  assert.ok(bridge.records.some((r) => r.type === "agent_settled" && !r.aborted));
  assert.ok(bridge.records.some((r) => r.assistantMessageEvent?.delta === " steered:finish"));
  await bridge.ok("prompt", { message: "continue" });
  await bridge.waitUntil(() => bridge.records.filter((r) => r.type === "agent_settled").length === 2);
  assert.equal(upgraded.readLog().find((e) => e.msg?.method === "thread/resume")?.msg.params.threadId, "thr_1");
  await bridge.stop();
});

test("Codex app-server: model/list, streaming deltas, localImage, MCP, persistent thread, xhigh/persistent effort, and token usage", async (t) => {
  const fixture = tempDir("pipi-codex-e2e-");
  const mock = writeMockCodexAppServer(fixture);
  const bridge = startBridge(
    t,
    mock.bin,
    {
      orchestratorUrl: "http://127.0.0.1:19888/mcp",
      orchestratorToken: "tok-123",
    },
    { CODEX_API_KEY: "sk-codex-only" },
  );

  // 1. Model & thinking level discovery via `model/list`
  const { models } = await bridge.ok("get_available_models");
  assert.deepEqual(
    models.map((m) => m.id),
    ["gpt-5.4", "gpt-5.3-codex-mini"],
  );
  const { levels } = await bridge.ok("get_available_thinking_levels");
  assert.deepEqual(levels, ["off", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);

  // Select xhigh and verify it is preserved on turn/start
  await bridge.ok("set_thinking_level", { level: "xhigh" });

  // 2. Turn 1 with inline base64 image -> materialized to mediaCacheDir -> sent as localImage
  await bridge.ok("prompt", {
    message: "Inspect this screenshot",
    images: [{ type: "image", data: TINY_PNG_B64, mimeType: "image/png" }],
  });
  await bridge.waitUntil(() => bridge.records.filter((r) => r.type === "agent_settled").length >= 1, "turn 1 settled");

  // Verify streaming deltas, no duplication on item/completed, live tool_execution_update, MCP structuredContent, and usage
  const textDeltas = bridge.records
    .filter((r) => r.type === "message_update" && r.assistantMessageEvent?.type === "text_delta")
    .map((r) => r.assistantMessageEvent.delta)
    .join("");
  assert.match(textDeltas, /^Hello with-image:.*\.png effort=xhigh$/);

  const thinkDeltas = bridge.records
    .filter((r) => r.type === "message_update" && r.assistantMessageEvent?.type === "thinking_delta")
    .map((r) => r.assistantMessageEvent.delta)
    .join("");
  assert.equal(thinkDeltas, "Thinking hard");

  const toolUpdates = bridge.records.filter((r) => r.type === "tool_execution_update" && r.toolCallId === "c1");
  assert.ok(toolUpdates.length >= 2, "commandExecution/outputDelta streamed tool_execution_update events");
  const mcpEnd = bridge.records.find((r) => r.type === "tool_execution_end" && r.toolCallId === "m1");
  assert.equal(mcpEnd?.result?.details?.pipiMedia, true);
  assert.ok(bridge.records.some((r) => r.type === "tool_execution_end" && r.toolCallId === "w1" && r.toolName === "web_search"));

  const stats1 = await bridge.ok("get_session_stats");
  assert.deepEqual(stats1.tokens, { input: 800, output: 80, cacheRead: 400, cacheWrite: 0, total: 1280 });
  assert.equal(stats1.contextUsage.tokens, 1280);
  assert.equal(stats1.contextUsage.contextWindow, 400000);

  // 3. Turn 2 reuses the SAME app-server process and thread with the persistent effort!
  await bridge.ok("set_thinking_level", { level: "persistent" });
  await bridge.ok("prompt", { message: "Second turn" });
  await bridge.waitUntil(() => bridge.records.filter((r) => r.type === "agent_settled").length >= 2, "turn 2 settled");

  const log = mock.readLog();
  const spawns = log.filter((e) => e.event === "spawn");
  assert.equal(spawns.length, 1, "app-server process is long-lived across catalog + turns");
  assert.equal(spawns[0].codexKey, "sk-codex-only", "CODEX_API_KEY passed cleanly");
  assert.equal(spawns[0].pipiToken, "tok-123", "PIPI_ORCHESTRATOR_TOKEN passed to app-server");
  assert.ok(spawns[0].argv.includes('mcp_servers.pipi.url="http://127.0.0.1:19888/mcp"'));

  const threadStarts = log.filter((e) => e.event === "recv" && e.msg?.method === "thread/start");
  assert.equal(threadStarts.length, 1, "second turn reuses persistent thread");
  assert.ok(threadStarts[0].msg.params.developerInstructions.includes("session_start"), "orchestration prompt injected via developerInstructions");

  const turnStarts = log.filter((e) => e.event === "recv" && e.msg?.method === "turn/start");
  assert.equal(turnStarts.length, 2);
  const localImg = turnStarts[0].msg.params.input.find((i) => i.type === "localImage");
  assert.ok(localImg && fs.existsSync(localImg.path), "localImage materialized to readable file on disk");
  assert.equal(turnStarts[0].msg.params.effort, "xhigh");
  assert.equal(turnStarts[1].msg.params.effort, "persistent");

  const stats2 = await bridge.ok("get_session_stats");
  assert.deepEqual(stats2.tokens, { input: 1600, output: 160, cacheRead: 800, cacheWrite: 0, total: 2560 });

  await bridge.stop();
});

test("Codex app-server: transient willRetry error surfaces auto_retry_start/end and does not kill turn", async (t) => {
  const fixture = tempDir("pipi-codex-retry-");
  const mock = writeMockCodexAppServer(fixture);
  const bridge = startBridge(t, mock.bin);

  await bridge.ok("prompt", { message: "[retry-then-ok]" });
  await bridge.waitUntil(() => bridge.records.some((r) => r.type === "agent_settled"), "retry turn settled");

  const retryStart = bridge.records.find((r) => r.type === "auto_retry_start");
  const retryEnd = bridge.records.find((r) => r.type === "auto_retry_end");
  const assistant = bridge.records.find((r) => r.type === "message_end" && r.message?.role === "assistant");
  assert.equal(retryStart?.attempt, 1);
  assert.equal(retryStart?.maxAttempts, 5);
  assert.equal(retryEnd?.success, true);
  assert.equal(assistant?.message?.stopReason, "stop");
  assert.equal(assistant?.message?.content?.[0]?.text, "Recovered!");
  await bridge.stop();
});

test("Codex app-server: approval dialogs (v2 + legacy v1) and auto-accept-edits policy", async (t) => {
  const fixture = tempDir("pipi-codex-approval-");
  const mock = writeMockCodexAppServer(fixture);
  const bridge = startBridge(t, mock.bin, { runtimeMode: "approval-required" });

  await bridge.ok("prompt", { message: "[approval-flow]" });

  // 1st dialog: commandExecution -> acceptForSession
  await bridge.waitUntil(() => bridge.records.some((r) => r.type === "extension_ui_request" && r.method === "confirm"), "cmd confirm");
  const d1 = bridge.records.find((r) => r.type === "extension_ui_request" && r.method === "confirm");
  assert.match(d1.title, /rm -rf build/);
  bridge.sendRaw({ type: "extension_ui_response", id: d1.id, confirmed: true, session: true });

  // 2nd dialog: fileChange -> decline
  await bridge.waitUntil(
    () => bridge.records.filter((r) => r.type === "extension_ui_request" && r.method === "confirm").length >= 2,
    "file confirm",
  );
  const d2 = bridge.records.filter((r) => r.type === "extension_ui_request" && r.method === "confirm")[1];
  bridge.sendRaw({ type: "extension_ui_response", id: d2.id, confirmed: false });

  // 3rd dialog: legacy v1 execCommandApproval -> approved
  await bridge.waitUntil(
    () => bridge.records.filter((r) => r.type === "extension_ui_request" && r.method === "confirm").length >= 3,
    "legacy cmd confirm",
  );
  const d3 = bridge.records.filter((r) => r.type === "extension_ui_request" && r.method === "confirm")[2];
  bridge.sendRaw({ type: "extension_ui_response", id: d3.id, confirmed: true });

  await bridge.waitUntil(() => bridge.records.some((r) => r.type === "agent_settled"), "approval turn settled");
  const assistant = bridge.records.find((r) => r.type === "message_end" && r.message?.role === "assistant");
  assert.equal(assistant?.message?.content?.[0]?.text, "decisions=acceptForSession,decline,approved");

  // Switch to auto-accept-edits: fileChange auto-accepts without prompting, while commands still prompt!
  await bridge.ok("set_runtime_mode", { mode: "auto-accept-edits" });
  const beforeConfirms = bridge.records.filter((r) => r.type === "extension_ui_request" && r.method === "confirm").length;
  await bridge.ok("prompt", { message: "[approval-flow]" });

  // Only 2 confirms should pop (v2 cmd + v1 cmd); v2 fileChange is auto-accepted!
  await bridge.waitUntil(
    () => bridge.records.filter((r) => r.type === "extension_ui_request" && r.method === "confirm").length >= beforeConfirms + 1,
    "auto-accept cmd 1",
  );
  const d4 = bridge.records.filter((r) => r.type === "extension_ui_request" && r.method === "confirm")[beforeConfirms];
  bridge.sendRaw({ type: "extension_ui_response", id: d4.id, confirmed: true });

  await bridge.waitUntil(
    () => bridge.records.filter((r) => r.type === "extension_ui_request" && r.method === "confirm").length >= beforeConfirms + 2,
    "auto-accept legacy cmd",
  );
  const d5 = bridge.records.filter((r) => r.type === "extension_ui_request" && r.method === "confirm")[beforeConfirms + 1];
  bridge.sendRaw({ type: "extension_ui_response", id: d5.id, confirmed: true });

  await bridge.waitUntil(() => bridge.records.filter((r) => r.type === "agent_settled").length >= 2, "auto-accept turn settled");
  const confirmsAfter = bridge.records.filter((r) => r.type === "extension_ui_request" && r.method === "confirm").length;
  assert.equal(confirmsAfter, beforeConfirms + 2, "fileChange approval was auto-accepted without UI prompt");
  const assistant2 = bridge.records.filter((r) => r.type === "message_end" && r.message?.role === "assistant")[1];
  assert.equal(assistant2?.message?.content?.[0]?.text, "decisions=accept,accept,approved");
  await bridge.stop();
});

test("Codex app-server: item/tool/requestUserInput maps to pipi form dialog and returns structured answers", async (t) => {
  const fixture = tempDir("pipi-codex-form-");
  const mock = writeMockCodexAppServer(fixture);
  const bridge = startBridge(t, mock.bin);

  await bridge.ok("prompt", { message: "[user-input]" });
  await bridge.waitUntil(() => bridge.records.some((r) => r.type === "extension_ui_request" && r.method === "form"), "form dialog");
  const form = bridge.records.find((r) => r.type === "extension_ui_request" && r.method === "form");
  assert.equal(form.fields.length, 1);
  assert.equal(form.fields[0].id, "q_env");
  assert.equal(form.fields[0].kind, "choice");
  assert.equal(form.fields[0].other?.id, "q_env__other");

  bridge.sendRaw({ type: "extension_ui_response", id: form.id, answers: { q_env: "staging" } });
  await bridge.waitUntil(() => bridge.records.some((r) => r.type === "agent_settled"), "form turn settled");
  const assistant = bridge.records.find((r) => r.type === "message_end" && r.message?.role === "assistant");
  assert.equal(assistant?.message?.content?.[0]?.text, "picked:staging");
  await bridge.stop();
});

test("Codex app-server: mid-turn turn/steer, turn/interrupt (abort), and thread/resume on switch_session", async (t) => {
  const fixture = tempDir("pipi-codex-steer-");
  const mock = writeMockCodexAppServer(fixture);
  const bridge = startBridge(t, mock.bin);

  // 1. Mid-turn steer
  await bridge.ok("prompt", { message: "[hold-for-steer]" });
  await bridge.waitUntil(
    () => bridge.records.some((r) => r.type === "message_update" && r.assistantMessageEvent?.delta === "working..."),
    "turn started streaming",
  );
  await bridge.ok("steer", { message: "pivot to plan B" });
  await bridge.waitUntil(() => bridge.records.filter((r) => r.type === "agent_settled").length >= 1, "steered turn settled");
  const steered = bridge.records.filter((r) => r.type === "message_end").map((r) => r.message);
  assert.deepEqual(steered.map((m) => [m.role, m.content[0].text]), [
    ["user", "[hold-for-steer]"], ["assistant", "working..."],
    ["user", "pivot to plan B"], ["assistant", " steered:pivot to plan B"],
  ]);
  const { sessionFile } = await bridge.ok("get_state");
  const disk = fs.readFileSync(sessionFile, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line))
    .filter((row) => row.type === "message").map((row) => row.message);
  assert.deepEqual(disk, steered);

  // 2. Mid-turn abort via turn/interrupt
  await bridge.ok("prompt", { message: "[hold-for-steer]" });
  await bridge.waitUntil(
    () => bridge.records.filter((r) => r.type === "message_update" && r.assistantMessageEvent?.delta === "working...").length >= 2,
    "second turn streaming",
  );
  await bridge.ok("abort");
  await bridge.waitUntil(() => bridge.records.filter((r) => r.type === "agent_settled").length >= 2, "aborted turn settled");
  const assistant2 = bridge.records.filter((r) => r.type === "message_end" && r.message?.role === "assistant").at(-1);
  assert.equal(assistant2?.message?.stopReason, "aborted");

  // 3. Persist session file, switch to new session, switch back -> calls thread/resume with saved threadId!
  const state = await bridge.ok("get_state");
  assert.ok(state.sessionFile);
  await bridge.ok("new_session");
  await bridge.ok("switch_session", { sessionPath: state.sessionFile });
  await bridge.ok("prompt", { message: "After resume" });
  await bridge.waitUntil(() => bridge.records.filter((r) => r.type === "agent_settled").length >= 3, "resumed turn settled");

  const log = mock.readLog();
  assert.ok(log.some((e) => e.event === "recv" && e.msg?.method === "turn/steer" && e.msg.params.expectedTurnId === "turn_1"));
  assert.ok(log.some((e) => e.event === "recv" && e.msg?.method === "turn/interrupt" && e.msg.params.turnId === "turn_2"));
  assert.ok(log.some((e) => e.event === "recv" && e.msg?.method === "thread/resume" && e.msg.params.threadId === "thr_1"));
  await bridge.stop();
});

test("Codex app-server: serviceTier modelConfig inherits, switches mid-session, resets, and persists on resume", async (t) => {
  const fixture = tempDir("pipi-codex-service-tier-");
  const mock = writeMockCodexAppServer(fixture);
  const bridge = startBridge(t, mock.bin, {}, { MOCK_CODEX_CONFIG_SERVICE_TIER: "ultrafast" });

  await bridge.ok("get_available_models");
  const initial = await bridge.ok("get_state");
  const speed = initial.modelConfigs?.find((cfg) => cfg.id === "serviceTier");
  assert.equal(speed?.name, "Speed");
  assert.equal(speed?.currentValue, "ultrafast", "config/read's valid global tier is reflected in the picker");
  assert.deepEqual(speed?.options?.map((option) => option.value), ["default", "priority", "ultrafast"]);
  assert.equal(speed?.options?.find((option) => option.value === "priority")?.name, "Fast");

  // No pipi-session override yet: inherit Codex's global config by omitting the field.
  await bridge.ok("prompt", { message: "inherit tier" });
  await bridge.waitUntil(() => bridge.records.filter((r) => r.type === "agent_settled").length >= 1, "inherited turn settled");

  // Mid-session changes affect subsequent turn/start calls on the same thread.
  await bridge.ok("set_model_config", { configId: "serviceTier", value: "priority" });
  await bridge.ok("prompt", { message: "fast tier" });
  await bridge.waitUntil(() => bridge.records.filter((r) => r.type === "agent_settled").length >= 2, "fast turn settled");
  assert.equal((await bridge.ok("get_state")).modelConfigs?.[0]?.currentValue, "priority");

  await bridge.ok("set_model_config", { configId: "serviceTier", value: "default" });
  await bridge.ok("prompt", { message: "standard tier" });
  await bridge.waitUntil(() => bridge.records.filter((r) => r.type === "agent_settled").length >= 3, "standard turn settled");
  assert.equal((await bridge.ok("get_state")).modelConfigs?.[0]?.currentValue, "default");

  // Save a non-default pick in the pipi session header, then resume the Codex thread with it.
  await bridge.ok("set_model_config", { configId: "serviceTier", value: "priority" });
  const state = await bridge.ok("get_state");
  assert.ok(state.sessionFile);
  await bridge.ok("new_session");
  await bridge.ok("switch_session", { sessionPath: state.sessionFile });
  assert.equal((await bridge.ok("get_state")).modelConfigs?.[0]?.currentValue, "priority");
  await bridge.ok("prompt", { message: "resumed fast tier" });
  await bridge.waitUntil(() => bridge.records.filter((r) => r.type === "agent_settled").length >= 4, "resumed fast turn settled");

  const log = mock.readLog();
  const threadStarts = log.filter((e) => e.event === "recv" && e.msg?.method === "thread/start");
  const threadResumes = log.filter((e) => e.event === "recv" && e.msg?.method === "thread/resume");
  const turnStarts = log.filter((e) => e.event === "recv" && e.msg?.method === "turn/start");
  assert.equal(threadStarts.length, 1, "speed changes never restart the Codex thread");
  assert.equal(threadResumes.length, 1);
  assert.equal(turnStarts.length, 4);
  assert.equal(Object.hasOwn(turnStarts[0].msg.params, "serviceTier"), false, "no explicit pipi choice inherits config/catalog");
  assert.equal(turnStarts[1].msg.params.serviceTier, "priority");
  assert.equal(Object.hasOwn(turnStarts[2].msg.params, "serviceTier"), true, "explicit Standard must reset the sticky tier");
  assert.equal(turnStarts[2].msg.params.serviceTier, null);
  assert.equal(threadResumes[0].msg.params.serviceTier, "priority");
  assert.equal(turnStarts[3].msg.params.serviceTier, "priority");
  await bridge.stop();
});

test("Codex app-server: initial serviceTier choice reaches the first thread and obsolete ids stay off the wire", async (t) => {
  const fixture = tempDir("pipi-codex-tier-initial-");
  const mock = writeMockCodexAppServer(fixture);
  const bridge = startBridge(t, mock.bin, { initialChoice: { modelConfigs: { serviceTier: "priority" } } });
  await bridge.ok("get_available_models");
  await bridge.ok("prompt", { message: "first fast turn" });
  await bridge.waitUntil(() => bridge.records.filter((r) => r.type === "agent_settled").length >= 1, "initial fast turn settled");
  let log = mock.readLog();
  assert.equal(log.find((e) => e.event === "recv" && e.msg?.method === "thread/start")?.msg?.params?.serviceTier, "priority");
  assert.equal(log.find((e) => e.event === "recv" && e.msg?.method === "turn/start")?.msg?.params?.serviceTier, "priority");
  await bridge.stop();

  const badFixture = tempDir("pipi-codex-tier-invalid-");
  const badMock = writeMockCodexAppServer(badFixture);
  const badBridge = startBridge(t, badMock.bin, { initialChoice: { modelConfigs: { serviceTier: "obsolete-tier" } } });
  await badBridge.ok("get_available_models");
  await badBridge.ok("prompt", { message: "invalid persisted tier" });
  await badBridge.waitUntil(() => badBridge.records.filter((r) => r.type === "agent_settled").length >= 1, "invalid tier turn settled");
  log = badMock.readLog();
  const badTurn = log.find((e) => e.event === "recv" && e.msg?.method === "turn/start");
  assert.equal(Object.hasOwn(badTurn.msg.params, "serviceTier"), false, "unsupported persisted ids are never sent");
  assert.equal((await badBridge.ok("get_state")).modelConfigs?.[0]?.currentValue, "priority", "invalid selection falls back to the model default");
  await badBridge.stop();
});

// ── 4. Automatic `codex exec` Fallback + All 6 Bug Fixes ────────────────────

test("Codex fallback to fixed codex exec: stdin '-', -i image, no -s on resume, guarded xhigh, transient errors, web_search/todo_list", async (t) => {
  const fixture = tempDir("pipi-codex-exec-fallback-");
  const mock = writeMockLegacyCodexExec(fixture);
  const bridge = startBridge(t, mock.bin, { runtimeMode: "auto-accept-edits" });

  // Turn 1: prompt starts with `-` (Markdown list!), carries image, transient error, thinkingLevel unset
  const dashPrompt = "- first item\n- second item [transient-error]";
  await bridge.ok("prompt", {
    message: dashPrompt,
    images: [{ type: "image", data: TINY_PNG_B64, mimeType: "image/png" }],
  });
  await bridge.waitUntil(() => bridge.records.filter((r) => r.type === "agent_settled").length >= 1, "exec turn 1 settled");

  const retryStart = bridge.records.find((r) => r.type === "auto_retry_start");
  const retryEnd = bridge.records.find((r) => r.type === "auto_retry_end");
  assert.equal(retryStart?.attempt, 1);
  assert.equal(retryEnd?.success, true);
  assert.ok(bridge.records.some((r) => r.type === "tool_execution_end" && r.toolName === "web_search"));
  assert.ok(bridge.records.some((r) => r.type === "tool_execution_end" && r.toolName === "todo_list"));
  const assistant1 = bridge.records.find((r) => r.type === "message_end" && r.message?.role === "assistant");
  assert.equal(assistant1?.message?.stopReason, "stop");
  assert.equal(assistant1?.message?.content?.find((b) => b.type === "text")?.text, `stdin=${dashPrompt}`);

  // Turn 2: set xhigh and resume thread! Must NOT pass -s, must put options before resume <id> -, must preserve xhigh!
  await bridge.ok("set_thinking_level", { level: "xhigh" });
  await bridge.ok("prompt", { message: "--looks-like-a-flag" });
  await bridge.waitUntil(() => bridge.records.filter((r) => r.type === "agent_settled").length >= 2, "exec turn 2 settled");

  const assistant2 = bridge.records.filter((r) => r.type === "message_end" && r.message?.role === "assistant")[1];
  assert.equal(assistant2?.message?.stopReason, "stop");
  assert.equal(assistant2?.message?.content?.find((b) => b.type === "text")?.text, "stdin=--looks-like-a-flag");

  const log = mock.readLog();
  const execCalls = log.filter((e) => e.mode === "exec");
  assert.equal(execCalls.length, 2);

  // Turn 1 checks
  assert.equal(execCalls[0].stdin, dashPrompt);
  assert.equal(execCalls[0].argv.at(-1), "-");
  assert.equal(execCalls[0].argv.includes("-s"), false);
  assert.ok(execCalls[0].argv.includes('sandbox_mode="workspace-write"'));
  assert.equal(execCalls[0].argv.some((a) => a.includes("model_reasoning_effort")), false, "unset thinking level does not override effort");
  const imgIdx = execCalls[0].argv.indexOf("-i");
  assert.ok(imgIdx >= 0 && fs.existsSync(execCalls[0].argv[imgIdx + 1]), "-i passes materialized image file path");

  // Turn 2 resume checks
  assert.equal(execCalls[1].stdin, "--looks-like-a-flag");
  assert.equal(execCalls[1].argv.includes("-s"), false, "exec resume never passes -s");
  assert.equal(execCalls[1].argv.includes("--sandbox"), false, "exec resume never passes --sandbox");
  assert.ok(execCalls[1].argv.includes('model_reasoning_effort="xhigh"'), "xhigh is preserved and not downgraded");
  const resumeIdx = execCalls[1].argv.indexOf("resume");
  assert.ok(resumeIdx > execCalls[1].argv.indexOf("--json"));
  assert.equal(execCalls[1].argv[resumeIdx + 1], "exec_thr_1");
  assert.equal(execCalls[1].argv.at(-1), "-");

  await bridge.stop();
});
