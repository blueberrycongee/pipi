import { expect, open, test } from "nsh/test";

// Wave 1 command-hub coverage: direct Super Agents, quiet shortcut hints,
// ⌘↵ split opening, and the zero-dead-end natural-language fallback.
//
//   nsh test Wave1Palette.test.tsx

const personaSeed = (personaId: string, title: string, createdAt: number) => ({
  id: `s_${personaId}`,
  title,
  titleLocked: true,
  persona: true,
  personaId,
  cwd: `/Users/pip/.pipi/personas/${personaId}`,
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
    height: 820,
    platform: "macos",
    locale: "en-US",
    storage: { "harness.scenario": "welcome", ...storage },
  });

test("the palette is a command hub with Super Agents, missing commands, and quiet hints", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.keyboard.press("mod+k");
  await app.waitFor("text:↑↓ Navigate · ↵ Open · ⌘↵ Split · Esc Close");
  const texts = app.texts();
  for (const expected of [
    "Super Agents",
    "Pip",
    "New Super Agent",
    "Open Automations",
    "↑↓ Navigate · ↵ Open · ⌘↵ Split · Esc Close",
  ]) {
    expect(texts).toContain(expected);
  }
});

test("a non-command query always offers Ask Pip and a new-session intent", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.keyboard.press("mod+k");
  await app.type("label:Commands", "tighten the release notes");
  await app.waitFor('text:Ask Pip: "tighten the release notes"');
  const texts = app.texts();
  expect(texts).toContain('Ask Pip: "tighten the release notes"');
  expect(texts.some((text) => text === 'New session in current workspace: "tighten the release notes"' || text === 'New session: "tighten the release notes"')).toBe(true);
  expect(texts).toContain("Intent");
});

test("⌘↵ opens the highlighted Super Agent directly in the split pane", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.keyboard.press("mod+k");
  await app.type("label:Commands", "Pip");
  await app.waitFor("text:Super Agents");
  await app.keyboard.press("mod+enter");
  await app.waitFor("id:split-pane");
  expect(await app.count("id:split-pane")).toBe(1);
});


test("⌘K regular-open dedupes a group already shown in the split pane", async () => {
  const created = Date.now();
  const persona = (personaId: string, title: string) => ({
    id: `s_${personaId}`,
    title,
    titleLocked: true,
    persona: true,
    personaId,
    cwd: `/Users/pip/.pipi/personas/${personaId}`,
    agentId: "pi",
    agentName: "Pi",
    driver: "pi",
    runtimeMode: "full-access",
    status: "idle",
    unread: false,
    loaded: true,
    depth: 0,
    createdAt: created,
    lastActive: created,
  });
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 820,
    platform: "macos",
    locale: "en-US",
    storage: {
      "harness.scenario": "welcome",
      "harness.daemonSessions": JSON.stringify([persona("default", "Pip"), persona("researcher", "Researcher")]),
      "harness.groups": JSON.stringify([
        {
          id: "g_research",
          name: "Research Crew",
          memberPersonaIds: ["default", "researcher"],
          defaultPersonaId: "default",
          createdAt: created,
          updatedAt: created,
          unreadCount: 0,
          messages: [],
        },
      ]),
    },
  });
  await app.waitFor("text:What are we building?");
  await app.keyboard.press("mod+k");
  await app.type("label:Commands", "Research Crew");
  await app.waitFor("text:Research Crew");
  await app.keyboard.press("mod+enter");
  await app.waitFor("id:split-pane >> id:group-chat");
  expect(app.count("id:group-chat")).toBe(1);

  await app.keyboard.press("mod+k");
  await app.type("label:Commands", "Research Crew");
  await app.waitFor("text:Research Crew");
  await app.keyboard.press("enter");
  await app.waitUntil(() => app.count("text:↑↓ Navigate · ↵ Open · ⌘↵ Split · Esc Close") === 0);
  expect(app.count("id:split-pane")).toBe(1);
  expect(app.count("id:group-chat")).toBe(1);
});

test("closing the palette clears the query and disarms ⌘↵", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.keyboard.press("mod+k");
  await app.type("label:Commands", "Pip");
  await app.waitFor("id:palette-row-super-agent-default");

  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("text:↑↓ Navigate · ↵ Open · ⌘↵ Split · Esc Close") === 0);
  await app.keyboard.press("mod+enter");
  await app.wait(250);
  expect(app.count("id:split-pane")).toBe(0);

  await app.keyboard.press("mod+k");
  await app.waitFor("text:↑↓ Navigate · ↵ Open · ⌘↵ Split · Esc Close");
  expect(await app.value("label:Commands")).toBe("");

  await app.type("label:Commands", "Pip");
  await app.waitFor("id:palette-row-super-agent-default");
  await app.keyboard.press("mod+k");
  await app.waitUntil(() => app.count("text:↑↓ Navigate · ↵ Open · ⌘↵ Split · Esc Close") === 0);
  await app.keyboard.press("mod+k");
  await app.waitFor("text:↑↓ Navigate · ↵ Open · ⌘↵ Split · Esc Close");
  expect(await app.value("label:Commands")).toBe("");
});

test("the removed designer keyword matches no Super Agent, and only the highlighted row shows ⌘↵", async () => {
  const created = Date.now();
  const app = await launch({
    "harness.daemonSessions": JSON.stringify([personaSeed("default", "Pip", created), personaSeed("researcher", "Researcher", created + 1)]),
  });
  await app.waitFor("text:What are we building?");
  await app.keyboard.press("mod+k");
  await app.type("label:Commands", "屁屁设计师");
  await app.waitFor('text:Ask Pip: "屁屁设计师"');
  expect(app.count("id:palette-row-super-agent-default")).toBe(0);
  expect(app.count("id:palette-row-super-agent-researcher")).toBe(0);

  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("text:↑↓ Navigate · ↵ Open · ⌘↵ Split · Esc Close") === 0);
  await app.keyboard.press("mod+k");
  await app.waitFor("text:↑↓ Navigate · ↵ Open · ⌘↵ Split · Esc Close");
  for (let n = 0; n < 4; n++) await app.keyboard.press("ArrowDown");
  await app.waitUntil(() => app.texts().filter((text) => text === "⌘↵").length === 1);
  expect(app.texts().filter((text) => text === "⌘↵").length).toBe(1);
});

test("Super Agent context offers Persona & rules and opens Memory", async () => {
  const created = Date.now();
  const app = await launch({
    "harness.daemonSessions": JSON.stringify([personaSeed("default", "Pip", created)]),
  });
  await app.waitFor("id:sidebar-pip");
  await app.press("id:sidebar-pip");
  await app.waitUntil(() => app.count("id:persona-header") + app.count("id:persona-welcome-engine") > 0, { timeout: 10_000 });

  await app.keyboard.press("mod+k");
  await app.waitFor("text:↑↓ Navigate · ↵ Open · ⌘↵ Split · Esc Close");
  const texts = app.texts();
  expect(texts).toContain("Memory");
  expect(texts).toContain("Automations");
  expect(texts).toContain("Persona & rules");
  expect(texts).toContain("Settings / Switch Agent & Model");
  expect(texts).not.toContain("Open PERSONA.md");

  await app.type("label:Commands", "Memory");
  await app.waitFor("id:palette-row-persona-memory");
  await app.keyboard.press("enter");
  await app.waitFor("id:settings-modal", { timeout: 10_000 });
  await app.waitFor("id:agent-memory-tab");
});

test("group context opens the info drawer and the group in split", async () => {
  const created = Date.now();
  const groupId = "g_palette";
  const app = await launch({
    "pipi.prefs.v1": JSON.stringify({
      sidebarOpen: true,
      onboardingCompleted: true,
      pinnedPersonalAgentIds: ["default", "researcher", `group:${groupId}`],
    }),
    "harness.daemonSessions": JSON.stringify([personaSeed("default", "Pip", created), personaSeed("researcher", "Researcher", created + 1)]),
    "harness.groups": JSON.stringify([
      {
        id: groupId,
        name: "Research Crew",
        memberPersonaIds: ["default", "researcher"],
        defaultPersonaId: "default",
        createdAt: created,
        updatedAt: created,
        unreadCount: 0,
        messages: [],
      },
    ]),
  });
  await app.waitFor(`id:sidebar-group-${groupId}`);
  await app.press(`id:sidebar-group-${groupId}`);
  await app.waitFor("id:group-chat");

  await app.keyboard.press("mod+k");
  await app.waitFor("text:↑↓ Navigate · ↵ Open · ⌘↵ Split · Esc Close");
  expect(app.texts()).toContain("Group Info");
  expect(app.texts()).toContain("Open in Split");

  await app.keyboard.press("enter");
  await app.waitUntil(() => app.count("id:group-info-drawer") + app.count("id:group-info-drawer-docked") > 0);
  await app.keyboard.press("mod+shift+i");
  await app.waitUntil(() => app.count("id:group-info-drawer") + app.count("id:group-info-drawer-docked") === 0);

  await app.keyboard.press("mod+k");
  await app.type("label:Commands", "Open in Split");
  await app.waitFor("id:palette-row-group-open-split");
  await app.keyboard.press("enter");
  await app.waitFor("id:split-pane >> id:group-chat");
});

test("creation commands open New Super Agent and New Group modals directly", async () => {
  const created = Date.now();
  const app = await launch({
    "harness.daemonSessions": JSON.stringify([personaSeed("default", "Pip", created), personaSeed("researcher", "Researcher", created + 1)]),
  });
  await app.waitFor("text:What are we building?");

  await app.keyboard.press("mod+k");
  await app.type("label:Commands", "New Super Agent");
  await app.waitFor("id:palette-row-new-super-agent");
  await app.keyboard.press("enter");
  await app.waitFor("id:create-agent-view");
  await app.waitFor("id:persona-create-form");
  await app.press("id:create-close");
  await app.waitUntil(() => app.count("id:create-sheet-layer") === 0);

  await app.keyboard.press("mod+k");
  await app.type("label:Commands", "New Group Chat");
  await app.waitFor("id:palette-row-new-group-chat");
  await app.keyboard.press("enter");
  await app.waitFor("id:create-group-view");
  await app.waitFor("id:create-option-agent-default");
  await app.waitFor("id:create-option-agent-researcher");

  await app.press("id:create-close");
  await app.waitUntil(() => app.count("id:create-sheet-layer") === 0);
  await app.press("id:sidebar-create");
  await app.waitFor("id:create-menu");
  expect(app.count("id:create-menu-agent")).toBe(1);
  expect(app.count("id:create-menu-group")).toBe(1);
  expect(app.count("id:create-menu-import")).toBe(1);
});
