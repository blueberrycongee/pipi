import { expect, open, test } from "nsh/test";

// macOS visual acceptance for the dual-wing personal agent creation dialog:
//
//   nsh test PersonaCreateLook.test.tsx --target macos

const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

const mkModel = (provider: string, id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  api: provider,
  provider,
  reasoning: true,
  input: ["text", "image"],
  cost: zeroCost,
  ...extra,
});

const MANY_PI_MODELS = [
  mkModel("anthropic", "claude-sonnet-4-6", "Claude Sonnet 4.6"),
  mkModel("anthropic", "claude-opus-4-6", "Claude Opus 4.6"),
  mkModel("anthropic", "claude-haiku-4-5", "Claude Haiku 4.5", { reasoning: false }),
  mkModel("openai", "gpt-5.4", "GPT-5.4"),
  mkModel("openai", "gpt-5.4-mini", "GPT-5.4 Mini"),
  mkModel("openai", "o4-mini", "o4-mini"),
  mkModel("google", "gemini-2.5-pro", "Gemini 2.5 Pro"),
  mkModel("google", "gemini-2.5-flash", "Gemini 2.5 Flash"),
  mkModel("deepseek", "deepseek-chat", "DeepSeek Chat", { reasoning: false }),
  mkModel("deepseek", "deepseek-reasoner", "DeepSeek R1"),
];

const CLAUDE_MODELS = [
  mkModel("claude-code", "claude-opus-4-6", "Claude Opus 4.6", { effortLevels: ["low", "medium", "high", "max"] }),
  mkModel("claude-code", "claude-sonnet-4-6", "Claude Sonnet 4.6", { effortLevels: ["low", "medium", "high"] }),
  mkModel("claude-code", "claude-haiku-4-5", "Claude Haiku 4.5", { reasoning: false }),
];

const DEVIN_MODELS = [
  mkModel("devin", "gpt-6-sol", "GPT-6 Sol", { effortLevels: ["low", "medium", "high", "max"] }),
  mkModel("devin", "swe-2-1", "SWE 2.1", { effortLevels: ["low", "medium", "high"] }),
  mkModel("devin", "adaptive", "Adaptive", { reasoning: false }),
];

const CATALOGS = {
  pi: {
    models: MANY_PI_MODELS,
    thinkingLevels: ["off", "low", "medium", "high", "xhigh"],
  },
  claude: {
    models: CLAUDE_MODELS,
    thinkingLevels: ["off", "low", "medium", "high", "max"],
  },
  devin: {
    models: DEVIN_MODELS,
    thinkingLevels: ["low", "medium", "high", "max"],
    modelConfigs: [
      {
        id: "speed",
        name: "Speed",
        type: "select",
        currentValue: "standard",
        options: [
          { value: "standard", name: "Standard" },
          { value: "fast", name: "Fast" },
        ],
      },
    ],
  },
};

const launch = (colorScheme: "light" | "dark", extraStorage: Record<string, string> = {}) =>
  open("./Harness.tsx", {
    width: 1120,
    height: 920,
    platform: "macos",
    locale: "zh-CN",
    colorScheme,
    clock: {},
    storage: {
      "harness.scenario": "multi",
      "harness.agents": JSON.stringify(["pi", "claude", "devin", "antigravity"]),
      "harness.catalogs": JSON.stringify(CATALOGS),
      "pipi.prefs.v1": JSON.stringify({
        appearance: colorScheme,
        language: "zh",
        defaultAgentId: "pi",
        agentSessionChoices: {
          pi: { model: { provider: "anthropic", id: "claude-sonnet-4-6" }, thinkingLevel: "high" },
          devin: { model: { provider: "devin", id: "gpt-6-sol" }, thinkingLevel: "high", modelConfigs: { speed: "fast" } },
          claude: { model: { provider: "claude-code", id: "claude-opus-4-6" }, thinkingLevel: "high" },
        },
      }),
      ...extraStorage,
    },
  });

test("captures the dual-wing creation dialog states in light and dark mode", async () => {
  // Light mode: folded single-wing, Devin models + Effort + Speed, Pi multi-model search, Antigravity cold skeleton
  const app = await launch("light", {
    "harness.prewarmCatalogs": JSON.stringify({
      antigravity: {
        delayMs: 5000,
        catalog: {
          models: [mkModel("antigravity", "gemini-4-neon", "Gemini 4 Neon", { effortLevels: ["low", "medium", "high"] })],
          thinkingLevels: ["low", "medium", "high"],
        },
      },
    }),
  });
  await app.waitFor("id:sidebar-persona-add");
  await app.press("id:sidebar-persona-add");
  await app.waitFor("id:preset-gallery");
  await app.press("id:preset-create-custom");
  await app.waitFor("id:persona-create-form");
  await app.wait(300);

  // 01: Folded default single-wing state
  expect(app.count("id:persona-engine-summary")).toBe(1);
  expect(app.count("id:persona-engine-wing")).toBe(0);
  await app.screenshot(".nsh/shots/persona-create-folded.png");

  // 02: Unfolded dual-wing Devin (models + Effort + Speed in right wing)
  await app.press("id:persona-engine-devin");
  await app.waitFor("id:persona-engine-wing");
  await app.waitFor("id:persona-model-list");
  await app.waitFor("id:persona-config-speed-fast");
  await app.wait(420);
  await app.screenshot(".nsh/shots/persona-create-expanded-pills.png");

  // 03: Unfolded dual-wing Pi (10 models across providers -> inline search + grouped list + Effort)
  await app.press("id:persona-engine-pi");
  await app.waitFor("id:persona-model-search");
  await app.wait(360);
  await app.screenshot(".nsh/shots/persona-create-expanded-many.png");

  // 04: Unfolded dual-wing Antigravity (cold local engine -> equal-height skeleton rows)
  await app.press("id:persona-engine-antigravity");
  await app.waitFor("id:persona-model-skeleton");
  await app.wait(360);
  await app.screenshot(".nsh/shots/persona-create-expanded-cold.png");

  // Dark mode dual-wing check (Devin models + Effort + Speed)
  const darkApp = await launch("dark");
  await darkApp.waitFor("id:sidebar-persona-add");
  await darkApp.press("id:sidebar-persona-add");
  await darkApp.waitFor("id:preset-gallery");
  await darkApp.press("id:preset-create-custom");
  await darkApp.waitFor("id:persona-create-form");
  await darkApp.press("id:persona-engine-devin");
  await darkApp.waitFor("id:persona-engine-wing");
  await darkApp.waitFor("id:persona-model-list");
  await darkApp.wait(420);
  await darkApp.screenshot(".nsh/shots/persona-create-expanded-dark.png");
}, 120000);
