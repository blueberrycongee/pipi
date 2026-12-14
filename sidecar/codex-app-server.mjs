// Native JSON-RPC 2.0 stdio transport & protocol helpers for OpenAI's `codex app-server`.
//
// Framing is LF-only (INV-13): never `readline` / `createInterface`, never splitting
// on U+2028 / U+2029. Compatible with OpenAI Codex (`codex-rs/app-server-protocol` v2)
// as well as legacy v1 approval requests (`execCommandApproval`, `applyPatchApproval`).
import { detachRemainder, detachSlice, detachString, killProcessTree, spawnBinary } from "./env-paths.mjs";

// Codex's `ReasoningEffort` is an open string advertised per model; this order
// only ranks known rungs for clamping when a model supports a shorter ladder.
export const CODEX_EFFORT_ORDER = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"];
const CODEX_EFFORT_KEY_RE = /^[a-z0-9][a-z0-9_-]*$/;

/** Canonical pipi level for an advertised Codex effort; `none` folds to `off`. */
function canonicalCodexEffort(value) {
  const norm = String(value ?? "").trim().toLowerCase();
  if (!norm || norm.length > 40 || !CODEX_EFFORT_KEY_RE.test(norm)) return undefined;
  return norm === "none" ? "off" : norm;
}
export const CODEX_SERVICE_TIER_STANDARD = "default";
export const CODEX_SERVICE_TIER_CONFIG_ID = "serviceTier";
const ZERO_COST = Object.freeze({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

/** Comparison key for Codex's open string service-tier ids (`fast` is the legacy spelling of `priority`). */
export function codexServiceTierKey(value) {
  const text = String(value ?? "").trim().toLowerCase();
  if (!text) return "";
  if (text === "standard") return CODEX_SERVICE_TIER_STANDARD;
  if (text === "fast") return "priority";
  return text;
}

function serviceTierId(value) {
  const text = String(value ?? "").trim();
  return text || undefined;
}

/**
 * Normalizes per-model speed-tier metadata from `model/list`.
 * `serviceTiers` is the current display-ready field; `additionalSpeedTiers` is
 * the legacy string-only fallback. Returned ids are the exact wire ids the
 * catalog advertised (never rewritten — older servers only accept `fast`).
 */
export function normalizeCodexServiceTiers(entry) {
  const tiers = [];
  const seen = new Set();
  const add = (id, name, description) => {
    const clean = serviceTierId(id);
    const key = codexServiceTierKey(clean);
    if (!clean || !key || key === CODEX_SERVICE_TIER_STANDARD || seen.has(key)) return;
    seen.add(key);
    tiers.push({
      id: clean,
      name: String(name ?? "").trim() || clean,
      ...(String(description ?? "").trim() ? { description: String(description).trim() } : {}),
    });
  };
  const rich = Array.isArray(entry?.serviceTiers) ? entry.serviceTiers : Array.isArray(entry?.service_tiers) ? entry.service_tiers : [];
  for (const tier of rich) {
    if (typeof tier === "string") add(tier, tier);
    else if (tier && typeof tier === "object") add(tier.id ?? tier.value ?? tier.tier, tier.name ?? tier.label, tier.description);
  }
  const legacy = Array.isArray(entry?.additionalSpeedTiers)
    ? entry.additionalSpeedTiers
    : Array.isArray(entry?.additional_speed_tiers)
      ? entry.additional_speed_tiers
      : [];
  for (const tier of legacy) add(tier, tier);
  return tiers;
}

function codexServiceTierList(model, values = []) {
  const tiers = Array.isArray(model?.serviceTiers) ? model.serviceTiers.filter((tier) => serviceTierId(tier?.id)) : [];
  // Flex is a protocol-supported API tier even when the model catalog does not
  // advertise it as a speed mode. Surface it only when a real current/selected
  // value references it; never expose arbitrary unadvertised ids this way.
  if (!tiers.some((tier) => codexServiceTierKey(tier.id) === "flex") && values.some((value) => codexServiceTierKey(value) === "flex")) {
    return [...tiers, { id: "flex", name: "Flex" }];
  }
  return tiers;
}

function matchingCodexServiceTier(tiers, value) {
  const key = codexServiceTierKey(value);
  if (!key) return undefined;
  if (key === CODEX_SERVICE_TIER_STANDARD) return { id: CODEX_SERVICE_TIER_STANDARD, name: "Standard" };
  return tiers.find((tier) => codexServiceTierKey(tier.id) === key);
}

/**
 * Builds pipi's generic `modelConfigs` selector for the current Codex model.
 * `default` is pipi's visible Standard row; on the wire it is the protocol's
 * explicit null reset, never an invalid `"standard"` enum string.
 */
export function buildCodexServiceTierConfig(model, { selectedValue, configuredValue, threadValue } = {}) {
  const tiers = codexServiceTierList(model, [selectedValue, configuredValue, threadValue, model?.defaultServiceTier]);
  if (!tiers.length) return undefined;
  const resolve = (value) => matchingCodexServiceTier(tiers, value)?.id;
  const currentValue =
    resolve(selectedValue) ?? resolve(threadValue) ?? resolve(configuredValue) ?? resolve(model?.defaultServiceTier) ?? CODEX_SERVICE_TIER_STANDARD;
  return {
    id: CODEX_SERVICE_TIER_CONFIG_ID,
    name: "Speed",
    type: "select",
    currentValue,
    options: [
      { value: CODEX_SERVICE_TIER_STANDARD, name: "Standard" },
      ...tiers.map((tier) => ({ value: tier.id, name: tier.name, ...(tier.description ? { description: tier.description } : {}) })),
    ],
  };
}

/**
 * Converts a visible picker value into the `serviceTier` wire override.
 * `undefined` means omit the field; `null` is the protocol's explicit Standard reset.
 */
export function codexServiceTierWireValue(value, model) {
  if (value === undefined || value === null || value === "") return undefined;
  if (codexServiceTierKey(value) === CODEX_SERVICE_TIER_STANDARD) return null;
  const tiers = codexServiceTierList(model, [value]);
  const match = matchingCodexServiceTier(tiers, value);
  return match && match.id !== CODEX_SERVICE_TIER_STANDARD ? match.id : undefined;
}

const int = (value) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0);

/**
 * Maps pipi's `runtimeMode` onto Codex app-server's `approvalPolicy`, thread
 * `sandbox` mode, and per-turn `sandboxPolicy`.
 */
export function codexRuntimePolicy(runtimeMode) {
  if (runtimeMode === "full-access") {
    return {
      approvalPolicy: "never",
      sandbox: "danger-full-access",
      sandboxPolicy: { type: "dangerFullAccess" },
    };
  }
  if (runtimeMode === "auto-accept-edits") {
    return {
      approvalPolicy: "on-request",
      sandbox: "workspace-write",
      sandboxPolicy: { type: "workspaceWrite" },
    };
  }
  // `approval-required`: keep workspace-write so Codex can request interactive
  // approvals (`item/commandExecution/requestApproval` / `item/fileChange/requestApproval`)
  // instead of silently failing under a read-only sandbox.
  return {
    approvalPolicy: "untrusted",
    sandbox: "workspace-write",
    sandboxPolicy: { type: "workspaceWrite" },
  };
}

/**
 * Maps a pipi thinking level onto a Codex reasoning effort value.
 * Preserves advertised rungs (`xhigh`, `max`, `ultra`, `persistent`, or any
 * future open-string effort) and only clamps to the nearest known rung when the
 * selected model does not advertise the requested value.
 */
export function normalizeCodexEffort(level, supportedEfforts) {
  const raw = canonicalCodexEffort(level);
  if (!raw) return undefined;
  const supported = Array.isArray(supportedEfforts)
    ? [...new Set(supportedEfforts.map(canonicalCodexEffort).filter(Boolean))]
    : [];
  if (raw === "off") {
    return supported.includes("off") ? "none" : undefined;
  }
  if (!supported.length) {
    return raw === "max" ? "xhigh" : raw;
  }
  if (supported.includes(raw)) return raw;
  const wantedRank = CODEX_EFFORT_ORDER.indexOf(raw);
  if (wantedRank < 0) return undefined;
  let best;
  for (const candidate of supported) {
    if (candidate === "off") continue;
    const rank = CODEX_EFFORT_ORDER.indexOf(candidate);
    if (rank < 0) continue;
    const distance = Math.abs(rank - wantedRank);
    if (!best || distance < best.distance || (distance === best.distance && rank > best.rank)) {
      best = { value: candidate, rank, distance };
    }
  }
  return best?.value;
}

/**
 * Normalizes `model/list` response entries into pipi model descriptors.
 * Accepts `{ data: [...] }`, `{ models: [...] }`, or a bare array.
 */
export function normalizeCodexModels(response, { agentId = "codex", zeroCost = ZERO_COST } = {}) {
  const list = Array.isArray(response?.data)
    ? response.data
    : Array.isArray(response?.models)
      ? response.models
      : Array.isArray(response)
        ? response
        : [];
  const models = [];
  let defaultModelId;
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.hidden === true) continue;
    const id = String(entry.model || entry.id || "").trim();
    if (!id || models.some((m) => m.id === id)) continue;
    const displayName = String(entry.displayName || entry.display_name || entry.name || id).trim() || id;
    const rawEfforts = Array.isArray(entry.supportedReasoningEfforts)
      ? entry.supportedReasoningEfforts
      : Array.isArray(entry.supported_reasoning_efforts)
        ? entry.supported_reasoning_efforts
        : [];
    const effortLevels = [];
    for (const item of rawEfforts) {
      const value =
        typeof item === "string"
          ? item
          : typeof item?.reasoningEffort === "string"
            ? item.reasoningEffort
            : typeof item?.reasoning_effort === "string"
              ? item.reasoning_effort
              : typeof item?.effort === "string"
                ? item.effort
                : "";
      const canonical = canonicalCodexEffort(value);
      if (!canonical) continue;
      if (!effortLevels.includes(canonical)) effortLevels.push(canonical);
    }
    const rawDefaultEffort = String(entry.defaultReasoningEffort || entry.default_reasoning_effort || "").trim().toLowerCase();
    const defaultEffort = canonicalCodexEffort(rawDefaultEffort);
    const modalities = Array.isArray(entry.inputModalities)
      ? entry.inputModalities
      : Array.isArray(entry.input_modalities)
        ? entry.input_modalities
        : undefined;
    const supportsImage = modalities ? modalities.some((m) => String(m || "").toLowerCase() === "image") : true;
    const contextWindow = int(entry.contextWindow ?? entry.context_window ?? entry.modelContextWindow ?? entry.model_context_window);
    const serviceTiers = normalizeCodexServiceTiers(entry);
    const defaultServiceTier = serviceTierId(entry.defaultServiceTier ?? entry.default_service_tier);
    if (entry.isDefault === true || entry.is_default === true) {
      defaultModelId = id;
    }
    models.push({
      id,
      name: displayName,
      api: "codex",
      provider: agentId,
      reasoning: effortLevels.some((e) => e !== "off"),
      ...(effortLevels.length ? { effortLevels } : {}),
      ...(defaultEffort ? { defaultEffort } : {}),
      input: supportsImage ? ["text", "image"] : ["text"],
      ...(contextWindow > 0 ? { contextWindow } : {}),
      ...(serviceTiers.length ? { serviceTiers } : {}),
      ...(defaultServiceTier ? { defaultServiceTier } : {}),
      cost: zeroCost,
    });
  }
  return { models, defaultModelId };
}

/** Builds `turn/start` / `turn/steer` `input` array from prompt text and local image file paths. */
export function buildCodexTurnInput(promptText, imagePaths = []) {
  const input = [];
  const text = typeof promptText === "string" ? promptText : "";
  if (text) input.push({ type: "text", text });
  for (const filePath of Array.isArray(imagePaths) ? imagePaths : []) {
    if (typeof filePath === "string" && filePath) {
      input.push({ type: "localImage", path: filePath });
    }
  }
  if (!input.length) input.push({ type: "text", text: "" });
  return input;
}

/**
 * Parses `thread/tokenUsage/updated` notification payload into:
 * - `total`: snake_case totals compatible with `codexTurnPart()` in `agent-usage.mjs`
 * - `contextTokens`: token fill from the latest model request (`last`)
 * - `contextWindow`: reported `modelContextWindow` when > 0
 */
export function parseCodexTokenUsage(params) {
  const usage = params?.tokenUsage || params?.token_usage || params;
  if (!usage || typeof usage !== "object") return undefined;
  const rawTotal = usage.total;
  const rawLast = usage.last;
  const total =
    rawTotal && typeof rawTotal === "object"
      ? {
          input_tokens: int(rawTotal.inputTokens ?? rawTotal.input_tokens),
          cached_input_tokens: int(rawTotal.cachedInputTokens ?? rawTotal.cached_input_tokens),
          output_tokens: int(rawTotal.outputTokens ?? rawTotal.output_tokens),
        }
      : undefined;
  let contextTokens;
  if (rawLast && typeof rawLast === "object") {
    const lastTotal = int(rawLast.totalTokens ?? rawLast.total_tokens);
    const lastIn = int(rawLast.inputTokens ?? rawLast.input_tokens);
    const lastOut = int(rawLast.outputTokens ?? rawLast.output_tokens);
    const computed = lastTotal || lastIn + lastOut;
    if (computed > 0) contextTokens = computed;
  }
  const win = int(usage.modelContextWindow ?? usage.model_context_window ?? params?.modelContextWindow ?? params?.model_context_window);
  return {
    total,
    ...(contextTokens !== undefined ? { contextTokens } : {}),
    ...(win > 0 ? { contextWindow: win } : {}),
  };
}

/**
 * Recognizes transient/retryable Codex errors (`willRetry: true` or `"Reconnecting... N/M"`).
 * Returns `{ attempt, maxAttempts, message }` when transient, or `undefined` when fatal.
 */
export function parseCodexTransientError(rec) {
  if (!rec || typeof rec !== "object") return undefined;
  const message = String(rec.error?.message || rec.message || "").trim();
  const willRetry = rec.willRetry === true || rec.will_retry === true || rec.error?.willRetry === true || rec.error?.will_retry === true;
  const reconnecting = /\breconnecting\b/i.test(message);
  if (!willRetry && !reconnecting) return undefined;
  const match = /(\d+)\s*\/\s*(\d+)/.exec(message) || /attempt\s+(\d+)(?:\s*(?:\/|of)\s*(\d+))?/i.exec(message);
  const attempt = match ? Math.max(1, Number(match[1]) || 1) : 1;
  const maxAttempts = match && match[2] ? Math.max(0, Number(match[2]) || 0) : 0;
  return { attempt, maxAttempts, message: message || "Reconnecting…" };
}

/**
 * Translates Codex's `item/tool/requestUserInput` `params.questions` into pipi's
 * `extension_ui_request` `form` fields (matching `sidecar/acp-form.mjs`).
 */
export function parseCodexUserInputQuestions(params) {
  const questions = Array.isArray(params?.questions) ? params.questions : [];
  if (!questions.length) return undefined;
  const fields = [];
  for (const q of questions) {
    if (!q || typeof q !== "object") continue;
    const id = String(q.id || "").trim();
    if (!id) continue;
    const question = String(q.question || "").trim();
    const header = String(q.header || "").trim();
    const label = question || header || id;
    const description = header && question && header !== question ? header : undefined;
    const rawOptions = Array.isArray(q.options) ? q.options : [];
    const options = rawOptions
      .map((opt) => {
        if (typeof opt === "string") return { value: opt, label: opt };
        const text = String(opt?.label ?? opt?.value ?? "").trim();
        if (!text) return undefined;
        const desc = typeof opt?.description === "string" && opt.description.trim() ? opt.description.trim() : undefined;
        return { value: text, label: text, ...(desc ? { description: desc } : {}) };
      })
      .filter(Boolean);
    if (options.length) {
      fields.push({
        id,
        label,
        ...(description ? { description } : {}),
        required: true,
        kind: "choice",
        options,
        ...(q.isOther ? { other: { id: `${id}__other` } } : {}),
      });
    } else {
      fields.push({
        id,
        label,
        ...(description ? { description } : {}),
        required: true,
        kind: "text",
      });
    }
  }
  return fields.length ? fields : undefined;
}

/**
 * Formats a pipi `extension_ui_response` form answer into Codex's
 * `ToolRequestUserInputResponse`: `{ answers: { [id]: { answers: string[] } } }`.
 */
export function formatCodexUserInputResponse(fields, answer) {
  if (!answer || answer.cancelled === true || answer.declined === true) {
    return { answers: {} };
  }
  const values = answer.answers && typeof answer.answers === "object" ? answer.answers : {};
  const answers = {};
  for (const field of Array.isArray(fields) ? fields : []) {
    const out = [];
    const custom = field.other && typeof values[field.other.id] === "string" ? values[field.other.id].trim() : "";
    const picked = values[field.id];
    if (Array.isArray(picked)) {
      for (const entry of picked) {
        const s = String(entry ?? "").trim();
        if (s) out.push(s);
      }
    } else if (typeof picked === "string" && picked.trim()) {
      out.push(picked.trim());
    }
    if (custom) out.push(custom);
    if (out.length) answers[field.id] = { answers: out };
  }
  return { answers };
}

/**
 * Normalizes both v2 (`item/commandExecution/requestApproval`, `item/fileChange/requestApproval`)
 * and legacy v1 (`execCommandApproval`, `applyPatchApproval`) server approval requests.
 */
export function parseCodexApprovalRequest(method, params = {}) {
  const isV2Cmd = method === "item/commandExecution/requestApproval";
  const isV2File = method === "item/fileChange/requestApproval";
  const isV1Cmd = method === "execCommandApproval";
  const isV1File = method === "applyPatchApproval";
  if (!isV2Cmd && !isV2File && !isV1Cmd && !isV1File) return undefined;

  const isLegacy = isV1Cmd || isV1File;
  const kind = isV2Cmd || isV1Cmd ? "command" : "fileChange";

  const decisionOf = (action) => {
    if (isLegacy) {
      if (action === "acceptForSession") return { decision: "approved_for_session" };
      if (action === "accept") return { decision: "approved" };
      if (action === "cancel") return { decision: "abort" };
      return { decision: "denied" };
    }
    if (action === "acceptForSession") return { decision: "acceptForSession" };
    if (action === "accept") return { decision: "accept" };
    if (action === "cancel") return { decision: "cancel" };
    return { decision: "decline" };
  };

  if (kind === "command") {
    const command = Array.isArray(params.command)
      ? params.command.join(" ")
      : typeof params.command === "string"
        ? params.command
        : "";
    const lines = [];
    if (command) lines.push(command);
    if (params.cwd) lines.push(`cwd: ${params.cwd}`);
    if (params.reason) lines.push(String(params.reason));
    const rawMessage = lines.join("\n") || JSON.stringify(params, null, 2);
    return {
      kind,
      isLegacy,
      title: command ? `Run command: ${command.length > 80 ? detachString(command.slice(0, 80)) : command}` : "Allow Codex to run command?",
      message: rawMessage.length > 1200 ? detachString(rawMessage.slice(0, 1200)) : rawMessage,
      decisionOf,
    };
  }

  const lines = [];
  if (params.reason) lines.push(String(params.reason));
  if (params.grantRoot) lines.push(`grant root: ${params.grantRoot}`);
  if (params.fileChanges && typeof params.fileChanges === "object") {
    const paths = Object.keys(params.fileChanges);
    if (paths.length) lines.push(`files: ${paths.join(", ")}`);
  } else if (Array.isArray(params.changes) && params.changes.length) {
    lines.push(params.changes.map((c) => `${c.kind?.type || c.kind || "edit"}: ${c.path || ""}`).join("\n"));
  }
  const rawMessage = lines.join("\n") || JSON.stringify(params, null, 2);
  return {
    kind,
    isLegacy,
    title: "Allow Codex to modify files?",
    message: rawMessage.length > 1200 ? detachString(rawMessage.slice(0, 1200)) : rawMessage,
    decisionOf,
  };
}

/**
 * Builds valid clap-ordered `codex exec` / `codex exec resume` argv:
 * - Never passes `-s` / `--sandbox` (uses `-c sandbox_mode=...` so `exec resume` never fails).
 * - Places all options before `resume <SESSION_ID>` and trailing `"-"` (stdin prompt).
 * - Guards `-c model_reasoning_effort=...` behind `thinkingLevelSet` and preserves `"xhigh"`.
 * - Passes attached local image paths via `-i <path>`.
 */
export function codexExecArgs({
  nativeThreadId,
  modelId,
  thinkingLevel,
  thinkingLevelSet = false,
  supportedEfforts,
  serviceTier,
  runtimeMode = "full-access",
  mcpArgs = [],
  developerInstructions,
  imagePaths = [],
  extraArgs = [],
} = {}) {
  const args = ["exec", "--json", "--skip-git-repo-check"];
  if (modelId && modelId !== "default") {
    args.push("-m", modelId);
  }
  if (thinkingLevelSet && thinkingLevel) {
    const effort = normalizeCodexEffort(thinkingLevel, supportedEfforts);
    if (effort) args.push("-c", `model_reasoning_effort=${JSON.stringify(effort)}`);
  }
  if (typeof serviceTier === "string" && serviceTier) {
    args.push("-c", `service_tier=${JSON.stringify(serviceTier)}`);
  }
  if (runtimeMode === "full-access") {
    args.push("--dangerously-bypass-approvals-and-sandbox");
  } else if (runtimeMode === "auto-accept-edits") {
    args.push("-c", `sandbox_mode=${JSON.stringify("workspace-write")}`);
  } else {
    args.push("-c", `sandbox_mode=${JSON.stringify("read-only")}`);
  }
  if (Array.isArray(mcpArgs) && mcpArgs.length) {
    args.push(...mcpArgs);
  }
  if (typeof developerInstructions === "string" && developerInstructions.trim()) {
    args.push("-c", `developer_instructions=${JSON.stringify(developerInstructions)}`);
  }
  for (const imgPath of Array.isArray(imagePaths) ? imagePaths : []) {
    if (typeof imgPath === "string" && imgPath) {
      args.push("-i", imgPath);
    }
  }
  if (Array.isArray(extraArgs) && extraArgs.length) {
    args.push(...extraArgs);
  }
  if (nativeThreadId) {
    args.push("resume", nativeThreadId);
  }
  args.push("-");
  return args;
}

/**
 * Spawns and manages a long-lived `codex app-server` child process over stdio JSON-RPC 2.0.
 */
export function createCodexAppServerClient({
  bin,
  cwd,
  env,
  args = [],
  clientVersion = "0.2.85",
  initTimeoutMs = 15_000,
  onNotification,
  onServerRequest,
  onClose,
  onStderr,
} = {}) {
  const child = spawnBinary(bin, ["app-server", ...args], {
    cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  child.stdin?.on("error", () => {});

  const pending = new Map();
  let rpcId = 1;
  let stdoutBuf = "";
  let stderrBuf = "";
  let alive = true;
  let initialized = false;
  let initResult = undefined;
  let closed = false;

  const stderrTail = () => {
    const tail = stderrBuf.trim();
    if (tail.length <= 2000) return tail;
    const cut = tail.slice(-2000);
    const nl = cut.indexOf("\n");
    return `…${detachString(nl === -1 ? cut : cut.slice(nl + 1))}`;
  };

  const writeRecord = (record) => {
    if (!alive || closed) return false;
    try {
      child.stdin.write(`${JSON.stringify(record)}\n`);
      return true;
    } catch {
      return false;
    }
  };

  const failPending = (reason) => {
    if (!pending.size) return;
    const tail = stderrTail();
    const message = tail && !String(reason).includes(tail) ? `${reason}: ${tail}` : String(reason);
    for (const [id, waiter] of pending) {
      pending.delete(id);
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.reject(new Error(message));
    }
  };

  const handleParsed = (msg) => {
    if (!msg || typeof msg !== "object") return;
    if (msg.id !== undefined && typeof msg.method === "string") {
      if (typeof onServerRequest === "function") {
        onServerRequest(msg);
      } else {
        writeRecord({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Unhandled server request: ${msg.method}` } });
      }
      return;
    }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const waiter = pending.get(msg.id);
      pending.delete(msg.id);
      if (waiter.timer) clearTimeout(waiter.timer);
      if (msg.error) {
        const err = new Error(msg.error.message || JSON.stringify(msg.error));
        err.code = msg.error.code;
        err.data = msg.error.data;
        waiter.reject(err);
      } else {
        try {
          waiter.onResult?.(msg.result);
          waiter.resolve(msg.result);
        } catch (error) {
          waiter.reject(error);
        }
      }
      return;
    }
    if (typeof msg.method === "string") {
      onNotification?.(msg);
    }
  };

  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");

  // Strict LF-only NDJSON framing (INV-13): U+2028 / U+2029 remain intact inside JSON strings.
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
          handleParsed(JSON.parse(line));
        } catch {}
      }
    }
    stdoutBuf = detachRemainder(buf, pos);
  });

  child.stderr.on("data", (chunk) => {
    const next = stderrBuf + chunk;
    stderrBuf = next.length > 8000 ? detachSlice(next, -8000, undefined, 0) : next;
    onStderr?.(chunk);
  });

  const markClosed = (reason, code, signal) => {
    if (!alive) return;
    alive = false;
    if (stdoutBuf.trim()) {
      try {
        handleParsed(JSON.parse(stdoutBuf.trim()));
      } catch {}
    }
    stdoutBuf = "";
    const stderr = stderrTail();
    failPending(reason);
    stderrBuf = "";
    onClose?.({ reason, code, signal, stderr });
  };

  child.on("error", (err) => {
    markClosed(`codex app-server failed to start (${err instanceof Error ? err.message : String(err)})`, null, null);
  });

  child.on("close", (code, signal) => {
    markClosed(`codex app-server exited (code ${code ?? "null"}${signal ? `, signal ${signal}` : ""})`, code, signal);
  });

  const request = (method, params, timeoutMs = 60_000, onResult) => {
    if (!alive || closed) {
      return Promise.reject(new Error("codex app-server is not running"));
    }
    const id = rpcId++;
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, onResult, timer: undefined };
      pending.set(id, waiter);
      if (timeoutMs > 0) {
        waiter.timer = setTimeout(() => {
          if (pending.delete(id)) {
            const err = new Error(`codex app-server ${method} timed out`);
            err.codexTimeout = true;
            reject(err);
          }
        }, timeoutMs);
        waiter.timer.unref?.();
      }
      const payload = params !== undefined ? { jsonrpc: "2.0", id, method, params } : { jsonrpc: "2.0", id, method };
      if (!writeRecord(payload)) {
        if (waiter.timer) clearTimeout(waiter.timer);
        pending.delete(id);
        reject(new Error(`codex app-server write failed for ${method}`));
      }
    });
  };

  const notify = (method, params) => {
    const payload = params !== undefined ? { jsonrpc: "2.0", method, params } : { jsonrpc: "2.0", method };
    return writeRecord(payload);
  };

  const respond = (id, result) => writeRecord({ jsonrpc: "2.0", id, result });

  const respondError = (id, code, message, data) =>
    writeRecord({
      jsonrpc: "2.0",
      id,
      error: { code, message, ...(data !== undefined ? { data } : {}) },
    });

  const initialize = async () => {
    const result = await request(
      "initialize",
      {
        clientInfo: {
          name: "pipi",
          title: "pipi",
          version: clientVersion,
        },
        capabilities: {
          experimentalApi: true,
        },
      },
      initTimeoutMs,
    );
    initialized = true;
    initResult = result;
    notify("initialized");
    return result;
  };

  const close = (reason = "codex app-server closed", signal = "SIGKILL") => {
    if (closed) return;
    closed = true;
    alive = false;
    failPending(reason);
    try {
      child.stdin?.end();
    } catch {}
    killProcessTree(child, signal);
  };

  return {
    initialize,
    request,
    notify,
    respond,
    respondError,
    close,
    stderrTail,
    get alive() {
      return alive && !closed;
    },
    get initialized() {
      return initialized;
    },
    get initResult() {
      return initResult;
    },
    get pid() {
      return child.pid;
    },
  };
}
