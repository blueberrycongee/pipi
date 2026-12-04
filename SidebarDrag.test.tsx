import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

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
    await app.waitFor("id:tab-1");
    await app.waitFor("text:Hey, I'm Writer.");
    expect(app.count("id:tab-2")).toBe(0);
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

  await app.press("id:sidebar-persona-add");
  await app.waitFor("id:persona-create-form");
  await app.type("id:persona-name-input", "Nova");
  await app.press("id:persona-create-submit");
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

  await app.press("id:sidebar-persona-add");
  await app.waitFor("id:persona-create-form");
  await app.type("id:persona-name-input", "Nova");
  await app.press("id:persona-create-submit");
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
  expect(app.count("id:sidebar-persona-add")).toBe(1);
  expect(app.viewStyle("id:sidebar-persona-add")?.effectiveOpacity).toBe(1);
  await app.hover("id:sidebar-pip");
  expect(app.viewStyle("id:sidebar-persona-add")?.effectiveOpacity).toBe(1);

  await app.drag("id:sidebar-pip", { x: 30, y: 50 });
  expect(app.count("id:sidebar-drag-lift")).toBe(0);
  expect(app.count("id:sidebar-drop-line")).toBe(0);
  expect(storedPersonaOrder(app) ?? []).toEqual([]);
  expect(app.count("id:sidebar-persona-add")).toBe(1);

  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.");
  expect(app.count("id:sidebar-persona-add")).toBe(1);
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
  const dir = `/tmp/pipi-sidebardrag-${Date.now()}`;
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
