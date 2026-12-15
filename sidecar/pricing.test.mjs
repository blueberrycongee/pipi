import assert from "node:assert/strict";
import test from "node:test";
import { estimateUsageCost, lookupModelPrice, normalizeModelId, PRICING_SNAPSHOT_DATE, resolveModelPrice } from "./pricing.mjs";

test("lookupModelPrice normalizes provider prefixes, date/effort suffixes, and dot/dash versions", () => {
  assert.deepEqual(lookupModelPrice("anthropic/claude-sonnet-4-5-20250929"), { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 });
  assert.deepEqual(lookupModelPrice("openrouter/anthropic/claude-opus-4.6-thinking"), { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 });
  assert.deepEqual(lookupModelPrice("claude-4-5-haiku"), { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 });
  assert.deepEqual(lookupModelPrice("claude-3-5-sonnet-20241022"), { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 });
  assert.deepEqual(lookupModelPrice("openai/gpt-5.3-codex-high"), { input: 1.75, output: 14, cacheRead: 0.175, cacheWrite: 0 });
  assert.deepEqual(lookupModelPrice("google/gemini-3-pro-high"), { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 0 });
  assert.deepEqual(lookupModelPrice("deepseek/deepseek-v3.2"), { input: 0.28, output: 0.42, cacheRead: 0.028, cacheWrite: 0 });
  // Moonshot kimi-k2-0905 and Z.ai GLM-4.7 list prices are unchanged in the 2026-12-15 snapshot (L).
  assert.deepEqual(lookupModelPrice("kimi-k2-0905"), { input: 0.6, output: 2.5, cacheRead: 0.15, cacheWrite: 0 });
  assert.deepEqual(lookupModelPrice("glm-4.7"), { input: 0.6, output: 2.2, cacheRead: 0.11, cacheWrite: 0 });
  assert.deepEqual(lookupModelPrice("grok-code-fast-1"), { input: 0.2, output: 1.5, cacheRead: 0.02, cacheWrite: 0 });
});

test("resolveModelPrice hits the 2026-12-15 snapshot exactly, by alias, or after stripping a variant suffix", () => {
  assert.equal(PRICING_SNAPSHOT_DATE, "2026-12-15");
  const neon = { input: 3, output: 15, cacheRead: 0.15 };
  assert.deepEqual(resolveModelPrice("gemini-4-neon"), { status: "priced", key: "gemini-4-neon", via: "exact", price: neon });
  assert.deepEqual(resolveModelPrice("google/gemini-4-neon"), { status: "priced", key: "gemini-4-neon", via: "exact", price: neon });
  assert.deepEqual(resolveModelPrice("gemini-4-neon-high"), { status: "priced", key: "gemini-4-neon", via: "variant", price: neon });

  assert.deepEqual(resolveModelPrice("gemini-pro-orchestrator-neon"), { status: "priced", key: "gemini-4-neon", via: "alias", price: neon });
  const carbon = resolveModelPrice("gemini-pro-orchestrator");
  assert.equal(carbon.key, "gemini-4-carbon");
  assert.equal(carbon.via, "alias");
  assert.equal(resolveModelPrice("gemini-pro-orchestrator-argon").key, "gemini-4-argon");

  const astra = { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 };
  assert.deepEqual(resolveModelPrice("gpt-6.3-astra").price, astra);
  assert.equal(resolveModelPrice("gpt-6.3-astra").key, "gpt-6-3-astra");
  assert.deepEqual(resolveModelPrice("gpt-6-2-astra-medium"), { status: "priced", key: "gpt-6-2-astra", via: "variant", price: astra });
  assert.deepEqual(resolveModelPrice("openai/gpt-6.2-sol").price, { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 });

  assert.deepEqual(resolveModelPrice("claude-opus-5-5-medium").price, { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 });
  assert.equal(resolveModelPrice("anthropic/claude-4-5-sonnet").key, "claude-sonnet-4-5");
  assert.equal(resolveModelPrice("claude-5-fable-medium").key, "claude-fable-5");

  // Intentional change: Fable now has a public price agreed by LiteLLM, models.dev, and pi-ai.
  assert.deepEqual(resolveModelPrice("claude-fable-5-2"), {
    status: "priced",
    key: "claude-fable-5-2",
    via: "exact",
    price: { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
  });
  assert.equal(resolveModelPrice("claude-fable-5-2-medium").key, "claude-fable-5-2");

  assert.equal(resolveModelPrice("kimi-k3").key, "kimi-k3");
  assert.deepEqual(resolveModelPrice("k3"), { status: "priced", key: "kimi-k3", via: "alias", price: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3 } });
  // Corrected from the previous snapshot's 0.28/0.42 `deepseek-v4` guess (L P).
  assert.deepEqual(resolveModelPrice("deepseek-v4-flash").price, { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 });
});

test("resolveModelPrice classifies models it must not price instead of guessing", () => {
  for (const model of ["swe-2-1-medium", "swe-2-high", "swe-2-flash-medium", "swe-2-1", "swe-2", "swe-1", "swe-1.6"]) {
    assert.deepEqual(resolveModelPrice(model), { status: "no-public-price" }, model);
  }
  for (const model of ["default", "adaptive", "auto", "unknown", "<synthetic>"]) {
    assert.deepEqual(resolveModelPrice(model), { status: "routing" }, model);
  }
  assert.deepEqual(resolveModelPrice("fusion-gpt-6-3-astra-high-sidekick-swe-2-1-medium"), { status: "composite" });
  assert.deepEqual(resolveModelPrice("fusion-claude-fable-5-2-medium-swe-2-medium"), { status: "composite" });
  assert.deepEqual(resolveModelPrice("qwen3-coder", "ollama"), { status: "local" });
  assert.deepEqual(resolveModelPrice("qwen/qwen3-coder:free"), { status: "free" });
  assert.deepEqual(resolveModelPrice("internal-secret-model-x"), { status: "unmatched" });
  assert.deepEqual(resolveModelPrice(""), { status: "unmatched" });
});

test("resolveModelPrice never folds a distinct SKU or premium mode into a base price", () => {
  assert.equal(resolveModelPrice("gpt-5-4-mini").key, "gpt-5-4-mini");
  assert.equal(resolveModelPrice("gemini-3-1-flash-lite").key, "gemini-3-1-flash-lite");
  assert.equal(resolveModelPrice("gemini-3.1-flash-lite-preview").key, "gemini-3-1-flash-lite");
  assert.deepEqual(resolveModelPrice("gpt-6-2-sol-fast"), { status: "unmatched" });
  assert.deepEqual(resolveModelPrice("qwen3-max"), { status: "priced", key: "qwen3-max", via: "exact", price: lookupModelPrice("qwen3-max") });
  assert.equal(resolveModelPrice("gpt-5-1-codex-max").key, "gpt-5-1-codex-max");
});

test("lookupModelPrice strictly refuses to fabricate prices for free, internal, or unknown models", () => {
  for (const model of ["", "default", "unknown", "<synthetic>", "swe-2-1", "swe-2", "swe-1", "qwen/qwen3-coder:free", "mock-1", "internal-secret-model-x", "fusion-gpt-6-3-astra-high-sidekick-swe-2-1-medium"]) {
    assert.equal(lookupModelPrice(model), undefined, `expected ${model || "<empty>"} to remain unpriced`);
  }
  assert.equal(normalizeModelId("openrouter/deepseek/deepseek-r1:free"), "");
  assert.equal(normalizeModelId("Anthropic/Claude-4.5-Sonnet"), "claude-sonnet-4-5");
});

test("estimateUsageCost computes exact USD cost and cache savings", () => {
  const est = estimateUsageCost({
    model: "claude-sonnet-4-5",
    input: 1_000_000,
    output: 100_000,
    cacheRead: 2_000_000,
    cacheWrite: 400_000,
  });
  assert.ok(est);
  // 1M*3 + 0.1M*15 + 2M*0.3 + 0.4M*3.75 = 3 + 1.5 + 0.6 + 1.5 = 6.6
  assert.ok(Math.abs(est.cost - 6.6) < 1e-9);
  // cacheSavings = 2M * (3 - 0.3) / 1M = 5.4
  assert.ok(Math.abs(est.cacheSavings - 5.4) < 1e-9);
  assert.equal(estimateUsageCost({ model: "swe-2-1", input: 1000, output: 500 }), undefined);
});

test("estimateUsageCost charges cache writes at the input rate when no write price is published", () => {
  const gemini = estimateUsageCost({ model: "gemini-4-neon", cacheWrite: 1_000_000 });
  assert.ok(gemini);
  assert.ok(Math.abs(gemini.cost - 3) < 1e-9);
  const opus = estimateUsageCost({ model: "claude-opus-5-5", cacheWrite: 1_000_000 });
  assert.ok(opus);
  assert.ok(Math.abs(opus.cost - 5) < 1e-9);
  assert.equal(estimateUsageCost({ model: "qwen3-coder", provider: "ollama", input: 1000 }), undefined);
});
