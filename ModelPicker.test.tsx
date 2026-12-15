import { expect, open, test } from "nsh/test";
import type { Model } from "./pi/protocol";
import { effectiveThinkingLevels } from "./views/ModelPicker";

// The standalone model/thinking dropdowns these tests once drove were replaced by the
// unified engine panel (`a0bf184 refactor(engine-panel): use left icon rail and focused
// model/effort/speed pane`, `049a2a2 feat(effort): add Bayer dither EffortFader`): the
// composer trigger now shows the deduped short label, model search is an inline row that
// only mounts beyond 8 catalog entries, and thinking is a canvas-drawn fader whose slots
// are `role="radio"` buttons. These tests assert the same user-visible behaviors through
// the panel's current surface.

const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const mkModel = (provider: string, id: string, name: string): Model => ({
  id,
  name,
  api: provider,
  provider,
  reasoning: true,
  input: ["text"],
  cost: zeroCost,
});

// Nine models so pi's catalog crosses the panel's inline-search threshold.
const SEARCHY_PI_CATALOG = JSON.stringify({
  pi: {
    models: [
      mkModel("anthropic", "claude-sonnet-4-5", "Claude Sonnet 4.5"),
      mkModel("anthropic", "claude-haiku-4-5", "Claude Haiku 4.5"),
      mkModel("anthropic", "claude-opus-4-6", "Claude Opus 4.6"),
      mkModel("openai", "gpt-5.1", "GPT-5.1"),
      mkModel("openai", "gpt-5.1-mini", "GPT-5.1 Mini"),
      mkModel("openai", "o4-mini", "o4-mini"),
      mkModel("deepseek", "deepseek-chat", "DeepSeek Chat"),
      mkModel("deepseek", "deepseek-reasoner", "DeepSeek Reasoner"),
      mkModel("google", "gemini-4-neon", "Gemini 4 Neon"),
    ],
    thinkingLevels: ["off", "low", "medium", "high", "xhigh"],
  },
});

const launch = (scenario = "welcome", locale = "en-US", storage: Record<string, string> = {}) =>
  open("./Harness.tsx", { width: 1180, height: 780, platform: "macos", locale, storage: { "harness.scenario": scenario, ...storage } });

for (const zh of [false, true]) {
  const locale = zh ? "zh-CN" : "en-US";
  const configure = zh ? "配置 Pi" : "Configure Pi";
  const connect = zh ? "连接服务商后即可在此查看其模型。" : "Connect a provider to see its models here.";

  test(`a model search with no matches names the query, not provider setup (${locale})`, async () => {
    const app = await launch("welcome", locale, { "harness.catalogs": SEARCHY_PI_CATALOG });
    await app.waitFor(zh ? "text:今天要构建什么？" : "text:What are we building?");
    await app.press("id:composer-engine");
    await app.waitFor("id:composer-run-model-search");
    await app.type("id:composer-run-model-search", "nonexistent-model");
    await app.waitFor(zh ? "text:没有与“nonexistent-model”匹配的模型。" : "text:No models match “nonexistent-model”.");
    expect(app.texts()).not.toContain(connect);
    expect(app.texts()).not.toContain(configure);
    await app.press("id:composer-run-model-search-clear");
    await app.waitFor("id:composer-run-model-deepseek-chat");
    await app.type("id:composer-run-model-search", "GPT");
    await app.waitUntil(() => app.count("id:composer-run-model-gpt-5.1") === 1 && app.count("id:composer-run-model-deepseek-chat") === 0);
  });

  test(`an empty model list offers provider setup (${locale})`, async () => {
    const app = await launch("connect", locale);
    await app.waitFor(zh ? "text:连接模型以开始使用" : "text:Connect a model to begin");
    await app.press("id:composer-engine");
    await app.waitFor("id:composer-run-engine-panel");
    await app.waitFor(`text:${connect}`);
    expect(app.texts()).toContain(configure);
    // The configure action closes the popover and opens the engine's settings page.
    await app.press("id:composer-run-model-configure");
    await app.waitUntil(() => app.count("id:composer-run-engine-panel") === 0);
    await app.waitFor("text:Anthropic");
  });

  test(`the thinking fader localizes its chrome and updates the selected level (${locale})`, async () => {
    const app = await launch("welcome", locale);
    await app.waitFor(zh ? "text:今天要构建什么？" : "text:What are we building?");
    await app.press("id:composer-engine");
    await app.waitFor("id:composer-run-thinking-fader");
    // Slots are radios whose labels carry the localized reasoning chrome; pi starts on Medium.
    expect(app.accessibility("id:composer-run-thinking-medium")?.label).toBe(zh ? "思考深度: Medium" : "Reasoning: Medium");
    expect(app.accessibility("id:composer-run-thinking-medium")?.selected).toBe(true);
    await app.press("id:composer-run-thinking-high");
    await app.waitUntil(() => app.accessibility("id:composer-run-thinking-high")?.selected === true);
    expect(app.accessibility("id:composer-run-thinking-medium")?.selected).toBe(false);
    await app.keyboard.press("escape");
    await app.waitUntil(() => app.count("id:composer-run-engine-panel") === 0);
    expect(app.accessibility("id:composer-engine")?.label).toContain("High");
  });
}

test("effectiveThinkingLevels falls back to model-advertised Codex effortLevels including xhigh and none", () => {
  expect(
    effectiveThinkingLevels(["off"], { effortLevels: ["minimal", "low", "medium", "high", "xhigh"] }),
  ).toEqual(["minimal", "low", "medium", "high", "xhigh"]);
  expect(
    effectiveThinkingLevels(["off", "low", "high"], { effortLevels: ["none", "minimal", "low", "medium", "high", "xhigh"] }, true),
  ).toEqual(["none", "minimal", "low", "medium", "high", "xhigh"]);
  expect(
    effectiveThinkingLevels(["off", "minimal", "low", "medium", "high", "xhigh"], { effortLevels: ["low", "high"] }, false),
  ).toEqual(["off", "minimal", "low", "medium", "high", "xhigh"]);
  expect(
    effectiveThinkingLevels(["off"], { effortLevels: ["persistent", "ultra", "max", "high"] }),
  ).toEqual(["high", "max", "ultra", "persistent"]);
});
