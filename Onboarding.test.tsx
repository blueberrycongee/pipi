import { expect, open, test } from "nsh/test";

const launch = (storage: Record<string, string> = {}) =>
  open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    storage: {
      "harness.scenario": "welcome",
      "harness.onboarding": "true",
      ...storage,
    },
  });

test("first run walks all four steps, applies choices live, and completes", async () => {
  const app = await launch();
  await app.waitFor("id:onboarding-root");
  await app.waitFor("id:onboarding-greeting");

  await app.press("id:onboarding-language-zh");
  await app.waitFor("text:选择你的语言");
  await app.press("id:onboarding-language-en");
  await app.waitFor("text:Choose your language");
  await app.press("id:onboarding-language-fr");
  await app.waitFor("text:Bonjour");
  await app.waitFor("text:Choisir votre langue");
  await app.press("id:onboarding-language-system");
  await app.waitFor("text:Choose your language");
  await app.press("id:onboarding-language-en");
  await app.press("id:onboarding-continue");

  await app.waitFor("text:Make pipi yours");
  await app.press("id:onboarding-appearance-dark");
  await app.press("id:onboarding-coat-ginger");
  await app.press("id:onboarding-backdrop-jelly");
  let prefs = JSON.parse(app.storage()["pipi.prefs.v1"]);
  expect(prefs.appearance).toBe("dark");
  expect(prefs.pipCoat).toBe("ginger");
  expect(prefs.wallpaper?.preset).toBe("jelly");
  await app.press("id:onboarding-backdrop-clean");
  await app.press("id:onboarding-continue");

  await app.waitFor("text:Your coding agents");
  await app.press("id:onboarding-agent-codex");
  await app.press("id:onboarding-mode-approval-required");
  prefs = JSON.parse(app.storage()["pipi.prefs.v1"]);
  expect(prefs.defaultAgentId).toBe("codex");
  expect(prefs.runtimeMode).toBe("approval-required");
  await app.press("id:onboarding-continue");

  await app.waitFor("text:Meet your Super Agent");
  await app.waitFor("id:onboarding-persona-step");
  await app.clear("id:onboarding-name-input");
  await app.type("id:onboarding-name-input", "Nova");
  await app.press("id:onboarding-preset-coding");
  await app.press("id:onboarding-engine-codex");
  expect(await app.value("id:onboarding-name-input")).toBe("Nova");
  await app.press("id:onboarding-continue");

  await app.waitUntil(() => app.count("id:onboarding-root") === 0);
  prefs = JSON.parse(app.storage()["pipi.prefs.v1"]);
  expect(prefs.onboardingCompleted).toBe(true);
  expect(prefs.pipCoat).toBe("ginger");
  expect(prefs.personaSessionChoices?.default?.agentId).toBe("codex");
});

test("a fresh install defaults to the first available coding agent without overriding a click", async () => {
  const app = await launch({ "harness.agents": JSON.stringify(["claude", "codex"]) });
  await app.waitFor("id:onboarding-root");
  await app.press("id:onboarding-continue");
  await app.press("id:onboarding-continue");
  await app.waitFor("text:Your coding agents");
  await app.waitUntil(() => JSON.parse(app.storage()["pipi.prefs.v1"]).defaultAgentId === "claude");

  await app.press("id:onboarding-agent-codex");
  expect(JSON.parse(app.storage()["pipi.prefs.v1"]).defaultAgentId).toBe("codex");
});


test("the onboarding title strip is a window drag region with controls still clickable", async () => {
  const app = await launch();
  await app.waitFor("id:onboarding-root");
  const bar = app.layout("id:onboarding-titlebar");
  expect(bar?.y).toBe(0);
  expect(bar?.height).toBe(51);
  expect(app.count("id:onboarding-skip")).toBe(1);
  await app.press("id:onboarding-skip");
  await app.waitUntil(() => app.count("id:onboarding-root") === 0);
});

test("skip completes onboarding without blocking on setup", async () => {
  const app = await launch();
  await app.waitFor("id:onboarding-root");
  await app.press("id:onboarding-skip");
  await app.waitUntil(() => app.count("id:onboarding-root") === 0);
  expect(JSON.parse(app.storage()["pipi.prefs.v1"]).onboardingCompleted).toBe(true);
});

test("zero detected agents show a copyable install path and never block continue", async () => {
  const app = await launch({ "harness.agents": "[]" });
  await app.waitFor("id:onboarding-root");
  await app.press("id:onboarding-continue");
  await app.press("id:onboarding-continue");
  await app.waitFor("text:No coding agent found yet. Install one now, or continue and set it up later.");
  expect(await app.count("id:onboarding-copy-install")).toBe(1);
  await app.press("id:onboarding-continue");
  await app.waitFor("text:Meet your Super Agent");
  expect(await app.count("id:onboarding-skip-persona")).toBe(0);
  await app.press("id:onboarding-skip");
  await app.waitUntil(() => app.count("id:onboarding-root") === 0);
  expect(JSON.parse(app.storage()["pipi.prefs.v1"]).onboardingCompleted).toBe(true);
});

test("Enter advances the guide, but not while a text field is focused", async () => {
  const app = await launch();
  await app.waitFor("id:onboarding-root");
  await app.keyboard.press("enter");
  await app.waitFor("text:Make pipi yours");
  await app.keyboard.press("space");
  await app.waitFor("text:Your coding agents");
  await app.keyboard.press("enter");
  await app.waitFor("text:Meet your Super Agent");

  await app.type("id:onboarding-name-input", "!");
  await app.keyboard.press("enter");
  expect(await app.count("text:Meet your Super Agent")).toBe(1);
  await app.press("id:onboarding-skip");
  await app.waitUntil(() => app.count("id:onboarding-root") === 0);
});

test("the workspace picker is optional and stores only the chosen path until finish", async () => {
  const app = await launch({ "harness.pickedFolder": "/tmp/pipi-onboarding-workspace" });
  await app.waitFor("id:onboarding-root");
  await app.press("id:onboarding-continue");
  await app.press("id:onboarding-continue");
  await app.press("id:onboarding-continue");
  await app.waitFor("text:Workspace folder");
  await app.press("id:onboarding-workspace-choose");
  await app.waitFor("text:pipi-onboarding-workspace");
  await app.press("id:onboarding-workspace-clear");
  await app.waitUntil(() => app.count("text:pipi-onboarding-workspace") === 0);
  await app.press("id:onboarding-workspace-choose");
  await app.waitFor("text:pipi-onboarding-workspace");
  await app.press("id:onboarding-skip");
  await app.waitUntil(() => app.count("id:onboarding-root") === 0);
});

test("the command palette can replay the guide (and General Settings omits the replay block)", async () => {
  const settingsApp = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    storage: { "harness.scenario": "welcome" },
  });
  await settingsApp.waitFor("text:What are we building?");
  await settingsApp.press("label:Settings");
  await settingsApp.waitFor("text:Font size");
  expect(await settingsApp.count("id:settings-open-onboarding")).toBe(0);

  const paletteApp = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    storage: { "harness.scenario": "welcome" },
  });
  await paletteApp.waitFor("text:What are we building?");
  await paletteApp.keyboard.press("mod+k");
  await paletteApp.type("label:Commands", "welcome");
  await paletteApp.waitFor("text:Replay welcome guide");
  await paletteApp.press("text:Replay welcome guide");
  await paletteApp.waitFor("id:onboarding-root");
  await paletteApp.press("id:onboarding-skip");
  await paletteApp.waitUntil(() => paletteApp.count("id:onboarding-root") === 0);
});

test("reduced motion keeps the welcome greeting frozen and available", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: { "harness.scenario": "welcome", "harness.onboarding": "true" },
  });
  await app.waitFor("id:onboarding-greeting");
  expect(app.texts()).toContain("Hello");
  await app.press("id:onboarding-continue");
  await app.waitFor("text:Make pipi yours");
});
