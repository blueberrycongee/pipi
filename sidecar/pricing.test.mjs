import assert from "node:assert/strict";
import test from "node:test";
import { estimateUsageCost, lookupModelPrice, normalizeModelId } from "./pricing.mjs";

test("lookupModelPrice normalizes provider prefixes, date/effort suffixes, and dot/dash versions", () => {
  assert.deepEqual(lookupModelPrice("anthropic/claude-sonnet-4-5-20250929"), { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 });
  assert.deepEqual(lookupModelPrice("openrouter/anthropic/claude-opus-4.6-thinking"), { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 });
  assert.deepEqual(lookupModelPrice("claude-4-5-haiku"), { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 });
  assert.deepEqual(lookupModelPrice("openai/gpt-5.3-codex-high"), { input: 1.75, output: 14, cacheRead: 0.175, cacheWrite: 0 });
  assert.deepEqual(lookupModelPrice("google/gemini-3-pro-high"), { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 0 });
  assert.deepEqual(lookupModelPrice("deepseek/deepseek-v3.2"), { input: 0.28, output: 0.42, cacheRead: 0.028, cacheWrite: 0 });
  assert.deepEqual(lookupModelPrice("kimi-k2-0905"), { input: 0.6, output: 2.5, cacheRead: 0.15, cacheWrite: 0 });
  assert.deepEqual(lookupModelPrice("glm-4.7"), { input: 0.6, output: 2.2, cacheRead: 0.11, cacheWrite: 0 });
  assert.deepEqual(lookupModelPrice("grok-code-fast-1"), { input: 0.2, output: 1.5, cacheRead: 0.02, cacheWrite: 0 });
});

test("lookupModelPrice strictly refuses to fabricate prices for free, internal, or unknown models", () => {
  for (const model of ["", "default", "unknown", "<synthetic>", "swe-2-1", "swe-2", "swe-1", "qwen/qwen3-coder:free", "mock-1", "claude-fable-5-2", "internal-secret-model-x"]) {
    assert.equal(lookupModelPrice(model), undefined, `expected ${model || "<empty>"} to remain unpriced`);
  }
  assert.equal(normalizeModelId("openrouter/deepseek/deepseek-r1:free"), "");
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
