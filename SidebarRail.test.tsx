import { expect, open, test } from "nsh/test";
import { SIDEBAR_RAIL_WIDTH } from "./lib/layout";
import {
  NSH_TITLEBAR_LEFT_GAP,
  SIDEBAR_COLLAPSE_PULL,
  SIDEBAR_HIDE_X,
  SIDEBAR_RAIL_MIN_WIDTH,
  SIDEBAR_REOPEN_PULL,
  sidebarRailWidthForTitleBarLeft,
  stepSidebarDrag,
} from "./views/SidebarSplit";

const storedPrefs = (app: { storage(): Record<string, string> }) =>
  JSON.parse(app.storage()["pipi.prefs.v1"] ?? "{}") as {
    sidebarOpen?: boolean;
    sidebarRail?: boolean;
    sidebarWidth?: number;
  };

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
  loaded: true,
  depth: 0,
  createdAt,
  lastActive: createdAt,
  ...extra,
});

const launchRail = (
  scenario = "multi",
  prefs: Record<string, unknown> = {},
  extraStorage: Record<string, string> = {},
) =>
  open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: {
      "harness.scenario": scenario,
      "pipi.prefs.v1": JSON.stringify({ sidebarOpen: true, sidebarRail: true, ...prefs }),
      ...extraStorage,
    },
  });

test("sidebarRailWidthForTitleBarLeft centers macOS traffic lights symmetrically without double-counting nsh's 8pt trailing gap", () => {
  expect(NSH_TITLEBAR_LEFT_GAP).toBe(8);
  expect(SIDEBAR_RAIL_MIN_WIDTH).toBe(84);
  // macOS 26: controlsOffset.x (16) + cluster (~60) + nsh trailing gap (8) = 84 -> symmetric 92pt (16 + 60 + 16).
  expect(sidebarRailWidthForTitleBarLeft(84)).toBe(92);
  // macOS 15: controlsOffset.x (16) + cluster (~54) + nsh trailing gap (8) = 78 -> symmetric 86pt (16 + 54 + 16).
  expect(sidebarRailWidthForTitleBarLeft(78)).toBe(86);
  // Windows / Linux / macOS fullscreen / headless tests: fall back to SIDEBAR_RAIL_WIDTH (92pt).
  expect(sidebarRailWidthForTitleBarLeft(0)).toBe(SIDEBAR_RAIL_WIDTH);
  expect(sidebarRailWidthForTitleBarLeft(-4)).toBe(SIDEBAR_RAIL_WIDTH);
  // Never shrinks below SIDEBAR_RAIL_MIN_WIDTH (84pt).
  expect(sidebarRailWidthForTitleBarLeft(60)).toBe(SIDEBAR_RAIL_MIN_WIDTH);
});

test("stepSidebarDrag snaps full <-> 92pt rail <-> hidden with exact 18pt hysteresis and zero intermediate widths", () => {
  const floor = 236;
  const collapseToRail = floor - SIDEBAR_COLLAPSE_PULL; // 180
  const reopenToFull = collapseToRail + SIDEBAR_REOPEN_PULL; // 198
  const reopenToRail = SIDEBAR_HIDE_X + SIDEBAR_REOPEN_PULL; // 62

  // Full mode clamps at floor and never produces an intermediate width between rail and floor.
  expect(stepSidebarDrag("full", 320, floor)).toEqual({ mode: "full", width: 320 });
  expect(stepSidebarDrag("full", 210, floor)).toEqual({ mode: "full", width: floor });
  expect(stepSidebarDrag("full", collapseToRail + 1, floor)).toEqual({ mode: "full", width: floor });

  // Pulling 56pt past floor snaps cleanly to symmetric 92pt rail.
  expect(stepSidebarDrag("full", collapseToRail, floor)).toEqual({ mode: "rail", width: SIDEBAR_RAIL_WIDTH });

  // Reversing from rail requires 18pt hysteresis before expanding back to full.
  expect(stepSidebarDrag("rail", reopenToFull - 1, floor)).toEqual({ mode: "rail", width: SIDEBAR_RAIL_WIDTH });
  expect(stepSidebarDrag("rail", reopenToFull, floor)).toEqual({ mode: "full", width: floor });

  // Continuing left past x < 44 hides the sidebar completely.
  expect(stepSidebarDrag("rail", SIDEBAR_HIDE_X, floor)).toEqual({ mode: "rail", width: SIDEBAR_RAIL_WIDTH });
  expect(stepSidebarDrag("rail", SIDEBAR_HIDE_X - 1, floor)).toEqual({ mode: "hidden", width: 0 });

  // Reversing from hidden requires 18pt hysteresis to reopen into rail, then full.
  expect(stepSidebarDrag("hidden", reopenToRail - 1, floor)).toEqual({ mode: "hidden", width: 0 });
  expect(stepSidebarDrag("hidden", reopenToRail, floor)).toEqual({ mode: "rail", width: SIDEBAR_RAIL_WIDTH });
  expect(stepSidebarDrag("hidden", reopenToFull, floor)).toEqual({ mode: "full", width: floor });

  // Direct fast sweep from full past x < 44 hides outright.
  expect(stepSidebarDrag("full", -36, floor)).toEqual({ mode: "hidden", width: 0 });
});

test("92pt rail renders ONLY Super Agents with 76x78pt tiles, 44pt avatars, clean 51pt traffic-light header, and quiet footer", async () => {
  const now = Date.now();
  const app = await launchRail(
    "multi",
    {},
    {
      "harness.daemonSessions": JSON.stringify([
        personaSeed("default", "Pip", now - 80_000),
        personaSeed("researcher", "Researcher", now - 70_000, { unread: true, unreadCount: 3 }),
        personaSeed("writer", "Writer", now - 60_000, { status: "working" }),
      ]),
    },
  );
  await app.waitFor("id:sidebar-rail");

  // Container is fixed at symmetric 92pt rail width.
  const railBox = app.layout("id:sidebar-container")!;
  expect(railBox.width).toBe(SIDEBAR_RAIL_WIDTH);

  // Top 51pt (44 + 7) drag strip carries zero collapse/expand button.
  const titlebar = app.layout("id:sidebar-rail-titlebar")!;
  expect(titlebar.height).toBe(51);
  expect(app.count("label:Hide sidebar")).toBe(0);

  // Super Agent tiles measure 76x78pt with 44pt circular avatars, unread badge, and working wash.
  const pipTile = app.layout("id:sidebar-rail-pip")!;
  expect(pipTile.width).toBe(76);
  expect(pipTile.height).toBe(78);
  const pipAvatar = app.layout("id:sidebar-rail-pip-avatar")!;
  expect(pipAvatar.width).toBe(44);
  expect(pipAvatar.height).toBe(44);

  const researcherTile = app.layout("id:sidebar-rail-persona-researcher")!;
  expect(researcherTile.width).toBe(76);
  expect(researcherTile.height).toBe(78);
  expect(app.count("id:sidebar-rail-persona-researcher-unread")).toBe(1);
  expect(app.count("id:sidebar-rail-persona-writer-running")).toBe(1);

  // Pure Super Agents only: no workspaces, no divider, no Chat/Docs tiles in the rail.
  expect(app.count("id:sidebar-rail >> text:pipi")).toBe(0);
  expect(app.count("id:sidebar-rail >> text:nsh")).toBe(0);
  expect(app.count("id:sidebar-rail >> text:pi-docs")).toBe(0);
  expect(app.count("id:sidebar-rail >> text:Chat")).toBe(0);
  expect(app.count("id:sidebar-rail >> text:Documents")).toBe(0);

  // Quiet footer carries centered `+` and `gear` buttons.
  expect(app.count("id:sidebar-rail-add")).toBe(1);
  expect(app.count("id:sidebar-rail-settings")).toBe(1);
});

test("clicking Super Agent tiles switches active conversation, and footer + / gear open creation and Settings", async () => {
  const now = Date.now();
  const app = await launchRail(
    "welcome",
    {},
    {
      "harness.daemonSessions": JSON.stringify([
        personaSeed("default", "Pip", now - 80_000),
        personaSeed("researcher", "Researcher", now - 70_000),
      ]),
    },
  );
  await app.waitFor("id:sidebar-rail-persona-researcher");

  await app.press("id:sidebar-rail-pip");
  await app.waitFor("text:Hey, I'm Pip.");

  await app.press("id:sidebar-rail-persona-researcher");
  await app.waitFor("text:Hey, I'm Researcher.");

  // Footer `+` opens the New Super Agent creation form.
  await app.press("id:sidebar-rail-add");
  await app.waitFor("id:persona-create-form");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:persona-create-form") === 0);

  // Footer `gear` opens Settings.
  await app.press("id:sidebar-rail-settings");
  await app.waitFor("text:Appearance");
});

test("dragging the sash snaps full <-> 92pt rail <-> hidden, and double-clicking the rail sash expands to full", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: {
      "harness.scenario": "multi",
      "pipi.prefs.v1": JSON.stringify({ sidebarOpen: true, sidebarRail: false, sidebarWidth: 264 }),
    },
  });
  await app.waitFor("text:What are we building?");
  expect(app.layout("id:sidebar-container")!.width).toBe(264);
  expect(app.count("id:sidebar-rail")).toBe(0);

  // Pull left past `floor - 56 = 180` (264 - 100 = 164): snaps to 92pt rail, preserving full sidebarWidth.
  await app.drag("label:Sidebar width", { x: -100 });
  await app.waitFor("id:sidebar-rail");
  expect(app.layout("id:sidebar-container")!.width).toBe(SIDEBAR_RAIL_WIDTH);
  await app.waitUntil(() => storedPrefs(app).sidebarRail === true);
  expect(storedPrefs(app).sidebarOpen).toBe(true);
  expect(storedPrefs(app).sidebarWidth).toBe(264);

  // Double-clicking the rail sash expands smoothly back to full at stored width (264).
  await app.wait(500);
  await app.drag("label:Sidebar width", { x: 0 }, { hold: 0 });
  await app.drag("label:Sidebar width", { x: 0 }, { hold: 0 });
  await app.waitUntil(() => app.count("id:sidebar-rail") === 0);
  expect(app.layout("id:sidebar-container")!.width).toBe(264);
  await app.waitUntil(() => storedPrefs(app).sidebarRail === false);

  // Snap to rail again, drag right past reopen threshold (92 + 130 = 222 >= 198): expands back to full.
  await app.wait(500);
  await app.drag("label:Sidebar width", { x: -100 });
  await app.waitFor("id:sidebar-rail");
  await app.wait(500);
  await app.drag("label:Sidebar width", { x: 130 });
  await app.waitUntil(() => app.count("id:sidebar-rail") === 0);
  expect(app.layout("id:sidebar-container")!.width).toBeGreaterThanOrEqual(236);

  // Snap to rail once more, then pull past x < 44 (92 - 60 = 32 < 44): hides completely.
  await app.wait(500);
  await app.drag("label:Sidebar width", { x: -100 });
  await app.waitFor("id:sidebar-rail");
  await app.wait(500);
  await app.drag("label:Sidebar width", { x: -60 });
  await app.waitUntil(() => app.count("id:sidebar-rail") === 0);
  await app.waitUntil(() => storedPrefs(app).sidebarOpen === false);
});
