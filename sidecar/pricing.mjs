// Public API-equivalent reference pricing (USD per 1M tokens) for models whose
// engine did not report a dollar cost (`unpriced` or `cost === 0`).
//
// Strict honesty rules:
// - A curated, offline snapshot (`PRICING_SNAPSHOT_DATE`); no network, no fuzzy matching.
// - Resolution is deterministic: exact key, an evidenced alias, or an exact key after
//   stripping known effort/date suffixes one segment at a time.
// - Models that must not be guessed are classified instead of priced: Devin's own
//   `swe-*` models (`no-public-price`), routing labels (`default`, `adaptive`, …),
//   two-model `fusion-*` combinations (`composite`), local runtimes, and `:free` tags.
//   Their tokens stay transparently counted in `unpriced`.
//
// Sources per group: L = LiteLLM, M = models.dev, O = OpenRouter, P = pi-ai provider data.
// An entry needs two agreeing sources or one first-party source.

/**
 * Reference price rates in USD per 1M tokens. A missing `cacheWrite` means no
 * published write premium: cache writes are charged at the input rate.
 * @typedef {{ input: number, output: number, cacheRead: number, cacheWrite?: number }} ModelPrice
 */

/** @typedef {"priced"|"routing"|"composite"|"no-public-price"|"local"|"free"|"unmatched"} PriceStatus */

/** Day the snapshot below was cross-checked. */
export const PRICING_SNAPSHOT_DATE = "2026-12-15";

const claude = (input, output) => ({
  input,
  output,
  cacheRead: Math.round(input * 100) / 1000,
  cacheWrite: Math.round(input * 1250) / 1000,
});

/** `[input, output, cacheRead, cacheWrite?]` → `ModelPrice`. */
const rate = (input, output, cacheRead, cacheWrite) =>
  cacheWrite === undefined ? { input, output, cacheRead } : { input, output, cacheRead, cacheWrite };

/** @type {Record<string, ModelPrice>} */
export const MODEL_PRICES = {
  // Anthropic Claude — L M P (Fable 5.2), L P (Opus 5.5, Sonnet 5.5, Fable 5), L (rest)
  "claude-fable-5-2": rate(8, 40, 0.2, 10),
  "claude-fable-5-1": rate(10, 50, 0.25, 12.5),
  "claude-fable-5": rate(10, 50, 1, 12.5),
  "claude-opus-5-5": rate(4, 20, 0.2, 5),
  "claude-opus-5": claude(5, 25),
  "claude-opus-4-8": claude(5, 25),
  "claude-opus-4-7": claude(5, 25),
  "claude-opus-4-6": claude(5, 25),
  "claude-opus-4-5": claude(5, 25),
  "claude-opus-4-1": claude(15, 75),
  "claude-opus-4": claude(15, 75),
  "claude-sonnet-5-5": rate(2, 10, 0.1, 2.5),
  "claude-sonnet-5": rate(2, 10, 0.2, 2.5),
  "claude-sonnet-4-6": claude(3, 15),
  "claude-sonnet-4-5": claude(3, 15),
  "claude-sonnet-4": claude(3, 15),
  "claude-haiku-5-5": rate(0.1, 0.5, 0.01, 0.125),
  "claude-haiku-4-5": claude(1, 5),
  "claude-3-7-sonnet": claude(3, 15),
  "claude-3-5-sonnet": claude(3, 15),
  "claude-3-5-haiku": claude(0.8, 4),
  "claude-3-opus": claude(15, 75),

  // OpenAI GPT-6 — L M O P (6.3/6.2 Astra, 6.2/6.1 Sol), L (rest)
  "gpt-6-3-astra": rate(8, 40, 0.4, 10),
  "gpt-6-2-astra": rate(8, 40, 0.4, 10),
  "gpt-6-astra": rate(10, 50, 1, 12.5),
  "gpt-6-2-sol": rate(2, 10, 0.1, 2.5),
  "gpt-6-1-sol": rate(2, 10, 0.1, 2.5),
  "gpt-6-sol": rate(2, 10, 0.2, 2.5),
  "gpt-6-1-terra": rate(1, 5, 0.05, 1.25),
  "gpt-6-luna": rate(0.1, 0.5, 0.01, 0.125),
  // OpenAI GPT-5.x — L
  "gpt-5-6": rate(5, 30, 0.5, 6.25),
  "gpt-5-6-sol": rate(5, 30, 0.5, 6.25),
  "gpt-5-6-terra": rate(2, 12, 0.2, 2.5),
  "gpt-5-6-luna": rate(0.2, 1.2, 0.02, 0.25),
  "gpt-5-5": rate(5, 30, 0.5),
  // OpenAI GPT-4/5, reasoning, and Codex — previous snapshot, matches L
  "gpt-4o": { input: 2.5, output: 10, cacheRead: 1.25, cacheWrite: 0 },
  "gpt-4o-mini": { input: 0.15, output: 0.6, cacheRead: 0.075, cacheWrite: 0 },
  "gpt-4-1": { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 0 },
  "gpt-4-1-mini": { input: 0.4, output: 1.6, cacheRead: 0.1, cacheWrite: 0 },
  "gpt-4-1-nano": { input: 0.1, output: 0.4, cacheRead: 0.025, cacheWrite: 0 },
  "o1": { input: 15, output: 60, cacheRead: 7.5, cacheWrite: 0 },
  "o1-mini": { input: 1.1, output: 4.4, cacheRead: 0.55, cacheWrite: 0 },
  "o3": { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 0 },
  "o3-mini": { input: 1.1, output: 4.4, cacheRead: 0.55, cacheWrite: 0 },
  "o3-pro": { input: 20, output: 80, cacheRead: 0, cacheWrite: 0 },
  "o4-mini": { input: 1.1, output: 4.4, cacheRead: 0.275, cacheWrite: 0 },
  "gpt-5": { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 },
  "gpt-5-mini": { input: 0.25, output: 2, cacheRead: 0.025, cacheWrite: 0 },
  "gpt-5-nano": { input: 0.05, output: 0.4, cacheRead: 0.005, cacheWrite: 0 },
  "gpt-5-pro": { input: 15, output: 120, cacheRead: 0, cacheWrite: 0 },
  "gpt-5-codex": { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 },
  "gpt-5-1": { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 },
  "gpt-5-1-codex": { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 },
  "gpt-5-1-codex-mini": { input: 0.25, output: 2, cacheRead: 0.025, cacheWrite: 0 },
  "gpt-5-1-codex-max": { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 },
  "gpt-5-2": { input: 1.75, output: 14, cacheRead: 0.175, cacheWrite: 0 },
  "gpt-5-2-codex": { input: 1.75, output: 14, cacheRead: 0.175, cacheWrite: 0 },
  "gpt-5-2-pro": { input: 21, output: 168, cacheRead: 0, cacheWrite: 0 },
  "gpt-5-3-codex": { input: 1.75, output: 14, cacheRead: 0.175, cacheWrite: 0 },
  "gpt-5-3-codex-spark": { input: 1.75, output: 14, cacheRead: 0.175, cacheWrite: 0 },
  "gpt-5-4": { input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 0 },
  "gpt-5-4-codex": { input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 0 },
  "gpt-5-4-mini": { input: 0.75, output: 4.5, cacheRead: 0.075, cacheWrite: 0 },
  "gpt-5-4-nano": { input: 0.2, output: 1.25, cacheRead: 0.02, cacheWrite: 0 },
  "gpt-5-4-pro": { input: 30, output: 180, cacheRead: 0, cacheWrite: 0 },
  "codex-mini": { input: 1.5, output: 6, cacheRead: 0.375, cacheWrite: 0 },
  "codex-mini-latest": { input: 1.5, output: 6, cacheRead: 0.375, cacheWrite: 0 },

  // Google Gemini — L M O P (Gemini 4), L M (3.1 Pro), L (rest)
  "gemini-4-neon": rate(3, 15, 0.15),
  "gemini-4-carbon": rate(4, 20, 0.2),
  "gemini-4-argon": rate(4, 20, 0.2),
  "gemini-4-hydrogen": rate(1.5, 7.5, 0.075),
  "gemini-pro-latest": rate(2, 12, 0.2),
  "gemini-3-1-pro": rate(2, 12, 0.2),
  "gemini-3-5-flash": rate(1.5, 9, 0.15),
  "gemini-flash-latest": rate(0.75, 3.75, 0.075),
  "gemini-3-8-flash": rate(0.75, 3.75, 0.075),
  "gemini-3-7-flash": rate(0.75, 3.75, 0.075),
  "gemini-3-6-flash": rate(0.75, 3.75, 0.075),
  "gemini-3-1-flash-lite": rate(0.25, 1.5, 0.025),
  "gemini-3-flash": rate(0.5, 3, 0.05),
  // Gemini 2.x / 3 Pro — previous snapshot
  "gemini-3-pro": { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 0 },
  "gemini-2-5-pro": { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 },
  "gemini-2-5-flash": { input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0 },
  "gemini-2-5-flash-lite": { input: 0.1, output: 0.4, cacheRead: 0.01, cacheWrite: 0 },
  "gemini-2-0-flash": { input: 0.1, output: 0.4, cacheRead: 0.025, cacheWrite: 0 },
  "gemini-2-0-flash-lite": { input: 0.075, output: 0.3, cacheRead: 0, cacheWrite: 0 },

  // DeepSeek — L P (V4), L (chat/reasoner/V3.2), previous snapshot (V3, V3.1, R1)
  "deepseek-flash": rate(0.3, 1.2, 0.006, 0),
  "deepseek-v4-flash": rate(0.3, 1.2, 0.006, 0),
  "deepseek-v4-pro": rate(1.32, 3.96, 0.044, 0),
  "deepseek-chat": rate(0.28, 0.42, 0.028, 0),
  "deepseek-reasoner": rate(0.28, 0.42, 0.028, 0),
  "deepseek-v3-2": rate(0.28, 0.42, 0.028, 0),
  "deepseek-v3-1": { input: 0.28, output: 0.42, cacheRead: 0.028, cacheWrite: 0 },
  "deepseek-v3": { input: 0.28, output: 0.42, cacheRead: 0.028, cacheWrite: 0 },
  "deepseek-r1": { input: 0.55, output: 2.19, cacheRead: 0.14, cacheWrite: 0 },

  // Qwen — L (3.7/3.8), previous snapshot (rest)
  "qwen3-8-max": rate(2, 6, 0.25),
  "qwen3-7-max": rate(2.5, 7.5, 0.5, 3.125),
  "qwen3-8-flash": rate(0.15, 0.47, 0.016, 0.2),
  "qwen3-coder": { input: 1, output: 5, cacheRead: 0.2, cacheWrite: 0 },
  "qwen3-coder-plus": { input: 1, output: 5, cacheRead: 0.2, cacheWrite: 0 },
  "qwen-coder-plus": { input: 1, output: 5, cacheRead: 0.2, cacheWrite: 0 },
  "qwen3-max": { input: 1.6, output: 6.4, cacheRead: 0.32, cacheWrite: 0 },
  "qwen-max": { input: 1.6, output: 6.4, cacheRead: 0.32, cacheWrite: 0 },
  "qwen3-5-plus": { input: 0.4, output: 1.2, cacheRead: 0.08, cacheWrite: 0 },
  "qwen-plus": { input: 0.4, output: 1.2, cacheRead: 0.08, cacheWrite: 0 },
  "qwen3-flash": { input: 0.05, output: 0.2, cacheRead: 0.01, cacheWrite: 0 },
  "qwen-flash": { input: 0.05, output: 0.2, cacheRead: 0.01, cacheWrite: 0 },
  "qwen-turbo": { input: 0.05, output: 0.2, cacheRead: 0.01, cacheWrite: 0 },

  // Kimi (Moonshot) — L (K3 cacheWrite from L; P lists 0), previous snapshot (K2)
  "kimi-k3": rate(3, 15, 0.3, 3),
  "kimi-k3-1-pro": rate(2, 10, 0.2, 2),
  "kimi-k2-7-code": rate(0.95, 4, 0.19),
  "kimi-k2-6": rate(0.95, 4, 0.16),
  "kimi-k2-5": rate(0.6, 3, 0.1),
  "kimi-k2": { input: 0.6, output: 2.5, cacheRead: 0.15, cacheWrite: 0 },
  "kimi-k2-thinking": { input: 0.6, output: 2.5, cacheRead: 0.15, cacheWrite: 0 },

  // GLM (Zhipu) — L (GLM-5.x), previous snapshot (GLM-4.x)
  "glm-5-4": rate(1.4, 4.4, 0.26, 0),
  "glm-5-3": rate(1.4, 4.4, 0.26, 0),
  "glm-5-2": rate(1.4, 4.4, 0.26, 0),
  "glm-5-1": rate(1.4, 4.4, 0.26, 0),
  "glm-5": rate(1, 3.2, 0.2, 0),
  "glm-5-3-flash": rate(0.15, 0.5, 0.03, 0),
  "glm-4-5": { input: 0.6, output: 2.2, cacheRead: 0.11, cacheWrite: 0 },
  "glm-4-6": { input: 0.6, output: 2.2, cacheRead: 0.11, cacheWrite: 0 },
  "glm-4-7": { input: 0.6, output: 2.2, cacheRead: 0.11, cacheWrite: 0 },
  "glm-4-5-air": { input: 0.2, output: 1.1, cacheRead: 0.03, cacheWrite: 0 },
  "glm-4-air": { input: 0.2, output: 1.1, cacheRead: 0.03, cacheWrite: 0 },
  "glm-4-7-flash": { input: 0.2, output: 1.1, cacheRead: 0.03, cacheWrite: 0 },

  // MiniMax — L
  "minimax-m3": rate(0.3, 1.2, 0.06),
  "minimax-m3-1-flash": rate(0.15, 0.6, 0.015),
  "minimax-m2-5": rate(0.3, 1.2, 0.03, 0.375),
  "minimax-m2-1": rate(0.3, 1.2, 0.03, 0.375),
  "minimax-m2": rate(0.3, 1.2, 0.03, 0.375),

  // Grok (xAI) — L (4.x), previous snapshot (rest)
  "grok-4-6": rate(2, 6, 0.5),
  "grok-4-5": rate(2, 6, 0.3),
  "grok-4-3": rate(1.25, 2.5, 0.2),
  "grok-4-20": rate(1.25, 2.5, 0.2),
  "grok-3": { input: 3, output: 15, cacheRead: 0.75, cacheWrite: 0 },
  "grok-4": { input: 3, output: 15, cacheRead: 0.75, cacheWrite: 0 },
  "grok-3-mini": { input: 0.3, output: 0.5, cacheRead: 0.075, cacheWrite: 0 },
  "grok-4-fast": { input: 0.2, output: 0.5, cacheRead: 0.05, cacheWrite: 0 },
  "grok-code-fast": { input: 0.2, output: 1.5, cacheRead: 0.02, cacheWrite: 0 },
  "grok-code-fast-1": { input: 0.2, output: 1.5, cacheRead: 0.02, cacheWrite: 0 },
};

/** Exact lowercase ids → snapshot key, each with evidence. */
const ALIASES = {
  // Antigravity catalog display names "Orchestrator (Neon/Carbon/Argon)"
  "gemini-pro-orchestrator-neon": "gemini-4-neon",
  "gemini-pro-orchestrator": "gemini-4-carbon",
  "gemini-pro-orchestrator-argon": "gemini-4-argon",
  // Devin catalog "Claude 5 Fable"
  "claude-5-fable": "claude-fable-5",
  // missuo/tokens aliases.rs
  k3: "kimi-k3",
  "k3-256k": "kimi-k3",
  // LiteLLM prices `deepseek-flash` and `deepseek-v4-flash` identically
  "deepseek-flash-latest": "deepseek-v4-flash",
};

const LOCAL_PROVIDERS = new Set(["ollama", "lmstudio", "llamacpp", "llama.cpp", "vllm", "mlx", "localai", "jan", "local"]);
const ROUTING_LABELS = new Set(["default", "auto", "adaptive", "router", "unknown", "none", "synthetic", "<synthetic>"]);
/** Devin's own models: no public API price, never borrowed across versions. */
const NO_PUBLIC_PRICE = /^swe-\d/;
/**
 * One trailing effort/date/revision segment. SKU words (`mini`, `nano`, `pro`, `flash`,
 * `lite`, `fast`, `codex`, `turbo`, `air`) are never stripped; `max` is safe because
 * every candidate is checked for an exact key before it is stripped further.
 */
const VARIANT_SUFFIX = /-(?:minimal|low|medium|high|xhigh|max|none|priority|thinking|preview|latest|exp|exacto|1m|v\d+|0\d{2}|\d{4}-\d{2}-\d{2}|\d{8}|\d{4})$/;
const MAX_VARIANT_STRIPS = 4;

/**
 * Steps shared by the resolver and `normalizeModelId`: tag/gateway stripping,
 * classification of free/routing/composite ids, and canonical dash form.
 * @returns {{ status?: PriceStatus, id: string }}
 */
function canonicalize(model, provider) {
  if (typeof model !== "string") return { status: "unmatched", id: "" };
  let s = model.trim().toLowerCase();
  if (!s) return { status: "unmatched", id: "" };
  if (typeof provider === "string" && LOCAL_PROVIDERS.has(provider.trim().toLowerCase())) return { status: "local", id: s };

  const colon = s.indexOf(":");
  if (colon >= 0) {
    const tag = s.slice(colon + 1);
    if (tag === "free" || tag.endsWith("-free")) return { status: "free", id: s };
    s = s.slice(0, colon);
  }
  const at = s.indexOf("@");
  if (at >= 0) s = s.slice(0, at);
  s = s.replace(/\s*(?:\[1m\]|\([^)]*\))$/, "");

  const slash = s.lastIndexOf("/");
  if (slash >= 0) s = s.slice(slash + 1);
  if (!s) return { status: "unmatched", id: "" };
  if (s === "free" || s.endsWith("-free")) return { status: "free", id: s };
  if (ROUTING_LABELS.has(s)) return { status: "routing", id: s };
  if (s.startsWith("fusion-") || s.includes("-sidekick-")) return { status: "composite", id: s };

  s = s.replace(/[._]/g, "-");
  // `claude-4-5-sonnet` → `claude-sonnet-4-5`; Claude 3.x keeps its legacy `claude-3-5-sonnet` layout.
  const flipped = /^claude-(\d+(?:-\d+)?)-(opus|sonnet|haiku|fable)(.*)$/.exec(s);
  if (flipped && Number.parseInt(flipped[1], 10) >= 4) s = `claude-${flipped[2]}-${flipped[1]}${flipped[3]}`;
  return { id: s };
}

/**
 * Resolves a model id to its snapshot price, or classifies why it has none.
 * `provider` only decides whether the model runs locally; it never selects a price.
 * @returns {{ status: PriceStatus, key?: string, via?: "exact"|"alias"|"variant", price?: ModelPrice }}
 */
export function resolveModelPrice(model, provider) {
  const canonical = canonicalize(model, provider);
  if (canonical.status) return { status: canonical.status };
  let s = canonical.id;
  for (let step = 0; step <= MAX_VARIANT_STRIPS; step++) {
    const alias = ALIASES[s];
    const key = alias ?? s;
    const price = MODEL_PRICES[key];
    if (price) return { status: "priced", key, via: alias ? "alias" : step > 0 ? "variant" : "exact", price };
    if (NO_PUBLIC_PRICE.test(key)) return { status: "no-public-price" };
    const next = s.replace(VARIANT_SUFFIX, "");
    if (next === s) break;
    s = next;
  }
  return { status: "unmatched" };
}

/**
 * Canonical lookup form of a model id (gateway prefix and tags stripped, dashes for
 * dots), or `""` when the id is free, a routing label, or a model combination.
 */
export function normalizeModelId(model) {
  const canonical = canonicalize(model);
  return canonical.status ? "" : canonical.id;
}

/**
 * Returns the public API reference price in USD per 1M tokens, or `undefined`
 * when the model is unknown, free, internal, routed, or combined.
 * @returns {ModelPrice | undefined}
 */
export function lookupModelPrice(model) {
  return resolveModelPrice(model).price;
}

/**
 * Estimates USD cost and cache savings for a token tally of a given model.
 * Returns `undefined` when the model has no known public reference price.
 */
export function estimateUsageCost({ model, provider, input = 0, output = 0, cacheRead = 0, cacheWrite = 0 }) {
  const price = resolveModelPrice(model, provider).price;
  if (!price) return undefined;
  const i = Number(input) || 0;
  const o = Number(output) || 0;
  const cr = Number(cacheRead) || 0;
  const cw = Number(cacheWrite) || 0;
  const cost = (i * price.input + o * price.output + cr * price.cacheRead + cw * (price.cacheWrite ?? price.input)) / 1e6;
  const cacheSavings = (cr * Math.max(0, price.input - price.cacheRead)) / 1e6;
  return { cost, cacheSavings };
}
