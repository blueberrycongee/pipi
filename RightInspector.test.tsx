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

const root = decodeURIComponent(import.meta.url.replace(/^asset:/, "").replace(/\/[^/]+$/, ""));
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
