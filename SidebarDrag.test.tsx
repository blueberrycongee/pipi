import { afterAll, expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { removeTempDirs, tempDir } from "./tests/temp-tree";
import { cleanup, mount } from "nsh";
import type { GestureResponderEvent, MouseEvent, ScrollRef, ViewRef } from "nsh";
import {
  _createDropRowTouchHandlers,
  _registerTestDropRow,
  _sidebarDragDebug,
  _sidebarDragRowStates,
  armMouseDrag,
  cancelSidebarDrag,
  configureSidebarDrag,
  DropRow,
  endMouseDrag,
  finishDrag,
  notifySidebarPointerMove,
  notifySidebarPointerUp,
  registerDropList,
  registerSidebarDragScroll,
  rowDrag,
  sidebarDragMove,
  zoneDragTouches,
} from "./views/sidebar-drag";
import { cancelSplitDrag, setWorkspaceBounds, splitDrag } from "./store/split";

afterAll(removeTempDirs);

// Drag-to-reorder in the sidebar: a held row dragged past a few points follows
// the pointer while the rows it passes make room, and its release writes the
// order to prefs — workspaces as the new folder order, Recent's and each
// folder's sessions as ranks over their natural standing. A press that never
// travels stays a press.

const launch = (scenario: string, prefs: Record<string, unknown> = {}) =>
  open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: { "harness.scenario": scenario, "pipi.prefs.v1": JSON.stringify(prefs) },
  });

/** 最近's session rows, top to bottom: the known titles in the order they appear. */
const recentOrder = (app: App, titles: string[]) => {
  const texts = app.texts();
  const rows = texts.slice(texts.indexOf("Recent") + 1);
  return titles.filter((title) => rows.includes(title)).sort((a, b) => rows.indexOf(a) - rows.indexOf(b));
};

/** `dragAndHold` where the target has it, the whole drag where it does not; `false` says the drag already ended. */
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
  loaded: true,
  depth: 0,
  createdAt,
  lastActive: createdAt,
});

const personaSeeds = () => {
  const now = Date.now();
  return JSON.stringify([
    personaSeed("default", "Pip", now - 80_000),
    personaSeed("researcher", "Researcher", now - 70_000),
    personaSeed("writer", "Writer", now - 60_000),
  ]);
};

// The Super Agents here are all listed: none on the grid (`PersonaGrid.test.tsx` has the tiles).
const launchPersonas = (prefs: Record<string, unknown> = {}, reducedMotion = false) =>
  open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion,
    clock: {},
    storage: {
      "harness.scenario": "welcome",
      "harness.daemonSessions": personaSeeds(),
      "pipi.prefs.v1": JSON.stringify({ pinnedPersonalAgentIds: [], ...prefs }),
    },
  });

/** The listed personal-agent rows, top to bottom: the known titles in the order they appear. */
const personaRowOrder = (app: App, titles = ["Pip", "Researcher", "Writer", "Nova"]) => {
  const texts = app.texts();
  const rows = texts.slice(texts.indexOf("Super Agents") + 1, texts.indexOf("Workspaces"));
  return titles.filter((title) => rows.includes(title)).sort((a, b) => rows.indexOf(a) - rows.indexOf(b));
};

const storedPersonaOrder = (app: App) => (JSON.parse(app.storage()["pipi.prefs.v1"] ?? "{}") as { personaOrder?: string[] }).personaOrder;

test("dragging personal agents reorders the listed rows and persists; a tap still opens one", async () => {
  const app = await launchPersonas();
  await app.waitFor("id:sidebar-persona-researcher");
  expect(personaRowOrder(app)).toEqual(["Pip", "Researcher", "Writer"]);

  // A wiggle that never travels stays a wiggle: nothing moves.
  await app.drag("id:sidebar-pip", { x: 3, y: 3 });
  expect(personaRowOrder(app)).toEqual(["Pip", "Researcher", "Writer"]);
  expect(app.count("id:sidebar-drop-line")).toBe(0);

  // Pip is not locked to the top: dragged to the bottom, the custom personas lead.
  const held = await holdOrDrag(app, "id:sidebar-personas >> text:Pip", { x: 30, y: 80 });
  if (held) {
    expect(app.count("id:sidebar-drag-lift")).toBe(1);
    expect(app.count("id:sidebar-drop-line")).toBe(0);
    await app.drop();
  }
  await app.wait(100);
  expect(personaRowOrder(app)).toEqual(["Researcher", "Writer", "Pip"]);
  await app.waitUntil(() => JSON.stringify(storedPersonaOrder(app)) === JSON.stringify(["researcher", "writer", "default"]));

  // A plain press after the drag still opens the row rather than dragging it.
  await app.press("id:sidebar-personas >> text:Researcher");
  await app.waitFor("text:Hey, I'm Researcher.");
  expect(personaRowOrder(app)).toEqual(["Researcher", "Writer", "Pip"]);

  // A platform-modified press keeps its strip meaning: the personal agent opens in a new tab.
  // Native targets cannot hold a modifier synthetically yet; headless covers this path.
  let modDown = false;
  try {
    await app.keyboard.down("mod");
    modDown = true;
    await app.press("id:sidebar-personas >> text:Writer");
    await app.keyboard.up("mod");
    modDown = false;
    await app.waitFor("text:Hey, I'm Writer.");
    await app.waitUntil(() => {
      const openTabs = (JSON.parse(app.storage()["pipi.prefs.v1"] ?? "{}") as { openTabs?: unknown[] }).openTabs ?? [];
      return openTabs.length === 2;
    });
    expect(personaRowOrder(app)).toEqual(["Researcher", "Writer", "Pip"]);
  } catch (error) {
    if (modDown) await app.keyboard.up("mod").catch(() => undefined);
    if (!String(error).includes("unsupported here")) throw error;
  }
});

test("reduced motion keeps personal-agent reordering immediate and exact", async () => {
  const app = await launchPersonas({}, true);
  await app.waitFor("id:sidebar-persona-researcher");
  expect(personaRowOrder(app)).toEqual(["Pip", "Researcher", "Writer"]);

  await app.drag("id:sidebar-personas >> text:Pip", { x: 30, y: 80 });
  await app.wait(50);
  expect(personaRowOrder(app)).toEqual(["Researcher", "Writer", "Pip"]);
  await app.waitUntil(() => JSON.stringify(storedPersonaOrder(app)) === JSON.stringify(["researcher", "writer", "default"]));
});

test("Escape hands a personal-agent drag back where it started", async () => {
  const app = await launchPersonas();
  await app.waitFor("id:sidebar-persona-researcher");
  expect(personaRowOrder(app)).toEqual(["Pip", "Researcher", "Writer"]);

  const held = await holdOrDrag(app, "id:sidebar-personas >> text:Pip", { x: 30, y: 80 }, false);
  if (!held) return;
  expect(app.count("id:sidebar-drop-line")).toBe(0);
  await app.keyboard.press("escape");
  expect(app.count("id:sidebar-drop-line")).toBe(0);
  expect(app.count("id:sidebar-drag-lift")).toBe(0);
  await app.drop();
  await app.wait(200);
  expect(personaRowOrder(app)).toEqual(["Pip", "Researcher", "Writer"]);
  expect(storedPersonaOrder(app) ?? []).toEqual([]);
});

test("a new personal agent appends after the saved order, and the next drop prunes retired ids", async () => {
  const app = await launchPersonas({ personaOrder: ["writer", "retired", "default", "researcher"] });
  await app.waitFor("id:sidebar-persona-researcher");
  expect(personaRowOrder(app)).toEqual(["Writer", "Pip", "Researcher"]);

  await app.press("id:sidebar-create");
  await app.waitFor("id:create-menu-agent");
  await app.press("id:create-menu-agent");
  await app.waitFor("id:persona-create-form");
  await app.type("id:persona-name-input", "Nova");
  await app.press("id:create-submit");
  await app.waitFor("id:sidebar-persona-nova");
  expect(personaRowOrder(app)).toEqual(["Writer", "Pip", "Researcher", "Nova"]);

  await app.drag("id:sidebar-personas >> text:Nova", { x: 30, y: -40 });
  await app.wait(100);
  expect(personaRowOrder(app)).toEqual(["Writer", "Pip", "Nova", "Researcher"]);
  await app.waitUntil(() => JSON.stringify(storedPersonaOrder(app)) === JSON.stringify(["writer", "default", "nova", "researcher"]));
});


test("a row that began as the only personal agent becomes draggable when a second arrives", async () => {
  const app = await launch("welcome", { pinnedPersonalAgentIds: [] });
  await app.waitFor("id:sidebar-pip");
  expect(app.count("text:Super Agents")).toBe(1);

  await app.press("id:sidebar-create");
  await app.waitFor("id:create-menu-agent");
  await app.press("id:create-menu-agent");
  await app.waitFor("id:persona-create-form");
  await app.type("id:persona-name-input", "Nova");
  await app.press("id:create-submit");
  await app.waitFor("id:sidebar-persona-nova");
  expect(app.count("text:Super Agents")).toBe(1);
  expect(personaRowOrder(app)).toEqual(["Pip", "Nova"]);

  const held = await holdOrDrag(app, "id:sidebar-personas >> text:Pip", { x: 30, y: 40 });
  if (held) {
    expect(app.count("id:sidebar-drag-lift")).toBe(1);
    expect(app.count("id:sidebar-drop-line")).toBe(0);
    await app.drop();
  }
  await app.wait(100);
  expect(personaRowOrder(app)).toEqual(["Nova", "Pip"]);
  await app.waitUntil(() => JSON.stringify(storedPersonaOrder(app)) === JSON.stringify(["nova", "default"]));
});

test("a single personal agent has nowhere to go, and the fixed section add button stays undisturbed", async () => {
  const app = await launch("welcome", { pinnedPersonalAgentIds: [] });
  await app.waitFor("id:sidebar-pip");
  expect(app.count("text:Super Agents")).toBe(1);
  expect(app.count("id:sidebar-create")).toBe(1);
  expect(app.viewStyle("id:sidebar-create")?.effectiveOpacity).toBe(1);
  await app.hover("id:sidebar-pip");
  expect(app.viewStyle("id:sidebar-create")?.effectiveOpacity).toBe(1);

  await app.drag("id:sidebar-pip", { x: 30, y: 50 });
  expect(app.count("id:sidebar-drag-lift")).toBe(0);
  expect(app.count("id:sidebar-drop-line")).toBe(0);
  expect(storedPersonaOrder(app) ?? []).toEqual([]);
  expect(app.count("id:sidebar-create")).toBe(1);

  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.");
  expect(app.count("id:sidebar-create")).toBe(1);
});

test("dragging a recent row reorders Recent; a tap still opens the session", async () => {
  const app = await launch("welcome");
  await app.waitFor("text:What are we building?");
  const titles = [
    "Look around and tell me what this project is",
    "Refactor the transcript reducer",
    "Why does the build fail on Linux?",
    "Release notes for 0.1",
  ];
  expect(recentOrder(app, titles)).toEqual(titles);

  // A wiggle that never travels stays a wiggle: nothing moves.
  await app.drag("id:sidebar-recents >> text:Look around and tell me what this project is", { x: 3, y: 3 });
  expect(recentOrder(app, titles)).toEqual(titles);
  expect(app.count("id:sidebar-drop-line")).toBe(0);

  // Held mid-drag, the row lifts above the list and the rows it passes make
  // room where it would land.
  const held = await holdOrDrag(app, "id:sidebar-recents >> text:Look around and tell me what this project is", { x: 30, y: 40 });
  if (held) {
    expect(app.count("id:sidebar-drag-lift")).toBe(1);
    expect(app.count("id:sidebar-drop-line")).toBe(0);
    await app.drop();
  }
  expect(app.count("id:sidebar-drag-lift")).toBe(0);
  expect(recentOrder(app, titles)).toEqual([
    "Refactor the transcript reducer",
    "Look around and tell me what this project is",
    "Why does the build fail on Linux?",
    "Release notes for 0.1",
  ]);

  // The order holds once the drop settles, and a plain press still opens the row.
  await app.wait(100);
  expect(recentOrder(app, titles)[0]).toBe("Refactor the transcript reducer");
  await app.press("id:sidebar-recents >> text:Refactor the transcript reducer");
  await app.waitUntil(() => app.texts().includes("Here is the plan."));
});

test("a rapid second drag normalizes the first row instead of leaving it afloat", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: {
      "harness.scenario": "welcome",
      "harness.trace": "0:5000",
      "harness.traceFilter": "^sidebar-drag:recents:",
    },
  });
  await app.waitFor("text:What are we building?");
  const first = "id:sidebar-recents >> text:Look around and tell me what this project is";
  const second = "id:sidebar-recents >> text:Refactor the transcript reducer";

  const firstHeld = await holdOrDrag(app, first, { x: 30, y: 40 }, false);
  if (!firstHeld) return;
  await app.waitFor("id:sidebar-drag-lift");
  const secondHeld = await holdOrDrag(app, second, { x: 30, y: 40 }, false);
  if (!secondHeld) {
    await app.drop();
    return;
  }
  await app.waitFor("id:sidebar-drag-lift");
  await app.drop();

  await app.waitUntil(() => Boolean(app.storage()["harness.traceOut"]), { timeout: 10000 });
  const samples = JSON.parse(app.storage()["harness.traceOut"]) as { t: number; id: string; v: Record<string, number> }[];
  const firstSamples = samples.filter((sample) => sample.id === "sidebar-drag:recents:/sessions/one.jsonl" && sample.v.dragY !== undefined);
  expect(firstSamples.length).toBeGreaterThan(0);
  expect(firstSamples.at(-1)?.v.dragY).toBe(0);
  expect(firstSamples.at(-1)?.v.lift).toBe(0);
});

test("hiding the sidebar cancels a drag in flight, and the next drag still works", async () => {
  const app = await launch("welcome");
  await app.waitFor("text:What are we building?");
  const titles = [
    "Look around and tell me what this project is",
    "Refactor the transcript reducer",
    "Why does the build fail on Linux?",
    "Release notes for 0.1",
  ];
  const first = "id:sidebar-recents >> text:Look around and tell me what this project is";
  expect(recentOrder(app, titles)).toEqual(titles);

  const held = await holdOrDrag(app, first, { x: 30, y: 40 }, false);
  if (!held) return;
  expect(app.count("id:sidebar-drag-lift")).toBe(1);

  await app.keyboard.press("mod+b");
  expect(app.count("id:sidebar-drag-lift")).toBe(0);
  await app.drop();
  await app.waitUntil(() => app.count("id:sidebar-recents") === 0);

  await app.keyboard.press("mod+b");
  await app.waitFor("id:sidebar-recents");
  expect(recentOrder(app, titles)).toEqual(titles);
  expect(app.count("id:sidebar-drag-lift")).toBe(0);

  await app.drag(first, { x: 30, y: 40 });
  await app.wait(100);
  expect(recentOrder(app, titles)).toEqual([
    "Refactor the transcript reducer",
    "Look around and tell me what this project is",
    "Why does the build fail on Linux?",
    "Release notes for 0.1",
  ]);
});

test("a held press lifts without moving, and a drop in place leaves the order", async () => {
  const app = await launch("welcome");
  await app.waitFor("text:What are we building?");
  const titles = [
    "Look around and tell me what this project is",
    "Refactor the transcript reducer",
    "Why does the build fail on Linux?",
    "Release notes for 0.1",
  ];

  // The finger rests: past the hold the row is lifted, and a 10pt move that
  // does not cross the next row's middle leaves the order as it was.
  const held = await holdOrDrag(app, "id:sidebar-recents >> text:Look around and tell me what this project is", { x: 10, y: 10 });
  if (held) {
    await app.wait(120);
    expect(app.count("id:sidebar-drag-lift")).toBe(1);
    expect(app.count("id:sidebar-drop-line")).toBe(0);
    await app.drop();
    await app.wait(200);
  }
  expect(recentOrder(app, titles)).toEqual(titles);
});

test("Escape hands a drag back where it started", async () => {
  const app = await launch("welcome");
  await app.waitFor("text:What are we building?");
  const titles = [
    "Look around and tell me what this project is",
    "Refactor the transcript reducer",
    "Why does the build fail on Linux?",
    "Release notes for 0.1",
  ];

  const held = await holdOrDrag(app, "id:sidebar-recents >> text:Look around and tell me what this project is", { x: 30, y: 40 }, false);
  if (!held) return;
  expect(app.count("id:sidebar-drop-line")).toBe(0);
  await app.keyboard.press("escape");
  expect(app.count("id:sidebar-drop-line")).toBe(0);
  expect(app.count("id:sidebar-drag-lift")).toBe(0);
  await app.drop();
  await app.wait(200);
  expect(recentOrder(app, titles)).toEqual(titles);
});

test("dragging a project row reorders the workspaces", async () => {
  const app = await launch("multi");
  await app.waitFor("text:What are we building?");
  const names = ["pipi", "nsh", "pi-docs"];
  /** The project rows' names, top to bottom. */
  const order = () => {
    const texts = app.texts();
    const rows = texts.slice(texts.indexOf("Workspaces") + 1, texts.indexOf("Recent"));
    return names.filter((name) => rows.includes(name)).sort((a, b) => rows.indexOf(a) - rows.indexOf(b));
  };
  expect(order()).toEqual(names);

  // Fold the folders so the rows sit next to each other for the drag.
  await app.press("label:Collapse pipi");
  await app.press("label:Collapse nsh");

  await app.drag("id:sidebar-workspaces >> text:nsh", { x: 30, y: -40 });
  expect(order()).toEqual(["nsh", "pipi", "pi-docs"]);
});

test("dragging inside the folded workspace prefix keeps the hidden suffix in order", async () => {
  const paths = Array.from({ length: 8 }, (_, i) => `/Users/pip/code/ws-${i + 1}`);
  const names = paths.map((path) => path.split("/").pop()!);
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: {
      "harness.scenario": "welcome",
      "pipi.prefs.v1": JSON.stringify({
        workspaces: paths,
        activeWorkspace: paths[0],
        collapsedWorkspaces: paths,
        sidebarOpen: true,
      }),
    },
  });
  await app.waitFor("text:What are we building?");
  const order = () => {
    const texts = app.texts();
    const rows = texts.slice(texts.indexOf("Workspaces") + 1, texts.indexOf("Recent"));
    return names.filter((name) => rows.includes(name)).sort((a, b) => rows.indexOf(a) - rows.indexOf(b));
  };
  expect(order()).toEqual(names.slice(0, 6));

  await app.drag("id:sidebar-workspaces >> text:ws-2", { x: 30, y: -40 });
  const reorderedNames = [names[1], names[0], ...names.slice(2)];
  const reorderedPaths = [paths[1], paths[0], ...paths.slice(2)];
  expect(order()).toEqual(reorderedNames.slice(0, 6));
  await app.waitUntil(() => JSON.stringify(JSON.parse(app.storage()["pipi.prefs.v1"] ?? "{}").workspaces) === JSON.stringify(reorderedPaths));
});

test("dragging a session reorders its folder's sessions only", async () => {
  const app = await launch("multi");
  await app.waitFor("text:What are we building?");
  const sessions = [
    "Look around and tell me what this project is",
    "Refactor the transcript reducer",
    "Why does the build fail on Linux?",
    "Release notes for 0.1",
  ];
  /** pipi's session rows in the workspaces group, top to bottom. */
  const folder = () => {
    const texts = app.texts();
    const rows = texts.slice(texts.indexOf("pipi") + 1, texts.indexOf("nsh"));
    return sessions.filter((title) => rows.includes(title)).sort((a, b) => rows.indexOf(a) - rows.indexOf(b));
  };
  expect(folder()).toEqual(sessions);

  // Up past the row above's middle.
  await app.drag("id:sidebar-workspaces >> text:Why does the build fail on Linux?", { x: 30, y: -40 });
  expect(folder()).toEqual([
    "Look around and tell me what this project is",
    "Why does the build fail on Linux?",
    "Refactor the transcript reducer",
    "Release notes for 0.1",
  ]);
});

test("a document stands in Documents, drags as one of them, and opens from there", async () => {
  const dir = tempDir("pipi-sidebardrag");
  const alpha = `${dir}/docs/alpha.md`;
  const bravo = `${dir}/docs/bravo.md`;
  const charlie = `${dir}/docs/charlie.md`;
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: {
      "harness.scenario": "welcome",
      "harness.dataDir": dir,
      "harness.files": JSON.stringify({
        [alpha]: "# Alpha brief\n\nWhat ships first.\n",
        [bravo]: "# Bravo brief\n\nWhat ships second.\n",
        [charlie]: "# Charlie brief\n\nWhat ships third.\n",
      }),
      "pipi.prefs.v1": JSON.stringify({
        docRanks: { [charlie]: 3000, [bravo]: 2000, [alpha]: 1000 },
      }),
    },
  });
  await app.waitFor("text:What are we building?");
  // Tall enough that Documents' last row clears the list's foot: a drag there would edge-scroll.
  await app.setViewport(1180, 860);
  await app.waitFor("id:sidebar-docs >> text:Charlie brief");
  const titles = ["Charlie brief", "Bravo brief", "Alpha brief"];
  /** The document rows in Documents, top to bottom: the known titles in the order they appear. */
  const docOrder = () =>
    titles
      .filter((title) => app.count(`id:sidebar-docs >> text:${title}`) === 1)
      .sort((a, b) => app.layout(`id:sidebar-docs >> text:${a}`)!.y - app.layout(`id:sidebar-docs >> text:${b}`)!.y);
  /** The document titles inside Recent — documents have their own group now. */
  const docsInRecent = () => titles.filter((title) => app.count(`id:sidebar-recents >> text:${title}`) > 0);
  expect(docOrder()).toEqual(titles);
  expect(docsInRecent()).toEqual([]);

  const held = await holdOrDrag(app, "id:sidebar-docs >> text:Charlie brief", { x: 30, y: 40 });
  if (held) {
    expect(app.count("id:sidebar-drag-lift")).toBe(1);
    expect(app.count("id:sidebar-drop-line")).toBe(0);
    await app.drop();
  }
  await app.wait(100);
  expect(docOrder()).toEqual(["Bravo brief", "Charlie brief", "Alpha brief"]);

  await app.drag("id:sidebar-docs >> text:Alpha brief", { x: 30, y: -60 });
  expect(docOrder()).toEqual(["Alpha brief", "Bravo brief", "Charlie brief"]);

  // A press that never travels still looks at the document.
  await app.press("id:sidebar-docs >> text:Alpha brief");
  await app.waitFor("id:doc-editor");
});

test("reordering a recent row into index 0 preserves DropRow identity and settles with zero shift overlap", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: {
      "harness.scenario": "welcome",
      "harness.trace": "0:8000",
      "harness.traceFilter": "^sidebar-drag:recents:",
    },
  });
  await app.waitFor("text:What are we building?");
  // Open a saved session so the draft row disappears and row 1 (`one.jsonl`) is truly index 0 (`topPad: 6`).
  await app.press("id:sidebar-recents >> text:Release notes for 0.1");
  await app.waitFor("text:Here is the plan.");
  const titles = [
    "Look around and tell me what this project is",
    "Refactor the transcript reducer",
    "Why does the build fail on Linux?",
    "Release notes for 0.1",
  ];
  expect(recentOrder(app, titles)).toEqual(titles);

  // Let the 50ms metrics snapshot settle before dragging.
  await app.wait(100);
  const metricsBefore = JSON.parse(app.storage()["harness.sidebarMetrics"] ?? "{}") as {
    createdCells: number;
    rowBodyMounts: number;
  };

  // Drag row 2 (index 1, topPad 0) above row 1 (index 0, topPad 6) and release.
  const row2 = "id:sidebar-recents >> text:Refactor the transcript reducer";
  const held = await holdOrDrag(app, row2, { x: 20, y: -40 });
  if (held) {
    expect(app.count("id:sidebar-drag-lift")).toBe(1);
    await app.drop();
  }
  expect(recentOrder(app, titles)).toEqual([
    "Refactor the transcript reducer",
    "Look around and tell me what this project is",
    "Why does the build fail on Linux?",
    "Release notes for 0.1",
  ]);

  await app.wait(1200);
  const metricsAfterUp = JSON.parse(app.storage()["harness.sidebarMetrics"] ?? "{}") as {
    createdCells: number;
    rowBodyMounts: number;
  };
  // Neither row A (`topPad: 6 -> 0`) nor row B (`topPad: 0 -> 6`) may remount its body/DropRow.
  expect(metricsAfterUp.createdCells).toBe(metricsBefore.createdCells);
  expect(metricsAfterUp.rowBodyMounts).toBe(metricsBefore.rowBodyMounts);

  // Check geometric separation: Row 1, Row 2, Row 3 are strictly ordered with zero blank gap and zero overlap.
  const y1 = app.layout("id:sidebar-recents >> text:Refactor the transcript reducer")!.y;
  const y2 = app.layout("id:sidebar-recents >> text:Look around and tell me what this project is")!.y;
  const y3 = app.layout("id:sidebar-recents >> text:Why does the build fail on Linux?")!.y;
  expect(y2 - y1).toBeGreaterThan(20);
  expect(y3 - y2).toBeGreaterThan(20);

  // Reverse drag: drag index 0 back down past index 1 — still zero remounts and clean settle.
  await app.drag("id:sidebar-recents >> text:Refactor the transcript reducer", { x: 20, y: 40 });
  expect(recentOrder(app, titles)).toEqual(titles);
  await app.wait(1200);
  const metricsAfterDown = JSON.parse(app.storage()["harness.sidebarMetrics"] ?? "{}") as {
    createdCells: number;
    rowBodyMounts: number;
  };
  expect(metricsAfterDown.createdCells).toBe(metricsBefore.createdCells);
  expect(metricsAfterDown.rowBodyMounts).toBe(metricsBefore.rowBodyMounts);

  await app.waitUntil(() => Boolean(app.storage()["harness.traceOut"]), { timeout: 10000 });
  const samples = JSON.parse(app.storage()["harness.traceOut"]) as { t: number; id: string; v: Record<string, number> }[];
  const rowOne = samples.filter((s) => s.id === "sidebar-drag:recents:/sessions/one.jsonl" && s.v.shift !== undefined);
  const rowTwo = samples.filter((s) => s.id === "sidebar-drag:recents:/sessions/two.jsonl" && s.v.dragY !== undefined);
  expect(rowOne.length).toBeGreaterThan(0);
  expect(rowTwo.length).toBeGreaterThan(0);

  // Displaced row settles cleanly at 0 (never poisoned at +28/-28), moved row lands at dragY=0, lift=0.
  expect(Math.abs(rowOne.at(-1)!.v.shift)).toBeLessThan(0.5);
  expect(Math.abs(rowTwo.at(-1)!.v.shift)).toBeLessThan(0.5);
  expect(Math.abs(rowTwo.at(-1)!.v.dragY)).toBeLessThan(0.5);
  expect(Math.abs(rowTwo.at(-1)!.v.lift)).toBeLessThan(0.01);
});

test("reordering into index 0 in Workspaces and Documents keeps DropRow mounted with zero shift poisoning", async () => {
  const dir = tempDir("pipi-sidebardrag-idx0");
  const alpha = `${dir}/docs/alpha.md`;
  const bravo = `${dir}/docs/bravo.md`;
  const charlie = `${dir}/docs/charlie.md`;
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 860,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: {
      "harness.scenario": "multi",
      "harness.dataDir": dir,
      "harness.files": JSON.stringify({
        [alpha]: "# Alpha brief\n\nFirst.\n",
        [bravo]: "# Bravo brief\n\nSecond.\n",
        [charlie]: "# Charlie brief\n\nThird.\n",
      }),
      "harness.trace": "0:3500",
      "harness.traceFilter": "^sidebar-drag:(workspaces|docs):",
      "pipi.prefs.v1": JSON.stringify({
        collapsedWorkspaces: ["/Users/pip/code/pipi", "/Users/pip/code/nsh", "/Users/pip/code/pi-docs"],
        docRanks: { [charlie]: 3000, [bravo]: 2000, [alpha]: 1000 },
      }),
    },
  });
  await app.waitFor("id:sidebar-docs >> text:Charlie brief");
  await app.press("label:Collapse pipi");
  await app.press("label:Collapse nsh");
  await app.wait(100);
  const metricsBefore = JSON.parse(app.storage()["harness.sidebarMetrics"] ?? "{}") as { rowBodyMounts: number };

  // Reorder Workspaces index 1 ("nsh") -> index 0 ("pipi").
  await app.drag("id:sidebar-workspaces >> text:nsh", { x: 20, y: -40 });
  // Reorder Docs index 1 ("Bravo brief") -> index 0 ("Charlie brief").
  await app.drag("id:sidebar-docs >> text:Bravo brief", { x: 20, y: -40 });
  await app.wait(150);

  const metricsAfter = JSON.parse(app.storage()["harness.sidebarMetrics"] ?? "{}") as { rowBodyMounts: number };
  expect(metricsAfter.rowBodyMounts).toBe(metricsBefore.rowBodyMounts);

  await app.waitUntil(() => Boolean(app.storage()["harness.traceOut"]), { timeout: 10000 });
  const samples = JSON.parse(app.storage()["harness.traceOut"]) as { t: number; id: string; v: Record<string, number> }[];
  const displacedWs = samples.filter((s) => s.id === "sidebar-drag:workspaces:/Users/pip/code/pipi" && s.v.shift !== undefined);
  const displacedDoc = samples.filter((s) => s.id === `sidebar-drag:docs:${charlie}` && s.v.shift !== undefined);
  expect(displacedWs.length).toBeGreaterThan(0);
  expect(displacedDoc.length).toBeGreaterThan(0);
  expect(Math.abs(displacedWs.at(-1)!.v.shift)).toBeLessThan(0.5);
  expect(Math.abs(displacedDoc.at(-1)!.v.shift)).toBeLessThan(0.5);
});

const fakeMeasureRef = (top: number, height: number): ViewRef =>
  ({
    measure: async () => ({
      pagePosition: { x: 0, y: top },
      bounds: { origin: { x: 0, y: 0 }, size: { width: 220, height } },
    }),
  }) as unknown as ViewRef;

const fakeMouseEvent = (x: number, y: number, pressedButton: "left" | null = "left"): MouseEvent =>
  ({
    pagePosition: { x, y },
    position: { x, y },
    pressedButton,
  }) as unknown as MouseEvent;

const fakeTouchEvent = (x: number, y: number): GestureResponderEvent =>
  ({
    pageX: x,
    pageY: y,
    locationX: x,
    locationY: y,
  }) as unknown as GestureResponderEvent;

const flushAsync = () => new Promise<void>((resolve) => setTimeout(resolve, 25));

test("fast upward flick past DRAG_ESCAPE_MARGIN via onTouchMove or notifySidebarPointerMove cancels instead of committing index 0", async () => {
  const list = "unit-escape";
  let order = ["A", "B", "Audit", "W1C"];
  let writes = 0;
  const frames = [
    { id: "A", top: 200, height: 28 },
    { id: "B", top: 228, height: 28 },
    { id: "Audit", top: 256, height: 28 },
    { id: "W1C", top: 284, height: 28 },
  ];
  const scrollRef = fakeMeasureRef(120, 600) as unknown as ScrollRef;
  registerSidebarDragScroll(scrollRef);
  registerDropList(list, fakeMeasureRef(200, 112));
  configureSidebarDrag({
    orderedIds: () => [...order],
    writeOrder: (_l, _moved, ordered) => {
      writes++;
      order = ordered;
    },
    framesForList: () => frames,
  });

  const unmount = mount(() => (
    <>
      {order.map((id) => (
        <DropRow list={list} id={id} />
      ))}
    </>
  ));

  try {
    // 1) Simulate macOS touch-move fast upward flick out of SidebarTree (above viewport.top - 96 = 24).
    const owner = {};
    const touch = _createDropRowTouchHandlers({
      list: () => list,
      id: () => "B",
      owner,
      isPanActive: () => false,
    });
    armMouseDrag({ list, id: "B" }, 242, 40);
    touch.onTouchStart(fakeTouchEvent(40, 242));
    // Move past arm distance to lift B and move over A's midpoint (pageY = 200 + 120 - 0 -> contentY = 205 < 214).
    sidebarDragMove(fakeMouseEvent(40, 325));
    await flushAsync();
    expect(rowDrag()?.id).toBe("B");
    touch.onTouchMove(fakeTouchEvent(40, 325));
    expect(_sidebarDragDebug().target).toEqual({ list, before: "A" });

    // Flick far above SidebarTree (`pageY = 120 - 120 = 0 < 24`) via `onTouchMove` ONLY (no `sidebarDragMove`).
    touch.onTouchMove(fakeTouchEvent(40, 0));
    expect(rowDrag()).toBeNull();
    touch.onTouchEnd();
    await flushAsync();

    expect(writes).toBe(0);
    expect(order).toEqual(["A", "B", "Audit", "W1C"]);
    expect(_sidebarDragDebug().touchHeld).toBe(false);
    expect(_sidebarDragDebug().viewport).toBeNull();
    expect(Number.isNaN(_sidebarDragDebug().startPointerY)).toBe(true);

    // 2) Same escape via window-level `notifySidebarPointerMove` while pointer is above SidebarTree.
    armMouseDrag({ list, id: "B" }, 242, 40);
    sidebarDragMove(fakeMouseEvent(40, 325));
    await flushAsync();
    expect(rowDrag()?.id).toBe("B");
    // Within escape margin (`120 - 20 = 100 >= 24`): drag stays alive!
    notifySidebarPointerMove(40, 100, true);
    expect(rowDrag()?.id).toBe("B");
    // Past escape margin (`120 - 120 = 0 < 24`): cancels cleanly!
    notifySidebarPointerMove(40, 0, true);
    expect(rowDrag()).toBeNull();
    endMouseDrag();
    await flushAsync();
    expect(writes).toBe(0);
    expect(order).toEqual(["A", "B", "Audit", "W1C"]);
  } finally {
    cancelSidebarDrag();
    unmount();
    registerDropList(list, null);
    registerSidebarDragScroll(null);
  }
});

test("sidebar-drag P1 hygiene: empty homeJobs clears settleState, DropRow unmount clears touchHeld, identity guards protect replacements, and back-to-back drags never read stale geometry", async () => {
  const list = "unit-hygiene";
  let order = ["A", "B", "C"];
  const frames = [
    { id: "A", top: 200, height: 28 },
    { id: "B", top: 228, height: 28 },
    { id: "C", top: 256, height: 28 },
  ];
  registerSidebarDragScroll(fakeMeasureRef(120, 600) as unknown as ScrollRef);
  registerDropList(list, fakeMeasureRef(200, 84));
  configureSidebarDrag({
    orderedIds: () => [...order],
    writeOrder: (_l, _moved, ordered) => {
      order = ordered;
    },
    framesForList: () => frames,
  });

  // 1) `finishDrag(false)` with `homeJobs.length === 0` (no sibling `RowAnim`s mounted) clears `settleState`.
  const unmountOnlyB = mount(() => <DropRow list={list} id="B" />);
  try {
    armMouseDrag({ list, id: "B" }, 348, 40);
    sidebarDragMove(fakeMouseEvent(40, 325));
    await flushAsync();
    expect(rowDrag()?.id).toBe("B");
    expect(_sidebarDragDebug().frames.length).toBe(3);
    finishDrag(false);
    expect(_sidebarDragDebug().settle).toBeNull();
    expect(_sidebarDragDebug().viewport).toBeNull();
    expect(_sidebarDragDebug().bounds).toBeNull();
    expect(Number.isNaN(_sidebarDragDebug().startPointerY)).toBe(true);
  } finally {
    cancelSidebarDrag();
    unmountOnlyB();
  }

  // 2) Identity-guarded `unregisterRowAnim` and `touchHeld` cleanup on unmount.
  const unmountOld = mount(() => <DropRow list={list} id="A" />);
  const unmountNew = mount(() => <DropRow list={list} id="A" />);
  // Unmounting the old DropRow must NOT delete the newer DropRow's registration.
  unmountOld();
  expect(_sidebarDragDebug().rowAnimKeys).toContain(`${list}\nA`);
  unmountNew();
  expect(_sidebarDragDebug().rowAnimKeys).not.toContain(`${list}\nA`);

  // Touch held on a DropRow that unmounts mid-press clears `touchHeld` via cleanup so `endMouseDrag()` is never stranded,
  // and an older row's unmount must NOT clear a newer pressed row's touch ownership.
  const unmountTouchA = mount(() => {
    const owner = {};
    const touch = _createDropRowTouchHandlers({
      list: () => list,
      id: () => "A",
      owner,
      isPanActive: () => false,
    });
    cleanup(touch.dispose);
    touch.onTouchStart(fakeTouchEvent(40, 348));
    return <DropRow list={list} id="A" />;
  });
  expect(_sidebarDragDebug().touchHeld).toBe(true);
  unmountTouchA();
  expect(_sidebarDragDebug().touchHeld).toBe(false);

  const unmountTouch1 = mount(() => {
    const owner = {};
    const touch = _createDropRowTouchHandlers({
      list: () => list,
      id: () => "A",
      owner,
      isPanActive: () => false,
    });
    cleanup(touch.dispose);
    touch.onTouchStart(fakeTouchEvent(40, 348));
    return <DropRow list={list} id="A" />;
  });
  const unmountTouch2 = mount(() => {
    const owner = {};
    const touch = _createDropRowTouchHandlers({
      list: () => list,
      id: () => "B",
      owner,
      isPanActive: () => false,
    });
    cleanup(touch.dispose);
    touch.onTouchStart(fakeTouchEvent(40, 348));
    return <DropRow list={list} id="B" />;
  });
  unmountTouch1();
  expect(_sidebarDragDebug().touchHeld).toBe(true);
  unmountTouch2();
  expect(_sidebarDragDebug().touchHeld).toBe(false);

  // 3) Back-to-back drag while `measure()` is pending must NOT read stale `dragViewport` or `dragStartPointerY`.
  const unmountAll = mount(() => (
    <>
      <DropRow list={list} id="A" />
      <DropRow list={list} id="B" />
      <DropRow list={list} id="C" />
    </>
  ));
  try {
    // Drag 1 populates dragViewport ({ top: 120, bottom: 720 }) and finishes cleanly.
    armMouseDrag({ list, id: "B" }, 348, 40);
    sidebarDragMove(fakeMouseEvent(40, 325));
    await flushAsync();
    expect(_sidebarDragDebug().viewport).toEqual({ top: 120, bottom: 720 });
    finishDrag(false);
    expect(_sidebarDragDebug().viewport).toBeNull();
    expect(Number.isNaN(_sidebarDragDebug().startPointerY)).toBe(true);

    // Drag 2 starts with `measure()` paused in flight; sending a move at `y = 0` while measuring
    // must NOT prematurely cancel drag 2 using drag 1's stale viewport (`top: 120`).
    let releaseMeasure!: () => void;
    const pausedScroll = {
      measure: () =>
        new Promise((resolve) => {
          releaseMeasure = () =>
            resolve({
              pagePosition: { x: 0, y: 120 },
              bounds: { origin: { x: 0, y: 0 }, size: { width: 220, height: 600 } },
            });
        }),
    } as unknown as ScrollRef;
    registerSidebarDragScroll(pausedScroll);

    armMouseDrag({ list, id: "B" }, 348, 40);
    sidebarDragMove(fakeMouseEvent(40, 330));
    expect(rowDrag()?.id).toBe("B");
    expect(_sidebarDragDebug().viewport).toBeNull();
    expect(Number.isNaN(_sidebarDragDebug().startPointerY)).toBe(true);
    // Move to y=0 while measure is pending — would escape against drag 1's stale viewport if not reset!
    sidebarDragMove(fakeMouseEvent(40, 0));
    expect(rowDrag()?.id).toBe("B");
    // Return pointer inside viewport before measure completes so drag 2 stays active cleanly.
    sidebarDragMove(fakeMouseEvent(40, 335));
    releaseMeasure();
    await flushAsync();
    expect(rowDrag()?.id).toBe("B");
    expect(_sidebarDragDebug().viewport).toEqual({ top: 120, bottom: 720 });
    finishDrag(false);
  } finally {
    cancelSidebarDrag();
    unmountAll();
    registerDropList(list, null);
    registerSidebarDragScroll(null);
  }

  // 4) Identity-guarded `finishDrag(true)` rebase: even if a sibling DropRow forcibly remounts
  // inside `writeOrder()`, `finishDrag(true)` must reset the fresh RowAnim's shift to 0 and clear `settleState`.
  let unmountA: (() => void) | null = null;
  let unmountB: (() => void) | null = null;
  let remountedA = false;
  order = ["A", "B", "C"];
  registerSidebarDragScroll(fakeMeasureRef(120, 600) as unknown as ScrollRef);
  registerDropList(list, fakeMeasureRef(200, 84));
  configureSidebarDrag({
    orderedIds: () => [...order],
    writeOrder: (_l, _moved, ordered) => {
      order = ordered;
      // Force sibling A to unmount and remount right inside `finishDrag(true)`'s `batch()`.
      unmountA?.();
      unmountA = mount(() => <DropRow list={list} id="A" />);
      remountedA = true;
    },
    framesForList: () => frames,
  });
  unmountA = mount(() => <DropRow list={list} id="A" />);
  unmountB = mount(() => <DropRow list={list} id="B" />);
  try {
    armMouseDrag({ list, id: "B" }, 348, 40);
    sidebarDragMove(fakeMouseEvent(40, 325));
    await flushAsync();
    expect(_sidebarDragDebug().target).toEqual({ list, before: "A" });
    finishDrag(true);
    expect(remountedA).toBe(true);
    expect(order).toEqual(["B", "A", "C"]);
    await flushAsync();
    // Since the only mounted sibling remounted (no remaining spring jobs), settleState cleared immediately.
    expect(_sidebarDragDebug().settle).toBeNull();
  } finally {
    cancelSidebarDrag();
    unmountA?.();
    unmountB?.();
    registerDropList(list, null);
    registerSidebarDragScroll(null);
  }
});

const waitForSettleIdle = async (timeoutMs = 2000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const dbg = _sidebarDragDebug();
    if (!rowDrag() && dbg.settle === null && dbg.settlingLift === null) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`sidebar drag did not settle within ${timeoutMs}ms: ${JSON.stringify(_sidebarDragDebug())}`);
};

const expectAllRowsAtRest = (list: string) => {
  const states = _sidebarDragRowStates(list);
  expect(states.length).toBeGreaterThan(0);
  for (const row of states) {
    expect(row.lifted).toBe(false);
    expect(row.live).toBe(false);
    expect(row.panActive).toBe(false);
    expect(row.dragY).toBe(0);
    expect(row.shiftTarget).toBe(0);
    expect(row.shiftOffset).toBe(0);
    expect(row.liftTarget).toBe(0);
  }
};

test("mid-drag rowShape cancel and cross-list preemption never leave lifted, shifted, or displaced rows", async () => {
  const listA = "unit-recents-cancel";
  const listB = "unit-docs-preempt";
  let orderA = ["A", "B", "C", "D"];
  let orderB = ["X", "Y"];
  const framesA = [
    { id: "A", top: 200, height: 28 },
    { id: "B", top: 228, height: 28 },
    { id: "C", top: 256, height: 28 },
    { id: "D", top: 284, height: 28 },
  ];
  const framesB = [
    { id: "X", top: 340, height: 28 },
    { id: "Y", top: 368, height: 28 },
  ];
  registerSidebarDragScroll(fakeMeasureRef(120, 600) as unknown as ScrollRef);
  registerDropList(listA, fakeMeasureRef(200, 112));
  registerDropList(listB, fakeMeasureRef(340, 56));
  configureSidebarDrag({
    orderedIds: (list) => (list === listA ? [...orderA] : [...orderB]),
    writeOrder: (list, _moved, ordered) => {
      if (list === listA) orderA = ordered;
      else orderB = ordered;
    },
    framesForList: (list) => (list === listA ? framesA : framesB),
  });

  const unmount = mount(() => (
    <>
      {orderA.map((id) => (
        <DropRow list={listA} id={id} />
      ))}
      {orderB.map((id) => (
        <DropRow list={listB} id={id} />
      ))}
    </>
  ));

  try {
    // 1) Drag B down 2 slots onto D (`dragY > 40`, siblings C & D shifted -28), then cancel mid-drag
    //    as `SidebarTree`'s `rowShape()` effect does (`finishDrag(false)`).
    armMouseDrag({ list: listA, id: "B" }, 348, 40);
    sidebarDragMove(fakeMouseEvent(40, 360));
    await flushAsync();
    sidebarDragMove(fakeMouseEvent(40, 425));
    expect(rowDrag()?.id).toBe("B");
    expect(_sidebarDragDebug().target).toEqual({ list: listA, before: null });
    const midB = _sidebarDragRowStates(listA).find((r) => r.id === "B")!;
    expect(midB.lifted).toBe(true);
    expect(midB.dragY).toBeGreaterThan(40);

    // Background `rowShape()` change cancels the drag.
    finishDrag(false);
    expect(rowDrag()).toBeNull();
    await waitForSettleIdle();
    expectAllRowsAtRest(listA);

    // 2) Cross-list preemption: commit a drag in listA, then immediately start a drag in listB
    //    while listA's `finishLift` is still settling (advancing global `settleGeneration`).
    armMouseDrag({ list: listA, id: "B" }, 348, 40);
    sidebarDragMove(fakeMouseEvent(40, 360));
    await flushAsync();
    sidebarDragMove(fakeMouseEvent(40, 425));
    finishDrag(true);
    expect(orderA).toEqual(["A", "C", "D", "B"]);
    // Immediately start a drag in listB BEFORE listA's drop spring finishes!
    armMouseDrag({ list: listB, id: "X" }, 460, 40);
    sidebarDragMove(fakeMouseEvent(40, 490));
    await flushAsync();
    expect(rowDrag()).toEqual({ list: listB, id: "X" });

    // listA must be completely normalized right away (never stranded lifted with zIndex 30 / shadow).
    expectAllRowsAtRest(listA);

    finishDrag(false);
    await waitForSettleIdle();
    expectAllRowsAtRest(listB);
  } finally {
    cancelSidebarDrag();
    unmount();
    registerDropList(listA, null);
    registerDropList(listB, null);
    registerSidebarDragScroll(null);
  }
});

test("stuck touchHeld, pan takeover mid-drag, and window-level pointer moves never freeze or strand a drag", async () => {
  const list = "unit-pan-release";
  let order = ["A", "B", "C", "D"];
  const frames = [
    { id: "A", top: 200, height: 28 },
    { id: "B", top: 228, height: 28 },
    { id: "C", top: 256, height: 28 },
    { id: "D", top: 284, height: 28 },
  ];
  registerSidebarDragScroll(fakeMeasureRef(120, 600) as unknown as ScrollRef);
  registerDropList(list, fakeMeasureRef(200, 112));
  configureSidebarDrag({
    orderedIds: () => [...order],
    writeOrder: (_l, _moved, ordered) => {
      order = ordered;
    },
    framesForList: () => frames,
  });

  const unmount = mount(() => (
    <>
      {order.map((id) => (
        <DropRow list={list} id={id} />
      ))}
    </>
  ));

  try {
    // 1) Start a drag with macOS `onTouchStart` (`touchHeld === true`), then flip into `dragVia === "pan"`
    //    via `onTouchMove` with `isPanActive() === true`, then keep moving via window-level `notifySidebarPointerMove`
    //    (e.g. pointer drifted horizontally outside `SidebarTree`). Must keep tracking and commit on `notifySidebarPointerUp()`.
    const owner = {};
    const touch = _createDropRowTouchHandlers({
      list: () => list,
      id: () => "B",
      owner,
      isPanActive: () => true,
    });
    armMouseDrag({ list, id: "B" }, 348, 40);
    touch.onTouchStart(fakeTouchEvent(40, 348));
    sidebarDragMove(fakeMouseEvent(40, 360));
    await flushAsync();
    expect(rowDrag()?.id).toBe("B");
    expect(_sidebarDragDebug().touchHeld).toBe(true);

    // Pan activates mid-drag -> `dragVia` switches to `"pan"`.
    touch.onTouchMove(fakeTouchEvent(55, 362));
    expect(_sidebarDragDebug().dragVia).toBe("pan");

    // Subsequent window-level pointer moves (`notifySidebarPointerMove`) must STILL update `dragY` and `target`
    // instead of freezing in place!
    notifySidebarPointerMove(10, 425, true);
    expect(_sidebarDragDebug().target).toEqual({ list, before: null });
    const midB = _sidebarDragRowStates(list).find((r) => r.id === "B")!;
    expect(midB.dragY).toBeGreaterThan(50);

    // Window-level mouse up (`notifySidebarPointerUp`) commits even though `touchHeld` was true and `dragVia === "pan"`
    // (and neither `onPanEnd` nor `onTouchEnd` ever fired!).
    notifySidebarPointerUp();
    expect(rowDrag()).toBeNull();
    expect(_sidebarDragDebug().touchHeld).toBe(false);
    expect(order).toEqual(["A", "C", "D", "B"]);
    await waitForSettleIdle();
    expectAllRowsAtRest(list);

    // 2) Same pan takeover, released off-window so only an unpressed `notifySidebarPointerMove(..., false)` is heard.
    order = ["A", "B", "C", "D"];
    armMouseDrag({ list, id: "B" }, 348, 40);
    touch.onTouchStart(fakeTouchEvent(40, 348));
    sidebarDragMove(fakeMouseEvent(40, 360));
    await flushAsync();
    touch.onTouchMove(fakeTouchEvent(55, 362));
    expect(_sidebarDragDebug().dragVia).toBe("pan");
    sidebarDragMove(fakeMouseEvent(40, 325));
    expect(_sidebarDragDebug().target).toEqual({ list, before: "A" });

    notifySidebarPointerMove(40, 325, false);
    expect(rowDrag()).toBeNull();
    expect(_sidebarDragDebug().touchHeld).toBe(false);
    expect(order).toEqual(["B", "A", "C", "D"]);
    await waitForSettleIdle();
    expectAllRowsAtRest(list);
  } finally {
    cancelSidebarDrag();
    unmount();
    registerDropList(list, null);
    registerSidebarDragScroll(null);
  }
});

test("beginDrag cancelled during async measure clears dragStarting, lands lifted row, and ignores stale measure", async () => {
  const list = "unit-async-cancel";
  let order = ["A", "B", "C"];
  const frames = [
    { id: "A", top: 200, height: 28 },
    { id: "B", top: 228, height: 28 },
    { id: "C", top: 256, height: 28 },
  ];
  let resolveFirstMeasure!: () => void;
  let measureCalls = 0;
  const scrollRef = {
    measure: () => {
      measureCalls++;
      if (measureCalls === 1) {
        return new Promise((resolve) => {
          resolveFirstMeasure = () =>
            resolve({
              pagePosition: { x: 0, y: 120 },
              bounds: { origin: { x: 0, y: 0 }, size: { width: 220, height: 600 } },
            });
        });
      }
      return Promise.resolve({
        pagePosition: { x: 0, y: 120 },
        bounds: { origin: { x: 0, y: 0 }, size: { width: 220, height: 600 } },
      });
    },
  } as unknown as ScrollRef;
  registerSidebarDragScroll(scrollRef);
  registerDropList(list, fakeMeasureRef(200, 84));
  configureSidebarDrag({
    orderedIds: () => [...order],
    writeOrder: (_l, _moved, ordered) => {
      order = ordered;
    },
    framesForList: () => frames,
  });

  const unmount = mount(() => (
    <>
      {order.map((id) => (
        <DropRow list={list} id={id} />
      ))}
    </>
  ));

  try {
    // Trigger drag 1; its `measure()` is paused while `rowDrag()` is already set (`lifted === true`).
    armMouseDrag({ list, id: "B" }, 348, 40);
    sidebarDragMove(fakeMouseEvent(40, 360));
    expect(rowDrag()?.id).toBe("B");
    expect(_sidebarDragDebug().dragStarting).toBe(true);

    // Cancel drag 1 BEFORE its `measure()` resolves.
    finishDrag(false);
    expect(rowDrag()).toBeNull();
    expect(_sidebarDragDebug().dragStarting).toBe(false);

    // Immediately start drag 2 on the SAME row B (must NOT be blocked by drag 1's pending measure!).
    armMouseDrag({ list, id: "B" }, 348, 40);
    sidebarDragMove(fakeMouseEvent(40, 325));
    await flushAsync();
    expect(rowDrag()?.id).toBe("B");
    expect(_sidebarDragDebug().target).toEqual({ list, before: "A" });

    // Now resolve drag 1's stale measure — must NOT clobber drag 2's geometry or target.
    resolveFirstMeasure();
    await flushAsync();
    expect(rowDrag()?.id).toBe("B");
    expect(_sidebarDragDebug().target).toEqual({ list, before: "A" });

    finishDrag(false);
    await waitForSettleIdle();
    expectAllRowsAtRest(list);
  } finally {
    cancelSidebarDrag();
    unmount();
    registerDropList(list, null);
    registerSidebarDragScroll(null);
  }
});

test("logicalFrames vs native measured drift calibrates monotonically without creating a mid-list invisible wall", async () => {
  const list = "unit-calibrate";
  let order = ["R0", "R1", "R2", "R3", "R4", "R5"];
  // Synthetic logical frames (28pt rows starting at 200).
  const logicalFrames = [
    { id: "R0", top: 200, height: 28 },
    { id: "R1", top: 228, height: 28 },
    { id: "R2", top: 256, height: 28 },
    { id: "R3", top: 284, height: 28 },
    { id: "R4", top: 312, height: 28 },
    { id: "R5", top: 340, height: 28 },
  ];
  registerSidebarDragScroll(fakeMeasureRef(120, 600) as unknown as ScrollRef);
  registerDropList(list, fakeMeasureRef(200, 192));
  configureSidebarDrag({
    orderedIds: () => [...order],
    writeOrder: (_l, _moved, ordered) => {
      order = ordered;
    },
    framesForList: () => logicalFrames,
  });

  // Only R1..R3 are mounted in the moving window; R0 (above) and R4..R5 (below) are unmounted.
  // Real native measurements drifted +92..+100pt downward with 32pt row height (pageY = contentTop + 120).
  const unmount = mount(() => (
    <>
      <DropRow list={list} id="R1" />
      <DropRow list={list} id="R2" />
      <DropRow list={list} id="R3" />
    </>
  ));
  _registerTestDropRow(list, "R1", fakeMeasureRef(120 + 320, 32));
  _registerTestDropRow(list, "R2", fakeMeasureRef(120 + 352, 32));
  _registerTestDropRow(list, "R3", fakeMeasureRef(120 + 384, 32));

  try {
    armMouseDrag({ list, id: "R1" }, 120 + 336, 40);
    sidebarDragMove(fakeMouseEvent(40, 120 + 348));
    await flushAsync();
    const dbg = _sidebarDragDebug();
    expect(dbg.frames.length).toBe(6);

    // Every calibrated frame must be strictly monotonic (previously R4=312 < R3=384 caused an invisible wall!).
    for (let i = 1; i < dbg.frames.length; i++) {
      expect(dbg.frames[i].top).toBeGreaterThan(dbg.frames[i - 1].top);
    }
    const r5 = dbg.frames.find((f) => f.id === "R5")!;
    expect(r5.top).toBeGreaterThan(384);
    expect(dbg.bounds!.bottom).toBeGreaterThan(r5.top + r5.height);

    // Drag R1 smoothly past R3 all the way below R5 (previously blocked by uncalibrated bounds.bottom = 374!).
    sidebarDragMove(fakeMouseEvent(40, 120 + r5.top + 20));
    expect(_sidebarDragDebug().target).toEqual({ list, before: null });

    finishDrag(true);
    expect(order).toEqual(["R0", "R2", "R3", "R4", "R5", "R1"]);
    await waitForSettleIdle();
    expectAllRowsAtRest(list);
  } finally {
    cancelSidebarDrag();
    unmount();
    registerDropList(list, null);
    registerSidebarDragScroll(null);
  }
});

test("nested recent-child gap travels with its parent row instead of poisoning sibling shifts and drop delta", async () => {
  const list = "unit-nested-gap";
  let order = ["A", "B", "C", "D"];
  // Root A has 2 nested `recent-child:` rows (56pt) underneath it; B, C, D have none.
  const frames = [
    { id: "A", top: 100, height: 28 },
    { id: "B", top: 184, height: 28 },
    { id: "C", top: 212, height: 28 },
    { id: "D", top: 240, height: 28 },
  ];
  registerSidebarDragScroll(fakeMeasureRef(120, 600) as unknown as ScrollRef);
  registerDropList(list, fakeMeasureRef(100, 168));
  configureSidebarDrag({
    orderedIds: () => [...order],
    writeOrder: (_l, _moved, ordered) => {
      order = ordered;
    },
    framesForList: () => frames,
  });

  const unmount = mount(() => (
    <>
      {order.map((id) => (
        <DropRow list={list} id={id} />
      ))}
    </>
  ));

  try {
    // 1) Drag B above A -> real layout puts B at 100 (delta = -84), A at 128 (shift = +28, NOT +84!), C/D unchanged.
    armMouseDrag({ list, id: "B" }, 120 + 198, 40);
    sidebarDragMove(fakeMouseEvent(40, 120 + 105));
    await flushAsync();
    let dbg = _sidebarDragDebug();
    expect(dbg.target).toEqual({ list, before: "A" });
    expect(dbg.dropTop).toBe(100);
    expect(dbg.shifts).toEqual({ A: 28, C: 0, D: 0 });
    finishDrag(false);
    await waitForSettleIdle();

    // 2) Drag A (with its 56pt children) below B -> real layout puts B at 100 (shift = -84), A at 128 (delta = +28, NOT +84!).
    armMouseDrag({ list, id: "A" }, 120 + 114, 40);
    sidebarDragMove(fakeMouseEvent(40, 120 + 200));
    await flushAsync();
    dbg = _sidebarDragDebug();
    expect(dbg.target).toEqual({ list, before: "C" });
    expect(dbg.dropTop).toBe(128);
    expect(dbg.shifts).toEqual({ B: -84, C: 0, D: 0 });

    finishDrag(true);
    expect(order).toEqual(["B", "A", "C", "D"]);
    await waitForSettleIdle();
    expectAllRowsAtRest(list);
  } finally {
    cancelSidebarDrag();
    unmount();
    registerDropList(list, null);
    registerSidebarDragScroll(null);
  }
});

test("compact drawer layout never hands off armed or active sidebar drags to splitDrag() even over full-window workspaceBounds", async () => {
  const list = "unit-compact-no-split";
  const frames = [
    { id: "S1", top: 100, height: 28 },
    { id: "S2", top: 128, height: 28 },
  ];
  const split = { target: { kind: "chat" as const, ref: "S1", file: "/tmp/s1.jsonl" }, title: "Session 1" };
  // In compactLayout() (< 700pt), workspaceBounds spans the full window underneath the overlay drawer.
  setWorkspaceBounds({ left: 0, top: 0, width: 620, height: 780 });
  registerSidebarDragScroll(fakeMeasureRef(100, 600) as unknown as ScrollRef);
  registerDropList(list, fakeMeasureRef(100, 56));
  configureSidebarDrag({
    orderedIds: () => ["S1", "S2"],
    writeOrder: () => {},
    framesForList: () => frames,
  });

  const touchOwner = {};
  const touch = _createDropRowTouchHandlers({
    list: () => list,
    id: () => "S1",
    owner: touchOwner,
    split: () => split,
    isPanActive: () => false,
  });
  let zoneTouches: ReturnType<typeof zoneDragTouches> | undefined;
  const unmount = mount(() => {
    zoneTouches = zoneDragTouches(() => ({ list: "personas", id: "default", split }));
    return (
      <>
        <DropRow list={list} id="S1" split={() => split} />
        <DropRow list={list} id="S2" />
      </>
    );
  });

  try {
    // 1) Mouse press + slight 2px–8px jitter (sidebarDragMove & notifySidebarPointerMove): splitDrag() stays null.
    armMouseDrag({ list, id: "S1", split }, 214, 120);
    for (const [dx, dy] of [
      [2, 0],
      [4, 2],
      [8, 0],
      [120, 0],
    ]) {
      sidebarDragMove(fakeMouseEvent(120 + dx, 214 + dy));
      expect(splitDrag()).toBeNull();
      notifySidebarPointerMove(120 + dx, 214 + dy, true);
      expect(splitDrag()).toBeNull();
    }
    endMouseDrag();
    expect(splitDrag()).toBeNull();
    expect(rowDrag()).toBeNull();

    // 2) Active vertical reorder drag inside compact drawer: still never hands off to splitDrag().
    armMouseDrag({ list, id: "S1", split }, 214, 120);
    sidebarDragMove(fakeMouseEvent(120, 232));
    await flushAsync();
    expect(rowDrag()?.id).toBe("S1");
    expect(splitDrag()).toBeNull();
    notifySidebarPointerMove(260, 232, true);
    expect(splitDrag()).toBeNull();
    finishDrag(false);
    await waitForSettleIdle();
    expect(splitDrag()).toBeNull();
    expectAllRowsAtRest(list);

    // 3) DropRow touch & zoneDragTouches moves inside compact drawer: splitDrag() stays null.
    touch.onTouchStart({ pageX: 120, pageY: 214 } as unknown as GestureResponderEvent);
    touch.onTouchMove({ pageX: 124, pageY: 214 } as unknown as GestureResponderEvent);
    expect(splitDrag()).toBeNull();
    touch.onTouchMove({ pageX: 260, pageY: 214 } as unknown as GestureResponderEvent);
    expect(splitDrag()).toBeNull();
    touch.onTouchEnd();
    expect(splitDrag()).toBeNull();

    zoneTouches!.onTouchStart({ pageX: 120, pageY: 80 } as unknown as GestureResponderEvent);
    zoneTouches!.onTouchMove({ pageX: 124, pageY: 80 } as unknown as GestureResponderEvent);
    expect(splitDrag()).toBeNull();
    zoneTouches!.onTouchMove({ pageX: 260, pageY: 80 } as unknown as GestureResponderEvent);
    expect(splitDrag()).toBeNull();
    zoneTouches!.onTouchEnd();
    expect(splitDrag()).toBeNull();
  } finally {
    touch.dispose();
    cancelSplitDrag();
    cancelSidebarDrag();
    unmount();
    setWorkspaceBounds(null);
    registerDropList(list, null);
    registerSidebarDragScroll(null);
  }
});

test("wide desktop sidebar requires exceeding DRAG_ARM_DISTANCE before handing off to split drag", async () => {
  const app = await launch("welcome");
  await app.waitFor("text:What are we building?");
  const target = "id:sidebar-recents >> text:Release notes for 0.1";
  await app.waitFor(target);

  // Small 2px–5px jitter (<= DRAG_ARM_DISTANCE = 6) never hijacks a normal click into split drag.
  await app.dragAndHold(target, { x: 4, y: 2 });
  expect(app.count("id:split-drop-overlay")).toBe(0);
  expect(app.count("id:split-pane")).toBe(0);
  await app.drop();
  expect(app.count("id:split-pane")).toBe(0);

  // A normal click right after opens the session cleanly.
  await app.press(target);
  await app.waitFor("label:Release notes for 0.1");
  expect(app.count("id:split-pane")).toBe(0);
});

test("stale duplicate DropRow aliasing and recycling never orphan the live row's dragY or drop commit", async () => {
  const list = "unit-stale-alias";
  let order = ["A", "B", "C", "D"];
  const frames = [
    { id: "A", top: 200, height: 28 },
    { id: "B", top: 228, height: 28 },
    { id: "C", top: 256, height: 28 },
    { id: "D", top: 284, height: 28 },
  ];
  registerSidebarDragScroll(fakeMeasureRef(120, 600) as unknown as ScrollRef);
  registerDropList(list, fakeMeasureRef(200, 112));
  configureSidebarDrag({
    orderedIds: () => [...order],
    writeOrder: (_l, _moved, ordered) => {
      order = ordered;
    },
    framesForList: () => frames,
  });

  const unmountLive = mount(() => (
    <>
      <DropRow list={list} id="A" />
      <DropRow list={list} id="B" />
      <DropRow list={list} id="C" />
      <DropRow list={list} id="D" />
    </>
  ));
  let unmountStale: (() => void) | null = null;
  try {
    // Phase 1: A recycled/stale `<List>` cell temporarily aliases row D alongside the live visible cell.
    unmountStale = mount(() => <DropRow list={list} id="D" />);
    armMouseDrag({ list, id: "D" }, 120 + 298, 40);
    sidebarDragMove(fakeMouseEvent(40, 120 + 286));
    await flushAsync();
    sidebarDragMove(fakeMouseEvent(40, 120 + 205));
    expect(_sidebarDragDebug().target).toEqual({ list, before: "A" });
    // Every mounted DropRow for D — including the original visible one — must track dragY!
    const dStates = _sidebarDragRowStates(list).filter((r) => r.id === "D");
    expect(dStates.length).toBe(2);
    for (const st of dStates) {
      expect(st.lifted).toBe(true);
      expect(st.dragY).toBeLessThan(-60);
    }
    finishDrag(false);
    await waitForSettleIdle();
    expectAllRowsAtRest(list);

    // Phase 2: The stale cell recycles to another row and unmounts its duplicate `DropRow(D)`
    // while the live visible `DropRow(D)` remains mounted.
    unmountStale();
    unmountStale = null;
    expect(_sidebarDragDebug().rowAnimKeys).toContain(`${list}\nD`);

    // Dragging the live D upward must still move D's dragY, shift siblings, and commit reorder on release.
    armMouseDrag({ list, id: "D" }, 120 + 298, 40);
    sidebarDragMove(fakeMouseEvent(40, 120 + 286));
    await flushAsync();
    sidebarDragMove(fakeMouseEvent(40, 120 + 205));
    expect(_sidebarDragDebug().target).toEqual({ list, before: "A" });
    const liveD = _sidebarDragRowStates(list).filter((r) => r.id === "D");
    expect(liveD.length).toBe(1);
    expect(liveD[0].lifted).toBe(true);
    expect(liveD[0].dragY).toBeLessThan(-60);

    finishDrag(true);
    expect(order).toEqual(["D", "A", "B", "C"]);
    await waitForSettleIdle();
    expectAllRowsAtRest(list);
  } finally {
    unmountStale?.();
    cancelSidebarDrag();
    unmountLive();
    registerDropList(list, null);
    registerSidebarDragScroll(null);
  }
});

test("reordering Recent after collapsing and expanding Workspaces moves the lifted row and commits the new order", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: {
      "harness.scenario": "multi",
      "harness.trace": "0:15000",
      "harness.traceFilter": "^sidebar-drag:recents:",
    },
  });
  await app.waitFor("text:What are we building?");
  await app.press("id:sidebar-recents >> text:Release notes for 0.1");
  await app.waitFor("text:Here is the plan.");
  await app.wait(50);

  // Collapsing Workspaces leaves stale `<List>` cells aliasing Recent rows; expanding Workspaces
  // recycles those stale cells back to Workspaces, tearing down their duplicate `DropRow`s.
  await app.press("id:sidebar-workspaces-heading");
  await app.wait(80);
  await app.press("id:sidebar-workspaces-heading");
  await app.wait(80);

  const titles = [
    "Look around and tell me what this project is",
    "Fix QuickJS GC mark phase",
    "Refactor the transcript reducer",
    "Benchmark native list recycling",
    "Why does the build fail on Linux?",
    "Release notes for 0.1",
  ];
  expect(recentOrder(app, titles)).toEqual(titles);

  const row4 = "id:sidebar-recents >> text:Benchmark native list recycling";
  const held = await holdOrDrag(app, row4, { x: 10, y: -110 });
  if (held) {
    await app.wait(250);
    expect(app.count("id:sidebar-drag-lift")).toBe(1);
    await app.drop();
  }
  await app.wait(300);
  expect(recentOrder(app, titles)).toEqual([
    "Benchmark native list recycling",
    "Look around and tell me what this project is",
    "Fix QuickJS GC mark phase",
    "Refactor the transcript reducer",
    "Why does the build fail on Linux?",
    "Release notes for 0.1",
  ]);

  await app.waitUntil(() => Boolean(app.storage()["harness.traceOut"]), { timeout: 10000 });
  const samples = JSON.parse(app.storage()["harness.traceOut"]) as { t: number; id: string; v: Record<string, number> }[];
  const row4Samples = samples.filter((s) => s.id === "sidebar-drag:recents:/sessions/nsh-2.jsonl" && s.v.dragY !== undefined);
  const row1Samples = samples.filter((s) => s.id === "sidebar-drag:recents:/sessions/one.jsonl" && s.v.shift !== undefined);
  expect(row4Samples.length).toBeGreaterThan(0);
  expect(row1Samples.length).toBeGreaterThan(0);
  const minDragY = Math.min(...row4Samples.map((s) => s.v.dragY));
  const maxLift = Math.max(...row4Samples.map((s) => s.v.lift));
  // Dragged row actually followed the pointer upward (never frozen at dragY=0 while siblings shifted onto it).
  if (held) {
    expect(minDragY).toBeLessThan(-50);
    expect(maxLift).toBeGreaterThan(0.1);
  }
  expect(Math.abs(row4Samples.at(-1)!.v.dragY)).toBeLessThan(0.5);
  expect(Math.abs(row4Samples.at(-1)!.v.lift)).toBeLessThan(0.01);
  expect(Math.abs(row1Samples.at(-1)!.v.shift)).toBeLessThan(0.5);
});
