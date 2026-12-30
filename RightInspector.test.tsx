// Window-level overlay portal & standalone fallback for RightInspector:
// - Inside full <Shell />, narrow-window & split RightInspector overlays portal into
//   RightInspectorOverlayHost so their scrim uniformly covers the full window including
//   the left sidebar (x = 0) while yielding to z-40 dialogs like Command Palette.
// - Without <Shell /> / <RightInspectorOverlayHost />, RightInspector gracefully falls
//   back to inline overlay rendering without crashing.
//
//   nsh test RightInspector.test.tsx
import * as fs from "fs/promises";
import { afterAll, expect, open, test } from "nsh/test";

const root = decodeURIComponent(import.meta.url.replace(/^(?:file:\/\/|file:|asset:)/, "").replace(/\/[^/]+$/, ""));
const fallbackStagePath = `${root}/.nsh/RightInspectorFallbackStage.tsx`;

const fallbackStage = `import { mount, signal, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { RightInspector } from "../views/RightInspector";

const open = signal(true);
const closeCount = signal(0);

mount(() => (
  <View class="flex-1 bg-background">
    <RightInspector
      open={open}
      onClose={() => {
        closeCount.update((n) => n + 1);
        open.set(false);
      }}
      paneWidth={() => 640}
      overlayTestID="standalone-inspector-overlay"
      backdropTestID="standalone-inspector-backdrop"
      inspector={() => (
        <View testID="standalone-inspector-body" class="flex-1 p-4">
          <Text>Standalone Inspector Body</Text>
        </View>
      )}
    >
      <View testID="standalone-main-pane" class="flex-1 items-center justify-center gap-2">
        <BaseButton testID="standalone-open" onPress={() => open.set(true)}>
          <Text>Open Inspector</Text>
        </BaseButton>
        <Text testID="standalone-close-count">{\`closed:\${closeCount()}\`}</Text>
      </View>
    </RightInspector>
  </View>
));
`;

afterAll(async () => {
  await fs.unlink(fallbackStagePath).catch(() => undefined);
});

const now = Date.now();
const persona = (personaId: string, title: string) => ({
  id: personaId === "default" ? "s_pip" : `s_${personaId}`,
  title,
  titleLocked: true,
  persona: true,
  personaId,
  cwd: personaId === "default" ? "/tmp/pip-persona" : `/tmp/pip-personas/${personaId}`,
  agentId: "pi",
  agentName: "Pi",
  driver: "pi",
  runtimeMode: "full-access",
  status: "idle",
  unread: false,
  loaded: true,
  depth: 0,
  createdAt: now - 90_000,
  lastActive: now - 90_000,
});

test("narrow Shell overlay scrim covers the full window width including the left sidebar and closes when pressing over the sidebar", async () => {
  const app = await open("./Harness.tsx", {
    width: 920,
    height: 780,
    platform: "macos",
    locale: "en-US",
    storage: {
      "harness.scenario": "welcome",
      "pipi.prefs.v1": "{}",
      "harness.daemonSessions": JSON.stringify([persona("default", "Pip"), persona("researcher", "Researcher")]),
    },
  });

  await app.waitFor("id:sidebar-pip");
  await app.press("id:sidebar-pip");
  await app.waitFor("id:composer-input");
  if (app.count("id:persona-welcome-avatar")) {
    await app.type("id:composer-input", "Hello");
    await app.submit("id:composer-input");
  }
  await app.waitFor("id:persona-header", { timeout: 10_000 });

  const sidebar = app.layout("id:sidebar-container")!;
  expect(Math.round(sidebar.x)).toBe(0);
  expect(sidebar.width).toBeGreaterThan(150);

  await app.press("id:persona-header-capsule");
  await app.waitFor("id:right-inspector-overlay-host >> id:persona-inspector-overlay");
  expect(app.count("id:persona-inspector-docked")).toBe(0);

  const backdrop = app.layout("id:persona-inspector-backdrop")!;
  const drawer = app.layout("id:persona-inspector-overlay")!;
  expect(Math.round(backdrop.x)).toBe(0);
  expect(Math.round(backdrop.y)).toBe(0);
  expect(Math.round(backdrop.width)).toBe(920);
  expect(Math.round(backdrop.height)).toBe(780);
  expect(Math.round(drawer.width)).toBe(308);
  expect(Math.round(drawer.x + drawer.width)).toBe(920);
  expect(backdrop.x).toBeLessThanOrEqual(sidebar.x);
  expect(backdrop.x + backdrop.width).toBeGreaterThanOrEqual(sidebar.x + sidebar.width);

  // Opening Command Palette (z-40) while the z-30 overlay is mounted stays cleanly above it.
  await app.keyboard.press("mod+k");
  await app.waitFor("label:Commands");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("label:Commands") === 0);
  expect(app.count("id:persona-inspector-overlay")).toBe(1);

  // Clicking over the left sidebar area hits the full-window scrim and dismisses the drawer.
  await app.press("id:persona-inspector-backdrop", {
    position: {
      x: Math.round(sidebar.x + sidebar.width / 2),
      y: Math.round(sidebar.y + sidebar.height / 2),
    },
  });
  await app.waitUntil(() => app.count("id:persona-inspector-overlay") === 0);
  // Active persona remained Pip (sidebar underneath was not activated).
  expect(app.accessibility("id:sidebar-pip")?.selected).toBe(true);
});

test("narrow GroupChat overlay also portals its scrim across the full window including the left sidebar", async () => {
  const group = {
    id: "g_overlay_scrim",
    name: "Design Squad",
    memberPersonaIds: ["default", "researcher"],
    defaultPersonaId: "default",
    createdAt: now - 60_000,
    updatedAt: now - 30_000,
    unreadCount: 0,
    messages: [
      { id: "gm_1", role: "user", text: "Check overlay scrim", at: now - 20_000 },
    ],
  };

  const app = await open("./Harness.tsx", {
    width: 920,
    height: 780,
    platform: "macos",
    locale: "en-US",
    storage: {
      "harness.scenario": "welcome",
      "pipi.prefs.v1": "{}",
      "harness.daemonSessions": JSON.stringify([persona("default", "Pip"), persona("researcher", "Researcher")]),
      "harness.groups": JSON.stringify([group]),
    },
  });

  await app.waitFor(`id:sidebar-group-${group.id}`);
  await app.press(`id:sidebar-group-${group.id}`);
  await app.waitFor("id:group-manage-button");

  const sidebar = app.layout("id:sidebar-container")!;
  expect(sidebar.width).toBeGreaterThan(150);

  await app.press("id:group-manage-button");
  await app.waitFor("id:right-inspector-overlay-host >> id:group-info-drawer");
  expect(app.count("id:group-info-drawer-docked")).toBe(0);

  const backdrop = app.layout("id:group-drawer-backdrop")!;
  expect(Math.round(backdrop.x)).toBe(0);
  expect(Math.round(backdrop.y)).toBe(0);
  expect(Math.round(backdrop.width)).toBe(920);
  expect(Math.round(backdrop.height)).toBe(780);

  await app.press("id:group-drawer-backdrop", {
    position: {
      x: Math.round(sidebar.x + sidebar.width / 2),
      y: Math.round(sidebar.y + sidebar.height / 2),
    },
  });
  await app.waitUntil(() => app.count("id:group-info-drawer") === 0);
});

test("RightInspector gracefully falls back to inline overlay rendering when no Shell host is mounted", async () => {
  await fs.mkdir(`${root}/.nsh`, { recursive: true });
  await fs.writeFile(fallbackStagePath, fallbackStage);

  const app = await open("./.nsh/RightInspectorFallbackStage.tsx", {
    width: 640,
    height: 480,
    platform: "macos",
    locale: "en-US",
  });

  await app.waitFor("id:standalone-inspector-overlay");
  expect(app.count("id:right-inspector-overlay-host")).toBe(0);
  expect(app.count("id:standalone-inspector-body")).toBe(1);
  expect(app.texts()).toContain("Standalone Inspector Body");

  const backdrop = app.layout("id:standalone-inspector-backdrop")!;
  expect(Math.round(backdrop.x)).toBe(0);
  expect(Math.round(backdrop.width)).toBe(640);

  await app.press("id:standalone-inspector-backdrop", { position: { x: 80, y: 200 } });
  await app.waitUntil(() => app.count("id:standalone-inspector-overlay") === 0);
  expect(app.texts()).toContain("closed:1");

  // Re-opening still works cleanly in inline fallback mode.
  await app.press("id:standalone-open");
  await app.waitFor("id:standalone-inspector-overlay");
  expect(app.count("id:standalone-inspector-body")).toBe(1);
});

const subSession = (
  id: string,
  title: string,
  status: "idle" | "working" | "blocked" | "failed" | "interrupted",
  lastActiveOffsetMs: number,
  extra: Record<string, unknown> = {},
) => ({
  id,
  title,
  titleLocked: true,
  parentId: "s_pip",
  cwd: "/Users/pip/projects/pipi",
  agentId: "pi",
  agentName: "Pi",
  driver: "pi",
  runtimeMode: "full-access",
  status,
  unread: false,
  loaded: true,
  depth: 1,
  createdAt: now - lastActiveOffsetMs - 5_000,
  lastActive: now - lastActiveOffsetMs,
  ...extra,
});

async function openPipInspector(app: Awaited<ReturnType<typeof open>>, docked = true) {
  await app.waitFor("id:sidebar-pip");
  await app.press("id:sidebar-pip");
  await app.waitFor("id:composer-input");
  if (app.count("id:persona-welcome-avatar")) {
    await app.type("id:composer-input", "Hello");
    await app.submit("id:composer-input");
  }
  await app.waitFor("id:persona-header", { timeout: 10_000 });
  await app.press("id:persona-header-capsule");
  await app.waitFor(docked ? "id:persona-inspector-docked" : "id:right-inspector-overlay-host >> id:persona-inspector-overlay");
}

test("Super Agent right inspector lists sub-sessions sorted by live work first, collapses past 6, and hides when empty", async () => {
  const sessions = [
    persona("default", "Pip"),
    persona("researcher", "Researcher"),
    // Intentionally scrambled order to verify deterministic sorting:
    subSession("sub_idle_newest", "Refactor transcript fold", "idle", 1_000),
    subSession("sub_working_older", "Verify mobile gesture", "working", 5_000, { agentId: "codex", agentName: "Codex" }),
    subSession("sub_blocked_mid", "Approve migration plan", "blocked", 2_000, { agentId: "claude", agentName: "Claude Code" }),
    subSession("sub_working_newest", "Fix group chat paste", "working", 1_500, { agentId: "antigravity", agentName: "Antigravity" }),
    subSession("sub_failed", "Build release archive", "failed", 3_000),
    subSession("sub_interrupted", "Sync docs index", "interrupted", 4_000),
    subSession("sub_idle_old_1", "Audit i18n keys", "idle", 20_000),
    subSession("sub_idle_old_2", "Polish light theme", "idle", 30_000),
    // Child of another persona: must not appear under Pip.
    subSession("sub_other_persona", "Researcher task", "working", 500, { parentId: "s_researcher" }),
  ];

  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 860,
    platform: "macos",
    locale: "en-US",
    storage: {
      "harness.scenario": "welcome",
      "pipi.prefs.v1": "{}",
      "harness.daemonSessions": JSON.stringify(sessions),
    },
  });

  await openPipInspector(app, true);
  await app.waitFor("id:agent-settings-sessions");

  expect(app.count("id:agent-settings-sessions >> text:3 running")).toBe(1);
  // Only the top 6 are shown initially.
  const expectedTop6 = [
    "sub_working_newest",
    "sub_blocked_mid",
    "sub_working_older",
    "sub_idle_newest",
    "sub_failed",
    "sub_interrupted",
  ];
  for (const id of expectedTop6) {
    expect(app.count(`id:agent-settings-session-row-${id}`)).toBe(1);
  }
  expect(app.count("id:agent-settings-session-row-sub_idle_old_1")).toBe(0);
  expect(app.count("id:agent-settings-session-row-sub_idle_old_2")).toBe(0);
  expect(app.count("id:agent-settings-session-row-sub_other_persona")).toBe(0);

  // Active (working/blocked) sort strictly above finished (idle/failed/interrupted), each group newest-first.
  const ys = expectedTop6.map((id) => app.layout(`id:agent-settings-session-row-${id}`)!.y);
  for (let i = 1; i < ys.length; i++) {
    expect(ys[i]).toBeGreaterThan(ys[i - 1]);
  }

  // Expand all 8, then collapse back to 6.
  expect(app.count("id:agent-settings-sessions-toggle >> text:Show all (8)")).toBe(1);
  await app.press("id:agent-settings-sessions-toggle");
  await app.waitFor("id:agent-settings-session-row-sub_idle_old_2");
  expect(app.count("id:agent-settings-session-row-sub_idle_old_1")).toBe(1);
  expect(app.count("id:agent-settings-sessions-toggle >> text:Show less")).toBe(1);

  await app.press("id:agent-settings-sessions-toggle");
  await app.waitUntil(() => app.count("id:agent-settings-session-row-sub_idle_old_2") === 0);
  expect(app.count("id:agent-settings-sessions-toggle >> text:Show all (8)")).toBe(1);

  // Switching to a persona with no sub-sessions hides the card cleanly.
  // First seed Researcher has 1 child ("sub_other_persona"), so verify Pip -> Researcher shows only Researcher's child.
  await app.press("id:sidebar-persona-researcher");
  await app.waitFor("id:agent-settings-name-button >> text:Researcher");
  expect(app.count("id:agent-settings-session-row-sub_other_persona")).toBe(1);
  expect(app.count("id:agent-settings-session-row-sub_working_newest")).toBe(0);
});

test("Super Agent right inspector omits the sub-sessions card when the persona has no sub-sessions", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 860,
    platform: "macos",
    locale: "en-US",
    storage: {
      "harness.scenario": "welcome",
      "pipi.prefs.v1": "{}",
      "harness.daemonSessions": JSON.stringify([persona("default", "Pip")]),
    },
  });

  await openPipInspector(app, true);
  await app.waitFor("id:agent-settings-tab");
  expect(app.count("id:agent-settings-sessions")).toBe(0);
});

test("clicking a sub-session row in overlay inspector jumps to that sub-session and dismisses the drawer", async () => {
  const child = subSession("sub_jump_target", "Inspect daemon protocol", "working", 1_000);
  const app = await open("./Harness.tsx", {
    width: 920,
    height: 780,
    platform: "macos",
    locale: "en-US",
    storage: {
      "harness.scenario": "welcome",
      "pipi.prefs.v1": "{}",
      "harness.daemonSessions": JSON.stringify([persona("default", "Pip"), child]),
    },
  });

  await openPipInspector(app, false);
  await app.waitFor("id:agent-settings-session-open-sub_jump_target");
  await app.press("id:agent-settings-session-open-sub_jump_target");

  await app.waitUntil(() => app.count("id:persona-inspector-overlay") === 0);
  await app.waitFor("id:session-pill >> text:Inspect daemon protocol");
});

test("clicking the split button on a sub-session opens it in the right split pane while keeping the Super Agent active", async () => {
  const child = subSession("sub_split_target", "Watch CI release pipeline", "working", 1_000);
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 860,
    platform: "macos",
    locale: "en-US",
    storage: {
      "harness.scenario": "welcome",
      "pipi.prefs.v1": "{}",
      "harness.daemonSessions": JSON.stringify([persona("default", "Pip"), child]),
    },
  });

  await openPipInspector(app, true);
  await app.waitFor("id:agent-settings-session-split-sub_split_target");
  await app.press("id:agent-settings-session-split-sub_split_target");

  await app.waitFor("id:split-pane");
  await app.waitFor("id:split-pane >> text:Watch CI release pipeline");
  await app.waitUntil(() => app.count("id:persona-inspector") === 0);
  // Primary pane remains on Pip.
  expect(app.count("id:persona-header")).toBe(1);
  expect(app.accessibility("id:sidebar-pip")?.selected).toBe(true);
});

test("RightInspector overlay exposes dialog semantics, focuses panel root on open, restores focus on Escape, and yields to group rename", async () => {
  const group = {
    id: "g_overlay_focus",
    name: "Focus Squad",
    memberPersonaIds: ["default", "researcher"],
    defaultPersonaId: "default",
    createdAt: now - 60_000,
    updatedAt: now - 30_000,
    unreadCount: 0,
    messages: [{ id: "gm_focus_1", role: "user", text: "Check focus loop", at: now - 20_000 }],
  };

  const app = await open("./Harness.tsx", {
    width: 920,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: {
      "harness.scenario": "welcome",
      "pipi.prefs.v1": "{}",
      "harness.daemonSessions": JSON.stringify([persona("default", "Pip"), persona("researcher", "Researcher")]),
      "harness.groups": JSON.stringify([group]),
    },
  });

  // 1. Narrow Super Agent overlay: dialog role + label, moves focus off composer, Escape returns focus to composer.
  await app.waitFor("id:sidebar-pip");
  await app.press("id:sidebar-pip");
  await app.waitFor("id:composer-input");
  if (app.count("id:persona-welcome-avatar")) {
    await app.type("id:composer-input", "Hello");
    await app.submit("id:composer-input");
  }
  await app.waitFor("id:persona-header", { timeout: 10_000 });
  await app.press("id:composer-input");
  await app.keyboard.press("mod+shift+i");
  await app.waitFor("id:right-inspector-overlay-host >> id:persona-inspector-overlay");

  const personaDialog = app.accessibility("id:persona-inspector-overlay");
  expect(personaDialog?.role).toBe("dialog");
  expect(personaDialog?.label).toBe("Super Agent Details");

  // Composer no longer holds focus while the overlay dialog root owns focus.
  await app.wait(40);
  const composerBefore = app.value("id:composer-input") ?? "";
  await app.keyboard.press("z");
  await app.wait(40);
  expect(app.value("id:composer-input") ?? "").toBe(composerBefore);

  // Closing overlay with Escape restores focus to the primary chat composer.
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:persona-inspector-overlay") === 0, { timeout: 2000 });
  await app.wait(40);
  await app.keyboard.press("m");
  await app.waitUntil(() => (app.value("id:composer-input") ?? "").endsWith("m"), { timeout: 2000 });

  // 2. Narrow GroupChat overlay: Rename… suppresses initial dialog-root focus so group-rename-input keeps focus.
  await app.press(`id:sidebar-group-${group.id}`);
  await app.waitFor("id:group-composer-input");
  await app.rightClick("id:group-chat");
  await app.chooseMenuItem("Rename…");
  await app.waitFor("id:right-inspector-overlay-host >> id:group-info-drawer");
  await app.waitFor("id:group-rename-input");

  const groupDialog = app.accessibility("id:group-info-drawer");
  expect(groupDialog?.role).toBe("dialog");
  expect(groupDialog?.label).toBe("Group info");

  await app.wait(50);
  const renameBefore = app.value("id:group-rename-input") ?? "";
  expect(renameBefore).toBe("Focus Squad");
  await app.keyboard.press("x");
  await app.waitUntil(() => (app.value("id:group-rename-input") ?? "") !== renameBefore, { timeout: 2000 });

  // Closing GroupChat overlay with Escape restores focus back to group-composer-input.
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:group-info-drawer") === 0, { timeout: 2000 });
  await app.wait(40);
  await app.keyboard.press("q");
  await app.waitUntil(() => (app.value("id:group-composer-input") ?? "").endsWith("q"), { timeout: 2000 });
});
