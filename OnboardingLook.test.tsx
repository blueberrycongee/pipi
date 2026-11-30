import { expect, open, test } from "nsh/test";

// macOS visual acceptance for the first-run guide:
//
//   nsh test OnboardingLook.test.tsx --target macos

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

const CATALOGS = {
  pi: {
    models: [
      mkModel("anthropic", "claude-sonnet-4-6", "Claude Sonnet 4.6"),
      mkModel("openai", "gpt-5.4", "GPT-5.4"),
      mkModel("deepseek", "deepseek-chat", "DeepSeek Chat", { reasoning: false }),
    ],
    thinkingLevels: ["off", "low", "medium", "high", "xhigh"],
  },
  claude: {
    models: [
      mkModel("claude-code", "claude-opus-4-6", "Claude Opus 4.6", { effortLevels: ["low", "medium", "high", "max"] }),
      mkModel("claude-code", "claude-sonnet-4-6", "Claude Sonnet 4.6", { effortLevels: ["low", "medium", "high"] }),
      mkModel("claude-code", "claude-haiku-4-5", "Claude Haiku 4.5", { reasoning: false }),
    ],
    thinkingLevels: ["off", "low", "medium", "high", "max"],
  },
};

for (const colorScheme of ["light", "dark"] as const) {
  test(`onboarding visual steps ${colorScheme}`, async () => {
    const app = await open("./Harness.tsx", {
      width: 1180,
      height: 780,
      platform: "macos",
      locale: "en-US",
      colorScheme,
      storage: {
        "harness.scenario": "welcome",
        "harness.onboarding": "true",
        "harness.catalogs": JSON.stringify(CATALOGS),
      },
    });

    await app.waitFor("id:onboarding-root");
    await app.waitFor("id:onboarding-greeting");
    // Let the one waking beat finish: the still frame should show Pip awake, not its first asleep pose.
    await new Promise((resolve) => setTimeout(resolve, 1600));
    await app.screenshot(`.nsh/shots/onboarding-step0-${colorScheme}.png`);

    await app.press("id:onboarding-continue");
    await app.waitFor("text:Make pipi yours");
    await app.screenshot(`.nsh/shots/onboarding-step1-${colorScheme}.png`);

    await app.press("id:onboarding-backdrop-jelly");
    await new Promise((resolve) => setTimeout(resolve, 500));
    await app.screenshot(`.nsh/shots/onboarding-step1-jellyfish-${colorScheme}.png`);
    await app.press("id:onboarding-backdrop-clean");

    await app.press("id:onboarding-continue");
    await app.waitFor("text:Your coding agents");
    await app.screenshot(`.nsh/shots/onboarding-step2-${colorScheme}.png`);

    await app.press("id:onboarding-continue");
    await app.waitFor("text:Meet your personal agent");
    await app.waitFor("id:onboarding-persona-step");
    expect(app.count("id:onboarding-engine-wing")).toBe(0);
    await app.screenshot(`.nsh/shots/onboarding-step3-${colorScheme}.png`);

    await app.press("id:onboarding-engine-claude");
    await app.waitFor("id:onboarding-engine-wing");
    await app.waitFor("id:onboarding-model-claude-sonnet-4-6");
    await new Promise((resolve) => setTimeout(resolve, 420));
    await app.screenshot(`.nsh/shots/onboarding-step3-expanded-${colorScheme}.png`);
  }, 120000);
}
