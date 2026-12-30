// Universal RPC bridge for external coding agents (`Claude Code`, `Codex`, `OpenCode`, `Cursor`, `ACP`):
//
//   node sidecar/external-agent.mjs <json-config>
//
// Speaks Pi's exact JSONL RPC protocol on stdin/stdout (one JSON object per LF-terminated
// line, command responses correlated by `id`, `agent_settled` at turn end), so pipi's
// QuickJS `PiClient`, `Transcript`, streaming deltas, approvals, and session persistence
// work identically across every external coding agent!
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import v8 from "node:v8";
import vm from "node:vm";
import { formAnswerText, formContent, parseAcpForm } from "./acp-form.mjs";
import {
  buildCodexServiceTierConfig,
  buildCodexTurnInput,
  CODEX_SERVICE_TIER_CONFIG_ID,
  codexExecArgs,
  codexRuntimePolicy,
  codexServiceTierWireValue,
  createCodexAppServerClient,
  formatCodexUserInputResponse,
  normalizeCodexEffort,
  normalizeCodexModels,
  parseCodexApprovalRequest,
  parseCodexTokenUsage,
  parseCodexTransientError,
  parseCodexUserInputQuestions,
} from "./codex-app-server.mjs";
import { dedupeErrorEchoContent } from "./error-echo.mjs";
import { buildExternalOrchestrationPrompt } from "./pipi-capabilities.mjs";
import {
  acpCostPart,
  acpMetaSample,
  acpPromptPart,
  addInto,
  claudeAssistantSample,
  claudeResultParts,
  codexTurnPart,
  cursorResultPart,
  dropLegacyUsage,
  fromUsage,
  isBlank,
  openCodeStepPart,
  tally,
  tokensOf,
  toUsage,
  ZERO_USAGE,
} from "./agent-usage.mjs";
import { agentAuthEnv, childEnv, detachRemainder, detachSlice, detachString, ensureDir, externalSessionsBase, externalSessionsDir, killProcessTree, resolveAgentApiKey, resolveBinary, resolveMcpStdioCommand, shellForCommand, spawnBinary, pipiNodeExecutable } from "./env-paths.mjs";
import { materializeMediaCache, mediaCacheDirFor } from "./media-cache.mjs";
import { buildVersionFingerprint, isDefaultModelOnly } from "./probe-agents-core.mjs";
import { readEdits } from "./message-edits.mjs";
import { DEFAULT_TAIL_TURNS, assistantTextKeys, corruptedReconcileIndexes, healExternalSessionFile, isCanonicalTurnBoundary, tailMessagesByTurns } from "./session-heal.mjs";
import { titleWords } from "./session-index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mcpStdioScript = path.join(__dirname, "pipi-mcp-stdio.mjs");

/**
 * The last `tailMessages` of a flat message stream, pulled back to a whole
 * turn: the first kept message is the user prompt (or a turn start), never a
 * tool result or half a multi-call round. When the whole stream is one turn
 * larger than the window, all of it is kept rather than a cut in its middle.
 */
export function tailMessagesAtTurnBoundary(messages, tailMessages) {
  const limit = Number.isFinite(tailMessages) ? Math.max(1, Math.floor(tailMessages)) : undefined;
  if (!Array.isArray(messages)) return { messages: [] };
  if (limit === undefined || messages.length <= limit) return { messages };
  let start = messages.length - limit;
  while (start > 0 && !isCanonicalTurnBoundary(messages, start)) start--;
  if (start <= 0) return { messages };
  return { messages: messages.slice(start), truncatedHead: true };
}

/** `tailMessagesByTurns` plus whether the array itself contained the requested number of whole turns. */
function tailMessagesByTurnsCovered(messages, tailTurns = 12) {
  const wanted = Math.max(1, Math.floor(tailTurns));
  let turns = 0;
  let startIndex = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (isCanonicalTurnBoundary(messages, i) && ++turns === wanted) {
      startIndex = i;
      break;
    }
  }
  return {
    messages: startIndex ? messages.slice(startIndex) : messages,
    startIndex,
    truncatedHead: startIndex > 0,
    totalMessages: messages.length,
    covered: turns >= wanted,
  };
}

export const BUILTIN_ACP_PRESETS = {
  devin: { binary: "devin", args: ["acp"], envVar: "DEVIN_API_KEY" },
  gemini: { binary: "gemini", args: ["--experimental-acp"], envVar: "GEMINI_API_KEY" },
  copilot: { binary: "copilot", args: ["--acp"], envVar: "COPILOT_GITHUB_TOKEN" },
  grok: { binary: "grok", args: ["--no-auto-update", "agent", "--no-leader", "stdio"], envVar: "XAI_API_KEY" },
  goose: { binary: "goose", args: ["acp"] },
  kimi: { binary: "kimi", args: ["acp"], envVar: "MOONSHOT_API_KEY" },
  qwen: { binary: "qwen", args: ["--acp"], envVar: "DASHSCOPE_API_KEY" },
  minimax: { binary: "mcode", fallbackBinaries: ["minimax-code"], args: ["acp"], envVar: "MINIMAX_API_KEY" },
  qoder: { binary: "qodercli", fallbackBinaries: ["qoder"], args: ["--acp"], envVar: "QODER_PERSONAL_ACCESS_TOKEN" },
  dsh: { binary: "dsh", args: ["--profile", "acp"], envVar: "DEEPSEEK_API_KEY" },
  // Plain `acp`: --process-per-session wedged requests when the front exited and
  // a session worker inherited its pipes, and pipi already gives each session
  // its own agy process, so the extra isolation only added failure modes.
  antigravity: {
    binary: "agy",
    fallbackBinaries: ["agy_acp_server"],
    args: ["acp"],
    env: {
      GOMEMLIMIT: "256MiB",
      GOGC: "50",
      ...(process.platform === "darwin" ? { MallocSpaceEfficient: "1" } : {}),
    },
  },
  hermes: { binary: "hermes", args: ["acp"] },
  kiro: { binary: "kiro-cli", fallbackBinaries: ["kiro"], args: ["acp"] },
  droid: { binary: "droid", args: ["acp"], envVar: "FACTORY_API_KEY" },
  amp: { binary: "amp-acp", args: [], envVar: "AMP_API_KEY" },
  cline: { binary: "cline", args: ["--acp"], envVar: "CLINE_API_KEY" },
  muse: { binary: "muse", fallbackBinaries: ["muse-acp"], args: ["acp"], envVar: "META_API_KEY", env: { MUSE_EXPERIMENTAL_ACP: "on" } },
  fx: { binary: "fx", args: ["acp"], envVar: "AI_GATEWAY_API_KEY" },
  omp: { binary: "omp", args: ["acp"] },
  vibe: { binary: "vibe-acp", args: [], envVar: "MISTRAL_API_KEY" },
  auggie: { binary: "auggie", args: ["--acp"], envVar: "AUGMENT_SESSION_AUTH", env: { AUGMENT_DISABLE_AUTO_UPDATE: "1" } },
  junie: { binary: "junie", args: ["--acp=true"], envVar: "JUNIE_API_KEY" },
  kilo: { binary: "kilo", fallbackBinaries: ["kilocode"], args: ["acp"], envVar: "KILO_API_KEY" },
  openhands: { binary: "openhands", args: ["acp"], envVar: "LLM_API_KEY" },
};

export function acpPresetEnv(preset, env = process.env) {
  if (!preset?.env) return undefined;
  return Object.fromEntries(Object.entries(preset.env).filter(([key]) => env[key] === undefined));
}

export const BUILTIN_ENV_VARS = {
  claude: "ANTHROPIC_API_KEY",
  codex: "OPENAI_API_KEY",
  cursor: "CURSOR_API_KEY",
  opencode: "OPENCODE_API_KEY",
  ...Object.fromEntries(Object.entries(BUILTIN_ACP_PRESETS).filter(([, v]) => v.envVar).map(([k, v]) => [k, v.envVar])),
};

export const AGENT_NAMES = {
  claude: "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  cursor: "Cursor",
  devin: "Devin",
  gemini: "Gemini CLI",
  copilot: "GitHub Copilot",
  grok: "Grok",
  goose: "Goose",
  kimi: "Kimi Code",
  qwen: "Qwen Code",
  minimax: "MiniMax Code",
  qoder: "Qoder CLI",
  dsh: "DeepSeek Harness",
  antigravity: "Antigravity",
  hermes: "Hermes",
  kiro: "Kiro",
  droid: "Factory Droid",
  amp: "Amp",
  cline: "Cline",
  muse: "Muse Code",
  fx: "fx",
  omp: "Oh My Pi",
  vibe: "Mistral Vibe",
  auggie: "Auggie",
  junie: "JetBrains Junie",
  kilo: "Kilo Code",
  openhands: "OpenHands",
};

const SESSION_LOAD_CHUNK_BYTES = 128 * 1024;
const SESSION_LOAD_GC_LINE_BYTES = 1024 * 1024;
const SESSION_LOAD_GC_INTERVAL_BYTES = 4 * 1024 * 1024;

let bulkLoadGcFn;
function collectBulkLoadGarbage() {
  try {
    if (bulkLoadGcFn === undefined) {
      if (typeof globalThis.gc === "function") {
        bulkLoadGcFn = globalThis.gc;
      } else {
        v8.setFlagsFromString("--expose_gc");
        const fn = vm.runInNewContext("gc");
        bulkLoadGcFn = typeof fn === "function" ? fn : null;
      }
    }
    if (bulkLoadGcFn) bulkLoadGcFn();
  } catch {
    bulkLoadGcFn = null;
  }
}

export const PERSISTED_TOOL_RESULT_TEXT_MAX_BYTES = 256 * 1024;

function utf8Prefix(buffer, maxBytes) {
  let end = Math.min(buffer.length, Math.max(0, Math.floor(maxBytes)));
  while (end > 0 && end < buffer.length && (buffer[end] & 0xc0) === 0x80) end--;
  return buffer.subarray(0, end);
}

function utf8Suffix(buffer, maxBytes) {
  let start = Math.max(0, buffer.length - Math.max(0, Math.floor(maxBytes)));
  while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) start++;
  return buffer.subarray(start);
}

function persistedOmissionNotice(omittedBytes) {
  return `\n… [${omittedBytes} bytes of tool output omitted from the persisted session] …\n`;
}

/**
 * Caps one tool-result text payload before it becomes a JSONL row, preserving
 * both edges of the log (the command/error context is usually at one of them)
 * without ever cutting through a UTF-8 code point. The live message object is
 * not mutated; only `serializedMessageLine` uses this bounded copy.
 */
export function truncateToolResultTextForPersistence(text, maxBytes = PERSISTED_TOOL_RESULT_TEXT_MAX_BYTES) {
  if (typeof text !== "string") return text;
  const limit = Math.max(0, Math.floor(Number(maxBytes) || PERSISTED_TOOL_RESULT_TEXT_MAX_BYTES));
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= limit) return text;
  let notice = persistedOmissionNotice(bytes.length);
  let head = Buffer.alloc(0);
  let tail = Buffer.alloc(0);
  let omitted = bytes.length;
  for (let pass = 0; pass < 8; pass++) {
    const bodyBudget = Math.max(0, limit - Buffer.byteLength(notice, "utf8"));
    head = utf8Prefix(bytes, Math.ceil(bodyBudget / 2));
    tail = utf8Suffix(bytes, Math.floor(bodyBudget / 2));
    omitted = bytes.length - head.length - tail.length;
    const nextNotice = persistedOmissionNotice(omitted);
    if (nextNotice === notice) break;
    notice = nextNotice;
  }
  return `${head.toString("utf8")}${notice}${tail.toString("utf8")}`;
}

function toolResultMessageForPersistence(message) {
  if (message?.role !== "toolResult") return message;
  if (typeof message.content === "string") {
    const text = truncateToolResultTextForPersistence(message.content);
    return text === message.content ? message : { ...message, content: text };
  }
  if (!Array.isArray(message.content)) return message;
  let changed = false;
  const content = message.content.map((block) => {
    if (block?.type !== "text" || typeof block.text !== "string") return block;
    const text = truncateToolResultTextForPersistence(block.text);
    if (text === block.text) return block;
    changed = true;
    return { ...block, text };
  });
  return changed ? { ...message, content } : message;
}

export function createExternalAgentSession(config = {}, { emit: emitHookOption, onExit: onExitHook, onStderr: onStderrHook, onChildProcess: onChildProcessHook } = {}) {
  const emitHook = typeof emitHookOption === "function" ? emitHookOption : () => {};
  const reportStderr = (text) => {
    if (typeof onStderrHook !== "function") return;
    try {
      onStderrHook(String(text));
    } catch {}
  };
  const reportChildProcess = (action, child) => {
    if (typeof onChildProcessHook !== "function" || !Number.isInteger(child?.pid) || child.pid <= 0) return;
    try {
      onChildProcessHook({ action, pid: child.pid, pgid: child.pid });
    } catch {}
  };
  let closed = false;
  let exitNotified = false;
const cwd = path.resolve(config.cwd || process.cwd());
const agentId = config.agentId || "claude";
const driver = config.driver || agentId;
let runtimeMode = config.runtimeMode || "full-access";
const isSubagent = !!config.isSubagent;
const orchestratorUrl = config.orchestratorUrl || process.env.PIPI_ORCHESTRATOR_URL || "";
const orchestratorToken = config.orchestratorToken || process.env.PIPI_ORCHESTRATOR_TOKEN || "";
const forceStdioMcp = () => process.env.PIPI_FORCE_STDIO_MCP === "1";
const hasPipiMcp = () => !isSubagent && Boolean(orchestratorUrl && orchestratorToken);
const catalogCacheFile = typeof config.catalogCacheFile === "string" ? config.catalogCacheFile : "";
const SHARED_CATALOG_TTL_MS = 10 * 60_000;

const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const zeroUsage = ZERO_USAGE;

// Ambient Google/Gemini credentials would silently leak an account or profile
// into a session the user configured differently (as T3 Code's adapter does) —
// agy sessions run without them unless the key itself is pipi's configured one.
const AGY_AMBIENT_ENV = [
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GEMINI_HOME",
];

function agentRuntimeEnv(extra = {}) {
  const envVar = config.customAgent?.envVar || BUILTIN_ENV_VARS[agentId];
  let auth;
  if (!config.customAgent?.envVar && agentId === "codex") {
    if (process.env.CODEX_API_KEY) {
      auth = { CODEX_API_KEY: process.env.CODEX_API_KEY };
    } else if (process.env.OPENAI_API_KEY) {
      auth = { OPENAI_API_KEY: process.env.OPENAI_API_KEY };
    } else {
      const found = resolveAgentApiKey("codex", "CODEX_API_KEY") || resolveAgentApiKey("codex", "OPENAI_API_KEY");
      auth = found ? { OPENAI_API_KEY: found.key, CODEX_API_KEY: found.key } : {};
    }
  } else {
    auth = agentAuthEnv(agentId, envVar);
  }
  const env = childEnv({ ...auth, ...extra });
  if (agentId === "antigravity") {
    for (const key of AGY_AMBIENT_ENV) {
      if (key === envVar || auth[key] !== undefined) continue;
      delete env[key];
    }
  }
  return env;
}

/**
 * Drivers whose prompt transport carries image content blocks: ACP sends them
 * in `session/prompt`, Claude Code takes them in a stream-json user message on
 * stdin, and Codex takes local image paths via `app-server` (`localImage`) or
 * `codex exec -i`. OpenCode and Cursor still go out as a text-only CLI argument.
 */
const IMAGE_DRIVERS = new Set(["acp", "claude", "codex"]);

/**
 * The only honest pre-connect entry: "the engine's own configured default".
 * Real model catalogs are adopted at runtime — ACP agents advertise them on
 * `session/new` (`models.availableModels`, or Devin-style `configOptions` also
 * pushed live via `config_option_update`), and Claude Code is asked directly
 * through its stream-json `initialize` control request (probeClaude below).
 * No fabricated lists.
 */
function engineDefaultModel() {
  const name = config.customAgent?.name || AGENT_NAMES[agentId] || agentId;
  return {
    id: "default",
    name: `${name} Default`,
    api: driver === "acp" ? "acp" : agentId,
    provider: agentId,
    reasoning: false,
    input: IMAGE_DRIVERS.has(driver) ? ["text", "image"] : ["text"],
    cost: zeroCost,
  };
}

function initialModels() {
  if (driver === "acp" && config.customAgent) {
    const m = config.customAgent.defaultModel || "default";
    return [
      {
        id: m,
        name: config.customAgent.defaultModel || `${config.customAgent.name} Default`,
        api: "acp",
        provider: config.customAgent.id || "acp",
        reasoning: false,
        input: ["text", "image"],
        cost: zeroCost,
      },
    ];
  }
  return [engineDefaultModel()];
}

const availableModels = initialModels();
let reportedModels = [];
let currentModel = availableModels[0];
let thinkingLevel = "medium";
// False until the user (or a loaded session's header) picks a thinking depth:
// while unset, ACP sessions keep their own advertised effort instead of a pipi default.
let thinkingLevelSet = false;
/** Preferred model handed in by the daemon for a fresh/standby session; applied as soon as real models land. */
let pendingInitialModel =
  config.initialChoice?.model && typeof config.initialChoice.model.id === "string" && config.initialChoice.model.id
    ? { provider: String(config.initialChoice.model.provider || ""), id: String(config.initialChoice.model.id) }
    : undefined;
/** True once the bridge seeded real models from the daemon's shared disk cache (so catalog reads never block). */
let catalogSeededFromCache = false;
/** Cached thinking levels from the daemon's shared disk cache, used until live ACP negotiation reports its own. */
let cachedThinkingLevels = undefined;

function initialCodexServiceTier(modelConfigs) {
  if (driver !== "codex") return undefined;
  const value = modelConfigs?.[CODEX_SERVICE_TIER_CONFIG_ID];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** The user's pipi-session service-tier pick; `undefined` inherits Codex thread/config/catalog defaults. */
let codexServiceTier = initialCodexServiceTier(config.initialChoice?.modelConfigs);

const MODEL_EFFORT_SUFFIXES = ["xhigh", "minimal", "low", "medium", "high", "max", "off"];

function modelMatchKey(value) {
  return String(value || "").trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

function looseModelRef(provider, modelId) {
  let id = String(modelId || "").trim();
  let source = String(provider || "").trim();
  if (!source) {
    const slash = id.indexOf("/");
    if (slash > 0 && slash < id.length - 1) {
      source = id.slice(0, slash).trim();
      id = id.slice(slash + 1).trim();
    }
  }
  return { provider: source.toLowerCase(), id };
}

function modelProviderMatches(model, provider) {
  if (!provider) return true;
  return String(model?.provider || "").trim().toLowerCase() === provider;
}

function pickModelMatch(list, provider, predicate) {
  return list.find((m) => modelProviderMatches(m, provider) && predicate(m)) || list.find((m) => predicate(m));
}

function devinCarrierBaseKeys(model) {
  const idKey = modelMatchKey(model?.id);
  if (!idKey.endsWith("medium") || idKey.length <= "medium".length) return undefined;
  const keys = new Set([idKey.slice(0, -"medium".length)]);
  let displayKey = modelMatchKey(devinModelDisplayName(model?.name || model?.id));
  if (displayKey.endsWith("medium") && displayKey.length > "medium".length) displayKey = displayKey.slice(0, -"medium".length);
  if (displayKey) keys.add(displayKey);
  return [...keys];
}

function resolveDevinCarrierAlias(list, provider, key) {
  const scan = (models, aliases) => {
    for (const model of models) {
      const bases = devinCarrierBaseKeys(model);
      if (!bases) continue;
      if (!aliases) {
        if (bases.includes(key)) return { model };
        continue;
      }
      for (const effort of MODEL_EFFORT_SUFFIXES) {
        if (bases.some((base) => key === `${base}${effort}`)) return { model, aliasEffort: effort };
      }
    }
    return undefined;
  };
  const scoped = list.filter((m) => modelProviderMatches(m, provider));
  return scan(scoped, false) || scan(scoped, true) || scan(list, false) || scan(list, true);
}

function resolveModelReference(list, reference, options = {}) {
  if (!Array.isArray(list) || !list.length) return undefined;
  const ref = looseModelRef(reference?.provider, reference?.id);
  if (!ref.id) return undefined;
  const exact = pickModelMatch(list, ref.provider, (m) => m.id === ref.id);
  if (exact) return { model: exact };
  const key = modelMatchKey(ref.id);
  if (!key) return undefined;
  const normalized = pickModelMatch(list, ref.provider, (m) => modelMatchKey(m.id) === key);
  if (normalized) return { model: normalized };
  const displayed = pickModelMatch(list, ref.provider, (m) => modelMatchKey(m.name) === key);
  if (displayed) return { model: displayed };
  if (!options.devin) return undefined;
  return resolveDevinCarrierAlias(list, ref.provider, key);
}

function matchInitialModel(list) {
  if (!pendingInitialModel || !Array.isArray(list) || !list.length) return undefined;
  return resolveModelReference(list, pendingInitialModel, { devin: driver === "acp" && isDevinAcp() });
}

function takeInitialModel(list) {
  const resolved = matchInitialModel(list);
  if (!resolved?.model) return undefined;
  if (resolved.aliasEffort && !thinkingLevelSet) {
    thinkingLevel = resolved.aliasEffort;
    thinkingLevelSet = true;
    acpThinkingWanted = resolved.aliasEffort;
  }
  pendingInitialModel = undefined;
  return resolved.model;
}

function currentThinkingLevelsForCatalog() {
  if (driver === "acp") {
    const efforts = acpEffortLevels();
    if (efforts.length) return efforts;
    if (Array.isArray(cachedThinkingLevels) && cachedThinkingLevels.length) return cachedThinkingLevels;
    return ["off"];
  }
  if (driver === "claude" || driver === "codex") {
    const reasoningModel = currentModel?.reasoning ? currentModel : availableModels.find((m) => m.reasoning);
    if (reasoningModel) {
      const fallback = driver === "codex" ? ["low", "medium", "high", "xhigh"] : ["low", "medium", "high"];
      const efforts = Array.isArray(reasoningModel.effortLevels) && reasoningModel.effortLevels.length ? reasoningModel.effortLevels : fallback;
      const hasZero = efforts.includes("off") || efforts.includes("none");
      return hasZero ? [...new Set(efforts)] : [...new Set(["off", ...efforts])];
    }
    if (driver === "codex" && Array.isArray(cachedThinkingLevels) && cachedThinkingLevels.length) return cachedThinkingLevels;
  }
  return currentModel?.reasoning ? ["off", "low", "medium", "high"] : ["off"];
}

/**
 * Publishes the newly adopted real catalog to `pipi-daemon.mjs` (never emitted when
 * running standalone without `catalogCacheFile`). The daemon caches it on disk and
 * shares it across fresh sessions and windows.
 */
function emitCatalogSnapshot() {
  if (!catalogCacheFile) return;
  if (!availableModels.length) return;
  // Never overwrite a real cached catalog with the single pre-connect placeholder.
  if (isDefaultModelOnly(availableModels) && !agentCommands.length) return;
  emit({
    type: "pipi_catalog",
    agentId,
    models: availableModels,
    thinkingLevels: currentThinkingLevelsForCatalog(),
    // Always send the array (even empty) so the shared catalog cache clears a
    // selector that an older catalog or another session shape advertised.
    modelConfigs: sessionModelConfigs,
    ...(agentCommands.length ? { commands: agentCommands } : {}),
  });
}
let steeringMode = "one-at-a-time";
let followUpMode = "one-at-a-time";
let autoCompactionEnabled = true;

let sessionId = crypto.randomUUID();
let sessionName = undefined;
let sessionFile = undefined;
let nativeThreadId = undefined; // Claude session_id / Codex thread_id / ACP sessionId
let messages = [];
// Logical transcript indexes count every message ever appended. `messages` is
// only the persisted tail window: logical index N lives at `messages[N -
// droppedHeadCount]` once the head has been dropped.
let droppedHeadCount = 0;
let messageCounts = { userMessages: 0, assistantMessages: 0, toolCalls: 0, toolResults: 0, totalMessages: 0 };
let sessionFirstMessage = undefined;
let sessionCreatedAt = undefined;
// The logical index at which the currently open turn started. That suffix is
// never dropped: background results may still mutate its tool blocks, and a
// reattaching client must see the whole live turn.
let activeMemoryTurn = undefined; // {epoch, index}
let isStreaming = false;
let turnPromise = undefined;
let activeSubTurn = undefined;
let sessionEpoch = 0;
let activeChild = undefined;
let abortRequested = false;
let queuedSteering = [];
let queuedFollowUp = [];
// A queued steering message interrupted the in-flight turn; it (not the abort)
// owns the next turn, so the drain below must run even though the turn ended
// aborted — steering by interrupt-restart for engines without native mid-turn
// injection.
let steerInterrupt = false;
// What the engine reported for this session (`agent-usage.mjs`): the sum of the
// usage on its assistant messages and of `sessionUsageEntries`, the Pi-format
// `usage` entries for work that left no message (a run cut short before any
// reply, a result that came after the turn's answer).
let sessionUsage = tally();
let sessionUsageEntries = [];
// The engine's own running total for `nativeThreadId` at the last reading — what
// the next reading is measured against (Claude's per-model session total, Codex's
// thread total, ACP's session cost). Saved with the session: the engine's total
// outlives this process.
let usageBaseline = undefined;
// What the last model request held in context, and the window an ACP agent
// reported with it (Claude's is adopted onto the model: `adoptClaudeModelUsage`).
let contextTokens = undefined;
let contextWindow = undefined;

function resetSessionUsage() {
  sessionUsage = tally();
  sessionUsageEntries = [];
  usageBaseline = undefined;
  contextTokens = undefined;
  contextWindow = undefined;
  acpUsage = undefined;
}

function totalMessageCount() {
  return droppedHeadCount + messages.length;
}

function blankMessageCounts() {
  return { userMessages: 0, assistantMessages: 0, toolCalls: 0, toolResults: 0, totalMessages: 0 };
}

function titleTextOf(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.find((block) => block?.type === "text" && typeof block.text === "string")?.text || "";
}

function accountSessionMessage(message) {
  messageCounts.totalMessages++;
  if (message?.role === "user") {
    messageCounts.userMessages++;
    if (sessionFirstMessage === undefined) sessionFirstMessage = detachSlice(titleWords(titleTextOf(message)), 0, 240);
  } else if (message?.role === "assistant") {
    messageCounts.assistantMessages++;
    if (Array.isArray(message.content)) {
      for (const block of message.content) if (block?.type === "toolCall") messageCounts.toolCalls++;
    }
  } else if (message?.role === "toolResult") {
    messageCounts.toolResults++;
  }
  if (sessionCreatedAt === undefined && message?.timestamp !== undefined) sessionCreatedAt = message.timestamp;
}

function resetMessageAccounting(list = []) {
  messageCounts = blankMessageCounts();
  sessionFirstMessage = undefined;
  sessionCreatedAt = undefined;
  for (const message of list) accountSessionMessage(message);
}

/** Append is the single mutation point for the logical transcript tail. */
function appendSessionMessage(message) {
  messages.push(message);
  accountSessionMessage(message);
  return message;
}

function beginMemoryTurn(epoch, index = totalMessageCount()) {
  if (!activeMemoryTurn || activeMemoryTurn.epoch !== epoch) {
    activeMemoryTurn = { epoch, index };
    return;
  }
  activeMemoryTurn.index = Math.min(activeMemoryTurn.index, index);
}

function endMemoryTurn(epoch) {
  if (activeMemoryTurn?.epoch === epoch) activeMemoryTurn = undefined;
}

/** Usage that belongs to no message: kept as a Pi `usage` entry in the session file. */
function recordUsageEntry(usage, kind) {
  if (usage === ZERO_USAGE) return;
  sessionUsageEntries.push({ type: "usage", timestamp: new Date().toISOString(), kind, provider: currentModel.provider, model: currentModel.id, usage });
  addInto(sessionUsage, fromUsage(usage));
}

// Bridge dialog id → the agent's outstanding JSON-RPC request and its response encoder.
const pendingUiRequests = new Map();

const MEMORY_WIRE_PAYLOAD_CHARS = 256 * 1024;

function capWireValue(value, budget, depth = 0, key = "") {
  if (typeof value === "string") {
    if ((key === "data" || key === "blob") && value.length <= 8 * 1024 * 1024) return value;
    if (value.length <= budget.remaining) {
      budget.remaining -= value.length;
      return value;
    }
    const room = Math.max(0, budget.remaining);
    budget.remaining = 0;
    if (key === "data" || key === "blob") return `[${value.length} characters omitted from the live stream; complete payload is in the session file]`;
    if (!room) return "… [truncated in live stream; complete payload is in the session file]";
    return `${detachString(value.slice(0, Math.max(0, room - 96)))}\n… [truncated in live stream; complete payload is in the session file]`;
  }
  if (!value || typeof value !== "object" || depth >= 12) return value;
  if (Array.isArray(value)) {
    let out;
    for (let index = 0; index < value.length; index++) {
      let child = value[index];
      if (budget.remaining <= 0) child = "… [truncated in live stream; complete payload is in the session file]";
      else {
        const capped = capWireValue(child, budget, depth + 1);
        if (budget.remaining <= 0 && index + 1 < value.length) {
          child = capped;
          if (!out) out = value.slice(0, index);
          out.push(child, "… [truncated in live stream; complete payload is in the session file]");
          break;
        }
        child = capped;
      }
      if (child !== value[index] && !out) out = value.slice(0, index);
      if (out) out.push(child);
    }
    return out ?? value;
  }
  let out;
  for (const [childKey, child] of Object.entries(value)) {
    let capped = child;
    if (budget.remaining <= 0) capped = undefined;
    else capped = capWireValue(child, budget, depth + 1, childKey);
    if (capped !== child && !out) out = { ...value };
    if (out) {
      if (capped === undefined) delete out[childKey];
      else out[childKey] = capped;
    }
  }
  if (out && budget.remaining <= 0) out.truncated = true;
  return out ?? value;
}

function capWirePayload(value) {
  return capWireValue(value, { remaining: MEMORY_WIRE_PAYLOAD_CHARS });
}

function capWireMessage(message) {
  if (!message || typeof message !== "object") return message;
  return {
    ...message,
    ...(message.content !== undefined ? { content: capWirePayload(message.content) } : {}),
    ...(message.details !== undefined ? { details: capWirePayload(message.details) } : {}),
  };
}

function capWireRecord(record) {
  switch (record?.type) {
    case "message_end":
      return { ...record, message: capWireMessage(record.message) };
    case "message_update":
      return { ...record, assistantMessageEvent: capWirePayload(record.assistantMessageEvent) };
    case "tool_execution_start":
      return { ...record, args: capWirePayload(record.args) };
    case "tool_execution_update":
      return { ...record, partialResult: capWirePayload(record.partialResult) };
    case "tool_execution_end":
      return { ...record, result: capWirePayload(record.result) };
    default:
      return record;
  }
}

function emit(record) {
  if (closed) return;
  try {
    emitHook(capWireRecord(record));
  } catch (error) {
    reportStderr(`external-agent emit failed: ${error instanceof Error ? error.message : String(error)}\n`);
  }
}

/**
 * A write to a child that just died surfaces as an `error` event on its stdin
 * (EPIPE), not as a throw — and an unhandled one ends this bridge, taking the
 * session with it. The child's own `close`/`error` already says what happened.
 */
function guardStdin(child) {
  child.stdin?.on("error", () => {});
  return child;
}

// ── The agent's own slash commands ───────────────────────────────────────────────
// Only what the engine itself reports: ACP's `available_commands_update`
// (`{name, description, input: {hint}}`) and Claude Code's `initialize` answer
// (`commands: [{name, description, argumentHint}]`). Either is run the way the
// engine documents: `/name args` as the prompt's text. The other drivers report
// none, and get none — pipi's own commands (`/delegate`, `/parallel`, …) are
// the client's and never pass through here.
let agentCommands = [];

function adoptCommands(reported) {
  const next = [];
  for (const c of Array.isArray(reported) ? reported : []) {
    const name = String(c?.name ?? "").trim().replace(/^\//, "");
    if (!name || /\s/.test(name) || next.some((known) => known.name === name)) continue;
    // A skill's description can run to a page: the menu shows a line.
    const description = typeof c?.description === "string" ? c.description.trim().split("\n")[0].slice(0, 200) : "";
    const hint = typeof c?.argumentHint === "string" ? c.argumentHint.trim() : typeof c?.input?.hint === "string" ? c.input.hint.trim() : "";
    next.push({ name, ...(description ? { description } : {}), source: "agent", ...(hint ? { argumentHint: hint } : {}) });
  }
  if (JSON.stringify(next) === JSON.stringify(agentCommands)) return;
  agentCommands = next;
  emit({ type: "commands_changed" });
  emitCatalogSnapshot();
}

const PIPI_MCP_TOOLS = new Set([
  "agents_list",
  "workspaces_list",
  "sessions_list",
  "session_read",
  "session_send",
  "session_start",
  "session_stop",
  "message_edit",
  "persona_create",
  "persona_update",
  "present_files",
  "triggers_list",
  "events_recent",
  "trigger_create",
  "trigger_update",
  "trigger_delete",
  "trigger_test",
  "automations",
  "event_emit",
  "pipi_manage",
]);

const ACP_TOOL_VERB_RE = /^(?:running|run|calling|call|using|use|invoking|invoke|executing|execute|tool)\s*:?\s+/i;

/**
 * Recognizes pipi's own MCP tools regardless of how each harness namespaces or
 * formats them (`present_files`, `mcp__pipi__present_files`, Antigravity's
 * `Run mcp_pipi_present_files`, `pipi:present_files`, etc.).
 */
function canonicalPipiToolName(raw) {
  const s = String(raw || "").trim();
  if (!s) return undefined;
  const withoutVerb = s.replace(ACP_TOOL_VERB_RE, "").trim().replace(/\?+$/, "").trim();
  if (PIPI_MCP_TOOLS.has(withoutVerb.toLowerCase())) return withoutVerb.toLowerCase();
  const extract = (value) => {
    const lower = value.toLowerCase();
    let m = /^mcp__[^_]+__(.+)$/.exec(lower);
    if (m) return m[1];
    m = /^mcp[:/.][^:/.]+[:/.](.+)$/.exec(lower);
    if (m) return m[1];
    m = /^mcp_(?:pipi|t3[-_]code)_(.+)$/.exec(lower);
    if (m) return m[1];
    m = /^(?:pipi|t3[-_]code)(?:__|[:/.]|_)(.+)$/.exec(lower);
    if (m) return m[1];
    return undefined;
  };
  const candidate = (extract(s) ?? extract(withoutVerb) ?? withoutVerb.toLowerCase()).replace(/[\s-]+/g, "_");
  if (PIPI_MCP_TOOLS.has(candidate)) return candidate;
  if (/^(?:mcp_[a-z0-9-]+_|[a-z0-9._-]+(?:__|:))present[-_\s]files$/.test(withoutVerb.toLowerCase())) return "present_files";
  return undefined;
}

function normalizeToolName(raw) {
  const s = String(raw || "tool").trim();
  switch (s) {
    case "Bash":
    case "shell":
    case "command_execution":
    case "execute_command":
      return "bash";
    case "Read":
    case "read_file":
      return "read";
    case "Write":
    case "write_file":
      return "write";
    case "Edit":
    case "MultiEdit":
    case "file_change":
      return "edit";
    case "Grep":
      return "grep";
    case "Glob":
      return "find";
    case "LS":
      return "ls";
    default: {
      const pipiTool = canonicalPipiToolName(s);
      if (pipiTool) return pipiTool;
      return s
        .replace(/^(?:(?:running|run|calling|call|using|use)\s+)?mcp__(?:pipi|t3[-_]code)__/i, "")
        .replace(/^(?:(?:running|run|calling|call|using|use)\s+)?mcp_(?:pipi|t3[-_]code)_/i, "");
    }
  }
}

// ── Session Persistence (compatible with list-sessions.mjs) ─────────────────
//
// The `.jsonl` is the header (line 0) plus one line per message and usage
// entry; saves append what is new instead of rewriting history. The header
// fields that change every turn — `context`, `usageBaseline`, `modified` —
// live in `<file>.state.json`, a few hundred bytes rewritten per save, and
// load merges them back over the header. A structural header change
// (name/model/driver/…) still rewrites the whole file; `flushed` tracks
// what is on disk so that stays rare.
let flushed = undefined; // {key, messages, usage, bytes, headerBytes} — what the .jsonl holds
let flushedState = undefined; // serialized .state.json contents last written
let messagesDirty = false; // an already-written message changed in place
let messagesDirtyGen = 0; // increments for every in-place dirty mutation, including one during a rewrite
function markMessagesDirty() {
  messagesDirty = true;
  messagesDirtyGen++;
}
let saveChain = Promise.resolve(); // saves never overlap
let reportedSessionFile;
let appendHandle; // reused O_APPEND handle while the file is only growing
let appendInFlight; // {file, fromMessages, fromUsage, messages, usage, bytes, writing, cancelled, adopted}
let rewriteInFlight; // a staged full rewrite owns the file until it settles
let saveSoonTimer; // one trailing coalescing timer for streaming saves
const SAVE_SOON_MS = 180;
const HEADER_PAD_BYTES = 4096;

const MEMORY_TOOL_OUTPUT_CHARS = 16 * 1024;
const MEMORY_MEDIA_DATA_CHARS = 64 * 1024;
// 140 sits inside the required 120–160 live-view window. Tests may install a
// private override to measure the unbounded baseline; production config never
// documents or exposes it.
const configuredMemoryWindow = Number(config.memoryWindowMessages);
const MEMORY_MESSAGE_WINDOW_MESSAGES = Number.isFinite(configuredMemoryWindow)
  ? Math.max(0, Math.min(1000, Math.floor(configuredMemoryWindow)))
  : 140;
const memoryTrimmedMessages = new WeakSet();

function trimMemoryText(text, limit = MEMORY_TOOL_OUTPUT_CHARS) {
  if (typeof text !== "string" || text.length <= limit) return text;
  return `${detachString(text.slice(0, limit))}\n… [trimmed in memory; the complete output is in the session file]`;
}

function trimMemoryStringsDeep(value, limit = MEMORY_TOOL_OUTPUT_CHARS, depth = 0) {
  if (!value || typeof value !== "object" || depth > 4) return false;
  let changed = false;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      if (typeof item === "string" && item.length > limit) {
        value[i] = trimMemoryText(item, limit);
        changed = true;
      } else if (item && typeof item === "object" && trimMemoryStringsDeep(item, limit, depth + 1)) {
        changed = true;
      }
    }
    return changed;
  }
  for (const key of Object.keys(value)) {
    const item = value[key];
    if (typeof item === "string" && item.length > limit) {
      value[key] = trimMemoryText(item, limit);
      changed = true;
    } else if (item && typeof item === "object" && trimMemoryStringsDeep(item, limit, depth + 1)) {
      changed = true;
    }
  }
  return changed;
}

/** Where this bridge's copies of image bytes live: the daemon's own cache, or the default home's when run alone. */
const mediaCacheDir =
  typeof config.mediaCacheDir === "string" && config.mediaCacheDir
    ? config.mediaCacheDir
    : mediaCacheDirFor(process.env.PIPI_HOME || path.join(os.homedir(), ".pipi"));

/**
 * The file a block's inline picture can be read back from, or `undefined` when
 * it cannot be cached: a payload that fails to land stays in memory rather
 * than leave an image block with nothing to draw.
 */
async function cacheInlineImage(data, mimeType) {
  try {
    const cached = await materializeMediaCache(mediaCacheDir, data, mimeType);
    return cached.path;
  } catch {
    return undefined;
  }
}

/**
 * Lets an image block's bytes leave memory — but only by giving the block the
 * cache file that stands for them (`cachePath`). A history read after the
 * trim then still finds the picture to draw (`imageBlocksOf` in
 * `pi/transcript.ts` keeps a block by its data or by its path), instead of
 * handing the app an empty image block that draws a `1 image` pill in place of
 * the thumbnail the switch's first frame had.
 */
async function materializeImageBlockData(block, { force = false } = {}) {
  if (!block || typeof block !== "object") return false;
  let changed = false;
  const inline = async (data, mimeType, stamp) => {
    if (typeof data !== "string" || (!force && data.length <= MEMORY_MEDIA_DATA_CHARS)) return false;
    const cachePath = await cacheInlineImage(data, mimeType);
    if (!cachePath) return false;
    stamp(cachePath);
    return true;
  };
  if (block.type === "image" && typeof block.data === "string") {
    if (await inline(block.data, block.mimeType, (cachePath) => {
      block.cachePath = cachePath;
      delete block.data;
    })) changed = true;
  }
  if (block.type === "image" && block.source && typeof block.source === "object" && typeof block.source.data === "string") {
    if (await inline(block.source.data, block.source.media_type, (cachePath) => {
      block.cachePath = cachePath;
      delete block.source.data;
    })) changed = true;
  }
  return changed;
}

/**
 * Materializes every inline image before a newly written JSONL line is
 * serialized. The line then names a content-addressed cache file instead of
 * duplicating the image bytes into the transcript; if the cache write fails,
 * the inline payload stays as the correctness fallback.
 */
async function materializeMessageMediaForPersistence(message) {
  if (!message || typeof message !== "object" || !Array.isArray(message.content)) return false;
  let changed = false;
  for (const block of message.content) {
    if (await materializeImageBlockData(block, { force: true })) changed = true;
  }
  return changed;
}

/**
 * Lets an image block's bytes leave memory — but only by giving the block the
 * cache file that stands for them (`cachePath`). A history read after the
 * trim then still finds the picture to draw (`imageBlocksOf` in
 * `pi/transcript.ts` keeps a block by its data or by its path), instead of
 * handing the app an empty image block that draws a `1 image` pill in place of
 * the thumbnail the switch's first frame had.
 */
async function trimMediaDataForMemory(block) {
  if (!block || typeof block !== "object") return false;
  let changed = await materializeImageBlockData(block);
  if (block.type === "audio" && typeof block.data === "string" && block.data.length > MEMORY_MEDIA_DATA_CHARS) {
    delete block.data;
    changed = true;
  }
  if (block.source && typeof block.source === "object" && typeof block.source.data === "string" && block.type !== "image" && block.source.data.length > MEMORY_MEDIA_DATA_CHARS) {
    delete block.source.data;
    changed = true;
  }
  if (block.resource && typeof block.resource === "object") {
    if (typeof block.resource.data === "string" && block.resource.data.length > MEMORY_MEDIA_DATA_CHARS) {
      delete block.resource.data;
      changed = true;
    }
    if (typeof block.resource.blob === "string" && block.resource.blob.length > MEMORY_MEDIA_DATA_CHARS) {
      delete block.resource.blob;
      changed = true;
    }
  }
  return changed;
}

/**
 * Drops heavyweight payloads only after their JSONL line exists on disk. The
 * in-memory transcript is a live-view cache; the session file remains the full
 * authoritative history, and rewrites reuse the original disk line for a
 * trimmed message so compaction never writes the cropped copy back.
 */
async function trimMessageForMemory(message) {
  if (!message || typeof message !== "object" || memoryTrimmedMessages.has(message)) return false;
  // Assistant messages carrying still-running background tool calls can have
  // their `background` flag cleared when the late result lands; leave those
  // objects intact until the background call settles.
  if (message.role === "assistant" && Array.isArray(message.content) && message.content.some((block) => block?.type === "toolCall" && block.background)) return false;
  let changed = false;
  if (message.role === "toolResult") {
    if (Array.isArray(message.content)) {
      for (const block of message.content) {
        if (block?.type === "text" && typeof block.text === "string" && block.text.length > MEMORY_TOOL_OUTPUT_CHARS) {
          block.text = trimMemoryText(block.text);
          changed = true;
        }
      }
    }
    if (message.details && typeof message.details === "object") {
      if (trimMemoryStringsDeep(message.details, MEMORY_TOOL_OUTPUT_CHARS)) changed = true;
    }
  } else if (message.role === "assistant" && Array.isArray(message.content)) {
    for (const block of message.content) {
      if (block?.type === "thinking" && typeof block.thinking === "string" && block.thinking.length > MEMORY_TOOL_OUTPUT_CHARS) {
        block.thinking = trimMemoryText(block.thinking);
        changed = true;
      } else if (block?.type === "toolCall" && block.arguments && typeof block.arguments === "object") {
        if (trimMemoryStringsDeep(block.arguments, MEMORY_TOOL_OUTPUT_CHARS)) changed = true;
      }
    }
  }
  if (Array.isArray(message.content)) {
    for (const block of message.content) {
      if (await trimMediaDataForMemory(block)) changed = true;
    }
  }
  if (changed) memoryTrimmedMessages.add(message);
  return changed;
}

function scheduleTrimPersistedMessages(uptoLogical) {
  const endLogical = Math.min(Math.max(0, uptoLogical || 0), totalMessageCount());
  const count = Math.max(0, endLogical - droppedHeadCount);
  if (!count) return;
  const candidates = [];
  for (let logical = droppedHeadCount; logical < endLogical; logical++) {
    candidates.push([logical, messages[logical - droppedHeadCount]]);
  }
  const timer = setTimeout(() => {
    // One message at a time: an image's cache file is written before its bytes leave memory.
    void (async () => {
      for (const [logical, message] of candidates) {
        const memoryIndex = logical - droppedHeadCount;
        if (memoryIndex >= 0 && messages[memoryIndex] === message) await trimMessageForMemory(message);
      }
    })().catch(() => undefined);
  }, 0);
  timer.unref?.();
}

function turnBoundaryBeforeOrAt(list, index) {
  let start = Math.max(0, Math.min(index, list.length - 1));
  while (start > 0 && !isCanonicalTurnBoundary(list, start)) start--;
  return start;
}

function turnBoundaryAtOrAfter(list, index) {
  let start = Math.max(0, index);
  while (start < list.length && !isCanonicalTurnBoundary(list, start)) start++;
  return start;
}

/** Earliest in-memory turn that must stay whole because it can still change or stream. */
function protectedMemoryTurnPosition(list) {
  let protect;
  if (activeMemoryTurn) {
    const position = activeMemoryTurn.index - droppedHeadCount;
    if (position < 0) return -1;
    if (position < list.length) protect = turnBoundaryBeforeOrAt(list, position);
  }
  for (let index = 0; index < list.length; index++) {
    const message = list[index];
    if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
    if (!message.content.some((block) => block?.type === "toolCall" && block.background)) continue;
    const turnStart = turnBoundaryBeforeOrAt(list, index);
    protect = protect === undefined ? turnStart : Math.min(protect, turnStart);
    break;
  }
  return protect;
}

/**
 * Chooses a turn-boundary split at or after the ideal tail-window start. If
 * the live/background turn begins inside that tail, the split moves backward:
 * dropping any part of that turn would strand a mutable `background` block or
 * make a reattached client reconstruct a partial turn.
 */
function memoryWindowStart(list) {
  if (!MEMORY_MESSAGE_WINDOW_MESSAGES || list.length <= MEMORY_MESSAGE_WINDOW_MESSAGES) return 0;
  const target = list.length - MEMORY_MESSAGE_WINDOW_MESSAGES;
  let start = turnBoundaryAtOrAfter(list, target);
  if (start >= list.length) {
    const before = turnBoundaryBeforeOrAt(list, target);
    start = before > 0 || isCanonicalTurnBoundary(list, 0) ? before : target;
  }
  const protect = protectedMemoryTurnPosition(list);
  if (protect !== undefined) {
    if (protect < 0) return 0;
    if (start > protect) start = turnBoundaryBeforeOrAt(list, protect);
  }
  return start;
}

/**
 * Drops only rows whose logical indexes are already present in the session
 * file. The file stays authoritative; the in-memory array is a bounded live
 * tail over it. Returns the number of rows forgotten by memory.
 */
function dropPersistedMemoryHead() {
  if (!MEMORY_MESSAGE_WINDOW_MESSAGES || !flushed) return 0;
  const persistedMemoryCount = Math.max(0, Math.min(messages.length, flushed.messages - droppedHeadCount));
  if (persistedMemoryCount <= MEMORY_MESSAGE_WINDOW_MESSAGES) return 0;
  let start = memoryWindowStart(messages);
  if (start > persistedMemoryCount) start = turnBoundaryBeforeOrAt(messages, persistedMemoryCount);
  if (start <= 0 || start > persistedMemoryCount) return 0;
  messages = messages.slice(start);
  droppedHeadCount += start;
  return start;
}

function closeAppendHandle() {
  const handle = appendHandle;
  appendHandle = undefined;
  return handle ? handle.close().catch(() => undefined) : Promise.resolve();
}

function closeAppendHandleSync() {
  const handle = appendHandle;
  appendHandle = undefined;
  if (!handle) return;
  // `FileHandle` has no synchronous close. Every sync flush either closes the
  // handle before its own write or leaves an in-flight append alone; this
  // asynchronous invalidation keeps a stale descriptor from outliving close().
  void handle.close().catch(() => undefined);
}

/** One reused O_APPEND handle instead of open/write/close per message burst. */
async function appendSessionChunk(chunk, targetFile = sessionFile, range = appendInFlight) {
  try {
    appendHandle ??= await fsp.open(targetFile, "a", 0o600);
    // A close/flush that ran while `open` was pending owns the tail now.
    if (closed || range?.cancelled) {
      await closeAppendHandle();
      return false;
    }
    if (range) range.writing = true;
    await appendHandle.appendFile(chunk, "utf8");
    return true;
  } catch {
    await closeAppendHandle();
    if (closed || range?.cancelled) return false;
    // The rare fallback stays synchronous: a path-based async append could be
    // opened after close() renamed a fresh transcript over this one.
    fs.appendFileSync(targetFile, chunk, { encoding: "utf8", mode: 0o600 });
    return true;
  }
}

function cancelSaveSoon() {
  if (!saveSoonTimer) return;
  clearTimeout(saveSoonTimer);
  saveSoonTimer = undefined;
}

/**
 * Coalesce streaming saves: a burst of checkpoints writes once after a short
 * trailing window.  Turn-end and explicit saves stay immediate and cancel the
 * timer, so the file is current before any handshake or read.
 */
function saveExternalSessionSoon() {
  // The very first save establishes `sessionFile`; callers (and the daemon's
  // attach handshake) read that path immediately, so it is never coalesced.
  if (!sessionFile || !flushed) {
    void saveExternalSession().catch(() => undefined);
    return;
  }
  if (saveSoonTimer) return;
  const epoch = sessionEpoch;
  saveSoonTimer = setTimeout(() => {
    saveSoonTimer = undefined;
    if (epoch !== sessionEpoch) return;
    void saveExternalSession().catch(() => undefined);
  }, SAVE_SOON_MS);
  saveSoonTimer.unref?.();
}

function saveExternalSession() {
  cancelSaveSoon();
  const run = saveChain.then(() => saveExternalSessionNow(), () => saveExternalSessionNow());
  saveChain = run.then(() => undefined, () => undefined);
  return run;
}

/** The header minus the volatile fields that live in the state file. */
function stableHeaderKey(header) {
  const { usageBaseline, context, modified, ...stable } = header;
  return JSON.stringify(stable);
}

/** A header line padded to a fixed size, so a model/name change can be rewritten in place. */
function paddedHeader(header, minimum = HEADER_PAD_BYTES) {
  const line = JSON.stringify(header);
  const lineBytes = Buffer.byteLength(line, "utf8");
  const size = Math.max(minimum, lineBytes + 1);
  return { line, size, text: `${line}${" ".repeat(size - lineBytes - 1)}\n` };
}

function sessionHeader() {
  return {
    type: "pipi_external_session",
    version: 2,
    id: sessionId,
    agentId,
    driver,
    nativeThreadId,
    cwd,
    name: sessionName,
    firstMessage: sessionFirstMessage ?? "",
    model: currentModel,
    thinkingLevel,
    ...(driver === "codex" && codexServiceTier !== undefined ? { modelConfigs: { [CODEX_SERVICE_TIER_CONFIG_ID]: codexServiceTier } } : {}),
    usageBaseline,
    context: { tokens: acpUsage?.used ?? contextTokens, window: acpUsage?.size || contextWindow },
    created: (sessionCreatedAt ?? messages[0]?.timestamp) || Date.now(),
    modified: Date.now(),
  };
}

const sessionRoot = externalSessionsBase();
function sessionStatePath(file, read = false) {
  const companion = `${file}.state.json`;
  if (path.dirname(path.dirname(file)) === sessionRoot) return companion;
  const target = path.join(sessionRoot, `${crypto.createHash("sha256").update(file).digest("hex")}.state.json`);
  return read && !fs.existsSync(target) ? companion : target;
}

async function writeSessionState(volatile, file = sessionFile) {
  const text = JSON.stringify(volatile);
  if (text === flushedState) return;
  const target = sessionStatePath(file);
  const tmp = `${target}.tmp.${process.pid}`;
  try {
    await fsp.writeFile(tmp, text, { mode: 0o600 });
    await fsp.rename(tmp, target);
    flushedState = text;
  } catch {}
}

function unchangedSinceLoad() {
  return flushed?.loadedKey && !messagesDirty && flushed.messages === totalMessageCount() &&
    flushed.usage === sessionUsageEntries.length && flushed.loadedKey === stableHeaderKey(sessionHeader());
}

function stillOwnsSessionFile() {
  if (!flushed.key) return false;
  let fd;
  try {
    fd = fs.openSync(sessionFile, "r");
    const buf = Buffer.allocUnsafe(flushed.headerBytes);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const header = JSON.parse(buf.toString("utf8", 0, n));
    return ownsSessionHeader(header) && (header.id || path.basename(sessionFile, ".jsonl")) === sessionId;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function sessionFileForWrite(dir) {
  if (sessionFile && flushed && !flushed.source && !stillOwnsSessionFile()) {
    closeAppendHandleSync();
    if (!flushed.key) {
      flushed.source = sessionFile;
    } else {
      flushed = undefined;
      if (activeMemoryTurn) activeMemoryTurn.index -= droppedHeadCount;
      droppedHeadCount = 0;
      resetMessageAccounting(messages);
    }
    sessionId = crypto.randomUUID();
    sessionFile = undefined;
    flushedState = undefined;
  }
  if (flushed) flushed.loadedKey = undefined;
  return sessionFile ??= path.join(dir, `${sessionId}.pipi-agent.jsonl`);
}

async function saveExternalSessionNow() {
  if (closed || totalMessageCount() === 0 || unchangedSinceLoad()) return;
  const dir = externalSessionsDir(cwd);
  const targetFile = sessionFileForWrite(dir);
  const stale = () => closed || sessionFile !== targetFile;
  await ensureDir(dir);
  if (stale()) return;
  const header = sessionHeader();
  const key = stableHeaderKey(header);
  const stat = await fsp.stat(targetFile).catch(() => undefined);
  if (stale()) return;
  const appendable = flushed && !messagesDirty && stat && stat.size === flushed.bytes && flushed.key === key;
  if (appendable) {
    const baseMessages = flushed.messages;
    const baseUsage = flushed.usage;
    const baseBytes = flushed.bytes;
    const newMsgs = messages.slice(Math.max(0, baseMessages - droppedHeadCount));
    const newUsage = sessionUsageEntries.slice(baseUsage);
    for (const message of newMsgs) await materializeMessageMediaForPersistence(message);
    if (stale()) return;
    const messageLines = newMsgs.map((m) => serializedMessageLine(m));
    const tail = [...messageLines, ...newUsage.map((entry) => JSON.stringify(entry))];
    if (tail.length) {
      const chunk = `${tail.join("\n")}\n`;
      // Track this exact range before yielding to the filesystem: a close()
      // that flushes meanwhile must advance past it instead of appending it again.
      const range = {
        file: targetFile,
        fromMessages: baseMessages,
        fromUsage: baseUsage,
        messages: newMsgs.length,
        usage: newUsage.length,
        bytes: Buffer.byteLength(chunk),
        writing: false,
        cancelled: false,
        adopted: false,
      };
      appendInFlight = range;
      let wrote;
      try {
        wrote = await appendSessionChunk(chunk, targetFile, range);
      } finally {
        if (appendInFlight === range) appendInFlight = undefined;
      }
      if (!wrote || range.cancelled || stale()) {
        if (closed) await closeAppendHandle();
        return;
      }
      if (!range.adopted) {
        // Only the lines just written count as flushed — entries pushed while
        // the write was in flight flush on the next save.
        flushed.bytes = baseBytes + range.bytes;
        flushed.messages = baseMessages + newMsgs.length;
        flushed.usage = baseUsage + newUsage.length;
      }
    }
  } else {
    // A structural header change (model/name/thinking) with no message rewrite
    // waiting: rewrite only the padded header bytes and keep every message line
    // and its offsets intact.
    const headerLine = JSON.stringify(header);
    const headerLineBytes = Buffer.byteLength(headerLine, "utf8");
    const inPlace =
      flushed &&
      !messagesDirty &&
      stat &&
      stat.size === flushed.bytes &&
      flushed.messages === totalMessageCount() &&
      flushed.usage === sessionUsageEntries.length &&
      Number.isSafeInteger(flushed.headerBytes) &&
      flushed.headerBytes > 0 &&
      headerLineBytes + 1 <= flushed.headerBytes;
    if (inPlace) {
      await closeAppendHandle();
      if (stale()) return;
      const padded = `${headerLine}${" ".repeat(flushed.headerBytes - headerLineBytes - 1)}\n`;
      const handle = await fsp.open(targetFile, "r+");
      try {
        if (stale()) return;
        await handle.writeFile(padded, "utf8");
      } finally {
        await handle.close().catch(() => undefined);
      }
      if (stale()) return;
      flushed.key = key;
    } else {
      const dirtyGen = messagesDirtyGen;
      const rewriteMessages = messages.slice();
      const rewriteUsage = sessionUsageEntries.slice();
      const rewriteDroppedHead = droppedHeadCount;
      const rewriteTotal = rewriteDroppedHead + rewriteMessages.length;
      const flushedCount = Math.min(flushed?.messages ?? 0, rewriteTotal);
      for (const message of rewriteMessages.slice(Math.max(0, flushedCount - rewriteDroppedHead))) {
        await materializeMessageMediaForPersistence(message);
      }
      if (stale()) return;
      await closeAppendHandle();
      if (stale()) return;
      const rewrite = { file: targetFile, adopted: false };
      const staging = `${targetFile}.tmp-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      rewriteInFlight = rewrite;
      let renamed = false;
      let written;
      try {
        written = await writeSessionRewriteStreaming(flushed?.source ?? targetFile, staging, header, rewriteMessages, rewriteUsage, flushedCount, rewriteDroppedHead);
        try {
          await fsp.chmod(staging, 0o600);
        } catch {}
        // A synchronous close/flush that finished meanwhile owns the newer body:
        // this staged older snapshot must never rename over it.
        if (!rewrite.adopted && !stale()) {
          await fsp.rename(staging, targetFile);
          renamed = true;
        }
      } finally {
        if (!renamed) await fsp.unlink(staging).catch(() => undefined);
        if (rewriteInFlight === rewrite) rewriteInFlight = undefined;
      }
      if (!renamed || rewrite.adopted || stale() || !written) return;
      flushed = { key, messages: rewriteTotal, usage: rewriteUsage.length, bytes: written.bytes, headerBytes: written.block.size };
      if (messagesDirtyGen === dirtyGen) messagesDirty = false;
    }
  }
  if (stale()) return;
  await writeSessionState({ usageBaseline, context: header.context, modified: header.modified }, targetFile);
  if (stale()) return;
  scheduleTrimPersistedMessages(flushed?.messages ?? 0);
  const dropped = dropPersistedMemoryHead();
  if (dropped >= 256) collectBulkLoadGarbage();
  if (reportedSessionFile !== targetFile) {
    reportedSessionFile = targetFile;
    emit({ type: "pipi_session_file", file: targetFile });
  }
}

/**
 * The last write on the way out: synchronous, so a SIGTERM or an `exit` hook
 * never loses the trailing coalesced messages.  It mirrors the async save's
 * append/rewrite choice against the same `flushed` boundary.
 */
function flushExternalSessionSync() {
  cancelSaveSoon();
  if (totalMessageCount() === 0 || unchangedSinceLoad()) return;
  try {
    const dir = externalSessionsDir(cwd);
    sessionFileForWrite(dir);
    const header = sessionHeader();
    const key = stableHeaderKey(header);
    const stateText = JSON.stringify({ usageBaseline, context: header.context, modified: header.modified });
    const writeState = () => {
      if (!sessionFile || stateText === flushedState) return;
      const target = sessionStatePath(sessionFile);
      if (path.dirname(target) === sessionRoot) fs.mkdirSync(sessionRoot, { recursive: true });
      const tmp = `${target}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, stateText, { mode: 0o600 });
      fs.renameSync(tmp, target);
      flushedState = stateText;
    };
    const pending = appendInFlight && appendInFlight.file === sessionFile ? appendInFlight : undefined;
    const cachedRewrite = rewriteInFlight && rewriteInFlight.file === sessionFile ? rewriteInFlight : undefined;
    let baseMessages = flushed?.messages ?? 0;
    let baseUsage = flushed?.usage ?? 0;
    let baseBytes = flushed?.bytes ?? 0;
    let forceRewrite = Boolean(cachedRewrite);
    if (pending && flushed) {
      if (!pending.writing) {
        // The async append never reached the descriptor: take its lines over.
        pending.cancelled = true;
      } else {
        // It is already on its way. An atomic whole-file replace is the only
        // safe final answer: appending the newer tail first would order it
        // before the in-flight range, and appending behind it would need to
        // wait on an operation this synchronous flush cannot await.
        forceRewrite = true;
        pending.adopted = true;
        if (cachedRewrite) cachedRewrite.adopted = true;
      }
    }
    // A turn-end save already landed everything: an exit with nothing pending
    // must not touch (or create) the transcript at all.
    if (
      flushed &&
      !messagesDirty &&
      flushed.messages === totalMessageCount() &&
      flushed.usage === sessionUsageEntries.length &&
      flushed.key === key &&
      !pending?.writing
    ) {
      writeState();
      return;
    }
    fs.mkdirSync(dir, { recursive: true });
    let stat;
    try {
      stat = fs.statSync(sessionFile);
    } catch {}
    const appendable =
      !forceRewrite &&
      Boolean(flushed) &&
      (Boolean(pending?.writing) || (!messagesDirty && stat && stat.size === baseBytes && flushed.key === key));
    if (appendable) {
      const newMsgs = messages.slice(Math.max(0, baseMessages - droppedHeadCount));
      const newUsage = sessionUsageEntries.slice(baseUsage);
      const messageLines = newMsgs.map((m) => serializedMessageLine(m));
      const tail = [...messageLines, ...newUsage.map((entry) => JSON.stringify(entry))];
      if (tail.length) {
        const chunk = `${tail.join("\n")}\n`;
        fs.appendFileSync(sessionFile, chunk, { mode: 0o600 });
        flushed.bytes = baseBytes + Buffer.byteLength(chunk);
        flushed.messages = baseMessages + newMsgs.length;
        flushed.usage = baseUsage + newUsage.length;
      } else {
        flushed.bytes = baseBytes;
        flushed.messages = baseMessages;
        flushed.usage = baseUsage;
      }
      if (pending) pending.adopted = true;
    } else {
      // The handle must not be live across a truncating rewrite.
      closeAppendHandleSync();
      const rewriteMessages = messages.slice();
      const rewriteUsage = sessionUsageEntries.slice();
      const rewriteDroppedHead = droppedHeadCount;
      const rewriteTotal = rewriteDroppedHead + rewriteMessages.length;
      const flushedCount = Math.min(flushed?.messages ?? 0, rewriteTotal);
      // Stage and rename: an in-flight append/rewrite holds the old inode, so
      // its late bytes can never land on top of this newer full body.
      const staging = `${sessionFile}.tmp.${process.pid}`;
      const written = writeSessionRewriteStreamingSync(flushed?.source ?? sessionFile, staging, header, rewriteMessages, rewriteUsage, flushedCount, rewriteDroppedHead);
      try {
        fs.chmodSync(staging, 0o600);
      } catch {}
      fs.renameSync(staging, sessionFile);
      flushed = { key, messages: rewriteTotal, usage: rewriteUsage.length, bytes: written.bytes, headerBytes: written.block.size };
      messagesDirty = false;
      if (pending) pending.adopted = true;
      if (cachedRewrite) cachedRewrite.adopted = true;
    }
    writeState();
  } catch {}
  // A still-writing append closes its own handle when it resumes after close.
  if (!appendInFlight?.writing) closeAppendHandleSync();
}

function createSessionJsonlLineAssembler() {
  const decoder = new StringDecoder("utf8");
  let parts = [];
  let lineBytes = 0;
  return {
    push(source, start, end) {
      if (end <= start) return;
      lineBytes += end - start;
      const decoded = decoder.write(source.subarray(start, end));
      if (decoded) parts.push(decoded);
    },
    pendingBytes() {
      return lineBytes;
    },
    take() {
      const rest = decoder.end();
      if (rest) parts.push(rest);
      const line = parts.length <= 1 ? parts[0] || "" : parts.join("");
      parts = [];
      const bytes = lineBytes;
      lineBytes = 0;
      return { line, bytes };
    },
  };
}

async function sessionFileStamp(handle) {
  const stat = await handle.stat({ bigint: true }).catch(() => undefined);
  if (stat) return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

async function readSessionJsonlStream(targetPath, onLine, { from, captureStamp = false } = {}) {
  const fh = await fsp.open(targetPath, "r");
  const chunkBuf = Buffer.allocUnsafe(SESSION_LOAD_CHUNK_BYTES);
  const assembler = createSessionJsonlLineAssembler();
  let totalBytes = from?.offset ?? 0;
  let headerBytes = -1;
  let bytesSinceCollect = 0;
  const emitLine = async (terminated) => {
    let { line, bytes } = assembler.take();
    if (headerBytes < 0) headerBytes = bytes + (terminated ? 1 : 0);
    const start = totalBytes;
    totalBytes += bytes + (terminated ? 1 : 0);
    if (line.length) {
      const pending = onLine(line, !terminated, start);
      line = "";
      const keepReading = await pending;
      bytesSinceCollect += bytes;
      if (bytes >= SESSION_LOAD_GC_LINE_BYTES || bytesSinceCollect >= SESSION_LOAD_GC_INTERVAL_BYTES) {
        collectBulkLoadGarbage();
        bytesSinceCollect = 0;
      }
      return keepReading;
    }
  };
  try {
    const stamp = captureStamp || from ? await sessionFileStamp(fh) : undefined;
    if (from && stamp !== from.stamp) return;
    let offset = totalBytes;
    chunks: for (;;) {
      const { bytesRead } = await fh.read(chunkBuf, 0, chunkBuf.length, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
      const chunk = chunkBuf.subarray(0, bytesRead);
      let start = 0;
      for (;;) {
        const nl = chunk.indexOf(0x0a, start);
        if (nl === -1) break;
        assembler.push(chunk, start, nl);
        if ((await emitLine(true)) === false) break chunks;
        start = nl + 1;
      }
      assembler.push(chunk, start, bytesRead);
    }
    if (assembler.pendingBytes() > 0) await emitLine(false);
    if (from && (await sessionFileStamp(fh)) !== stamp) return;
    return { totalBytes, headerBytes: headerBytes < 0 ? 0 : headerBytes, stamp };
  } finally {
    await fh.close().catch(() => undefined);
  }
}

function serializedMessageLine(message) {
  return JSON.stringify({ type: "message", message: toolResultMessageForPersistence(message) });
}

function rewriteMessageLine(line, message, index, flushedCount) {
  return index < flushedCount && memoryTrimmedMessages.has(message) && line ? line : serializedMessageLine(message);
}

async function writeSessionRewriteStreaming(targetFile, staging, header, rewriteMessages, rewriteUsage, flushedCount, droppedHead = 0) {
  const block = paddedHeader(header);
  const rewriteTotal = droppedHead + rewriteMessages.length;
  const out = await fsp.open(staging, "w", 0o600);
  const writeLine = async (line) => {
    await out.write(line);
    await out.write("\n");
  };
  try {
    await out.write(block.text);
    let diskMessages = 0;
    const memoryFlushedCount = Math.max(0, Math.min(rewriteMessages.length, flushedCount - droppedHead));
    const needsDiskLines = droppedHead > 0 || rewriteMessages.slice(0, memoryFlushedCount).some((message) => memoryTrimmedMessages.has(message));
    if (needsDiskLines) {
      await readSessionJsonlStream(targetFile, async (line) => {
        if (!line.startsWith('{"type":"message"')) return;
        const index = diskMessages++;
        if (index < droppedHead) {
          // Memory no longer owns these rows. Copy their authoritative bytes
          // exactly instead of serializing a cropped live-view copy back.
          await writeLine(line);
          return;
        }
        const memoryIndex = index - droppedHead;
        if (memoryIndex >= rewriteMessages.length) return;
        await writeLine(rewriteMessageLine(line, rewriteMessages[memoryIndex], index, flushedCount));
      });
    }
    if (diskMessages < droppedHead) throw new Error(`session rewrite would drop ${droppedHead - diskMessages} persisted messages`);
    for (let logical = Math.max(diskMessages, droppedHead); logical < rewriteTotal; logical++) {
      await writeLine(serializedMessageLine(rewriteMessages[logical - droppedHead]));
    }
    for (const entry of rewriteUsage) await writeLine(JSON.stringify(entry));
  } finally {
    await out.close().catch(() => undefined);
  }
  const stat = await fsp.stat(staging);
  return { block, bytes: stat.size };
}

function readFileLinesSync(targetPath, onLine) {
  const fd = fs.openSync(targetPath, "r");
  const chunkBuf = Buffer.allocUnsafe(SESSION_LOAD_CHUNK_BYTES);
  const assembler = createSessionJsonlLineAssembler();
  try {
    let offset = 0;
    for (;;) {
      const bytesRead = fs.readSync(fd, chunkBuf, 0, chunkBuf.length, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
      const chunk = chunkBuf.subarray(0, bytesRead);
      let start = 0;
      for (;;) {
        const nl = chunk.indexOf(0x0a, start);
        if (nl === -1) break;
        assembler.push(chunk, start, nl);
        const { line } = assembler.take();
        if (line.length) onLine(line);
        start = nl + 1;
      }
      assembler.push(chunk, start, bytesRead);
    }
    if (assembler.pendingBytes() > 0) {
      const { line } = assembler.take();
      if (line.length) onLine(line);
    }
  } finally {
    fs.closeSync(fd);
  }
}

function writeSessionRewriteStreamingSync(targetFile, staging, header, rewriteMessages, rewriteUsage, flushedCount, droppedHead = 0) {
  const block = paddedHeader(header);
  const rewriteTotal = droppedHead + rewriteMessages.length;
  const out = fs.openSync(staging, "w", 0o600);
  const writeLine = (line) => {
    fs.writeSync(out, line);
    fs.writeSync(out, "\n");
  };
  try {
    fs.writeSync(out, block.text);
    let diskMessages = 0;
    const memoryFlushedCount = Math.max(0, Math.min(rewriteMessages.length, flushedCount - droppedHead));
    const needsDiskLines = droppedHead > 0 || rewriteMessages.slice(0, memoryFlushedCount).some((message) => memoryTrimmedMessages.has(message));
    if (needsDiskLines) {
      readFileLinesSync(targetFile, (line) => {
        if (!line.startsWith('{"type":"message"')) return;
        const index = diskMessages++;
        if (index < droppedHead) {
          writeLine(line);
          return;
        }
        const memoryIndex = index - droppedHead;
        if (memoryIndex >= rewriteMessages.length) return;
        writeLine(rewriteMessageLine(line, rewriteMessages[memoryIndex], index, flushedCount));
      });
    }
    if (diskMessages < droppedHead) throw new Error(`session rewrite would drop ${droppedHead - diskMessages} persisted messages`);
    for (let logical = Math.max(diskMessages, droppedHead); logical < rewriteTotal; logical++) {
      writeLine(serializedMessageLine(rewriteMessages[logical - droppedHead]));
    }
    for (const entry of rewriteUsage) writeLine(JSON.stringify(entry));
  } finally {
    try {
      fs.closeSync(out);
    } catch {}
  }
  return { block, bytes: fs.statSync(staging).size };
}

/** Reads the first `count` persisted message rows without hydrating usage rows or the header. */
async function readPersistedMessageHead(file, count, { trim = false, from } = {}) {
  const out = [];
  if (!file || count <= 0) return out;
  const read = await readSessionJsonlStream(file, async (line) => {
    if (!line.startsWith('{"type":"message"')) return;
    try {
      const parsed = JSON.parse(line);
      if (parsed?.type !== "message" || !parsed.message) return;
      if (trim) await trimMessageForMemory(parsed.message);
      out.push(parsed.message);
      return out.length < count;
    } catch {}
  }, { from });
  return read ? out : [];
}

/** Rare full-fidelity rehydration for clone: every persisted row comes back from disk, so memory trimming can never crop the clone. */
async function rehydratePersistedMessages() {
  const persisted = Math.min(flushed?.messages ?? 0, totalMessageCount());
  if (!persisted) {
    droppedHeadCount = 0;
    return;
  }
  const disk = await readPersistedMessageHead(sessionFile, persisted);
  if (disk.length !== persisted) throw new Error(`session file only yielded ${disk.length} of ${persisted} persisted messages`);
  const suffix = messages.slice(Math.max(0, persisted - droppedHeadCount));
  messages = [...disk, ...suffix];
  droppedHeadCount = 0;
}

function isAssistantTurnStart(message) {
  return message?.role === "assistant" && message.turnStart === true;
}

function ownsSessionHeader(header) {
  return header?.type === "pipi_external_session" &&
    (!header.agentId || header.agentId === agentId) &&
    (!header.driver || header.driver === driver);
}

async function loadExternalSession(targetPath) {
  cancelSaveSoon();
  await closeAppendHandle();
  let loadedMessages = [];
  const loadedUsage = [];
  let header = undefined;
  let recentUsers = [];
  let { totalBytes, headerBytes, stamp } = await readSessionJsonlStream(targetPath, async (line, finalLine, offset) => {
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      if (!finalLine) throw error;
      return;
    }
    const compactMessage = line.startsWith('{"type":"message"');
    line = "";
    if (!header && !loadedMessages.length && ownsSessionHeader(parsed)) {
      header = parsed;
    } else if (parsed.type === "message" && parsed.message) {
      if (!header && (!targetPath.endsWith(".pipi-agent.jsonl") || parsed.id || "parentId" in parsed)) {
        throw new Error("Missing external session header");
      }
      if (!compactMessage) recentUsers = undefined;
      else if (recentUsers && isAssistantTurnStart(parsed.message)) recentUsers.length = 0;
      else if (recentUsers && parsed.message.role === "user") {
        recentUsers.push({ offset, index: loadedMessages.length });
        if (recentUsers.length > DEFAULT_TAIL_TURNS) recentUsers.shift();
      }
      await trimMessageForMemory(parsed.message);
      loadedMessages.push(parsed.message);
    } else if (parsed.type === "usage" && parsed.usage && header) {
      loadedUsage.push(parsed);
    } else if (!header || parsed.type === "session" || parsed.type === "pipi_external_session") {
      throw new Error(`Cannot open this session with ${agentId}`);
    }
  }, { captureStamp: true });
  if (!header && !loadedMessages.length) throw new Error("Missing external session header");
  if (header?.agentId === "antigravity" && corruptedReconcileIndexes(loadedMessages).size) {
    const healed = await healExternalSessionFile(targetPath, { agentId: header.agentId });
    if (healed.wrote) {
      loadedMessages = healed.messages;
      totalBytes = healed.bytes;
    }
  }
  const diskMessageCount = loadedMessages.length;
  let savedState;
  try {
    savedState = JSON.parse(await fsp.readFile(sessionStatePath(targetPath, true), "utf8"));
  } catch {}
  if (closed) return;
  const sameDriver = header?.driver === driver && (driver !== "acp" || header.agentId === agentId);
  const canResume = header && (header.agentId || sameDriver || (!header.driver && agentId === "claude"));
  sessionFile = targetPath;
  sessionId = header?.id || path.basename(targetPath, ".jsonl");
  sessionName = header?.name;
  nativeThreadId = sameDriver ? header.nativeThreadId : undefined;
  if (header?.model && typeof header.model.id === "string" && header.model.id) {
    // Claude's image reach is the transport's, not the model entry's — a file
    // saved before the stream-json prompt still reads as text-only. Codex's
    // pre-app-server "default" entry likewise upgrades to include images.
    const restored =
      driver === "claude" || (driver === "codex" && header.model.id === "default")
        ? { ...header.model, input: ["text", "image"] }
        : header.model;
    if (!availableModels.some((m) => m.id === restored.id && m.provider === restored.provider)) {
      availableModels.push(restored);
    }
    currentModel = restored;
  }
  if (typeof header?.thinkingLevel === "string" && header.thinkingLevel) {
    thinkingLevel = header.thinkingLevel;
    thinkingLevelSet = true;
    acpThinkingWanted = header.thinkingLevel;
  }
  const savedServiceTier = initialCodexServiceTier(header?.modelConfigs);
  if (savedServiceTier !== undefined) {
    codexServiceTier = savedServiceTier;
    syncCodexModelConfigs();
  }
  if (header?.type === "pipi_external_session" && (header.version ?? 1) < 2) dropLegacyUsage(loadedMessages);
  resetSessionUsage();
  for (const m of loadedMessages) if (m.role === "assistant") addInto(sessionUsage, fromUsage(m.usage));
  for (const entry of loadedUsage) addInto(sessionUsage, fromUsage(entry.usage));
  sessionUsageEntries = loadedUsage;
  // The volatile header fields live in the state file once the session has
  // been saved incrementally; it wins over the (older) header copy.
  if (sameDriver) {
    const baseline = savedState?.usageBaseline ?? header.usageBaseline;
    usageBaseline = baseline && typeof baseline === "object" ? baseline : undefined;
    const ctx = savedState?.context ?? header.context;
    contextTokens = typeof ctx?.tokens === "number" ? ctx.tokens : undefined;
    contextWindow = typeof ctx?.window === "number" && ctx.window > 0 ? ctx.window : undefined;
    try {
      flushedState = savedState !== undefined ? JSON.stringify(savedState) : undefined;
    } catch {
      flushedState = undefined;
    }
  } else {
    flushedState = undefined;
  }
  messagesDirty = false;
  if (clearStaleBackgroundTools(loadedMessages)) markMessagesDirty();
  if (isAntigravityAcp() && nativeThreadId) {
    reconcileAgyTranscript(loadedMessages, nativeThreadId, readEdits(targetPath));
  }
  droppedHeadCount = 0;
  activeMemoryTurn = undefined;
  resetMessageAccounting(loadedMessages);
  if (typeof header?.firstMessage === "string") sessionFirstMessage = header.firstMessage;
  sessionCreatedAt = header?.created ?? sessionCreatedAt ?? Date.now();
  messages = loadedMessages;
  flushed = {
    key: canResume ? stableHeaderKey(header) : undefined,
    loadedKey: stableHeaderKey(sessionHeader()),
    messages: diskMessageCount,
    usage: loadedUsage.length,
    bytes: totalBytes,
    headerBytes,
    tailStart: stamp && recentUsers?.length === DEFAULT_TAIL_TURNS ? { ...recentUsers[0], stamp } : undefined,
  };
  if (messagesDirty || loadedMessages.length !== diskMessageCount) {
    await saveExternalSession();
  } else if (loadedMessages.length) {
    const dropped = dropPersistedMemoryHead();
    if (dropped >= 256) {
      loadedMessages = undefined;
      collectBulkLoadGarbage();
    }
    scheduleTrimPersistedMessages(flushed.messages);
  }
}

// ── Orchestration Guidance for External Coordinator Agents ──────────────────

const EXTERNAL_ORCHESTRATION_PROMPT = buildExternalOrchestrationPrompt({
  persona: config.persona === true,
  mobileBeta: config.mobileBeta === true,
});

// ── Streaming Turn Execution per Driver ─────────────────────────────────────

function resolveDriverBinary() {
  if (config.binaryPath) {
    return resolveBinary(config.binaryPath);
  }
  if (driver === "acp" && config.customAgent) {
    const dist = config.customAgent.distribution || "binary";
    const launcher = dist === "npx" ? "npx" : dist === "uvx" ? "uvx" : config.customAgent.command;
    return resolveBinary(launcher);
  }
  if (driver === "acp" && BUILTIN_ACP_PRESETS[agentId]) {
    const preset = BUILTIN_ACP_PRESETS[agentId];
    let found = resolveBinary(preset.binary);
    if (!found && Array.isArray(preset.fallbackBinaries)) {
      for (const alt of preset.fallbackBinaries) {
        found = resolveBinary(alt);
        if (found) break;
      }
    }
    return found;
  }
  const defaults = { claude: "claude", codex: "codex", opencode: "opencode", cursor: "cursor-agent" };
  return resolveBinary(defaults[driver] || driver);
}

/**
 * pipi's `{type:"image",data,mimeType}` prompt images, normalized into the
 * blocks a user message keeps. A durable reference the sender already has
 * (`path` of the file the person attached, `cachePath` of a materialized copy)
 * rides along: it is what the row draws once the bytes leave memory.
 */
function imageBlocks(images) {
  return (Array.isArray(images) ? images : [])
    .filter((i) => i && i.type === "image" && ((typeof i.data === "string" && i.data) || i.cachePath || i.path))
    .map((i) => ({
      type: "image",
      ...(typeof i.data === "string" && i.data ? { data: i.data } : {}),
      mimeType: String(i.mimeType || "image/png"),
      ...(typeof i.path === "string" && i.path ? { path: i.path } : {}),
      ...(typeof i.cachePath === "string" && i.cachePath ? { cachePath: i.cachePath } : {}),
    }));
}

/** A stored image block's bytes: what memory still holds, or what the file it names holds. */
function imageBlockData(block) {
  if (typeof block?.data === "string" && block.data) return block.data;
  for (const file of [block?.cachePath, block?.path]) {
    if (!file) continue;
    try {
      return fs.readFileSync(file).toString("base64");
    } catch {}
  }
  return undefined;
}

/** Effective outbound image input: transport capability ∩ the selected model's input list, as the engine's own minimal content blocks. */
function outboundImageBlocks(images) {
  const blocks = imageBlocks(images)
    .map((block) => {
      const data = imageBlockData(block);
      return data ? { type: "image", data, mimeType: block.mimeType } : undefined;
    })
    .filter(Boolean);
  if (!blocks.length) return [];
  if (!IMAGE_DRIVERS.has(driver)) return [];
  if (driver === "acp" && acpPromptImage !== true) return [];
  if (Array.isArray(currentModel?.input) && !currentModel.input.includes("image")) return [];
  return blocks;
}

function imageInputForModel(modelSupportsImages) {
  if (!modelSupportsImages) return ["text"];
  if (!IMAGE_DRIVERS.has(driver)) return ["text"];
  if (driver === "acp" && acpPromptImage !== true) return ["text"];
  return ["text", "image"];
}

function reconcileImageInputs() {
  let changed = false;
  for (const model of availableModels) {
    if (!Array.isArray(model?.input)) continue;
    const hasImage = model.input.includes("image");
    const shouldHaveImage = hasImage && (driver !== "acp" || acpPromptImage === true);
    if (hasImage && !shouldHaveImage) {
      model.input = model.input.filter((kind) => kind !== "image");
      changed = true;
    }
  }
  if (changed) {
    emit({ type: "models_changed" });
    emitCatalogSnapshot();
  }
}

function acpPromptImageFromInitialize(init) {
  if (init?.agentCapabilities) return init.agentCapabilities.promptCapabilities?.image === true;
  const v2 = init?.capabilities?.session?.prompt?.image;
  return v2 !== undefined && v2 !== false;
}

function acpMcpHttpFromInitialize(init) {
  if (init?.agentCapabilities?.mcpCapabilities?.http === true) return true;
  const v2 = init?.capabilities?.session?.mcp?.http;
  return v2 !== undefined && v2 !== false && v2 !== null;
}

function isImageUnsupportedError(err) {
  const text = String(err?.message || err || "").toLowerCase();
  return /image|vision|multimodal/.test(text) && /unsupported|not supported|does not support|invalid|cannot/.test(text);
}

// Stops the agent's whole process tree: a CLI's own children — an in-flight
// build, a tool call — hold the stdio pipes open after the parent dies, and
// `close` would wait on them and stall the interrupt.
function signalAgent(signal) {
  const child = driver === "acp" ? acpChild : activeChild;
  if (!child) return;
  killProcessTree(child, signal);
}

function interruptActiveTurn() {
  abortRequested = true;
  acpWakeSleepWake?.();
  wakeAcpModelReadyWaiters();
  bumpAcpDeferred();
  if (driver === "acp") {
    // Antigravity's `session/cancel` kills running background commands and
    // subagents: when steering after the prompt already settled (held open on
    // background work or in a wake turn), leave the background work alive.
    const preserveAgyWork = steerInterrupt && isAntigravityAcp() && Boolean(acpDeferred?.promptSettled);
    // Politely interrupt the in-flight prompt; an agent that ignores
    // `session/cancel` is dropped by settleActiveTurn's stall timeout
    // (dropAcpPeer), and the next turn re-attaches via session/load.
    if (acpStream && !preserveAgyWork) acpNotify("session/cancel", { sessionId: acpSessionId });
    cancelAcpDialogs();
  } else if (driver === "codex") {
    cancelAcpDialogs();
    if (codexClient?.alive && codexActiveTurn?.threadId && codexActiveTurn?.turnId) {
      codexClient.request("turn/interrupt", { threadId: codexActiveTurn.threadId, turnId: codexActiveTurn.turnId }, 5_000).catch(() => undefined);
    }
    if (activeChild) signalAgent("SIGTERM");
  } else if (activeChild) {
    signalAgent("SIGTERM");
  }
}

async function waitWithStallTimeout(active, timeoutMs = 0) {
  if (!active) return;
  interruptActiveTurn();
  if (timeoutMs <= 0) {
    await active.catch(() => undefined);
    return;
  }
  let timer;
  const outcome = await Promise.race([
    active.then(() => "settled", () => "settled"),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve("stalled"), timeoutMs);
      timer.unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);
  if (outcome === "stalled") {
    if (driver === "acp") dropAcpPeer("ACP turn cancelled");
    else if (driver === "codex" && codexClient) dropCodexAppServer("Codex turn cancelled");
    else if (activeChild) signalAgent("SIGKILL");
    await active.catch(() => undefined);
  }
}

async function settleCurrentSubTurn(timeoutMs = 0) {
  await waitWithStallTimeout(activeSubTurn, timeoutMs);
}

async function settleActiveTurn(timeoutMs = 0) {
  await waitWithStallTimeout(turnPromise, timeoutMs);
}

// Drivers whose conversation survives a restart: a "steer" interrupts the
// in-flight turn now and re-runs on the resumed thread (ACP re-prompts on the
// same live session), instead of queueing behind the turn like a follow-up.
// Cursor's exec mode keeps no resumable thread here, so it stays queued.
const STEER_RESTART_DRIVERS = new Set(["claude", "codex", "opencode"]);

function canSteerRestart() {
  if (driver === "acp") return !!acpSessionId;
  return STEER_RESTART_DRIVERS.has(driver) && !!nativeThreadId;
}

function dequeueNextTurn() {
  if (queuedSteering.length > 0) {
    if (steeringMode === "all" && queuedSteering.length > 1) {
      const all = queuedSteering.splice(0);
      return { text: all.map((q) => q.text).join("\n\n"), images: all.flatMap((q) => q.images) };
    }
    return queuedSteering.shift();
  }
  if (queuedFollowUp.length > 0) {
    if (followUpMode === "all" && queuedFollowUp.length > 1) {
      const all = queuedFollowUp.splice(0);
      return { text: all.map((q) => q.text).join("\n\n"), images: all.flatMap((q) => q.images) };
    }
    return queuedFollowUp.shift();
  }
  return undefined;
}

function executeTurn(promptText, images = []) {
  isStreaming = true;
  const run = runTurnLoop(promptText, images);
  turnPromise = run.finally(() => {
    if (turnPromise === run) turnPromise = undefined;
  });
  return turnPromise;
}

async function runTurnLoop(initialText, initialImages = []) {
  const turnEpoch = sessionEpoch;
  const emitTurn = (record) => {
    if (sessionEpoch === turnEpoch) emit(record);
  };
  let next = { text: initialText, images: initialImages };
  let finalAborted = false;

  while (next && sessionEpoch === turnEpoch) {
    const sub = runSingleTurn(next.text, next.images, turnEpoch, emitTurn);
    activeSubTurn = sub.finally(() => {
      if (activeSubTurn === sub) activeSubTurn = undefined;
    });
    const result = await activeSubTurn;
    if (sessionEpoch !== turnEpoch) return;
    if (result === "no-binary") {
      if (queuedSteering.length > 0 || queuedFollowUp.length > 0) {
        queuedSteering = [];
        queuedFollowUp = [];
        emitTurn({ type: "queue_update", steering: [], followUp: [] });
      }
      finalAborted = false;
      break;
    }

    // Drain queued steering / follow-up messages BEFORE emitting `agent_settled`:
    // `agent_settled` means no queued or automatic work remains, as Pi's event docs say.
    const wasSteerInterrupt = steerInterrupt;
    const mayDrain = !abortRequested || wasSteerInterrupt;
    steerInterrupt = false;
    if (mayDrain && sessionEpoch === turnEpoch && (queuedSteering.length > 0 || queuedFollowUp.length > 0)) {
      next = dequeueNextTurn();
      emitTurn({
        type: "queue_update",
        steering: queuedSteering.map((q) => q.text),
        followUp: queuedFollowUp.map((q) => q.text),
      });
      if (next) continue;
    }
    finalAborted = abortRequested && !wasSteerInterrupt;
    break;
  }

  if (sessionEpoch === turnEpoch) {
    isStreaming = false;
    abortRequested = false;
    emitTurn({ type: "agent_settled", aborted: finalAborted });
  }
}

async function runSingleTurn(promptText, images, turnEpoch, emitTurn) {
  isStreaming = true;
  abortRequested = false;
  if (sessionEpoch !== turnEpoch) return "stale";
  if (abortRequested && !steerInterrupt) return "aborted";
  if (abortRequested && steerInterrupt) {
    // Steer arrived while waking before `promptText` even started: run `promptText` first,
    // and keep the queued steering message next in line right behind it.
    abortRequested = false;
    steerInterrupt = false;
  }

  const userMsg = { role: "user", content: [{ type: "text", text: promptText }, ...images], timestamp: Date.now() };
  beginMemoryTurn(turnEpoch);
  appendSessionMessage(userMsg);
  // Assign `sessionFile` and write the session file BEFORE emitting `agent_start` / `message_end`,
  // so `get_state` and session scans immediately see `sessionFile` even if the user switches right away.
  if (sessionEpoch === turnEpoch) await saveExternalSession().catch(() => undefined);
  if (sessionEpoch !== turnEpoch) return "stale";

  emitTurn({ type: "agent_start" });
  emitTurn({ type: "turn_start" });
  emitTurn({ type: "message_start", message: userMsg });
  emitTurn({ type: "message_end", message: userMsg });

  const bin = resolveDriverBinary();
  if (!bin) {
    const errText = `Executable for ${agentId} was not found on PATH. Configure its path in Settings → Agents.`;
    const errMsg = {
      role: "assistant",
      content: [],
      provider: currentModel.provider,
      model: currentModel.id,
      usage: zeroUsage,
      stopReason: "error",
      errorMessage: errText,
      timestamp: Date.now(),
    };
    if (sessionEpoch === turnEpoch) appendSessionMessage(errMsg);
    endMemoryTurn(turnEpoch);
    if (sessionEpoch === turnEpoch) await saveExternalSession().catch(() => undefined);
    emitTurn({ type: "message_start", message: { ...errMsg, stopReason: "pending" } });
    emitTurn({ type: "message_end", message: errMsg });
    emitTurn({ type: "turn_end" });
    emitTurn({ type: "agent_end", willRetry: false });
    return "no-binary";
  }

  try {
    if (driver === "claude") {
      await runClaudeTurn(bin, promptText, images, turnEpoch);
    } else if (driver === "codex") {
      await runCodexTurn(bin, promptText, images, turnEpoch);
    } else if (driver === "opencode") {
      await runOpenCodeTurn(bin, promptText, turnEpoch);
    } else if (driver === "cursor") {
      await runCursorTurn(bin, promptText, turnEpoch);
    } else if (driver === "acp") {
      await runAcpTurn(bin, promptText, images, turnEpoch);
    } else {
      throw new Error(`Unsupported external driver: ${driver}`);
    }
  } catch (err) {
    if (!abortRequested) {
      const errMsg = {
        role: "assistant",
        content: [],
        provider: currentModel.provider,
        model: currentModel.id,
        usage: zeroUsage,
        stopReason: "error",
        errorMessage: err instanceof Error ? err.message : String(err),
        timestamp: Date.now(),
      };
      if (sessionEpoch === turnEpoch) appendSessionMessage(errMsg);
      emitTurn({ type: "message_start", message: { ...errMsg, stopReason: "pending" } });
      emitTurn({ type: "message_end", message: errMsg });
    }
    emitTurn({ type: "turn_end" });
  }

  endMemoryTurn(turnEpoch);
  if (sessionEpoch === turnEpoch) await saveExternalSession().catch(() => undefined);
  emitTurn({ type: "agent_end", willRetry: false });
  return "done";
}

function insertTurnUser(content) {
  liveTurnStream?.checkpoint({ keepOpenTools: true, startNextTurn: false });
  if (!activeMemoryTurn) beginMemoryTurn(sessionEpoch);
  const message = { role: "user", content, timestamp: Date.now() };
  appendSessionMessage(message);
  saveExternalSessionSoon();
  emit({ type: "message_start", message });
  emit({ type: "message_end", message });
}

function appendMemoryBoundedText(current, delta, limit = MEMORY_TOOL_OUTPUT_CHARS) {
  const next = current + delta;
  return next.length > limit ? detachString(next.slice(-limit)) : next;
}

function makeTurnStreamHelper(turnEpoch = sessionEpoch, { turnStart = false } = {}) {
  if (turnStart) beginMemoryTurn(turnEpoch);
  const emitTurn = (record) => {
    if (sessionEpoch === turnEpoch) emit(record);
  };
  let startTurn = !!turnStart;
  let msgOpen = false;
  let nextIdx = 0;
  let textIdx = undefined;
  let textBuf = "";
  let thinkIdx = undefined;
  let thinkBuf = "";
  const blocks = [];
  /** Each closed block's contentIndex — close order is not start order. */
  const blockIdx = [];
  const openTools = new Map();
  const unpersistedToolCalls = new Set();
  const pendingResults = [];
  const commitAssistant = (assistant) => {
    appendSessionMessage(assistant);
    unpersistedToolCalls.clear();
    for (const result of pendingResults) appendSessionMessage(result);
    pendingResults.length = 0;
    addInto(sessionUsage, fromUsage(assistant.usage));
  };
  // What the engine reported for this turn: stamped on the turn's last
  // assistant message, the way Pi stamps each of its own.
  const usageParts = [];
  let sampled = false;
  const lastSample = new Set();
  let finished = false;
  // What this turn said and called, in full — `seen()` answers with it.
  let saidText = "";
  let trailingThoughts = "";
  const calledTools = new Set();
  // Active transient API retry reported by an ACP harness (e.g. Antigravity's
  // `⚠ API error (attempt N): ...` banner), held in status until life resumes or the turn ends.
  let retryState = undefined;

  const clearRetry = (success = true, finalError = undefined) => {
    if (!retryState) return;
    const { attempt } = retryState;
    retryState = undefined;
    emitTurn({ type: "auto_retry_end", success, attempt, ...(finalError ? { finalError } : {}) });
  };

  const openMsg = () => {
    if (msgOpen) return;
    msgOpen = true;
    finished = false; // more of the turn after an early end (Claude's `result` for a background wake)
    emitTurn({
      type: "message_start",
      message: {
        role: "assistant",
        content: [],
        provider: currentModel.provider,
        model: currentModel.id,
        usage: zeroUsage,
        stopReason: "pending",
        ...(startTurn ? { turnStart: true } : {}),
        timestamp: Date.now(),
      },
    });
  };

  const closeThink = () => {
    if (thinkIdx === undefined) return;
    const idx = thinkIdx;
    const content = thinkBuf;
    thinkIdx = undefined;
    thinkBuf = "";
    blocks.push({ type: "thinking", thinking: content });
    blockIdx.push(idx);
    emitTurn({ type: "message_update", usage: zeroUsage, assistantMessageEvent: { type: "thinking_end", contentIndex: idx, content } });
  };

  const closeText = () => {
    if (textIdx === undefined) return;
    const idx = textIdx;
    const content = textBuf;
    textIdx = undefined;
    textBuf = "";
    blocks.push({ type: "text", text: content });
    blockIdx.push(idx);
    emitTurn({ type: "message_update", usage: zeroUsage, assistantMessageEvent: { type: "text_end", contentIndex: idx, content } });
  };

  const api = {
    get textBuf() {
      return textBuf;
    },
    get thinkBuf() {
      return thinkBuf;
    },
    get hasBlocks() {
      return blocks.length > 0;
    },
    /**
     * The in-flight message as `get_messages` carries it (`stopReason:
     * "pending"`): what a (re)attached client rebuilds its live rows from, in
     * contentIndex order — blocks close out of order, so they are placed by the
     * index they opened at, not appended. The still-open block is marked
     * `streaming`, a call still running `background`.
     */
    snapshotMessages() {
      if (sessionEpoch !== turnEpoch || !msgOpen || finished) return messages;
      const content = new Array(nextIdx);
      for (let i = 0; i < blocks.length; i++) {
        const b = blocks[i];
        content[blockIdx[i]] = b.type === "toolCall" && openTools.has(b.id) ? { ...b, background: true } : b;
      }
      if (thinkIdx !== undefined) content[thinkIdx] = { type: "thinking", thinking: thinkBuf, streaming: true };
      if (textIdx !== undefined) content[textIdx] = { type: "text", text: textBuf, streaming: true };
      if (!content.length || content.some((b) => !b)) return messages;
      const pending = {
        role: "assistant",
        content,
        provider: currentModel.provider,
        model: currentModel.id,
        usage: zeroUsage,
        stopReason: "pending",
        ...(startTurn ? { turnStart: true } : {}),
        timestamp: Date.now(),
      };
      return [...messages, pending, ...pendingResults];
    },
    /** Tokens or cost the engine reported for this turn. After the answer, it is the session's all the same. */
    usage(part) {
      if (!part || isBlank(part)) return;
      if (!finished) usageParts.push(part);
      else if (sessionEpoch === turnEpoch) recordUsageEntry(toUsage([part]), "late");
    },
    /** One model request, from an engine that reports each as it happens; a repeat is dropped. */
    usageSample(sample) {
      if (!sample || isBlank(sample)) return;
      if (sample.sig !== undefined) {
        if (lastSample.has(sample.sig)) return;
        lastSample.add(sample.sig);
        if (lastSample.size > 16) lastSample.delete(lastSample.values().next().value);
      }
      sampled = true;
      this.usage(sample);
    },
    /** The turn's usage as the engine sums it up — unless its requests were already counted one by one. */
    usageSummary(part) {
      if (!sampled) this.usage(part);
    },
    retry(attempt, maxAttempts = 0, errorMessage = "") {
      const clean = String(errorMessage || "").replace(/\s+/g, " ").trim();
      retryState = { attempt, maxAttempts: maxAttempts || 0, errorMessage: clean };
      emitTurn({
        type: "auto_retry_start",
        attempt: retryState.attempt,
        maxAttempts: retryState.maxAttempts,
        delayMs: 0,
        errorMessage: retryState.errorMessage,
      });
    },
    thinkDelta(delta) {
      if (!delta) return;
      clearRetry(true);
      openMsg();
      closeText();
      if (thinkIdx === undefined) {
        thinkIdx = nextIdx++;
        thinkBuf = "";
        emitTurn({ type: "message_update", usage: zeroUsage, assistantMessageEvent: { type: "thinking_start", contentIndex: thinkIdx } });
      }
      thinkBuf += delta;
      trailingThoughts = appendMemoryBoundedText(trailingThoughts, delta, 16 * 1024);
      emitTurn({ type: "message_update", usage: zeroUsage, assistantMessageEvent: { type: "thinking_delta", contentIndex: thinkIdx, delta } });
    },
    textDelta(delta) {
      if (!delta) return;
      clearRetry(true);
      openMsg();
      closeThink();
      if (textIdx === undefined) {
        textIdx = nextIdx++;
        textBuf = "";
        emitTurn({ type: "message_update", usage: zeroUsage, assistantMessageEvent: { type: "text_start", contentIndex: textIdx } });
      }
      textBuf += delta;
      saidText = appendMemoryBoundedText(saidText, delta);
      trailingThoughts = "";
      emitTurn({ type: "message_update", usage: zeroUsage, assistantMessageEvent: { type: "text_delta", contentIndex: textIdx, delta } });
    },
    toolStart(id, rawName, args, meta = undefined) {
      if (openTools.has(id)) {
        if (meta) api.toolMeta(id, meta);
        return;
      }
      clearRetry(true);
      openMsg();
      closeThink();
      closeText();
      trailingThoughts = "";
      const idx = nextIdx++;
      const name = normalizeToolName(rawName);
      const tc = { type: "toolCall", id, name, arguments: args || {} };
      blocks.push(tc);
      blockIdx.push(idx);
      calledTools.add(id);
      unpersistedToolCalls.add(id);
      openTools.set(id, {
        name,
        block: tc,
        startedAt: Date.now(),
        ...(meta
          ? {
              kind: meta.kind,
              title: meta.title,
              rawName: meta.rawName,
              isMcp: !!meta.isMcp,
              rawInput: meta.rawInput,
              startedAfterPromptSettled: !!meta.startedAfterPromptSettled,
            }
          : {}),
      });
      emitTurn({ type: "message_update", usage: zeroUsage, assistantMessageEvent: { type: "toolcall_start", contentIndex: idx, id, toolName: name } });
      emitTurn({ type: "message_update", usage: zeroUsage, assistantMessageEvent: { type: "toolcall_end", contentIndex: idx, toolCall: tc } });
      emitTurn({ type: "tool_execution_start", toolCallId: id, toolName: name, args: args || {} });
    },
    toolMeta(id, patch) {
      const info = openTools.get(id);
      if (!info || !patch) return;
      if (patch.kind !== undefined) info.kind = patch.kind;
      if (patch.title !== undefined) info.title = patch.title;
      if (patch.rawName !== undefined) info.rawName = patch.rawName;
      if (patch.isMcp !== undefined) info.isMcp = !!patch.isMcp;
      if (patch.rawInput !== undefined) info.rawInput = patch.rawInput;
      let changed = false;
      const upgradedName = canonicalPipiToolName(patch.rawName) || canonicalPipiToolName(patch.title);
      if (upgradedName && upgradedName !== info.name) {
        info.name = upgradedName;
        if (info.block) info.block.name = upgradedName;
        changed = true;
      }
      if (patch.args && typeof patch.args === "object" && Object.keys(patch.args).length > 0 && info.block) {
        const nextArgs = { ...(info.block.arguments || {}), ...patch.args };
        if (patch.rawInput && typeof patch.rawInput === "object" && "description" in nextArgs && !("description" in patch.rawInput)) {
          delete nextArgs.description;
        }
        info.block.arguments = nextArgs;
        changed = true;
      }
      if (changed) {
        emitTurn({ type: "tool_execution_start", toolCallId: id, toolName: info.name, args: info.block?.arguments || {} });
      }
    },
    toolUpdate(id, outputText) {
      const info = openTools.get(id);
      if (!info || typeof outputText !== "string") return;
      emitTurn({
        type: "tool_execution_update",
        toolCallId: id,
        toolName: info.name,
        partialResult: { content: [{ type: "text", text: outputText }] },
      });
    },
    /** True when the open assistant message ends on non-empty prose (a completed reply before a wake). */
    hasTrailingText() {
      if (textIdx !== undefined && textBuf.trim().length > 0) return true;
      if (textIdx === undefined && blocks.length > 0) {
        const last = blocks[blocks.length - 1];
        return last?.type === "text" && typeof last.text === "string" && last.text.trim().length > 0;
      }
      return false;
    },
    /** `known`: the call's `{name, startedAt}` when an earlier turn started it (a background task finishing now). */
    toolEnd(id, output, isError, known = undefined) {
      const info = openTools.get(id) || known;
      const name = info?.name || "tool";
      const durationMs = info ? Math.max(1, Date.now() - info.startedAt) : 1;
      openTools.delete(id);
      const isObj = output && typeof output === "object" && !Array.isArray(output);
      const outputText = isObj ? (typeof output.text === "string" ? output.text : "") : typeof output === "string" ? output : "";
      const extraBlocks = isObj && Array.isArray(output.blocks) ? output.blocks.filter((b) => b && b.type !== "text") : [];
      const details = isObj && output.details !== undefined ? output.details : undefined;
      const content = [
        ...(outputText || extraBlocks.length === 0 ? [{ type: "text", text: outputText }] : []),
        ...extraBlocks,
      ];
      const toolMsg = {
        role: "toolResult",
        toolCallId: id,
        toolName: name,
        content,
        ...(details !== undefined ? { details } : {}),
        isError: !!isError,
        timestamp: Date.now(),
      };
      if (sessionEpoch === turnEpoch) {
        if (unpersistedToolCalls.has(id)) pendingResults.push(toolMsg);
        else {
          clearStaleBackgroundTools(messages, id);
          appendSessionMessage(toolMsg);
          saveExternalSessionSoon();
        }
      }
      const result = { content, ...(details !== undefined ? { details } : {}) };
      emitTurn({ type: "tool_execution_end", toolCallId: id, toolName: name, result, isError: !!isError, durationMs });
      emitTurn({ type: "message_end", message: toolMsg });
    },
    mediaBlock(block) {
      if (!block || typeof block !== "object" || block.type === "text") return;
      clearRetry(true);
      openMsg();
      closeThink();
      closeText();
      trailingThoughts = "";
      const idx = nextIdx++;
      blocks.push(block);
      blockIdx.push(idx);
      emitTurn({ type: "message_update", usage: zeroUsage, assistantMessageEvent: { type: "media_block", contentIndex: idx, block } });
    },
    /** What the turn said and called, and the calls still running when it ended (background tasks). */
    seen() {
      return { text: saidText, toolIds: [...calledTools], open: [...openTools], trailingThoughts };
    },
    /**
     * Closes the assistant message so far as a completed reply without ending
     * the turn or dropping open background tools — so a pre-wake reply stays
     * visible and distinct when background wakes follow in the same run.
     */
    checkpoint({ keepOpenTools = true, startNextTurn = true, deferred = false } = {}) {
      if (!msgOpen) {
        if (startNextTurn) startTurn = true;
        return false;
      }
      closeThink();
      closeText();
      const usage = toUsage(usageParts.splice(0));
      const content = blocks
        .splice(0)
        .map((b) => (keepOpenTools && b.type === "toolCall" && openTools.has(b.id) ? { ...b, background: true } : b));
      const assistantMsg = {
        role: "assistant",
        content,
        provider: currentModel.provider,
        model: currentModel.id,
        usage,
        stopReason: deferred ? "deferred" : "stop",
        ...(startTurn ? { turnStart: true } : {}),
        timestamp: Date.now(),
      };
      if (sessionEpoch === turnEpoch) {
        commitAssistant(assistantMsg);
        saveExternalSessionSoon();
      }
      emitTurn({ type: "message_end", message: assistantMsg });
      msgOpen = false;
      nextIdx = 0;
      blockIdx.splice(0);
      startTurn = !!startNextTurn;
      return true;
    },
    /**
     * Ends the assistant message so far without ending the turn, and forgets it
     * as this turn's: Antigravity sends a turn it ran on its own while idle
     * ahead of the next prompt's echo — that is the turn before, not this one.
     */
    split() {
      if (msgOpen) {
        api.checkpoint({ keepOpenTools: true, startNextTurn: true });
      }
      saidText = "";
      trailingThoughts = "";
      calledTools.clear();
      retryState = undefined;
    },
    finish(stopReason = "stop", errorMessage = undefined, { keepOpenTools = false } = {}) {
      if (retryState) {
        if (stopReason === "aborted") {
          clearRetry(false);
        } else {
          const finalError = errorMessage || retryState.errorMessage;
          clearRetry(false, finalError);
          stopReason = "error";
          errorMessage = finalError;
        }
      }
      closeThink();
      closeText();
      const usage = toUsage(usageParts.splice(0));
      finished = true;
      if (liveTurnStream === api) liveTurnStream = undefined;
      const counted = sessionEpoch === turnEpoch;
      if (msgOpen || errorMessage || stopReason === "aborted") {
        openMsg();
        const rawContent = blocks.map((b) => (keepOpenTools && b.type === "toolCall" && openTools.has(b.id) ? { ...b, background: true } : b));
        let content = rawContent;
        if (stopReason === "error" && errorMessage) {
          const deduped = dedupeErrorEchoContent(rawContent, errorMessage);
          for (const correction of deduped.corrections) {
            const contentIndex = blockIdx[correction.index];
            if (contentIndex !== undefined) {
              emitTurn({ type: "message_update", usage: zeroUsage, assistantMessageEvent: { type: "text_end", contentIndex, content: correction.text } });
            }
          }
          content = deduped.content;
        }
        const assistantMsg = {
          role: "assistant",
          content,
          provider: currentModel.provider,
          model: currentModel.id,
          usage,
          stopReason,
          ...(errorMessage ? { errorMessage } : {}),
          ...(startTurn ? { turnStart: true } : {}),
          timestamp: Date.now(),
        };
        if (counted) commitAssistant(assistantMsg);
        emitTurn({ type: "message_end", message: assistantMsg });
      } else if (counted) {
        recordUsageEntry(usage, "turn");
      }
      startTurn = false;
      endMemoryTurn(turnEpoch);
      emitTurn({ type: "turn_end" });
    },
  };
  liveTurnStream = api;
  return api;
}

function spawnJsonlProcess(bin, args, extraEnv, onLine, stdinPayload) {
  return new Promise((resolve, reject) => {
    const child = spawnBinary(bin, args, {
      cwd,
      env: agentRuntimeEnv(extraEnv),
      stdio: [stdinPayload === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    guardStdin(child);
    activeChild = child;
    if (stdinPayload !== undefined) {
      try {
        child.stdin.write(stdinPayload);
        child.stdin.end();
      } catch {}
    }
    let stdoutBuf = "";
    let stderrBuf = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      const buf = stdoutBuf + chunk;
      let pos = 0;
      for (;;) {
        const nl = buf.indexOf("\n", pos);
        if (nl === -1) break;
        const line = buf.slice(pos, nl).replace(/\r$/, "");
        pos = nl + 1;
        if (line.trim()) {
          try {
            onLine(JSON.parse(line));
          } catch {}
        }
      }
      stdoutBuf = detachRemainder(buf, pos);
    });
    child.stderr.on("data", (chunk) => {
      const next = stderrBuf + chunk;
      stderrBuf = next.length > 8000 ? detachString(next.slice(-8000)) : next;
    });
    child.on("error", (err) => {
      activeChild = undefined;
      reject(err);
    });
    child.on("close", (code) => {
      activeChild = undefined;
      if (stdoutBuf.trim()) {
        try {
          onLine(JSON.parse(stdoutBuf.trim()));
        } catch {}
      }
      resolve({ code, stderr: stderrBuf.trim() });
    });
  });
}

// ── Claude Code catalog probe (stream-json control protocol) ─────────────────
// Claude Code has no CLI flag to list models, but its SDK control protocol
// answers an `initialize` request with the models this install and account can
// actually run (aliases resolved through the user's own settings — a custom
// `ANTHROPIC_DEFAULT_*_MODEL` shows up as the real backend id). One throwaway
// `claude` process, no session persisted, no prompt ever sent.
const CLAUDE_PROBE_TIMEOUT_MS = 20_000;
const CLAUDE_CATALOG_TTL_MS = 60_000;
const CLAUDE_CATALOG_RETRY_MS = 15_000;
let claudeCatalogPromise = undefined;
let claudeCatalogCooldownUntil = 0;

function probeClaudeInitialization(bin) {
  return new Promise((resolve) => {
    const requestId = `probe_${crypto.randomUUID()}`;
    const child = spawnBinary(
      bin,
      [
        "--output-format", "stream-json",
        "--verbose",
        "--input-format", "stream-json",
        "--setting-sources", "user,project,local",
        "--strict-mcp-config",
        "--no-session-persistence",
        "--settings", JSON.stringify({ disableAllHooks: true }),
      ],
      {
        cwd,
        env: agentRuntimeEnv({
          ENABLE_CLAUDEAI_MCP_SERVERS: "false",
          CLAUDE_CODE_AUTO_CONNECT_IDE: "0",
          CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: "1",
          CLAUDE_CODE_ENTRYPOINT: "sdk-ts",
        }),
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
      },
    );
    guardStdin(child);
    const finish = (payload) => {
      clearTimeout(timer);
      try {
        if (process.platform === "win32") child.kill();
        else process.kill(-child.pid, "SIGKILL");
      } catch {
        try {
          child.kill();
        } catch {}
      }
      resolve(payload);
    };
    const timer = setTimeout(() => finish(undefined), CLAUDE_PROBE_TIMEOUT_MS);
    timer.unref?.();
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", () => {});
    let buf = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      const combined = buf + chunk;
      let pos = 0;
      for (;;) {
        const nl = combined.indexOf("\n", pos);
        if (nl === -1) break;
        const line = combined.slice(pos, nl).trim();
        pos = nl + 1;
        if (line) {
          try {
            const msg = JSON.parse(line);
            if (msg.type === "control_response" && msg.response?.request_id === requestId && msg.response?.subtype === "success") {
              finish(msg.response.response);
            }
          } catch {}
        }
      }
      buf = detachRemainder(combined, pos);
    });
    child.on("error", () => finish(undefined));
    child.on("close", () => finish(undefined));
    try {
      child.stdin.write(`${JSON.stringify({ type: "control_request", request_id: requestId, request: { subtype: "initialize" } })}\n`);
    } catch {
      finish(undefined);
    }
  });
}

const CLAUDE_EFFORT_LEVELS = new Set(["minimal", "low", "medium", "high", "xhigh", "max"]);
const claudeEfforts = (info) =>
  (Array.isArray(info?.supportedEffortLevels) ? info.supportedEffortLevels : []).filter((e) => typeof e === "string" && CLAUDE_EFFORT_LEVELS.has(e));
// `resolvedModel` carries Claude's `[1m]` context-window suffix — only an
// estimate until a turn's `result.modelUsage` reports the real window
// (`adoptClaudeModelUsage`): aliases, Bedrock/Vertex ids and window sizes
// Anthropic adds later all resolve truthfully there, not here.
const claudeContextWindow = (info) => (typeof info?.resolvedModel === "string" && info.resolvedModel.endsWith("[1m]") ? 1_000_000 : 200_000);

/**
 * Adopts the window Claude Code actually ran at — `result.modelUsage` reports
 * `contextWindow`/`maxOutputTokens` per resolved model. The session's model may
 * sit behind an alias (`default`, `sonnet`, a settings id), so the entry that
 * did the most tokens stands for it when no key matches `currentModel.id`.
 */
function adoptClaudeModelUsage(modelUsage) {
  if (!modelUsage || typeof modelUsage !== "object" || !currentModel) return;
  const usageTotal = (u) =>
    Number(u?.inputTokens || 0) + Number(u?.outputTokens || 0) + Number(u?.cacheReadInputTokens || 0) + Number(u?.cacheCreationInputTokens || 0);
  const entries = Object.entries(modelUsage);
  if (!entries.length) return;
  const [, usage] = entries.find(([id]) => id === currentModel.id) ?? entries.reduce((a, b) => (usageTotal(b[1]) > usageTotal(a[1]) ? b : a));
  const win = Number(usage?.contextWindow);
  const maxOut = Number(usage?.maxOutputTokens);
  const listed = availableModels.find((m) => m === currentModel || (m.id === currentModel.id && m.provider === currentModel.provider));
  if (win > 0) {
    currentModel.contextWindow = win;
    if (listed && listed !== currentModel) listed.contextWindow = win;
  }
  if (maxOut > 0) {
    currentModel.maxTokens = maxOut;
    if (listed && listed !== currentModel) listed.maxTokens = maxOut;
  }
}

/** Adopts the catalog the probe reported; `default` stays the placeholder (it is a pointer, not a model). */
function adoptClaudeModels(init) {
  const reported = Array.isArray(init?.models) ? init.models : [];
  if (!reported.length) return;
  const reportedDefault = reported.find((m) => m?.value === "default");
  const discovered = [engineDefaultModel()];
  if (reportedDefault) {
    discovered[0].reasoning = reportedDefault.supportsEffort === true;
    discovered[0].effortLevels = claudeEfforts(reportedDefault);
    discovered[0].contextWindow = claudeContextWindow(reportedDefault);
  }
  for (const m of reported) {
    const id = String(m?.value ?? "").trim();
    if (!id || id === "default" || discovered.some((d) => d.id === id)) continue;
    discovered.push({
      id,
      name: String(m?.displayName || m?.resolvedModel || id).trim() || id,
      api: "claude",
      provider: "claude",
      reasoning: m?.supportsEffort === true,
      effortLevels: claudeEfforts(m),
      input: ["text", "image"],
      contextWindow: claudeContextWindow(m),
      maxTokens: 16384,
      cost: zeroCost,
    });
  }
  reportedModels = discovered.slice();
  // A selection the probe no longer reports (a stale alias, a removed custom
  // model) stays listed rather than silently snapping the session to default.
  if (currentModel && currentModel.id !== "default" && !discovered.some((m) => m.id === currentModel.id)) {
    discovered.push({ ...currentModel, input: ["text", "image"] });
  }
  const sig = (m) => `${m.provider}/${m.id}:${m.name}:${m.reasoning}`;
  const unchanged = availableModels.length === discovered.length && availableModels.every((m, i) => sig(m) === sig(discovered[i]));
  if (!unchanged) {
    availableModels.splice(0, availableModels.length, ...discovered);
  }
  const wanted = takeInitialModel(availableModels);
  if (wanted) {
    currentModel = wanted;
  } else {
    currentModel = availableModels.find((m) => m.id === currentModel?.id) || availableModels[0];
  }
  if (!unchanged) emit({ type: "models_changed" });
  emitCatalogSnapshot();
}

/**
 * Claude's catalog lives behind one short-lived probe process; concurrent
 * catalog reads share it, a fresh result holds for the TTL, and a failure
 * backs off so a dead CLI never stalls the picker on every open.
 */
function ensureClaudeCatalog(verify = false) {
  if (driver !== "claude") return Promise.resolve();
  if (!claudeCatalogPromise && ((verify && !reportedModels.length) || Date.now() >= claudeCatalogCooldownUntil)) {
    reportedModels = [];
    const bin = resolveDriverBinary();
    if (!bin) return Promise.resolve();
    claudeCatalogPromise = probeClaudeInitialization(bin)
      .then((init) => {
        if (init && Array.isArray(init.commands)) adoptCommands(init.commands);
        if (init && Array.isArray(init.models) && init.models.length) {
          adoptClaudeModels(init);
          claudeCatalogCooldownUntil = Date.now() + CLAUDE_CATALOG_TTL_MS;
        } else {
          claudeCatalogCooldownUntil = Date.now() + CLAUDE_CATALOG_RETRY_MS;
        }
      })
      .catch(() => {
        claudeCatalogCooldownUntil = Date.now() + CLAUDE_CATALOG_RETRY_MS;
      })
      .finally(() => {
        claudeCatalogPromise = undefined;
      });
  }
  return claudeCatalogPromise ?? Promise.resolve();
}

async function runClaudeTurn(bin, promptText, images = [], turnEpoch = sessionEpoch) {
  const permMap = {
    "approval-required": "default",
    "auto-accept-edits": "acceptEdits",
    "full-access": "bypassPermissions",
  };
  const perm = permMap[runtimeMode] || "bypassPermissions";
  const args = [
    "-p",
    "--verbose",
    "--output-format",
    "stream-json",
    "--input-format",
    "stream-json",
    "--include-partial-messages",
    "--permission-mode",
    perm,
  ];
  if (currentModel?.id && currentModel.id !== "default") args.push("--model", currentModel.id);
  // Only a level the user actually picked reaches the engine; while unset, the
  // session keeps Claude's own effort instead of a pipi default.
  if (thinkingLevelSet && thinkingLevel !== "off" && currentModel?.reasoning && (!currentModel.effortLevels?.length || currentModel.effortLevels.includes(thinkingLevel))) {
    args.push("--effort", thinkingLevel);
  }
  if (perm === "bypassPermissions") args.push("--allow-dangerously-skip-permissions");
  if (nativeThreadId) args.push("--resume", nativeThreadId);
  if (hasPipiMcp()) {
    const stdioCmd = forceStdioMcp() ? resolveMcpStdioCommand({ sidecarDir: __dirname, mcpStdioScript }) : undefined;
    const pipiServer = !forceStdioMcp()
      ? { type: "http", url: orchestratorUrl, headers: { Authorization: `Bearer ${orchestratorToken}` } }
      : stdioCmd
        ? {
            command: stdioCmd.command,
            args: stdioCmd.args,
            env: { PIPI_ORCHESTRATOR_URL: orchestratorUrl, PIPI_ORCHESTRATOR_TOKEN: orchestratorToken },
          }
        : undefined;
    if (pipiServer) {
      const mcpJson = JSON.stringify({ mcpServers: { pipi: pipiServer } });
      args.push("--mcp-config", mcpJson, "--append-system-prompt", EXTERNAL_ORCHESTRATION_PROMPT);
    }
  }
  if (Array.isArray(config.extraArgs)) args.push(...config.extraArgs);
  // The prompt goes on stdin as one stream-json user message — the only way
  // image blocks reach the engine; a trailing CLI argument is text-only.
  const content = [
    ...(promptText ? [{ type: "text", text: promptText }] : []),
    ...outboundImageBlocks(images).map((i) => ({ type: "image", source: { type: "base64", media_type: i.mimeType, data: i.data } })),
  ];
  const stdinPayload = `${JSON.stringify({ type: "user", message: { role: "user", content } })}\n`;

  const stream = makeTurnStreamHelper(turnEpoch);
  let completed = false;
  // `modelUsage` is the session's running total, resumed turns included: a turn is
  // its growth since the last one. A resumed session with nothing to measure
  // against (saved before this was kept) has only this turn's own requests.
  let counted = !nativeThreadId ? {} : usageBaseline?.thread === nativeThreadId && usageBaseline.models ? structuredClone(usageBaseline.models) : undefined;
  const samples = new Map(); // message id → usage, should the run end without a `result`
  const { code, stderr } = await spawnJsonlProcess(bin, args, {}, (rec) => {
    if (sessionEpoch === turnEpoch && typeof rec.session_id === "string" && rec.session_id) nativeThreadId = rec.session_id;
    // Claude labels Task/Agent sidechain records with parent_tool_use_id. They
    // carry no stream ordering against the parent response, so rendering them
    // here interleaves parallel subagents into the parent bubble; the parent
    // receives their final results through its own tool_result instead.
    if (rec.parent_tool_use_id && (rec.type === "stream_event" || rec.type === "assistant" || rec.type === "user")) return;
    if (rec.type === "stream_event" && rec.event?.type === "content_block_delta") {
      const delta = rec.event.delta;
      if (delta?.type === "text_delta" && delta.text) stream.textDelta(delta.text);
      else if (delta?.type === "thinking_delta" && delta.thinking) stream.thinkDelta(delta.thinking);
    } else if (rec.type === "assistant" && Array.isArray(rec.message?.content)) {
      const sample = claudeAssistantSample(rec);
      if (sample) {
        samples.set(sample.id, sample);
        // The conversation's own request (a subagent's has a parent): what it held is the context.
        if (!rec.parent_tool_use_id && sessionEpoch === turnEpoch) contextTokens = tokensOf(sample);
      }
      for (const b of rec.message.content) {
        if (b.type === "thinking" && b.thinking && !stream.thinkBuf) stream.thinkDelta(b.thinking);
        else if (b.type === "text" && b.text && !stream.textBuf) stream.textDelta(b.text);
        else if (b.type === "tool_use" && b.id && b.name) stream.toolStart(b.id, b.name, b.input || {});
      }
    } else if (rec.type === "user" && Array.isArray(rec.message?.content)) {
      for (const b of rec.message.content) {
        if (b.type === "tool_result" && b.tool_use_id) {
          stream.toolEnd(b.tool_use_id, normalizeToolResultPayload(b.content), !!b.is_error);
        }
      }
    } else if (rec.type === "result") {
      completed = true;
      const total = counted ?? {};
      const parts = claudeResultParts(rec, total);
      for (const part of counted ? parts : samples.values()) stream.usage(part);
      counted = total;
      samples.clear();
      if (sessionEpoch === turnEpoch && nativeThreadId) usageBaseline = { thread: nativeThreadId, models: total };
      if (sessionEpoch === turnEpoch) adoptClaudeModelUsage(rec.modelUsage);
      const isErr = !!rec.is_error;
      if (!isErr && typeof rec.result === "string" && rec.result && !stream.hasBlocks && !stream.textBuf) {
        stream.textDelta(rec.result);
      }
      stream.finish(abortRequested ? "aborted" : isErr ? "error" : "stop", isErr ? String(rec.result || stderr || "Claude Code failed") : undefined);
    }
  }, stdinPayload);
  if (!completed) {
    // No `result` (interrupted, or the CLI died). Claude keeps the session's total
    // through it and the next turn's `result` carries what this one used, cost
    // included — so it is counted then, not here as well. Only a session with no
    // total to measure against counts the requests it saw.
    if (!counted) for (const sample of samples.values()) stream.usage(sample);
    else if (sessionEpoch === turnEpoch && nativeThreadId) usageBaseline = { thread: nativeThreadId, models: counted };
    stream.finish(abortRequested ? "aborted" : code === 0 ? "stop" : "error", code !== 0 && !abortRequested ? stderr || `Claude exited with code ${code}` : undefined);
  }
}

// ── Codex Native `app-server` Driver + Fixed `codex exec` Fallback ──────────
const CODEX_CATALOG_TTL_MS = 60_000;
const CODEX_CATALOG_RETRY_MS = 15_000;
const CODEX_APP_SERVER_RETRY_MS = 30_000;
let codexClient = undefined;
let codexClientPromise = undefined;
let codexServerFingerprint;
let codexAppServerFailedUntil = 0;
let codexCatalogPromise = undefined;
let codexCatalogCooldownUntil = 0;
let codexThreadId = undefined;
let codexActiveTurn = undefined;
let codexConfiguredServiceTier = undefined; // config/read's global service_tier default
let codexThreadServiceTier = undefined; // thread/start or thread/resume's effective saved tier

function codexMcpConfig() {
  const args = [];
  const env = {};
  if (hasPipiMcp()) {
    if (!forceStdioMcp()) {
      args.push(
        "-c",
        `mcp_servers.pipi.url=${JSON.stringify(orchestratorUrl)}`,
        "-c",
        `mcp_servers.pipi.bearer_token_env_var=${JSON.stringify("PIPI_ORCHESTRATOR_TOKEN")}`,
      );
      env.PIPI_ORCHESTRATOR_TOKEN = orchestratorToken;
    } else {
      const stdioCmd = resolveMcpStdioCommand({ sidecarDir: __dirname, mcpStdioScript });
      if (stdioCmd) {
        args.push(
          "-c",
          `mcp_servers.pipi.command=${JSON.stringify(stdioCmd.command)}`,
          "-c",
          `mcp_servers.pipi.args=${JSON.stringify(stdioCmd.args)}`,
          "-c",
          `mcp_servers.pipi.env.PIPI_ORCHESTRATOR_URL=${JSON.stringify(orchestratorUrl)}`,
          "-c",
          `mcp_servers.pipi.env.PIPI_ORCHESTRATOR_TOKEN=${JSON.stringify(orchestratorToken)}`,
        );
      }
    }
  }
  return { args, env };
}

/** Resolves prompt images to readable local file paths (reusing existing paths or materializing inline bytes into mediaCacheDir). */
async function materializeCodexImagePaths(images) {
  if (!IMAGE_DRIVERS.has(driver)) return [];
  if (Array.isArray(currentModel?.input) && !currentModel.input.includes("image")) return [];
  const paths = [];
  for (const block of imageBlocks(images)) {
    let filePath;
    for (const candidate of [block.path, block.cachePath]) {
      if (typeof candidate === "string" && candidate) {
        try {
          if (fs.statSync(candidate).isFile()) {
            filePath = candidate;
            break;
          }
        } catch {}
      }
    }
    if (!filePath && typeof block.data === "string" && block.data) {
      filePath = await cacheInlineImage(block.data, block.mimeType);
    }
    if (filePath) paths.push(filePath);
  }
  return paths;
}

function showCodexDialog(client, requestId, dialog, resultOf) {
  const id = `codex_ui_${crypto.randomUUID()}`;
  pendingUiRequests.set(id, {
    requestId,
    resultOf,
    reply: (result) => client?.respond(requestId, result),
  });
  emit({ type: "extension_ui_request", id, ...dialog });
}

function dropCodexAppServer(reason = "codex app-server stopped") {
  const client = codexClient;
  codexClient = undefined;
  codexThreadId = undefined;
  cancelAcpDialogs(false);
  if (codexActiveTurn && !codexActiveTurn.settled) {
    codexActiveTurn.settled = true;
    codexActiveTurn.rejectDone(new Error(reason));
  }
  if (client) client.close(reason, "SIGKILL");
}

function codexReasoningText(item) {
  if (Array.isArray(item?.summary) && item.summary.length) {
    return item.summary.map((part) => (typeof part === "string" ? part : part?.text || "")).filter(Boolean).join("\n");
  }
  if (typeof item?.text === "string" && item.text) return item.text;
  if (Array.isArray(item?.content) && item.content.length) {
    return item.content.map((part) => (typeof part === "string" ? part : part?.text || "")).filter(Boolean).join("\n");
  }
  return "";
}

function codexTodoListText(item) {
  const entries = Array.isArray(item?.items) ? item.items : Array.isArray(item?.todos) ? item.todos : [];
  if (!entries.length) return typeof item?.text === "string" ? item.text : "";
  return entries
    .map((entry) => {
      if (typeof entry === "string") return `- [ ] ${entry}`;
      const done = entry?.completed === true || entry?.status === "completed" || entry?.done === true;
      return `- [${done ? "x" : " "}] ${String(entry?.text || entry?.title || entry?.content || "").trim()}`;
    })
    .filter(Boolean)
    .join("\n");
}

function codexMcpResult(result) {
  if (!result || typeof result !== "object") return normalizeMcpResultPayload(result);
  if (result.structuredContent === undefined && result.structured_content !== undefined) {
    return normalizeMcpResultPayload({ ...result, structuredContent: result.structured_content });
  }
  return normalizeMcpResultPayload(result);
}

function handleCodexServerRequest(msg) {
  const client = codexClient;
  if (!client?.alive) return;
  const approval = parseCodexApprovalRequest(msg.method, msg.params);
  if (approval) {
    if (abortRequested || sessionChange) {
      client.respond(msg.id, approval.decisionOf("cancel"));
      return;
    }
    if (runtimeMode === "full-access" || (runtimeMode === "auto-accept-edits" && approval.kind === "fileChange")) {
      client.respond(msg.id, approval.decisionOf("accept"));
      return;
    }
    showCodexDialog(
      client,
      msg.id,
      {
        method: "confirm",
        title: approval.title,
        message: approval.message,
      },
      (answer) => {
        if (answer?.cancelled) return approval.decisionOf("cancel");
        if (answer?.confirmed === true) return approval.decisionOf(answer?.session ? "acceptForSession" : "accept");
        return approval.decisionOf("decline");
      },
    );
    return;
  }
  if (msg.method === "item/tool/requestUserInput") {
    const fields = parseCodexUserInputQuestions(msg.params);
    if (!fields || abortRequested || sessionChange) {
      client.respond(msg.id, { answers: {} });
      return;
    }
    showCodexDialog(
      client,
      msg.id,
      {
        method: "form",
        agent: config.customAgent?.name || AGENT_NAMES[agentId] || "Codex",
        title: "",
        message: "",
        fields,
      },
      (answer) => {
        const response = formatCodexUserInputResponse(fields, answer);
        if (!answer?.cancelled && !answer?.declined) {
          const said = formAnswerText(fields, answer?.answers);
          if (said) insertTurnUser([{ type: "text", text: said }]);
        }
        return response;
      },
    );
    return;
  }
  client.respondError(msg.id, -32601, `Unsupported Codex server request: ${msg.method}`);
}

function handleCodexNotification(msg) {
  const method = String(msg?.method || "");
  const params = msg?.params && typeof msg.params === "object" ? msg.params : {};
  const active = codexActiveTurn;

  // app-server notifications are not necessarily scoped to the turn this bridge
  // is awaiting (stale resumed threads and child/subagent work share the same
  // JSON-RPC connection). Never let a foreign thread/turn stream text into — or
  // worse, complete — the active user turn.
  if (active) {
    if (typeof params.threadId === "string" && params.threadId && params.threadId !== active.threadId) return;
    const notificationTurnId = typeof params.turnId === "string" && params.turnId ? params.turnId : typeof params.turn?.id === "string" && params.turn.id ? params.turn.id : undefined;
    if (active.turnId && notificationTurnId && notificationTurnId !== active.turnId) return;
  }

  if (method === "thread/tokenUsage/updated") {
    const parsed = parseCodexTokenUsage(params);
    if (parsed) {
      if (active && sessionEpoch === active.turnEpoch && parsed.total) {
        active.latestTotal = params.tokenUsage ?? params.token_usage ?? parsed.total;
      }
      if (!active || sessionEpoch === active.turnEpoch) {
        if (parsed.contextTokens !== undefined) contextTokens = parsed.contextTokens;
        if (parsed.contextWindow !== undefined) {
          contextWindow = parsed.contextWindow;
          if (currentModel && !currentModel.contextWindow) {
            currentModel.contextWindow = parsed.contextWindow;
          }
        }
      }
    }
    return;
  }

  if (!active || active.settled) return;
  const { stream } = active;

  if (method === "turn/started") {
    const turnId = params.turn?.id || params.turnId;
    if (typeof turnId === "string" && turnId) active.turnId = turnId;
    return;
  }

  if (method === "error") {
    const retry = parseCodexTransientError(params);
    if (retry) {
      stream.retry(retry.attempt, retry.maxAttempts, retry.message);
      return;
    }
    const errMsg = String(params.error?.message || params.message || "Codex turn failed").trim();
    if (errMsg) active.lastFatalError = errMsg;
    return;
  }

  if (method === "turn/completed") {
    const turn = params.turn && typeof params.turn === "object" ? params.turn : params;
    const status = String(turn.status || "completed").toLowerCase();
    const errorMessage = turn.error?.message || params.error?.message || active.lastFatalError;
    active.settled = true;
    active.resolveDone({ status, errorMessage });
    return;
  }

  if (method === "item/agentMessage/delta") {
    const id = String(params.itemId || params.item_id || "msg");
    const delta = typeof params.delta === "string" ? params.delta : "";
    if (delta) {
      active.streamedText.set(id, (active.streamedText.get(id) || "") + delta);
      stream.textDelta(delta);
    }
    return;
  }

  if (method === "item/reasoning/textDelta" || method === "item/reasoning/summaryTextDelta") {
    const id = String(params.itemId || params.item_id || "reasoning");
    const delta = typeof params.delta === "string" ? params.delta : "";
    if (delta) {
      active.streamedReasoning.set(id, (active.streamedReasoning.get(id) || "") + delta);
      stream.thinkDelta(delta);
    }
    return;
  }

  if (method === "item/reasoning/summaryPartAdded") {
    const id = String(params.itemId || params.item_id || "reasoning");
    const prev = active.streamedReasoning.get(id) || "";
    if (prev && !prev.endsWith("\n")) {
      active.streamedReasoning.set(id, `${prev}\n\n`);
      stream.thinkDelta("\n\n");
    }
    return;
  }

  if (method === "item/plan/delta") {
    const id = String(params.itemId || params.item_id || "plan");
    const delta = typeof params.delta === "string" ? params.delta : "";
    if (delta) {
      active.streamedPlan.set(id, (active.streamedPlan.get(id) || "") + delta);
      stream.textDelta(delta);
    }
    return;
  }

  if (method === "item/commandExecution/outputDelta" || method === "item/fileChange/outputDelta") {
    const id = String(params.itemId || params.item_id || "");
    const delta = typeof params.delta === "string" ? params.delta : "";
    if (id && delta) {
      const combined = (active.streamedToolOutput.get(id) || "") + delta;
      const next = combined.length > MEMORY_TOOL_OUTPUT_CHARS ? detachString(combined.slice(-MEMORY_TOOL_OUTPUT_CHARS)) : combined;
      active.streamedToolOutput.set(id, next);
      stream.toolUpdate(id, next);
    }
    return;
  }

  if (method === "item/started" || method === "item/completed") {
    const item = params.item;
    if (!item || typeof item !== "object") return;
    const isCompleted = method === "item/completed";
    const id = String(item.id || params.itemId || "item");
    const type = String(item.type || "");

    if (type === "agentMessage" || type === "agent_message") {
      if (typeof item.text === "string" && item.text) {
        const seen = active.streamedText.get(id) || "";
        if (!seen) {
          if (!isCompleted) active.streamedText.set(id, item.text);
          stream.textDelta(item.text);
        } else if (item.text.startsWith(seen) && item.text.length > seen.length) {
          if (!isCompleted) active.streamedText.set(id, item.text);
          stream.textDelta(item.text.slice(seen.length));
        }
      }
      if (isCompleted) active.streamedText.delete(id);
    } else if (type === "reasoning") {
      const full = codexReasoningText(item);
      if (full) {
        const seen = active.streamedReasoning.get(id) || "";
        if (!seen) {
          if (!isCompleted) active.streamedReasoning.set(id, full);
          stream.thinkDelta(full);
        } else if (full.startsWith(seen) && full.length > seen.length) {
          if (!isCompleted) active.streamedReasoning.set(id, full);
          stream.thinkDelta(full.slice(seen.length));
        }
      }
      if (isCompleted) active.streamedReasoning.delete(id);
    } else if (type === "commandExecution" || type === "command_execution") {
      const cmd = Array.isArray(item.command) ? item.command.join(" ") : String(item.command || "");
      stream.toolStart(id, "bash", { command: cmd, ...(item.cwd ? { cwd: item.cwd } : {}) });
      if (isCompleted) {
        const output = item.aggregatedOutput ?? item.aggregated_output ?? active.streamedToolOutput.get(id) ?? "";
        active.streamedToolOutput.delete(id);
        const exitCode = item.exitCode ?? item.exit_code;
        const isError = item.status === "failed" || item.status === "declined" || (typeof exitCode === "number" && exitCode !== 0);
        stream.toolEnd(id, output, isError);
      }
    } else if (type === "fileChange" || type === "file_change") {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      stream.toolStart(id, "edit", { path: changes.map((c) => c?.path).filter(Boolean).join(", ") || "files" });
      if (isCompleted) {
        const summary =
          changes.map((c) => `${c?.kind?.type || c?.kind || "edit"}: ${c?.path || ""}`).join("\n") ||
          active.streamedToolOutput.get(id) ||
          "";
        active.streamedToolOutput.delete(id);
        const isError = item.status === "failed" || item.status === "declined";
        stream.toolEnd(id, summary, isError);
      }
    } else if (type === "mcpToolCall" || type === "mcp_tool_call") {
      const rawName =
        item.server === "pipi"
          ? item.tool || "mcp"
          : item.tool
            ? item.server
              ? `mcp__${item.server}__${item.tool}`
              : item.tool
            : "mcp";
      stream.toolStart(id, rawName, item.arguments || {}, { isMcp: true, rawName, rawInput: item.arguments || {} });
      if (isCompleted) {
        if (item.error || item.status === "failed") {
          stream.toolEnd(id, typeof item.error === "string" ? item.error : JSON.stringify(item.error || "MCP tool failed"), true);
        } else {
          stream.toolEnd(id, codexMcpResult(item.result), false);
        }
      }
    } else if (type === "webSearch" || type === "web_search") {
      const query = String(item.query || item.action?.query || "");
      stream.toolStart(id, "web_search", { query });
      if (isCompleted) {
        const out = typeof item.result === "string" ? item.result : item.action?.url || query || "done";
        stream.toolEnd(id, out, item.status === "failed");
      }
    } else if (type === "plan") {
      if (typeof item.text === "string" && item.text) {
        const seen = active.streamedPlan.get(id) || "";
        if (!seen) {
          if (!isCompleted) active.streamedPlan.set(id, item.text);
          stream.textDelta(item.text);
        } else if (item.text.startsWith(seen) && item.text.length > seen.length) {
          if (!isCompleted) active.streamedPlan.set(id, item.text);
          stream.textDelta(item.text.slice(seen.length));
        }
      }
      if (isCompleted) active.streamedPlan.delete(id);
    } else if (type === "todoList" || type === "todo_list") {
      stream.toolStart(id, "todo_list", {});
      if (isCompleted) {
        stream.toolEnd(id, codexTodoListText(item), false);
      }
    }
  }
}

function handleCodexClose({ reason }) {
  codexClient = undefined;
  codexThreadId = undefined;
  cancelAcpDialogs(false);
  if (codexActiveTurn && !codexActiveTurn.settled) {
    codexActiveTurn.settled = true;
    codexActiveTurn.rejectDone(new Error(reason || "codex app-server closed unexpectedly"));
  }
}

async function ensureCodexAppServer(bin) {
  if (codexClient?.alive && codexClient.initialized) return codexClient;
  if (Date.now() < codexAppServerFailedUntil) return undefined;
  if (codexClientPromise) return codexClientPromise;

  const starting = (async () => {
    if (closed) return undefined;
    codexServerFingerprint = buildVersionFingerprint(bin)?.fingerprint;
    const mcp = codexMcpConfig();
    const extraArgs = Array.isArray(config.extraArgs) ? config.extraArgs : [];
    const client = createCodexAppServerClient({
      bin,
      cwd,
      env: agentRuntimeEnv(mcp.env),
      args: [...mcp.args, ...extraArgs],
      onNotification: handleCodexNotification,
      onServerRequest: handleCodexServerRequest,
      onClose: (info) => {
        if (codexClient === client) handleCodexClose(info);
      },
    });
    try {
      await client.initialize();
      if (closed) {
        client.close("codex app-server closed during initialize", "SIGKILL");
        return undefined;
      }
      codexClient = client;
      codexAppServerFailedUntil = 0;
      return client;
    } catch {
      client.close("codex app-server initialize failed", "SIGKILL");
      codexAppServerFailedUntil = Date.now() + CODEX_APP_SERVER_RETRY_MS;
      return undefined;
    }
  })();

  codexClientPromise = starting.finally(() => {
    codexClientPromise = undefined;
  });
  return codexClientPromise;
}

function syncCodexModelConfigs() {
  if (driver !== "codex") return;
  const cfg = buildCodexServiceTierConfig(currentModel, {
    selectedValue: codexServiceTier,
    configuredValue: codexConfiguredServiceTier,
    threadValue: codexThreadServiceTier,
  });
  sessionModelConfigs = cfg ? [cfg] : [];
}

function adoptCodexConfig(response) {
  const raw = response?.config?.service_tier ?? response?.config?.serviceTier;
  codexConfiguredServiceTier = typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
  syncCodexModelConfigs();
}

function codexSelectedServiceTierWire() {
  return codexServiceTierWireValue(codexServiceTier, currentModel);
}

function adoptCodexThreadSettings(response) {
  const raw = response?.serviceTier ?? response?.service_tier;
  codexThreadServiceTier = typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
  syncCodexModelConfigs();
}

function adoptCodexModels(response) {
  const { models: discovered, defaultModelId } = normalizeCodexModels(response, { agentId, zeroCost });
  if (!discovered.length) return;
  reportedModels = discovered.slice();
  if (currentModel && currentModel.id !== "default" && !discovered.some((m) => m.id === currentModel.id)) {
    discovered.push({ ...currentModel });
  }
  const sig = (m) =>
    `${m.provider}/${m.id}:${m.name}:${m.reasoning}:${(m.effortLevels || []).join(",")}:${(m.input || []).join(",")}:${(m.serviceTiers || []).map((tier) => `${tier.id}|${tier.name}|${tier.description || ""}`).join(",")}:${m.defaultServiceTier || ""}`;
  const unchanged = availableModels.length === discovered.length && availableModels.every((m, i) => sig(m) === sig(discovered[i]));
  if (!unchanged) {
    availableModels.splice(0, availableModels.length, ...discovered);
  }
  const wanted = takeInitialModel(availableModels);
  if (wanted) {
    currentModel = wanted;
  } else if (currentModel && currentModel.id !== "default") {
    currentModel = availableModels.find((m) => m.id === currentModel.id) || availableModels.find((m) => m.id === defaultModelId) || availableModels[0];
  } else {
    currentModel = availableModels.find((m) => m.id === defaultModelId) || availableModels[0];
  }
  if (!thinkingLevelSet && currentModel?.defaultEffort && currentModel.defaultEffort !== thinkingLevel) {
    thinkingLevel = currentModel.defaultEffort;
    emit({ type: "thinking_level_changed", level: thinkingLevel });
  }
  syncCodexModelConfigs();
  if (!unchanged) emit({ type: "models_changed" });
  emitCatalogSnapshot();
}

function ensureCodexCatalog(verify = false) {
  if (closed || driver !== "codex") return Promise.resolve();
  // An upgrade can add app-server or model/list at the same path. Explicit
  // verification also covers shims whose file metadata never changes.
  let bin;
  if (codexServerFingerprint && isDefaultModelOnly(availableModels)) {
    bin = resolveDriverBinary();
    const fingerprint = bin && buildVersionFingerprint(bin)?.fingerprint;
    const changed = fingerprint && fingerprint !== codexServerFingerprint;
    if (codexCatalogPromise && (changed || verify)) {
      return codexCatalogPromise.then(() => codexCatalogPromise ?? ensureCodexCatalog(verify));
    }
    if (changed || (verify && codexCatalogCooldownUntil > 0)) {
      if (isStreaming) {
        void turnPromise?.then(() => ensureCodexCatalog(verify)).catch(() => undefined);
        return Promise.resolve();
      }
      if (codexClient) dropCodexAppServer("Retrying Codex model discovery");
      codexAppServerFailedUntil = 0;
      codexCatalogCooldownUntil = 0;
    }
  }
  if (!codexCatalogPromise && ((verify && !reportedModels.length) || Date.now() >= codexCatalogCooldownUntil)) {
    reportedModels = [];
    bin ??= resolveDriverBinary();
    if (!bin) return Promise.resolve();
    codexCatalogPromise = ensureCodexAppServer(bin)
      .then(async (client) => {
        if (!client) return undefined;
        const [models, configRead] = await Promise.all([
          client.request("model/list", {}, 15_000),
          client.request("config/read", {}, 10_000).catch(() => undefined),
        ]);
        return { models, configRead };
      })
      .then((res) => {
        const modelsRes = res?.models;
        const list = Array.isArray(modelsRes?.data) ? modelsRes.data : Array.isArray(modelsRes?.models) ? modelsRes.models : Array.isArray(modelsRes) ? modelsRes : [];
        if (res?.configRead) adoptCodexConfig(res.configRead);
        if (list.length) {
          adoptCodexModels(modelsRes);
          codexCatalogCooldownUntil = Date.now() + CODEX_CATALOG_TTL_MS;
        } else {
          codexCatalogCooldownUntil = Date.now() + CODEX_CATALOG_RETRY_MS;
        }
      })
      .catch(() => {
        codexCatalogCooldownUntil = Date.now() + CODEX_CATALOG_RETRY_MS;
      })
      .finally(() => {
        codexCatalogPromise = undefined;
      });
  }
  return codexCatalogPromise ?? Promise.resolve();
}

async function ensureCodexThread(client, turnEpoch) {
  if (codexThreadId && codexThreadId === nativeThreadId) return codexThreadId;
  const policy = codexRuntimePolicy(runtimeMode);
  const serviceTier = codexSelectedServiceTierWire();
  const threadParams = {
    cwd,
    approvalPolicy: policy.approvalPolicy,
    sandbox: policy.sandbox,
    serviceName: "pipi",
    ...(currentModel?.id && currentModel.id !== "default" ? { model: currentModel.id } : {}),
    ...(serviceTier !== undefined ? { serviceTier } : {}),
    ...(hasPipiMcp() ? { developerInstructions: EXTERNAL_ORCHESTRATION_PROMPT } : {}),
  };
  if (nativeThreadId) {
    try {
      const resumed = await client.request("thread/resume", { threadId: nativeThreadId, ...threadParams }, 20_000);
      adoptCodexThreadSettings(resumed);
      const id = resumed?.thread?.id || resumed?.threadId || nativeThreadId;
      codexThreadId = String(id);
      if (sessionEpoch === turnEpoch) nativeThreadId = codexThreadId;
      return codexThreadId;
    } catch {
      // Thread not found or incompatible on disk — start a fresh thread cleanly.
    }
  }
  const started = await client.request("thread/start", threadParams, 20_000);
  adoptCodexThreadSettings(started);
  const id = started?.thread?.id || started?.threadId;
  if (typeof id !== "string" || !id) {
    throw new Error("codex app-server thread/start did not return a thread id");
  }
  codexThreadId = id;
  if (sessionEpoch === turnEpoch) {
    nativeThreadId = id;
    usageBaseline = { thread: id, input: 0, cached: 0, output: 0 };
  }
  return id;
}

async function runCodexAppServerTurn(client, promptText, images, turnEpoch) {
  const threadId = await ensureCodexThread(client, turnEpoch);
  const imagePaths = await materializeCodexImagePaths(images);
  const policy = codexRuntimePolicy(runtimeMode);
  const effort = thinkingLevelSet ? normalizeCodexEffort(thinkingLevel, currentModel?.effortLevels) : undefined;
  const serviceTier = codexSelectedServiceTierWire();
  const turnParams = {
    threadId,
    input: buildCodexTurnInput(promptText, imagePaths),
    cwd,
    approvalPolicy: policy.approvalPolicy,
    sandboxPolicy: policy.sandboxPolicy,
    ...(currentModel?.id && currentModel.id !== "default" ? { model: currentModel.id } : {}),
    ...(serviceTier !== undefined ? { serviceTier } : {}),
    ...(effort ? { effort } : {}),
  };

  const stream = makeTurnStreamHelper(turnEpoch);
  let resolveDone;
  let rejectDone;
  const done = new Promise((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });

  const active = {
    turnEpoch,
    threadId,
    turnId: undefined,
    stream,
    done,
    resolveDone,
    rejectDone,
    settled: false,
    latestTotal: undefined,
    lastFatalError: undefined,
    streamedText: new Map(),
    streamedReasoning: new Map(),
    streamedPlan: new Map(),
    streamedToolOutput: new Map(),
    canSteer() {
      return Boolean(this.turnId && client.alive && !this.settled);
    },
    async steer() {
      if (!this.canSteer()) return false;
      const next = dequeueNextTurn();
      if (!next) return false;
      emit({
        type: "queue_update",
        steering: queuedSteering.map((q) => q.text),
        followUp: queuedFollowUp.map((q) => q.text),
      });
      const steerImagePaths = await materializeCodexImagePaths(next.images);
      try {
        await client.request(
          "turn/steer",
          {
            threadId,
            expectedTurnId: this.turnId,
            input: buildCodexTurnInput(next.text, steerImagePaths),
          },
          15_000,
          () => {
            if (sessionEpoch === turnEpoch) insertTurnUser([{ type: "text", text: next.text }, ...next.images]);
          },
        );
        return true;
      } catch {
        queuedSteering.unshift(next);
        emit({
          type: "queue_update",
          steering: queuedSteering.map((q) => q.text),
          followUp: queuedFollowUp.map((q) => q.text),
        });
        return false;
      }
    },
  };
  codexActiveTurn = active;

  try {
    const startRes = await client.request("turn/start", turnParams, 30_000);
    const startedTurnId = startRes?.turn?.id || startRes?.turnId;
    if (typeof startedTurnId === "string" && startedTurnId && !active.turnId) {
      active.turnId = startedTurnId;
    }
    if (abortRequested && active.turnId) {
      client.request("turn/interrupt", { threadId, turnId: active.turnId }, 5_000).catch(() => undefined);
    }
    const outcome = await done;
    if (sessionEpoch === turnEpoch && active.latestTotal) {
      const known = usageBaseline?.thread === threadId ? usageBaseline : undefined;
      const read = codexTurnPart(active.latestTotal, known, currentModel?.id || "");
      if (read) {
        if (known) stream.usage(read.part);
        usageBaseline = { thread: threadId, ...read.total };
      }
    }
    const aborted = abortRequested || outcome.status === "interrupted";
    const failed = !aborted && outcome.status === "failed";
    stream.finish(aborted ? "aborted" : failed ? "error" : "stop", failed ? outcome.errorMessage || "Codex turn failed" : undefined);
  } catch (err) {
    if (sessionEpoch === turnEpoch && active.latestTotal) {
      const known = usageBaseline?.thread === threadId ? usageBaseline : undefined;
      const read = codexTurnPart(active.latestTotal, known, currentModel?.id || "");
      if (read) {
        if (known) stream.usage(read.part);
        usageBaseline = { thread: threadId, ...read.total };
      }
    }
    const aborted = abortRequested && !steerInterrupt;
    stream.finish(aborted ? "aborted" : "error", !aborted ? (err instanceof Error ? err.message : String(err)) : undefined);
  } finally {
    cancelAcpDialogs();
    if (codexActiveTurn === active) codexActiveTurn = undefined;
  }
}

async function runCodexExecTurn(bin, promptText, images = [], turnEpoch = sessionEpoch) {
  const resumed = !!nativeThreadId;
  const mcp = codexMcpConfig();
  const imagePaths = await materializeCodexImagePaths(images);
  const serviceTier = codexSelectedServiceTierWire();
  const args = codexExecArgs({
    nativeThreadId,
    modelId: currentModel?.id,
    thinkingLevel,
    thinkingLevelSet,
    supportedEfforts: currentModel?.effortLevels,
    serviceTier,
    runtimeMode,
    mcpArgs: mcp.args,
    developerInstructions: hasPipiMcp() ? EXTERNAL_ORCHESTRATION_PROMPT : undefined,
    imagePaths,
    extraArgs: Array.isArray(config.extraArgs) ? config.extraArgs : [],
  });

  const stream = makeTurnStreamHelper(turnEpoch);
  let completed = false;
  const { code, stderr } = await spawnJsonlProcess(
    bin,
    args,
    mcp.env,
    (rec) => {
      const t = String(rec.type || "");
      if (t === "thread.started" && rec.thread_id) {
        if (sessionEpoch === turnEpoch) {
          nativeThreadId = rec.thread_id;
          // A thread begun here starts from nothing: its total is all this session's.
          if (!resumed) usageBaseline = { thread: nativeThreadId, input: 0, cached: 0, output: 0 };
        }
      } else if ((t === "item.started" || t === "item.updated" || t === "item.completed") && rec.item) {
        const item = rec.item;
        const id = item.id || "item";
        if (item.type === "reasoning" && t === "item.completed") {
          const text = codexReasoningText(item);
          if (text) stream.thinkDelta(text);
        } else if ((item.type === "agent_message" || item.type === "agentMessage") && typeof item.text === "string") {
          const delta = item.text.startsWith(stream.textBuf) ? item.text.slice(stream.textBuf.length) : item.text;
          stream.textDelta(delta);
        } else if (item.type === "command_execution" || item.type === "commandExecution") {
          const cmd = Array.isArray(item.command) ? item.command.join(" ") : item.command || "";
          stream.toolStart(id, "bash", { command: cmd });
          if (t === "item.completed") {
            const output = item.aggregated_output ?? item.aggregatedOutput ?? "";
            const exitCode = item.exit_code ?? item.exitCode ?? 0;
            stream.toolEnd(id, output, exitCode !== 0);
          }
        } else if (item.type === "file_change" || item.type === "fileChange") {
          const changes = Array.isArray(item.changes) ? item.changes : [];
          stream.toolStart(id, "edit", { path: changes.map((c) => c.path).join(", ") || "files" });
          if (t === "item.completed") {
            stream.toolEnd(id, changes.map((c) => `${c.kind?.type || c.kind || "edit"}: ${c.path || ""}`).join("\n"), false);
          }
        } else if (item.type === "mcp_tool_call" || item.type === "mcpToolCall") {
          stream.toolStart(id, item.tool || "mcp", item.arguments || {});
          if (t === "item.completed") {
            if (item.error) stream.toolEnd(id, typeof item.error === "string" ? item.error : JSON.stringify(item.error), true);
            else stream.toolEnd(id, codexMcpResult(item.result), false);
          }
        } else if (item.type === "web_search" || item.type === "webSearch") {
          const query = String(item.query || item.action?.query || "");
          stream.toolStart(id, "web_search", { query });
          if (t === "item.completed") stream.toolEnd(id, typeof item.result === "string" ? item.result : query || "done", false);
        } else if (item.type === "todo_list" || item.type === "todoList") {
          stream.toolStart(id, "todo_list", {});
          if (t === "item.completed") stream.toolEnd(id, codexTodoListText(item), false);
        } else if (item.type === "plan" && t === "item.completed" && typeof item.text === "string" && item.text) {
          const delta = item.text.startsWith(stream.textBuf) ? item.text.slice(stream.textBuf.length) : item.text;
          stream.textDelta(delta);
        }
      } else if (t === "turn.completed") {
        completed = true;
        if (sessionEpoch === turnEpoch) {
          // A turn interrupted before this record is not lost: the thread's total still holds it for the next reading.
          const known = usageBaseline?.thread === nativeThreadId ? usageBaseline : undefined;
          const read = codexTurnPart(rec.usage, known, currentModel?.id || "");
          if (read) {
            // A thread resumed with nothing to measure against (a session saved before
            // usage was read per turn): its total is mostly earlier turns, so this one
            // goes uncounted rather than counted many times over.
            if (known) stream.usage(read.part);
            usageBaseline = { thread: nativeThreadId, ...read.total };
          }
        }
        stream.finish(abortRequested ? "aborted" : "stop");
      } else if (t === "error") {
        const retry = parseCodexTransientError(rec);
        if (retry) {
          stream.retry(retry.attempt, retry.maxAttempts, retry.message);
        } else {
          completed = true;
          const msg = rec.error?.message || rec.message || stderr || "Codex turn failed";
          stream.finish("error", msg);
        }
      } else if (t === "turn.failed") {
        completed = true;
        const msg = rec.error?.message || rec.message || stderr || "Codex turn failed";
        stream.finish("error", msg);
      }
    },
    promptText,
  );
  if (!completed) {
    stream.finish(abortRequested ? "aborted" : code === 0 ? "stop" : "error", code !== 0 && !abortRequested ? stderr || `Codex exited with code ${code}` : undefined);
  }
}

async function runCodexTurn(bin, promptText, images = [], turnEpoch = sessionEpoch) {
  const client = await ensureCodexAppServer(bin);
  if (client?.alive && client.initialized) {
    await runCodexAppServerTurn(client, promptText, images, turnEpoch);
    return;
  }
  await runCodexExecTurn(bin, promptText, images, turnEpoch);
}

async function runOpenCodeTurn(bin, promptText, turnEpoch = sessionEpoch) {
  const args = ["run", "--format", "json"];
  if (currentModel?.id && currentModel.id !== "default") args.push("-m", currentModel.id);
  if (nativeThreadId) args.push("-s", nativeThreadId);
  if (Array.isArray(config.extraArgs)) args.push(...config.extraArgs);
  args.push(promptText);

  const stream = makeTurnStreamHelper(turnEpoch);
  const { code, stderr } = await spawnJsonlProcess(bin, args, {}, (rec) => {
    if (sessionEpoch === turnEpoch && rec.sessionID) nativeThreadId = rec.sessionID;
    if (rec.type === "text" && rec.part?.text) stream.textDelta(rec.part.text);
    else if (rec.type === "reasoning" && rec.part?.text) stream.thinkDelta(rec.part.text);
    else if (rec.type === "step_finish" || rec.part?.type === "step-finish") {
      const part = openCodeStepPart(rec.part);
      if (part) {
        stream.usage(part);
        if (sessionEpoch === turnEpoch) contextTokens = tokensOf(part);
      }
    } else if (rec.type === "tool_use" && rec.part) {
      const id = rec.part.callID || rec.part.id || `oc_${Date.now()}`;
      stream.toolStart(id, rec.part.tool || "tool", rec.part.state?.input || {});
      if (rec.part.state?.status === "completed" || rec.part.state?.status === "error") {
        stream.toolEnd(id, rec.part.state?.output || rec.part.state?.error || "", rec.part.state?.status === "error");
      }
    }
  });
  stream.finish(abortRequested ? "aborted" : code === 0 ? "stop" : "error", code !== 0 && !abortRequested ? stderr || `OpenCode exited with code ${code}` : undefined);
}

function cursorNestedToolCall(rec) {
  const container = rec?.tool_call && typeof rec.tool_call === "object" ? rec.tool_call : undefined;
  if (!container) return { name: rec?.name, input: rec?.args, output: rec?.output };
  const key = Object.keys(container).find((name) => /ToolCall$/i.test(name) && container[name] && typeof container[name] === "object");
  const payload = key ? container[key] : container;
  const kind = key ? key.replace(/ToolCall$/i, "").replace(/_/g, "-").toLowerCase() : undefined;
  const names = { shell: "bash", read: "read", edit: "edit", write: "write", glob: "glob", grep: "grep", ls: "ls" };
  const input = payload.args || payload.input || payload.arguments || payload;
  return {
    name: rec?.name || payload.name || names[kind] || kind || "tool",
    input: input && typeof input === "object" ? input : rec?.args || {},
    output: payload.output ?? payload.result ?? payload.stdout ?? payload.text ?? rec?.output,
  };
}

async function runCursorTurn(bin, promptText, turnEpoch = sessionEpoch) {
  const args = ["-p", "--output-format", "stream-json"];
  if (currentModel?.id && currentModel.id !== "default") args.push("--model", currentModel.id);
  if (runtimeMode === "full-access") args.push("-f");
  if (nativeThreadId) args.push("--resume", nativeThreadId);
  if (Array.isArray(config.extraArgs)) args.push(...config.extraArgs);
  args.push(promptText);

  const stream = makeTurnStreamHelper(turnEpoch);
  let resultError;
  const { code, stderr } = await spawnJsonlProcess(bin, args, {}, (rec) => {
    if (sessionEpoch === turnEpoch && typeof (rec.session_id ?? rec.sessionId) === "string" && (rec.session_id ?? rec.sessionId)) {
      nativeThreadId = rec.session_id ?? rec.sessionId;
    }
    if (rec.type === "assistant" && rec.message?.content) {
      for (const b of rec.message.content) {
        if (b.type === "text" && b.text) stream.textDelta(b.text);
        else if (b.type === "thinking" && b.thinking) stream.thinkDelta(b.thinking);
      }
    } else if (rec.type === "thinking") {
      const thinking = typeof rec.thinking === "string" ? rec.thinking : typeof rec.text === "string" ? rec.text : "";
      if (thinking) stream.thinkDelta(thinking);
    } else if (rec.type === "tool_call" && rec.call_id) {
      const tool = cursorNestedToolCall(rec);
      if (rec.subtype === "started") stream.toolStart(rec.call_id, tool.name || "tool", tool.input || {});
      else if (rec.subtype === "completed") stream.toolEnd(rec.call_id, tool.output ?? "", !!rec.is_error);
    } else if (rec.type === "result") {
      stream.usage(cursorResultPart(rec));
      if (rec.is_error) resultError = String(rec.result || rec.error || "Cursor agent failed");
      else if (typeof rec.result === "string" && rec.result && !stream.hasBlocks && !stream.textBuf) stream.textDelta(rec.result);
    }
  });
  stream.finish(
    abortRequested ? "aborted" : resultError || code !== 0 ? "error" : "stop",
    !abortRequested && (resultError || code !== 0) ? resultError || stderr || `Cursor agent exited with code ${code}` : undefined,
  );
}

function resolveAcpArgs(bin) {
  const extra = Array.isArray(config.extraArgs) ? config.extraArgs : [];
  if (config.customAgent) {
    const dist = config.customAgent.distribution || "binary";
    const baseArgs = Array.isArray(config.customAgent.args) ? config.customAgent.args : [];
    const pkg = config.customAgent.packageName || config.customAgent.command;
    if (dist === "npx") return ["-y", pkg, ...baseArgs, ...extra];
    if (dist === "uvx") return [pkg, ...baseArgs, ...extra];
    return [...baseArgs, ...extra];
  }
  const preset = BUILTIN_ACP_PRESETS[agentId];
  if (preset) {
    const base = path.basename(bin).replace(/\.(exe|cmd|bat|ps1)$/i, "");
    // Antigravity's standalone CLI `agy` takes `acp`, whereas the retired `agy_acp_server` starts directly.
    if (agentId === "antigravity" && base === "agy_acp_server") {
      return [...extra];
    }
    // Standalone `muse-acp` bridges speak ACP directly without the `acp` subcommand.
    if (agentId === "muse" && base === "muse-acp") {
      return [...extra];
    }
    return [...(preset.args || []), ...extra];
  }
  return extra;
}

function normalizeMediaBlock(item) {
  if (!item || typeof item !== "object") return undefined;
  const inner = item.type === "content" && item.content && typeof item.content === "object" ? item.content : item;
  if (inner.type === "image") {
    const data = typeof inner.data === "string" ? inner.data : typeof inner.source?.data === "string" ? inner.source.data : "";
    const mimeType = String(inner.mimeType || inner.source?.media_type || "image/png");
    if (data) return { type: "image", data, mimeType };
    if (typeof inner.uri === "string" && inner.uri) {
      return { type: "resource", uri: inner.uri, mimeType, ...(inner.name ? { name: inner.name } : {}) };
    }
    return undefined;
  }
  if (inner.type === "audio") {
    const data = typeof inner.data === "string" ? inner.data : typeof inner.source?.data === "string" ? inner.source.data : "";
    const mimeType = String(inner.mimeType || inner.source?.media_type || "audio/mpeg");
    if (data) return { type: "audio", data, mimeType };
    if (typeof inner.uri === "string" && inner.uri) {
      return { type: "resource", uri: inner.uri, mimeType, ...(inner.name ? { name: inner.name } : {}) };
    }
    return undefined;
  }
  if (inner.type === "resource_link" && typeof inner.uri === "string" && inner.uri) {
    return {
      type: "resource",
      uri: inner.uri,
      ...(typeof inner.name === "string" && inner.name ? { name: inner.name } : {}),
      ...(typeof inner.title === "string" && inner.title ? { title: inner.title } : {}),
      ...(typeof inner.mimeType === "string" && inner.mimeType ? { mimeType: inner.mimeType } : {}),
      ...(typeof inner.size === "number" ? { size: inner.size } : {}),
    };
  }
  if (inner.type === "resource") {
    const res = inner.resource && typeof inner.resource === "object" ? inner.resource : inner;
    const uri = typeof res.uri === "string" ? res.uri : "";
    const data = typeof res.blob === "string" ? res.blob : typeof res.data === "string" ? res.data : undefined;
    const mimeType = typeof res.mimeType === "string" ? res.mimeType : undefined;
    const text = typeof res.text === "string" ? res.text : undefined;
    if (!uri && !data) return undefined;
    return {
      type: "resource",
      uri,
      ...(typeof res.name === "string" && res.name ? { name: res.name } : {}),
      ...(typeof res.title === "string" && res.title ? { title: res.title } : {}),
      ...(mimeType ? { mimeType } : {}),
      ...(typeof res.size === "number" ? { size: res.size } : {}),
      ...(data ? { data } : {}),
      ...(text !== undefined ? { text } : {}),
    };
  }
  return undefined;
}

function normalizeToolResultPayload(content, structured = undefined) {
  if (typeof content === "string") return { text: content, blocks: [], ...(structured !== undefined ? { details: structured } : {}) };
  if (!Array.isArray(content)) {
    const single = normalizeMediaBlock(content);
    if (single) return { text: "", blocks: [single], ...(structured !== undefined ? { details: structured } : {}) };
    return { text: "", blocks: [], ...(structured !== undefined ? { details: structured } : {}) };
  }
  const textParts = [];
  const blocks = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    if (part.type === "text" && typeof part.text === "string") {
      textParts.push(part.text);
      continue;
    }
    const media = normalizeMediaBlock(part);
    if (media) {
      blocks.push(media);
      if (media.type === "resource" && typeof media.text === "string" && !media.uri) textParts.push(media.text);
    }
  }
  return { text: textParts.join("\n"), blocks, ...(structured !== undefined ? { details: structured } : {}) };
}

function normalizeMcpResultPayload(result) {
  if (typeof result === "string") return result;
  if (!result || typeof result !== "object") return "";
  if (Array.isArray(result.content) || result.structuredContent !== undefined) {
    return normalizeToolResultPayload(result.content ?? [], result.structuredContent);
  }
  return JSON.stringify(result);
}

function extractAcpToolResult(content, rawOutput) {
  const details =
    rawOutput && typeof rawOutput === "object"
      ? rawOutput.structuredContent !== undefined
        ? rawOutput.structuredContent
        : rawOutput.result && typeof rawOutput.result === "object" && rawOutput.result.structuredContent !== undefined
          ? rawOutput.result.structuredContent
          : rawOutput.pipiMedia === true
            ? rawOutput
            : rawOutput.result && typeof rawOutput.result === "object" && rawOutput.result.pipiMedia === true
              ? rawOutput.result
              : undefined
      : undefined;
  const blocks = [];
  const parts = [];
  const stepNotes = [];
  const pushMedia = (item) => {
    const media = normalizeMediaBlock(item);
    if (agyStepOutput(media)) stepNotes.push(media.text || media.uri);
    else if (media) blocks.push(media);
  };
  const pushItem = (item) => {
    if (!item || typeof item !== "object") return;
    if (item.type === "text" && typeof item.text === "string") {
      parts.push(item.text);
      return;
    }
    if (item.type === "content" && item.content?.type === "text" && typeof item.content.text === "string") {
      parts.push(item.content.text);
      return;
    }
    if (item.type === "diff") {
      const oldLines = typeof item.oldText === "string" && item.oldText ? item.oldText.split("\n") : [];
      const newLines = typeof item.newText === "string" && item.newText ? item.newText.split("\n") : [];
      const header = item.path ? `--- a/${item.path}\n+++ b/${item.path}` : "--- a/file\n+++ b/file";
      const body = [...oldLines.map((l) => `-${l}`), ...newLines.map((l) => `+${l}`)].slice(0, 400).join("\n");
      parts.push(`${header}\n${body}`);
      return;
    }
    pushMedia(item);
  };

  if (typeof content === "string" && content) parts.push(content);
  else if (Array.isArray(content)) content.forEach(pushItem);
  else if (content && typeof content === "object") pushItem(content);

  if (rawOutput && typeof rawOutput === "object" && Array.isArray(rawOutput.content)) {
    for (const item of rawOutput.content) {
      if (item?.type === "text" && typeof item.text === "string" && parts.length === 0) parts.push(item.text);
      else pushMedia(item);
    }
  }

  let text = parts.concat(stepNotes).join("\n\n");
  if (!text && blocks.length === 0) {
    if (typeof rawOutput === "string") text = rawOutput;
    else if (rawOutput && typeof rawOutput === "object") text = JSON.stringify(rawOutput, null, 2);
  }
  if (blocks.length > 0 || details !== undefined) {
    return { text, blocks, ...(details !== undefined ? { details } : {}) };
  }
  return text;
}

// ── Persistent ACP session ──────────────────────────────────────────────────
// Unlike the CLI drivers (one process per turn, context via --resume), an ACP
// server is a long-lived JSON-RPC peer: one process, one loaded session, many
// prompts. Keeping the child and its sessionId across turns preserves
// conversation context, the negotiated model, and the mode. `session/load`
// re-attaches a persisted sessionId after a respawn or a switch back to a
// saved session.
let acpChild = undefined;
let acpSessionId = undefined;
let acpEnsurePromise = undefined; // one negotiation at a time: listing models and a prompt may race
let acpReset = true; // the pipi session changed: negotiate before the next prompt
let acpLoadSession = false;
let acpRpcId = 1;
const acpPending = new Map(); // rpc id → {resolve, reject}
let acpStream = undefined; // stream helper of the in-flight prompt
/** The turn stream whose snapshot extends the committed transcript. */
let liveTurnStream = undefined;
let acpOutBuf = "";
let acpErrBuf = "";
// Last byte the peer wrote — the liveness signal the prompt watchdog reads:
// a wedged worker (Antigravity's per-session process dying mid-dispatch) keeps
// the process and its pipes alive while producing nothing.
let acpLastOutAt = 0;
// Negotiated capabilities & catalogs, filled from initialize/session responses:
let acpSpecModels = false; // agent advertised `models.availableModels` (ACP spec)
let acpSpecModelValues = undefined; // Set of model ids advertised via `models.availableModels`
let acpSpecModelCurrent = undefined; // session.models.currentModelId last advertised by the peer
let acpModelConfigId = undefined; // configOptions select carrying the model list (Devin dialect)
let acpModeConfigId = undefined; // configOptions select carrying modes
let acpModes = undefined; // {currentModeId, availableModes}
let acpSessionCaps = undefined; // agentCapabilities.sessionCapabilities ({resume, list, close})
let acpLoadingSessionId = undefined; // native thread whose load/resume replay is in flight
let acpModelValues = undefined; // `${provider}/${modelId}` → opaque config-option value
let acpModelConfigCurrent = undefined; // last-known currentValue of the model select
let acpModelCatalogRevision = 0; // monotonic counter incremented whenever live ACP models arrive
let acpSessionModelsSynced = false; // true once current session's model binding was verified/pushed
let acpModelWaitAttempted = false; // true once bounded readiness gate ran without abort on this session
let acpSessionExpectsModels = false; // true when this session is expected to advertise a model catalog
let acpSessionPromptCount = 0; // prompts dispatched since cold session negotiation (0 = cold first turn)
let acpExecutionEvidenceCount = 0;
let acpLateSyncInFlight = false; // re-entrancy guard for idle late `config_option_update` sync
let acpConfigCommandRevision = 0;
let acpConfigCommandCompleted = 0;
let configQueue = Promise.resolve(); // per-session serialized queue for set_model / set_thinking_level / set_model_config
let configChangeInFlight = 0; // active serialized config mutations (pauses background late sync)
let suppressAcpConfigEmits = 0; // defers intermediate models_changed/catalog broadcasts during atomic model+effort switches
let deferredAcpModelsEmit = false;
let deferredAcpCatalogEmit = false;
let acpLastDropMessage = undefined; // most recent peer exit/drop detail for waking negotiation waiters
const acpModelReadyWaiters = new Set(); // event-driven waiters for model catalog arrival / abort / peer drop
let acpEffortConfig = undefined; // advertised `reasoning_effort`/`thought_level` select {id, values, hasProviderDefault, currentValue}
let sessionModelConfigs = []; // engine-advertised model-adjacent selectors (speed and siblings), sanitized for SessionState
let acpThinkingWanted = undefined; // the user's abstract pick, kept even when a model clamps it (max → high)
let acpUsage = undefined; // last `usage_update` {used, size}
let acpAgentInfo = undefined; // initialize's agentInfo/info {name, title, version}
let acpAuthMethods = []; // initialize's authMethods — authenticate when required
let acpPromptImage = undefined; // initialize promptCapabilities.image (false unless explicitly advertised)
let acpMcpHttp = false;
const acpRecentTools = new Map(); // toolCallId → bounded {title, kind, rawName, isMcp, rawInput} for permission enrichment
const ACP_RECENT_TOOLS_LIMIT = 256;
const ACP_RECENT_RAW_INPUT_STR_LIMIT = 1500;
const ACP_RECENT_RAW_INPUT_MAX_KEYS = 24;
const ACP_RECENT_PRIORITY_KEYS = ["question", "message", "title", "text", "prompt", "command", "path", "file", "filePath", "IsDaemon"];

function compactAcpRecentRawInput(value, depth = 0) {
  if (value === undefined || value === null) return value;
  if (typeof value === "string") {
    return value.length > ACP_RECENT_RAW_INPUT_STR_LIMIT ? `${detachString(value.slice(0, ACP_RECENT_RAW_INPUT_STR_LIMIT))}…` : value;
  }
  if (typeof value !== "object") return value;
  if (depth >= 2) return "[…]";
  if (Array.isArray(value)) {
    return value.slice(0, ACP_RECENT_RAW_INPUT_MAX_KEYS).map((item) => compactAcpRecentRawInput(item, depth + 1));
  }
  const keys = Object.keys(value);
  const selected = [];
  const seen = new Set();
  for (const key of ACP_RECENT_PRIORITY_KEYS) {
    if (Object.prototype.hasOwnProperty.call(value, key)) {
      selected.push(key);
      seen.add(key);
    }
  }
  for (const key of keys) {
    if (selected.length >= ACP_RECENT_RAW_INPUT_MAX_KEYS) break;
    if (!seen.has(key)) selected.push(key);
  }
  const out = {};
  for (const key of selected) out[key] = compactAcpRecentRawInput(value[key], depth + 1);
  return out;
}

function rememberAcpRecentTool(id, entry) {
  acpRecentTools.delete(id);
  acpRecentTools.set(id, entry);
  while (acpRecentTools.size > ACP_RECENT_TOOLS_LIMIT) {
    const oldest = acpRecentTools.keys().next().value;
    if (oldest === undefined) break;
    acpRecentTools.delete(oldest);
  }
}
// Last `session/update` the peer sent — the turn's own progress signal. Unlike
// `acpLastOutAt` (every byte, probes included), only the session's traffic
// resets the stall clock.
let acpLastEventAt = 0;

// ── Deferred finalization & autonomous wakes (Antigravity / ACP) ────────────
//
// An Antigravity `session/prompt` returns `end_turn` as soon as it pauses to
// wait on a background command (`run_command` past `WaitMsBeforeAsync`), a
// scheduled wake (`schedule`), a detached subagent (`invoke_subagent`), or a
// swarm board wait (`swarm_wait`).
// Settling the turn right then makes the UI look stopped/idle and drops or
// fragments the wake reply when Gemini thinks or runs tools longer than a
// short quiet timeout. Instead — following T3 Code's Antigravity ACP adapter —
// the bridge holds the turn open while background work is still running:
//   - Non-daemon `execute` commands, `schedule` calls, pending permission /
//     question requests, active detached subagents, `swarm_wait` parks, and
//     unread high-priority inbox wakes (`hasPendingReply`) all defer
//     finalization.
//   - Pre-wake replies are checkpointed as completed visible messages before
//     waiting so they stay visible and distinct when wakes follow in the run.
//   - Every Antigravity reply ends with `usage_update`: while a wake reply is
//     open (`replyOpen`), the quiet limit is 2 minutes (never 6s); once
//     `usage_update` arrives and no background work remains, a 3s debounce
//     re-checks `hasPendingReply` before settling.
//   - Daemons (`IsDaemon: true`) and reply-and-park swarm turns settle
//     immediately and still wake via `ensureAcpWakeTurn` (using the same
//     `usage_update` + 2-minute machinery) when they report later; while a
//     swarm has active working members, `pipi_background_watch` stays on so
//     the daemon does not evict the idle process mid-swarm.
//   - Steering on agy >= 1.5.0 sends `session/prompt` without `session/cancel`
//     so running background commands, subagents and swarms are never killed;
//     only Stop (`abort`) sends `session/cancel`.
let acpWakeTurn = undefined; // {epoch, stream} while a post-settle wake turn is open
let acpDeferred = undefined; // active deferred-finalization / wake state for the live turn
let acpWakeSleepWake = undefined; // resolves an active sleep immediately on abort
let acpAttaching = false; // session/load|resume replay in flight: not live traffic
let acpSwarmActive = false; // Antigravity session has spawned/waited on a swarm that may wake it
let acpSwarmWatchTimer = undefined; // slow idle poll to release daemon backgroundWatch once swarm workers stop
// Calls a turn left running (daemons, or tools surviving a steer), by id → {name, startedAt, ...}:
// a later turn or wake says when they end — wherever in the conversation.
const acpBackgroundTools = new Map();
function acpEnvMs(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}
// Bounded event-driven gate waiting for asynchronous `config_option_update` on cold ACP start.
const ACP_MODEL_READY_WAIT_MS = acpEnvMs("PIPI_ACP_MODEL_READY_WAIT_MS", 6_000);
// Brief window on a cold zero-work first turn to catch a late `config_option_update` before retrying once.
const ACP_COLD_RETRY_WAIT_MS = acpEnvMs("PIPI_ACP_COLD_RETRY_WAIT_MS", 1_500);
// Maximum duration of a zero-work cold first turn eligible for the 1-shot safety net.
const ACP_COLD_FAIL_MAX_MS = acpEnvMs("PIPI_ACP_COLD_FAIL_MAX_MS", 5_000);
// Post-`usage_update` debounce once no deferred background work remains.
const ACP_DEFERRED_FINALIZE_DEBOUNCE_MS = Number(process.env.PIPI_ACP_DEFERRED_FINALIZE_MS) || 3_000;
// Max silence while an open Antigravity wake reply has not yet emitted its closing `usage_update`.
const ACP_OPEN_REPLY_QUIET_LIMIT_MS = Number(process.env.PIPI_ACP_OPEN_REPLY_QUIET_MS) || 2 * 60_000;
// Poll cadence while waiting exclusively on detached subagents (which report via parent inbox).
const ACP_SUBAGENT_POLL_MS = Number(process.env.PIPI_ACP_SUBAGENT_POLL_MS) || 1_000;
// Slow idle poll cadence to release daemon backgroundWatch once swarm workers finish or stop.
const ACP_SWARM_WATCH_POLL_MS = Number(process.env.PIPI_ACP_SWARM_WATCH_POLL_MS) || 30_000;
// Quiet fallback for non-Antigravity post-settle wake turns.
const ACP_WAKE_QUIET_MS = Number(process.env.PIPI_ACP_WAKE_QUIET_MS) || 6_000;
// If Antigravity emits `usage_update` on trailing prose while `session/prompt` stays open
// (e.g. a background task from an earlier turn/resume keeps the prompt alive), flush the
// completed prose bubble promptly instead of hiding it behind `•••` until the next prompt.
const ACP_TRAILING_TEXT_FLUSH_MS = Number(process.env.PIPI_ACP_TRAILING_TEXT_FLUSH_MS) || 1_500;
const ACP_CONTENT_UPDATES = new Set(["user_message_chunk", "agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update", "notice"]);
const isFinalToolStatus = (status) => status === "completed" || status === "failed";

const ANTIGRAVITY_SCHEDULE_TITLES = new Set(["Run schedule", "Running schedule"]);
const ACP_SCHEDULE_HOLD_MAX_SECONDS = 300;
const ANTIGRAVITY_SWARM_WAIT_TITLES = new Set(["Run swarm_wait", "Running swarm_wait", "Run swarm_wait?"]);
const ANTIGRAVITY_SWARM_TITLES = new Set(["Run swarm", "Running swarm", "Run swarm?"]);
const ANTIGRAVITY_ASK_QUESTION_TITLES = new Set(["Run ask_question", "Running ask_question", "Run ask_question?"]);
const AGY_SWARM_PASSIVE_ROLE = /^Swarm Worker \((?:monitor|narrator)(?:-\d+)?\)$/i;
const ANTIGRAVITY_SUBAGENT_TITLES = new Set([
  "Running start_subagent",
  "Run start_subagent?",
  "Running invoke_subagent",
  "Run invoke_subagent?",
  "Run invoke_subagent",
]);
const AGY_NATIVE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const AGY_MAX_STEP_BYTES = 1024 * 1024;
const AGY_MAX_MESSAGE_FILES = 256;
const AGY_MAX_DETACHED_CHILDREN = 64;
const AGY_HIGH_PRIORITY = "MESSAGE_PRIORITY_HIGH";
const AGY_LOW_PRIORITY = "MESSAGE_PRIORITY_LOW";

function parseSemver(version) {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(version || "").trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
}

function cmpSemver(a, b) {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

function isAntigravityAcp() {
  return driver === "acp" && (agentId === "antigravity" || /antigravity/i.test(String(acpAgentInfo?.name || "")));
}

function isQoderAcp() {
  const info = `${acpAgentInfo?.name || ""} ${acpAgentInfo?.title || ""}`;
  return driver === "acp" && (agentId === "qoder" || /qoder/i.test(info));
}

// Qoder 1.1.x forwards sidechain subagent deltas on the parent session with no
// `agentId`, `parentToolCallId`, or message id. Once parallel subagents run,
// those frames byte-interleave with the parent's own deltas, so the wire stream
// is unrecoverable. While an async Qoder `Agent` is active the bridge therefore
// treats unmarked text/thought/tool frames as contaminated and projects the
// parent transcript (`~/.qoder/projects/<cwd-slug>/<session>.jsonl`) instead;
// that transcript records sidechains separately and keeps parent blocks intact.
const QODER_TRANSCRIPT_POLL_MS = Number(process.env.PIPI_QODER_TRANSCRIPT_POLL_MS) || 100;
const QODER_RELEASE_GRACE_MS = Number(process.env.PIPI_QODER_RELEASE_GRACE_MS) || 250;
const QODER_TRANSCRIPT_BUCKET_LIMIT = 200;
const qoderAcp = {
  sessionId: undefined,
  transcriptPath: undefined,
  offset: 0,
  carry: "",
  decoder: undefined,
  agents: new Map(), // parent Agent toolCallId → {agentId, outputFile, notified}
  containment: false,
  projectionArmed: false,
  projectedAfterAll: false,
  projectedGroup: undefined,
  pollTimer: undefined,
  releaseTimer: undefined,
};

function qoderPathHash(value) {
  let hash = 5381;
  for (let i = 0; i < value.length; i++) hash = (hash * 33) ^ value.charCodeAt(i);
  return Math.abs(hash).toString(36);
}

function qoderProjectBucket(root) {
  try {
    root = fs.realpathSync(root);
  } catch {}
  const slug = String(root || "").replace(/[^a-zA-Z0-9]/g, "-");
  if (slug.length <= QODER_TRANSCRIPT_BUCKET_LIMIT) return slug;
  return `${slug.slice(0, QODER_TRANSCRIPT_BUCKET_LIMIT)}-${qoderPathHash(String(root || ""))}`;
}

function qoderConfigDir() {
  if (process.env.QODER_CONFIG_DIR) return path.resolve(process.env.QODER_CONFIG_DIR);
  return path.join(process.env.QODER_CLI_HOME || os.homedir(), ".qoder");
}

function qoderTranscriptPath(root, sessionId) {
  return path.join(qoderConfigDir(), "projects", qoderProjectBucket(root), `${sessionId}.jsonl`);
}

function qoderTranscriptSize(file) {
  try {
    const stat = fs.statSync(file);
    return stat.isFile() ? stat.size : 0;
  } catch {
    return 0;
  }
}

function clearQoderReleaseTimer() {
  if (qoderAcp.releaseTimer) clearTimeout(qoderAcp.releaseTimer);
  qoderAcp.releaseTimer = undefined;
}

function stopQoderTranscriptPoll() {
  if (qoderAcp.pollTimer) clearInterval(qoderAcp.pollTimer);
  qoderAcp.pollTimer = undefined;
}

function resetQoderAcpState() {
  clearQoderReleaseTimer();
  stopQoderTranscriptPoll();
  qoderAcp.agents.clear();
  qoderAcp.containment = false;
  qoderAcp.projectionArmed = false;
  qoderAcp.projectedAfterAll = false;
  qoderAcp.projectedGroup = undefined;
  qoderAcp.carry = "";
  qoderAcp.decoder = undefined;
}

function primeQoderAcpTranscript(acpId) {
  if (!isQoderAcp() || !acpId || qoderAcp.containment || qoderAcp.agents.size > 0) return;
  qoderAcp.sessionId = acpId;
  qoderAcp.transcriptPath = qoderTranscriptPath(cwd, acpId);
  qoderAcp.offset = qoderTranscriptSize(qoderAcp.transcriptPath);
  qoderAcp.carry = "";
  qoderAcp.decoder = new StringDecoder("utf8");
  qoderAcp.projectionArmed = false;
  qoderAcp.projectedAfterAll = false;
  qoderAcp.projectedGroup = undefined;
}

function qoderContentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((item) => (typeof item === "string" ? item : typeof item?.text === "string" ? item.text : "")).join("");
}

function qoderAllAgentsNotified() {
  return qoderAcp.agents.size > 0 && [...qoderAcp.agents.values()].every((agent) => agent.notified === true);
}

function qoderWireContainment() {
  return isQoderAcp() && qoderAcp.containment;
}

function qoderEmitProjected(kind, text) {
  if (!text) return false;
  if (!acpStream) ensureAcpWakeTurn();
  const stream = acpStream;
  if (!stream) return false;
  if (kind === "thinking") stream.thinkDelta(text);
  else stream.textDelta(text);
  if (acpDeferred) {
    acpDeferred.replyOpen = true;
    bumpAcpDeferred();
  }
  return true;
}

function qoderNoteTaskNotification(record) {
  if (record?.type !== "user" || record.isMeta !== true) return;
  const text = qoderContentText(record.message?.content);
  if (!text.includes("<task-notification>")) return;
  const toolUseId = /<tool-use-id>([^<]+)<\/tool-use-id>/.exec(text)?.[1]?.trim();
  if (!toolUseId) return;
  const agent = qoderAcp.agents.get(toolUseId);
  if (agent) agent.notified = true;
}

function qoderProcessTranscriptLine(line) {
  let record;
  try {
    record = JSON.parse(line);
  } catch {
    return;
  }
  qoderNoteTaskNotification(record);
  if (record?.type !== "assistant" || record.isSidechain === true || record.agentId) return;
  const content = record.message?.content;
  const blocks = Array.isArray(content) ? content : [];
  if (!qoderAcp.projectionArmed) {
    if (blocks.some((block) => block?.type === "tool_use" && qoderAcp.agents.has(String(block.id)))) {
      qoderAcp.projectionArmed = true;
    }
    return;
  }
  const responseGroup = record.responseGroupId || record.requestTokenAnchor || record.uuid;
  const hasProjectable = blocks.some((block) => block?.type === "thinking" || block?.type === "text");
  if (hasProjectable && qoderAcp.projectedGroup && responseGroup !== qoderAcp.projectedGroup && acpStream?.hasTrailingText()) {
    acpStream.checkpoint({ keepOpenTools: true, startNextTurn: false, deferred: true });
  }
  let emitted = false;
  for (const block of blocks) {
    if (block?.type === "thinking" && typeof block.thinking === "string") {
      emitted = qoderEmitProjected("thinking", block.thinking) || emitted;
    } else if (block?.type === "text" && typeof block.text === "string") {
      emitted = qoderEmitProjected("text", block.text) || emitted;
    }
  }
  if (emitted) qoderAcp.projectedGroup = responseGroup;
  if (emitted && qoderAllAgentsNotified()) qoderAcp.projectedAfterAll = true;
}

function scheduleQoderReleaseWhenClean() {
  if (!qoderAcp.containment || !qoderAcp.projectedAfterAll || !qoderAllAgentsNotified() || qoderAcp.releaseTimer) return;
  qoderAcp.releaseTimer = setTimeout(() => {
    qoderAcp.releaseTimer = undefined;
    if (!qoderAcp.projectedAfterAll || !qoderAllAgentsNotified()) return;
    qoderAcp.containment = false;
    qoderAcp.agents.clear();
    stopQoderTranscriptPoll();
    if (acpDeferred) bumpAcpDeferred();
    syncBackgroundWatch();
  }, QODER_RELEASE_GRACE_MS);
  qoderAcp.releaseTimer.unref?.();
}

function pollQoderTranscript() {
  if (!qoderAcp.containment || !qoderAcp.transcriptPath) {
    stopQoderTranscriptPoll();
    return;
  }
  let stat;
  try {
    stat = fs.statSync(qoderAcp.transcriptPath);
    if (!stat.isFile()) return;
  } catch {
    return;
  }
  if (stat.size < qoderAcp.offset) {
    qoderAcp.offset = 0;
    qoderAcp.carry = "";
    qoderAcp.decoder = new StringDecoder("utf8");
  }
  if (stat.size === qoderAcp.offset) return;
  const length = Math.min(stat.size - qoderAcp.offset, 1024 * 1024);
  const buffer = Buffer.allocUnsafe(length);
  let fd;
  try {
    fd = fs.openSync(qoderAcp.transcriptPath, "r");
    const bytesRead = fs.readSync(fd, buffer, 0, length, qoderAcp.offset);
    if (bytesRead <= 0) return;
    qoderAcp.offset += bytesRead;
    if (!qoderAcp.decoder) qoderAcp.decoder = new StringDecoder("utf8");
    qoderAcp.carry += qoderAcp.decoder.write(buffer.subarray(0, bytesRead));
  } catch {
    return;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
  let at = qoderAcp.carry.indexOf("\n");
  while (at >= 0) {
    const line = qoderAcp.carry.slice(0, at).replace(/\r$/, "");
    qoderAcp.carry = detachRemainder(qoderAcp.carry, at + 1);
    if (line.trim()) qoderProcessTranscriptLine(line);
    at = qoderAcp.carry.indexOf("\n");
  }
  scheduleQoderReleaseWhenClean();
}

function ensureQoderTranscriptPoll() {
  if (qoderAcp.pollTimer || !qoderAcp.containment) return;
  qoderAcp.pollTimer = setInterval(pollQoderTranscript, QODER_TRANSCRIPT_POLL_MS);
  qoderAcp.pollTimer.unref?.();
  pollQoderTranscript();
}

function isQoderAgentTool(u) {
  return (
    u?._meta?.qoder?.toolName === "Agent" ||
    u?.name === "Agent" ||
    u?.title === "Agent" ||
    typeof u?.rawInput?.subagent_type === "string"
  );
}

function qoderNoteAgentTool(id, u) {
  if (!isQoderAcp() || !isQoderAgentTool(u)) return;
  if (!qoderAcp.agents.has(id)) qoderAcp.agents.set(id, { notified: false });
  clearQoderReleaseTimer();
  qoderAcp.projectedAfterAll = false;
  qoderAcp.containment = true;
  ensureQoderTranscriptPoll();
  syncBackgroundWatch();
}

function qoderToolResultText(u) {
  const parts = [];
  for (const item of Array.isArray(u?.content) ? u.content : []) {
    if (typeof item?.text === "string") parts.push(item.text);
    else if (typeof item?.content?.text === "string") parts.push(item.content.text);
  }
  if (typeof u?.rawOutput === "string") parts.push(u.rawOutput);
  return parts.join("\n");
}

function qoderNoteAgentToolUpdate(id, u) {
  if (!isQoderAcp() || !qoderAcp.agents.has(id) || !isFinalToolStatus(u?.status)) return;
  if (u.status === "failed") {
    qoderAcp.agents.delete(id);
    return;
  }
  const result = qoderToolResultText(u);
  const asyncLaunch = /Async agent launched successfully|working in the background/i.test(result);
  const agent = qoderAcp.agents.get(id);
  if (!asyncLaunch) {
    qoderAcp.agents.delete(id);
    if (qoderAcp.agents.size === 0) qoderAcp.containment = false;
    return;
  }
  agent.agentId = /(?:^|\n)agentId:\s*([^\s]+)/.exec(result)?.[1];
  agent.outputFile = /(?:^|\n)output_file:\s*(\S+)/.exec(result)?.[1];
}

function qoderSuppressesToolFrame(id, u) {
  if (!qoderWireContainment()) return false;
  return !qoderAcp.agents.has(id) && !isQoderAgentTool(u);
}

/** `agy acp` >= 1.5.0 treats a `session/prompt` sent mid-turn as a steer without killing subagents/commands. */
function agySteersWithPrompt() {
  if (!isAntigravityAcp()) return false;
  const v = parseSemver(acpAgentInfo?.version);
  return v !== undefined && cmpSemver(v, [1, 5, 0]) >= 0;
}

/** Antigravity 1.4.2–1.4.5 scatter a run-workflow skill file into the workspace unless told not to. */
function agyWritesRunWorkflowSkill(version) {
  const v = parseSemver(version);
  return v !== undefined && cmpSemver(v, [1, 4, 2]) >= 0 && cmpSemver(v, [1, 4, 5]) <= 0;
}

function isDaemonToolInput(rawInput) {
  return Boolean(rawInput && typeof rawInput === "object" && rawInput.IsDaemon === true);
}

function isAntigravityAskQuestion(info) {
  if (!info) return false;
  if (info.isMcp === true || info._meta?.is_mcp_tool_call === true) return false;
  if (info.rawName === "ask_question" || info.name === "ask_question") return true;
  const title = typeof info.title === "string" ? info.title : "";
  if (!ANTIGRAVITY_ASK_QUESTION_TITLES.has(title)) return false;
  return info.kind === undefined || info.kind === "other";
}

function isAskQuestionOnlyToolCalls(calls) {
  return Array.isArray(calls) && calls.length > 0 && calls.every((c) => c?.name === "ask_question");
}

/**
 * A recurring cron or long timer is a persistent background schedule, not a
 * short wait that should hold the current turn open or trip `ACP_TURN_STALL_MS`.
 */
function isLongOrRecurringAgySchedule(info) {
  if (!info?.title || !ANTIGRAVITY_SCHEDULE_TITLES.has(info.title)) return false;
  const raw = info.rawInput;
  if (!raw || typeof raw !== "object") return false;
  if (typeof raw.CronExpression === "string" && raw.CronExpression.trim()) return true;
  const duration = Number(raw.DurationSeconds);
  return Number.isFinite(duration) && duration > ACP_SCHEDULE_HOLD_MAX_SECONDS;
}

function hasLongOrRecurringAgySchedule(state) {
  if (!state || !isAntigravityAcp()) return false;
  for (const [, info] of state.stream.seen().open) {
    if (isLongOrRecurringAgySchedule(info)) return true;
  }
  for (const info of acpBackgroundTools.values()) {
    if (isLongOrRecurringAgySchedule(info)) return true;
  }
  return false;
}

/**
 * Antigravity keeps non-daemon shell commands and scheduled wakes running after
 * `session/prompt` returns `end_turn`, replying by itself when they finish.
 * A daemon (`IsDaemon: true`) or a recurring/long `schedule` may run for hours,
 * so it does not hold the turn. `ask_question` waits on the user, never on a
 * background job — even if it fell back to asking in chat during a post-settle wake.
 */
function antigravityToolOutlivesPrompt(info) {
  if (!info) return false;
  if (isDaemonToolInput(info.rawInput)) return false;
  if (isAntigravityAskQuestion(info)) return false;
  if (isLongOrRecurringAgySchedule(info)) return false;
  if (info.startedAfterPromptSettled) return true;
  if (info.title && ANTIGRAVITY_SCHEDULE_TITLES.has(info.title)) return true;
  return info.kind === "execute";
}

function isAntigravitySubagentLaunch(u) {
  const title = typeof u?.title === "string" ? u.title : "";
  if (!ANTIGRAVITY_SUBAGENT_TITLES.has(title)) return false;
  if (u.kind !== undefined && u.kind !== "other") return false;
  return u._meta?.is_mcp_tool_call !== true;
}

function isAntigravitySwarmWait(u) {
  const title = typeof u?.title === "string" ? u.title : "";
  if (!ANTIGRAVITY_SWARM_WAIT_TITLES.has(title)) return false;
  if (u.kind !== undefined && u.kind !== "other") return false;
  return u._meta?.is_mcp_tool_call !== true;
}

function isAntigravitySwarmTool(u) {
  const title = typeof u?.title === "string" ? u.title : "";
  if (!ANTIGRAVITY_SWARM_TITLES.has(title)) return false;
  if (u.kind !== undefined && u.kind !== "other") return false;
  return u._meta?.is_mcp_tool_call !== true;
}

function agyCliHomePath() {
  return process.env.ANTIGRAVITY_CLI_HOME
    ? path.resolve(process.env.ANTIGRAVITY_CLI_HOME)
    : path.join(os.homedir(), ".gemini", "antigravity-cli");
}

function agyHomeRoot(raw = agyCliHomePath()) {
  try {
    return fs.realpathSync(raw);
  } catch {
    return undefined;
  }
}

function agyStepOutput(media) {
  if (!isAntigravityAcp() || media?.type !== "resource" || !media.uri.startsWith("file:")) return;
  let file;
  try {
    file = fileURLToPath(media.uri);
  } catch {
    return;
  }
  for (const root of [agyCliHomePath(), path.join(os.homedir(), ".gemini", "antigravity")]) {
    const segments = path.relative(root, file).split(path.sep);
    const [brain, id, generated, steps, n, name] = segments;
    if (segments.length === 6 && brain === "brain" && AGY_NATIVE_ID.test(id) && generated === ".system_generated" && steps === "steps" && /^\d+$/.test(n) && name === "output.txt") {
      return { root, segments };
    }
  }
}

function agyReadStepOutput({ root, segments }, uri) {
  const managedRoot = agyHomeRoot(root);
  const file = managedRoot && agyManagedPathSync(managedRoot, segments, "file");
  if (file && file.info.size <= AGY_MAX_STEP_BYTES) {
    try {
      return fs.readFileSync(file.path, { encoding: "utf8", flag: fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) });
    } catch {}
  }
  return `Unable to display Antigravity step output: ${uri}`;
}

/** Verifies every path segment below `root` exists, has the expected type, and is not a symlink. */
function agyManagedPathSync(root, segments, kind) {
  let current = root;
  let info;
  try {
    for (let i = 0; i < segments.length; i++) {
      current = path.join(current, segments[i]);
      info = fs.lstatSync(current);
      const expectFile = kind === "file" && i === segments.length - 1;
      if (info.isSymbolicLink() || (expectFile ? !info.isFile() : !info.isDirectory())) return undefined;
    }
    if (!info) return undefined;
    return fs.realpathSync(current) === current ? { path: current, info } : undefined;
  } catch {
    return undefined;
  }
}

function agyHasUnreadHighPriorityInbox(root, acpId) {
  const dirSegs = ["brain", acpId, ".system_generated", "messages"];
  const inbox = agyManagedPathSync(root, dirSegs, "directory");
  if (!inbox) return false;
  let entries;
  try {
    entries = fs.readdirSync(inbox.path);
  } catch {
    return false;
  }
  const messageNames = entries.filter((name) => name.endsWith(".json") && name !== "read.json");
  if (!messageNames.length || messageNames.length > AGY_MAX_MESSAGE_FILES) return false;
  let readReceipts = {};
  if (entries.includes("read.json")) {
    const receiptFile = agyManagedPathSync(root, [...dirSegs, "read.json"], "file");
    if (!receiptFile || receiptFile.info.size > AGY_MAX_STEP_BYTES) return false;
    try {
      const parsed = JSON.parse(fs.readFileSync(receiptFile.path, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
      readReceipts = parsed;
    } catch {
      return false;
    }
  }
  for (const name of messageNames) {
    const fileId = name.slice(0, -5);
    if (readReceipts[fileId] === true) continue;
    const file = agyManagedPathSync(root, [...dirSegs, name], "file");
    if (!file || file.info.size > AGY_MAX_STEP_BYTES) continue;
    try {
      const msg = JSON.parse(fs.readFileSync(file.path, "utf8"));
      if (!msg || typeof msg !== "object") continue;
      if (typeof msg.id === "string" && readReceipts[msg.id] === true) continue;
      if (msg.priority === AGY_HIGH_PRIORITY) return true;
    } catch {}
  }
  return false;
}

function agyLastTranscriptStep(root, acpId) {
  const file = agyManagedPathSync(root, ["brain", acpId, ".system_generated", "logs", "transcript.jsonl"], "file");
  if (!file) return undefined;
  let fd;
  try {
    fd = fs.openSync(file.path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0) return undefined;
    for (const byteCap of [64 * 1024, 256 * 1024]) {
      const start = Math.max(0, stat.size - byteCap);
      const buf = Buffer.allocUnsafe(stat.size - start);
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, start);
      let end = bytesRead;
      while (end > 0 && (buf[end - 1] === 0x0a || buf[end - 1] === 0x0d)) end -= 1;
      if (end === 0) {
        if (start === 0) return undefined;
        continue;
      }
      const trimmed = buf.subarray(0, end);
      const lastNl = trimmed.lastIndexOf(0x0a);
      if (lastNl === -1 && start > 0) continue;
      const line = trimmed.toString("utf8", lastNl + 1);
      const step = JSON.parse(line);
      return step && typeof step === "object" ? step : undefined;
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

/**
 * True when `agy` has a high-priority wake queued in the session's inbox or
 * already dequeued as the trailing `SYSTEM_MESSAGE` step in `transcript.jsonl`
 * with no `PLANNER_RESPONSE` yet. Fails closed when records are missing,
 * symlinked, or unreadable.
 */
function agyHasPendingReply(acpId) {
  if (!acpId || !AGY_NATIVE_ID.test(acpId)) return false;
  const root = agyHomeRoot();
  if (!root) return false;
  if (agyHasUnreadHighPriorityInbox(root, acpId)) return true;
  const lastStep = agyLastTranscriptStep(root, acpId);
  if (!lastStep || lastStep.type !== "SYSTEM_MESSAGE") return false;
  const content = typeof lastStep.content === "string" ? lastStep.content : undefined;
  return content === undefined || content.includes(`priority=${AGY_HIGH_PRIORITY}`) || !content.includes(`priority=${AGY_LOW_PRIORITY}`);
}

function agyReadInboxSync(root, conversationId) {
  const dirSegs = ["brain", conversationId, ".system_generated", "messages"];
  const inbox = agyManagedPathSync(root, dirSegs, "directory");
  if (!inbox) return [];
  const names = fs.readdirSync(inbox.path).filter((n) => n.endsWith(".json") && n !== "read.json");
  if (names.length > AGY_MAX_MESSAGE_FILES) throw new Error("Too many messages");
  return names.map((name) => {
    const file = agyManagedPathSync(root, [...dirSegs, name], "file");
    if (!file || file.info.size > AGY_MAX_STEP_BYTES) throw new Error("Unreadable");
    return JSON.parse(fs.readFileSync(file.path, "utf8"));
  });
}

/**
 * agy 1.5 detached subagents outlive their `invoke_subagent` tool call (which
 * completes immediately on launch). A child is done once it sends a message to
 * the parent's inbox or its record is marked killed. Returns the launching tool
 * call ids of children still at work; fails closed (`[]`).
 */
function agyChildrenAtWork(acpId, toolCallIds) {
  if (!toolCallIds.length || !acpId || !AGY_NATIVE_ID.test(acpId)) return [];
  const root = agyHomeRoot();
  if (!root) return [];
  try {
    const subDir = agyManagedPathSync(root, ["brain", acpId, ".system_generated", "subagents"], "directory");
    if (!subDir) return [];
    const childIds = fs
      .readdirSync(subDir.path)
      .filter((n) => n.endsWith(".json") && AGY_NATIVE_ID.test(n.slice(0, -5)))
      .map((n) => n.slice(0, -5));
    if (!childIds.length || childIds.length > AGY_MAX_DETACHED_CHILDREN) return [];
    const wanted = new Set(toolCallIds);
    const reported = new Set(agyReadInboxSync(root, acpId).map((m) => m?.sender).filter(Boolean));
    const atWork = [];
    for (const childId of childIds) {
      if (reported.has(childId)) continue;
      const subFile = agyManagedPathSync(root, ["brain", acpId, ".system_generated", "subagents", `${childId}.json`], "file");
      if (subFile && subFile.info.size <= AGY_MAX_STEP_BYTES) {
        try {
          const rec = JSON.parse(fs.readFileSync(subFile.path, "utf8"));
          if (rec?.state === "SUBAGENT_STATE_KILLED") continue;
        } catch {}
      }
      for (const msg of agyReadInboxSync(root, childId)) {
        const tool = msg?.sourceMetadata?.tool;
        const call = tool?.toolCall;
        if (
          msg?.sender === acpId &&
          (tool?.conversationId === undefined || tool.conversationId === acpId) &&
          call?.name === "invoke_subagent" &&
          typeof call?.id === "string" &&
          wanted.has(call.id)
        ) {
          atWork.push(call.id);
        }
      }
    }
    return atWork;
  } catch {
    return [];
  }
}

/**
 * True while a swarm worker's inbox or transcript shows it is actively
 * mid-turn rather than parked in `swarm_wait`, finished, or errored.
 */
function agySwarmChildWorking(root, childId) {
  if (agyHasUnreadHighPriorityInbox(root, childId)) return true;
  const lastStep = agyLastTranscriptStep(root, childId);
  if (!lastStep) return false;
  if (lastStep.status !== "DONE" && lastStep.status !== "ERROR" && lastStep.status !== "CANCELLED") return true;
  if (lastStep.status === "ERROR" || lastStep.status === "CANCELLED") return false;
  if (lastStep.type === "SYSTEM_MESSAGE") return true;
  if (lastStep.type === "PLANNER_RESPONSE") {
    return Array.isArray(lastStep.tool_calls) && lastStep.tool_calls.length > 0 && !isAskQuestionOnlyToolCalls(lastStep.tool_calls);
  }
  if (lastStep.type === "GENERIC") {
    const content = typeof lastStep.content === "string" ? lastStep.content : "";
    return !content.includes("Waiting for a message");
  }
  return false;
}

/**
 * Inspects Antigravity's `subagents/*.json` records for swarm workers under
 * `acpId`. Returns `undefined` when no swarm records are readable (so
 * `swarm_wait` stays open when disk records are absent, while passive daemon
 * watch fails closed), otherwise reports alive swarm workers (`alive`),
 * non-monitor/narrator alive workers (`activeWorkers`), and those actively
 * mid-turn (`working`).
 */
function agySwarmWorkerStatus(acpId) {
  if (!acpId || !AGY_NATIVE_ID.test(acpId)) return undefined;
  const root = agyHomeRoot();
  if (!root) return undefined;
  const subDir = agyManagedPathSync(root, ["brain", acpId, ".system_generated", "subagents"], "directory");
  if (!subDir) return undefined;
  let entries;
  try {
    entries = fs.readdirSync(subDir.path).filter((n) => n.endsWith(".json") && AGY_NATIVE_ID.test(n.slice(0, -5)));
  } catch {
    return undefined;
  }
  if (!entries.length || entries.length > AGY_MAX_DETACHED_CHILDREN) return undefined;
  let total = 0;
  let alive = 0;
  let activeWorkers = 0;
  let working = 0;
  for (const name of entries) {
    const childId = name.slice(0, -5);
    const subFile = agyManagedPathSync(root, ["brain", acpId, ".system_generated", "subagents", name], "file");
    if (!subFile || subFile.info.size > AGY_MAX_STEP_BYTES) continue;
    let rec;
    try {
      rec = JSON.parse(fs.readFileSync(subFile.path, "utf8"));
    } catch {
      continue;
    }
    const role = typeof rec?.subagentDescriptor?.role === "string" ? rec.subagentDescriptor.role : "";
    if (!role.startsWith("Swarm Worker")) continue;
    total++;
    if (rec?.state === "SUBAGENT_STATE_KILLED") continue;
    alive++;
    if (!AGY_SWARM_PASSIVE_ROLE.test(role)) {
      activeWorkers++;
      if (agySwarmChildWorking(root, childId)) working++;
    }
  }
  return total > 0 ? { total, alive, activeWorkers, working } : undefined;
}

function hasAcpSwarmWait(state) {
  if (!isAntigravityAcp() || !state.swarmWaiting) return false;
  const swarm = agySwarmWorkerStatus(state.acpId);
  if (swarm !== undefined && swarm.alive === 0) {
    state.swarmWaiting = false;
    return false;
  }
  return true;
}

function hasActiveAgySwarm() {
  if (!acpSwarmActive || !isAntigravityAcp() || !acpSessionId) return false;
  const swarm = agySwarmWorkerStatus(acpSessionId);
  if (!swarm) return false;
  if (swarm.activeWorkers === 0) {
    acpSwarmActive = false;
    return false;
  }
  return swarm.working > 0 || agyHasPendingReply(acpSessionId);
}

const AGY_MAX_RECONCILE_BYTES = 32 * 1024 * 1024;

function extractAgyUserRequest(raw) {
  if (typeof raw !== "string") return "";
  const m = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(raw);
  return (m ? m[1] : raw).trim();
}

function messagePlainText(msg) {
  if (!msg || !Array.isArray(msg.content)) return "";
  return msg.content
    .filter((b) => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n")
    .trim();
}

/**
 * Backfills completed Antigravity replies written to `transcript_full.jsonl`
 * (or `transcript.jsonl`) while this bridge was disconnected/unloaded (e.g. a
 * `/swarm` that finished in the background after an app restart or daemon
 * eviction). Anchors on the last saved assistant reply (or user prompt) so
 * existing messages are never duplicated.
 */
const AGY_RECONCILE_CHUNK_BYTES = 256 * 1024;
const AGY_PLANNER_RESPONSE_MARK = Buffer.from('"PLANNER_RESPONSE"');
const AGY_USER_INPUT_MARK = Buffer.from('"USER_INPUT"');
const AGY_TYPE_FIELD_MARK = Buffer.from('"type"');

function createByteNeedleMatcher(needle) {
  const fallback = new Uint16Array(needle.length);
  for (let index = 1, length = 0; index < needle.length;) {
    if (needle[index] === needle[length]) fallback[index++] = ++length;
    else if (length) length = fallback[length - 1];
    else fallback[index++] = 0;
  }
  let position = 0;
  return {
    push(byte) {
      if (position === needle.length) return;
      while (position > 0 && byte !== needle[position]) position = fallback[position - 1];
      if (byte === needle[position]) position++;
    },
    found() {
      return position === needle.length;
    },
    reset() {
      position = 0;
    },
  };
}

function createByteNeedles(needles) {
  const matchers = needles.map(createByteNeedleMatcher);
  return {
    push(source, start, end) {
      for (let at = start; at < end; at++) for (const matcher of matchers) matcher.push(source[at]);
    },
    has(index) {
      return matchers[index].found();
    },
    reset() {
      for (const matcher of matchers) matcher.reset();
    },
  };
}

function createCopiedLineAssembler() {
  let parts = [];
  let length = 0;
  const clear = () => {
    parts = [];
    length = 0;
  };
  const copyPiece = (source, start, end) => {
    if (end <= start) return;
    const piece = Buffer.allocUnsafe(end - start);
    source.copy(piece, 0, start, end);
    parts.push(piece);
    length += piece.length;
  };
  return {
    push: copyPiece,
    length() {
      return length;
    },
    clear,
    take(source, start, end) {
      if (length === 0) return source.subarray(start, end);
      copyPiece(source, start, end);
      const line = parts.length === 1 ? parts[0] : Buffer.concat(parts, length);
      clear();
      return line;
    },
    takeEnd() {
      const line = parts.length === 1 ? parts[0] : Buffer.concat(parts, length);
      clear();
      return line;
    },
  };
}

function readAgyReconcileSteps(filePath) {
  const steps = [];
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const chunkBuf = Buffer.allocUnsafe(AGY_RECONCILE_CHUNK_BYTES);
    const needles = createByteNeedles([AGY_PLANNER_RESPONSE_MARK, AGY_USER_INPUT_MARK, AGY_TYPE_FIELD_MARK]);
    const assembler = createCopiedLineAssembler();
    let skippingLine = false;
    let offset = 0;

    const parseCandidate = (lineBuf) => {
      if (!lineBuf.length) return;
      if (!lineBuf.includes(AGY_PLANNER_RESPONSE_MARK) && !lineBuf.includes(AGY_USER_INPUT_MARK)) return;
      try {
        const parsed = JSON.parse(lineBuf.toString("utf8"));
        if (!parsed || typeof parsed !== "object") return;
        if (parsed.type !== "PLANNER_RESPONSE" && parsed.type !== "USER_INPUT") return;
        steps.push({
          type: parsed.type,
          status: parsed.status,
          content: parsed.content,
          thinking: parsed.thinking,
          created_at: parsed.created_at,
        });
      } catch {}
    };

    for (;;) {
      const bytesRead = fs.readSync(fd, chunkBuf, 0, chunkBuf.length, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
      const chunk = chunkBuf.subarray(0, bytesRead);
      let start = 0;
      for (;;) {
        const nl = chunk.indexOf(0x0a, start);
        if (nl === -1) break;
        if (!skippingLine) parseCandidate(assembler.take(chunk, start, nl));
        skippingLine = false;
        needles.reset();
        assembler.clear();
        start = nl + 1;
      }
      if (start < bytesRead && !skippingLine) {
        needles.push(chunk, start, bytesRead);
        assembler.push(chunk, start, bytesRead);
        if (assembler.length() >= AGY_RECONCILE_CHUNK_BYTES && needles.has(2) && !needles.has(0) && !needles.has(1)) {
          assembler.clear();
          skippingLine = true;
        }
      }
    }
    if (!skippingLine && assembler.length()) parseCandidate(assembler.takeEnd());
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
  return steps;
}

function reconcileAgyTranscript(loadedMessages, acpId, edits) {
  if (!loadedMessages.length || !AGY_NATIVE_ID.test(acpId)) return;
  const root = agyHomeRoot();
  if (!root) return;
  const full = agyManagedPathSync(root, ["brain", acpId, ".system_generated", "logs", "transcript_full.jsonl"], "file");
  const compact = full ? undefined : agyManagedPathSync(root, ["brain", acpId, ".system_generated", "logs", "transcript.jsonl"], "file");
  const file = full || compact;
  if (!file || file.info.size <= 0 || file.info.size > AGY_MAX_RECONCILE_BYTES) return;

  const steps = readAgyReconcileSteps(file.path);
  if (!steps?.length) return;

  const existingAssistantTexts = new Set();
  let anchor;
  let anchorTexts;
  let lastSavedAt = -Infinity;
  for (const m of loadedMessages) {
    if (Number.isFinite(m.timestamp)) lastSavedAt = Math.max(lastSavedAt, m.timestamp);
    if (m.role === "assistant") {
      const keys = assistantTextKeys(m);
      for (const key of keys) existingAssistantTexts.add(key);
      if (keys.length) {
        anchor = m;
        anchorTexts = keys;
      }
    } else if (m.role === "user") {
      anchor = m;
      anchorTexts = [messagePlainText(m)];
    }
  }
  if (!Number.isFinite(anchor?.timestamp)) return;
  for (const { original, content } of edits) {
    if (typeof original === "string") existingAssistantTexts.add(original.trim());
    if (typeof content === "string") existingAssistantTexts.add(content.trim());
  }

  let anchorIdx = -1;
  let distance = Infinity;
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i];
    if (step.type !== (anchor.role === "user" ? "USER_INPUT" : "PLANNER_RESPONSE")) continue;
    if (typeof step.content !== "string") continue;
    const text = anchor.role === "user" ? extractAgyUserRequest(step.content) : step.content.trim();
    const gap = Math.abs(Date.parse(step.created_at) - anchor.timestamp);
    if (text && anchorTexts.includes(text) && gap <= 120_000 && gap < distance) {
      anchorIdx = i;
      distance = gap;
    }
  }
  if (anchorIdx === -1) return;

  const before = loadedMessages.length;
  for (let i = anchorIdx + 1; i < steps.length; i++) {
    const s = steps[i];
    if (s.type === "USER_INPUT") break;
    if (s.type !== "PLANNER_RESPONSE" || s.status !== "DONE") continue;
    if (typeof s.content !== "string") continue;
    const text = s.content.trim();
    if (!text || existingAssistantTexts.has(text)) continue;
    const stepMs = typeof s.created_at === "string" ? Date.parse(s.created_at) : NaN;
    if (!Number.isFinite(stepMs) || stepMs <= lastSavedAt || stepMs < loadedMessages.at(-1).timestamp) continue;
    const content = [];
    if (typeof s.thinking === "string" && s.thinking.trim()) {
      content.push({ type: "thinking", thinking: s.thinking });
    }
    content.push({ type: "text", text: s.content });
    loadedMessages.push({
      role: "assistant",
      content,
      provider: currentModel.provider,
      model: currentModel.id,
      usage: zeroUsage,
      stopReason: "stop",
      ...(loadedMessages.length === before && loadedMessages.at(-1).role !== "user" ? { turnStart: true } : {}),
      timestamp: stepMs,
    });
    existingAssistantTexts.add(text);
  }
}

/**
 * Reads Antigravity's local per-conversation `transcript.jsonl` tail when present
 * (`~/.gemini/antigravity-cli/brain/<acpId>/.system_generated/logs/transcript.jsonl`),
 * giving sub-second ground truth on whether a reactive wake turn is still mid-step
 * (`"working"`) or has finished its final planner response (`"settled"`), even when
 * two steps share the same 1-second RFC3339 `updatedAt` timestamp. Returns `undefined`
 * when no local transcript file exists (custom data dir, remote peer, or tests).
 */
function agyTranscriptState(acpId) {
  if (!acpId || !AGY_NATIVE_ID.test(acpId)) return undefined;
  const root = agyHomeRoot();
  if (!root) return undefined;
  const file = path.join(root, "brain", acpId, ".system_generated", "logs", "transcript.jsonl");
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const { size } = fs.fstatSync(fd);
    if (size <= 0) return undefined;
    const readLen = Math.min(size, 16_384);
    const offset = size - readLen;
    const buf = Buffer.allocUnsafe(readLen);
    const bytes = fs.readSync(fd, buf, 0, readLen, offset);
    const chunk = buf.toString("utf8", 0, bytes);
    if (!chunk.endsWith("\n")) return { state: "working", stepIndex: Number.MAX_SAFE_INTEGER };
    const lines = chunk.split("\n");
    if (offset > 0) lines.shift();
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      try {
        const step = JSON.parse(line);
        const stepIndex = typeof step?.step_index === "number" ? step.step_index : 0;
        const done = step?.status === "DONE" || step?.status === "ERROR" || step?.status === "CANCELLED";
        if (!done) return { state: "working", stepIndex };
        const hasTools = Array.isArray(step?.tool_calls) && step.tool_calls.length > 0;
        if (step?.type === "PLANNER_RESPONSE" && (!hasTools || isAskQuestionOnlyToolCalls(step.tool_calls))) return { state: "settled", stepIndex };
        return { state: "working", stepIndex };
      } catch {
        return { state: "working", stepIndex: Number.MAX_SAFE_INTEGER };
      }
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function acpWakeSleep(ms) {
  if (abortRequested || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const wake = () => {
      clearTimeout(timer);
      if (acpWakeSleepWake === wake) acpWakeSleepWake = undefined;
      resolve();
    };
    const timer = setTimeout(wake, ms);
    timer.unref?.();
    acpWakeSleepWake = wake;
  });
}

function clearAcpTrailingFlush(state = acpDeferred) {
  if (!state?.trailingFlushTimer) return;
  clearTimeout(state.trailingFlushTimer);
  state.trailingFlushTimer = undefined;
}

function scheduleAcpTrailingFlush(state) {
  clearAcpTrailingFlush(state);
  if (!state || !isAntigravityAcp()) return;
  const gen = state.generation;
  state.trailingFlushTimer = setTimeout(() => {
    state.trailingFlushTimer = undefined;
    if (acpDeferred !== state || state.generation !== gen || sessionEpoch !== state.epoch || abortRequested) return;
    if (state.replyOpen || !state.stream.hasTrailingText()) return;
    state.stream.checkpoint({ keepOpenTools: true });
  }, ACP_TRAILING_TEXT_FLUSH_MS);
  state.trailingFlushTimer.unref?.();
}

function clearAcpScheduleRelease(state = acpDeferred) {
  if (!state?.releaseTimer) return;
  clearTimeout(state.releaseTimer);
  state.releaseTimer = undefined;
}

function scheduleAcpLongScheduleRelease(state) {
  clearAcpScheduleRelease(state);
  if (!state || !isAntigravityAcp() || state.promptSettled || state.replyOpen || !state.sawUsageUpdate || !state.onRelease) return;
  if (abortRequested || steerInterrupt || !acpChild || queuedSteering.length > 0) return;
  if (hasAcpDeferredWork(state) || !hasLongOrRecurringAgySchedule(state)) return;
  const gen = state.generation;
  state.releaseTimer = setTimeout(() => {
    state.releaseTimer = undefined;
    if (acpDeferred !== state || state.generation !== gen || sessionEpoch !== state.epoch) return;
    if (abortRequested || steerInterrupt || !acpChild || state.promptSettled || state.replyOpen || !state.sawUsageUpdate) return;
    if (queuedSteering.length > 0 || hasAcpDeferredWork(state) || !hasLongOrRecurringAgySchedule(state)) return;
    if (agyHasPendingReply(state.acpId)) {
      state.replyOpen = true;
      if (state.stream.hasTrailingText()) state.stream.checkpoint({ keepOpenTools: true });
      return;
    }
    state.onRelease?.();
  }, ACP_DEFERRED_FINALIZE_DEBOUNCE_MS);
  state.releaseTimer.unref?.();
}

function bumpAcpDeferred() {
  if (!acpDeferred) return;
  acpDeferred.generation += 1;
  clearAcpScheduleRelease(acpDeferred);
  acpDeferred.bump?.();
}

function acpDeferredSleep(ms, state) {
  if (abortRequested || steerInterrupt || state.peerDead || sessionEpoch !== state.epoch || !acpChild) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let timer;
    const wake = () => {
      if (timer) clearTimeout(timer);
      if (state.bump === wake) state.bump = undefined;
      resolve();
    };
    if (ms > 0) {
      timer = setTimeout(wake, ms);
      timer.unref?.();
    }
    state.bump = wake;
  });
}

function hasAcpOutlivingTools(state) {
  const check = (info) => (isAntigravityAcp() ? antigravityToolOutlivesPrompt(info) : !isDaemonToolInput(info?.rawInput));
  for (const [, info] of state.stream.seen().open) {
    if (check(info)) return true;
  }
  for (const info of acpBackgroundTools.values()) {
    if (check(info)) return true;
  }
  return false;
}

function hasAcpDeferredWork(state) {
  if (pendingUiRequests.size > 0) return true;
  if (hasAcpOutlivingTools(state)) return true;
  if (hasAcpSwarmWait(state)) return true;
  if (isAntigravityAcp() && state.subagentIds.size > 0 && agyChildrenAtWork(state.acpId, [...state.subagentIds]).length > 0) {
    return true;
  }
  if (qoderWireContainment()) return true;
  return false;
}

/**
 * Holds a settled-prompt (or post-settle wake) turn open while background
 * commands, scheduled wakes, detached subagents, swarm board waits, pending
 * permission dialogs, or in-flight wake replies (`replyOpen`, awaiting
 * `usage_update`) are still active. Mirrors T3 Code's `scheduleDeferredFinalize`
 * + `hasPendingReply`.
 */
async function waitAcpDeferred(state) {
  for (;;) {
    if (abortRequested || steerInterrupt || sessionEpoch !== state.epoch) return;
    if (state.peerDead || !acpChild) {
      throw new Error(state.peerDeadMessage || "ACP agent exited while background work was running");
    }
    if (pendingUiRequests.size > 0 || hasAcpOutlivingTools(state)) {
      await acpDeferredSleep(0, state);
      continue;
    }
    if (hasAcpSwarmWait(state)) {
      const swarm = agySwarmWorkerStatus(state.acpId);
      await acpDeferredSleep(swarm !== undefined ? ACP_SUBAGENT_POLL_MS : 0, state);
      continue;
    }
    if (isAntigravityAcp() && state.subagentIds.size > 0 && agyChildrenAtWork(state.acpId, [...state.subagentIds]).length > 0) {
      await acpDeferredSleep(ACP_SUBAGENT_POLL_MS, state);
      continue;
    }
    if (qoderWireContainment()) {
      await acpDeferredSleep(Math.max(ACP_SUBAGENT_POLL_MS, QODER_TRANSCRIPT_POLL_MS), state);
      continue;
    }
    const agy = isAntigravityAcp();
    const replyOpen = agy ? state.replyOpen : false;
    const waitMs = agy
      ? replyOpen
        ? ACP_OPEN_REPLY_QUIET_LIMIT_MS
        : ACP_DEFERRED_FINALIZE_DEBOUNCE_MS
      : ACP_WAKE_QUIET_MS;
    const gen = state.generation;
    await acpDeferredSleep(waitMs, state);
    if (abortRequested || steerInterrupt || sessionEpoch !== state.epoch) return;
    if (state.peerDead || !acpChild) {
      throw new Error(state.peerDeadMessage || "ACP agent exited while background work was running");
    }
    if (state.generation !== gen) continue;
    if (hasAcpDeferredWork(state)) continue;
    if (agy && !replyOpen && agyHasPendingReply(state.acpId)) {
      // Another background command finished while reply 1 was streaming and its
      // wake sits unread in the inbox / trailing SYSTEM_MESSAGE: keep reply 1
      // visible and wait up to the open-reply quiet limit for reply 2.
      state.replyOpen = true;
      if (state.stream.hasTrailingText()) state.stream.checkpoint({ keepOpenTools: true });
      continue;
    }
    return;
  }
}

function clearStaleBackgroundTools(list = messages, onlyId = undefined) {
  let cleared = false;
  for (const msg of list) {
    if (msg?.role !== "assistant" || !Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (block?.type === "toolCall" && block.background && (onlyId === undefined || block.id === onlyId)) {
        delete block.background;
        cleared = true;
      }
    }
  }
  // A line already on disk no longer matches memory — the next save rewrites.
  if (cleared && list === messages) markMessagesDirty();
  return cleared;
}

let reportedBackgroundWatch = false;
function clearSwarmWatchTimer() {
  if (acpSwarmWatchTimer) {
    clearTimeout(acpSwarmWatchTimer);
    acpSwarmWatchTimer = undefined;
  }
}
function syncBackgroundWatch() {
  clearSwarmWatchTimer();
  const swarmIdleActive = !acpWakeTurn && !acpDeferred && acpBackgroundTools.size === 0 && hasActiveAgySwarm();
  if (swarmIdleActive) {
    acpSwarmWatchTimer = setTimeout(() => {
      acpSwarmWatchTimer = undefined;
      syncBackgroundWatch();
    }, ACP_SWARM_WATCH_POLL_MS);
    acpSwarmWatchTimer.unref?.();
  }
  if (!config.pipiSessionId && !process.env.PIPI_SESSION_ID) return;
  const active = Boolean(acpWakeTurn || acpDeferred?.promptSettled || acpBackgroundTools.size > 0 || swarmIdleActive || qoderWireContainment());
  if (active === reportedBackgroundWatch) return;
  reportedBackgroundWatch = active;
  emit({ type: "pipi_background_watch", active });
}

function clearAcpBackground() {
  acpBackgroundTools.clear();
  acpSwarmActive = false;
  clearSwarmWatchTimer();
  clearStaleBackgroundTools();
  syncBackgroundWatch();
}

/**
 * Opens a turn for updates the agent runs on its own while idle — or returns the
 * one already open. Registration as `turnPromise`/`activeSubTurn` mirrors a
 * prompted turn exactly, so abort, steer and `agent_settled` all come from the
 * machinery a prompt uses. The first content update of the burst lands right
 * after `acpStream` attaches, so it is never missed.
 */
function ensureAcpWakeTurn() {
  if (acpWakeTurn || isStreaming || acpStream || sessionChange || acpReset || acpAttaching || !acpChild || !acpSessionId) return;
  isStreaming = true;
  const epoch = sessionEpoch;
  let drainNext;
  const wrapped = runAcpWakeTurn(epoch)
    .then((next) => (drainNext = next))
    .then(() => {
      if (drainNext && sessionEpoch === epoch) return runTurnLoop(drainNext.text, drainNext.images);
    })
    .finally(() => {
      if (turnPromise === wrapped) turnPromise = undefined;
    });
  turnPromise = wrapped;
  void wrapped.catch(() => undefined);
}

/** A post-settle wake turn's body (e.g. a daemon exiting or detached permission request). */
async function runAcpWakeTurn(epoch) {
  const emitTurn = (record) => {
    if (sessionEpoch === epoch) emit(record);
  };
  abortRequested = false;
  emitTurn({ type: "agent_start" });
  emitTurn({ type: "turn_start" });
  const stream = makeTurnStreamHelper(epoch, { turnStart: true });
  const deferred = {
    epoch,
    acpId: acpSessionId,
    stream,
    promptSettled: true,
    replyOpen: true,
    swarmWaiting: false,
    swarmWaitToolId: undefined,
    swarmWaitDone: false,
    generation: 0,
    promptSeq: 0,
    subagentIds: new Set(),
    peerDead: false,
    peerDeadMessage: undefined,
    bump: undefined,
    onSteer: undefined,
    trailingFlushTimer: undefined,
  };
  acpWakeTurn = { epoch, stream };
  acpDeferred = deferred;
  acpStream = stream;
  syncBackgroundWatch();

  let wakeError;
  const sub = waitAcpDeferred(deferred).catch((err) => {
    wakeError = err;
  });
  activeSubTurn = sub.finally(() => {
    if (activeSubTurn === sub) activeSubTurn = undefined;
  });
  await activeSubTurn;

  const wasSteer = steerInterrupt;
  const aborted = abortRequested && !wasSteer;
  const errored = !aborted && !wasSteer && Boolean(wakeError);
  if (!aborted && !errored) {
    if (isAntigravityAcp()) {
      for (const [id, info] of stream.seen().open) {
        if (isAntigravityAskQuestion(info)) stream.toolEnd(id, "", false);
      }
    }
    // Calls the wake left running keep their background mark; the next burst ends them.
    for (const [id, info] of stream.seen().open) acpBackgroundTools.set(String(id), info);
  }
  stream.finish(
    aborted ? "aborted" : errored ? "error" : "stop",
    errored ? (wakeError instanceof Error ? wakeError.message : String(wakeError)) : undefined,
    { keepOpenTools: !aborted && !errored && stream.seen().open.length > 0 },
  );
  if (aborted || errored) clearAcpBackground();
  acpWakeTurn = undefined;
  if (acpDeferred === deferred) acpDeferred = undefined;
  if (acpStream === stream) acpStream = undefined;
  emitTurn({ type: "agent_end", willRetry: false });
  syncBackgroundWatch();
  if (sessionEpoch === epoch) await saveExternalSession().catch(() => undefined);
  await pushAcpModel().catch(() => undefined);
  await pushAcpMode().catch(() => undefined);
  await pushAcpEffort().catch(() => undefined);

  // Queued steering/follow-ups drain next — `agent_settled` means nothing waits.
  const mayDrain = !abortRequested || wasSteer;
  steerInterrupt = false;
  let drainNext;
  if (mayDrain && sessionEpoch === epoch && (queuedSteering.length > 0 || queuedFollowUp.length > 0)) {
    drainNext = dequeueNextTurn();
    emitTurn({
      type: "queue_update",
      steering: queuedSteering.map((q) => q.text),
      followUp: queuedFollowUp.map((q) => q.text),
    });
  }
  if (!drainNext && sessionEpoch === epoch) {
    isStreaming = false;
    abortRequested = false;
    emitTurn({ type: "agent_settled", aborted });
  }
  return drainNext;
}

/** The session's `updatedAt` as `session/list` reports it; `undefined` when it cannot say. */
async function acpUpdatedAt(acpId, timeoutMs = 5_000) {
  if (!acpChild) return undefined;
  let cursor = undefined;
  for (let page = 0; page < 5; page++) {
    const res = await acpRequest("session/list", cursor ? { cwd, cursor } : { cwd }, timeoutMs).catch(() => undefined);
    const list = Array.isArray(res?.sessions) ? res.sessions : [];
    const hit = list.find((s) => s?.sessionId === acpId);
    if (hit) return hit.updatedAt === undefined || hit.updatedAt === null ? undefined : String(hit.updatedAt);
    if (!res?.nextCursor) return undefined;
    cursor = res.nextCursor;
  }
  return undefined;
}



/** A tool call's arguments as the transcript takes them, from an ACP `tool_call`. */
function acpToolArgs(u) {
  const locPath = Array.isArray(u.locations) && u.locations[0]?.path ? u.locations[0].path : undefined;
  const rawArgs = u.rawInput && typeof u.rawInput === "object" ? { ...u.rawInput } : u.rawInput !== undefined ? { input: u.rawInput } : { description: u.title || "" };
  if (locPath && !rawArgs.path && !rawArgs.file_path) rawArgs.path = locPath;
  return rawArgs;
}

/**
 * The tool the model actually invoked, when the harness says so apart from the
 * display title. Devin titles every call in past-tense English ("Ran echo",
 * "Asked user Which color?") and carries the real name in a namespaced `_meta`
 * key — without it the transcript can neither classify the call nor read its
 * target, and a row reads "Running Asked user …". Generic wrappers that name
 * no tool of their own (`mcp_call_tool`) are no better than the title.
 */
function acpInferenceToolName(u) {
  const value = u?._meta?.["cognition.ai/inferenceToolName"];
  if (typeof value !== "string" || !value.trim()) return undefined;
  const name = value.trim();
  return name === "mcp_call_tool" ? undefined : name;
}

/** The pipi session tools, attached to every session this bridge opens or loads. */
function acpMcpServers() {
  if (!hasPipiMcp()) return [];
  if (acpMcpHttp && !forceStdioMcp()) {
    return [
      {
        type: "http",
        name: "pipi",
        url: orchestratorUrl,
        headers: [{ name: "Authorization", value: `Bearer ${orchestratorToken}` }],
      },
    ];
  }
  const stdioCmd = resolveMcpStdioCommand({ sidecarDir: __dirname, mcpStdioScript });
  return stdioCmd
    ? [
        {
          name: "pipi",
          command: stdioCmd.command,
          args: stdioCmd.args,
          env: [
            { name: "PIPI_ORCHESTRATOR_URL", value: orchestratorUrl },
            { name: "PIPI_ORCHESTRATOR_TOKEN", value: orchestratorToken },
          ],
        },
      ]
    : [];
}

function acpWrite(payload) {
  try {
    acpChild?.stdin.write(`${JSON.stringify(payload)}\n`);
  } catch {}
}

/** What the peer last wrote to stderr — usually why it died. Snapped to a line start. */
function acpStderrTail() {
  const tail = acpErrBuf.trim();
  if (tail.length <= 2000) return tail;
  const cut = tail.slice(-2000);
  const nl = cut.indexOf("\n");
  return `…${detachString(nl === -1 ? cut : cut.slice(nl + 1))}`;
}

function acpRequest(method, params, timeoutMs = 60_000) {
  if (!acpChild) return Promise.reject(new Error("ACP agent is not running"));
  const id = acpRpcId++;
  return new Promise((resolve, reject) => {
    const waiter = { resolve, reject, timer: undefined };
    acpPending.set(id, waiter);
    if (timeoutMs > 0) {
      waiter.timer = setTimeout(() => {
        if (acpPending.delete(id)) {
          const err = new Error(`${method} timed out`);
          // A timeout is the only rejection that says the peer is gone — a
          // JSON-RPC error the peer sent proves it is still answering.
          err.acpTimeout = true;
          reject(err);
        }
      }, timeoutMs);
      waiter.timer.unref?.();
    }
    try {
      acpChild.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    } catch (err) {
      if (waiter.timer) clearTimeout(waiter.timer);
      acpPending.delete(id);
      reject(err);
    }
  });
}

const acpNotify = (method, params) => acpWrite({ jsonrpc: "2.0", method, params });

function wakeAcpModelReadyWaiters() {
  for (const wake of [...acpModelReadyWaiters]) wake();
}

/** True once the peer has advertised a non-empty live model catalog on either ACP channel. */
function acpModelsReady() {
  return Boolean((acpModelConfigId && acpModelValues && acpModelValues.size > 0) || (acpSpecModels && acpSpecModelValues && acpSpecModelValues.size > 0));
}

/**
 * Pure protocol-fact check for whether a session is expected to advertise a model catalog
 * (so cold-start negotiation waits for async `config_option_update` without slowing down
 * simple custom ACP agents that never announce models).
 */
function expectsAcpModelCatalog(sess, restoredModel) {
  if (catalogSeededFromCache) return true;
  if (pendingInitialModel) return true;
  if (restoredModel && restoredModel.id !== "default") return true;
  if (availableModels.some((m) => m && m.id !== "default")) return true;
  if (Array.isArray(sess?.configOptions) && sess.configOptions.some((o) => o && (o.category === "model" || o.id === "model"))) return true;
  if (sess?.models && typeof sess.models === "object") return true;
  const info = `${acpAgentInfo?.name || ""} ${acpAgentInfo?.title || ""}`;
  if (/antigravity/i.test(info)) return true;
  if (agentId === "antigravity" && Boolean(acpAgentInfo?.name || acpLoadSession || acpSessionCaps)) return true;
  return false;
}

/**
 * Event-driven wait for a live ACP model catalog (or a newer catalog revision).
 * Wakes immediately on catalog arrival, abort, session epoch change, or peer exit.
 */
function waitForAcpModelsReady({ timeoutMs = ACP_MODEL_READY_WAIT_MS, epoch = sessionEpoch, minRevision = undefined } = {}) {
  const isReady = () => acpModelsReady() && (minRevision === undefined || acpModelCatalogRevision > minRevision);
  const isCancelled = () => closed || abortRequested || !acpChild || (epoch !== undefined && sessionEpoch !== epoch);
  if (isReady()) return Promise.resolve(true);
  if (isCancelled() || timeoutMs <= 0) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    let timer;
    const finish = (ready) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      acpModelReadyWaiters.delete(check);
      resolve(ready);
    };
    const check = () => {
      if (isReady()) finish(true);
      else if (isCancelled()) finish(false);
    };
    acpModelReadyWaiters.add(check);
    timer = setTimeout(() => finish(isReady()), timeoutMs);
    timer.unref?.();
    check();
  });
}

/** Replaces the picker's placeholder list with models the agent actually offers. */
function adoptModels(list, currentId) {
  const discovered = [];
  const specIds = new Set();
  for (const m of list || []) {
    const id = m?.modelId ?? m?.id ?? m?.value;
    if (id === undefined || id === null || id === "") continue;
    const strId = String(id);
    specIds.add(strId);
    const image = m?._meta?.["cognition.ai/supportsImages"] ?? m?.supportsImages ?? true;
    discovered.push({
      id: strId,
      name: String(m?.name || m?.label || id),
      api: "acp",
      provider: agentId,
      reasoning: false,
      input: imageInputForModel(image !== false),
      // Only what the agent advertised; ACP's spec carries no window fields.
      ...(Number(m?.contextWindow) > 0 ? { contextWindow: Number(m.contextWindow) } : {}),
      ...(Number(m?.maxTokens) > 0 ? { maxTokens: Number(m.maxTokens) } : {}),
      cost: zeroCost,
    });
  }
  if (!discovered.length) return;
  if (acpSpecModels) acpSpecModelValues = specIds;
  acpModelCatalogRevision++;
  const wanted = takeInitialModel(discovered);
  const kept = wanted || (currentModel && currentModel.id !== "default" ? discovered.find((m) => m.id === currentModel.id) : undefined);
  availableModels.splice(0, availableModels.length, ...discovered);
  currentModel = kept || discovered.find((m) => m.id === currentId) || discovered[0];
  emit({ type: "models_changed" });
  emitCatalogSnapshot();
  wakeAcpModelReadyWaiters();
}

/** ACP v1 allows config-option selects to be grouped: entries may carry `{group, name, options: [...]}`. */
function acpSelectChoices(option) {
  const out = [];
  for (const entry of option?.options || []) {
    if (Array.isArray(entry?.options)) {
      for (const o of entry.options) out.push({ ...o, group: entry.group });
    } else {
      out.push(entry);
    }
  }
  return out;
}

/** Model config values are opaque; DeepSeek Harness encodes `JSON.stringify([provider, model])`. */
function acpModelValueParts(value) {
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed) && parsed.length === 2 && typeof parsed[0] === "string" && typeof parsed[1] === "string") {
      return { provider: parsed[0], model: parsed[1] };
    }
  } catch {}
  return { provider: undefined, model: value };
}

/**
 * Devin's ACP model values are family/default carriers (`swe-2-1-medium`); the
 * effective effort lives in the separate `thought_level` selector. Its display
 * names often bake that default effort (or Ultrafast placement) into the words,
 * so the client strips only the effort words — never static `Thinking` models,
 * which are distinct legacy variants.
 */
function isDevinAcp() {
  const info = `${acpAgentInfo?.name || ""} ${acpAgentInfo?.title || ""}`;
  return agentId === "devin" || /affogato|devin/i.test(info);
}

function devinModelDisplayName(name) {
  const effort = "(?:None|Minimal|Low|Medium|High|XHigh|Extra High|Max)";
  return String(name || "")
    .replace(new RegExp(`\\s+${effort}(?: Thinking)?(?=\\s*(?:\\+|\\)|$))`, "g"), "")
    .replace(new RegExp(`\\s+${effort}(?=\\s+(?:Ultrafast|1M)\\b)`, "g"), "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/** Devin writes its no-reasoning rung as `none`; pipi's canonical no-reasoning level is `off`. */
function acpCanonicalEffort(value) {
  return value === "none" ? "off" : value;
}

/** The engine's advertised thought ladder in pipi's vocabulary, excluding the empty provider-default sentinel. */
function acpEffortLevels() {
  const out = [];
  for (const raw of acpEffortConfig?.values || []) {
    if (!raw) continue;
    const level = acpCanonicalEffort(raw);
    if (!out.includes(level)) out.push(level);
  }
  return out;
}

/** Marks the current model's reasoning support from the selector the session just advertised; other models stay unknown rather than inheriting it. */
function syncAcpModelReasoning() {
  const levels = acpEffortLevels();
  const reasoning = levels.some((level) => level !== "off");
  for (const model of availableModels) {
    const current = currentModel && model.id === currentModel.id && model.provider === currentModel.provider;
    model.reasoning = current ? reasoning : false;
    if (current && levels.length) model.effortLevels = levels;
    else delete model.effortLevels;
  }
  if (currentModel) {
    currentModel.reasoning = reasoning;
    if (levels.length) currentModel.effortLevels = levels;
    else delete currentModel.effortLevels;
  }
}

/** Session state says what the engine is actually using, even when the user's abstract pick was clamped. */
function syncAcpThinkingFromEngine() {
  const raw = acpEffortConfig?.currentValue;
  const next = raw ? acpCanonicalEffort(raw) : "off";
  if (next !== thinkingLevel) {
    thinkingLevel = next;
    emit({ type: "thinking_level_changed", level: next });
  }
}

/** ACP `model_config` selectors (Devin's speed, context-size knobs on other agents), in the order the agent gave them. */
function adoptAcpModelConfigs(options) {
  const next = [];
  for (const opt of options || []) {
    if (!opt || opt.category !== "model_config" || !opt.id) continue;
    if (opt.type === "boolean") {
      next.push({ id: String(opt.id), name: String(opt.name || opt.id), ...(opt.description ? { description: String(opt.description) } : {}), type: "boolean", currentValue: opt.currentValue === true });
      continue;
    }
    if (!Array.isArray(opt.options)) continue;
    const choices = acpSelectChoices(opt)
      .filter((choice) => typeof choice?.value === "string" && choice.value)
      .map((choice) => ({ value: String(choice.value), name: String(choice.name || choice.value), ...(choice.description ? { description: String(choice.description) } : {}) }));
    if (!choices.length) continue;
    next.push({
      id: String(opt.id),
      name: String(opt.name || opt.id),
      ...(opt.description ? { description: String(opt.description) } : {}),
      type: "select",
      currentValue: String(opt.currentValue ?? ""),
      options: choices,
    });
  }
  sessionModelConfigs = next;
}

/**
 * Adopts a `configOptions` model select — flat for Devin-style agents, provider-grouped
 * for DeepSeek Harness — and keeps the opaque option values for `set_config_option`.
 */
function adoptModelConfigOption(modelOpt) {
  const choices = acpSelectChoices(modelOpt);
  const discovered = [];
  const values = new Map();
  const devin = isDevinAcp();
  for (const choice of choices) {
    if (typeof choice?.value !== "string" || !choice.value) continue;
    const parts = acpModelValueParts(choice.value);
    const provider = String(choice.group || parts.provider || agentId);
    const id = String(parts.model);
    values.set(`${provider}/${id}`, choice.value);
    const images = choice?._meta?.["cognition.ai/supportsImages"] !== false;
    const rawName = String(choice.name || id);
    discovered.push({
      id,
      name: devin ? devinModelDisplayName(rawName) : rawName,
      api: "acp",
      provider,
      reasoning: false,
      input: imageInputForModel(images),
      ...(devin && id.startsWith("fusion-") ? { group: "Fusion" } : {}),
      cost: zeroCost,
    });
  }
  if (!discovered.length) return;
  acpModelConfigId = modelOpt.id || "model";
  acpModelValues = values;
  acpModelConfigCurrent = String(modelOpt.currentValue ?? "");
  acpSpecModels = false;
  acpSpecModelValues = undefined;
  acpSpecModelCurrent = undefined;
  acpModelCatalogRevision++;
  const wanted = takeInitialModel(discovered);
  availableModels.splice(0, availableModels.length, ...discovered);
  const cur = acpModelValueParts(acpModelConfigCurrent);
  currentModel = wanted || discovered.find((m) => m.id === cur.model && (!cur.provider || m.provider === cur.provider)) || discovered.find((m) => m.id === cur.model) || discovered[0];
  emitAcpConfigUpdate({ models: true });
  wakeAcpModelReadyWaiters();
}

/** Devin's dialect / DeepSeek Harness: models, effort and modes are `configOptions` selects, not `models`/`modes`. */
function adoptConfigOptions(options) {
  if (!Array.isArray(options)) return;
  adoptAcpModelConfigs(options);
  const modelOpt = options.find((o) => o && (o.category === "model" || o.id === "model") && Array.isArray(o.options) && o.options.length);
  if (modelOpt) adoptModelConfigOption(modelOpt);
  const effortOpt = options.find((o) => o && (o.id === "reasoning_effort" || o.category === "thought_level") && Array.isArray(o.options));
  if (effortOpt) {
    const choices = acpSelectChoices(effortOpt);
    acpEffortConfig = {
      id: effortOpt.id || "reasoning_effort",
      values: choices.map((c) => String(c?.value ?? "")).filter(Boolean),
      hasProviderDefault: choices.some((c) => String(c?.value ?? "") === ""),
      currentValue: String(effortOpt.currentValue ?? ""),
    };
  } else {
    // A model with no reasoning ladder (Adaptive, older static variants) removes
    // the selector outright; keeping the previous model's ladder here was the
    // clearest way to offer levels the engine would reject.
    acpEffortConfig = undefined;
  }
  cachedThinkingLevels = undefined;
  syncAcpModelReasoning();
  syncAcpThinkingFromEngine();
  if (!modelOpt) emitAcpConfigUpdate({ models: true });
  emitAcpConfigUpdate({ catalog: true });
  const modeOpts = options.filter((o) => o && o.category === "mode" && Array.isArray(o.options) && o.options.length);
  const preferred = new Set(Object.values(ACP_MODE_PREFERENCE).flat());
  const modeScore = (opt) => {
    if (acpSelectChoices(opt).some((choice) => preferred.has(String(choice?.value ?? "")))) return 3;
    if (opt.id === "permission" || opt.id === "mode") return 2;
    return 1;
  };
  const modeOpt = modeOpts.reduce((best, opt) => (!best || modeScore(opt) > modeScore(best) ? opt : best), undefined);
  if (modeOpt) {
    acpModeConfigId = modeOpt.id || "mode";
    acpModes = {
      currentModeId: modeOpt.currentValue ?? acpModes?.currentModeId,
      availableModes: acpSelectChoices(modeOpt).map((o) => ({ id: String(o.value), name: String(o.name || o.value) })),
    };
  }
}

function adoptSessionInfo(sess) {
  if (!sess || typeof sess !== "object") return;
  if (Array.isArray(sess.modes?.availableModes) && sess.modes.availableModes.length) {
    acpModes = sess.modes;
  }
  if (Array.isArray(sess.configOptions) && sess.configOptions.length > 0) adoptConfigOptions(sess.configOptions);
  const specList = Array.isArray(sess.models?.availableModels) ? sess.models.availableModels : Array.isArray(sess.models) ? sess.models : [];
  if (specList.length && !acpModelConfigId) {
    acpSpecModels = true;
    acpSpecModelCurrent = sess.models?.currentModelId === undefined || sess.models?.currentModelId === null ? undefined : String(sess.models.currentModelId);
    adoptModels(specList, sess.models?.currentModelId);
  }
}

/** True when the peer's currently reported model is non-empty and in the advertised whitelist. */
function isAcpServerModelValid() {
  if (acpModelConfigId && acpModelValues && acpModelValues.size > 0) {
    if (!acpModelConfigCurrent) return false;
    for (const v of acpModelValues.values()) {
      if (v === acpModelConfigCurrent) return true;
    }
    return false;
  }
  if (acpSpecModels && acpSpecModelValues && acpSpecModelValues.size > 0) {
    return Boolean(acpSpecModelCurrent && acpSpecModelValues.has(acpSpecModelCurrent));
  }
  return true;
}

/**
 * Picks the valid target model from the peer's advertised whitelist.
 * If `currentModel` is `"default"`, missing, or retired from the catalog, falls
 * back to the peer's valid current value or the first advertised model.
 */
function resolveValidAcpModelTarget() {
  if (acpModelConfigId && acpModelValues && acpModelValues.size > 0) {
    const valueOf = (model) =>
      model && model.id !== "default"
        ? acpModelValues.get(`${model.provider}/${model.id}`) ?? acpModelValues.get(`${agentId}/${model.id}`)
        : undefined;
    const validValues = new Set(acpModelValues.values());
    let model = currentModel;
    let value = valueOf(model);
    if (!value && model && model.id !== "default") {
      const matched = resolveModelReference(availableModels, model, { devin: isDevinAcp() })?.model;
      const matchedVal = valueOf(matched);
      if (matched && matchedVal) {
        model = matched;
        value = matchedVal;
      }
    }
    if (!value && acpModelConfigCurrent && validValues.has(acpModelConfigCurrent)) {
      const cur = acpModelValueParts(acpModelConfigCurrent);
      const curModel =
        availableModels.find((m) => valueOf(m) === acpModelConfigCurrent) ||
        availableModels.find((m) => m.id === cur.model && (!cur.provider || m.provider === cur.provider)) ||
        availableModels.find((m) => m.id === cur.model);
      if (curModel) {
        model = curModel;
        value = acpModelConfigCurrent;
      }
    }
    if (!value) {
      const fallback = availableModels.find((m) => Boolean(valueOf(m)));
      if (fallback) {
        model = fallback;
        value = valueOf(fallback);
      }
    }
    return model && value ? { kind: "config", model, value } : undefined;
  }
  if (acpSpecModels && acpSpecModelValues && acpSpecModelValues.size > 0) {
    let model = currentModel && currentModel.id !== "default" && acpSpecModelValues.has(currentModel.id) ? currentModel : undefined;
    if (!model && currentModel && currentModel.id !== "default") {
      const matched = resolveModelReference(availableModels, currentModel, { devin: isDevinAcp() })?.model;
      if (matched && acpSpecModelValues.has(matched.id)) model = matched;
    }
    if (!model && acpSpecModelCurrent && acpSpecModelValues.has(acpSpecModelCurrent)) {
      model = availableModels.find((m) => m.id === acpSpecModelCurrent);
    }
    if (!model) {
      model = availableModels.find((m) => acpSpecModelValues.has(m.id));
    }
    return model ? { kind: "spec", model, value: model.id } : undefined;
  }
  return undefined;
}

function resolveAcpOriginalModelTarget(originalModel) {
  if (!originalModel || originalModel.id === "default") return resolveValidAcpModelTarget();
  const matched =
    availableModels.find((m) => m.id === originalModel.id && m.provider === originalModel.provider) ||
    resolveModelReference(availableModels, originalModel, { devin: isDevinAcp() })?.model;
  if (!matched) return undefined;
  if (acpModelConfigId && acpModelValues && acpModelValues.size > 0) {
    const value = acpModelValues.get(`${matched.provider}/${matched.id}`) ?? acpModelValues.get(`${agentId}/${matched.id}`);
    return value ? { kind: "config", model: matched, value } : undefined;
  }
  if (acpSpecModels && acpSpecModelValues && acpSpecModelValues.size > 0 && acpSpecModelValues.has(matched.id)) {
    return { kind: "spec", model: matched, value: matched.id };
  }
  return undefined;
}

function acpTargetBindingConfirmed(target) {
  return target?.kind === "config" ? acpModelConfigCurrent === target.value : target?.kind === "spec" ? acpSpecModelCurrent === target.value : false;
}

function acpOriginalEffortConfirmed(wanted) {
  if (!wanted || !acpEffortConfig) return true;
  const value = acpEffortValueFor(wanted);
  return value !== undefined && acpEffortConfig.currentValue === value;
}

/** Returns the catalog model matching the ACP server's currently confirmed selection, when valid. */
function currentAcpServerModel() {
  if (acpModelConfigId && acpModelValues && acpModelValues.size > 0 && acpModelConfigCurrent) {
    const valueOf = (model) =>
      model && model.id !== "default"
        ? acpModelValues.get(`${model.provider}/${model.id}`) ?? acpModelValues.get(`${agentId}/${model.id}`)
        : undefined;
    const cur = acpModelValueParts(acpModelConfigCurrent);
    return (
      availableModels.find((m) => valueOf(m) === acpModelConfigCurrent) ||
      availableModels.find((m) => m.id === cur.model && (!cur.provider || m.provider === cur.provider)) ||
      availableModels.find((m) => m.id === cur.model)
    );
  }
  if (acpSpecModels && acpSpecModelCurrent) {
    return availableModels.find((m) => m.id === acpSpecModelCurrent);
  }
  return undefined;
}

/** True when the peer's model selection is blank, retired, or out of sync with pipi's valid pick. */
function acpModelNeedsPush() {
  if (!acpSessionId || acpReset || !acpModelsReady()) return false;
  const target = resolveValidAcpModelTarget();
  if (!target) return false;
  if (!isAcpServerModelValid()) return true;
  return target.kind === "config" ? target.value !== acpModelConfigCurrent : target.value !== acpSpecModelCurrent;
}

function emitAcpConfigUpdate({ models = false, catalog = false } = {}) {
  if (suppressAcpConfigEmits > 0) {
    if (models) deferredAcpModelsEmit = true;
    if (catalog) deferredAcpCatalogEmit = true;
    return;
  }
  if (models) emit({ type: "models_changed" });
  if (catalog) emitCatalogSnapshot();
}

function flushDeferredAcpConfigEmits({ forceModels = false, forceCatalog = false } = {}) {
  const sendModels = forceModels || deferredAcpModelsEmit;
  const sendCatalog = forceCatalog || deferredAcpCatalogEmit;
  deferredAcpModelsEmit = false;
  deferredAcpCatalogEmit = false;
  if (sendModels) emit({ type: "models_changed" });
  if (sendCatalog) emitCatalogSnapshot();
}

function enqueueConfigChange(fn) {
  // Capture sessionEpoch synchronously at enqueue time so a backlog of config
  // requests queued before `switch_session`/`new_session` never mutates the
  // newly opened session once it reaches the head of the queue.
  const enqueuedEpoch = sessionEpoch;
  const invoke = async () => {
    if (closed || sessionEpoch !== enqueuedEpoch) {
      throw new Error("Session changed while updating configuration");
    }
    configChangeInFlight++;
    try {
      return await fn(enqueuedEpoch);
    } finally {
      configChangeInFlight--;
    }
  };
  const run = configQueue.then(invoke, invoke);
  configQueue = run.catch(() => undefined);
  return run;
}

function enqueueUserConfigChange(fn) {
  acpConfigCommandRevision++;
  const run = enqueueConfigChange(fn);
  const done = () => {
    acpConfigCommandCompleted++;
  };
  run.then(done, done);
  return run;
}

/** Reconciles a restored/cached model choice against the live ACP model catalog once it arrives. */
function reconcileRestoredAcpModel(restoredModel, hadInitialModel) {
  if (!acpModelsReady() || hadInitialModel || !restoredModel || restoredModel.id === "default") return;
  const matched =
    availableModels.find((m) => m.id === restoredModel.id && m.provider === restoredModel.provider) ||
    resolveModelReference(availableModels, restoredModel, { devin: isDevinAcp() })?.model;
  if (matched && (matched.id !== currentModel?.id || matched.provider !== currentModel?.provider)) {
    currentModel = matched;
    syncAcpModelReasoning();
    emitAcpConfigUpdate({ models: true });
  }
}

/** Pushes the selected valid model through whichever channel the agent advertised. Returns true if an RPC ran. */
async function pushAcpModel({ force = false, skipEffort = false, target: explicitTarget = undefined, effortLevel = undefined } = {}) {
  // `acpReset` marks the session id as stale (new/switch/clone): the pick is
  // re-applied after the next negotiation, never on the session being left.
  if (!acpSessionId || acpReset || !acpModelsReady()) return false;
  const target = explicitTarget ?? resolveValidAcpModelTarget();
  if (!target) return false;
  if (currentModel?.id !== target.model.id || currentModel?.provider !== target.model.provider) {
    currentModel = target.model;
    syncAcpModelReasoning();
    emitAcpConfigUpdate({ models: true });
  }
  const serverValid = isAcpServerModelValid();
  const reqEpoch = sessionEpoch;
  const reqSessionId = acpSessionId;
  const reqStale = () => closed || sessionEpoch !== reqEpoch || acpReset || acpSessionId !== reqSessionId;
  if (target.kind === "config") {
    if (force || !serverValid || target.value !== acpModelConfigCurrent) {
      const res = await acpRequest("session/set_config_option", { sessionId: reqSessionId, configId: acpModelConfigId, value: target.value }, 10_000);
      if (reqStale()) return false;
      if (Array.isArray(res?.configOptions) && res.configOptions.length > 0) adoptConfigOptions(res.configOptions);
      else acpModelConfigCurrent = target.value;
      // Devin resets thought_level to the newly selected model's default. Put the
      // user's abstract pick back (clamped to what this model advertises).
      if (!skipEffort) await pushAcpEffort(effortLevel, { force: true });
      if (reqStale()) return false;
      acpSessionModelsSynced = true;
      return true;
    }
    acpSessionModelsSynced = true;
    return false;
  }
  if (target.kind === "spec") {
    if (force || !serverValid || target.value !== acpSpecModelCurrent) {
      await acpRequest("session/set_model", { sessionId: reqSessionId, modelId: target.value }, 10_000);
      if (reqStale()) return false;
      acpSpecModelCurrent = target.value;
      if (!skipEffort) await pushAcpEffort(effortLevel, { force: true });
      if (reqStale()) return false;
      acpSessionModelsSynced = true;
      return true;
    }
    acpSessionModelsSynced = true;
    return false;
  }
  return false;
}

/** Best-effort model push during session negotiation: recovers cleanly if a stale restored model is rejected. */
async function pushRestoredAcpModelSafely() {
  try {
    await pushAcpModel();
  } catch (err) {
    const fallbackModel = currentAcpServerModel();
    if (!err?.acpTimeout && acpChild && acpSessionId && fallbackModel && isAcpServerModelValid()) {
      pendingInitialModel = undefined;
      currentModel = fallbackModel;
      syncAcpModelReasoning();
      syncAcpThinkingFromEngine();
      emitAcpConfigUpdate({ models: true, catalog: true });
      acpSessionModelsSynced = true;
      return;
    }
    throw err;
  }
}

/**
 * Compensating rollback when a `set_model` switched the remote engine's model
 * successfully but a follow-up effort step failed. Attempts to restore the
 * remote engine to `prevServerModelValue`, previous thinking level, and any
 * changed `model_config` entries (`speed`, etc.); reports honestly if any
 * restoration step fails so local state never lies about the engine's live state.
 */
async function compensateAcpModelRollback({
  prevModel,
  prevServerModelValue,
  prevThinkingLevel,
  prevThinkingLevelSet,
  prevAcpThinkingWanted,
  prevModelConfigs = [],
  stale,
}) {
  if (stale()) return { restored: false, stale: true };
  const compensationErrors = [];
  if (prevServerModelValue && acpChild && acpSessionId && !acpReset) {
    try {
      if (acpModelConfigId) {
        const res = await acpRequest("session/set_config_option", { sessionId: acpSessionId, configId: acpModelConfigId, value: prevServerModelValue }, 10_000);
        if (stale()) return { restored: false, stale: true };
        if (Array.isArray(res?.configOptions) && res.configOptions.length > 0) adoptConfigOptions(res.configOptions);
        else acpModelConfigCurrent = prevServerModelValue;
      } else if (acpSpecModels) {
        await acpRequest("session/set_model", { sessionId: acpSessionId, modelId: prevServerModelValue }, 10_000);
        if (stale()) return { restored: false, stale: true };
        acpSpecModelCurrent = prevServerModelValue;
      }
      const restoredServerValue = acpModelConfigId ? acpModelConfigCurrent : acpSpecModels ? acpSpecModelCurrent : undefined;
      if (restoredServerValue !== prevServerModelValue) {
        compensationErrors.push(`engine remained on ${currentAcpServerModel()?.id || restoredServerValue || "unknown"}`);
      } else {
        currentModel = prevModel;
        thinkingLevel = prevThinkingLevel;
        thinkingLevelSet = prevThinkingLevelSet;
        acpThinkingWanted = prevAcpThinkingWanted;
        try {
          await pushAcpEffort();
        } catch (effortError) {
          compensationErrors.push(`effort restore failed: ${effortError instanceof Error ? effortError.message : String(effortError)}`);
        }
        if (stale()) return { restored: false, stale: true };
        for (const prevCfg of prevModelConfigs) {
          const liveCfg = sessionModelConfigs.find((item) => item.id === prevCfg.id);
          if (!liveCfg || liveCfg.currentValue === prevCfg.currentValue) continue;
          try {
            await pushAcpModelConfig(prevCfg.id, prevCfg.currentValue);
          } catch (cfgError) {
            compensationErrors.push(`${prevCfg.id} restore failed: ${cfgError instanceof Error ? cfgError.message : String(cfgError)}`);
          }
          if (stale()) return { restored: false, stale: true };
        }
        syncAcpModelReasoning();
        syncAcpThinkingFromEngine();
        if (compensationErrors.length === 0) {
          return { restored: true, stale: false };
        }
      }
    } catch (modelError) {
      compensationErrors.push(modelError instanceof Error ? modelError.message : String(modelError));
    }
  } else {
    compensationErrors.push("ACP peer unavailable for rollback");
  }
  if (stale()) return { restored: false, stale: true };
  currentModel = currentAcpServerModel() || currentModel || prevModel;
  syncAcpModelReasoning();
  syncAcpThinkingFromEngine();
  thinkingLevelSet = false;
  acpThinkingWanted = thinkingLevel;
  return {
    restored: false,
    stale: false,
    liveModelId: currentModel?.id,
    compensationDetail: compensationErrors.join("; "),
  };
}

/** Maps a pipi thinking level onto the session's advertised `reasoning_effort` choices. */
function acpEffortValueFor(level) {
  const cfg = acpEffortConfig;
  if (!cfg) return undefined;
  if (cfg.values.includes(level)) return level;
  if (level === "off") {
    if (cfg.values.includes("none")) return "none";
    return cfg.hasProviderDefault ? "" : undefined;
  }
  const order = ["minimal", "low", "medium", "high", "xhigh", "max"];
  const wanted = order.indexOf(level);
  if (wanted < 0) return undefined;
  let best;
  for (const raw of cfg.values) {
    const canonical = acpCanonicalEffort(raw);
    const rank = order.indexOf(canonical);
    if (!raw || canonical === "off" || rank < 0) continue;
    const distance = Math.abs(rank - wanted);
    if (!best || distance < best.distance || (distance === best.distance && rank > best.rank)) best = { raw, rank, distance };
  }
  return best?.raw;
}

function acpEffortNeedsPush() {
  const cfg = acpEffortConfig;
  if (!acpSessionId || acpReset || !cfg) return false;
  const wanted = acpThinkingWanted ?? (thinkingLevelSet ? thinkingLevel : undefined);
  if (!wanted) return false;
  const value = acpEffortValueFor(wanted);
  return value !== undefined && value !== cfg.currentValue;
}

/** Syncs model & effort once when a late `config_option_update` lands while the session is idle. */
function maybeScheduleLateAcpConfigSync() {
  if (acpLateSyncInFlight || configChangeInFlight > 0 || !acpChild || !acpSessionId || acpReset || acpAttaching) return;
  if (acpEnsurePromise || acpRoundEpoch !== undefined || sessionChange) return;
  if (isStreaming || acpStream || acpWakeTurn || abortRequested) return;
  if (!acpModelNeedsPush() && !acpEffortNeedsPush()) return;
  const syncEpoch = sessionEpoch;
  const syncSessionId = acpSessionId;
  acpLateSyncInFlight = true;
  void (async () => {
    try {
      if (sessionEpoch !== syncEpoch || acpSessionId !== syncSessionId || acpReset || isStreaming || abortRequested) return;
      if (acpModelNeedsPush()) await pushAcpModel();
      if (sessionEpoch !== syncEpoch || acpSessionId !== syncSessionId || acpReset || isStreaming || abortRequested) return;
      if (acpEffortNeedsPush()) await pushAcpEffort();
    } catch {
      // Background sync is best-effort; the next turn's negotiation re-checks strictly.
    } finally {
      acpLateSyncInFlight = false;
    }
  })();
}

async function pushAcpEffort(preferredLevel = undefined, { force = false } = {}) {
  const cfg = acpEffortConfig;
  if (!acpSessionId || acpReset || !cfg) return;
  const wanted = preferredLevel ?? acpThinkingWanted ?? (thinkingLevelSet ? thinkingLevel : undefined);
  if (!wanted) return;
  const value = acpEffortValueFor(wanted);
  if (value === undefined) return;
  const reqEpoch = sessionEpoch;
  const reqSessionId = acpSessionId;
  if (force || value !== cfg.currentValue) {
    const res = await acpRequest("session/set_config_option", { sessionId: reqSessionId, configId: cfg.id, value }, 10_000);
    if (closed || sessionEpoch !== reqEpoch || acpReset || acpSessionId !== reqSessionId) return;
    if (res?.configOptions) adoptConfigOptions(res.configOptions);
    else cfg.currentValue = value;
  }
  syncAcpThinkingFromEngine();
}

/** Pushes one ACP `model_config` selector (speed/context/…), using the config's own wire type. */
async function pushAcpModelConfig(configId, value) {
  const cfg = sessionModelConfigs.find((item) => item.id === configId);
  if (!acpSessionId || acpReset || !cfg) throw new Error(`Model config not found: ${configId}`);
  const reqEpoch = sessionEpoch;
  const reqSessionId = acpSessionId;
  const params = { sessionId: reqSessionId, configId, value };
  if (cfg.type === "boolean") params.type = "boolean";
  const res = await acpRequest("session/set_config_option", params, 10_000);
  if (closed || sessionEpoch !== reqEpoch || acpReset || acpSessionId !== reqSessionId) return;
  if (res?.configOptions) adoptConfigOptions(res.configOptions);
}

// Closest ACP mode ids per pipi runtime mode, in preference order.
// `approval-required` has no ACP equivalent ("ask"/"plan" forbid edits rather
// than prompting): leave the engine's own mode and rely on pipi's permission
// interception for whatever the agent does request.
const ACP_MODE_PREFERENCE = {
  "full-access": ["bypass", "full-access", "yolo", "bypassPermissions", "bypass_permissions", "autopilot", "agent", "auto"],
  "auto-accept-edits": ["accept-edits", "acceptEdits", "accept_edits", "autoEdit", "auto-edit", "auto-accept-edits", "smart"],
  "approval-required": ["approval-required", "default", "prompt", "manual"],
};

async function pushAcpMode() {
  const modes = acpModes?.availableModes;
  if (!acpSessionId || acpReset || !Array.isArray(modes) || !modes.length) return;
  const hit = (ACP_MODE_PREFERENCE[runtimeMode] || []).map((wanted) => modes.find((m) => m.id === wanted)).find(Boolean);
  if (!hit || acpModes.currentModeId === hit.id) return;
  if (acpModeConfigId) {
    await acpRequest("session/set_config_option", { sessionId: acpSessionId, configId: acpModeConfigId, value: hit.id }, 10_000).catch(() => undefined);
  } else {
    await acpRequest("session/set_mode", { sessionId: acpSessionId, modeId: hit.id }, 10_000).catch(() => undefined);
  }
  acpModes.currentModeId = hit.id;
}

function showAcpDialog(requestId, dialog, resultOf) {
  const id = `acp_ui_${crypto.randomUUID()}`;
  pendingUiRequests.set(id, { requestId, resultOf });
  bumpAcpDeferred();
  emit({ type: "extension_ui_request", id, ...dialog });
}

function finishAcpDialog(id, answer, reply = true) {
  const pending = pendingUiRequests.get(id);
  if (!pending) return;
  pendingUiRequests.delete(id);
  if (reply) {
    const result = pending.resultOf(answer ?? { cancelled: true });
    if (typeof pending.reply === "function") pending.reply(result);
    else acpWrite({ jsonrpc: "2.0", id: pending.requestId, result });
  }
  // Other windows and later attachments must see the dismissal too.
  emit({ type: "extension_ui_request", id, method: "dismiss" });
  if (answer && acpDeferred && isAntigravityAcp()) acpDeferred.replyOpen = true;
  bumpAcpDeferred();
}

function cancelAcpDialogs(reply = true) {
  for (const id of pendingUiRequests.keys()) finishAcpDialog(id, undefined, reply);
}

function handleAcpElicitation(msg) {
  const params = msg.params;
  const fields = params?.mode === "form" && parseAcpForm(params.requestedSchema, { antigravity: isAntigravityAcp() });
  if (!fields || !acpSessionId || params.sessionId !== acpSessionId || params.requestId != null || typeof params.message !== "string") {
    acpWrite({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Expected a supported elicitation form for the current session" } });
    return;
  }
  if (abortRequested || acpReset || acpAttaching || sessionChange) {
    acpWrite({ jsonrpc: "2.0", id: msg.id, result: { action: "cancel" } });
    return;
  }
  acpExecutionEvidenceCount++;
  ensureAcpWakeTurn();
  showAcpDialog(msg.id, {
    method: "form",
    agent: config.customAgent?.name || AGENT_NAMES[agentId] || acpAgentInfo?.title || agentId,
    title: typeof params.requestedSchema.title === "string" ? params.requestedSchema.title.trim() : "",
    message: params.message,
    fields,
  }, (answer) => {
    if (answer.cancelled === true) return { action: "cancel" };
    if (answer.declined === true) return { action: "decline" };
    const content = formContent(fields, answer.answers);
    if (content === undefined) return { action: "cancel" };
    // The reply rides the elicitation response, off the wire: keep the person's
    // own bubble in history too, or a reopening client loses what they said.
    const said = formAnswerText(fields, answer.answers);
    if (said) insertTurnUser([{ type: "text", text: said }]);
    return { action: "accept", content };
  });
}

const acpPermissionResult = (choice) => ({ outcome: choice ? { outcome: "selected", optionId: choice.optionId } : { outcome: "cancelled" } });

/** Forwards ACP permissions and Antigravity's legacy fixed-choice questions. */
function handleAcpPermission(msg) {
  if (abortRequested || sessionChange || (msg.params?.sessionId && msg.params.sessionId !== acpSessionId)) {
    acpWrite({ jsonrpc: "2.0", id: msg.id, result: acpPermissionResult() });
    return;
  }
  acpExecutionEvidenceCount++;
  if (!acpAttaching && !acpStream && isAntigravityAcp()) ensureAcpWakeTurn();
  // Agents may send a partial `toolCall` — DeepSeek Harness only carries `toolCallId`,
  // so enrich from the `tool_call` update that preceded the request.
  const tc = msg.params?.toolCall || {};
  const known = tc.toolCallId !== undefined ? acpRecentTools.get(String(tc.toolCallId)) : undefined;
  const title = tc.title || known?.title;
  const rawInput = tc.rawInput !== undefined ? tc.rawInput : known?.rawInput;
  const toolKind = String(tc.kind || known?.kind || "").toLowerCase();
  const norm = normalizeToolName(title ?? "");
  const isEditOnly = ["edit", "write", "read", "search", "grep", "find", "ls"].includes(toolKind) || ["read", "write", "edit", "grep", "find", "ls"].includes(norm);
  const opts = Array.isArray(msg.params?.options) ? msg.params.options : [];
  const pick = (prefix) => opts.find((o) => o.kind === prefix) || opts.find((o) => o.kind?.startsWith(prefix));
  // Legacy agy sends answers as permission options, even in full-access mode.
  // Normalize into the same single-question `form` path so it shares the
  // stepped UI, one-tap selection, and persisted answer record.
  if (String(tc.toolCallId || "").startsWith("interaction_")) {
    // The question the agent is really asking rides in the tool call's input —
    // a bare "Run ask_question" title is a tool name, not something to read.
    const asked =
      [rawInput?.question, rawInput?.message, rawInput?.title, rawInput?.text, rawInput?.prompt]
        .find((v) => typeof v === "string" && v.trim())?.trim() ||
      (title && !/^(run |use |call )?(ask[_-]?(user|question)|question)/i.test(title.trim()) ? title : undefined) ||
      "Choose an option";
    const options = opts.map((o) => ({
      value: String(o.optionId),
      label: String(o.name || o.optionId),
      ...(typeof o.description === "string" && o.description.trim() ? { description: o.description.trim() } : {}),
    }));
    const field = { id: "answer", label: asked, required: true, kind: "choice", options };
    showAcpDialog(msg.id, {
      method: "form",
      agent: config.customAgent?.name || AGENT_NAMES[agentId] || acpAgentInfo?.title || agentId,
      title: "",
      message: "",
      fields: [field],
    }, (answer) => {
      if (answer?.cancelled === true || answer?.declined === true) return acpPermissionResult();
      const picked = typeof answer?.answers?.answer === "string" ? answer.answers.answer : typeof answer?.value === "string" ? answer.value : undefined;
      if (typeof picked !== "string") return acpPermissionResult();
      const chosen = opts.find((o) => String(o.optionId) === picked) || opts.find((o) => String(o.name || o.optionId) === picked);
      if (chosen) {
        const said = formAnswerText([field], { answer: String(chosen.optionId) });
        if (said) insertTurnUser([{ type: "text", text: said }]);
      }
      return acpPermissionResult(chosen);
    });
    return;
  }
  const allow = pick("allow_once") || pick("allow") || opts[0];
  if (runtimeMode === "full-access" || (runtimeMode === "auto-accept-edits" && isEditOnly)) {
    acpWrite({ jsonrpc: "2.0", id: msg.id, result: acpPermissionResult(allow ?? { optionId: "allow" }) });
    if (acpDeferred && isAntigravityAcp()) {
      acpDeferred.replyOpen = true;
      bumpAcpDeferred();
    }
    return;
  }
  const reject = pick("reject_once") || pick("reject");
  showAcpDialog(msg.id, {
    method: "confirm",
    title: title || "Allow external agent action?",
    message: detachSlice(JSON.stringify(rawInput ?? {}, null, 2), 0, 1200),
  }, ({ cancelled, confirmed }) => {
    if (cancelled) return acpPermissionResult();
    return acpPermissionResult(confirmed === true ? allow : reject);
  });
}

/**
 * Recognizes transient API retry banners that ACP agents (notably Antigravity)
 * emit inline as a standalone `agent_message_chunk`, e.g.:
 * `⚠ API error (attempt 1): request failed: Post "...": EOF`
 * so the bridge translates them into Pi's `auto_retry_start`/`auto_retry_end`
 * status events instead of polluting the transcript as permanent prose.
 */
const ACP_RETRY_NOTICE = /^⚠\uFE0F?\s*API error\s*\(attempt\s+(\d+)(?:\s*(?:\/|of)\s*(\d+))?\)\s*:\s*([\s\S]+)$/i;

function parseAcpRetryNotice(text) {
  if (typeof text !== "string" || !text.includes("⚠")) return undefined;
  const match = ACP_RETRY_NOTICE.exec(text.trim());
  if (!match) return undefined;
  const attempt = Number(match[1]);
  if (!Number.isFinite(attempt) || attempt < 1) return undefined;
  const maxAttempts = match[2] ? Number(match[2]) : 0;
  const errorMessage = match[3].replace(/\s+/g, " ").trim();
  if (!errorMessage) return undefined;
  return { attempt, maxAttempts: Number.isFinite(maxAttempts) && maxAttempts > 0 ? maxAttempts : 0, errorMessage };
}

const ACP_MODEL_EXECUTOR_ERROR = /(?:failed to construct executor|failed to resolve cascade config|unknown model key\b|is not recognized as a known model)/i;
const ACP_MODEL_EXECUTOR_FAILURE_MESSAGE = "当前模型未能正常执行，本次回复未成功生成。请检查网络连接，刷新模型列表后重试。";

function isAcpModelExecutorErrorText(text) {
  return ACP_MODEL_EXECUTOR_ERROR.test(String(text || ""));
}

const ACP_MODEL_EXECUTOR_BARE_START = /^(?:failed to construct executor|failed to resolve cascade config|unknown model key\b)/i;
const ACP_MODEL_EXECUTOR_PREFIX_STEMS = ["failed to construct executor", "failed to resolve cascade config", "unknown model key"];

function parseAcpExecutorNotice(text, { allowBare = true } = {}) {
  if (typeof text !== "string") return undefined;
  const trimmed = text.trim();
  const newline = trimmed.search(/\r?\n/);
  const controlLine = newline >= 0 ? trimmed.slice(0, newline) : trimmed;
  if (!controlLine || !isAcpModelExecutorErrorText(controlLine)) return undefined;
  if (trimmed.startsWith("⚠")) return trimmed;
  return allowBare && ACP_MODEL_EXECUTOR_BARE_START.test(trimmed) ? trimmed : undefined;
}

function isAcpExecutorPrefixText(text) {
  let compact = String(text || "").trimStart().toLowerCase();
  if (!compact) return false;
  const warning = /^⚠\uFE0F?\s*/u.exec(compact);
  if (warning) compact = compact.slice(warning[0].length);
  if (!compact) return Boolean(warning);
  return ACP_MODEL_EXECUTOR_PREFIX_STEMS.some((stem) => stem.startsWith(compact));
}

function acpExecutorNoticeTail(text) {
  const source = String(text || "").trimStart();
  const newline = /\r?\n/.exec(source);
  return newline ? source.slice(newline.index) : "";
}

function visibleAcpExecutorTail(text) {
  let rest = String(text || "");
  if (!rest) return "";
  if (!/^\r?\n/.test(rest)) {
    const newline = /\r?\n/.exec(rest);
    if (!newline) return "";
    rest = rest.slice(newline.index);
  }
  for (;;) {
    const next = rest.replace(/^\s*Error ID\s*:[^\n]*(?:\r?\n|$)/i, "");
    if (next === rest) return rest;
    rest = next;
  }
}

function acpModelExecutorFailureError() {
  return new Error(ACP_MODEL_EXECUTOR_FAILURE_MESSAGE);
}

function handleAcpUpdate(u, params = undefined) {
  const kind = u.sessionUpdate || u.type;
  // A peer can host several threads. Content from a retired thread must not
  // open a wake turn, mutate the active stream or reach its saved history.
  if (params?.sessionId && params.sessionId !== acpSessionId && (!acpReset || ACP_CONTENT_UPDATES.has(kind))) return;
  const textOf = (c) => (typeof c === "string" ? c : c?.text || "");
  // A resume/load replay (or late frame carrying `_meta.isReplay: true`) is
  // history arriving at attach, not live traffic: never open a wake turn or
  // mutate live deferred state.
  const isReplay = acpAttaching || params?._meta?.isReplay === true || u?._meta?.isReplay === true;
  if (!isReplay) acpLastEventAt = Date.now();
  const replaying = isReplay && ACP_CONTENT_UPDATES.has(kind);
  const qoderFrameId = u.toolCallId !== undefined ? String(u.toolCallId) : "";
  if (!replaying && isQoderAcp()) {
    if (kind === "tool_call") qoderNoteAgentTool(qoderFrameId, u);
    else if (kind === "tool_call_update") qoderNoteAgentToolUpdate(qoderFrameId, u);
  }
  const qoderSuppressedFrame =
    qoderWireContainment() &&
    (kind === "agent_message_chunk" || kind === "agent_thought_chunk" || ((kind === "tool_call" || kind === "tool_call_update") && qoderSuppressesToolFrame(qoderFrameId, u)));
  // A stray post-settle `tool_call_update` for `ask_question` (when agy fell back
  // to asking in chat and later marks the call failed/closed) is not an autonomous
  // wake reply — opening a wake turn for it would hold Pip running for 2 minutes.
  const isStrayAskQuestionUpdate =
    kind === "tool_call_update" &&
    !acpStream &&
    isAntigravityAcp() &&
    u.toolCallId !== undefined &&
    !acpBackgroundTools.has(String(u.toolCallId)) &&
    isAntigravityAskQuestion({ ...acpRecentTools.get(String(u.toolCallId)), ...u });
  // Content while no turn is open is the agent working on its own (agy wakes a
  // finished daemon/timer and streams it): open a wake turn for it.
  if (!replaying && !acpStream && !isStrayAskQuestionUpdate && !qoderSuppressedFrame && ACP_CONTENT_UPDATES.has(kind)) ensureAcpWakeTurn();
  if (kind === "user_message_chunk") {
    // agy echoes the prompt as it takes it: what came before the echo is a turn it ran while idle.
    if (!replaying) {
      clearAcpTrailingFlush();
      acpStream?.split();
    }
  } else if (kind === "agent_thought_chunk") {
    if (!replaying && !qoderSuppressedFrame) {
      clearAcpTrailingFlush();
      acpStream?.thinkDelta(textOf(u.content));
      if (acpDeferred) {
        acpDeferred.swarmWaiting = false;
        acpDeferred.replyOpen = true;
        bumpAcpDeferred();
      }
    }
  } else if (kind === "agent_message_chunk") {
    if (!replaying && !qoderSuppressedFrame) {
      clearAcpTrailingFlush();
      const contentList = Array.isArray(u.content) ? u.content : u.content ? [u.content] : [];
      let handledText = "";
      for (const item of contentList) {
        const text = typeof item === "string" ? item : typeof item?.text === "string" ? item.text : "";
        if (text) {
          handledText = appendMemoryBoundedText(handledText, text, 16 * 1024);
          const retry = parseAcpRetryNotice(text);
          if (retry) acpStream?.retry(retry.attempt, retry.maxAttempts, retry.errorMessage);
          else acpStream?.textDelta(text);
          continue;
        }
        const media = normalizeMediaBlock(item);
        const step = agyStepOutput(media);
        if (step) acpStream?.textDelta(media.text || agyReadStepOutput(step, media.uri));
        else if (media) acpStream?.mediaBlock?.(media);
      }
      if (acpDeferred) {
        const retry = handledText ? parseAcpRetryNotice(handledText) : undefined;
        if (!retry && (handledText.trim().length > 0 || contentList.some((c) => normalizeMediaBlock(c)))) acpDeferred.swarmWaiting = false;
        acpDeferred.replyOpen = true;
        bumpAcpDeferred();
      }
    }
  } else if (kind === "tool_call") {
    const id = String(u.toolCallId ?? `t_${Date.now()}`);
    if (isFinalToolStatus(u.status)) {
      acpRecentTools.delete(id);
    } else {
      rememberAcpRecentTool(id, {
        title: u.title || u.kind || "tool",
        kind: u.kind,
        rawName: u.name,
        isMcp: u._meta?.is_mcp_tool_call === true,
        rawInput: compactAcpRecentRawInput(u.rawInput),
      });
    }
    if (!replaying && !qoderSuppressedFrame) {
      clearAcpTrailingFlush();
      const toolLabel = canonicalPipiToolName(u.name) || canonicalPipiToolName(u.title) || acpInferenceToolName(u) || u.title || u.kind || "tool";
      acpStream?.toolStart(id, toolLabel, acpToolArgs(u), {
        kind: u.kind,
        title: u.title,
        rawName: u.name,
        isMcp: u._meta?.is_mcp_tool_call === true,
        rawInput: u.rawInput,
        startedAfterPromptSettled: Boolean(acpDeferred?.promptSettled),
      });
      if (isAntigravityAcp() && (isAntigravitySwarmWait(u) || isAntigravitySwarmTool(u))) {
        acpSwarmActive = true;
      }
      if (acpDeferred && isAntigravityAcp()) {
        if (isAntigravitySubagentLaunch(u)) {
          acpDeferred.subagentIds.add(id);
        }
        if (isAntigravitySwarmWait(u)) {
          acpDeferred.swarmWaitToolId = id;
          acpDeferred.swarmWaitDone = isFinalToolStatus(u.status);
          acpDeferred.swarmWaiting = u.status !== "failed";
        } else if (acpDeferred.swarmWaiting && (acpDeferred.promptSettled || acpDeferred.swarmWaitDone)) {
          acpDeferred.swarmWaiting = false;
        }
      }
      if (isFinalToolStatus(u.status)) {
        acpStream?.toolEnd(id, extractAcpToolResult(u.content, u.rawOutput), u.status === "failed", acpBackgroundTools.get(id));
        if (acpStream) acpBackgroundTools.delete(id);
      }
      if (acpDeferred) {
        acpDeferred.replyOpen = true;
        bumpAcpDeferred();
      }
    }
  } else if (kind === "tool_call_update") {
    const id = String(u.toolCallId);
    const known = u.toolCallId !== undefined ? acpRecentTools.get(id) : undefined;
    if (known && !isFinalToolStatus(u.status) && (u.title || u.kind !== undefined || u.name !== undefined || u.rawInput !== undefined)) {
      rememberAcpRecentTool(id, {
        title: u.title || known.title,
        kind: u.kind !== undefined ? u.kind : known.kind,
        rawName: u.name !== undefined ? u.name : known.rawName,
        isMcp: u._meta?.is_mcp_tool_call !== undefined ? u._meta.is_mcp_tool_call === true : known.isMcp,
        rawInput: u.rawInput !== undefined ? compactAcpRecentRawInput(u.rawInput) : known.rawInput,
      });
    }
    if (!replaying && !qoderSuppressedFrame) {
      clearAcpTrailingFlush();
      acpStream?.toolMeta?.(id, {
        ...(u.kind !== undefined ? { kind: u.kind } : {}),
        ...(u.title !== undefined ? { title: u.title } : {}),
        ...(u.name !== undefined ? { rawName: u.name } : {}),
        ...(u._meta?.is_mcp_tool_call !== undefined ? { isMcp: u._meta.is_mcp_tool_call === true } : {}),
        ...(u.rawInput !== undefined ? { rawInput: u.rawInput, args: acpToolArgs(u) } : {}),
      });
      const mergedTool = { ...known, ...u };
      if (isAntigravityAcp() && (isAntigravitySwarmWait(mergedTool) || isAntigravitySwarmTool(mergedTool))) {
        acpSwarmActive = true;
      }
      if (acpDeferred && isAntigravityAcp()) {
        if (isAntigravitySubagentLaunch(mergedTool)) {
          acpDeferred.subagentIds.add(id);
        }
        if (isAntigravitySwarmWait(mergedTool)) {
          const fresh = id !== acpDeferred.swarmWaitToolId;
          acpDeferred.swarmWaitToolId = id;
          if (fresh) {
            acpDeferred.swarmWaiting = u.status !== "failed";
            acpDeferred.swarmWaitDone = isFinalToolStatus(u.status);
          } else {
            if (isFinalToolStatus(u.status)) acpDeferred.swarmWaitDone = true;
            if (u.status === "failed") acpDeferred.swarmWaiting = false;
          }
        } else if (id === acpDeferred.swarmWaitToolId && isFinalToolStatus(u.status)) {
          acpDeferred.swarmWaitDone = true;
          if (u.status === "failed") acpDeferred.swarmWaiting = false;
        }
      }
      if (isFinalToolStatus(u.status)) {
        acpStream?.toolEnd(u.toolCallId, extractAcpToolResult(u.content, u.rawOutput), u.status === "failed", acpBackgroundTools.get(id));
        if (acpStream) acpBackgroundTools.delete(id);
      }
      if (acpDeferred) {
        // A completed background tool wakes the model; hold the reply open until
        // the model streams its response and closes it with `usage_update`.
        acpDeferred.replyOpen = true;
        bumpAcpDeferred();
      }
    }
    if (isFinalToolStatus(u.status)) {
      acpRecentTools.delete(id);
    }
  } else if (kind === "usage_update") {
    acpUsage = { used: Number(u.used ?? 0), size: Number(u.size ?? 0) };
    // The session's running cost: what it grew by since the last reading. A session
    // resumed with nothing to measure against only sets the mark for the next one.
    const usageThread = acpSessionId || acpLoadingSessionId;
    const known = usageBaseline?.thread === usageThread ? usageBaseline : undefined;
    const cost = acpCostPart(u.cost, known);
    if (cost) usageBaseline = { thread: usageThread, ...cost.total };
    if (isReplay) {
      // A replay's usage is history, not new spend: refresh the marks, record nothing.
      return;
    }
    acpStream?.usageSample(acpMetaSample(u._meta));
    if (cost) {
      // Between prompts there is no turn to put it on: it is the session's all the same.
      if (known && acpStream) acpStream.usage(cost.part);
      else if (known && !isBlank(cost.part)) recordUsageEntry(toUsage([cost.part]), "late");
    }
    if (acpDeferred && isAntigravityAcp()) {
      acpDeferred.sawUsageUpdate = true;
      acpDeferred.replyOpen = false;
      clearAcpTrailingFlush(acpDeferred);
      // Bump generation FIRST so scheduled flush/release timers capture the
      // post-usage_update generation instead of being invalidated immediately.
      bumpAcpDeferred();
      // When a reply finishes while background work is still running — even if
      // `agy` keeps `session/prompt` open (`!promptSettled`) — checkpoint the
      // trailing prose immediately so Super Agent / IM bubbles appear right away
      // instead of hiding behind `•••` until the next user message flushes them.
      if (acpDeferred.stream.hasTrailingText()) {
        if (hasAcpDeferredWork(acpDeferred)) {
          acpDeferred.stream.checkpoint({ keepOpenTools: true });
        } else if (!acpDeferred.promptSettled) {
          scheduleAcpTrailingFlush(acpDeferred);
        }
      }
      if (!acpDeferred.promptSettled) {
        scheduleAcpLongScheduleRelease(acpDeferred);
      }
    }
  } else if (kind === "notice") {
    if (!replaying) {
      const notice = u.notice && typeof u.notice === "object" ? u.notice : u;
      const message = typeof notice.message === "string" ? notice.message : typeof notice.text === "string" ? notice.text : typeof notice.content?.text === "string" ? notice.content.text : "";
      const title = typeof notice.title === "string" ? notice.title : "";
      const text = title && message && !message.startsWith(title) ? `${title}: ${message}` : message || title;
      if (text) acpStream?.textDelta(text);
      if (acpDeferred) {
        acpDeferred.replyOpen = true;
        bumpAcpDeferred();
      }
    }
  } else if (kind === "config_option_update") {
    const prevModelReady = acpModelsReady();
    const prevModel = currentModel;
    const hadInitial = Boolean(pendingInitialModel);
    adoptConfigOptions(u.configOptions);
    if (!prevModelReady && acpModelsReady()) reconcileRestoredAcpModel(prevModel, hadInitial);
    maybeScheduleLateAcpConfigSync();
  } else if (kind === "available_commands_update") {
    adoptCommands(u.availableCommands);
  } else if (kind === "current_mode_update" && acpModes) {
    acpModes.currentModeId = u.currentModeId;
  }
}

function spawnAcp(bin) {
  const preset = !config.customAgent ? BUILTIN_ACP_PRESETS[agentId] : undefined;
  const presetEnv = acpPresetEnv(preset);
  const child = spawnBinary(bin, resolveAcpArgs(bin), {
    cwd,
    env: agentRuntimeEnv(presetEnv),
    stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  guardStdin(child);
  reportChildProcess("started", child);
  let childExitReported = false;
  const markChildExited = () => {
    if (childExitReported) return;
    childExitReported = true;
    reportChildProcess("exited", child);
  };
  acpChild = child;
  activeChild = child;
  acpOutBuf = "";
  acpErrBuf = "";
  acpLastDropMessage = undefined;
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (c) => {
    const next = acpErrBuf + c;
    acpErrBuf = next.length > 6000 ? detachString(next.slice(-6000)) : next;
  });
  child.stdout.on("data", (chunk) => {
    if (acpChild !== child) return;
    acpLastOutAt = Date.now();
    const buf = acpOutBuf + chunk;
    let pos = 0;
    for (;;) {
      const nl = buf.indexOf("\n", pos);
      if (nl === -1) break;
      const line = buf.slice(pos, nl).replace(/\r$/, "");
      pos = nl + 1;
      if (line.trim()) {
        try {
          const msg = JSON.parse(line);
          if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
            const waiter = acpPending.get(msg.id);
            if (waiter) {
              acpPending.delete(msg.id);
              if (waiter.timer) clearTimeout(waiter.timer);
              if (msg.error) {
                const err = new Error(msg.error.message || "ACP error");
                err.acpCode = msg.error.code;
                waiter.reject(err);
              }
              else waiter.resolve(msg.result);
            }
          } else if (msg.method === "session/update" && msg.params?.update) {
            handleAcpUpdate(msg.params.update, msg.params);
          } else if (msg.method === "session/request_permission" && msg.id !== undefined) {
            handleAcpPermission(msg);
          } else if (msg.method === "elicitation/create" && msg.id !== undefined) {
            handleAcpElicitation(msg);
          } else if (msg.method === "$/cancel_request" && msg.id === undefined) {
            for (const [id, pending] of pendingUiRequests) {
              if (pending.requestId === msg.params?.requestId) finishAcpDialog(id);
            }
          } else if (msg.id !== undefined && typeof msg.method === "string") {
            // Reply to unsupported client-side methods so the agent can continue.
            acpWrite({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Method not implemented: ${msg.method}` } });
          }
        } catch {}
      }
    }
    acpOutBuf = detachRemainder(buf, pos);
  });
  const drop = (cause, signal) => {
    markChildExited();
    if (acpChild !== child) return;
    acpChild = undefined;
    acpAgentInfo = undefined;
    acpMcpHttp = false;
    acpSessionId = undefined;
    acpStream = undefined;
    acpWakeTurn = undefined;
    acpSpecModels = false;
    acpSpecModelValues = undefined;
    acpSpecModelCurrent = undefined;
    acpModelConfigId = undefined;
    acpModelValues = undefined;
    acpModelConfigCurrent = undefined;
    acpSessionModelsSynced = false;
    acpModelWaitAttempted = false;
    acpSessionExpectsModels = false;
    acpSessionPromptCount = 0;
    if (activeChild === child) activeChild = undefined;
    const detail = cause instanceof Error ? cause.message : signal ? `killed with ${signal}` : `code ${cause}`;
    const stderr = acpStderrTail();
    acpOutBuf = "";
    acpErrBuf = "";
    const message = `ACP agent exited (${detail})${stderr ? `:\n${stderr}` : ""}`;
    acpLastDropMessage = message;
    if (acpDeferred) {
      acpDeferred.peerDead = true;
      acpDeferred.peerDeadMessage = message;
      bumpAcpDeferred();
    }
    clearAcpBackground();
    for (const [, w] of acpPending) {
      if (w.timer) clearTimeout(w.timer);
      w.reject(new Error(message));
    }
    acpPending.clear();
    cancelAcpDialogs(false);
    wakeAcpModelReadyWaiters();
  };
  child.on("error", drop);
  child.on("close", drop);
  // `exit` is the dead-peer signal `close` withholds: under Antigravity's
  // --process-per-session the front can exit while a session worker inherits the
  // pipes — stdio never reaches EOF, but a dead front answers nothing.
  child.on("exit", drop);
}

let acpCatalogCooldownUntil = 0;
const ACP_DISCOVERY_WAIT_MS = agentId === "antigravity" ? 8000 : 3500;

function dropAcpPeer(reason = "ACP agent reset", { markTurnDead = true } = {}) {
  const child = acpChild;
  acpChild = undefined;
  acpAgentInfo = undefined;
  acpMcpHttp = false;
  acpSessionId = undefined;
  acpStream = undefined;
  acpWakeTurn = undefined;
  acpSpecModels = false;
  acpSpecModelValues = undefined;
  acpSpecModelCurrent = undefined;
  acpModelConfigId = undefined;
  acpModelValues = undefined;
  acpModelConfigCurrent = undefined;
  acpSessionModelsSynced = false;
  acpModelWaitAttempted = false;
  acpSessionExpectsModels = false;
  acpSessionPromptCount = 0;
  if (activeChild === child) activeChild = undefined;
  const stderr = acpStderrTail();
  acpOutBuf = "";
  acpErrBuf = "";
  const detail = stderr ? `${reason}:\n${stderr}` : reason;
  acpLastDropMessage = detail;
  if (markTurnDead && acpDeferred) {
    acpDeferred.peerDead = true;
    acpDeferred.peerDeadMessage = detail;
    bumpAcpDeferred();
  }
  clearAcpBackground();
  for (const [, w] of acpPending) {
    if (w.timer) clearTimeout(w.timer);
    w.reject(new Error(detail));
  }
  acpPending.clear();
  cancelAcpDialogs(false);
  wakeAcpModelReadyWaiters();
  if (child) killProcessTree(child, "SIGKILL");
}

/**
 * Guarantees a live ACP session: respawns the peer when dead (re-attaching the
 * persisted session via `session/load`), and negotiates a session whenever the
 * pipi session changed (`new_session`, `switch_session`, or a fresh spawn).
 * Concurrent callers share one negotiation — the model list and a first prompt
 * must never open two sessions on the same peer.
 */
function ensureAcp(bin, options = {}) {
  const skipInitialModelPush = options?.skipInitialModelPush === true;
  const requireExistingThread = typeof options?.requireExistingThread === "string" && options.requireExistingThread ? options.requireExistingThread : undefined;
  if (!acpEnsurePromise) {
    acpEnsurePromise = ensureAcpSession(bin, { skipInitialModelPush, requireExistingThread })
      .then((id) => {
        acpCatalogCooldownUntil = 0;
        return id;
      })
      .catch((err) => {
        acpCatalogCooldownUntil = Date.now() + 15_000;
        throw err;
      })
      .finally(() => {
        acpEnsurePromise = undefined;
      });
  }
  return acpEnsurePromise;
}

async function ensureAcpSession(bin, options = {}) {
  // A session change (`sessionEpoch`) mid-handshake does not wait for it: the
  // round in flight is left stale and negotiation runs again for the session
  // now open — a stale round's failure (its peer dropped) is not the caller's.
  for (;;) {
    if (closed) return undefined;
    while (sessionChange) await sessionChange;
    if (closed) return undefined;
    const epoch = sessionEpoch;
    acpRoundEpoch = epoch;
    try {
      const id = await negotiateAcpRound(bin, epoch, options);
      if (id !== undefined) return id;
    } catch (err) {
      if (sessionEpoch === epoch) throw err;
    } finally {
      acpRoundEpoch = undefined;
    }
  }
}

/** The pipi session epoch the ACP negotiation round in flight was started for. */
let acpRoundEpoch = undefined;

/** Single-flight ACP process spawn + `initialize` handshake (no `session/new` yet). */
let acpInitPromise = undefined;

function ensureAcpInitialized(bin) {
  if (acpChild && acpAgentInfo !== undefined) return Promise.resolve();
  if (!acpInitPromise) {
    acpInitPromise = (async () => {
      if (acpChild) return;
      spawnAcp(bin);
      let init;
      try {
        // Advertise the form capability under both ACP initialization names.
        // agy 1.5.15 negotiates v1 and reads `clientCapabilities`.
        const elicitation = { form: {} };
        const clientInfo = { name: "pipi", version: "0.1.0" };
        init = await acpRequest(
          "initialize",
          {
            protocolVersion: 2,
            capabilities: { elicitation },
            info: clientInfo,
            clientCapabilities: {
              fs: { readTextFile: false, writeTextFile: false },
              terminal: false,
              session: { notices: {}, configOptions: { boolean: {} } },
              elicitation,
              ...(agentId === "copilot" ? { _meta: { "github.com/copilot": { interactive: true } } } : {}),
            },
            clientInfo,
          },
          30_000,
        );
      } catch (err) {
        dropAcpPeer("ACP initialize failed");
        throw err;
      }
      acpLoadSession = !!init?.agentCapabilities?.loadSession;
      acpSessionCaps = init?.agentCapabilities?.sessionCapabilities || undefined;
      acpAgentInfo = init?.agentInfo || init?.info || {};
      acpAuthMethods = Array.isArray(init?.authMethods) ? init.authMethods : [];
      acpPromptImage = acpPromptImageFromInitialize(init);
      acpMcpHttp = acpMcpHttpFromInitialize(init);
      reconcileImageInputs();
      acpModes = undefined;
      acpModelConfigId = undefined;
      acpModelValues = undefined;
      acpModelConfigCurrent = undefined;
      acpModeConfigId = undefined;
      acpSpecModels = false;
      acpSpecModelValues = undefined;
      acpSpecModelCurrent = undefined;
      acpSessionModelsSynced = false;
      acpModelWaitAttempted = false;
      acpSessionExpectsModels = false;
      acpSessionPromptCount = 0;
      acpReset = true;
    })().finally(() => {
      acpInitPromise = undefined;
    });
  }
  return acpInitPromise;
}

/** AUTH_REQUIRED is a temporary negotiation state, not a missing session: authenticate once and retry the same RPC. */
async function acpRequestWithAuthRetry(method, params, timeoutMs) {
  try {
    return await acpRequest(method, params, timeoutMs);
  } catch (err) {
    if (!acpAuthMethods.length || !(err?.acpCode === -32000 || /auth/i.test(String(err?.message || "")))) throw err;
    const authParams = { methodId: acpAuthMethods[0].id };
    // Devin intentionally ignores its CLI credentials in ACP mode; a key the
    // user saved in pipi must be offered on the authenticate call itself.
    if (isDevinAcp()) {
      const envVar = config.customAgent?.envVar || BUILTIN_ENV_VARS[agentId];
      const key = envVar ? resolveAgentApiKey(agentId, envVar)?.key : undefined;
      if (key) authParams._meta = { api_key: key };
    }
    await acpRequest("authenticate", authParams, 60_000);
    return acpRequest(method, params, timeoutMs);
  }
}

/** One handshake for the session open at `epoch`; `undefined` when a session change made it stale. */
async function negotiateAcpRound(bin, epoch, options = {}) {
  const skipInitialModelPush = options?.skipInitialModelPush === true;
  const requireExistingThread = typeof options?.requireExistingThread === "string" && options.requireExistingThread ? options.requireExistingThread : undefined;
  if (!acpChild) {
    await ensureAcpInitialized(bin);
  } else if (acpInitPromise) {
    await acpInitPromise;
  }
  if (acpReset || !acpSessionId) {
    // Release the previous session on this peer when the agent supports it —
    // DeepSeek Harness keeps every session resident until `session/close`.
    // Antigravity is the exception: closing tears the session down server-side
    // (background tasks, resumability), and its sessions end with the process.
    const agy = /antigravity/i.test(String(acpAgentInfo?.name || ""));
    if (acpReset && acpSessionId && Boolean(acpSessionCaps?.close) && !agy) {
      await acpRequest("session/close", { sessionId: acpSessionId }, 5_000).catch(() => undefined);
      acpSessionId = undefined;
    }
    acpUsage = undefined;
    acpEffortConfig = undefined;
    sessionModelConfigs = [];
    acpModelValues = undefined;
    acpModelConfigCurrent = undefined;
    acpModelConfigId = undefined;
    acpModeConfigId = undefined;
    acpSpecModels = false;
    acpSpecModelValues = undefined;
    acpSpecModelCurrent = undefined;
    acpSessionModelsSynced = false;
    acpModelWaitAttempted = false;
    acpSessionExpectsModels = false;
    acpSessionPromptCount = 0;
    acpRecentTools.clear();
    resetQoderAcpState();
    clearAcpBackground();
    const mcpServers = acpMcpServers();
    const stale = () => sessionEpoch !== epoch;
    try {
      let sess;
      if (requireExistingThread) {
        if (nativeThreadId !== requireExistingThread) throw new Error("ACP native thread is unavailable for same-thread recovery");
        if (!Boolean(acpSessionCaps?.resume) && !acpLoadSession) throw new Error("ACP agent cannot resume the original thread");
      }
      if (nativeThreadId) {
        // ACP v1 `session/resume` (sessionCapabilities.resume) for DeepSeek Harness and
        // newer agents; the older `loadSession`/`session/load` draft for Devin & co.
        // A replayed conversation during attach is history, not live traffic.
        acpAttaching = true;
        acpLoadingSessionId = nativeThreadId;
        try {
          if (Boolean(acpSessionCaps?.resume)) {
            sess = await acpRequestWithAuthRetry("session/resume", { sessionId: nativeThreadId, cwd, mcpServers }, 30_000).catch(() => undefined);
          }
          // Several Pydantic ACP servers advertise `resume: null` but implement
          // the older load draft; a failed resume must degrade there, never to a blank session/new.
          if (!sess && acpLoadSession) {
            sess = await acpRequestWithAuthRetry("session/load", { sessionId: nativeThreadId, cwd, mcpServers }, 30_000).catch(() => undefined);
          }
        } finally {
          acpAttaching = false;
          acpLoadingSessionId = undefined;
        }
      }
      if (!sess && requireExistingThread && !stale()) throw new Error("ACP agent could not resume the original thread");
      let begun = false;
      if (!sess && !stale()) {
        const newParams = { cwd, mcpServers };
        // Antigravity 1.4.2–1.4.5 scatter a run-workflow skill file into the
        // workspace unless the tool is disabled up front.
        if (/antigravity/i.test(String(acpAgentInfo?.name || "")) && agyWritesRunWorkflowSkill(acpAgentInfo?.version)) {
          newParams._meta = { antigravity: { disabledTools: ["run_workflow"] } };
        }
        sess = await acpRequestWithAuthRetry("session/new", newParams, 30_000);
        begun = true;
      }
      if (requireExistingThread && sess?.sessionId && sess.sessionId !== requireExistingThread) throw new Error("ACP agent attached a different thread");
      if (stale()) {
        // Opened for the session the user left: keep its id only so the next round closes it.
        if (sess?.sessionId) acpSessionId = sess.sessionId;
        acpReset = true;
        return undefined;
      }
      acpSessionId = sess?.sessionId || nativeThreadId || sessionId;
      // A session begun here starts from nothing: its running cost is all this session's.
      if (begun) usageBaseline = { thread: acpSessionId, cost: 0 };
      const learnedNativeId = nativeThreadId !== acpSessionId;
      nativeThreadId = acpSessionId;
      acpReset = false;
      const restoredModel = currentModel;
      const hadInitialModel = Boolean(pendingInitialModel);
      adoptSessionInfo(sess);
      acpSessionExpectsModels = expectsAcpModelCatalog(sess, restoredModel);
      // Layer 1: when a model-capable peer returns from session/new|load|resume
      // before its async `config_option_update` finishes loading remote models,
      // wait event-driven (bounded) before binding model/effort and releasing prompt.
      if (!acpModelsReady() && acpSessionExpectsModels && !abortRequested && !stale()) {
        await waitForAcpModelsReady({ timeoutMs: ACP_MODEL_READY_WAIT_MS, epoch });
        if (stale()) return undefined;
        if (!acpChild) throw new Error(acpLastDropMessage || "ACP agent exited during session negotiation");
        if (!abortRequested) acpModelWaitAttempted = true;
      }
      if (!skipInitialModelPush) reconcileRestoredAcpModel(restoredModel, hadInitialModel);
      if (!begun && isAntigravityAcp()) {
        const swarm = agySwarmWorkerStatus(acpSessionId);
        if (swarm && swarm.activeWorkers > 0) {
          acpSwarmActive = true;
          syncBackgroundWatch();
        }
      }
      if (learnedNativeId && sessionFile) {
        await saveExternalSession().catch(() => undefined);
      }
      if (abortRequested) return acpSessionId;
      if (!skipInitialModelPush) {
        await pushRestoredAcpModelSafely();
        await Promise.all([pushAcpMode(), pushAcpEffort().catch(() => undefined)]);
      } else {
        await pushAcpMode();
      }
      if (stale()) return undefined;
    } catch (err) {
      // Do not retain a half-negotiated peer. A failed session/new or config
      // update used to leave acpChild alive with acpReset=true, so every
      // catalog read or next prompt retried the same broken handshake.
      dropAcpPeer("ACP session negotiation failed");
      throw err;
    }
  } else if (!abortRequested && sessionEpoch === epoch && acpSessionId) {
    // Re-check readiness/binding for an already-open session (e.g. a previous
    // negotiation was aborted during the model wait, or a late catalog arrived).
    const stale = () => sessionEpoch !== epoch;
    if (!acpModelsReady() && !acpModelWaitAttempted && (acpSessionExpectsModels || expectsAcpModelCatalog(undefined, currentModel))) {
      const restoredModel = currentModel;
      const hadInitialModel = Boolean(pendingInitialModel);
      await waitForAcpModelsReady({ timeoutMs: ACP_MODEL_READY_WAIT_MS, epoch });
      if (stale()) return undefined;
      if (!acpChild) throw new Error(acpLastDropMessage || "ACP agent exited during session negotiation");
      if (!abortRequested) acpModelWaitAttempted = true;
      if (!skipInitialModelPush) reconcileRestoredAcpModel(restoredModel, hadInitialModel);
    }
    if (!skipInitialModelPush && !abortRequested && !stale() && acpModelsReady() && (!acpSessionModelsSynced || acpModelNeedsPush())) {
      await pushRestoredAcpModelSafely();
      await Promise.all([pushAcpMode(), pushAcpEffort().catch(() => undefined)]);
    }
    if (stale()) return undefined;
  }
  return acpSessionId;
}

const ACP_STOP_REASONS = { end_turn: "stop", max_tokens: "length", cancelled: "aborted", refusal: "stop", max_turn_requests: "stop" };

// ── The prompt watchdog ──────────────────────────────────────────────────────
// `session/prompt` is the one request with no deadline: its notification stream
// is the turn's heartbeat, and a peer can keep the process and its pipes alive
// while the turn dies silently — an Antigravity session worker wedged
// mid-dispatch under `--process-per-session`, or a front whose stdin no longer
// reaches the worker. `close` never fires either while grandchildren hold the
// pipes. So silence past SILENCE_MS probes the peer on the same connection —
// any answer, even a JSON-RPC error, is life; a probe that times out means the
// request path is dead and the peer is dropped, ending the turn as an error
// instead of hanging forever. A peer that still answers but reports no turn
// progress for STALL_MS — no `session/update`, no move of the session's
// `updatedAt` or Antigravity's transcript step — is judged stalled the same
// way. A turn waiting on the user's own permission answer is never a wedge.
const ACP_TURN_SILENCE_MS = Number(process.env.PIPI_ACP_TURN_SILENCE_MS) || 90_000;
const ACP_TURN_PROBE_MS = Number(process.env.PIPI_ACP_TURN_PROBE_MS) || 20_000;
const ACP_TURN_STALL_MS = Number(process.env.PIPI_ACP_TURN_STALL_MS) || 20 * 60_000;

/** `session/list` as a liveness probe: any answer is life; only a timeout is a dead path. */
async function acpProbeAlive() {
  if (!acpChild) return false;
  try {
    await acpRequest("session/list", { cwd }, ACP_TURN_PROBE_MS);
  } catch (err) {
    return !err?.acpTimeout;
  }
  return true;
}

/** Awaits a `session/prompt`, dropping a peer that goes silent or stops making progress. */
async function acpPromptWatched(acpId, params, isSuperseded = () => false) {
  const prompt = acpRequest("session/prompt", params, 0);
  let markAt = undefined; // the session's `updatedAt` as session/list last reported it
  let markStep = undefined; // Antigravity's transcript step at the last look
  let markEvent = acpLastEventAt; // session traffic the turn has produced so far
  let quietSince = Date.now();
  for (;;) {
    let timer;
    const outcome = await Promise.race([
      prompt.then(() => "done", () => "done"),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve("waited"), ACP_TURN_SILENCE_MS);
        timer.unref?.();
        const prev = acpWakeSleepWake;
        const wake = () => {
          clearTimeout(timer);
          if (acpWakeSleepWake === wake) acpWakeSleepWake = prev;
          resolve("woken");
        };
        acpWakeSleepWake = wake;
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (outcome === "done" || abortRequested || isSuperseded()) return prompt;
    if (pendingUiRequests.size > 0) {
      quietSince = Date.now();
      continue;
    }
    if (Date.now() - acpLastOutAt < ACP_TURN_SILENCE_MS) continue;
    if (!(await acpProbeAlive())) {
      dropAcpPeer("ACP agent stopped responding mid-turn");
      return prompt;
    }
    if (abortRequested || isSuperseded()) return prompt;
    const at = await acpUpdatedAt(acpId, ACP_TURN_PROBE_MS);
    const step = agyTranscriptState(acpId)?.stepIndex;
    if (at !== markAt || step !== markStep || acpLastEventAt !== markEvent) {
      markAt = at;
      markStep = step;
      markEvent = acpLastEventAt;
      quietSince = Date.now();
      continue;
    }
    if (Date.now() - quietSince >= ACP_TURN_STALL_MS) {
      dropAcpPeer("ACP turn stalled — the agent answers but its session made no progress");
      return prompt;
    }
  }
}

/**
 * Pure structural check for Layer 3: blank or a single-line warning banner (`⚠ ...`).
 * Never matches engine-specific error prose or internal model codes.
 */
function isSingleLineWarningOrBlank(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return true;
  if (!trimmed.startsWith("⚠")) return false;
  return !trimmed.includes("\n");
}

function acpUsageHasTokens(usage) {
  if (!usage || typeof usage !== "object") return false;
  const total = Number(usage.totalTokens ?? 0);
  if (Number.isFinite(total) && total > 0) return true;
  const cost = Number(usage.cost);
  if (Number.isFinite(cost) && cost > 0) return true;
  for (const v of [
    usage.inputTokens,
    usage.outputTokens,
    usage.cachedReadTokens,
    usage.cachedWriteTokens,
    usage.thoughtTokens,
    usage.input,
    usage.output,
    usage.cacheRead,
    usage.cacheWrite,
  ]) {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) return true;
  }
  return false;
}

/**
 * Provisionally buffers at most a single-line `⚠` warning while an ACP prompt
 * starts, tracks whether the attempt produced execution evidence, and suppresses
 * control-plane executor failure banners.
 */
function makeAcpTurnGuard(stream) {
  const evidenceAtStart = acpExecutionEvidenceCount;
  let holding = true;
  let heldText = "";
  let executorFailure = "";
  let sawThought = false;
  let sawTool = false;
  let sawMedia = false;
  let sawRetry = false;
  let sawTokens = false;
  let streamedNonHeldText = "";
  let postExecutorText = "";
  let pendingControlText = "";

  const emitText = (text) => {
    if (!text) return;
    streamedNonHeldText += text;
    stream.textDelta(text);
  };
  const flushPendingControl = () => {
    if (!pendingControlText) return;
    const text = pendingControlText;
    pendingControlText = "";
    emitText(text);
  };
  const flushExecutorTail = () => {
    const visible = visibleAcpExecutorTail(postExecutorText);
    if (!visible.trim()) return;
    postExecutorText = "";
    streamedNonHeldText += visible;
    stream.textDelta(visible);
  };
  const flushHold = () => {
    if (holding) {
      holding = false;
      if (heldText) {
        const text = heldText;
        heldText = "";
        stream.textDelta(text);
      }
    }
    flushPendingControl();
    flushExecutorTail();
  };
  const recordExecutorError = (text, tail = "") => {
    if (!executorFailure) executorFailure = String(text || "");
    holding = false;
    heldText = "";
    pendingControlText = "";
    postExecutorText = tail;
  };
  const executionEvidence = () => sawTool || sawThought || sawMedia || sawRetry || sawTokens;
  const zeroWork = (promptUsage, allowHeldWarning = false) => {
    if (sawTool || sawThought || sawMedia || sawRetry || sawTokens) return false;
    if (acpUsageHasTokens(promptUsage)) return false;
    if (heldText.trim().length > 0 && !(allowHeldWarning && isSingleLineWarningOrBlank(heldText))) return false;
    if (visibleAcpExecutorTail(postExecutorText).trim().length > 0) return false;
    if (streamedNonHeldText.trim().length > 0 || stream.hasBlocks) return false;
    return acpExecutionEvidenceCount === evidenceAtStart;
  };

  return {
    flushHold,
    resetAttempt() {
      holding = true;
      heldText = "";
      executorFailure = "";
      sawThought = false;
      sawTool = false;
      sawMedia = false;
      sawRetry = false;
      sawTokens = false;
      streamedNonHeldText = "";
      postExecutorText = "";
      pendingControlText = "";
    },
    executorFailureText() {
      return executorFailure;
    },
    hasZeroWork(promptUsage) {
      return zeroWork(promptUsage);
    },
    isZeroWorkColdFailure(promptUsage, elapsedMs) {
      if (elapsedMs > ACP_COLD_FAIL_MAX_MS) return false;
      if (!zeroWork(promptUsage, true)) return false;
      return isSingleLineWarningOrBlank(heldText);
    },
    textDelta(delta) {
      if (!delta) return;
      if (executorFailure) {
        postExecutorText += delta;
        return;
      }
      if (holding && executionEvidence()) {
        pendingControlText = heldText;
        heldText = "";
        holding = false;
      }
      if (holding) {
        const next = heldText + delta;
        const nextWarning = next.indexOf("⚠", 1);
        if (nextWarning > 0 && next.slice(0, nextWarning).trim()) {
          const notice = parseAcpExecutorNotice(next.slice(nextWarning), { allowBare: false });
          if (notice) {
            const prior = next.slice(0, nextWarning);
            if (prior) emitText(prior);
            heldText = "";
            recordExecutorError(notice, acpExecutorNoticeTail(next.slice(nextWarning)));
            return;
          }
        }
        const direct = parseAcpExecutorNotice(next);
        if (direct) {
          heldText = "";
          recordExecutorError(direct, acpExecutorNoticeTail(next));
          return;
        }
        if (isSingleLineWarningOrBlank(next) || isAcpExecutorPrefixText(next)) {
          heldText = next;
          return;
        }
        holding = false;
        heldText = "";
        emitText(next);
        return;
      }
      if (pendingControlText || /^\s*⚠/u.test(delta)) {
        const next = pendingControlText + delta;
        const nextWarning = next.indexOf("⚠", 1);
        if (nextWarning > 0 && next.slice(0, nextWarning).trim()) {
          const notice = parseAcpExecutorNotice(next.slice(nextWarning), { allowBare: false });
          if (notice) {
            const prior = next.slice(0, nextWarning);
            if (prior) emitText(prior);
            recordExecutorError(notice, acpExecutorNoticeTail(next.slice(nextWarning)));
            return;
          }
        }
        const notice = parseAcpExecutorNotice(next, { allowBare: false });
        if (notice) {
          recordExecutorError(notice, acpExecutorNoticeTail(next));
          return;
        }
        if (isSingleLineWarningOrBlank(next) || isAcpExecutorPrefixText(next)) {
          pendingControlText = next;
          return;
        }
        pendingControlText = "";
        emitText(next);
        return;
      }
      emitText(delta);
    },
    thinkDelta(delta) {
      if (!delta) return;
      sawThought = true;
      flushHold();
      stream.thinkDelta(delta);
    },
    toolStart(id, rawName, args, meta) {
      sawTool = true;
      flushHold();
      stream.toolStart(id, rawName, args, meta);
    },
    toolMeta(id, patch) {
      sawTool = true;
      stream.toolMeta(id, patch);
    },
    toolUpdate(id, outputText) {
      sawTool = true;
      stream.toolUpdate(id, outputText);
    },
    toolEnd(id, output, isError, known) {
      sawTool = true;
      stream.toolEnd(id, output, isError, known);
    },
    mediaBlock(block) {
      sawMedia = true;
      flushHold();
      stream.mediaBlock(block);
    },
    retry(attempt, maxAttempts, errorMessage) {
      sawRetry = true;
      flushHold();
      stream.retry(attempt, maxAttempts, errorMessage);
    },
    usage(part) {
      if (acpUsageHasTokens(part)) sawTokens = true;
      stream.usage(part);
    },
    usageSample(sample) {
      if (acpUsageHasTokens(sample)) sawTokens = true;
      stream.usageSample(sample);
    },
    usageSummary(part) {
      if (acpUsageHasTokens(part)) sawTokens = true;
      stream.usageSummary(part);
    },
    split() {
      flushHold();
      stream.split();
    },
    hasTrailingText() {
      return stream.hasTrailingText();
    },
    checkpoint(opts) {
      flushHold();
      return stream.checkpoint(opts);
    },
    seen() {
      return stream.seen();
    },
    snapshotMessages() {
      return stream.snapshotMessages();
    },
    finish(stopReason, errorMessage, opts) {
      flushHold();
      return stream.finish(stopReason, errorMessage, opts);
    },
  };
}

/**
 * Bounded zero-work recovery probe: waits only when a late catalog can matter,
 * rebinds the exact original model/effort through the advertised protocol, and
 * never falls back to a different concrete model.
 */
async function tryAcpPreExecutionRecovery({
  turnEpoch,
  revBeforePrompt,
  readyBeforePrompt,
  syncedBeforePrompt,
  restoredModel,
  hadInitialModel,
  thinkingWanted,
  configRevision,
  configCompleted,
  forceRebind,
  waitForLateCatalog,
  bin,
  zeroWorkStill,
}) {
  const sameTurn = () =>
    !abortRequested &&
    sessionEpoch === turnEpoch &&
    acpConfigCommandRevision === configRevision &&
    acpConfigCommandCompleted === configCompleted;
  const live = () => sameTurn() && Boolean(acpChild) && Boolean(acpSessionId) && !acpReset;
  if (!live()) return false;
  if (!acpModelsReady() && !acpSessionExpectsModels && !expectsAcpModelCatalog(undefined, currentModel)) return false;
  const targetReady = () => acpModelsReady() && Boolean(resolveAcpOriginalModelTarget(restoredModel));
  let sawNewCatalog = acpModelCatalogRevision > revBeforePrompt || (!readyBeforePrompt && acpModelsReady());
  if (ACP_COLD_RETRY_WAIT_MS > 0 && (!targetReady() || (!sawNewCatalog && waitForLateCatalog))) {
    sawNewCatalog = await waitForAcpModelsReady({
      timeoutMs: ACP_COLD_RETRY_WAIT_MS,
      epoch: turnEpoch,
      minRevision: targetReady() ? revBeforePrompt : acpModelCatalogRevision,
    });
  }
  if (!live()) return false;
  if (!acpModelsReady() && !forceRebind) return false;
  if (sawNewCatalog) reconcileRestoredAcpModel(restoredModel, hadInitialModel);
  if (!forceRebind) {
    const needsBinding = !syncedBeforePrompt || !isAcpServerModelValid() || acpModelNeedsPush();
    if (!sawNewCatalog && !needsBinding) return false;
  }
  const bindOriginal = async () => {
    const target = resolveAcpOriginalModelTarget(restoredModel);
    if (!target) return false;
    const pushed = await enqueueConfigChange(async () => {
      if (!live()) return false;
      return pushAcpModel({ force: true, target, effortLevel: thinkingWanted });
    }).catch(() => false);
    if (!live()) return false;
    return Boolean(pushed && acpTargetBindingConfirmed(target) && acpOriginalEffortConfirmed(thinkingWanted));
  };
  const zeroWorkClean = () => typeof zeroWorkStill !== "function" || zeroWorkStill();
  if (acpModelsReady() && (await bindOriginal()) && zeroWorkClean()) return true;
  if (!forceRebind || typeof bin !== "string" || typeof zeroWorkStill !== "function" || !zeroWorkStill()) return false;
  const threadId = typeof nativeThreadId === "string" && nativeThreadId ? nativeThreadId : undefined;
  const reattachQuiescent = () => acpBackgroundTools.size === 0 && !acpSwarmActive && pendingUiRequests.size === 0;
  const canAttach =
    threadId &&
    acpSessionId === threadId &&
    (Boolean(acpSessionCaps?.resume) || acpLoadSession) &&
    reattachQuiescent() &&
    acpPending.size === 0 &&
    !acpEnsurePromise;
  if (!canAttach || !live()) return false;
  const promptCountBeforeReconnect = acpSessionPromptCount;
  dropAcpPeer("ACP executor recovery reconnect", { markTurnDead: false });
  let reattached;
  try {
    reattached = await ensureAcp(bin, { requireExistingThread: threadId, skipInitialModelPush: true });
  } catch {
    return false;
  }
  if (reattached !== threadId || acpSessionId !== threadId) return false;
  acpSessionPromptCount = Math.max(acpSessionPromptCount, promptCountBeforeReconnect);
  if (!sameTurn() || !zeroWorkStill() || !reattachQuiescent()) return false;
  return Boolean((await bindOriginal()) && zeroWorkClean());
}

// ACP (Agent Client Protocol) JSON-RPC 2.0 over stdio — one prompt per call on
// the persistent session; peer lifetime managed by ensureAcp/spawnAcp above.
async function runAcpTurn(bin, promptText, images = [], turnEpoch = sessionEpoch) {
  let acpId = await ensureAcp(bin);
  let effectiveImages = outboundImageBlocks(images);
  // `session/cancel` only applies to a prompt already in flight — one sent
  // after the cancel starts fresh, so a turn aborted during negotiation must
  // never reach session/prompt.
  if (sessionEpoch !== turnEpoch || abortRequested) {
    if (abortRequested && sessionEpoch === turnEpoch) {
      const stream = makeTurnStreamHelper(turnEpoch);
      stream.finish("aborted");
    }
    return;
  }
  const emitTurn = (record) => {
    if (sessionEpoch === turnEpoch) emit(record);
  };
  const stream = makeTurnStreamHelper(turnEpoch);
  const isColdFirstTurn = acpSessionPromptCount === 0;
  acpSessionPromptCount++;
  let preflightRetryDone = false;
  const restoredModelBeforePrompt = currentModel ? { ...currentModel } : currentModel;
  const thinkingWantedBeforePrompt = acpThinkingWanted ?? (thinkingLevelSet ? thinkingLevel : acpEffortConfig?.currentValue ? acpCanonicalEffort(acpEffortConfig.currentValue) : undefined);
  const configRevisionBeforePrompt = acpConfigCommandRevision;
  const configCompletedBeforePrompt = acpConfigCommandCompleted;
  const hadInitialModelBeforePrompt = Boolean(pendingInitialModel);
  const revBeforePrompt = acpModelCatalogRevision;
  const readyBeforePrompt = acpModelsReady();
  const syncedBeforePrompt = acpSessionModelsSynced && isAcpServerModelValid() && !acpModelNeedsPush();
  const turnGuard = makeAcpTurnGuard(stream);
  const activeStream = turnGuard;
  primeQoderAcpTranscript(acpId);
  const deferred = {
    epoch: turnEpoch,
    acpId,
    stream,
    promptSettled: false,
    replyOpen: false,
    sawUsageUpdate: false,
    swarmWaiting: false,
    swarmWaitToolId: undefined,
    swarmWaitDone: false,
    generation: 0,
    promptSeq: 0,
    subagentIds: new Set(),
    peerDead: false,
    peerDeadMessage: undefined,
    bump: undefined,
    onSteer: undefined,
    onRelease: undefined,
    trailingFlushTimer: undefined,
    releaseTimer: undefined,
  };
  acpDeferred = deferred;
  acpStream = activeStream;
  try {
    let res;
    let releasedSchedule = false;
    const watchPrompt = (params) => {
      const seq = ++deferred.promptSeq;
      return acpPromptWatched(acpId, params, () => deferred.promptSeq !== seq);
    };
    let currentPromptText = promptText;
    let currentPromptImages = effectiveImages;
    let currentPromptImageCount = effectiveImages.length;
    let promptStartedAt = Date.now();
    let currentPrompt = watchPrompt({ sessionId: acpId, prompt: [{ type: "text", text: promptText }, ...effectiveImages] });
    let steerWake;
    let steerPromise = new Promise((resolve) => {
      steerWake = resolve;
    });
    const notifySteer = () => {
      const wake = steerWake;
      steerPromise = new Promise((resolve) => {
        steerWake = resolve;
      });
      wake?.();
    };
    let releaseWake;
    let releasePromise = new Promise((resolve) => {
      releaseWake = resolve;
    });
    deferred.onRelease = () => {
      const wake = releaseWake;
      releasePromise = new Promise((resolve) => {
        releaseWake = resolve;
      });
      wake?.();
    };
    if (agySteersWithPrompt()) {
      deferred.onSteer = notifySteer;
    }
    const retrySamePrompt = () => {
      if (preflightRetryDone || abortRequested || sessionEpoch !== turnEpoch || !acpChild || acpReset || queuedSteering.length > 0) return false;
      preflightRetryDone = true;
      turnGuard.resetAttempt();
      acpStream = activeStream;
      deferred.replyOpen = false;
      deferred.sawUsageUpdate = false;
      clearAcpScheduleRelease(deferred);
      promptStartedAt = Date.now();
      currentPrompt = watchPrompt({ sessionId: acpId, prompt: [{ type: "text", text: currentPromptText }, ...currentPromptImages] });
      return true;
    };
    const tryRecovery = async ({ promptUsage, elapsedMs = 0, coldStructural = false, forceRebind = false }) => {
      if (preflightRetryDone || abortRequested || sessionEpoch !== turnEpoch || !acpChild) return false;
      const zeroWorkNow = () => (coldStructural ? turnGuard.isZeroWorkColdFailure(promptUsage, elapsedMs) : turnGuard.hasZeroWork(promptUsage));
      if (!zeroWorkNow()) return false;
      const recovered = await tryAcpPreExecutionRecovery({
        turnEpoch,
        revBeforePrompt,
        readyBeforePrompt,
        syncedBeforePrompt,
        restoredModel: restoredModelBeforePrompt,
        hadInitialModel: hadInitialModelBeforePrompt,
        thinkingWanted: thinkingWantedBeforePrompt,
        configRevision: configRevisionBeforePrompt,
        configCompleted: configCompletedBeforePrompt,
        forceRebind,
        waitForLateCatalog: coldStructural,
        bin,
        zeroWorkStill: zeroWorkNow,
      });
      if (recovered && acpSessionId) {
        acpId = acpSessionId;
        deferred.acpId = acpSessionId;
      }
      return recovered;
    };
    for (;;) {
      const step = await Promise.race([
        currentPrompt.then(
          (result) => ({ kind: "done", result }),
          (err) => ({ kind: "err", err }),
        ),
        steerPromise.then(() => ({ kind: "steer" })),
        releasePromise.then(() => ({ kind: "released" })),
      ]);
      if (step.kind === "released") {
        if (
          abortRequested ||
          steerInterrupt ||
          sessionEpoch !== turnEpoch ||
          !acpChild ||
          deferred.replyOpen ||
          !deferred.sawUsageUpdate ||
          queuedSteering.length > 0 ||
          hasAcpDeferredWork(deferred) ||
          !hasLongOrRecurringAgySchedule(deferred) ||
          turnGuard.executorFailureText()
        ) {
          continue;
        }
        // Antigravity >= 1.5.26 holds `session/prompt` open while non-daemon
        // `schedule` jobs wait. Once the reply ends with `usage_update` and no
        // blocking work remains, detach the prompt watcher without cancelling
        // the job so replies settle immediately instead of hitting ACP_TURN_STALL_MS.
        turnGuard.flushHold();
        const detachedPrompt = currentPrompt;
        deferred.promptSeq += 1;
        acpWakeSleepWake?.();
        void detachedPrompt.then(() => undefined, () => undefined);
        res = { stopReason: "end_turn" };
        releasedSchedule = true;
        break;
      }
      if (step.kind === "steer") {
        if (abortRequested || sessionEpoch !== turnEpoch || !acpChild || pendingUiRequests.size > 0) continue;
        const nextSteer = dequeueNextTurn();
        if (!nextSteer) continue;
        turnGuard.flushHold();
        preflightRetryDone = true;
        emitTurn({
          type: "queue_update",
          steering: queuedSteering.map((q) => q.text),
          followUp: queuedFollowUp.map((q) => q.text),
        });
        const supersededPrompt = currentPrompt;
        void supersededPrompt.then(
          (r) => {
            if (sessionEpoch === turnEpoch) stream.usageSummary(acpPromptPart(r?.usage));
          },
          () => undefined,
        );
        if (sessionEpoch === turnEpoch) insertTurnUser([{ type: "text", text: nextSteer.text }, ...nextSteer.images]);
        deferred.swarmWaiting = false;
        deferred.swarmWaitToolId = undefined;
        deferred.swarmWaitDone = false;
        deferred.replyOpen = true;
        deferred.sawUsageUpdate = false;
        clearAcpScheduleRelease(deferred);
        const steerImages = outboundImageBlocks(nextSteer.images);
        currentPromptText = nextSteer.text;
        currentPromptImages = steerImages;
        currentPromptImageCount = steerImages.length;
        promptStartedAt = Date.now();
        currentPrompt = watchPrompt({ sessionId: acpId, prompt: [{ type: "text", text: nextSteer.text }, ...steerImages] });
        continue;
      }
      if (step.kind === "err") {
        // Some engines only reveal a text-only model by rejecting the prompt.
        // Retry the same user turn without image blocks; the daemon's message
        // text already carries the authoritative local paths, so no context dies.
        if (currentPromptImageCount > 0 && isImageUnsupportedError(step.err)) {
          turnGuard.flushHold();
          preflightRetryDone = true;
          currentPromptImages = [];
          currentPromptImageCount = 0;
          promptStartedAt = Date.now();
          currentPrompt = watchPrompt({ sessionId: acpId, prompt: [{ type: "text", text: currentPromptText }] });
          continue;
        }
        const errorText = step.err instanceof Error ? step.err.message : String(step.err || "");
        if (!abortRequested && isAcpModelExecutorErrorText(errorText)) {
          const recovered = await tryRecovery({ forceRebind: true });
          if (recovered && retrySamePrompt()) continue;
          throw acpModelExecutorFailureError();
        }
        if (!abortRequested && isColdFirstTurn && turnGuard.isZeroWorkColdFailure(undefined, Date.now() - promptStartedAt)) {
          const recovered = await tryRecovery({
            elapsedMs: Date.now() - promptStartedAt,
            coldStructural: true,
          });
          if (recovered && retrySamePrompt()) continue;
        }
        turnGuard.flushHold();
        throw step.err;
      }
      const attemptStop = abortRequested ? "aborted" : ACP_STOP_REASONS[step.result?.stopReason] || "stop";
      if (!abortRequested && turnGuard.executorFailureText()) {
        const recovered = await tryRecovery({ promptUsage: step.result?.usage, forceRebind: true });
        if (recovered && retrySamePrompt()) continue;
        throw acpModelExecutorFailureError();
      }
      if (!abortRequested && attemptStop === "stop" && isColdFirstTurn && turnGuard.isZeroWorkColdFailure(step.result?.usage, Date.now() - promptStartedAt)) {
        const recovered = await tryRecovery({
          promptUsage: step.result?.usage,
          elapsedMs: Date.now() - promptStartedAt,
          coldStructural: true,
        });
        if (recovered && retrySamePrompt()) continue;
      }
      turnGuard.flushHold();
      res = step.result;
      break;
    }
    clearAcpTrailingFlush(deferred);
    clearAcpScheduleRelease(deferred);
    deferred.onSteer = undefined;
    deferred.onRelease = undefined;
    const stopReason = abortRequested ? "aborted" : ACP_STOP_REASONS[res?.stopReason] || "stop";
    if (!releasedSchedule) stream.usageSummary(acpPromptPart(res?.usage));

    // Antigravity and Qoder can return `end_turn` while background commands,
    // detached subagents, or unread wakes are still pending. Hold the turn open
    // until they finish and their follow-up replies settle.
    const agy = isAntigravityAcp();
    if (!releasedSchedule && !abortRequested && stopReason === "stop" && (agy || pendingUiRequests.size > 0 || qoderWireContainment())) {
      deferred.promptSettled = true;
      const deferredWork = hasAcpDeferredWork(deferred);
      const pendingReply = agy && !deferredWork && agyHasPendingReply(acpId);
      if (deferredWork || pendingReply) {
        if (stream.hasTrailingText()) {
          stream.checkpoint({ keepOpenTools: true, startNextTurn: true });
        }
        if (pendingReply) deferred.replyOpen = true;
        syncBackgroundWatch();
        await waitAcpDeferred(deferred);
      }
    }

    const wasSteer = steerInterrupt;
    const aborted = abortRequested && !wasSteer;
    const finalStop = aborted ? "aborted" : stopReason;
    // When agy falls back to asking in chat, `Run ask_question` stays `pending`
    // across `end_turn` — it is waiting on the user's next message, not a running
    // background job. Close it cleanly so it never leaks into `acpBackgroundTools`
    // or pins `pipi_background_watch` active.
    if (!aborted && finalStop === "stop" && agy) {
      for (const [id, info] of stream.seen().open) {
        if (isAntigravityAskQuestion(info)) stream.toolEnd(id, "", false);
      }
    }
    // Calls still open at the answer (daemons, or commands surviving a steer)
    // stay tracked so a later wake or turn can finish them by id.
    const keepOpenTools = !aborted && stream.seen().open.length > 0;
    if (keepOpenTools) for (const [id, info] of stream.seen().open) acpBackgroundTools.set(String(id), info);
    stream.finish(finalStop, undefined, { keepOpenTools });
    if (aborted) clearAcpBackground();
    syncBackgroundWatch();
  } catch (err) {
    turnGuard.flushHold();
    const aborted = abortRequested && !steerInterrupt;
    if (pendingUiRequests.size > 0 && !abortRequested) acpNotify("session/cancel", { sessionId: acpId });
    clearAcpBackground();
    stream.finish(aborted ? "aborted" : "error", !aborted ? (err instanceof Error ? err.message : String(err)) || acpStderrTail() : undefined);
  } finally {
    clearAcpTrailingFlush(deferred);
    clearAcpScheduleRelease(deferred);
    cancelAcpDialogs();
    if (acpDeferred === deferred) acpDeferred = undefined;
    if (acpStream === activeStream || acpStream === stream) acpStream = undefined;
    syncBackgroundWatch();
  }
}

// ── RPC Command Loop (stdin → stdout) ───────────────────────────────────────

/**
 * ACP agents advertise their models/thinking levels only during session
 * negotiation, which used to happen on the first prompt — leaving the picker
 * on the pre-connect "Default" placeholder until then. Listing a catalog is a
 * read: negotiate the session now (the promise guard dedupes racing callers),
 * but bound how long read-only queries block so slow/offline servers never
 * freeze waking or opening a session; if negotiation finishes later in the
 * background, `models_changed` updates the client live.
 */
async function discoverAcpCatalog() {
  // A stale id (acpReset after new/switch/clone) is not a negotiated session:
  // reading the catalog re-negotiates now so pickers and restored choices
  // reflect the fresh session, not the one being replaced.
  if (driver !== "acp" || (acpSessionId && !acpReset)) return;
  if (!acpEnsurePromise && Date.now() < acpCatalogCooldownUntil) return;
  const bin = resolveDriverBinary();
  if (!bin) return;
  const negotiation = ensureAcp(bin).catch(() => undefined);
  // When real models were already seeded from the daemon's shared cache, let
  // session negotiation finish in the background instead of blocking the picker:
  // live `models_changed` updates if anything changed, and any prompt awaits it.
  if (catalogSeededFromCache && !acpSessionId) return;
  let timer;
  await Promise.race([
    negotiation,
    new Promise((resolve) => {
      timer = setTimeout(resolve, ACP_DISCOVERY_WAIT_MS);
      timer.unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);
}

/**
 * Reads the engine's real catalog for whichever driver is active: ACP session
 * negotiation, or Claude's initialize probe. Reads block at most
 * ACP_DISCOVERY_WAIT_MS; a late answer still lands via `models_changed`.
 */
async function discoverCatalog() {
  if (driver === "claude" || driver === "codex") {
    const probe = driver === "claude" ? ensureClaudeCatalog() : ensureCodexCatalog();
    if (catalogSeededFromCache) return;
    let timer;
    await Promise.race([
      probe,
      new Promise((resolve) => {
        timer = setTimeout(resolve, ACP_DISCOVERY_WAIT_MS);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
    return;
  }
  await discoverAcpCatalog();
}

/** A session change under way: the next ACP negotiation round waits for its state. */
let sessionChange = undefined;

/**
 * Runs a session-changing command without waiting on the engine: any active
 * turn settles first while `sessionEpoch` still matches so its aborted record
 * flushes to disk and emits `agent_settled`, a handshake in flight is left
 * stale (`ensureAcpSession` runs it again for the new session), and one still
 * stalled after a brief window has its peer dropped in the background.
 */
async function changeSession(apply) {
  const prev = sessionChange;
  let done;
  const mine = new Promise((resolve) => {
    done = resolve;
  });
  sessionChange = mine;
  try {
    if (prev) await prev;
    if (queuedSteering.length > 0 || queuedFollowUp.length > 0) {
      queuedSteering = [];
      queuedFollowUp = [];
      emit({ type: "queue_update", steering: [], followUp: [] });
    }
    steerInterrupt = false;
    if (turnPromise) {
      await settleActiveTurn(2500);
    }
    if (acpWakeTurn || acpBackgroundTools.size > 0) {
      acpWakeTurn = undefined;
      clearAcpBackground();
      if (messagesDirty && sessionFile) {
        await saveExternalSession().catch(() => undefined);
      }
    }
    // A coalesced save still waiting on its trailing window belongs to the
    // session being left: land it before the epoch and `messages` change.
    if (saveSoonTimer) await saveExternalSession().catch(() => undefined);
    else cancelSaveSoon();
    // A save already queued or in flight is part of the old session too; the
    // switch must not replace its messages (or its file) mid-write.
    await saveChain.catch(() => undefined);
    sessionEpoch++;
    wakeAcpModelReadyWaiters();
    const changedAt = sessionEpoch;
    acpReset = true;
    codexThreadId = undefined;
    codexThreadServiceTier = undefined;
    if (acpRoundEpoch !== undefined) {
      const timer = setTimeout(() => {
        if (acpRoundEpoch !== undefined && acpRoundEpoch < changedAt) dropAcpPeer("ACP negotiation cancelled for session change");
      }, 1500);
      timer.unref?.();
    }
    acpCatalogCooldownUntil = 0;
    isStreaming = false;
    abortRequested = false;
    await apply();
    acpReset = true;
  } finally {
    if (sessionChange === mine) sessionChange = undefined;
    done();
  }
}

function memoryTailMeta(result, tailLength, skipped = droppedHeadCount) {
  return {
    ...result,
    startIndex: (result.startIndex || 0) + skipped,
    truncatedHead: skipped > 0 || result.truncatedHead === true,
    totalMessages: tailLength + skipped,
  };
}

async function logicalMessagesSnapshot() {
  const tail = liveTurnStream?.snapshotMessages() ?? messages;
  if (!droppedHeadCount) return tail;
  const head = await readPersistedMessageHead(sessionFile, droppedHeadCount, { trim: true });
  return [...head, ...tail];
}

async function handleCommand(cmd) {
  switch (cmd.type) {
    case "get_state": {
      if (sessionChange) await sessionChange.catch(() => undefined);
      return {
        model: currentModel,
        thinkingLevel,
        isStreaming,
        isCompacting: false,
        steeringMode,
        followUpMode,
        sessionFile,
        sessionId,
        sessionName,
        autoCompactionEnabled,
        messageCount: totalMessageCount(),
        pendingMessageCount: queuedSteering.length + queuedFollowUp.length,
        modelConfigs: sessionModelConfigs,
        ...(driver === "acp" ? { promptCapabilities: { image: acpPromptImage === true } } : {}),
      };
    }
    case "flush":
      // The daemon/UI is about to read the transcript: land the coalesced tail now.
      await saveExternalSession().catch(() => undefined);
      return { file: sessionFile, bytes: flushed?.bytes ?? 0 };
    case "get_available_models":
      if (cmd.verified && (driver === "codex" || driver === "claude")) {
        await (driver === "codex" ? ensureCodexCatalog(true) : ensureClaudeCatalog(true));
        return { models: reportedModels };
      }
      if (cmd.verified && driver === "acp") {
        const bin = resolveDriverBinary();
        if (!bin) throw new Error("ACP agent binary not found");
        await ensureAcp(bin);
        return { models: acpModelCatalogRevision ? availableModels : [] };
      }
      await discoverCatalog();
      return { models: availableModels };
    case "get_available_thinking_levels":
      await discoverCatalog();
      if (driver === "acp") {
        const efforts = acpEffortLevels();
        if (efforts.length) return { levels: efforts };
        if (Array.isArray(cachedThinkingLevels) && cachedThinkingLevels.length) return { levels: cachedThinkingLevels };
        return { levels: ["off"] };
      }
      if ((driver === "claude" || driver === "codex") && currentModel?.reasoning) {
        const fallback = driver === "codex" ? ["low", "medium", "high", "xhigh"] : ["low", "medium", "high"];
        const efforts = Array.isArray(currentModel.effortLevels) && currentModel.effortLevels.length ? currentModel.effortLevels : fallback;
        const hasZero = efforts.includes("off") || efforts.includes("none");
        return { levels: hasZero ? [...new Set(efforts)] : [...new Set(["off", ...efforts])] };
      }
      if (driver === "codex" && Array.isArray(cachedThinkingLevels) && cachedThinkingLevels.length) {
        return { levels: cachedThinkingLevels };
      }
      return { levels: currentModel?.reasoning ? ["off", "low", "medium", "high"] : ["off"] };
    case "prewarm": {
      const choice = cmd.initialChoice;
      if (choice?.model && typeof choice.model.id === "string" && choice.model.id) {
        pendingInitialModel = { provider: String(choice.model.provider || ""), id: String(choice.model.id) };
        const matched = takeInitialModel(availableModels);
        if (matched) {
          currentModel = matched;
        }
      }
      if (typeof choice?.thinkingLevel === "string" && choice.thinkingLevel) {
        thinkingLevel = choice.thinkingLevel;
        thinkingLevelSet = true;
        acpThinkingWanted = choice.thinkingLevel;
      }
      const prewarmServiceTier = initialCodexServiceTier(choice?.modelConfigs);
      if (prewarmServiceTier !== undefined) {
        codexServiceTier = prewarmServiceTier;
        syncCodexModelConfigs();
      }
      if (driver === "claude") {
        await ensureClaudeCatalog();
        return { ready: true, modelsCount: availableModels.length };
      }
      if (driver === "codex") {
        await ensureCodexCatalog();
        return { ready: Boolean(codexClient?.initialized) || availableModels.length > 0, modelsCount: availableModels.length };
      }
      if (driver === "acp") {
        const bin = resolveDriverBinary();
        if (!bin) return { ready: false, modelsCount: availableModels.length };
        if (cmd.mode === "init") {
          await ensureAcpInitialized(bin).catch(() => undefined);
          return { ready: Boolean(acpChild), modelsCount: availableModels.length };
        }
        await ensureAcp(bin).catch(() => undefined);
        // If session was already negotiated before `prewarm` carried updated choices, push them now.
        if (acpSessionId && !acpReset) {
          await pushAcpModel();
          await Promise.all([pushAcpMode(), pushAcpEffort()]);
        }
        return { ready: Boolean(acpSessionId), modelsCount: availableModels.length };
      }
      return { ready: true, modelsCount: availableModels.length };
    }
    case "get_messages": {
      if (sessionChange) await sessionChange.catch(() => undefined);
      const tail = liveTurnStream?.snapshotMessages() ?? messages;
      if (cmd.tailTurns !== undefined) {
        if (!droppedHeadCount) return tailMessagesByTurns(tail, cmd.tailTurns);
        const local = tailMessagesByTurnsCovered(tail, cmd.tailTurns);
        const startsOnBoundary = local.startIndex > 0 || (tail.length > 0 && isCanonicalTurnBoundary(tail, 0));
        if (local.covered && startsOnBoundary) return memoryTailMeta(local, tail.length);
        const file = sessionFile;
        const count = droppedHeadCount;
        const from = flushed?.tailStart;
        if (from?.index > 0 && from.index < count && cmd.tailTurns <= DEFAULT_TAIL_TURNS && !tail.some(isAssistantTurnStart)) {
          const head = await readPersistedMessageHead(file, count - from.index, { trim: true, from });
          if (head.length === count - from.index) {
            const suffix = head.concat(tail);
            return memoryTailMeta(tailMessagesByTurns(suffix, cmd.tailTurns), suffix.length, from.index);
          }
        }
        const head = await readPersistedMessageHead(file, count, { trim: true });
        return tailMessagesByTurns(head.concat(tail), cmd.tailTurns);
      }
      if (cmd.tailMessages === undefined) return { messages: await logicalMessagesSnapshot() };
      const local = tailMessagesAtTurnBoundary(tail, cmd.tailMessages);
      if (!droppedHeadCount) return local;
      const requested = Math.max(1, Math.floor(cmd.tailMessages));
      const localStart = tail.length - local.messages.length;
      const startsOnBoundary = localStart > 0 || (tail.length > 0 && isCanonicalTurnBoundary(tail, 0));
      if (requested < tail.length && startsOnBoundary) {
        return memoryTailMeta({ ...local, startIndex: tail.length - local.messages.length }, tail.length);
      }
      return tailMessagesAtTurnBoundary(await logicalMessagesSnapshot(), cmd.tailMessages);
    }
    case "get_commands":
      return { commands: agentCommands };
    case "get_session_stats": {
      if (sessionChange) await sessionChange.catch(() => undefined);
      // What is in context is what the engine said the last request held — never
      // the session's running total, which only grows. An engine that says
      // neither (Codex) gets no figure rather than a wrong one.
      const used = acpUsage ? acpUsage.used : contextTokens ?? null;
      // The window is only what the engine reported (`usage_update.size`, a Claude
      // `result.modelUsage` window) or advertised per model — never assumed. No
      // percent without it.
      const win = acpUsage?.size || contextWindow || currentModel?.contextWindow || null;
      const total = tokensOf(sessionUsage);
      return {
        sessionFile,
        sessionId,
        userMessages: messageCounts.userMessages,
        assistantMessages: messageCounts.assistantMessages,
        toolCalls: messageCounts.toolCalls,
        toolResults: messageCounts.toolResults,
        totalMessages: messageCounts.totalMessages,
        tokens: { input: sessionUsage.input, output: sessionUsage.output, cacheRead: sessionUsage.cacheRead, cacheWrite: sessionUsage.cacheWrite, total },
        cost: sessionUsage.cost,
        // Tokens without a cost: the engine names none, so there is none to show.
        costReported: sessionUsage.priced,
        contextUsage: {
          tokens: used,
          contextWindow: win,
          percent: win && used !== null ? Math.min(100, (used / win) * 100) : null,
        },
      };
    }
    case "prompt": {
      while (sessionChange) await sessionChange;
      const text = String(cmd.message || "");
      const images = imageBlocks(cmd.images);
      if (isStreaming) {
        // ACP can reject any prompt while it waits for an answer. Hold ordinary
        // messages (including steers from another session) until the turn ends.
        if (cmd.streamingBehavior === "followUp" || pendingUiRequests.size > 0) {
          queuedFollowUp.push({ text, images });
        } else {
          queuedSteering.push({ text, images });
          // Where the conversation survives a restart, a steer interrupts the
          // in-flight turn now and re-runs on the resumed thread — instead of
          // waiting for the turn to end like a prioritized follow-up.
          // On Antigravity >= 1.5.0, steering sends `session/prompt` directly
          // without `session/cancel` so running commands/subagents stay alive.
          if (acpDeferred?.onSteer) {
            emit({ type: "queue_update", steering: queuedSteering.map((q) => q.text), followUp: queuedFollowUp.map((q) => q.text) });
            acpDeferred.onSteer();
            return { disposition: "queued" };
          }
          if (codexActiveTurn?.canSteer()) {
            emit({ type: "queue_update", steering: queuedSteering.map((q) => q.text), followUp: queuedFollowUp.map((q) => q.text) });
            void codexActiveTurn.steer();
            return { disposition: "queued" };
          }
          if (canSteerRestart()) {
            steerInterrupt = true;
            void settleCurrentSubTurn(10_000);
          }
        }
        emit({ type: "queue_update", steering: queuedSteering.map((q) => q.text), followUp: queuedFollowUp.map((q) => q.text) });
        return { disposition: "queued" };
      }
      void executeTurn(text, images);
      return { disposition: "started" };
    }
    case "steer":
      return handleCommand({ ...cmd, type: "prompt", streamingBehavior: "steer" });
    case "follow_up":
      return handleCommand({ ...cmd, type: "prompt", streamingBehavior: "followUp" });
    case "abort":
      steerInterrupt = false;
      if (queuedSteering.length > 0 || queuedFollowUp.length > 0) {
        queuedSteering = [];
        queuedFollowUp = [];
        emit({ type: "queue_update", steering: [], followUp: [] });
      }
      // Stop has a tight graceful budget. Whatever ignores cancel past it is
      // dropped/killed by `settleActiveTurn`'s stall path; the daemon escalates
      // immediately behind us rather than waiting on a hung bridge.
      await settleActiveTurn(2_500);
      return undefined;
    case "clear_queue": {
      const cleared = { steering: queuedSteering.map((q) => q.text), followUp: queuedFollowUp.map((q) => q.text) };
      queuedSteering = [];
      queuedFollowUp = [];
      emit({ type: "queue_update", steering: [], followUp: [] });
      return cleared;
    }
    case "new_session":
      await changeSession(async () => {
        messages = [];
        droppedHeadCount = 0;
        activeMemoryTurn = undefined;
        resetMessageAccounting([]);
        sessionId = crypto.randomUUID();
        sessionFile = undefined;
        sessionName = undefined;
        nativeThreadId = undefined;
        flushed = undefined;
        flushedState = undefined;
        messagesDirty = false;
          cancelSaveSoon();
        void closeAppendHandle();
        resetSessionUsage();
      });
      return { cancelled: false };
    case "switch_session":
      pendingInitialModel = undefined;
      await changeSession(() => loadExternalSession(String(cmd.sessionPath)));
      return { cancelled: false };
    case "clone":
      await changeSession(async () => {
        await rehydratePersistedMessages();
        activeMemoryTurn = undefined;
        sessionId = crypto.randomUUID();
        sessionFile = undefined;
        nativeThreadId = undefined;
        flushed = undefined;
        flushedState = undefined;
        messagesDirty = false;
          cancelSaveSoon();
        void closeAppendHandle();
        // The clone starts a fresh native thread: the engine's context is the
        // next prompt alone, so the last fill no longer stands for it.
        contextTokens = undefined;
        resetSessionUsage();
        await saveExternalSession();
      });
      return { cancelled: false };
    case "set_model": {
      return enqueueUserConfigChange(async (opEpoch) => {
        if (sessionChange) await sessionChange.catch(() => undefined);
        if (closed || sessionEpoch !== opEpoch) throw new Error("Session changed while updating model");
        pendingInitialModel = undefined;
        if (driver === "acp") {
          const bin = resolveDriverBinary();
          if (!bin) throw new Error("ACP agent binary not found");
          await ensureAcp(bin, { skipInitialModelPush: true });
        } else await discoverCatalog();
        if (closed || sessionEpoch !== opEpoch) throw new Error("Session changed while updating model");
        const opAcpSessionId = acpSessionId;
        const stale = () => closed || sessionEpoch !== opEpoch || (Boolean(opAcpSessionId) && Boolean(acpSessionId) && acpSessionId !== opAcpSessionId);
        const ref = looseModelRef(cmd.provider, cmd.modelId);
        const resolved = resolveModelReference(availableModels, ref, { devin: driver === "acp" && isDevinAcp() });
        const found = resolved?.model;
        const aliasEffort = resolved?.aliasEffort;
        if (!found) throw new Error(`Model not found: ${ref.provider ? `${ref.provider}/${ref.id}` : ref.id}`);
        const prevModel = currentModel;
        const prevThinkingLevel = thinkingLevel;
        const prevThinkingLevelSet = thinkingLevelSet;
        const prevAcpThinkingWanted = acpThinkingWanted;
        const prevModelConfigs = sessionModelConfigs.map((cfg) => ({ id: cfg.id, type: cfg.type, currentValue: cfg.currentValue }));
        const prevServerModelValue = acpModelConfigId ? acpModelConfigCurrent : acpSpecModels ? acpSpecModelCurrent : undefined;
        currentModel = found;
        if (driver === "codex") syncCodexModelConfigs();
        if (driver === "acp") {
          suppressAcpConfigEmits++;
          try {
            await pushAcpModel({ skipEffort: Boolean(aliasEffort) });
            if (stale()) throw new Error("Session changed while updating model");
            if (aliasEffort) {
              if (!acpEffortLevels().includes(aliasEffort)) throw new Error(`Thinking level not supported: ${aliasEffort}`);
              acpThinkingWanted = aliasEffort;
              thinkingLevelSet = true;
              await pushAcpEffort();
              if (stale()) throw new Error("Session changed while updating model");
            }
            if (currentModel?.id !== found.id || currentModel?.provider !== found.provider) {
              throw new Error(`Engine did not select model: ${cmd.provider}/${cmd.modelId}`);
            }
          } catch (error) {
            if (stale()) {
              deferredAcpModelsEmit = false;
              deferredAcpCatalogEmit = false;
              throw error;
            }
            const currentServerModelValue = acpModelConfigId ? acpModelConfigCurrent : acpSpecModels ? acpSpecModelCurrent : undefined;
            if (currentServerModelValue === prevServerModelValue) {
              currentModel = prevModel;
              thinkingLevel = prevThinkingLevel;
              thinkingLevelSet = prevThinkingLevelSet;
              acpThinkingWanted = prevAcpThinkingWanted;
              syncAcpModelReasoning();
              syncAcpThinkingFromEngine();
              deferredAcpModelsEmit = false;
              deferredAcpCatalogEmit = false;
              throw error;
            }
            // The engine already switched models before a follow-up effort step failed:
            // attempt full compensating rollback (model + effort + modelConfigs) and report honestly on failure.
            const comp = await compensateAcpModelRollback({
              prevModel,
              prevServerModelValue,
              prevThinkingLevel,
              prevThinkingLevelSet,
              prevAcpThinkingWanted,
              prevModelConfigs,
              stale,
            });
            if (comp.stale) {
              deferredAcpModelsEmit = false;
              deferredAcpCatalogEmit = false;
              throw error;
            }
            if (comp.restored) {
              suppressAcpConfigEmits--;
              flushDeferredAcpConfigEmits({ forceModels: true, forceCatalog: true });
              suppressAcpConfigEmits++;
              throw error;
            }
            suppressAcpConfigEmits--;
            flushDeferredAcpConfigEmits({ forceModels: true, forceCatalog: true });
            emit({ type: "thinking_level_changed", level: thinkingLevel });
            suppressAcpConfigEmits++;
            const reason = error instanceof Error ? error.message : String(error);
            const detail = comp.compensationDetail ? `; ${comp.compensationDetail}` : "";
            throw new Error(`${reason} (model rollback failed; engine remains on ${comp.liveModelId || currentModel?.id || found.id}${detail})`);
          } finally {
            suppressAcpConfigEmits = Math.max(0, suppressAcpConfigEmits - 1);
          }
          if (!stale()) flushDeferredAcpConfigEmits();
        }
        if (!stale() && sessionFile) await saveExternalSession();
        return currentModel;
      });
    }
    case "set_thinking_level": {
      return enqueueUserConfigChange(async (opEpoch) => {
        if (sessionChange) await sessionChange.catch(() => undefined);
        if (closed || sessionEpoch !== opEpoch) throw new Error("Session changed while updating thinking level");
        if (driver === "acp") {
          const bin = resolveDriverBinary();
          if (!bin) throw new Error("ACP agent binary not found");
          await ensureAcp(bin);
        }
        if (closed || sessionEpoch !== opEpoch) throw new Error("Session changed while updating thinking level");
        const opAcpSessionId = acpSessionId;
        const stale = () => closed || sessionEpoch !== opEpoch || (Boolean(opAcpSessionId) && Boolean(acpSessionId) && acpSessionId !== opAcpSessionId);
        const prevThinkingLevel = thinkingLevel;
        const prevThinkingLevelSet = thinkingLevelSet;
        const prevAcpThinkingWanted = acpThinkingWanted;
        thinkingLevel = cmd.level || "medium";
        thinkingLevelSet = true;
        acpThinkingWanted = thinkingLevel;
        if (driver === "acp") {
          try {
            await pushAcpEffort();
            if (stale()) throw new Error("Session changed while updating thinking level");
            syncAcpThinkingFromEngine();
          } catch (error) {
            if (!stale()) {
              thinkingLevel = prevThinkingLevel;
              thinkingLevelSet = prevThinkingLevelSet;
              acpThinkingWanted = prevAcpThinkingWanted;
              syncAcpThinkingFromEngine();
            }
            throw error;
          }
        }
        if (stale()) throw new Error("Session changed while updating thinking level");
        emit({ type: "thinking_level_changed", level: thinkingLevel });
        if (sessionFile) await saveExternalSession();
        return undefined;
      });
    }
    case "set_model_config":
      return enqueueUserConfigChange(async (opEpoch) => {
        if (sessionChange) await sessionChange.catch(() => undefined);
        if (closed || sessionEpoch !== opEpoch) throw new Error("Session changed while updating model config");
        if (driver === "codex") {
          const configId = String(cmd.configId || "");
          if (configId !== CODEX_SERVICE_TIER_CONFIG_ID || typeof cmd.value !== "string" || !cmd.value.trim()) {
            throw new Error(`Model config not found: ${configId}`);
          }
          const known = sessionModelConfigs.find((item) => item.id === configId);
          if (known && !known.options?.some((option) => option.value === cmd.value)) {
            throw new Error(`Model config value not supported: ${cmd.value}`);
          }
          codexServiceTier = cmd.value.trim();
          syncCodexModelConfigs();
          if (sessionFile) await saveExternalSession();
          return undefined;
        }
        if (driver !== "acp") throw new Error(`unsupported command "${cmd.type}"`);
        const opAcpSessionId = acpSessionId;
        await pushAcpModelConfig(String(cmd.configId || ""), cmd.value);
        if (closed || sessionEpoch !== opEpoch || (Boolean(opAcpSessionId) && Boolean(acpSessionId) && acpSessionId !== opAcpSessionId)) {
          throw new Error("Session changed while updating model config");
        }
        return undefined;
      });
    case "set_session_name":
      sessionName = String(cmd.name || "").trim() || undefined;
      await saveExternalSession().catch(() => undefined);
      emit({ type: "session_info_changed", name: sessionName });
      return undefined;
    case "set_steering_mode":
      steeringMode = cmd.mode || "one-at-a-time";
      return undefined;
    case "set_follow_up_mode":
      followUpMode = cmd.mode || "one-at-a-time";
      return undefined;
    case "set_auto_compaction":
      autoCompactionEnabled = !!cmd.enabled;
      return undefined;
    case "set_auto_retry":
    case "abort_retry":
      return undefined;
    case "set_runtime_mode":
      runtimeMode = cmd.mode || runtimeMode;
      if (driver === "acp") void pushAcpMode();
      return { mode: runtimeMode };
    case "get_last_assistant_text": {
      const findLastText = (list) => {
        for (let i = list.length - 1; i >= 0; i--) {
          if (list[i].role === "assistant" && Array.isArray(list[i].content)) {
            const text = list[i].content
              .filter((b) => b.type === "text")
              .map((b) => b.text)
              .join("\n");
            if (text) return text;
          }
        }
        return undefined;
      };
      const memoryText = findLastText(messages);
      if (memoryText) return { text: memoryText };
      if (droppedHeadCount) {
        const diskText = findLastText(await logicalMessagesSnapshot());
        if (diskText) return { text: diskText };
      }
      return { text: null };
    }
    case "bash": {
      return await new Promise((resolve) => {
        const sh = shellForCommand(String(cmd.command || ""));
        const child = spawnBinary(sh.file, sh.args, { cwd, env: childEnv() });
        const limit = MEMORY_TOOL_OUTPUT_CHARS;
        let out = "";
        let truncated = false;
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        const push = (d) => {
          const text = String(d);
          const room = Math.max(0, limit - out.length);
          const kept = room ? text.slice(0, room) : "";
          if (kept) {
            out += kept;
            emit({ type: "bash_execution_update", id: cmd.id, delta: kept });
          }
          if (kept.length < text.length) truncated = true;
        };
        child.stdout.on("data", push);
        child.stderr.on("data", push);
        // A shell that could not start (the folder is gone, no shell on PATH) is the command's answer, not the bridge's end.
        child.on("error", (err) => {
          resolve({ output: `${out}${err.message}\n`, exitCode: 127, cancelled: false, truncated });
        });
        child.on("close", (code) => {
          const bashMsg = { role: "bashExecution", command: String(cmd.command || ""), output: out, exitCode: code ?? 0, cancelled: false, truncated, timestamp: Date.now() };
          if (!cmd.excludeFromContext) appendSessionMessage(bashMsg);
          resolve({ output: out, exitCode: code ?? 0, cancelled: false, truncated });
        });
      });
    }
    default:
      // An honest no: a command this driver does not have fails like it does not
      // have it — answering success would be work reported as done that never was.
      throw new Error(`unsupported command "${cmd.type}"`);
  }
}

/**
 * Direct daemon side-channel for pipi's own `present_files` MCP tool: appends
 * a first-class `presented_media` block directly into the active turn (and
 * session persistence) with full daemon-resolved metadata, completely decoupled
 * from how any external engine formats or drops MCP tool calls.
 */
function injectDaemonMediaBlock(block) {
  if (!block || typeof block !== "object") return;
  if (!liveTurnStream && driver === "acp" && acpSessionId) {
    ensureAcpWakeTurn();
  }
  if (liveTurnStream) {
    liveTurnStream.mediaBlock(block);
    if (acpDeferred) {
      acpDeferred.swarmWaiting = false;
      acpDeferred.replyOpen = true;
      bumpAcpDeferred();
    }
    return;
  }
  const assistantMsg = {
    role: "assistant",
    content: [block],
    provider: currentModel.provider,
    model: currentModel.id,
    usage: zeroUsage,
    stopReason: "stop",
    turnStart: true,
    timestamp: Date.now(),
  };
  appendSessionMessage(assistantMsg);
  saveExternalSessionSoon();
  emit({ type: "message_start", message: { ...assistantMsg, content: [], stopReason: "pending" } });
  emit({ type: "message_update", usage: zeroUsage, assistantMessageEvent: { type: "media_block", contentIndex: 0, block } });
  emit({ type: "message_end", message: assistantMsg });
}

function handlePresentedMedia(payload) {
  if (!payload || typeof payload !== "object" || !Array.isArray(payload.items) || payload.items.length === 0) return;
  const title = typeof payload.title === "string" && payload.title.trim() ? payload.title.trim() : undefined;
  injectDaemonMediaBlock({
    type: "presented_media",
    ...(title ? { title } : {}),
    items: payload.items,
  });
}

function handlePresentedPersona(payload) {
  if (!payload || typeof payload !== "object" || typeof payload.sessionId !== "string" || !payload.sessionId) return;
  const { pipiPersona, ...fields } = payload;
  injectDaemonMediaBlock({ type: "created_persona", ...fields });
}

/**
 * The daemon's own receipt for an automation this turn created or updated: a
 * first-class `automation_receipt` block in the conversation, independent of
 * how the engine echoes (or drops) the MCP tool result. It carries no secret.
 */
function handlePresentedAutomation(payload) {
  if (!payload || typeof payload !== "object" || typeof payload.triggerId !== "string" || !payload.triggerId) return;
  const { pipiAutomation, ...fields } = payload;
  injectDaemonMediaBlock({ type: "automation_receipt", ...fields });
}

function handleRecord(parsed) {
  if (closed) return;
  if (parsed.type === "extension_ui_response" && parsed.id) {
    finishAcpDialog(parsed.id, parsed);
  } else if (parsed.type === "present_media" && parsed.payload) {
    handlePresentedMedia(parsed.payload);
  } else if (parsed.type === "present_persona" && parsed.payload) {
    handlePresentedPersona(parsed.payload);
  } else if (parsed.type === "present_automation" && parsed.payload) {
    handlePresentedAutomation(parsed.payload);
  } else {
    Promise.resolve(handleCommand(parsed))
      .then((data) => emit({ id: parsed.id, type: "response", command: parsed.type, success: true, data }))
      .catch((err) => emit({ id: parsed.id, type: "response", command: parsed.type, success: false, error: err instanceof Error ? err.message : String(err) }));
  }
}

function handleLine(line) {
  if (closed || !String(line).trim()) return;
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    return;
  }
  handleRecord(parsed);
}

/**
 * Seeds models, thinking levels, and commands from the daemon's shared disk
 * cache before any RPC arrives, and applies `config.initialChoice` so fresh
 * sessions open straight onto the user's last model and effort without waiting
 * on a redundant probe process.
 */
function hydrateCatalogFromDisk() {
  if (typeof config.initialChoice?.thinkingLevel === "string" && config.initialChoice.thinkingLevel) {
    thinkingLevel = config.initialChoice.thinkingLevel;
    thinkingLevelSet = true;
    acpThinkingWanted = config.initialChoice.thinkingLevel;
  }
  if (!catalogCacheFile) return;
  try {
    const parsed = JSON.parse(fs.readFileSync(catalogCacheFile, "utf8"));
    const entry = parsed?.version === 1 ? parsed?.agents?.[agentId] : undefined;
    if (!entry || typeof entry !== "object") return;
    const cachedModels = Array.isArray(entry.models) ? entry.models.filter((m) => m && typeof m.id === "string" && m.id) : [];
    if (driver === "codex" && isDefaultModelOnly(cachedModels)) return;
    if (cachedModels.length) {
      availableModels.splice(0, availableModels.length, ...cachedModels);
      const wanted = takeInitialModel(availableModels);
      if (wanted) {
        currentModel = wanted;
      } else {
        currentModel = availableModels[0];
      }
      catalogSeededFromCache = true;
    }
    if (Array.isArray(entry.thinkingLevels) && entry.thinkingLevels.length) {
      cachedThinkingLevels = entry.thinkingLevels.filter((l) => typeof l === "string" && l);
    }
    if (Array.isArray(entry.modelConfigs) && entry.modelConfigs.length) {
      sessionModelConfigs = entry.modelConfigs;
    }
    if (driver === "codex") syncCodexModelConfigs();
    if (Array.isArray(entry.commands) && entry.commands.length) {
      agentCommands = entry.commands;
    }
    const updatedAt = Number(entry.updatedAt || 0);
    if (driver === "claude" && catalogSeededFromCache && updatedAt > 0 && Date.now() - updatedAt < SHARED_CATALOG_TTL_MS) {
      claudeCatalogCooldownUntil = updatedAt + SHARED_CATALOG_TTL_MS;
    }
    if (driver === "codex" && catalogSeededFromCache && updatedAt > 0 && Date.now() - updatedAt < SHARED_CATALOG_TTL_MS) {
      codexCatalogCooldownUntil = updatedAt + SHARED_CATALOG_TTL_MS;
    }
  } catch {}
}

hydrateCatalogFromDisk();
// Warm Claude's catalog now when no fresh shared cache was available so the
// model picker is populated before its first open.
if (driver === "claude") void ensureClaudeCatalog();

function shutdownBridge() {
  clearSwarmWatchTimer();
  if (codexClient) dropCodexAppServer("external-agent shutdown");
  if (acpChild) killProcessTree(acpChild, "SIGKILL");
  if (activeChild) killProcessTree(activeChild, "SIGKILL");
}

function notifyExit(code, signal) {
  if (exitNotified) return;
  exitNotified = true;
  if (typeof onExitHook !== "function") return;
  try {
    onExitHook(code, signal);
  } catch {}
}

function close({ force = false } = {}) {
  if (closed) return false;
  closed = true;
  liveTurnStream?.finish("aborted");
  try {
    flushExternalSessionSync();
  } catch {}
  try {
    shutdownBridge();
  } catch (error) {
    reportStderr(`external-agent shutdown failed: ${error instanceof Error ? error.message : String(error)}\n`);
  }
  clearAcpTrailingFlush();
  clearQoderReleaseTimer();
  stopQoderTranscriptPoll();
  cancelAcpDialogs(false);
  qoderAcp.agents.clear();
  qoderAcp.carry = "";
  qoderAcp.decoder = undefined;
  acpRecentTools.clear();
  acpBackgroundTools.clear();
  acpOutBuf = "";
  acpErrBuf = "";
  queuedSteering = [];
  queuedFollowUp = [];
  messages = [];
  sessionUsageEntries = [];
  notifyExit(force ? null : 0, force ? "SIGKILL" : null);
  return true;
}

return {
  handleLine,
  write: handleLine,
  close,
  get closed() {
    return closed;
  },
};
}

const isMain = (() => {
  try {
    return process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();

if (isMain) {
  const config = JSON.parse(process.argv[2] || "{}");
  const session = createExternalAgentSession(config, {
    emit: (record) => process.stdout.write(`${JSON.stringify(record)}\n`),
  });

  let stdinBuf = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    const buf = stdinBuf + chunk;
    let pos = 0;
    for (;;) {
      const nl = buf.indexOf("\n", pos);
      if (nl === -1) break;
      const line = buf.slice(pos, nl).replace(/\r$/, "");
      pos = nl + 1;
      session.handleLine(line);
    }
    stdinBuf = detachRemainder(buf, pos);
  });

  // Report the cause before dying: the app's dead-agent screen surfaces this
  // stderr tail, and the 128+signum code keeps a signal from reading as a clean exit.
  for (const sig of ["SIGHUP", "SIGINT", "SIGTERM"]) {
    process.on(sig, () => {
      session.close({ force: true });
      process.stderr.write(`external-agent[${process.pid}]: received ${sig}; shutting down\n`);
      process.exit(128 + { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 }[sig]);
    });
  }
  process.stdin.on("end", () => {
    session.close();
    process.stderr.write(`external-agent[${process.pid}]: stdin closed; shutting down\n`);
    process.exit(0);
  });
  process.on("exit", () => session.close());
}
