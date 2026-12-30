import { expect, open, test } from "nsh/test";

// Refactored native IM creation flow:
// - Lightweight `+` split menu popover (New Super Agent / New Group / Import)
// - Centered FloatingLayer modal with 48px single-exit header (no dual Back + ×)
// - Compact 480px New Super Agent modal with top 32px template strip, 56px
//   clickable avatar + 2-row inputs, single Engine & Model row, right Cancel/Create
// - Standard 480px New Group modal with combined token/search bar (zero list jump,
//   Backspace), 44px contact rows with right 18px checkboxes, and
//   on-demand live GroupAvatar + placeholder-driven group name + Create group (N)
//
//   nsh test CreateSheet.test.tsx

const now = Date.now();

const personaSeed = (personaId: string, title: string, createdAt: number, extra: Record<string, unknown> = {}) => ({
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
  ...extra,
});

const launch = (storage: Record<string, string> = {}, size?: { width?: number; height?: number }) =>
  open("./Harness.tsx", {
    width: size?.width ?? 1180,
    height: size?.height ?? 920,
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

async function openAgentModal(app: any) {
  await app.waitFor("text:What are we building?");
  await app.press("id:sidebar-create");
  await app.waitFor("id:create-menu-agent");
  await app.press("id:create-menu-agent");
  await app.waitFor("id:create-agent-view");
}

async function openGroupModal(app: any) {
  await app.waitFor("text:What are we building?");
  await app.press("id:sidebar-create");
  await app.waitFor("id:create-menu-group");
  await app.press("id:create-menu-group");
  await app.waitFor("id:create-group-view");
}

test("the Super Agents + button opens a lightweight split menu and disables New Group when fewer than 2 agents exist", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 920,
    platform: "macos",
    locale: "en-US",
    storage: {
      "harness.scenario": "welcome",
      "harness.daemonSessions": JSON.stringify([personaSeed("default", "Pip", now - 80_000)]),
    },
  });
  await app.waitFor("id:sidebar-personas");
  expect(app.count("id:sidebar-create")).toBe(1);
  expect(app.count("id:sidebar-group-add")).toBe(0);
  expect(app.count("id:sidebar-persona-add")).toBe(0);

  await app.press("id:sidebar-create");
  await app.waitFor("id:create-menu");
  expect(app.count("id:create-menu-agent")).toBe(1);
  expect(app.count("id:create-menu-group")).toBe(1);
  expect(app.count("id:create-menu-import")).toBe(1);
  expect(app.enabled("id:create-menu-group")).toBe(false);
  expect(app.texts()).toContain("Needs at least 2 Super Agents");

  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:create-menu") === 0);
});

test("New Super Agent modal uses a centered 480px FloatingLayer, 48px single-exit header, 32px top template strip, 56px avatar, and single engine row", async () => {
  const app = await launch();
  await openAgentModal(app);

  // Centered FloatingLayer with single exit (× only, no left Back, no 300px preview pillar, no duplicate bottom import).
  expect(app.count("id:create-close")).toBe(1);
  expect(app.count("id:create-back")).toBe(0);
  expect(app.count("id:create-preview")).toBe(0);
  expect(app.count("id:create-import")).toBe(0);
  expect(Math.round(app.layout("id:create-stage-header")!.height)).toBe(48);
  expect(Math.round(app.layout("id:create-sheet-layer-panel")!.width)).toBe(480);
  expect(Math.round(app.layout("id:create-template-strip")!.height)).toBe(32);

  // Compact IM identity header: 56×56 avatar + 36px Name + 32px Description.
  expect(Math.round(app.layout("id:persona-avatar-trigger")!.width)).toBe(56);
  expect(Math.round(app.layout("id:persona-avatar-trigger")!.height)).toBe(56);
  expect(Math.round(app.layout("id:persona-name-input")!.height)).toBe(36);
  expect(Math.round(app.layout("id:persona-description-input")!.height)).toBe(32);

  // Top template strip lists Blank + all 6 presets; switching in place updates fields cleanly.
  expect(app.accessibility("id:create-template-blank")?.selected).toBe(true);
  for (const id of ["repo-auditor", "github-steward", "tech-radar", "docs-notes", "wechat-companion", "slack-companion", "imessage-companion"]) {
    await app.waitFor(`id:create-template-${id}`);
  }
  expect(app.count("id:persona-engine-trigger")).toBe(1);
  expect(app.count("id:persona-thinking-fader")).toBe(0);

  // Avatar click opens frameless PersonaAvatarChoices popover; Escape closes popover before modal.
  await app.press("id:persona-avatar-trigger");
  await app.waitFor("id:persona-create-coat-picker");
  await app.press("id:persona-create-coat-shiba");
  expect(app.accessibility("id:persona-create-coat-shiba")?.selected).toBe(true);
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:persona-create-coat-picker") === 0);
  expect(app.count("id:create-sheet-layer")).toBe(1);

  // Switching to a preset pill swaps in place inside the same modal without any dual exit.
  await app.press("id:create-template-tech-radar");
  await app.waitFor("id:preset-config");
  expect(app.count("id:create-back")).toBe(0);
  expect(app.count("id:create-close")).toBe(1);
  expect(await app.value("id:preset-name-input")).toBe("Tech Radar");
  await app.waitFor("id:preset-topic-ai-engineering");
  expect(app.count("id:preset-engine-trigger")).toBe(1);

  // Switching back to Blank resets to a clean blank form.
  await app.press("id:create-template-blank");
  await app.waitFor("id:persona-create-form");
  expect(await app.value("id:persona-name-input")).toBe("");
  await app.waitUntil(() => app.enabled("id:create-submit") === false);

  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:create-sheet-layer") === 0);
});

test("ten engines stay inside the 48px left icon rail popover and switch models directly", async () => {
  const ids = ["pi", "claude", "codex", "devin", "cursor", "opencode", "gemini", "copilot", "amp", "antigravity"];
  const app = await launch({ "harness.agents": JSON.stringify(ids) });
  await openAgentModal(app);
  await app.press("id:persona-engine-trigger");
  await app.waitFor("id:persona-engine-rail");

  const panel = app.layout("id:persona-engine-panel")!;
  const rail = app.layout("id:persona-engine-rail")!;
  expect(Math.round(rail.width)).toBe(48);
  expect(rail.y + rail.height).toBeLessThanOrEqual(panel.y + panel.height + 1);
  for (const id of ids) expect(app.count(`id:persona-engine-${id}`)).toBe(1);

  await app.press("id:persona-engine-gemini");
  await app.waitUntil(() => app.accessibility("id:persona-engine-gemini")?.selected === true);
  // Multi-engine creation forms show the light context header without any live-session "Current" badge or rail bar.
  expect(app.count("id:persona-engine-header")).toBe(1);
  expect(app.count("id:persona-current-engine")).toBe(0);
  expect(app.count("id:persona-engine-active-indicator")).toBe(0);
  expect(app.count("id:persona-thinking-fader")).toBe(1);
  expect(app.count("id:persona-model-skeleton") + app.count("id:persona-model-fallback") + app.count("id:persona-model-list")).toBeGreaterThan(0);

  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:persona-engine-panel") === 0);
  expect(app.count("id:create-sheet-layer")).toBe(1);
});

test("in a 640px short window the Blank and Preset engine popovers stay inside the viewport without covering their trigger", async () => {
  const app = await launch({ "harness.agents": JSON.stringify(["pi", "claude", "codex"]) }, { width: 1180, height: 640 });
  await openAgentModal(app);

  // Blank form engine popover
  await app.press("id:persona-engine-trigger");
  await app.waitFor("id:persona-engine-panel");
  const blankTrigger = app.layout("id:persona-engine-trigger")!;
  const blankPanel = app.layout("id:persona-engine-panel")!;
  expect(Math.round(blankPanel.width)).toBe(420);
  expect(Math.round(blankPanel.height)).toBeLessThanOrEqual(436);
  expect(blankPanel.y).toBeGreaterThanOrEqual(0);
  expect(blankPanel.y + blankPanel.height).toBeLessThanOrEqual(640);
  expect(blankPanel.y >= blankTrigger.y + blankTrigger.height || blankPanel.y + blankPanel.height <= blankTrigger.y).toBe(true);

  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:persona-engine-panel") === 0);

  // Preset form engine popover
  await app.press("id:create-template-tech-radar");
  await app.waitFor("id:preset-engine-trigger");
  await app.press("id:preset-engine-trigger");
  await app.waitFor("id:preset-engine-panel");
  const presetTrigger = app.layout("id:preset-engine-trigger")!;
  const presetPanel = app.layout("id:preset-engine-panel")!;
  expect(Math.round(presetPanel.width)).toBe(420);
  expect(Math.round(presetPanel.height)).toBeLessThanOrEqual(436);
  expect(presetPanel.y).toBeGreaterThanOrEqual(0);
  expect(presetPanel.y + presetPanel.height).toBeLessThanOrEqual(640);
  expect(presetPanel.y >= presetTrigger.y + presetTrigger.height || presetPanel.y + presetPanel.height <= presetTrigger.y).toBe(true);
});

test("a cold engine keeps the chosen thinking level through creation", async () => {
  const app = await launch({ "harness.agents": JSON.stringify(["pi", "antigravity"]) });
  await openAgentModal(app);
  await app.press("id:persona-engine-trigger");
  await app.waitFor("id:persona-model-list");

  await app.press("id:persona-engine-antigravity");
  await app.waitFor("id:persona-model-skeleton");
  await app.press("id:persona-thinking-high");
  expect(app.accessibility("id:persona-thinking-high")?.selected).toBe(true);
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:persona-engine-panel") === 0);

  await app.type("id:persona-name-input", "Nova");
  await app.press("id:create-submit");
  await app.waitUntil(() => app.count("id:create-sheet-layer") === 0);
  await app.waitFor("text:Hey, I'm Nova.");
  const stored = JSON.parse(app.storage()["pipi.prefs.v1"] ?? "{}");
  expect(stored.personaSessionChoices?.nova?.agents?.antigravity?.thinkingLevel).toBe("high");
});

test("a preset keeps cold-engine effort in the adoption input", async () => {
  const app = await launch({ "harness.agents": JSON.stringify(["pi", "antigravity"]) });
  await openAgentModal(app);
  await app.press("id:create-template-tech-radar");
  await app.waitFor("id:preset-config");
  await app.press("id:preset-engine-trigger");
  await app.waitFor("id:preset-model-list");

  await app.press("id:preset-engine-antigravity");
  await app.waitFor("id:preset-model-skeleton");
  await app.press("id:preset-thinking-high");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:preset-engine-panel") === 0);

  await app.press("id:create-submit");
  await app.waitUntil(() => app.count("id:create-sheet-layer") === 0, { timeout: 8000 });

  const adoptions = JSON.parse(app.storage()["harness.presetAdoptions"] ?? "[]");
  expect(adoptions.length).toBe(1);
  expect(adoptions[0].agentId).toBe("antigravity");
  expect(adoptions[0].thinkingLevel).toBe("high");
});

test("the WeChat preset explains scanning before and after connection", async () => {
  const app = await launch();
  await openAgentModal(app);
  await app.press("id:create-template-wechat-companion");
  await app.waitFor("id:preset-wechat-qr-start");
  expect(app.texts()).toContain("Show WeChat QR code");
  expect(app.texts()).toContain("You can also create first and scan later in the conversation");

  await app.press("id:preset-wechat-qr-start");
  await app.waitFor("text:Scan with WeChat on your phone");
  await app.waitFor("id:preset-wechat-connected", { timeout: 6000 });
  expect(app.texts()).toContain("Connected to WeChat");
  expect(app.texts()).toContain("After you create it, copy the pairing code on the conversation page and send it to the WeChat bot.");
});

test("with no usable coding engine the blank modal degrades with an explanation and cannot submit", async () => {
  const app = await launch({ "harness.agents": "[]" });
  await openAgentModal(app);
  await app.waitFor("id:create-no-engine");
  expect(app.texts()).toContain("No coding engine is available. Install or sign in to one first.");
  await app.type("id:persona-name-input", "Nova");
  await app.submit("id:persona-name-input");
  expect(app.count("id:persona-create-form")).toBe(1);
  await app.waitUntil(() => app.enabled("id:create-submit") === false);
});

test("a preset cannot silently adopt an engine that cannot use agent tools", async () => {
  const app = await launch({ "harness.agents": JSON.stringify(["opencode"]) });
  await openAgentModal(app);
  await app.press("id:create-template-repo-auditor");
  await app.waitFor("id:preset-workspace-input");
  await app.waitFor("id:preset-no-orchestration-engine");
  await app.waitUntil(() => app.enabled("id:create-submit") === false);
});

test("creating a blank Super Agent and a preset Super Agent both work smoothly", async () => {
  const app = await launch();
  await openAgentModal(app);
  await app.type("id:persona-name-input", "Nova");
  await app.type("id:persona-description-input", "A careful researcher");
  await app.press("id:create-submit");
  await app.waitUntil(() => app.count("id:create-sheet-layer") === 0);
  await app.waitFor("text:Hey, I'm Nova.");
  await app.waitFor("id:sidebar-persona-nova");

  await app.press("id:sidebar-create");
  await app.waitFor("id:create-menu-agent");
  await app.press("id:create-menu-agent");
  await app.waitFor("id:create-template-repo-auditor");
  await app.press("id:create-template-repo-auditor");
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

test("a preset that cannot work yet keeps the footer disabled until configured", async () => {
  const app = await launch({
    "harness.presetProbe": JSON.stringify({
      git: { installed: true, isRepository: false },
      gh: { installed: true, authenticated: false },
    }),
  });
  await openAgentModal(app);
  await app.press("id:create-template-github-steward");
  await app.waitFor("id:preset-github-repo-input");
  await app.clear("id:preset-github-repo-input");
  await app.waitUntil(() => app.enabled("id:create-submit") === false);
  await app.type("id:preset-github-repo-input", "blueberrycongee/pipi");
  await app.waitUntil(() => app.enabled("id:create-submit") === true);
});

test("New Group modal combines search + chips without list jump, keeps autoGroupName as placeholder, and enables Create group (N) at 2+", async () => {
  const app = await launch();
  await openGroupModal(app);

  // Single-exit 48px header, 480px width, no member-count counter, disabled plain "Create group" (no count).
  expect(app.count("id:create-close")).toBe(1);
  expect(app.count("id:create-back")).toBe(0);
  expect(Math.round(app.layout("id:create-stage-header")!.height)).toBe(48);
  expect(Math.round(app.layout("id:create-sheet-layer-panel")!.width)).toBe(480);
  expect(app.count("id:create-group-counter")).toBe(0);
  expect(app.texts()).not.toContain("0 / 32");
  expect(app.texts()).toContain("Select at least 2 members");
  expect(app.texts()).toContain("Create group");
  expect(app.texts()).not.toContain("Create group (0)");
  expect(app.enabled("id:create-submit")).toBe(false);
  expect(app.count("id:create-group-name-row")).toBe(0);

  // 44px contact rows with right 18px circular checkmarks.
  const firstRowBefore = app.layout("id:create-option-agent-default")!;
  const listBefore = app.layout("id:create-list")!;
  expect(Math.round(firstRowBefore.height)).toBe(44);
  expect(Math.round(app.layout("id:create-option-check-default")!.width)).toBe(18);
  expect(app.layout("id:create-option-check-default")!.x).toBeGreaterThan(firstRowBefore.x + firstRowBefore.width / 2);

  // Selecting the 1st member adds a chip inside the top token bar with ZERO downward jump of the list.
  await app.press("id:create-option-agent-default");
  await app.waitFor("id:create-chip-default");
  expect(Math.round(app.layout("id:create-list")!.y)).toBe(Math.round(listBefore.y));
  expect(app.count("id:create-group-counter")).toBe(0);
  expect(app.texts()).not.toContain("1 / 32");
  expect(app.enabled("id:create-submit")).toBe(false);
  expect(app.texts()).not.toContain("Create group (1)");
  expect(app.count("id:create-group-name-row")).toBe(0);

  // Selecting the 2nd member reveals [32px live GroupAvatar + placeholder-driven name input] and enables Create group (2).
  await app.press("id:create-option-agent-researcher");
  await app.waitFor("id:create-group-name-row");
  await app.waitFor("id:create-preview-group");
  expect(await app.value("id:create-group-name")).toBe("");
  expect(app.texts()).toContain("Pip and Researcher");
  expect(app.texts()).toContain("Create group (2)");
  expect(app.enabled("id:create-submit")).toBe(true);
  expect(app.count("id:create-group-hint")).toBe(0);

  // Removing a chip drops back below 2 and folds the group name row away cleanly.
  await app.press("id:create-chip-remove-researcher");
  await app.waitUntil(() => app.count("id:create-group-name-row") === 0);
  expect(app.enabled("id:create-submit")).toBe(false);

  // Typing a search query filters the checklist; pressing Enter picks the top match and clears search.
  await app.type("id:create-group-search", "research");
  await app.waitUntil(() => app.count("id:create-option-agent-researcher") === 1 && app.count("id:create-option-agent-writer") === 0);
  await app.submit("id:create-group-search");
  await app.waitFor("id:create-chip-researcher");
  await app.waitFor("id:create-group-name-row");
  expect(await app.value("id:create-group-search")).toBe("");

  // Pressing Enter on empty search with 2+ members submits the group with the auto-generated placeholder name.
  await app.submit("id:create-group-search");
  await app.waitFor("id:group-chat");
  await app.waitFor("text:Pip and Researcher");
});

test("IME composition in the member search never drops a chip, shows no placeholder, and cannot submit", async () => {
  const app = await launch();
  await openGroupModal(app);
  await app.press("id:create-option-agent-default");
  await app.press("id:create-option-agent-researcher");
  await app.waitFor("id:create-chip-remove-researcher");
  expect(app.texts()).toContain("Add another…");

  // Marked text hides the placeholder and holds chips and submits off.
  await app.compose("id:create-group-search", "xie");
  await app.waitUntil(() => !app.texts().includes("Add another…"), { timeout: 3000 });
  await app.keyboard.press("backspace");
  expect(app.count("id:create-chip-remove-researcher")).toBe(1);
  // First Enter during composition commits the IME text without submitting the group.
  await app.keyboard.press("enter");
  await app.wait(200);
  expect(app.count("id:group-chat")).toBe(0);
  expect(app.count("id:create-group-view")).toBe(1);
  expect(await app.value("id:create-group-search")).toBe("xie");

  // Clearing the committed text restores the placeholder and Backspace deletes the last chip again.
  await app.clear("id:create-group-search");
  await app.waitUntil(() => app.texts().includes("Add another…"), { timeout: 3000 });
  await app.keyboard.press("backspace");
  await app.waitUntil(() => app.count("id:create-chip-remove-researcher") === 0, { timeout: 3000 });
  expect(app.count("id:create-chip-remove-default")).toBe(1);
}, 30000);

test("New Group shows a calm empty state with an in-place Create a Super Agent button when fewer than 2 agents exist", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 920,
    platform: "macos",
    locale: "en-US",
    storage: {
      "harness.scenario": "welcome",
      "harness.daemonSessions": JSON.stringify([personaSeed("default", "Pip", now - 80_000)]),
    },
  });
  await app.waitFor("text:What are we building?");
  await app.keyboard.press("mod+k");
  await app.type("label:Commands", "New Group Chat");
  await app.waitFor("id:palette-row-new-group-chat");
  await app.keyboard.press("enter");
  await app.waitFor("id:create-group-empty");
  expect(app.texts()).toContain("A group chat needs at least 2 Super Agents.");

  await app.press("id:create-group-empty-new-agent");
  await app.waitFor("id:create-agent-view");
  await app.waitFor("id:persona-create-form");
});

test("the bots this Mac already has import through the dedicated Import modal", async () => {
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
  await app.waitFor("text:What are we building?");
  await app.press("id:sidebar-create");
  await app.waitFor("id:create-menu-import");
  await app.press("id:create-menu-import");
  await app.waitFor("id:persona-import-form");
  await app.waitFor("id:persona-import-hermes-default");
  expect(Math.round(app.layout("id:create-sheet-layer-panel")!.width)).toBe(520);
  expect(app.count("id:persona-import-submit")).toBe(1);
  expect(app.count("id:persona-import-create-by-hand")).toBe(1);
  expect(app.count("id:create-submit")).toBe(0);
  await app.press("id:persona-import-submit");
  await app.waitUntil(() => app.count("id:persona-import-form") === 0, { timeout: 8000 });
  await app.waitFor("text:Hermes Agent");
});

test("the modal fits a narrow window without clipping the footer", async () => {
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
  await app.waitFor("id:create-menu-agent");
  await app.press("id:create-menu-agent");
  await app.waitFor("id:persona-create-form");
  const sheet = app.layout("id:create-sheet")!;
  expect(sheet.x).toBeGreaterThanOrEqual(0);
  expect(sheet.x + sheet.width).toBeLessThanOrEqual(520);
  const submit = app.layout("id:create-submit")!;
  expect(submit.x + submit.width).toBeLessThanOrEqual(sheet.x + sheet.width + 1);
});

test("Chinese New Group live placeholder updates for 3+ members and long blurbs stay clipped cleanly inside 44px rows", async () => {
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
  await app.waitFor("id:create-menu-group");
  await app.press("id:create-menu-group");
  await app.waitFor("id:create-group-view");

  await app.press("id:create-option-agent-default");
  await app.press("id:create-option-agent-mobile");
  await app.waitFor("id:create-preview-group");
  expect(await app.value("id:create-group-name")).toBe("");
  expect(app.texts()).toContain("Pip 和 移动与多端");
  expect(app.texts()).toContain("创建群聊 (2)");

  await app.press("id:create-option-agent-i18n");
  expect(app.texts()).toContain("Pip、移动与多端、多语言工坊");
  expect(app.texts()).toContain("创建群聊 (3)");

  // Long blurbs stay neatly inside the 480px modal without pushing rows wider.
  const sheet = app.layout("id:create-sheet")!;
  const mobileRow = app.layout("id:create-option-agent-mobile")!;
  const i18nRow = app.layout("id:create-option-agent-i18n")!;
  expect(mobileRow.x + mobileRow.width).toBeLessThanOrEqual(sheet.x + sheet.width + 1);
  expect(i18nRow.x + i18nRow.width).toBeLessThanOrEqual(sheet.x + sheet.width + 1);
});

test("Backspace deletes the last chip in New Group, and narrow rail + anchors its menu cleanly above the footer", async () => {
  const app = await launch({
    "pipi.prefs.v1": JSON.stringify({ sidebarOpen: true, sidebarRail: true }),
  });
  await app.waitFor("id:sidebar-rail-add");

  // Narrow rail `+` opens the menu cleanly inside window bounds above the footer.
  await app.press("id:sidebar-rail-add");
  await app.waitFor("id:create-menu");
  const railAdd = app.layout("id:sidebar-rail-add")!;
  const menu = app.layout("id:create-menu")!;
  expect(menu.x).toBeGreaterThanOrEqual(0);
  expect(menu.y + menu.height).toBeLessThanOrEqual(railAdd.y + 4);

  await app.press("id:create-menu-group");
  await app.waitFor("id:create-group-view");
  await app.press("id:create-option-agent-default");
  await app.press("id:create-option-agent-researcher");
  await app.waitFor("id:create-chip-researcher");
  await app.waitFor("id:create-group-name-row");

  // Pressing Backspace inside the empty token search bar removes the last chip.
  await app.keyboard.press("backspace");
  await app.waitUntil(() => app.count("id:create-chip-researcher") === 0);
  expect(app.count("id:create-chip-default")).toBe(1);
  expect(app.count("id:create-group-name-row")).toBe(0);

  // Typing in the group name field and pressing Backspace edits the name without deleting chips.
  await app.press("id:create-option-agent-researcher");
  await app.waitFor("id:create-group-name");
  await app.type("id:create-group-name", "AB");
  await app.keyboard.press("backspace");
  expect(await app.value("id:create-group-name")).toBe("A");
  expect(app.count("id:create-chip-researcher")).toBe(1);
});
