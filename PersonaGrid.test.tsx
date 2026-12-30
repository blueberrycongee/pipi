import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import personaAvatarFixture from "./dev/persona-avatar-fixture.png";

// The Super Agents' board: the pinned tiles (a grid that balances itself) over
// the list of the rest. A tile is its avatar alone — its name is its label and
// its tooltip — and a drag carries a Super Agent within the grid, out of it
// into the list, up from the list onto it, or off to the workspace as a split.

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

const NAMES: Record<string, string> = { default: "Pip", researcher: "Researcher", writer: "Writer", coder: "Coder", muse: "Muse" };

const seeds = (ids: string[], extra: Record<string, Record<string, unknown>> = {}) => {
  const now = Date.now();
  return JSON.stringify(ids.map((id, i) => personaSeed(id, NAMES[id] ?? id, now - 80_000 + i * 10_000, extra[id])));
};

const launch = (options: { ids?: string[]; prefs?: Record<string, unknown>; extra?: Record<string, Record<string, unknown>>; reducedMotion?: boolean; steps?: string } = {}) =>
  open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion: options.reducedMotion ?? false,
    clock: {},
    storage: {
      "harness.scenario": "welcome",
      "harness.daemonSessions": seeds(options.ids ?? ["default", "researcher", "writer"], options.extra),
      "pipi.prefs.v1": JSON.stringify(options.prefs ?? {}),
      ...(options.steps ? { "harness.then": options.steps } : {}),
    },
  });

const selectorOf = (id: string) => (id === "default" ? "id:sidebar-pip" : `id:sidebar-persona-${id}`);
const GRID = "id:sidebar-persona-grid";
const LIST = "id:sidebar-persona-list";
const ALL = ["default", "researcher", "writer", "coder", "muse"];

/** The tiles on the grid, in reading order: rows first, then columns. */
const tiles = (app: App, ids: readonly string[] = ALL) =>
  ids
    .filter((id) => app.count(`${GRID} >> ${selectorOf(id)}`) === 1)
    .map((id) => ({ id, at: app.layout(`${GRID} >> ${selectorOf(id)}`)! }))
    .sort((a, b) => a.at.y - b.at.y || a.at.x - b.at.x);
const tileIds = (app: App, ids: readonly string[] = ALL) => tiles(app, ids).map((tile) => tile.id);
/** How many tiles each grid row holds, top to bottom. */
const rowsOf = (app: App, ids: readonly string[] = ALL) => {
  const counts = new Map<number, number>();
  for (const tile of tiles(app, ids)) counts.set(Math.round(tile.at.y), (counts.get(Math.round(tile.at.y)) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => a[0] - b[0]).map(([, count]) => count);
};
/** The rows under the grid, top to bottom. */
const listIds = (app: App, ids: readonly string[] = ALL) =>
  ids
    .filter((id) => app.count(`${LIST} >> ${selectorOf(id)}`) === 1)
    .sort((a, b) => app.layout(`${LIST} >> ${selectorOf(a)}`)!.y - app.layout(`${LIST} >> ${selectorOf(b)}`)!.y);

const prefsOf = (app: App) => JSON.parse(app.storage()["pipi.prefs.v1"] ?? "{}") as { pinnedPersonalAgentIds?: string[] | null; personaOrder?: string[] };
const storedPins = (app: App) => prefsOf(app).pinnedPersonalAgentIds;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** `dragAndHold` where the target has it, the whole drag where it does not; `false` says the drag already ended. */
async function holdOrDrag(app: App, selector: string, by: { x: number; y: number }): Promise<boolean> {
  try {
    await app.dragAndHold(selector, by);
    return true;
  } catch (error) {
    if (!String(error).includes("`dragAndHold` runs headless")) throw error;
    await app.drag(selector, by);
    return false;
  }
}

/** The drop's flight home and the tile or row taking over from the preview. */
const settle = (app: App) => app.wait(700);

test("Super Agents scroll with workspace and recent sessions while the top actions stay fixed", async () => {
  const app = await launch({
    ids: ALL,
    prefs: { pinnedPersonalAgentIds: ["default", "researcher", "writer", "coder"] },
    reducedMotion: true,
  });
  await app.setViewport(1180, 680);
  const moving = [
    "id:sidebar-personas >> text:Super Agents",
    `${GRID} >> id:sidebar-pip`,
    `${GRID} >> id:sidebar-persona-coder`,
    `${LIST} >> id:sidebar-persona-muse`,
    "id:sidebar-workspaces >> text:Refactor the transcript reducer",
    "id:sidebar-recents >> text:Look around and tell me what this project is",
  ];
  const fixed = ["id:sidebar-new-session", "id:sidebar-automations"];
  await app.waitUntil(() => moving.every((selector) => app.count(selector) === 1));
  expect(rowsOf(app)).toEqual([2, 2]);
  const y = (selector: string) => app.layout(selector)!.y;
  const before = moving.map(y);
  const actions = fixed.map(y);

  await app.scroll("label:Workspaces and sessions", 16);
  expect(moving.map(y)).toEqual(before.map((top) => top - 16));
  expect(fixed.map(y)).toEqual(actions);
});

test("nothing is pinned by default: Pip and the rest are plain rows over no empty grid", async () => {
  const app = await launch();
  await app.waitFor("id:sidebar-persona-researcher");
  expect(tileIds(app)).toEqual([]);
  expect(listIds(app)).toEqual(["default", "researcher", "writer"]);
  expect(storedPins(app) ?? null).toBe(null);
  expect(app.layout(GRID)?.height ?? 0).toBe(0);
  expect(app.count(`${GRID} >> id:sidebar-pip`)).toBe(0);
  expect(app.count(`${LIST} >> id:sidebar-pip`)).toBe(1);
  expect(app.count(`${LIST} >> text:Pip`)).toBe(1);

  // Pip is the first ordinary row: avatar, name, row height, and no placeholder above it.
  expect(app.accessibility("id:sidebar-pip")?.label).toBe("Pip");
  expect(app.accessibility("id:sidebar-pip")?.role).toBe("button");
  const pip = app.layout("id:sidebar-pip")!;
  const researcher = app.layout("id:sidebar-persona-researcher")!;
  expect(Math.round(pip.width)).toBe(Math.round(researcher.width));
  expect(pip.height).toBeGreaterThan(29);
  expect(pip.height).toBeLessThan(35);
  expect(researcher.y).toBeGreaterThanOrEqual(pip.y + pip.height);

  // A press opens it in the tab in hand, and the row wears the selection.
  expect(app.accessibility("id:sidebar-pip")?.selected).toBe(false);
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.");
  expect(app.accessibility("id:sidebar-pip")?.selected).toBe(true);
  expect(app.count("id:tab-1")).toBe(0);
});


test("a daemon-pushed identity update refreshes a pinned grid tile live", async () => {
  const patch = encodeURIComponent(JSON.stringify({ title: "Scholar", avatar: personaAvatarFixture.url }));
  const app = await launch({
    ids: ["default", "researcher", "writer"],
    prefs: { pinnedPersonalAgentIds: ["default", "researcher"] },
    steps: `10000:persona:researcher:${patch}`,
  });
  await app.waitFor("id:sidebar-persona-researcher");
  expect(tileIds(app)).toEqual(["default", "researcher"]);
  expect(app.accessibility("id:sidebar-persona-researcher")?.label).toBe("Researcher");

  await app.waitUntil(() => app.accessibility("id:sidebar-persona-researcher")?.label === "Scholar", { timeout: 15000 });
  await app.waitUntil(() => app.count(`${GRID} >> id:sidebar-persona-researcher >> label:Super Agent avatar`) === 1, { timeout: 5000 });
});

test("the menu pins and unpins, and the grid balances itself as it fills", async () => {
  const app = await launch({ ids: ["default", "researcher", "writer", "coder", "muse"], prefs: { pinnedPersonalAgentIds: ["default"] } });
  await app.waitFor("id:sidebar-persona-muse");
  expect(rowsOf(app)).toEqual([1]);

  await app.rightClick("id:sidebar-persona-researcher");
  const labels = (app.menu() ?? []).map((entry) => entry.label);
  expect(labels).toContain("Pin to Grid");
  expect(labels).toContain("Open in New Tab");
  expect(labels).toContain("Split Right");
  expect(labels).toContain("Rename…");
  expect(labels).toContain("Delete Super Agent…");
  await app.chooseMenuItem("Pin to Grid");
  await app.waitUntil(() => same(tileIds(app), ["default", "researcher"]));
  expect(rowsOf(app)).toEqual([2]);
  expect(listIds(app)).toEqual(["writer", "coder", "muse"]);
  await app.waitUntil(() => same(storedPins(app), ["default", "researcher"]));

  await app.rightClick("id:sidebar-persona-writer");
  await app.chooseMenuItem("Pin to Grid");
  await app.waitUntil(() => same(rowsOf(app), [3]));

  // Four are a square, not three and a stray.
  await app.rightClick("id:sidebar-persona-coder");
  await app.chooseMenuItem("Pin to Grid");
  await app.waitUntil(() => same(rowsOf(app), [2, 2]));

  // Five: three over two, the second row from the left.
  await app.rightClick("id:sidebar-persona-muse");
  await app.chooseMenuItem("Pin to Grid");
  await app.waitUntil(() => same(rowsOf(app), [3, 2]));
  expect(tileIds(app)).toEqual(["default", "researcher", "writer", "coder", "muse"]);
  expect(listIds(app)).toEqual([]);
  const laid = tiles(app);
  expect(Math.round(laid[3].at.x)).toBe(Math.round(laid[0].at.x));
  expect(Math.round(laid[3].at.width)).toBe(Math.round(laid[0].at.width));

  // A tile's menu takes it back off the grid, to the top of the list.
  await app.rightClick("id:sidebar-persona-writer");
  const pinnedLabels = (app.menu() ?? []).map((entry) => entry.label);
  expect(pinnedLabels).toContain("Remove from Grid");
  expect(pinnedLabels).not.toContain("Pin to Grid");
  await app.chooseMenuItem("Remove from Grid");
  await app.waitUntil(() => same(rowsOf(app), [2, 2]));
  expect(tileIds(app)).toEqual(["default", "researcher", "coder", "muse"]);
  expect(listIds(app)).toEqual(["writer"]);
  expect(app.count(`${LIST} >> text:Writer`)).toBe(1);
  await app.waitUntil(() => same(storedPins(app), ["default", "researcher", "coder", "muse"]));
});

test("the menu pins Pip and another row from an untouched empty grid", async () => {
  const app = await launch();
  await app.waitFor("id:sidebar-persona-researcher");
  expect(tileIds(app)).toEqual([]);
  expect(listIds(app)).toEqual(["default", "researcher", "writer"]);

  await app.rightClick("id:sidebar-pip");
  await app.chooseMenuItem("Pin to Grid");
  await app.waitUntil(() => same(tileIds(app), ["default"]));
  expect(listIds(app)).toEqual(["researcher", "writer"]);
  await app.waitUntil(() => same(storedPins(app), ["default"]));

  await app.rightClick("id:sidebar-persona-researcher");
  await app.chooseMenuItem("Pin to Grid");
  await app.waitUntil(() => same(tileIds(app), ["default", "researcher"]));
  expect(rowsOf(app)).toEqual([2]);
  expect(listIds(app)).toEqual(["writer"]);
  await app.waitUntil(() => same(storedPins(app), ["default", "researcher"]));
});

test("Pip itself can leave the grid, and an emptied grid is remembered as empty", async () => {
  const app = await launch({ prefs: { pinnedPersonalAgentIds: ["default"] } });
  await app.waitFor("id:sidebar-persona-researcher");
  await app.rightClick("id:sidebar-pip");
  await app.chooseMenuItem("Remove from Grid");
  await app.waitUntil(() => same(listIds(app), ["default", "researcher", "writer"]));
  expect(tileIds(app)).toEqual([]);
  expect(app.layout(GRID)?.height ?? 0).toBe(0);
  expect(app.count(`${LIST} >> text:Pip`)).toBe(1);
  await app.waitUntil(() => same(storedPins(app), []));

  await app.rightClick("id:sidebar-pip");
  await app.chooseMenuItem("Pin to Grid");
  await app.waitUntil(() => same(tileIds(app), ["default"]));
  await app.waitUntil(() => same(storedPins(app), ["default"]));
});

test("saved pins come back in their order, without the ones that are gone", async () => {
  const app = await launch({ prefs: { pinnedPersonalAgentIds: ["writer", "retired", "default"] } });
  await app.waitFor("id:sidebar-persona-researcher");
  expect(tileIds(app)).toEqual(["writer", "default"]);
  expect(rowsOf(app)).toEqual([2]);
  expect(listIds(app)).toEqual(["researcher"]);
});

test("a tile dragged along the grid takes the slot under the pointer", async () => {
  const app = await launch({ prefs: { pinnedPersonalAgentIds: ["default", "researcher", "writer"] } });
  await app.waitFor("id:sidebar-persona-researcher");
  expect(tileIds(app)).toEqual(["default", "researcher", "writer"]);
  const first = app.layout("id:sidebar-pip")!.x;
  const step = app.layout("id:sidebar-persona-researcher")!.x - first;

  // A wiggle that never travels stays a wiggle.
  await app.drag("id:sidebar-pip", { x: 3, y: 3 });
  expect(tileIds(app)).toEqual(["default", "researcher", "writer"]);
  expect(app.count("id:sidebar-drag-lift")).toBe(0);

  const held = await holdOrDrag(app, "id:sidebar-pip", { x: step * 2, y: 0 });
  if (held) {
    expect(app.count("id:sidebar-drag-lift")).toBe(1);
    expect(app.count("id:sidebar-persona-slot")).toBe(1);
    // The others have already made room: the preview is the layout a release leaves.
    await app.wait(500);
    expect(Math.round(app.layout("id:sidebar-persona-researcher")!.x)).toBe(Math.round(first));
    expect(Math.round(app.layout("id:sidebar-persona-writer")!.x)).toBe(Math.round(first + step));
    await app.drop();
  }
  await settle(app);
  expect(tileIds(app)).toEqual(["researcher", "writer", "default"]);
  expect(app.count("id:sidebar-drag-lift")).toBe(0);
  await app.waitUntil(() => same(storedPins(app), ["researcher", "writer", "default"]));

  // A plain press after the drag still opens the tile rather than dragging it.
  await app.press("id:sidebar-persona-writer");
  await app.waitFor("text:Hey, I'm Writer.");
  expect(tileIds(app)).toEqual(["researcher", "writer", "default"]);
});

test("scrolling under a held tile moves its drop target to the row under the pointer", async () => {
  const ids = ["default", "researcher", "writer", "coder"];
  const app = await launch({ ids, prefs: { pinnedPersonalAgentIds: ids }, reducedMotion: true });
  await app.setViewport(1180, 560);
  await app.waitFor("id:sidebar-persona-coder");
  const first = app.layout("id:sidebar-pip")!;
  const next = app.layout("id:sidebar-persona-researcher")!;
  const below = app.layout("id:sidebar-persona-coder")!;
  await app.dragAndHold("id:sidebar-pip", { x: next.x - first.x, y: 0 });
  await app.scroll("label:Workspaces and sessions", below.y - next.y);
  await app.drop();
  expect(tileIds(app)).toEqual(["researcher", "writer", "coder", "default"]);
});

test("a tile dragged under the grid becomes a row where the rows made room, and the grid closes up", async () => {
  const app = await launch({ ids: ["default", "researcher", "writer", "coder"], prefs: { pinnedPersonalAgentIds: ["default", "researcher"] } });
  await app.waitFor("id:sidebar-persona-coder");
  expect(rowsOf(app)).toEqual([2]);
  expect(listIds(app)).toEqual(["writer", "coder"]);
  const half = app.layout("id:sidebar-pip")!.width;

  // Down past the grid's foot and the first row's middle: between Writer and Coder.
  const held = await holdOrDrag(app, "id:sidebar-persona-researcher", { x: -20, y: 80 });
  if (held) {
    expect(app.count("id:sidebar-drag-lift")).toBe(1);
    expect(app.count("id:sidebar-drop-line")).toBe(0);
    expect(app.count("id:sidebar-persona-slot")).toBe(0);
    await app.wait(500);
    // The tile left behind already has the whole grid to itself.
    expect(app.layout("id:sidebar-pip")!.width).toBeGreaterThan(half * 1.8);
    await app.drop();
  }
  await settle(app);
  expect(tileIds(app)).toEqual(["default"]);
  expect(listIds(app)).toEqual(["writer", "researcher", "coder"]);
  expect(app.count("id:sidebar-drop-line")).toBe(0);
  await app.waitUntil(() => same(storedPins(app), ["default"]));
  await app.waitUntil(() => same(prefsOf(app).personaOrder, ["default", "writer", "researcher", "coder"]));
});

test("a row dragged up onto the grid becomes a tile at the slot under the pointer", async () => {
  const app = await launch({ ids: ["default", "researcher", "writer", "coder"], prefs: { pinnedPersonalAgentIds: ["default", "researcher", "writer"] } });
  await app.waitFor("id:sidebar-persona-coder");
  expect(rowsOf(app)).toEqual([3]);
  expect(listIds(app)).toEqual(["coder"]);

  // Up into the first tile: three in a row become a square, Coder first.
  const row = app.layout("id:sidebar-persona-coder")!;
  const first = app.layout("id:sidebar-pip")!;
  const by = { x: first.x + first.width / 2 - (row.x + row.width / 2), y: first.y + first.height / 2 - (row.y + row.height / 2) };
  const held = await holdOrDrag(app, "id:sidebar-persona-coder", by);
  if (held) {
    expect(app.count("id:sidebar-drag-lift")).toBe(1);
    expect(app.count("id:sidebar-persona-slot")).toBe(1);
    expect(app.count("id:sidebar-drop-line")).toBe(0);
    await app.drop();
  }
  await settle(app);
  expect(tileIds(app)).toEqual(["coder", "default", "researcher", "writer"]);
  expect(rowsOf(app)).toEqual([2, 2]);
  expect(listIds(app)).toEqual([]);
  expect(app.count(`${GRID} >> text:Coder`)).toBe(0);
  await app.waitUntil(() => same(storedPins(app), ["coder", "default", "researcher", "writer"]));
});

test("an empty grid opens a slot for the row dragged up to it, sized exactly as the landing tile", async () => {
  const app = await launch();
  await app.waitFor("id:sidebar-persona-researcher");
  expect(tileIds(app)).toEqual([]);
  expect(listIds(app)).toEqual(["default", "researcher", "writer"]);
  expect(storedPins(app) ?? null).toBe(null);
  expect(app.count("id:sidebar-persona-slot")).toBe(0);

  let handedOff: { width: number; height: number } | undefined;
  const held = await holdOrDrag(app, "id:sidebar-persona-writer", { x: 10, y: -90 });
  if (held) {
    expect(app.count("id:sidebar-persona-slot")).toBe(1);
    const slot = app.layout("id:sidebar-persona-slot")!;
    const face = app.layout("id:sidebar-drag-tile-face")!;
    // The preview is the slot's real box — notably the tile's 42pt height, not a scaled 44pt chip.
    expect(face.width).toBe(slot.width);
    expect(face.height).toBe(slot.height);
    expect(slot.height).toBeGreaterThan(39);
    expect(slot.height).toBeLessThan(45);
    handedOff = { width: face.width, height: face.height };
    await app.drop();
    // A committed drop retires the receiving slot at once: no dashed ghost outlives the release.
    expect(app.count("id:sidebar-persona-slot")).toBe(0);
  }
  await settle(app);
  expect(tileIds(app)).toEqual(["writer"]);
  expect(listIds(app)).toEqual(["default", "researcher"]);
  const tile = app.layout("id:sidebar-persona-writer")!;
  expect(tile.height).toBeGreaterThan(39);
  expect(tile.height).toBeLessThan(45);
  if (handedOff) {
    expect(tile.width).toBe(handedOff.width);
    expect(tile.height).toBe(handedOff.height);
  }
  await app.waitUntil(() => same(storedPins(app), ["writer"]));
});

test("Escape, or a release far from the board, hands a drag back with nothing left behind", async () => {
  const app = await launch({ prefs: { pinnedPersonalAgentIds: ["default", "researcher"] } });
  await app.waitFor("id:sidebar-persona-writer");
  const before = JSON.stringify(prefsOf(app));

  const held = await holdOrDrag(app, "id:sidebar-persona-researcher", { x: -20, y: 70 });
  if (held) {
    expect(app.count("id:sidebar-drop-line")).toBe(0);
    await app.keyboard.press("escape");
    expect(app.count("id:sidebar-drop-line")).toBe(0);
    expect(app.count("id:sidebar-drag-lift")).toBe(0);
    await app.drop();
    await settle(app);
    expect(tileIds(app)).toEqual(["default", "researcher"]);
    expect(listIds(app)).toEqual(["writer"]);
    expect(JSON.stringify(prefsOf(app))).toBe(before);
  }

  // Far below the board there is nowhere to land: the tile springs home.
  await app.drag("id:sidebar-persona-researcher", { x: 0, y: 420 });
  await settle(app);
  expect(tileIds(app)).toEqual(["default", "researcher"]);
  expect(listIds(app)).toEqual(["writer"]);
  expect(app.count("id:sidebar-drag-lift")).toBe(0);
  expect(app.count("id:sidebar-persona-slot")).toBe(0);
  expect(JSON.stringify(prefsOf(app))).toBe(before);
  expect(app.viewStyle("id:sidebar-persona-researcher")?.effectiveOpacity).toBe(1);
});

test("reduced motion lands every move at once", async () => {
  const app = await launch({ prefs: { pinnedPersonalAgentIds: ["default", "researcher"] }, reducedMotion: true });
  await app.waitFor("id:sidebar-persona-writer");

  await app.drag("id:sidebar-persona-researcher", { x: -20, y: 45 });
  await app.wait(50);
  expect(tileIds(app)).toEqual(["default"]);
  expect(listIds(app)).toEqual(["researcher", "writer"]);
  expect(app.viewStyle("id:sidebar-persona-researcher")?.effectiveOpacity).toBe(1);
  expect(app.count("id:sidebar-drag-lift")).toBe(0);

  const row = app.layout("id:sidebar-persona-writer")!;
  const tile = app.layout("id:sidebar-pip")!;
  await app.drag("id:sidebar-persona-writer", { x: 60, y: tile.y + tile.height / 2 - (row.y + row.height / 2) });
  await app.wait(50);
  expect(tileIds(app)).toEqual(["default", "writer"]);
  expect(listIds(app)).toEqual(["researcher"]);
  await app.waitUntil(() => same(storedPins(app), ["default", "writer"]));
});

test("a tile shows unread and running, and its tooltip names it", async () => {
  const app = await launch({
    prefs: { pinnedPersonalAgentIds: ["default", "researcher", "writer"] },
    extra: {
      researcher: { unread: true, unreadCount: 3 },
      writer: { status: "working", unread: true, unreadCount: 2, avatar: personaAvatarFixture.url },
    },
  });
  await app.waitFor("id:sidebar-persona-researcher");
  expect(app.count("id:sidebar-persona-researcher-unread")).toBe(1);
  expect(app.count("id:sidebar-persona-researcher-unread >> text:3")).toBe(1);
  expect(app.accessibility("id:sidebar-persona-researcher-unread")?.label).toBe("3 unread messages");
  expect(app.count("id:sidebar-pip-unread")).toBe(0);

  expect(app.count("id:sidebar-persona-writer-running")).toBe(1);
  expect(app.count("id:sidebar-pip-running")).toBe(0);
  expect(app.count("id:sidebar-persona-researcher-running")).toBe(0);
  expect(app.accessibility("id:sidebar-persona-writer-running")?.label).toBe("Working");

  const tile = app.layout("id:sidebar-persona-writer")!;
  const running = app.layout("id:sidebar-persona-writer-running")!;
  expect(running.x).toBe(tile.x);
  expect(running.y).toBe(tile.y);
  expect(running.width).toBe(tile.width);
  expect(running.height).toBe(tile.height);
  const avatar = app.layout("id:sidebar-persona-writer >> label:Super Agent avatar")!;
  expect(Math.round(avatar.width)).toBe(28);
  expect(Math.round(avatar.height)).toBe(28);
  expect(app.count("id:sidebar-persona-writer-unread")).toBe(1);
  expect(app.count("id:sidebar-persona-writer-unread >> text:2")).toBe(1);
  expect(app.accessibility("id:sidebar-persona-writer-unread")?.label).toBe("2 unread messages");
  expect(app.viewStyle("id:sidebar-persona-writer-unread")?.effectiveOpacity).toBe(1);

  expect(app.accessibility("id:sidebar-persona-researcher")?.label).toBe("Researcher");
  expect(app.accessibility("id:sidebar-persona-writer")?.label).toBe("Writer");

  await app.hover("id:sidebar-persona-researcher");
  await app.wait(800);
  await app.waitFor("text:Researcher · 3 unread messages");
  await app.hover("id:sidebar-persona-writer");
  await app.wait(800);
  await app.waitFor("text:Writer · Working · 2 unread messages");
});

test("an unpinned row stays silent on hover", async () => {
  const app = await launch({ prefs: { pinnedPersonalAgentIds: ["default"] } });
  await app.waitFor("id:sidebar-persona-researcher");
  expect(listIds(app)).toEqual(["researcher", "writer"]);

  await app.hover("id:sidebar-persona-researcher");
  await app.wait(800);
  expect(app.count("text:Researcher, your Super Agent")).toBe(0);
});

test("a modified or middle press opens a tile in a new tab", async () => {
  const app = await launch({ prefs: { pinnedPersonalAgentIds: ["default", "researcher"] } });
  await app.waitFor("id:sidebar-persona-researcher");
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.");
  expect(app.count("id:tab-1")).toBe(0);

  await app.keyboard.down("mod");
  await app.press("id:sidebar-persona-researcher");
  await app.keyboard.up("mod");
  await app.waitFor("text:Hey, I'm Researcher.");
  await app.waitUntil(() => {
    const prefs = JSON.parse(app.storage()["pipi.prefs.v1"] ?? "{}") as { openTabs?: unknown[] };
    return (prefs.openTabs ?? []).length === 2;
  });
  expect(tileIds(app)).toEqual(["default", "researcher"]);
});

test("a tile dragged into the workspace becomes a split, and stays pinned", async () => {
  const app = await launch({ prefs: { pinnedPersonalAgentIds: ["default", "researcher"] } });
  await app.waitFor("id:sidebar-persona-researcher");
  const before = JSON.stringify(prefsOf(app));

  await app.dragAndHold("id:sidebar-persona-researcher", { x: 860, y: 160 });
  await app.waitFor("id:split-drop-right");
  // The board let go of it: no preview, no slot, the tile back in its place.
  expect(app.count("id:sidebar-drag-lift")).toBe(0);
  expect(app.count("id:sidebar-persona-slot")).toBe(0);
  expect(app.count("id:sidebar-drop-line")).toBe(0);
  expect(app.viewStyle("id:sidebar-persona-researcher")?.effectiveOpacity).toBe(1);
  await app.drop();
  await app.waitFor("id:split-pane");
  expect(tileIds(app)).toEqual(["default", "researcher"]);
  expect(JSON.stringify(prefsOf(app))).toBe(before);
});

test("pinning 10+ Super Agents via context menu expands into 4 rows of 3 columns and persists across reload", async () => {
  const nine = ["default", "p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8"];
  const ids = [...nine, "p9", "p10", "p11"];
  const app = await launch({ ids, prefs: { pinnedPersonalAgentIds: nine } });
  await app.waitFor("id:sidebar-persona-p11");
  expect(rowsOf(app, ids)).toEqual([3, 3, 3]);
  expect(listIds(app, ids)).toEqual(["p9", "p10", "p11"]);

  // Pinning a 10th item via the context menu is enabled and adds a 4th row.
  await app.rightClick("id:sidebar-persona-p9");
  const pinItem = (app.menu() ?? []).find((entry) => entry.label === "Pin to Grid");
  expect(pinItem).toBeDefined();
  expect(pinItem?.disabled).not.toBe(true);
  await app.chooseMenuItem("Pin to Grid");
  await app.waitUntil(() => same(tileIds(app, ids), [...nine, "p9"]));
  expect(rowsOf(app, ids)).toEqual([3, 3, 3, 1]);
  expect(listIds(app, ids)).toEqual(["p10", "p11"]);

  // Pinning an 11th and 12th item fills the 4th row (3x4).
  await app.rightClick("id:sidebar-persona-p10");
  await app.chooseMenuItem("Pin to Grid");
  await app.waitUntil(() => same(rowsOf(app, ids), [3, 3, 3, 2]));

  await app.rightClick("id:sidebar-persona-p11");
  await app.chooseMenuItem("Pin to Grid");
  await app.waitUntil(() => same(rowsOf(app, ids), [3, 3, 3, 3]));
  expect(tileIds(app, ids)).toEqual(ids);
  expect(listIds(app, ids)).toEqual([]);
  await app.waitUntil(() => same(storedPins(app), ids));

  // Reload with saved preferences: all 12 pinned tiles come back across 4 rows without truncation at 9.
  const savedPrefs = JSON.parse(app.storage()["pipi.prefs.v1"] ?? "{}") as Record<string, unknown>;
  const reloaded = await launch({ ids, prefs: savedPrefs });
  await reloaded.waitFor("id:sidebar-persona-p11");
  expect(tileIds(reloaded, ids)).toEqual(ids);
  expect(rowsOf(reloaded, ids)).toEqual([3, 3, 3, 3]);
  expect(listIds(reloaded, ids)).toEqual([]);
});

test("dragging 10th and 11th listed Super Agents into the grid pins them beyond 9 and persists", async () => {
  const nine = ["default", "p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8"];
  const ids = [...nine, "p9", "p10"];
  const app = await launch({ ids, prefs: { pinnedPersonalAgentIds: nine }, reducedMotion: true });
  await app.waitFor("id:sidebar-persona-p10");
  expect(rowsOf(app, ids)).toEqual([3, 3, 3]);
  expect(listIds(app, ids)).toEqual(["p9", "p10"]);

  // Drag the 10th Super Agent up onto the first tile slot.
  const row9 = app.layout("id:sidebar-persona-p9")!;
  const first = app.layout("id:sidebar-pip")!;
  await app.drag("id:sidebar-persona-p9", {
    x: first.x + first.width / 2 - (row9.x + row9.width / 2),
    y: first.y + first.height / 2 - (row9.y + row9.height / 2),
  });
  await app.wait(50);
  expect(tileIds(app, ids)).toEqual(["p9", ...nine]);
  expect(rowsOf(app, ids)).toEqual([3, 3, 3, 1]);
  expect(listIds(app, ids)).toEqual(["p10"]);
  await app.waitUntil(() => same(storedPins(app), ["p9", ...nine]));

  // Drag the 11th Super Agent up onto the grid as well.
  const row10 = app.layout("id:sidebar-persona-p10")!;
  const tail = app.layout("id:sidebar-persona-p8")!;
  await app.drag("id:sidebar-persona-p10", {
    x: tail.x + tail.width / 2 - (row10.x + row10.width / 2),
    y: tail.y + tail.height / 2 - (row10.y + row10.height / 2),
  });
  await app.wait(50);
  expect(rowsOf(app, ids)).toEqual([3, 3, 3, 2]);
  expect(listIds(app, ids)).toEqual([]);
  expect(tileIds(app, ids).length).toBe(11);
  await app.waitUntil(() => (storedPins(app)?.length ?? 0) === 11);
});
