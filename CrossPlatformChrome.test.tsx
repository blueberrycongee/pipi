// Spec B · Cross-platform native chrome geometry matrix:
// Verifies macOS, Windows 11, Linux CSD (right & left), Linux SSD, Overlay ↔ Docked
// dynamic switching, German/Spanish narrow overlays, Split + GroupChat forceOverlay,
// GroupHeaderIdentity safe span, AgentSpace StageHeader clamping, CompareDialog
// right-caption clearance, SettingsNav 5-branch top inset, and SidebarRail contract.
//
//   nsh test CrossPlatformChrome.test.tsx
import { expect, open, test, type App, type ViewLayout } from "nsh/test";

type Os = "macos" | "windows" | "linux";
type Area = { left: number; right: number; height: number };

const MACOS_AREA: Area = { left: 78, right: 0, height: 44 };
const WIN11_AREA: Area = { left: 0, right: 138, height: 44 };
const LINUX_CSD_RIGHT: Area = { left: 0, right: 108, height: 58 };
const LINUX_CSD_LEFT: Area = { left: 108, right: 0, height: 58 };
const LINUX_SSD: Area = { left: 0, right: 0, height: 0 };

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
  createdAt: now - 60_000,
  lastActive: now - 5_000,
});

const seededGroup = (name = "Cross-Platform Design & Architecture Review Squad") => ({
  id: "g_spec_b",
  name,
  memberPersonaIds: ["default", "researcher"],
  defaultPersonaId: "default",
  createdAt: now - 60_000,
  updatedAt: now - 2_000,
  unreadCount: 0,
  messages: [{ id: "gm_1", role: "user", text: "Check cross-platform top chrome", at: now - 10_000 }],
});

const box = (app: App, selector: string): ViewLayout => {
  const layout = app.layout(selector);
  expect(layout).not.toBeNull();
  return layout!;
};

const near = (actual: number, expected: number, slack = 1.5) => {
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(slack);
};

const intersects = (a: ViewLayout, b: ViewLayout) =>
  a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;

async function launch(options: {
  os: Os;
  area: Area;
  width?: number;
  height?: number;
  locale?: string;
  storage?: Record<string, string>;
}): Promise<App> {
  const app = await open("./Harness.tsx", {
    width: options.width ?? 1180,
    height: options.height ?? 780,
    platform: options.os,
    locale: options.locale ?? "en-US",
    reducedMotion: true,
    storage: {
      "harness.scenario": "welcome",
      "pipi.prefs.v1": "{}",
      "harness.titleBarArea": JSON.stringify(options.area),
      "harness.daemonSessions": JSON.stringify([persona("default", "Pip"), persona("researcher", "Researcher")]),
      "harness.groups": JSON.stringify([seededGroup()]),
      ...options.storage,
    },
  });
  await app.waitFor("id:sidebar-pip");
  await app.wait(80);
  return app;
}

async function openPipInspector(app: App) {
  await app.press("id:sidebar-pip");
  await app.waitFor("id:composer-input");
  await app.keyboard.press("mod+shift+i");
  await app.waitFor("id:persona-inspector");
  await app.wait(100);
}

async function openGroupInspector(app: App) {
  await app.waitFor("id:sidebar-group-g_spec_b");
  await app.press("id:sidebar-group-g_spec_b");
  await app.waitFor("id:group-info-button");
  await app.press("id:group-info-button");
  await app.waitFor("id:group-drawer-header");
  await app.wait(100);
}

test("macOS baseline preserves symmetric inspector headers, 44pt SettingsNav, and 51pt SidebarRail", async () => {
  const app = await launch({ os: "macos", area: MACOS_AREA });

  // Super Agent inspector: symmetric × on left, Edit on right, centered at stripLine (29pt).
  await openPipInspector(app);
  await app.waitFor("id:persona-inspector-docked");
  const docked = box(app, "id:persona-inspector-docked");
  const close = box(app, "id:persona-inspector-close");
  const edit = box(app, "id:agent-settings-edit-toggle");
  near(close.y + close.height / 2, 29);
  near(edit.y + edit.height / 2, 29);
  near(close.x - docked.x, 12);
  near(docked.x + docked.width - (edit.x + edit.width), 12);
  expect(edit.x - (close.x + close.width)).toBeGreaterThan(140);

  // GroupChat inspector: symmetric × on left, title centered in 308px drawer.
  await openGroupInspector(app);
  await app.waitFor("id:group-info-drawer-docked");
  const groupDocked = box(app, "id:group-info-drawer-docked");
  const groupClose = box(app, "id:group-drawer-close");
  const groupTitle = box(app, "id:group-drawer-title");
  near(groupClose.y + groupClose.height / 2, 29);
  near(groupTitle.x + groupTitle.width / 2, groupDocked.x + groupDocked.width / 2, 3);

  // SettingsNav stays 44pt in both wide and compact windows; content top bar stays 40pt.
  await app.keyboard.press("mod+,");
  await app.waitFor("id:settings-nav-titlebar");
  near(box(app, "id:settings-nav-titlebar").height, 44);
  near(box(app, "id:settings-content-titlebar").height, 40);
  await app.setViewport(680, 700);
  await app.wait(140);
  near(box(app, "id:settings-nav-titlebar").height, 44);
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:settings-modal-panel") === 0);

  // SidebarRail stays 51pt.
  await app.setViewport(1180, 780);
  await app.wait(100);
  await app.keyboard.press("mod+b");
  await app.waitFor("id:sidebar-rail-titlebar");
  near(box(app, "id:sidebar-rail-titlebar").height, 51);
}, 60000);

test("Windows 11 inspector uses left-clustered single row and clears ghost right padding across Docked ↔ Overlay transitions", async () => {
  const app = await launch({ os: "windows", area: WIN11_AREA, width: 1180, height: 780 });

  // 1. Super Agent Docked (1180px): left-clustered [×][Edit] clearing − □ ×, main TopChrome releases 138pt ghost gap.
  await openPipInspector(app);
  await app.waitFor("id:persona-inspector-docked");
  const docked = box(app, "id:persona-inspector-docked");
  const close = box(app, "id:persona-inspector-close");
  const edit = box(app, "id:agent-settings-edit-toggle");
  near(close.y + close.height / 2, 29);
  near(edit.y + edit.height / 2, 29);
  near(close.x - docked.x, 12);
  near(edit.x - (close.x + close.width), 8);
  expect(edit.x + edit.width).toBeLessThanOrEqual(1180 - WIN11_AREA.right - 8 + 1);

  const panelBtnDocked = box(app, "id:top-chrome-persona-panel");
  near(docked.x - (panelBtnDocked.x + panelBtnDocked.width), 12, 2);

  // 2. Dynamic transition Docked → Overlay (resize to 900px, paneWidth < 820): main TopChrome restores 150pt clearance.
  await app.setViewport(900, 780);
  await app.waitFor("id:persona-inspector-overlay");
  await app.wait(140);
  expect(app.count("id:persona-inspector-docked")).toBe(0);
  const panelBtnOverlay = box(app, "id:top-chrome-persona-panel");
  expect(panelBtnOverlay.x + panelBtnOverlay.width).toBeLessThanOrEqual(900 - WIN11_AREA.right - 12 + 1);
  const editOverlay = box(app, "id:agent-settings-edit-toggle");
  expect(editOverlay.x + editOverlay.width).toBeLessThanOrEqual(900 - WIN11_AREA.right - 8 + 1);

  // 3. Dynamic transition Overlay → Docked (resize back to 1180px): ghost gap disappears again.
  await app.setViewport(1180, 780);
  await app.waitFor("id:persona-inspector-docked");
  await app.wait(140);
  const dockedAgain = box(app, "id:persona-inspector-docked");
  const panelBtnRedocked = box(app, "id:top-chrome-persona-panel");
  near(dockedAgain.x - (panelBtnRedocked.x + panelBtnRedocked.width), 12, 2);

  // 4. GroupChat Docked ↔ Overlay on Windows 11: same RightInspectorFrameContext clearance & left-clustered header.
  await openGroupInspector(app);
  await app.waitFor("id:group-info-drawer-docked");
  const groupDocked = box(app, "id:group-info-drawer-docked");
  const groupClose = box(app, "id:group-drawer-close");
  const groupTitle = box(app, "id:group-drawer-title");
  near(groupClose.y + groupClose.height / 2, 29);
  near(groupClose.x - groupDocked.x, 12);
  near(groupTitle.x - (groupClose.x + groupClose.width), 10);
  expect(groupTitle.x + groupTitle.width).toBeLessThanOrEqual(1180 - WIN11_AREA.right - 8 + 1);

  const groupInfoDocked = box(app, "id:group-info-button");
  near(groupDocked.x - (groupInfoDocked.x + groupInfoDocked.width), 12, 2);

  await app.setViewport(900, 780);
  await app.waitFor("id:group-info-drawer");
  await app.wait(140);
  expect(app.count("id:group-info-drawer-docked")).toBe(0);
  const groupInfoOverlay = box(app, "id:group-info-button");
  expect(groupInfoOverlay.x + groupInfoOverlay.width).toBeLessThanOrEqual(900 - WIN11_AREA.right - 12 + 1);
}, 60000);

test("Windows 11 narrow overlays with German and Spanish long labels at 16pt UI never overflow into − □ ×", async () => {
  const prefs16 = JSON.stringify({ fontSizes: { ui: 16 } });

  // German: "Bearbeiten" in narrow Super Agent overlay (340px window -> ~292px overlay).
  const deApp = await launch({
    os: "windows",
    area: WIN11_AREA,
    width: 1180,
    height: 700,
    locale: "de-DE",
    storage: { "pipi.prefs.v1": prefs16 },
  });
  await openPipInspector(deApp);
  await deApp.setViewport(340, 700);
  await deApp.waitFor("id:persona-inspector-overlay");
  await deApp.wait(140);
  expect(deApp.texts()).toContain("Bearbeiten");
  const deClose = box(deApp, "id:persona-inspector-close");
  const deEdit = box(deApp, "id:agent-settings-edit-toggle");
  expect(deClose.x + deClose.width).toBeLessThanOrEqual(340 - WIN11_AREA.right);
  expect(deEdit.x + deEdit.width).toBeLessThanOrEqual(340 - WIN11_AREA.right);
  expect(intersects(deClose, deEdit)).toBe(false);

  // Spanish: "Información del grupo" in narrow GroupChat overlay (340px window -> ~292px overlay).
  const esApp = await launch({
    os: "windows",
    area: WIN11_AREA,
    width: 1180,
    height: 700,
    locale: "es-ES",
    storage: { "pipi.prefs.v1": prefs16 },
  });
  await openGroupInspector(esApp);
  await esApp.setViewport(340, 700);
  await esApp.waitFor("id:group-info-drawer");
  await esApp.wait(140);
  expect(esApp.texts()).toContain("Información del grupo");
  const esClose = box(esApp, "id:group-drawer-close");
  const esTitle = box(esApp, "id:group-drawer-title");
  expect(esClose.x + esClose.width).toBeLessThanOrEqual(340 - WIN11_AREA.right);
  expect(esTitle.x + esTitle.width).toBeLessThanOrEqual(340 - WIN11_AREA.right);
  expect(intersects(esClose, esTitle)).toBe(false);
}, 60000);

test("Windows 11 split GroupChat enforces forceOverlay and clamps GroupHeaderIdentity without collisions", async () => {
  // Wide 1900px viewport so primary half-pane exceeds 820px; forceOverlay must still prevent docking inside left split.
  const app = await launch({ os: "windows", area: WIN11_AREA, width: 1900, height: 780 });
  await app.press("id:sidebar-group-g_spec_b");
  await app.waitFor("id:group-manage-button");

  await app.keyboard.press("mod+\\");
  await app.waitFor("id:split-pane");
  await app.wait(160);

  await app.press("id:group-info-button");
  await app.waitFor("id:group-info-drawer");
  expect(app.count("id:group-info-drawer-docked")).toBe(0);
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:group-info-drawer") === 0);

  // Narrow viewport with split open + hidden sidebar: GroupHeaderIdentity clamps cleanly into safe span.
  await app.keyboard.press("mod+shift+b");
  await app.setViewport(920, 740);
  await app.wait(180);

  const identity = box(app, "id:group-header-hitarea");
  const splitBtn = box(app, "id:group-split-toggle");
  const infoBtn = box(app, "id:group-info-button");
  const sidebarBtn = app.layout("id:group-sidebar-open");
  expect(intersects(identity, splitBtn)).toBe(false);
  expect(intersects(identity, infoBtn)).toBe(false);
  if (sidebarBtn) expect(intersects(identity, sidebarBtn)).toBe(false);
  expect(identity.x + identity.width).toBeLessThanOrEqual(splitBtn.x - 6);
}, 60000);

test("Windows 11 AgentSpace StageHeader (680px), CompareDialog, and SettingsNav stay collision-free", async () => {
  const app = await launch({ os: "windows", area: WIN11_AREA, width: 1180, height: 780 });

  // SettingsNav wide = 12pt, content titlebar = 44pt; compact = 44pt.
  await app.keyboard.press("mod+,");
  await app.waitFor("id:settings-nav-titlebar");
  near(box(app, "id:settings-nav-titlebar").height, 12);
  near(box(app, "id:settings-content-titlebar").height, 44);
  await app.setViewport(680, 700);
  await app.wait(140);
  near(box(app, "id:settings-nav-titlebar").height, 44);
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:settings-modal-panel") === 0);

  // CompareDialog clears right captions at 760px.
  await app.setViewport(760, 740);
  await app.wait(100);
  await app.keyboard.press("mod+shift+o");
  await app.waitFor("id:compare-stage-header");
  const compareHeader = box(app, "id:compare-stage-header");
  const compareTitle = box(app, "id:compare-stage-header >> text:Compare Agents");
  near(compareHeader.height, 52);
  expect(compareTitle.x + compareTitle.width).toBeLessThanOrEqual(760 - WIN11_AREA.right - 12 + 1);
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:compare-stage-header") === 0);

  // AgentSpace StageHeader at 680px: PERSONA.md title does not collide with Back or Side by side.
  await app.setViewport(1180, 780);
  await app.wait(100);
  await openPipInspector(app);
  await app.waitFor("id:agent-settings-persona-rules");
  await app.press("id:agent-settings-persona-rules");
  await app.waitFor("id:agent-space-persona-title");
  await app.setViewport(680, 700);
  await app.wait(180);

  const back = box(app, "id:agent-space-back");
  const title = box(app, "id:agent-space-persona-title");
  const saveState = box(app, "id:agent-space-persona-save-state");
  const splitBtn = box(app, "id:agent-space-persona-split");
  const revealBtn = box(app, "id:agent-space-persona-reveal");
  expect(intersects(title, back)).toBe(false);
  expect(intersects(title, saveState)).toBe(false);
  expect(intersects(title, splitBtn)).toBe(false);
  expect(revealBtn.x + revealBtn.width).toBeLessThanOrEqual(680 - WIN11_AREA.right - 16 + 1);
}, 60000);

test("Linux CSD right-controls (58pt/108pt) locks inspector vertical center to 29pt and sets SettingsNav 12pt/58pt", async () => {
  const app = await launch({ os: "linux", area: LINUX_CSD_RIGHT, width: 1180, height: 780 });

  // Super Agent inspector: 58pt header, paddingBottom=7 locks button midpoints to 29.0pt (zero 3.5pt drop).
  await openPipInspector(app);
  await app.waitFor("id:persona-inspector-docked");
  near(box(app, "id:persona-inspector-header").height, 58);
  const close = box(app, "id:persona-inspector-close");
  const edit = box(app, "id:agent-settings-edit-toggle");
  near(close.y + close.height / 2, 29);
  near(edit.y + edit.height / 2, 29);
  near(edit.x - (close.x + close.width), 8);
  expect(edit.x + edit.width).toBeLessThanOrEqual(1180 - LINUX_CSD_RIGHT.right - 8 + 1);

  // GroupChat inspector: 58pt header, close midpoint 29.0pt, left-clustered clearing 108pt captions.
  await openGroupInspector(app);
  await app.waitFor("id:group-info-drawer-docked");
  near(box(app, "id:group-drawer-header").height, 58);
  const groupClose = box(app, "id:group-drawer-close");
  const groupTitle = box(app, "id:group-drawer-title");
  near(groupClose.y + groupClose.height / 2, 29);
  expect(groupTitle.x + groupTitle.width).toBeLessThanOrEqual(1180 - LINUX_CSD_RIGHT.right - 8 + 1);

  // CompareDialog: 58pt header, back button vertically centered on 29.0pt.
  await app.keyboard.press("mod+shift+o");
  await app.waitFor("id:compare-stage-header");
  near(box(app, "id:compare-stage-header").height, 58);
  const compareBack = box(app, "id:compare-back");
  near(compareBack.y + compareBack.height / 2, 29);
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:compare-stage-header") === 0);

  // SettingsNav: wide 12pt, narrow 58pt; content titlebar 58pt.
  await app.keyboard.press("mod+,");
  await app.waitFor("id:settings-nav-titlebar");
  near(box(app, "id:settings-nav-titlebar").height, 12);
  near(box(app, "id:settings-content-titlebar").height, 58);
  await app.setViewport(680, 700);
  await app.wait(140);
  near(box(app, "id:settings-nav-titlebar").height, 58);
}, 60000);

test("Linux CSD left-controls (58pt/108pt) keeps symmetric inspector on 29pt axis and 58pt SettingsNav", async () => {
  const app = await launch({ os: "linux", area: LINUX_CSD_LEFT, width: 1180, height: 780 });

  await openPipInspector(app);
  await app.waitFor("id:persona-inspector-docked");
  const docked = box(app, "id:persona-inspector-docked");
  const close = box(app, "id:persona-inspector-close");
  const edit = box(app, "id:agent-settings-edit-toggle");
  near(box(app, "id:persona-inspector-header").height, 58);
  near(close.y + close.height / 2, 29);
  near(edit.y + edit.height / 2, 29);
  near(docked.x + docked.width - (edit.x + edit.width), 12);

  await app.keyboard.press("mod+,");
  await app.waitFor("id:settings-nav-titlebar");
  near(box(app, "id:settings-nav-titlebar").height, 58);
  near(box(app, "id:settings-content-titlebar").height, 58);
  await app.setViewport(680, 700);
  await app.wait(140);
  near(box(app, "id:settings-nav-titlebar").height, 58);
}, 60000);

test("Linux SSD (0/0/0) eliminates ghost padding, keeps symmetric inspector, and uses 12pt SettingsNav", async () => {
  const app = await launch({ os: "linux", area: LINUX_SSD, width: 1180, height: 780 });

  await openPipInspector(app);
  await app.waitFor("id:persona-inspector-docked");
  const docked = box(app, "id:persona-inspector-docked");
  const close = box(app, "id:persona-inspector-close");
  const edit = box(app, "id:agent-settings-edit-toggle");
  near(box(app, "id:persona-inspector-header").height, 51);
  near(close.y + close.height / 2, 29);
  near(edit.y + edit.height / 2, 29);
  near(docked.x + docked.width - (edit.x + edit.width), 12);

  // Close inspector and verify TopChrome has zero ghost right padding.
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:persona-inspector") === 0);
  const panelBtn = box(app, "id:top-chrome-persona-panel");
  near(1180 - (panelBtn.x + panelBtn.width), 12, 2);

  // SettingsNav stays 12pt in both wide and narrow windows; content titlebar is 40pt.
  await app.keyboard.press("mod+,");
  await app.waitFor("id:settings-nav-titlebar");
  near(box(app, "id:settings-nav-titlebar").height, 12);
  near(box(app, "id:settings-content-titlebar").height, 40);
  await app.setViewport(680, 700);
  await app.wait(140);
  near(box(app, "id:settings-nav-titlebar").height, 12);
}, 60000);
