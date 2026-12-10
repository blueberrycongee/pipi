import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { SIDEBAR_RAIL_WIDTH } from "./lib/layout";
import { countOpacityValleys, SWITCH_PATIENCE_MS } from "./lib/session-switch";
import { placePersona } from "./lib/persona-grid";
import { railSlotLayout, railTargetIndex, reorderRailPersonas } from "./views/rail-drag";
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
    personaOrder?: string[];
    pinnedPersonalAgentIds?: string[] | null;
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

  // Quiet footer carries centered `+` (the one create surface), `bolt` (Automations) and `gear`.
  expect(app.count("id:sidebar-rail-add")).toBe(1);
  expect(app.count("id:sidebar-rail-add-group")).toBe(0);
  expect(app.count("id:sidebar-rail-automations")).toBe(1);
  expect(app.count("id:sidebar-rail-settings")).toBe(1);
});

test("rail tiles stay quiet on hover while their labels and the footer's icon-only tooltips remain", async () => {
  const now = Date.now();
  const app = await launchRail(
    "welcome",
    {},
    {
      "harness.daemonSessions": JSON.stringify([
        personaSeed("default", "Pip", now - 80_000),
        personaSeed("researcher", "Researcher", now - 70_000, { unread: true, unreadCount: 3 }),
        personaSeed("writer", "Writer", now - 60_000, { status: "working", unread: true, unreadCount: 2 }),
      ]),
    },
  );
  await app.waitFor("id:sidebar-rail-persona-writer");

  expect(app.accessibility("id:sidebar-rail-persona-researcher")?.label).toBe("Researcher");
  expect(app.accessibility("id:sidebar-rail-persona-writer")?.label).toBe("Writer");
  expect(app.count("id:sidebar-rail-persona-researcher-unread")).toBe(1);
  expect(app.count("id:sidebar-rail-persona-writer-running")).toBe(1);

  await app.hover("id:sidebar-rail-persona-researcher");
  await app.wait(800);
  expect(app.count("text:Researcher · 3 unread messages")).toBe(0);
  await app.hover("id:sidebar-rail-persona-writer");
  await app.wait(800);
  expect(app.count("text:Writer · Working · 2 unread messages")).toBe(0);

  await app.hover("id:sidebar-rail-add");
  await app.wait(800);
  await app.waitFor("text:New");
  await app.hover("id:sidebar-rail-automations");
  await app.wait(800);
  await app.waitFor("text:Automations");
  await app.hover("id:sidebar-rail-settings");
  await app.wait(800);
  await app.waitFor("text:Settings");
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
  await app.waitFor("id:create-sheet");
  await app.press("id:create-option-blank");
  await app.waitFor("id:persona-create-form");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:persona-create-form") === 0);
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:create-sheet") === 0);

  // Footer `bolt` opens the global Automations watchboard.
  await app.press("id:sidebar-rail-automations");
  await app.waitFor("id:automations-stage");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:automations-stage") === 0);

  // Footer `gear` opens Settings.
  await app.press("id:sidebar-rail-settings");
  await app.waitFor("text:Appearance");
});

test("a selected Super Agent never presents the previous persona's conversation during a cold attach or hot return", async () => {
  const engine = { agentId: "antigravity", agentName: "Antigravity", driver: "acp" };
  const coldSwitchAt = 3500;
  const hotReturnAt = 6500;
  const hotForwardAt = 8500;
  const traceStart = coldSwitchAt - 200;
  const traceDuration = hotForwardAt + 500 - traceStart;
  const app = await launchRail("welcome", {}, {
    "harness.distinct": "1",
    "harness.snapshotDelay": "450",
    "harness.startDelay": "800",
    "harness.trace": `${traceStart}:${traceDuration}`,
    "harness.traceFilter": "^chat-pane$",
    "harness.daemonSessions": JSON.stringify([
      personaSeed("default", "Pip", 1, { ...engine, file: "/sessions/two.jsonl" }),
      personaSeed("macos", "Wallpaper", 2, { ...engine, file: "/sessions/four.jsonl", status: "working" }),
    ]),
    "harness.then": `1200:daemon:s_default;${coldSwitchAt}:daemon:s_macos;${hotReturnAt}:daemon:s_default;${hotForwardAt}:daemon:s_macos`,
  });
  const pip = "label:Conversation >> text:Refactor the transcript reducer";
  const wallpaper = "label:Conversation >> text:Release notes for 0.1";
  const pipHeader = "id:persona-header-name >> text:Pip";
  const wallpaperHeader = "id:persona-header-name >> text:Wallpaper";
  const pipComposer = "text:Message Pip…";
  const wallpaperComposer = "text:Message Wallpaper…";
  const pipTile = "id:sidebar-rail-pip";
  const wallpaperTile = "id:sidebar-rail-persona-macos";
  await app.waitUntil(() => app.count(pip) > 0 && app.accessibility(pipTile)?.selected === true, { timeout: 10_000 });

  type IdentityFrame = {
    index: number;
    pipTranscript: boolean;
    wallpaperTranscript: boolean;
    pipHeader: boolean;
    wallpaperHeader: boolean;
    pipComposer: boolean;
    wallpaperComposer: boolean;
    pipSelected: boolean;
    wallpaperSelected: boolean;
  };
  const frames: IdentityFrame[] = [];
  const transitions: { to: "pip" | "wallpaper"; frame: number }[] = [];
  for (let index = 0; index < 620; index++) {
    await app.wait(16);
    const frame: IdentityFrame = {
      index,
      pipTranscript: app.count(pip) > 0,
      wallpaperTranscript: app.count(wallpaper) > 0,
      pipHeader: app.count(pipHeader) > 0,
      wallpaperHeader: app.count(wallpaperHeader) > 0,
      pipComposer: app.count(pipComposer) > 0,
      wallpaperComposer: app.count(wallpaperComposer) > 0,
      pipSelected: app.accessibility(pipTile)?.selected === true,
      wallpaperSelected: app.accessibility(wallpaperTile)?.selected === true,
    };
    const previous = frames.at(-1);
    if (previous?.wallpaperSelected === false && frame.wallpaperSelected) transitions.push({ to: "wallpaper", frame: index });
    if (previous?.pipSelected === false && frame.pipSelected) transitions.push({ to: "pip", frame: index });
    frames.push(frame);
    if (transitions.length === 3 && index >= transitions[2].frame + 12) break;
  }
  expect(transitions.map((transition) => transition.to)).toEqual(["wallpaper", "pip", "wallpaper"]);

  await app.waitUntil(() => Boolean(app.storage()["harness.traceOut"]), { timeout: 10_000 });
  const paneSamples = (JSON.parse(app.storage()["harness.traceOut"]!) as { t: number; id: string; v: { opacity: number } }[])
    .filter((sample) => sample.id === "chat-pane")
    .map((sample) => ({ t: sample.t, opacity: sample.v.opacity }));
  expect(paneSamples.length).toBeGreaterThan(100);
  expect(countOpacityValleys(paneSamples.map((sample) => sample.opacity))).toBe(1);

  const paneOpacityAt = (ms: number) => {
    const first = paneSamples[0]!;
    if (ms <= first.t) return first.opacity;
    for (let index = 1; index < paneSamples.length; index++) {
      const previous = paneSamples[index - 1]!;
      const next = paneSamples[index]!;
      if (ms > next.t) continue;
      if (next.t === previous.t) return next.opacity;
      const ratio = (ms - previous.t) / (next.t - previous.t);
      return previous.opacity + (next.opacity - previous.opacity) * ratio;
    }
    return paneSamples.at(-1)!.opacity;
  };

  const transitionAt = [coldSwitchAt, hotReturnAt, hotForwardAt];
  const sampledTransitions = transitions.map((transition, index) => {
    const switchAt = transitionAt[index]!;
    return {
      ...transition,
      samples: frames.slice(transition.frame, transition.frame + 48).map((frame) => {
        const offsetMs = (frame.index - transition.frame) * 16;
        return {
          ...frame,
          offsetMs,
          opacity: paneOpacityAt(switchAt - traceStart + offsetMs),
        };
      }),
    };
  });

  const mismatches: string[] = [];
  for (const transition of sampledTransitions) {
    for (const frame of transition.samples) {
      const pipVisible = frame.pipTranscript && frame.opacity > 0;
      const wallpaperVisible = frame.wallpaperTranscript && frame.opacity > 0;
      const label = `${transition.to} +${frame.offsetMs}ms`;
      if (pipVisible && wallpaperVisible) mismatches.push(`${label}: overlapping transcripts`);
      if (pipVisible && (!frame.pipHeader || !frame.pipComposer || frame.wallpaperHeader || frame.wallpaperComposer)) {
        mismatches.push(`${label}: Pip transcript without Pip chrome`);
      }
      if (wallpaperVisible && (!frame.wallpaperHeader || !frame.wallpaperComposer || frame.pipHeader || frame.pipComposer)) {
        mismatches.push(`${label}: Wallpaper transcript without Wallpaper chrome`);
      }
    }
  }
  expect(mismatches).toEqual([]);

  const [cold, hotPip, hotWallpaper] = sampledTransitions;
  expect(cold.samples.filter((frame) => frame.offsetMs < SWITCH_PATIENCE_MS && !frame.pipTranscript)).toEqual([]);
  expect(
    cold.samples.filter(
      (frame) => frame.offsetMs < SWITCH_PATIENCE_MS && (frame.wallpaperTranscript || frame.wallpaperHeader || frame.wallpaperComposer),
    ),
  ).toEqual([]);

  const firstColdWallpaper = cold.samples.findIndex((frame) => frame.wallpaperTranscript);
  expect(firstColdWallpaper).toBeGreaterThan(0);
  expect(cold.samples.slice(firstColdWallpaper).filter((frame) => frame.pipTranscript)).toEqual([]);
  expect(cold.samples.slice(firstColdWallpaper).filter((frame) => !frame.wallpaperTranscript)).toEqual([]);
  expect(cold.samples.slice(firstColdWallpaper).some((frame) => frame.wallpaperTranscript && frame.opacity > 0)).toBe(true);

  for (const [transition, transcript, header, composer] of [
    [hotPip, "pipTranscript", "pipHeader", "pipComposer"],
    [hotWallpaper, "wallpaperTranscript", "wallpaperHeader", "wallpaperComposer"],
  ] as const) {
    const first = transition.samples[0]!;
    expect(first[transcript]).toBe(true);
    expect(first[header]).toBe(true);
    expect(first[composer]).toBe(true);
    expect(transition.samples.slice(0, 12).filter((frame) => !frame[transcript] || !frame[header] || !frame[composer])).toEqual([]);
  }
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

// ── Narrow rail vertical drag-to-reorder & bidirectional sync ───────────────

const railSelectorOf = (id: string) => (id === "default" ? "id:sidebar-rail-pip" : `id:sidebar-rail-persona-${id}`);
const fullSelectorOf = (id: string) => (id === "default" ? "id:sidebar-pip" : `id:sidebar-persona-${id}`);

const railIdsByY = (app: App, ids: string[]) =>
  ids
    .filter((id) => app.count(railSelectorOf(id)) === 1)
    .sort((a, b) => app.layout(railSelectorOf(a))!.y - app.layout(railSelectorOf(b))!.y);

const fullGridIds = (app: App, ids: string[]) =>
  ids
    .filter((id) => app.count(`id:sidebar-persona-grid >> ${fullSelectorOf(id)}`) === 1)
    .map((id) => ({ id, at: app.layout(`id:sidebar-persona-grid >> ${fullSelectorOf(id)}`)! }))
    .sort((a, b) => a.at.y - b.at.y || a.at.x - b.at.x)
    .map((tile) => tile.id);

const fullListIds = (app: App, ids: string[]) =>
  ids
    .filter((id) => app.count(`id:sidebar-persona-list >> ${fullSelectorOf(id)}`) === 1)
    .sort((a, b) => app.layout(`id:sidebar-persona-list >> ${fullSelectorOf(a)}`)!.y - app.layout(`id:sidebar-persona-list >> ${fullSelectorOf(b)}`)!.y);

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

async function holdOrDrag(app: App, selector: string, by: { x: number; y: number }, fallback = true): Promise<boolean> {
  try {
    await app.dragAndHold(selector, by);
    return true;
  } catch (error) {
    if (!String(error).includes("`dragAndHold` runs headless")) throw error;
    if (fallback) await app.drag(selector, by);
    return false;
  }
}

test("reorderRailPersonas handles all pinned/listed boundary transitions with zero snap-back", () => {
  // 1. Reorder within pinned region (k = 3).
  const pinDown = reorderRailPersonas(["a", "b", "c"], ["d", "e"], "a", 2);
  expect(pinDown).toEqual({
    changed: true,
    pinned: ["b", "c", "a"],
    listed: ["d", "e"],
    order: ["b", "c", "a", "d", "e"],
    target: { zone: "grid", index: 2 },
  });
  expect(placePersona(["a", "b", "c"], ["d", "e"], "a", pinDown.target!)).toEqual({
    pinned: pinDown.pinned,
    listed: pinDown.listed,
  });

  const pinUp = reorderRailPersonas(["a", "b", "c"], ["d", "e"], "c", 0);
  expect(pinUp).toEqual({
    changed: true,
    pinned: ["c", "a", "b"],
    listed: ["d", "e"],
    order: ["c", "a", "b", "d", "e"],
    target: { zone: "grid", index: 0 },
  });

  // 2. Reorder within listed region (both k = 0 and k > 0).
  const listOnly = reorderRailPersonas([], ["a", "b", "c"], "c", 0);
  expect(listOnly).toEqual({
    changed: true,
    pinned: [],
    listed: ["c", "a", "b"],
    order: ["c", "a", "b"],
    target: { zone: "list", index: 0 },
  });

  const listAfterPins = reorderRailPersonas(["a", "b"], ["c", "d", "e"], "e", 2);
  expect(listAfterPins).toEqual({
    changed: true,
    pinned: ["a", "b"],
    listed: ["e", "c", "d"],
    order: ["a", "b", "e", "c", "d"],
    target: { zone: "list", index: 0 },
  });
  expect(placePersona(["a", "b"], ["c", "d", "e"], "e", listAfterPins.target!)).toEqual({
    pinned: listAfterPins.pinned,
    listed: listAfterPins.listed,
  });

  // 3. Drag listed item into pinned region.
  const listToPinTop = reorderRailPersonas(["a", "b"], ["c", "d"], "d", 0);
  expect(listToPinTop).toEqual({
    changed: true,
    pinned: ["d", "a", "b"],
    listed: ["c"],
    order: ["d", "a", "b", "c"],
    target: { zone: "grid", index: 0 },
  });
  expect(placePersona(["a", "b"], ["c", "d"], "d", listToPinTop.target!)).toEqual({
    pinned: listToPinTop.pinned,
    listed: listToPinTop.listed,
  });

  const listToPinMid = reorderRailPersonas(["a", "b"], ["c", "d"], "d", 1);
  expect(listToPinMid).toEqual({
    changed: true,
    pinned: ["a", "d", "b"],
    listed: ["c"],
    order: ["a", "d", "b", "c"],
    target: { zone: "grid", index: 1 },
  });

  // 4. Drag pinned item into listed region (must offset by k - 1 so final flat order matches).
  const pinToListMid = reorderRailPersonas(["a", "b", "c"], ["d", "e"], "a", 3);
  expect(pinToListMid).toEqual({
    changed: true,
    pinned: ["b", "c"],
    listed: ["d", "a", "e"],
    order: ["b", "c", "d", "a", "e"],
    target: { zone: "list", index: 1 },
  });
  expect(placePersona(["a", "b", "c"], ["d", "e"], "a", pinToListMid.target!)).toEqual({
    pinned: pinToListMid.pinned,
    listed: pinToListMid.listed,
  });

  const pinToListEnd = reorderRailPersonas(["a", "b", "c"], ["d", "e"], "a", 4);
  expect(pinToListEnd).toEqual({
    changed: true,
    pinned: ["b", "c"],
    listed: ["d", "e", "a"],
    order: ["b", "c", "d", "e", "a"],
    target: { zone: "list", index: 2 },
  });
  expect(placePersona(["a", "b", "c"], ["d", "e"], "a", pinToListEnd.target!)).toEqual({
    pinned: pinToListEnd.pinned,
    listed: pinToListEnd.listed,
  });

  // Single pinned item dragged down empties the pinned grid cleanly.
  const lastPinOut = reorderRailPersonas(["a"], ["b", "c"], "a", 1);
  expect(lastPinOut).toEqual({
    changed: true,
    pinned: [],
    listed: ["b", "a", "c"],
    order: ["b", "a", "c"],
    target: { zone: "list", index: 1 },
  });

  // 5. With 9+ items already pinned: dragging a listed item into the pinned section pins it as a 10th tile without overflow.
  const ninePins = Array.from({ length: 9 }, (_, i) => `p${i}`);
  const fullList = ["l0", "l1"];
  const tenthToTop = reorderRailPersonas(ninePins, fullList, "l0", 0);
  expect(tenthToTop.changed).toBe(true);
  expect(tenthToTop.target).toEqual({ zone: "grid", index: 0 });
  expect(tenthToTop.pinned).toEqual(["l0", ...ninePins]);
  expect(tenthToTop.pinned.length).toBe(10);
  expect(tenthToTop.listed).toEqual(["l1"]);
  expect(tenthToTop.order).toEqual([...tenthToTop.pinned, ...tenthToTop.listed]);

  // Dragging a listed item to the 9th pinned slot (index 8) also pins it as the 10th tile.
  const tenthToLastPin = reorderRailPersonas(ninePins, fullList, "l1", 8);
  expect(tenthToLastPin.changed).toBe(true);
  expect(tenthToLastPin.target).toEqual({ zone: "grid", index: 8 });
  expect(tenthToLastPin.pinned).toEqual([...ninePins.slice(0, 8), "l1", ninePins[8]]);
  expect(tenthToLastPin.listed).toEqual(["l0"]);
  expect(tenthToLastPin.order).toEqual([...tenthToLastPin.pinned, ...tenthToLastPin.listed]);

  // Dragging a listed item within the listed section stays a normal list move.
  const fullListOnly = reorderRailPersonas(ninePins, fullList, "l1", 9);
  expect(fullListOnly.target).toEqual({ zone: "list", index: 0 });
  expect(fullListOnly.pinned).toEqual(ninePins);
  expect(fullListOnly.listed).toEqual(["l1", "l0"]);

  // Dragging a pinned item out to the end unpins it cleanly.
  const fullPinOut = reorderRailPersonas(ninePins, fullList, "p0", 10);
  expect(fullPinOut.target).toEqual({ zone: "list", index: 2 });
  expect(fullPinOut.pinned).toEqual(ninePins.slice(1));
  expect(fullPinOut.listed).toEqual(["l0", "l1", "p0"]);

  // 6. Single Super Agent, same-slot no-op, unknown id, and index clamping.
  expect(reorderRailPersonas([], ["default"], "default", 0).changed).toBe(false);
  expect(reorderRailPersonas(["default"], [], "default", 0).changed).toBe(false);
  expect(reorderRailPersonas(["a", "b"], ["c"], "b", 1).changed).toBe(false);
  expect(reorderRailPersonas(["a", "b"], ["c"], "missing", 0).changed).toBe(false);
  expect(reorderRailPersonas(["a", "b"], ["c"], "c", -10).order).toEqual(["c", "a", "b"]);
  expect(reorderRailPersonas(["a", "b"], ["c"], "a", 99).order).toEqual(["b", "c", "a"]);
});

test("railTargetIndex and railSlotLayout compute symmetric slot midpoints and sibling shifts", () => {
  const frames = [
    { id: "a", top: 4, height: 78 },
    { id: "b", top: 88, height: 78 },
    { id: "c", top: 172, height: 78 },
  ];
  // Centers: 43, 127, 211; midpoints between consecutive centers: 85 and 169.
  expect(railTargetIndex(frames, -40)).toBe(0);
  expect(railTargetIndex(frames, 43)).toBe(0);
  expect(railTargetIndex(frames, 84.9)).toBe(0);
  expect(railTargetIndex(frames, 85)).toBe(1);
  expect(railTargetIndex(frames, 127)).toBe(1);
  expect(railTargetIndex(frames, 168.9)).toBe(1);
  expect(railTargetIndex(frames, 169)).toBe(2);
  expect(railTargetIndex(frames, 500)).toBe(2);
  expect(railTargetIndex([frames[0]], 100)).toBe(0);

  const down = railSlotLayout(frames, "a", 2);
  expect(down).toEqual({
    order: ["b", "c", "a"],
    dropTop: 172,
    shifts: { b: -84, c: -84 },
  });

  const up = railSlotLayout(frames, "c", 0);
  expect(up).toEqual({
    order: ["c", "a", "b"],
    dropTop: 4,
    shifts: { a: 84, b: 84 },
  });

  const sameSlot = railSlotLayout(frames, "b", 1);
  expect(sameSlot).toEqual({
    order: ["a", "b", "c"],
    dropTop: 88,
    shifts: { a: 0, c: 0 },
  });
});

test("vertical drag in SidebarRail reorders Super Agents smoothly, persists, and preserves click + context menu", async () => {
  const now = Date.now();
  const ids = ["default", "researcher", "writer"];
  const app = await launchRail(
    "welcome",
    { pinnedPersonalAgentIds: [] },
    {
      "harness.daemonSessions": JSON.stringify([
        personaSeed("default", "Pip", now - 80_000),
        personaSeed("researcher", "Researcher", now - 70_000),
        personaSeed("writer", "Writer", now - 60_000),
      ]),
    },
  );
  await app.waitFor("id:sidebar-rail-persona-writer");
  expect(railIdsByY(app, ids)).toEqual(["default", "researcher", "writer"]);

  // A small wiggle stays a wiggle: nothing lifts or reorders.
  await app.drag("id:sidebar-rail-pip", { x: 2, y: 3 });
  expect(railIdsByY(app, ids)).toEqual(["default", "researcher", "writer"]);
  expect(app.count("id:sidebar-drag-lift")).toBe(0);
  expect(app.count("id:sidebar-drop-line")).toBe(0);

  // Drag Pip down past Researcher and Writer (~168pt = 2 tile pitches).
  const pipStartY = app.layout("id:sidebar-rail-pip")!.y;
  const held = await holdOrDrag(app, "id:sidebar-rail-pip", { x: 0, y: 170 });
  if (held) {
    expect(app.count("id:sidebar-drag-lift")).toBe(1);
    expect(app.count("id:sidebar-drop-line")).toBe(0);
    await app.drop();
  }
  await app.wait(450);
  expect(railIdsByY(app, ids)).toEqual(["researcher", "writer", "default"]);
  expect(Math.round(app.layout("id:sidebar-rail-persona-researcher")!.y)).toBe(Math.round(pipStartY));
  expect(app.count("id:sidebar-drag-lift")).toBe(0);
  await app.waitUntil(() => same(storedPrefs(app).personaOrder, ["researcher", "writer", "default"]));

  // Drag Writer up to index 0 (-84pt = 1 tile pitch).
  await app.drag("id:sidebar-rail-persona-writer", { x: 0, y: -90 });
  await app.wait(450);
  expect(railIdsByY(app, ids)).toEqual(["writer", "researcher", "default"]);
  await app.waitUntil(() => same(storedPrefs(app).personaOrder, ["writer", "researcher", "default"]));

  // Plain click after drag opens the conversation without lingering drag suppression.
  await app.press("id:sidebar-rail-persona-researcher");
  await app.waitFor("text:Hey, I'm Researcher.");
  expect(railIdsByY(app, ids)).toEqual(["writer", "researcher", "default"]);

  // Right-click menu stays intact.
  await app.rightClick("id:sidebar-rail-persona-writer");
  const labels = (app.menu() ?? []).map((entry) => entry.label);
  expect(labels).toContain("Open");
  expect(labels).toContain("Split Right");
  expect(labels).toContain("Pin to Grid");
});

test("reordering across pinned and listed in SidebarRail syncs bidirectionally with expanded sidebar without snap-back", async () => {
  const now = Date.now();
  const ids = ["default", "researcher", "writer", "coder"];
  const app = await launchRail(
    "welcome",
    { pinnedPersonalAgentIds: ["default", "researcher"], sidebarWidth: 264 },
    {
      "harness.daemonSessions": JSON.stringify([
        personaSeed("default", "Pip", now - 80_000),
        personaSeed("researcher", "Researcher", now - 70_000),
        personaSeed("writer", "Writer", now - 60_000),
        personaSeed("coder", "Coder", now - 50_000),
      ]),
    },
  );
  await app.waitFor("id:sidebar-rail-persona-coder");
  expect(railIdsByY(app, ids)).toEqual(["default", "researcher", "writer", "coder"]);

  // Drag unpinned `coder` (index 3) to index 0 (pinned region): ~252pt up.
  await app.drag("id:sidebar-rail-persona-coder", { x: 0, y: -255 });
  await app.wait(450);
  expect(railIdsByY(app, ids)).toEqual(["coder", "default", "researcher", "writer"]);
  await app.waitUntil(() => same(storedPrefs(app).pinnedPersonalAgentIds, ["coder", "default", "researcher"]));
  await app.waitUntil(() => same(storedPrefs(app).personaOrder, ["coder", "default", "researcher", "writer"]));

  // Expand to full sidebar: pinned grid & list match the rail order identically.
  await app.drag("label:Sidebar width", { x: 140 });
  await app.waitFor("id:sidebar-persona-grid");
  expect(fullGridIds(app, ids)).toEqual(["coder", "default", "researcher"]);
  expect(fullListIds(app, ids)).toEqual(["writer"]);

  // Collapse back to rail and drag pinned `coder` (index 0) to the very bottom (index 3, listed region).
  await app.wait(400);
  await app.drag("label:Sidebar width", { x: -120 });
  await app.waitFor("id:sidebar-rail");
  expect(railIdsByY(app, ids)).toEqual(["coder", "default", "researcher", "writer"]);

  await app.drag("id:sidebar-rail-persona-coder", { x: 0, y: 260 });
  await app.wait(450);
  expect(railIdsByY(app, ids)).toEqual(["default", "researcher", "writer", "coder"]);
  await app.waitUntil(() => same(storedPrefs(app).pinnedPersonalAgentIds, ["default", "researcher"]));
  await app.waitUntil(() => same(storedPrefs(app).personaOrder, ["default", "researcher", "writer", "coder"]));

  // Expand to full sidebar again: `coder` is now at the end of the listed section, zero snap-back.
  await app.drag("label:Sidebar width", { x: 140 });
  await app.waitFor("id:sidebar-persona-grid");
  expect(fullGridIds(app, ids)).toEqual(["default", "researcher"]);
  expect(fullListIds(app, ids)).toEqual(["writer", "coder"]);
});

test("dragging a listed item to index 0 when 9 items are already pinned pins a 10th tile without overflow", async () => {
  const now = Date.now();
  const pinnedIds = ["default", "p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8"];
  const listedIds = ["perf", "extra"];
  const allIds = [...pinnedIds, ...listedIds];
  expect(pinnedIds.length).toBe(9);

  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 1120,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    clock: {},
    storage: {
      "harness.scenario": "welcome",
      "harness.daemonSessions": JSON.stringify(
        allIds.map((id, i) => personaSeed(id, id === "default" ? "Pip" : id, now - 100_000 + i * 5_000)),
      ),
      "pipi.prefs.v1": JSON.stringify({
        sidebarOpen: true,
        sidebarRail: true,
        sidebarWidth: 264,
        pinnedPersonalAgentIds: pinnedIds,
      }),
    },
  });
  await app.waitFor("id:sidebar-rail-persona-extra");
  expect(railIdsByY(app, allIds)).toEqual(allIds);

  const perfBox = app.layout("id:sidebar-rail-persona-perf")!;
  const pipBox = app.layout("id:sidebar-rail-pip")!;
  await app.drag("id:sidebar-rail-persona-perf", { x: 0, y: pipBox.y - perfBox.y });
  await app.wait(100);

  const expectedPinned = ["perf", ...pinnedIds];
  const expectedOrder = [...expectedPinned, "extra"];
  expect(railIdsByY(app, allIds)).toEqual(expectedOrder);
  await app.waitUntil(() => same(storedPrefs(app).pinnedPersonalAgentIds, expectedPinned));
  await app.waitUntil(() => same(storedPrefs(app).personaOrder, expectedOrder));

  // Expanding to full sidebar keeps all 10 pinned tiles + `extra` in list.
  await app.drag("label:Sidebar width", { x: 140 });
  await app.waitFor("id:sidebar-persona-grid");
  expect(fullGridIds(app, allIds)).toEqual(expectedPinned);
  expect(fullListIds(app, allIds)).toEqual(["extra"]);
});

test("Escape cancels an in-flight rail drag, single Super Agent does not lift, and dragging right hands off to split", async () => {
  const now = Date.now();
  const ids = ["default", "researcher", "writer"];
  const app = await launchRail(
    "welcome",
    { pinnedPersonalAgentIds: ["default", "researcher"] },
    {
      "harness.daemonSessions": JSON.stringify([
        personaSeed("default", "Pip", now - 80_000),
        personaSeed("researcher", "Researcher", now - 70_000),
        personaSeed("writer", "Writer", now - 60_000),
      ]),
    },
  );
  await app.waitFor("id:sidebar-rail-persona-writer");
  const before = JSON.stringify(storedPrefs(app));

  // 1. Escape cancels mid-drag without changing order or leaving lift behind.
  const held = await holdOrDrag(app, "id:sidebar-rail-pip", { x: 0, y: 170 }, false);
  if (held) {
    expect(app.count("id:sidebar-drag-lift")).toBe(1);
    await app.keyboard.press("escape");
    expect(app.count("id:sidebar-drag-lift")).toBe(0);
    await app.drop();
    await app.wait(300);
    expect(railIdsByY(app, ids)).toEqual(["default", "researcher", "writer"]);
    expect(JSON.stringify(storedPrefs(app))).toBe(before);
  }

  // 2. Horizontal drag right out of the rail hands off seamlessly to workspace split preview.
  await app.dragAndHold("id:sidebar-rail-persona-researcher", { x: 800, y: 120 });
  await app.waitFor("id:split-drop-right");
  expect(app.count("id:sidebar-drag-lift")).toBe(0);
  await app.drop();
  await app.waitFor("id:split-pane");
  expect(railIdsByY(app, ids)).toEqual(["default", "researcher", "writer"]);

  // 3. Single Super Agent rail: vertical drag never lifts or writes personaOrder; click opens; horizontal drag still splits.
  const single = await launchRail(
    "welcome",
    { pinnedPersonalAgentIds: [] },
    {
      "harness.daemonSessions": JSON.stringify([personaSeed("default", "Pip", now - 80_000)]),
    },
  );
  await single.waitFor("id:sidebar-rail-pip");
  await single.drag("id:sidebar-rail-pip", { x: 0, y: 100 });
  expect(single.count("id:sidebar-drag-lift")).toBe(0);
  expect(storedPrefs(single).personaOrder ?? []).toEqual([]);
  await single.press("id:sidebar-rail-pip");
  await single.waitFor("text:Hey, I'm Pip.");
  await single.dragAndHold("id:sidebar-rail-pip", { x: 800, y: 120 });
  await single.waitFor("id:split-drop-right");
  await single.drop();
  await single.waitFor("id:split-pane");
});
