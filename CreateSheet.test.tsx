import { expect, open, test } from "nsh/test";

// The one create surface: a preview, a `To:` line, and a single footer button.
// One person starts a chat, two make a group, and a preset or blank start opens
// the shared form on the same panel.
//
//   nsh test CreateSheet.test.tsx

const now = Date.now();

const personaSeed = (personaId: string, title: string, createdAt: number) => ({
  id: `s_${personaId}`,
  title,
  titleLocked: true,
  persona: true,
  personaId,
  cwd: personaId === "default" ? "/Users/pip/.pipi/persona" : `/Users/pip/.pipi/personas/${personaId}`,
  agentId: "pi",
  agentName: "Pi",
  driver: "pi",
  runtimeMode: "full-access",
  status: "idle",
  unread: false,
  unreadCount: 0,
  loaded: true,
  depth: 0,
  createdAt,
  lastActive: createdAt,
});

const launch = (storage: Record<string, string> = {}) =>
  open("./Harness.tsx", {
    width: 1180,
    height: 920,
    platform: "macos",
    locale: "en-US",
    storage: {
      "harness.scenario": "welcome",
      "harness.daemonSessions": JSON.stringify([
        personaSeed("default", "Pip", now - 80_000),
        personaSeed("researcher", "Researcher", now - 70_000),
        personaSeed("writer", "Writer", now - 60_000),
      ]),
      ...storage,
    },
  });

async function openSheet(app: any) {
  await app.waitFor("text:What are we building?");
  await app.press("id:sidebar-create");
  await app.waitFor("id:create-sheet");
}

test("the Super Agents header carries exactly one create button", async () => {
  const app = await launch();
  await app.waitFor("id:sidebar-personas");
  expect(app.count("id:sidebar-create")).toBe(1);
  expect(app.count("id:sidebar-group-add")).toBe(0);
  expect(app.count("id:sidebar-persona-add")).toBe(0);

  await app.press("id:sidebar-create");
  await app.waitFor("id:create-sheet");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:create-sheet-layer") === 0);
});

test("browse lists the blank start, every preset, and the Super Agents already here", async () => {
  const app = await launch();
  await openSheet(app);

  await app.waitFor("id:create-option-blank");
  for (const id of ["repo-auditor", "github-steward", "tech-radar", "docs-notes", "wechat-companion"]) {
    await app.waitFor(`id:create-option-preset-${id}`);
  }
  await app.waitFor("id:create-option-agent-default");
  await app.waitFor("id:create-option-agent-researcher");
  expect(app.texts()).toContain("Bug Hunter");
  expect(app.texts()).toContain("Watches code changes");
  expect(app.texts()).toContain("What would you like to create?");
  expect(app.texts()).toContain("Super Agents · pick 2+ for a group");
  expect(app.texts().every((text) => !/adopt|领养/i.test(text))).toBe(true);
  await app.waitFor("id:create-preview-blank-cluster");
  expect(Math.round(app.layout("id:create-option-blank")!.height)).toBe(36);

  // Hovering a preset previews it without adding anybody to the line.
  await app.hover("id:create-option-preset-tech-radar");
  await app.waitFor("text:Tech Radar");
  expect(app.count("id:create-chip-default")).toBe(0);

  // Picking a preset opens the same panel's form, pre-filled with that preset.
  await app.press("id:create-option-preset-tech-radar");
  await app.waitFor("id:preset-config");
  expect(await app.value("id:preset-name-input")).toBe("Tech Radar");
  await app.waitFor("id:preset-topic-ai-engineering");
  expect(app.count("id:persona-create-form")).toBe(0);
  expect(app.count("id:persona-description-input")).toBe(0);
  expect(app.count("id:persona-preset-coding")).toBe(0);
  await app.waitFor("id:preset-summary-card");
  expect(app.count("id:preset-look-row")).toBe(1);
  expect(app.count("id:preset-engine-row")).toBe(1);
  expect(app.count("id:preset-look-engine-toggle")).toBe(0);
  await app.press("id:create-back");
  await app.waitFor("id:create-option-blank");
});


test("the preview mat stays silent while exactly one preset kind tag appears", async () => {
  const app = await launch();
  await openSheet(app);

  await app.waitFor("id:create-preview-studio-mat");
  expect(app.count("id:create-preview-studio-mat")).toBe(1);
  expect(app.count("id:create-preview-preset-kind")).toBe(0);

  await app.hover("id:create-option-preset-tech-radar");
  await app.waitFor("id:create-preview-preset-kind");
  expect(app.count("id:create-preview-preset-kind")).toBe(1);
  expect(app.count("id:create-preview-preset-kind >> text:Radar")).toBe(1);

  await app.hover("id:create-option-preset-github-steward");
  await app.waitUntil(() => app.count("id:create-preview-preset-kind >> text:GitHub") === 1);
  expect(app.count("id:create-preview-preset-kind")).toBe(1);
  expect(app.count("id:create-preview-preset-kind >> text:Radar")).toBe(0);

  await app.press("id:create-option-preset-tech-radar");
  await app.waitFor("id:preset-config");
  expect(app.count("id:create-preview-studio-mat")).toBe(1);
  expect(app.count("id:create-preview-preset-kind")).toBe(1);

  await app.press("id:create-back");
  await app.waitFor("id:create-option-blank");
  await app.press("id:create-option-blank");
  await app.waitFor("id:persona-create-form");
  expect(app.count("id:create-preview-studio-mat")).toBe(1);
  expect(app.count("id:create-preview-preset-kind")).toBe(0);
});

test("preset kind labels use concise Chinese category names in a Chinese UI", async () => {
  const app = await launch({ "pipi.prefs.v1": JSON.stringify({ language: "zh" }) });
  await app.waitFor("id:sidebar-create");
  await app.press("id:sidebar-create");
  await app.waitFor("id:create-sheet");

  await app.hover("id:create-option-preset-docs-notes");
  await app.waitUntil(() => app.count("id:create-preview-preset-kind >> text:写作") === 1);
  expect(app.count("id:create-preview-preset-kind")).toBe(1);

  await app.hover("id:create-option-preset-wechat-companion");
  await app.waitUntil(() => app.count("id:create-preview-preset-kind >> text:微信") === 1);
  expect(app.count("id:create-preview-preset-kind")).toBe(1);
});

test("the preview mat yields whenever a wallpaper is active", async () => {
  const app = await launch({
    "pipi.prefs.v1": JSON.stringify({
      wallpaper: {
        path: "/wallpapers/still.png",
        name: "still.png",
        width: 1600,
        height: 1000,
        adjustment: { focalX: 0.5, focalY: 0.5, zoom: 1 },
        kind: "image",
      },
    }),
  });
  await openSheet(app);
  await app.waitFor("id:create-preview");
  expect(app.count("id:create-preview-studio-mat")).toBe(0);
});

test("the workspace-wide stage keeps the blank configure main page compact and zero-scroll", async () => {
  const app = await launch();
  await openSheet(app);

  expect(Math.round(app.layout("id:create-sheet-layer")!.width)).toBe(916);
  expect(Math.round(app.layout("id:create-sheet-layer")!.height)).toBe(920);
  expect(Math.round(app.layout("id:create-stage-header")!.height)).toBe(52);
  expect(Math.round(app.layout("id:create-stage-body")!.width)).toBe(880);
  expect(Math.round(app.layout("id:create-sheet")!.width)).toBe(816);
  expect(Math.round(app.layout("id:create-sheet")!.height)).toBe(820);
  expect(Math.round(app.layout("id:create-preview")!.width)).toBe(300);

  await app.press("id:create-option-blank");
  await app.waitFor("id:persona-configure-main");
  expect(app.count("id:create-configure-scroll")).toBe(0);
  expect(app.count("id:persona-create-coat-picker")).toBe(0);
  expect(app.count("id:persona-engine-island")).toBe(0);
  expect(app.count("id:persona-preset-quick-picks")).toBe(0);
  expect(app.count("id:persona-preset-general")).toBe(0);
  expect(app.count("id:persona-preset-coding")).toBe(0);
  expect(app.count("id:persona-preset-design")).toBe(0);
  expect(app.count("id:persona-preset-writing")).toBe(0);
  expect(app.count("id:persona-preset-research")).toBe(0);
  expect(app.count("id:persona-look-row")).toBe(1);
  expect(app.count("id:persona-engine-row")).toBe(1);
  expect(Math.round(app.layout("id:persona-name-input")!.height)).toBe(36);
  expect(Math.round(app.layout("id:persona-description-input")!.height)).toBe(36);
  expect(app.texts()).not.toContain("Adopt");
  expect(app.texts()).not.toContain("领养");
});

test("configure disclosure moves main to look to engine and back", async () => {
  const app = await launch();
  await openSheet(app);
  await app.press("id:create-option-blank");
  await app.waitFor("id:persona-configure-main");

  await app.press("id:persona-look-row");
  await app.waitFor("id:persona-create-coat-picker");
  expect(app.count("id:persona-name-input")).toBe(0);
  expect(app.texts()).toContain("Choose a look");
  expect(app.texts()).toContain("Pick a cat or dog, or upload a custom avatar");
  expect(app.texts()).toContain("Done");
  await app.press("id:persona-create-coat-shiba");
  expect(app.accessibility("id:persona-create-coat-shiba")?.selected).toBe(true);
  await app.press("id:create-submit");
  await app.waitFor("id:persona-configure-main");

  await app.press("id:persona-engine-row");
  await app.waitFor("id:persona-model-list");
  expect(app.texts()).toContain("Engine and model");
  expect(app.texts()).toContain("Choose the engine, default model, and thinking depth");
  expect(app.count("id:persona-thinking-segmented")).toBe(1);
  await app.press("id:create-submit");
  await app.waitFor("id:persona-configure-main");
});

test("the Studio Mat shortcuts open look and engine directly", async () => {
  const app = await launch();
  await openSheet(app);
  await app.press("id:create-option-blank");
  await app.waitFor("id:persona-configure-main");

  await app.press("id:create-preview-look-button");
  await app.waitFor("id:persona-create-coat-picker");
  await app.press("id:create-back");
  await app.waitFor("id:persona-configure-main");

  await app.press("id:create-preview-engine-summary");
  await app.waitFor("id:persona-model-list");
  await app.press("id:create-back");
  await app.waitFor("id:persona-configure-main");
  await app.press("id:create-back");
  await app.waitFor("id:create-option-blank");
});

test("Escape backs out one disclosure level at a time", async () => {
  const app = await launch();
  await openSheet(app);
  await app.press("id:create-option-blank");
  await app.waitFor("id:persona-configure-main");
  await app.press("id:persona-look-row");
  await app.waitFor("id:persona-create-coat-picker");

  await app.keyboard.press("escape");
  await app.waitFor("id:persona-configure-main");
  expect(app.count("id:create-sheet-layer")).toBe(1);
  await app.keyboard.press("escape");
  await app.waitFor("id:create-option-blank");
  expect(app.count("id:create-sheet-layer")).toBe(1);
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:create-sheet-layer") === 0);
});

test("ten engines stay inside customize engine's left rail and switch models directly", async () => {
  const ids = ["pi", "claude", "codex", "devin", "cursor", "opencode", "gemini", "copilot", "amp", "antigravity"];
  const app = await launch({ "harness.agents": JSON.stringify(ids) });
  await openSheet(app);
  await app.press("id:create-option-blank");
  await app.waitFor("id:persona-configure-main");
  await app.press("id:persona-engine-row");
  await app.waitFor("id:persona-engine-rail");

  const panel = app.layout("id:persona-engine-subview")!;
  const rail = app.layout("id:persona-engine-rail")!;
  expect(Math.round(rail.width)).toBe(48);
  expect(rail.y + rail.height).toBeLessThanOrEqual(panel.y + panel.height + 1);
  for (const id of ids) expect(app.count(`id:persona-engine-${id}`)).toBe(1);

  await app.press("id:persona-engine-gemini");
  await app.waitUntil(() => app.accessibility("id:persona-engine-gemini")?.selected === true);
  expect(app.count("id:persona-engine-header")).toBe(0);
  expect(app.count("id:persona-thinking-segmented")).toBe(1);
  expect(app.count("id:persona-model-skeleton") + app.count("id:persona-model-fallback") + app.count("id:persona-model-list")).toBeGreaterThan(0);
  await app.press("id:create-submit");
  await app.waitFor("id:persona-configure-main");
});

test("a cold engine keeps the chosen thinking level through creation", async () => {
  const app = await launch({ "harness.agents": JSON.stringify(["pi", "antigravity"]) });
  await openSheet(app);
  await app.press("id:create-option-blank");
  await app.waitFor("id:persona-configure-main");
  await app.press("id:persona-engine-row");
  await app.waitFor("id:persona-model-list");

  await app.press("id:persona-engine-antigravity");
  await app.waitFor("id:persona-model-skeleton");
  await app.press("id:persona-thinking-high");
  expect(app.accessibility("id:persona-thinking-high")?.selected).toBe(true);
  await app.press("id:create-submit");
  await app.waitFor("id:persona-configure-main");

  await app.type("id:persona-name-input", "Nova");
  await app.press("id:create-submit");
  await app.waitUntil(() => app.count("id:persona-create-form") === 0);
  await app.waitFor("text:Hey, I'm Nova.");
  const stored = JSON.parse(app.storage()["pipi.prefs.v1"] ?? "{}");
  expect(stored.personaSessionChoices?.nova?.agents?.antigravity?.thinkingLevel).toBe("high");
});

test("a preset keeps cold-engine effort in the adoption input", async () => {
  const app = await launch({ "harness.agents": JSON.stringify(["pi", "antigravity"]) });
  await openSheet(app);
  await app.press("id:create-option-preset-tech-radar");
  await app.waitFor("id:preset-configure-main");
  await app.press("id:preset-engine-row");
  await app.waitFor("id:preset-model-list");

  await app.press("id:preset-engine-antigravity");
  await app.waitFor("id:preset-model-skeleton");
  await app.press("id:preset-thinking-high");
  await app.press("id:create-submit");
  await app.waitFor("id:preset-configure-main");
  await app.press("id:create-submit");
  await app.waitUntil(() => app.count("id:create-sheet-layer") === 0, { timeout: 8000 });

  const adoptions = JSON.parse(app.storage()["harness.presetAdoptions"] ?? "[]");
  expect(adoptions.length).toBe(1);
  expect(adoptions[0].agentId).toBe("antigravity");
  expect(adoptions[0].thinkingLevel).toBe("high");
});

test("the WeChat preset explains scanning before and after connection", async () => {
  const app = await launch();
  await openSheet(app);
  await app.press("id:create-option-preset-wechat-companion");
  await app.waitFor("id:preset-wechat-qr-start");
  expect(app.texts()).toContain("Show WeChat QR code");
  expect(app.texts()).toContain("You can also create first and scan later in the conversation");

  await app.press("id:preset-wechat-qr-start");
  await app.waitFor("text:Scan with WeChat on your phone");
  await app.waitFor("id:preset-wechat-connected", { timeout: 6000 });
  expect(app.texts()).toContain("Connected to WeChat");
  expect(app.texts()).toContain("After you create it, copy the pairing code on the conversation page and send it to the WeChat bot.");
});

test("one person starts a chat, two make a group", async () => {
  const app = await launch();
  await openSheet(app);

  await app.press("id:create-option-agent-researcher");
  await app.waitFor("id:create-chip-researcher");
  expect(app.texts()).toContain("Start chat");
  expect(app.count("id:create-group-name-row")).toBe(0);
  await app.press("id:create-submit");
  await app.waitFor("text:Hey, I'm Researcher.");

  await app.press("id:sidebar-create");
  await app.waitFor("id:create-sheet");
  await app.press("id:create-option-agent-default");
  await app.press("id:create-option-agent-researcher");
  await app.waitFor("id:create-group-name-row");
  expect(await app.value("id:create-group-name")).toBe("Pip and Researcher");
  expect(app.texts()).toContain("Create group");

  // Deleting one member folds the group name away and the button back to a chat.
  await app.press("id:create-chip-remove-researcher");
  await app.waitUntil(() => app.count("id:create-group-name-row") === 0);
  expect(app.texts()).toContain("Start chat");

  await app.press("id:create-option-agent-researcher");
  await app.waitFor("id:create-group-name-row");
  await app.press("id:create-submit");
  await app.waitFor("id:group-chat");
});


test("Enter with members on the line and an empty query submits instead of moving another row", async () => {
  const app = await launch();
  await openSheet(app);

  await app.press("id:create-option-agent-researcher");
  await app.waitFor("id:create-chip-researcher");
  await app.submit("id:create-recipient-input");
  await app.waitFor("text:Hey, I'm Researcher.");

  await app.press("id:sidebar-create");
  await app.waitFor("id:create-sheet");
  await app.press("id:create-option-agent-default");
  await app.press("id:create-option-agent-researcher");
  await app.waitFor("id:create-group-name-row");
  await app.submit("id:create-recipient-input");
  await app.waitFor("id:group-chat");
});

test("Enter with a non-empty query still picks the matching row before group submission", async () => {
  const app = await launch();
  await openSheet(app);

  await app.press("id:create-option-agent-default");
  await app.waitFor("id:create-chip-default");
  await app.type("id:create-recipient-input", "research");
  await app.keyboard.press("enter");
  await app.waitFor("id:create-chip-researcher");
  expect(app.count("id:create-sheet")).toBe(1);

  await app.submit("id:create-recipient-input");
  await app.waitFor("id:group-chat");
});

test("returning from a preset fully resets the configure draft before a blank start", async () => {
  const app = await launch();
  await openSheet(app);
  await app.press("id:create-option-preset-tech-radar");
  await app.waitFor("id:preset-config");
  await app.waitUntil(() => app.enabled("id:create-submit") === true);
  await app.press("id:create-back");
  await app.waitFor("id:create-option-blank");
  await app.press("id:create-option-blank");
  await app.waitFor("id:persona-create-form");
  expect(await app.value("id:persona-name-input")).toBe("");
  await app.waitUntil(() => app.enabled("id:create-submit") === false);
});

test("with no usable coding engine the configure view degrades with an explanation and cannot submit", async () => {
  const app = await launch({ "harness.agents": "[]" });
  await openSheet(app);
  await app.press("id:create-option-blank");
  await app.waitFor("id:persona-create-form");
  await app.waitFor("id:create-no-engine");
  expect(app.texts()).toContain("No coding engine is available. Install or sign in to one first.");
  await app.type("id:persona-name-input", "Nova");
  await app.submit("id:persona-name-input");
  expect(app.count("id:persona-create-form")).toBe(1);
  await app.waitUntil(() => app.enabled("id:create-submit") === false);
});


test("a preset cannot silently adopt an engine that cannot use agent tools", async () => {
  const app = await launch({ "harness.agents": JSON.stringify(["opencode"]) });
  await openSheet(app);
  await app.press("id:create-option-preset-repo-auditor");
  await app.waitFor("id:preset-workspace-input");
  await app.waitUntil(() => app.count("id:preset-engine-opencode") === 0);
  await app.waitFor("id:preset-no-orchestration-engine");
  await app.waitUntil(() => app.enabled("id:create-submit") === false);
});

test("a typed name becomes the name of the new Super Agent", async () => {
  const app = await launch();
  await openSheet(app);

  await app.type("id:create-recipient-input", "Nova");
  await app.waitFor("text:New Super Agent");
  await app.press("id:create-option-blank");
  await app.waitFor("id:persona-create-form");
  expect(await app.value("id:persona-name-input")).toBe("Nova");

  await app.type("id:persona-description-input", "A careful researcher");
  await app.press("id:create-submit");
  await app.waitUntil(() => app.count("id:persona-create-form") === 0);
  await app.waitFor("text:Hey, I'm Nova.");
  await app.waitFor("id:sidebar-persona-nova");
});

test("creating a preset Super Agent sends the same adoption the old card did", async () => {
  const app = await launch();
  await openSheet(app);
  await app.press("id:create-option-preset-repo-auditor");
  await app.waitFor("id:preset-workspace-input");
  await app.press("id:create-submit");
  await app.waitUntil(() => app.count("id:create-sheet-layer") === 0, { timeout: 8000 });
  await app.waitFor("text:Bug Hunter");

  const adoptions = JSON.parse(app.storage()["harness.presetAdoptions"] ?? "[]");
  expect(adoptions.length).toBe(1);
  expect(adoptions[0].presetId).toBe("repo-auditor");
  expect(adoptions[0].name).toBe("Bug Hunter");
  expect(adoptions[0].selectedTriggerKeys.length).toBeGreaterThan(0);
});

test("a preset that cannot work yet keeps the footer disabled and says why", async () => {
  const app = await launch({
    "harness.presetProbe": JSON.stringify({
      git: { installed: true, isRepository: false },
      gh: { installed: true, authenticated: false },
    }),
  });
  await openSheet(app);
  await app.press("id:create-option-preset-github-steward");
  await app.waitFor("id:preset-github-repo-input");
  await app.clear("id:preset-github-repo-input");
  await app.waitUntil(() => app.enabled("id:create-submit") === false);
  await app.type("id:preset-github-repo-input", "blueberrycongee/pipi");
  await app.waitUntil(() => app.enabled("id:create-submit") === true);
});

test("Escape steps from configure back to the list, then closes", async () => {
  const app = await launch();
  await openSheet(app);
  await app.press("id:create-option-blank");
  await app.waitFor("id:persona-create-form");
  await app.keyboard.press("escape");
  await app.waitFor("id:create-option-blank");
  expect(app.count("id:create-sheet-layer")).toBe(1);
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:create-sheet-layer") === 0);
});

test("the bots this Mac already has import through the same panel", async () => {
  const app = await launch({
    "harness.discoveredBots": JSON.stringify([
      {
        key: "hermes:default",
        source: "hermes",
        sourceLabel: "Hermes",
        sourceId: "default",
        sourceDisplayPath: "~/.hermes",
        name: "Hermes Agent",
        description: "An intelligent AI assistant.",
        rawSoul: "You are Hermes Agent.",
        rawUser: "User works on Hermes internals.\n",
        memoryItemCount: 1,
      },
    ]),
  });
  await openSheet(app);
  await app.press("id:create-import");
  await app.waitFor("id:persona-import-form");
  await app.waitFor("id:persona-import-hermes-default");
  expect(app.count("id:persona-import-submit")).toBe(1);
  expect(app.count("id:persona-import-create-by-hand")).toBe(1);
  expect(app.count("id:create-submit")).toBe(0);
  await app.press("id:persona-import-submit");
  await app.waitUntil(() => app.count("id:persona-import-form") === 0, { timeout: 8000 });
  await app.waitFor("text:Hermes Agent");
});

test("the panel fits a narrow window without clipping the list or the footer", async () => {
  const app = await open("./Harness.tsx", {
    width: 520,
    height: 620,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: { "harness.scenario": "welcome" },
  });
  await app.waitFor("text:What are we building?");
  await app.press("label:Show sidebar");
  await app.waitFor("id:sidebar-drawer");
  await app.press("id:sidebar-create");
  await app.waitFor("id:create-sheet");
  const sheet = app.layout("id:create-sheet")!;
  expect(sheet.x).toBeGreaterThanOrEqual(0);
  expect(Math.round(sheet.width)).toBe(456);
  expect(app.count("id:create-preview")).toBe(0);
  const submit = app.layout("id:create-submit")!;
  expect(submit.x + submit.width).toBeLessThanOrEqual(sheet.x + sheet.width + 1);
  await app.press("id:create-option-blank");
  await app.waitFor("id:persona-create-form");
  const stage = app.layout("id:create-configure-stage")!;
  expect(stage.height).toBeGreaterThan(0);
});

test("group preview avatar updates reactively for 3+ members and long blurbs stay inside the row", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 920,
    platform: "macos",
    locale: "zh-CN",
    storage: {
      "harness.scenario": "welcome",
      "pipi.prefs.v1": JSON.stringify({ language: "zh" }),
      "harness.daemonSessions": JSON.stringify([
        { ...personaSeed("default", "Pip", now - 80_000), description: "" },
        {
          ...personaSeed("mobile", "移动与多端", now - 70_000),
          description: "专注负责 pipi 手机端 (iOS-first) 与多端云同步、跨设备连接体验、推送与离线队列",
        },
        {
          ...personaSeed("i18n", "多语言工坊", now - 60_000),
          description: "负责 pipi 多语言国际化 (i18n) 与首次引导 (Onboarding) 多语种体验优化与文案审核",
        },
      ]),
    },
  });

  await app.waitFor("id:sidebar-create");
  await app.press("id:sidebar-create");
  await app.waitFor("id:create-sheet");

  await app.press("id:create-option-agent-default");
  await app.press("id:create-option-agent-mobile");
  await app.waitFor("id:create-preview-group");
  expect(await app.value("id:create-group-name")).toBe("Pip 和 移动与多端");

  await app.press("id:create-option-agent-i18n");
  expect(await app.value("id:create-group-name")).toBe("Pip、移动与多端、多语言工坊");
  expect(app.texts()).not.toContain("Pip、移动与多端 及另外 1 人");

  // Long blurbs must stay inside the row without pushing the option wider than the sheet.
  const sheet = app.layout("id:create-sheet")!;
  const mobileRow = app.layout("id:create-option-agent-mobile")!;
  const i18nRow = app.layout("id:create-option-agent-i18n")!;
  expect(mobileRow.x + mobileRow.width).toBeLessThanOrEqual(sheet.x + sheet.width + 1);
  expect(i18nRow.x + i18nRow.width).toBeLessThanOrEqual(sheet.x + sheet.width + 1);

  // Editing the name and deselecting back down to 1 member via row click resets the custom name.
  await app.clear("id:create-group-name");
  await app.type("id:create-group-name", "自定义群名");
  await app.press("id:create-option-agent-i18n");
  await app.press("id:create-option-agent-mobile");
  await app.waitUntil(() => app.count("id:create-group-name-row") === 0);
  await app.press("id:create-option-agent-i18n");
  await app.waitFor("id:create-group-name-row");
  expect(await app.value("id:create-group-name")).toBe("Pip 和 多语言工坊");
});
