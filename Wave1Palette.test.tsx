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
  await app.waitUntil(() => app.count("id:persona-header") + app.count("id:persona-welcome-avatar") > 0, { timeout: 10_000 });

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

test("coding session rows show agent mark, workspace meta, strict status priority across >20 sessions, and stay above MRU idle rows", async () => {
  const now = Date.now();
  const wsA = "/Users/pip/code/pipi";
  const wsB = "/Users/pip/code/nsh";

  // Seed 22 idle sessions in workspace A so naive >= 20 loop breaks would drop workspace B completely.
  const idleSessions = Array.from({ length: 22 }, (_, i) => ({
    path: `/sessions/pipi-idle-${i}.jsonl`,
    id: `pipi-idle-${i}`,
    name: `Idle task ${i}`,
    firstMessage: `Idle task ${i}`,
    messageCount: 2,
    created: now - (i + 10) * 60_000,
    modified: now - (i + 10) * 60_000,
    agentId: i === 0 ? "claude" : i === 1 ? "custom-unknown-cli" : undefined,
  }));
  const wsBSessions = [
    {
      path: "/sessions/nsh-unread.jsonl",
      id: "nsh-unread",
      name: "Unread layout pass",
      firstMessage: "Unread layout pass",
      messageCount: 4,
      created: now - 5 * 60_000,
      modified: now - 5 * 60_000,
      agentId: "codex",
    },
    {
      path: "/sessions/nsh-working.jsonl",
      id: "nsh-working",
      name: "Working renderer pass",
      firstMessage: "Working renderer pass",
      messageCount: 4,
      created: now - 4 * 60_000,
      modified: now - 4 * 60_000,
      agentId: "claude",
    },
    {
      path: "/sessions/nsh-blocked.jsonl",
      id: "nsh-blocked",
      name: "Blocked deploy approval",
      firstMessage: "Blocked deploy approval",
      messageCount: 4,
      created: now - 3 * 60_000,
      modified: now - 3 * 60_000,
      agentId: "pi",
    },
  ];

  const daemonSessions = [
    personaSeed("default", "Pip", now - 90_000),
    {
      id: "s_nsh_unread",
      title: "Unread layout pass",
      file: "/sessions/nsh-unread.jsonl",
      cwd: wsB,
      agentId: "codex",
      agentName: "Codex",
      driver: "acp",
      runtimeMode: "full-access",
      status: "idle",
      unread: true,
      unreadCount: 1,
      loaded: true,
      depth: 0,
      createdAt: now - 5 * 60_000,
      lastActive: now - 5 * 60_000,
    },
    {
      id: "s_nsh_working",
      title: "Working renderer pass",
      file: "/sessions/nsh-working.jsonl",
      cwd: wsB,
      agentId: "claude",
      agentName: "Claude Code",
      driver: "acp",
      runtimeMode: "full-access",
      status: "working",
      unread: false,
      unreadCount: 0,
      loaded: true,
      depth: 0,
      createdAt: now - 4 * 60_000,
      lastActive: now - 4 * 60_000,
    },
    {
      id: "s_nsh_blocked",
      title: "Blocked deploy approval",
      file: "/sessions/nsh-blocked.jsonl",
      cwd: wsB,
      agentId: "pi",
      agentName: "Pi",
      driver: "pi",
      runtimeMode: "approval-required",
      status: "blocked",
      unread: true,
      unreadCount: 1,
      loaded: true,
      depth: 0,
      createdAt: now - 3 * 60_000,
      lastActive: now - 3 * 60_000,
    },
    {
      id: "s_fileless_worker",
      title: "Live background worker",
      titleLocked: true,
      cwd: wsB,
      agentId: "pi",
      agentName: "Pi",
      driver: "pi",
      initiator: "external",
      runtimeMode: "full-access",
      status: "working",
      unread: false,
      unreadCount: 0,
      loaded: true,
      depth: 0,
      createdAt: now - 2 * 60_000,
      lastActive: now - 2 * 60_000,
    },
  ];

  const app = await launch({
    "pipi.prefs.v1": JSON.stringify({
      sidebarOpen: true,
      onboardingCompleted: true,
      workspaces: [wsA, wsB],
      activeWorkspace: wsA,
    }),
    "harness.sessions": JSON.stringify(idleSessions),
    "harness.workspaceSessions": JSON.stringify({ [wsA]: idleSessions, [wsB]: wsBSessions }),
    "harness.daemonSessions": JSON.stringify(daemonSessions),
  });

  await app.waitFor("text:What are we building?");
  await app.keyboard.press("mod+k");
  await app.waitFor("text:↑↓ Navigate · ↵ Open · ⌘↵ Split · Esc Close");

  const blockedId = `id:palette-row-session-${wsB.replace(/[^A-Za-z0-9_-]/g, "-")}-${"/sessions/nsh-blocked.jsonl".replace(/[^A-Za-z0-9_-]/g, "-")}`;
  const workingId = `id:palette-row-session-${wsB.replace(/[^A-Za-z0-9_-]/g, "-")}-${"/sessions/nsh-working.jsonl".replace(/[^A-Za-z0-9_-]/g, "-")}`;
  const unreadId = `id:palette-row-session-${wsB.replace(/[^A-Za-z0-9_-]/g, "-")}-${"/sessions/nsh-unread.jsonl".replace(/[^A-Za-z0-9_-]/g, "-")}`;
  const idle0Id = `id:palette-row-session-${wsA.replace(/[^A-Za-z0-9_-]/g, "-")}-${"/sessions/pipi-idle-0.jsonl".replace(/[^A-Za-z0-9_-]/g, "-")}`;
  const filelessId = "id:palette-row-daemon-session-s_fileless_worker";

  const scrollPaletteToSessions = async () => {
    for (let step = 0; step < 24; step++) {
      if (app.count(blockedId) > 0 && app.count(idle0Id) > 0) return;
      await app.scroll("role:option >> nth=0", 500);
      await app.wait(50);
    }
  };
  await scrollPaletteToSessions();

  // Active sessions from workspace B survived the 20-item empty-query cap and carry clean titles (no "nsh / " prefix).
  const texts = app.texts();
  expect(texts).toContain("Blocked deploy approval");
  expect(texts).toContain("Working renderer pass");
  expect(texts).toContain("Unread layout pass");
  expect(texts).toContain("Live background worker");
  expect(texts.some((t) => t.startsWith("nsh / ") || t.startsWith("pipi / "))).toBe(false);

  // Strict status priority: blocked > working > unread > idle.
  expect(app.count(`${blockedId} >> id:palette-session-status-blocked`)).toBe(1);
  expect(app.count(`${workingId} >> id:palette-session-status-working`)).toBe(1);
  expect(app.count(`${unreadId} >> id:palette-session-status-unread`)).toBe(1);
  expect(app.count(`${filelessId} >> id:palette-session-status-working`)).toBe(1);

  const blockedY = app.layout(blockedId)!.y;
  const workingY = app.layout(workingId)!.y;
  const unreadY = app.layout(unreadId)!.y;
  const idle0Y = app.layout(idle0Id)!.y;
  expect(blockedY).toBeLessThan(workingY);
  expect(workingY).toBeLessThan(unreadY);
  expect(unreadY).toBeLessThan(idle0Y);

  // Clicking an idle session gives it an MRU rank, yet active sessions still stay above it on reopen.
  await app.type("label:Commands", "Idle task 0");
  await app.waitFor(idle0Id);
  await app.keyboard.press("enter");
  await app.waitUntil(() => app.count("text:↑↓ Navigate · ↵ Open · ⌘↵ Split · Esc Close") === 0);

  await app.keyboard.press("mod+k");
  await app.waitFor("text:↑↓ Navigate · ↵ Open · ⌘↵ Split · Esc Close");
  await scrollPaletteToSessions();
  expect(app.layout(blockedId)!.y).toBeLessThan(app.layout(idle0Id)!.y);
  expect(app.layout(workingId)!.y).toBeLessThan(app.layout(idle0Id)!.y);
  expect(app.layout(unreadId)!.y).toBeLessThan(app.layout(idle0Id)!.y);

  // Folder name remains searchable via keywords even though it moved to the right-side meta column.
  await app.type("label:Commands", "nsh");
  await app.waitFor(blockedId);
  expect(app.count(blockedId)).toBe(1);
});

test("Windows and Linux palettes show Ctrl+Enter instead of ⌘↵ for split hints", async () => {
  for (const os of ["windows", "linux"] as const) {
    const app = await open("./Harness.tsx", {
      width: 1180,
      height: 820,
      platform: os,
      locale: "en-US",
      storage: { "harness.scenario": "welcome" },
    });
    await app.waitFor("text:What are we building?");
    await app.keyboard.press("mod+k");
    await app.waitFor("text:↑↓ Navigate · ↵ Open · Ctrl+Enter Split · Esc Close");
    await app.type("label:Commands", "Pip");
    await app.waitUntil(() => app.texts().filter((text) => text === "Ctrl+Enter").length === 1, { timeout: 3000 });
    expect(app.texts().some((text) => text.includes("⌘↵"))).toBe(false);
  }
});
