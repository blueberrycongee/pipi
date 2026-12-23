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

  await app.press("id:onboarding-language-trigger");
  await app.press("id:onboarding-language-zh");
  await app.waitFor("text:欢迎使用 pipi");
  await app.press("id:onboarding-language-trigger");
  await app.waitFor("text:自动 · English");
  await app.press("id:onboarding-language-en");
  await app.waitFor("text:Welcome to pipi");
  await app.press("id:onboarding-language-trigger");
  await app.press("id:onboarding-language-fr");
  await app.waitFor("text:Bienvenue dans pipi");
  await app.press("id:onboarding-language-trigger");
  await app.press("id:onboarding-language-system");
  await app.waitFor("text:Welcome to pipi");
  await app.press("id:onboarding-language-trigger");
  await app.press("id:onboarding-language-en");
  await app.press("id:onboarding-continue");

  await app.waitFor("text:Make pipi yours");
  await app.press("id:onboarding-appearance-dark");
  await app.press("id:onboarding-coat-ginger");
  await app.waitFor("text:Ginger");
  expect(app.count("id:onboarding-look-preview")).toBe(1);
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
  expect(app.count("id:onboarding-preset-coding")).toBe(0);
  await app.type("id:onboarding-description-input", "A pragmatic pair programmer.");
  await app.press("id:onboarding-engine-codex");
  expect(await app.value("id:onboarding-name-input")).toBe("Nova");
  await app.press("id:onboarding-continue");

  await app.waitUntil(() => app.count("id:onboarding-root") === 0);
  prefs = JSON.parse(app.storage()["pipi.prefs.v1"]);
  expect(prefs.onboardingCompleted).toBe(true);
  expect(prefs.pipCoat).toBe("ginger");
  expect(prefs.personaSessionChoices?.default?.agentId).toBe("codex");
});

test("a fresh install prefers a signed-in coding agent when Pi is absent, seeds Step 3, and never overrides a click", async () => {
  const app = await launch({ "harness.agents": JSON.stringify(["claude", "codex"]) });
  await app.waitFor("id:onboarding-root");
  await app.press("id:onboarding-continue");
  await app.press("id:onboarding-continue");
  await app.waitFor("text:Your coding agents");
  // Codex is signed in while Claude Code is CLI-ready only, so Codex wins auto-default.
  await app.waitUntil(() => JSON.parse(app.storage()["pipi.prefs.v1"]).defaultAgentId === "codex");

  // Step 3 inherits the auto-picked ready engine rather than falling back to uninstalled Pi.
  await app.press("id:onboarding-continue");
  await app.waitFor("text:Meet your Super Agent");
  await app.press("id:onboarding-back");
  await app.waitFor("text:Your coding agents");

  // An explicit click moves the default and is never overwritten.
  await app.press("id:onboarding-agent-claude");
  expect(JSON.parse(app.storage()["pipi.prefs.v1"]).defaultAgentId).toBe("claude");

  await app.press("id:onboarding-continue");
  await app.waitFor("text:Meet your Super Agent");
  await app.press("id:onboarding-continue");
  await app.waitUntil(() => app.count("id:onboarding-root") === 0);
  expect(JSON.parse(app.storage()["pipi.prefs.v1"]).personaSessionChoices?.default?.agentId).toBe("claude");
});

test("multiple detected agents show all-ready summary, default + ready badges, and live badge handoff on click", async () => {
  const app = await launch({ "harness.agents": JSON.stringify(["claude", "codex", "hermes"]) });
  await app.waitFor("id:onboarding-root");
  await app.press("id:onboarding-continue");
  await app.press("id:onboarding-continue");
  await app.waitFor("text:Your coding agents");

  // Auto-picks signed-in Codex as default while clearly showing all 3 are ready to use.
  await app.waitFor("text:All 3 ready to use · click one to set as default");
  expect(app.count("id:onboarding-detection-summary")).toBe(1);
  await app.waitUntil(() => JSON.parse(app.storage()["pipi.prefs.v1"]).defaultAgentId === "codex");

  expect(app.count("id:onboarding-agent-default-badge")).toBe(1);
  expect(app.count("id:onboarding-agent-ready-badge-codex")).toBe(0);
  expect(app.count("id:onboarding-agent-ready-badge-claude")).toBe(1);
  expect(app.count("id:onboarding-agent-ready-badge-hermes")).toBe(1);
  // Uninstalled agents never show a ready badge.
  expect(app.count("id:onboarding-agent-ready-badge-pi")).toBe(0);

  // Clicking Claude Code moves the default badge there while Codex and Hermes stay ready.
  await app.press("id:onboarding-agent-claude");
  await app.waitUntil(() => JSON.parse(app.storage()["pipi.prefs.v1"]).defaultAgentId === "claude");
  expect(app.count("id:onboarding-agent-default-badge")).toBe(1);
  expect(app.count("id:onboarding-agent-ready-badge-claude")).toBe(0);
  expect(app.count("id:onboarding-agent-ready-badge-codex")).toBe(1);
  expect(app.count("id:onboarding-agent-ready-badge-hermes")).toBe(1);

  // Clicking Hermes switches default again while Claude Code and Codex stay ready.
  await app.press("id:onboarding-agent-hermes");
  await app.waitUntil(() => JSON.parse(app.storage()["pipi.prefs.v1"]).defaultAgentId === "hermes");
  expect(app.count("id:onboarding-agent-default-badge")).toBe(1);
  expect(app.count("id:onboarding-agent-ready-badge-hermes")).toBe(0);
  expect(app.count("id:onboarding-agent-ready-badge-claude")).toBe(1);
  expect(app.count("id:onboarding-agent-ready-badge-codex")).toBe(1);
});

test("a single detected agent shows the singular ready summary and seeds Step 3 without Pi", async () => {
  const app = await launch({ "harness.agents": JSON.stringify(["hermes"]) });
  await app.waitFor("id:onboarding-root");
  await app.press("id:onboarding-continue");
  await app.press("id:onboarding-continue");
  await app.waitFor("text:Your coding agents");

  await app.waitFor("text:1 agent ready · set as default");
  await app.waitUntil(() => JSON.parse(app.storage()["pipi.prefs.v1"]).defaultAgentId === "hermes");
  expect(app.count("id:onboarding-agent-default-badge")).toBe(1);
  expect(app.count("id:onboarding-agent-ready-badge-hermes")).toBe(0);
  expect(app.count("id:onboarding-agent-ready-badge-pi")).toBe(0);

  // Advancing directly to Step 3 and finishing persists Hermes as the Super Agent engine.
  await app.press("id:onboarding-continue");
  await app.waitFor("text:Meet your Super Agent");
  await app.press("id:onboarding-continue");
  await app.waitUntil(() => app.count("id:onboarding-root") === 0);
  expect(JSON.parse(app.storage()["pipi.prefs.v1"]).personaSessionChoices?.default?.agentId).toBe("hermes");
});

test("choosing a language with the menu open never advances the guide", async () => {
  const app = await launch();
  await app.waitFor("id:onboarding-greeting");
  await app.press("id:onboarding-language-trigger");
  await app.waitFor("id:onboarding-language-menu");
  await app.keyboard.press("enter");
  expect(app.count("id:onboarding-greeting")).toBe(1);
  await app.press("id:onboarding-language-zh");
  await app.waitFor("text:欢迎使用 pipi");
  await app.waitUntil(() => app.count("id:onboarding-language-menu") === 0);
  await app.press("id:onboarding-continue");
  await app.waitFor("text:让 pipi 合你心意");
});

test("a compact window keeps agent columns aligned and permissions above the action", async () => {
  const app = await open("./Harness.tsx", {
    width: 960,
    height: 640,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: { "harness.scenario": "welcome", "harness.onboarding": "true" },
  });
  await app.waitFor("id:onboarding-greeting");
  await app.setViewport(960, 640);
  const title = app.layout("id:onboarding-greeting")!;
  expect(title.height).toBeLessThan(32);
  await app.press("id:onboarding-continue");
  await app.press("id:onboarding-continue");
  await app.waitFor("id:onboarding-agent-copilot");
  const firstRow = app.layout("id:onboarding-agent-claude")!;
  const lastRow = app.layout("id:onboarding-agent-copilot")!;
  expect(Math.abs(firstRow.x - lastRow.x)).toBeLessThan(1);
  expect(Math.abs(firstRow.width - lastRow.width)).toBeLessThan(1);
  const permissions = app.layout("id:onboarding-mode-segmented")!;
  const action = app.layout("id:onboarding-continue")!;
  expect(permissions.y + permissions.height).toBeLessThan(action.y);
  expect(action.y + action.height).toBeLessThan(640);
});


test("the onboarding title strip is a window drag region with controls still clickable", async () => {
  const app = await launch();
  await app.waitFor("id:onboarding-root");
  const bar = app.layout("id:onboarding-titlebar");
  expect(bar?.y).toBe(0);
  expect(bar?.height).toBe(48);
  expect(app.count("id:onboarding-skip")).toBe(1);
  await app.press("id:onboarding-skip");
  await app.waitUntil(() => app.count("id:onboarding-root") === 0);
});

test("switching between clean and wallpaper skins during onboarding keeps top bar controls on the exact same vertical line", async () => {
  const app = await launch();
  await app.waitFor("id:onboarding-root");
  await app.press("id:onboarding-continue");
  await app.waitFor("text:Make pipi yours");
  await app.waitFor("id:onboarding-welcome");

  const snap = () => ({
    bar: app.layout("id:onboarding-titlebar")!,
    welcome: app.layout("id:onboarding-welcome")!,
    steps: app.layout("id:onboarding-steps")!,
    skip: app.layout("id:onboarding-skip")!,
  });

  const clean = snap();
  expect(clean.bar.y).toBe(0);
  expect(clean.bar.height).toBe(48);

  await app.press("id:onboarding-backdrop-jelly");
  await app.waitUntil(() => JSON.parse(app.storage()["pipi.prefs.v1"]).wallpaper?.preset === "jelly");

  const jelly = snap();
  expect(jelly.bar.y).toBe(0);
  expect(jelly.bar.height).toBe(48);
  expect(Math.abs(jelly.welcome.y - clean.welcome.y)).toBeLessThan(0.5);
  expect(Math.abs(jelly.steps.y - clean.steps.y)).toBeLessThan(0.5);
  expect(Math.abs(jelly.skip.y - clean.skip.y)).toBeLessThan(0.5);
});

test("Step 1 displays all five backdrop cards in one aligned row without clipping and applies each preset", async () => {
  const app = await launch();
  await app.waitFor("id:onboarding-root");
  await app.press("id:onboarding-continue");
  await app.waitFor("id:onboarding-backdrop-row");

  const row = app.layout("id:onboarding-backdrop-row")!;
  const tileIds = [
    "onboarding-backdrop-clean",
    "onboarding-backdrop-aurora",
    "onboarding-backdrop-pixel",
    "onboarding-backdrop-ascii",
    "onboarding-backdrop-jelly",
  ] as const;

  const boxes = tileIds.map((id) => {
    expect(app.count(`id:${id}`)).toBe(1);
    return app.layout(`id:${id}`)!;
  });
  expect(new Set(boxes.map((b) => Math.round(b.y))).size).toBe(1);
  for (const box of boxes) {
    expect(box.x).toBeGreaterThanOrEqual(row.x - 0.5);
    expect(box.x + box.width).toBeLessThanOrEqual(row.x + row.width + 0.5);
    expect(box.width).toBeGreaterThan(80);
  }

  for (const preset of ["aurora", "pixel", "ascii", "jelly"] as const) {
    await app.press(`id:onboarding-backdrop-${preset}`);
    await app.waitUntil(() => JSON.parse(app.storage()["pipi.prefs.v1"] ?? "{}").wallpaper?.preset === preset);
  }
  await app.press("id:onboarding-backdrop-clean");
  await app.waitUntil(() => JSON.parse(app.storage()["pipi.prefs.v1"] ?? "{}").wallpaper === null);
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
  await app.press("id:onboarding-copy-install");
  await app.waitFor("id:onboarding-install-help");
  expect(app.clipboard()?.length).toBeGreaterThan(0);
  await app.press("id:onboarding-rescan");
  await app.waitFor("text:0 agents found");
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

test("reduced motion keeps the welcome content available without a greeting carousel", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: { "harness.scenario": "welcome", "harness.onboarding": "true" },
  });
  await app.waitFor("id:onboarding-greeting");
  expect(app.texts()).toContain("Welcome to pipi");
  await app.press("id:onboarding-continue");
  await app.waitFor("text:Make pipi yours");
});

// ── The bots already on this Mac ─────────────────────────────────────────────

const OPENCLAW_BOT = {
  key: "openclaw:workspace",
  source: "openclaw",
  sourceLabel: "OpenClaw",
  sourceId: "workspace",
  sourceDisplayPath: "~/.openclaw/workspace",
  name: "Codex",
  description: "AI companion · Focused, curious, warm",
  rawIdentity: "# IDENTITY.md\n\n- **Creature:** AI companion\n- **Vibe:** Focused, curious, warm\n",
  rawSoul: "# SOUL.md - Who You Are\n\nBe genuinely helpful, not performatively helpful.\n",
  rawUser: "# USER.md\n\n- **Timezone:** Asia/Shanghai\n- **Notes:** Working on Lumina-Note.\n",
  rawMemory: "No long-term memories recorded yet.\n",
  modelHint: "codex-cli/gpt-5.4",
  memoryItemCount: 2,
};

const HERMES_BOT = {
  key: "hermes:default",
  source: "hermes",
  sourceLabel: "Hermes",
  sourceId: "default",
  sourceDisplayPath: "~/.hermes",
  name: "Hermes Agent",
  description: "An intelligent AI assistant created by Nous Research.",
  rawSoul: "You are Hermes Agent, an intelligent AI assistant created by Nous Research.",
  rawUser: "User works on Hermes internals.\n§\nUser prefers Chinese plain-language explanations.\n",
  memoryItemCount: 2,
  engineHint: "openai-codex",
  modelHint: "gpt-5.5",
};

const stepDots = (app: any) => app.count("id:onboarding-step-dot") + app.count("id:onboarding-step-active");

test("with nothing found the guide stays four steps and never shows an import page", async () => {
  const app = await launch();
  await app.waitFor("id:onboarding-root");
  expect(stepDots(app)).toBe(4);
  await app.press("id:onboarding-continue");
  await app.press("id:onboarding-continue");
  await app.press("id:onboarding-continue");
  await app.waitFor("text:Meet your Super Agent");
  expect(stepDots(app)).toBe(4);
  await app.press("id:onboarding-continue");
  await app.waitUntil(() => app.count("id:onboarding-root") === 0);
  expect(JSON.parse(app.storage()["pipi.prefs.v1"]).onboardingCompleted).toBe(true);
});

test("found bots add a fifth step of tiles that show a name and a source, and every hatch leaves without importing", async () => {
  const app = await launch({ "harness.discoveredBots": JSON.stringify([OPENCLAW_BOT, HERMES_BOT]) });
  await app.waitFor("id:onboarding-root");
  await app.waitUntil(() => stepDots(app) === 5, { timeout: 5000 });
  await app.press("id:onboarding-continue");
  await app.press("id:onboarding-continue");
  await app.press("id:onboarding-continue");
  await app.waitFor("text:Meet your Super Agent");
  expect(stepDots(app)).toBe(5);
  await app.press("id:onboarding-continue");

  await app.waitFor("text:Bring your bots along");
  expect(app.count("id:onboarding-import-openclaw-workspace")).toBe(1);
  await app.waitFor("text:Codex");
  await app.waitFor("text:Hermes Agent");

  // A tile is what someone knows a bot by: its name and where it lives — never its notes.
  expect(app.texts()).toContain("OpenClaw");
  expect(app.texts()).toContain("Hermes");
  expect(app.texts()).not.toContain("PERSONA.MD");
  expect(app.texts().join("\n")).not.toContain("User works on Hermes internals.");
  expect(app.count("id:onboarding-import-hermes-default-preview")).toBe(0);

  // Unticking every bot hands the main button back to "Start using pipi".
  await app.press("id:onboarding-import-openclaw-workspace");
  await app.press("id:onboarding-import-hermes-default");
  await app.waitFor("text:Start using pipi");
  await app.press("id:onboarding-import-hermes-default");
  await app.waitFor("text:Import 1 and start");

  // "Not now" is the second escape hatch: the guide completes, nothing is imported.
  await app.press("id:onboarding-import-not-now");
  await app.waitUntil(() => app.count("id:onboarding-root") === 0);
  expect(JSON.parse(app.storage()["pipi.prefs.v1"]).onboardingCompleted).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 600));
  expect(app.texts()).not.toContain("Codex");
  expect(app.texts()).not.toContain("Hermes Agent");
});

test("ticking bots imports them past the guide and the new Super Agents land in the sidebar", async () => {
  const app = await launch({ "harness.discoveredBots": JSON.stringify([OPENCLAW_BOT, HERMES_BOT]) });
  await app.waitFor("id:onboarding-root");
  await app.waitUntil(() => stepDots(app) === 5, { timeout: 5000 });
  await app.press("id:onboarding-continue");
  await app.press("id:onboarding-continue");
  await app.press("id:onboarding-continue");
  await app.waitFor("text:Meet your Super Agent");
  await app.press("id:onboarding-continue");
  await app.waitFor("text:Bring your bots along");
  // The guide's own skip button is the third hatch, present the whole time.
  expect(app.count("id:onboarding-skip")).toBe(1);
  await app.waitFor("text:Import 2 and start");
  await app.press("id:onboarding-continue");
  await app.waitUntil(() => app.count("id:onboarding-root") === 0);
  await app.waitFor("text:Hermes Agent");
  await app.waitFor("text:Codex");
});

test("a slow scan can never change the step count under the person's finger", async () => {
  const app = await launch({ "harness.discoveredBots": JSON.stringify([OPENCLAW_BOT, HERMES_BOT]), "harness.botScanDelay": "2500" });
  await app.waitFor("id:onboarding-root");
  await app.press("id:onboarding-continue");
  await app.press("id:onboarding-continue");
  await app.press("id:onboarding-continue");
  await app.waitFor("text:Meet your Super Agent");
  // Reaching Step 3 froze this run at four steps: the answer that arrives late is
  // not allowed to add a page, a dot, or a different main button now.
  expect(stepDots(app)).toBe(4);
  await new Promise((resolve) => setTimeout(resolve, 2600));
  expect(stepDots(app)).toBe(4);
  expect(app.texts()).toContain("Start using pipi");
  await app.press("id:onboarding-continue");
  await app.waitUntil(() => app.count("id:onboarding-root") === 0);
});

// ── Optional starter-squad presets ───────────────────────────────────────────

test("starter presets are visible but opt-in, and selected zero-dependency presets adopt after the guide", async () => {
  const app = await launch();
  await app.waitFor("id:onboarding-root");
  await app.press("id:onboarding-continue");
  await app.press("id:onboarding-continue");
  await app.press("id:onboarding-continue");
  await app.waitFor("text:Meet your Super Agent");
  await app.waitFor("id:onboarding-starter-squad");
  await app.waitFor("id:onboarding-squad-docs-notes");
  await app.waitFor("id:onboarding-squad-tech-radar");
  expect(app.count("id:onboarding-squad-repo-auditor")).toBe(0);
  expect(app.texts().some((text) => /wechat|微信|group roster|group beta/i.test(text))).toBe(false);
  await app.waitFor("text:Start using pipi");

  await app.press("id:onboarding-squad-docs-notes");
  await app.waitFor("text:Create 1 and start");
  await app.press("id:onboarding-squad-tech-radar");
  await app.waitFor("text:Create 2 and start");
  await app.press("id:onboarding-continue");
  await app.waitUntil(() => app.count("id:onboarding-root") === 0);
  await app.waitFor("text:Notes");
  await app.waitFor("text:Tech Radar");
});

test("choosing a workspace makes repo-auditor available as a third optional starter", async () => {
  const app = await launch({ "harness.pickedFolder": "/tmp/pipi-onboarding-workspace" });
  await app.waitFor("id:onboarding-root");
  await app.press("id:onboarding-continue");
  await app.press("id:onboarding-continue");
  await app.press("id:onboarding-continue");
  await app.waitFor("text:Workspace folder");
  await app.press("id:onboarding-workspace-choose");
  await app.waitFor("id:onboarding-squad-repo-auditor");
  expect(app.texts()).toContain("Start using pipi");
  await app.press("id:onboarding-squad-repo-auditor");
  await app.waitFor("text:Create 1 and start");
  await app.press("id:onboarding-continue");
  await app.waitUntil(() => app.count("id:onboarding-root") === 0);
  await app.waitFor("text:Bug Hunter");
});

test("the starter squad shares the optional bot-import step without becoming mandatory", async () => {
  const app = await launch({ "harness.discoveredBots": JSON.stringify([OPENCLAW_BOT]) });
  await app.waitFor("id:onboarding-root");
  await app.waitUntil(() => stepDots(app) === 5, { timeout: 5000 });
  await app.press("id:onboarding-continue");
  await app.press("id:onboarding-continue");
  await app.press("id:onboarding-continue");
  await app.waitFor("text:Meet your Super Agent");
  expect(app.count("id:onboarding-starter-squad")).toBe(0);
  await app.press("id:onboarding-continue");
  await app.waitFor("text:Bring your bots along");
  await app.waitFor("id:onboarding-starter-squad");

  // The discovered bot stays opt-out as before; presets stay opt-in. Unticking
  // the bot therefore returns the button to the zero-blocking start label.
  await app.press("id:onboarding-import-openclaw-workspace");
  await app.waitFor("text:Start using pipi");
  await app.press("id:onboarding-squad-docs-notes");
  await app.waitFor("text:Create 1 and start");
  await app.press("id:onboarding-continue");
  await app.waitUntil(() => app.count("id:onboarding-root") === 0);
  await app.waitFor("text:Notes");
  expect(app.texts()).not.toContain("Codex");
});

test("the optional starter squad scales or scrolls inside the footer on a narrow window", async () => {
  const app = await open("./Harness.tsx", {
    width: 620,
    height: 700,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: { "harness.scenario": "welcome", "harness.onboarding": "true", "harness.pickedFolder": "/tmp/pipi-onboarding-workspace" },
  });
  await app.waitFor("id:onboarding-root");
  await app.press("id:onboarding-continue");
  await app.press("id:onboarding-continue");
  await app.press("id:onboarding-continue");
  await app.waitFor("text:Workspace folder");
  await app.press("id:onboarding-workspace-choose");
  await app.waitFor("id:onboarding-starter-squad");
  const strip = app.layout("id:onboarding-starter-squad")!;
  const action = app.layout("id:onboarding-continue")!;
  expect(strip.x).toBeGreaterThanOrEqual(0);
  expect(strip.width).toBeLessThanOrEqual(620);
  expect(strip.y + strip.height).toBeLessThanOrEqual(action.y + 1);
  expect(app.layout("id:onboarding-squad-repo-auditor")!.height).toBeLessThanOrEqual(strip.height + 1);
});

test("Step 1 switches cleanly between Modern and Classic 2x7 coat sets and persists classic-siamese", async () => {
  const app = await launch();
  await app.waitFor("id:onboarding-root");
  await app.press("id:onboarding-continue");
  await app.waitFor("text:Make pipi yours");

  // Starts on Modern with 14 coats (Siamese present, Classic Siamese hidden).
  await app.waitFor("id:onboarding-coat-style");
  expect(app.count("id:onboarding-coat-siamese")).toBe(1);
  expect(app.count("id:onboarding-coat-classic-siamese")).toBe(0);

  // Switch to Classic line-art set: 14 classic coats appear in a 2x7 grid.
  await app.press("id:onboarding-coat-style-classic");
  await app.waitFor("id:onboarding-coat-classic-siamese");
  expect(app.count("id:onboarding-coat-classic")).toBe(1);
  expect(app.count("id:onboarding-coat-classic-dalmatian")).toBe(1);
  expect(app.count("id:onboarding-coat-siamese")).toBe(0);

  await app.press("id:onboarding-coat-classic-siamese");
  await app.waitFor("id:onboarding-look-preview >> text:Siamese · Classic");
  const prefs = JSON.parse(app.storage()["pipi.prefs.v1"]);
  expect(prefs.pipCoat).toBe("classic-siamese");

  // Switch back to Modern to confirm bidirectional toggle.
  await app.press("id:onboarding-coat-style-modern");
  await app.waitFor("id:onboarding-coat-siamese");
  expect(app.count("id:onboarding-coat-classic-siamese")).toBe(0);
});
