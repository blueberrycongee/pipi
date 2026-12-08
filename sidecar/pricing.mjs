// Public API-equivalent reference pricing (USD per 1M tokens) for models whose
// engine did not report a dollar cost (`unpriced` or `cost === 0`).
//
// Strict honesty rules:
// - Never guess prices for unrecognized, internal, custom, or explicitly free
//   models (`default`, `unknown`, `<synthetic>`, `swe-2-1`, `swe-2`, `*:free`, etc.).
// - Return `undefined` so those tokens remain transparently counted in `unpriced`.

/**
 * Reference price rates in USD per 1M tokens.
 * @typedef {{ input: number, output: number, cacheRead: number, cacheWrite: number }} ModelPrice
 */

const claude = (input, output) => ({
  input,
  output,
  cacheRead: Math.round(input * 100) / 1000,
  cacheWrite: Math.round(input * 1250) / 1000,
});

/** @type {Record<string, ModelPrice>} */
export const MODEL_PRICES = {
  // Anthropic Claude
  "claude-3-5-haiku": claude(0.8, 4),
  "claude-3-5-sonnet": claude(3, 15),
  "claude-3-7-sonnet": claude(3, 15),
  "claude-3-opus": claude(15, 75),
  "claude-haiku-4": claude(1, 5),
  "claude-haiku-4-5": claude(1, 5),
  "claude-haiku-4-6": claude(1, 5),
  "claude-haiku-4-7": claude(1, 5),
  "claude-haiku-4-8": claude(1, 5),
  "claude-haiku-5": claude(1, 5),
  "claude-sonnet-4": claude(3, 15),
  "claude-sonnet-4-5": claude(3, 15),
  "claude-sonnet-4-6": claude(3, 15),
  "claude-sonnet-4-7": claude(3, 15),
  "claude-sonnet-4-8": claude(3, 15),
  "claude-sonnet-5": claude(3, 15),
  "claude-opus-4": claude(15, 75),
  "claude-opus-4-1": claude(15, 75),
  "claude-opus-4-5": claude(5, 25),
  "claude-opus-4-6": claude(5, 25),
  "claude-opus-4-7": claude(5, 25),
  "claude-opus-4-8": claude(5, 25),
  "claude-opus-5": claude(5, 25),

  // OpenAI GPT, Reasoning, and Codex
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

  // Google Gemini
  "gemini-2-0-flash": { input: 0.1, output: 0.4, cacheRead: 0.025, cacheWrite: 0 },
  "gemini-2-0-flash-lite": { input: 0.075, output: 0.3, cacheRead: 0, cacheWrite: 0 },
  "gemini-2-5-pro": { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 },
  "gemini-2-5-flash": { input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0 },
  "gemini-2-5-flash-lite": { input: 0.1, output: 0.4, cacheRead: 0.01, cacheWrite: 0 },
  "gemini-3-pro": { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 0 },
  "gemini-3-1-pro": { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 0 },
  "gemini-3-flash": { input: 0.5, output: 3, cacheRead: 0.05, cacheWrite: 0 },
  "gemini-3-1-flash": { input: 0.5, output: 3, cacheRead: 0.05, cacheWrite: 0 },
  "gemini-3-1-flash-lite": { input: 0.25, output: 1.5, cacheRead: 0.025, cacheWrite: 0 },
  "gemini-4-pro": { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 0 },
  "gemini-4-flash": { input: 0.5, output: 3, cacheRead: 0.05, cacheWrite: 0 },

  // DeepSeek
  "deepseek-chat": { input: 0.28, output: 0.42, cacheRead: 0.028, cacheWrite: 0 },
  "deepseek-v3": { input: 0.28, output: 0.42, cacheRead: 0.028, cacheWrite: 0 },
  "deepseek-v3-1": { input: 0.28, output: 0.42, cacheRead: 0.028, cacheWrite: 0 },
  "deepseek-v3-2": { input: 0.28, output: 0.42, cacheRead: 0.028, cacheWrite: 0 },
  "deepseek-v4": { input: 0.28, output: 0.42, cacheRead: 0.028, cacheWrite: 0 },
  "deepseek-reasoner": { input: 0.55, output: 2.19, cacheRead: 0.14, cacheWrite: 0 },
  "deepseek-r1": { input: 0.55, output: 2.19, cacheRead: 0.14, cacheWrite: 0 },

  // Qwen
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

  // Kimi (Moonshot)
  "kimi-k2": { input: 0.6, output: 2.5, cacheRead: 0.15, cacheWrite: 0 },
  "kimi-k2-thinking": { input: 0.6, output: 2.5, cacheRead: 0.15, cacheWrite: 0 },
  "kimi-k2-5": { input: 0.6, output: 2.5, cacheRead: 0.15, cacheWrite: 0 },

  // GLM (Zhipu)
  "glm-4-5": { input: 0.6, output: 2.2, cacheRead: 0.11, cacheWrite: 0 },
  "glm-4-6": { input: 0.6, output: 2.2, cacheRead: 0.11, cacheWrite: 0 },
  "glm-4-7": { input: 0.6, output: 2.2, cacheRead: 0.11, cacheWrite: 0 },
  "glm-5": { input: 0.6, output: 2.2, cacheRead: 0.11, cacheWrite: 0 },
  "glm-4-5-air": { input: 0.2, output: 1.1, cacheRead: 0.03, cacheWrite: 0 },
  "glm-4-air": { input: 0.2, output: 1.1, cacheRead: 0.03, cacheWrite: 0 },
  "glm-4-7-flash": { input: 0.2, output: 1.1, cacheRead: 0.03, cacheWrite: 0 },

  // Grok (xAI)
  "grok-3": { input: 3, output: 15, cacheRead: 0.75, cacheWrite: 0 },
  "grok-4": { input: 3, output: 15, cacheRead: 0.75, cacheWrite: 0 },
  "grok-3-mini": { input: 0.3, output: 0.5, cacheRead: 0.075, cacheWrite: 0 },
  "grok-4-fast": { input: 0.2, output: 0.5, cacheRead: 0.05, cacheWrite: 0 },
  "grok-code-fast": { input: 0.2, output: 1.5, cacheRead: 0.02, cacheWrite: 0 },
  "grok-code-fast-1": { input: 0.2, output: 1.5, cacheRead: 0.02, cacheWrite: 0 },
};

const EXPLICIT_UNPRICED = new Set([
  "default",
  "unknown",
  "<synthetic>",
  "synthetic",
  "auto",
  "none",
  "swe-2",
  "swe-2-1",
  "swe-1",
  "swe-1-5",
  "free",
]);

const VARIANT_SUFFIXES = /(?:-(?:xhigh|high|medium|low|minimal|none|thinking|fast|preview|latest|1m|exacto|turbo-preview|\d{8}|\d{4}-\d{2}-\d{2}|0\d{2}))+$/g;

/**
 * Normalizes a model identifier into a canonical lookup key, or `""` when the
 * model is explicitly free/unattributed/internal and must stay unpriced.
 */
export function normalizeModelId(model) {
  if (typeof model !== "string") return "";
  let s = model.trim().toLowerCase();
  if (!s) return "";

  // Strip tag qualifiers like `:free`, `:thinking`, `@20251101`
  const colon = s.indexOf(":");
  if (colon >= 0) {
    const tag = s.slice(colon + 1);
    if (tag === "free" || tag.endsWith("-free")) return "";
    s = s.slice(0, colon);
  }
  const at = s.indexOf("@");
  if (at >= 0) s = s.slice(0, at);

  // Strip provider/gateway prefixes (`anthropic/...`, `openrouter/anthropic/...`)
  const slash = s.lastIndexOf("/");
  if (slash >= 0) s = s.slice(slash + 1);

  // Explicit free / unattributed / internal models never get synthetic prices
  if (!s || EXPLICIT_UNPRICED.has(s) || s.endsWith("-free") || s.startsWith("mock-") || s.startsWith("claude-fable")) {
    return "";
  }

  // Normalize dots/underscores to dashes for canonical comparison
  s = s.replace(/[._]/g, "-");

  // Normalize Anthropic `claude-4-5-sonnet` → `claude-sonnet-4-5` ordering
  const claudeFlipped = /^claude-(\d+(?:-\d+)?)-(haiku|sonnet|opus)(.*)$/.exec(s);
  if (claudeFlipped) {
    s = `claude-${claudeFlipped[2]}-${claudeFlipped[1]}${claudeFlipped[3]}`;
  }

  // Strip trailing effort/date/preview suffixes
  s = s.replace(VARIANT_SUFFIXES, "");
  // Handle `gpt-5-2-2025-12-11` where date came after version, or `-0905` MMDD suffixes on kimi
  s = s.replace(/-\d{4}$/, "");
  return s;
}

/**
 * Returns the public API reference price `{ input, output, cacheRead, cacheWrite }`
 * in USD per 1M tokens, or `undefined` if unknown / free / internal.
 * @returns {ModelPrice | undefined}
 */
export function lookupModelPrice(model) {
  const key = normalizeModelId(model);
  if (!key) return undefined;
  if (MODEL_PRICES[key]) return MODEL_PRICES[key];
  // Check progressive prefix stripping only for known suffix patterns (e.g. `claude-sonnet-4-5-v1`)
  const withoutRev = key.replace(/-v\d+$/, "");
  if (withoutRev !== key && MODEL_PRICES[withoutRev]) return MODEL_PRICES[withoutRev];
  return undefined;
}

/**
 * Estimates USD cost and cache savings for a token tally of a given model.
 * Returns `undefined` when the model has no known public reference price.
 */
export function estimateUsageCost({ model, input = 0, output = 0, cacheRead = 0, cacheWrite = 0 }) {
  const price = lookupModelPrice(model);
  if (!price) return undefined;
  const i = Number(input) || 0;
  const o = Number(output) || 0;
  const cr = Number(cacheRead) || 0;
  const cw = Number(cacheWrite) || 0;
  const cost = (i * price.input + o * price.output + cr * price.cacheRead + cw * price.cacheWrite) / 1e6;
  const cacheSavings = (cr * Math.max(0, price.input - price.cacheRead)) / 1e6;
  return { cost, cacheSavings };
}
