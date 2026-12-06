import * as fs from "fs/promises";
import { afterAll, expect, open, test } from "nsh/test";
import { removeTempDirs, tempDir } from "./tests/temp-tree";

afterAll(removeTempDirs);

async function removeTree(target: string) {
  const stat = await fs.stat(target).catch(() => undefined);
  if (!stat) return;
  if (!stat.isDirectory()) {
    await fs.unlink(target).catch(() => undefined);
    return;
  }
  for (const name of await fs.readdir(target).catch(() => [] as string[])) {
    await removeTree(`${target}/${name}`);
  }
  await fs.rmdir(target).catch(() => undefined);
}

// The top strip follows Obsidian's tab rule: the reader owns their tabs. A
// plain click in the sidebar navigates inside the current tab (never spawning
// unasked-for tabs, even after sending a message). Opening another tab is
// always explicit: "+", ⌘T, ⌘-click, middle-click, or "Open in New Tab". There
// is no italic preview seat. Each tab returns to its surface with its state
// intact, and the strip's own gestures — close, cycle, drag reorder, context
// menu, file drop, a new document — work on it.
//
//   nsh test Tabs.test.tsx

// Fresh prefs per launch: a persisted strip from an earlier app in the run (or
// an earlier `nsh test` on this machine — storage outlives the process) would
// restore its tabs into every scenario here.
const launch = (scenario = "welcome") =>
  open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    storage: { "harness.scenario": scenario, "harness.distinct": "1", "pipi.prefs.v1": "{}" },
  });

const REFACTOR = "Refactor the transcript reducer";
const NOTES = "Release notes for 0.1";
const LINUX = "Why does the build fail on Linux?";
const row = (title: string) => `id:sidebar-recents >> text:${title}`;
/** Whether the conversation that opens with `title` is in the chat (each scripted session opens on its title, asked). */
const shows = (app: { count: (s: string) => number }, title: string) => app.count(`label:Conversation >> text:${title}`) > 0;

type Launched = Awaited<ReturnType<typeof launch>>;
/** Two tabs opened explicitly: Refactor in tab-0, Release notes opened in a new tab beside it. */
async function twoTabs(app: Launched) {
  await app.waitFor("text:What are we building?");
  await app.press(row(REFACTOR));
  await app.waitFor("label:Refactor the transcript reducer");
  await app.rightClick(row(NOTES));
  await app.chooseMenuItem("Open in New Tab");
  await app.waitFor("id:tab-1");
  await app.waitFor("label:Release notes for 0.1");
}

test("clicking in the sidebar switches inside the current tab without adding tabs, even after sending", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  expect(app.count("id:tab-0")).toBe(1);
  expect(app.count("id:tab-1")).toBe(0);

  await app.press(row(REFACTOR));
  await app.waitFor("label:Refactor the transcript reducer");
  expect(app.count("id:tab-1")).toBe(0);
  // No italic preview seat and no "Keep Open" menu item.
  expect(app.spanStyle("id:tab-0 >> text:Refactor the transcript reducer").italic).toBe(false);
  await app.rightClick("id:tab-0");
  expect(app.menu()?.some((item) => item.label === "Keep Open")).toBe(false);
  await app.closeMenu();

  // Sending a message does not cause subsequent sidebar clicks to spawn extra tabs.
  await app.type("label:Message", "carry on");
  await app.submit("label:Message");
  await app.waitFor("text:carry on");

  await app.press(row(NOTES));
  await app.waitFor("label:Release notes for 0.1");
  expect(app.count("id:tab-1")).toBe(0);
  expect(app.count("label:Refactor the transcript reducer")).toBe(0);
});

test("clicking '+' or pressing ⌘T opens a new tab; sidebar clicks navigate inside the active tab", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.press(row(REFACTOR));
  await app.waitFor("label:Refactor the transcript reducer");
  expect(app.count("id:tab-1")).toBe(0);

  // '+' opens a second tab with a fresh session.
  await app.press("id:tab-new");
  await app.waitFor("id:tab-1");
  await app.waitFor("text:What are we building?");
  expect(app.count("label:Refactor the transcript reducer")).toBe(1);

  // Clicking a session in the sidebar replaces only the active tab (tab-1), keeping tab-0 intact.
  await app.press(row(NOTES));
  await app.waitFor("label:Release notes for 0.1");
  expect(app.count("id:tab-1")).toBe(1);
  expect(app.count("id:tab-2")).toBe(0);
  expect(app.count("label:Refactor the transcript reducer")).toBe(1);

  // Clicking an already-open session switches to its existing tab rather than duplicating it.
  await app.press(row(REFACTOR));
  await app.waitUntil(() => shows(app, REFACTOR));
  expect(app.count("id:tab-1")).toBe(1);
  expect(app.count("id:tab-2")).toBe(0);

  // ⌘T opens a third tab; clicking another session populates it.
  await app.keyboard.press("mod+t");
  await app.waitFor("id:tab-2");
  await app.waitFor("text:What are we building?");
  await app.press(row(LINUX));
  await app.waitFor(`label:${LINUX}`);
  expect(app.count("id:tab-2")).toBe(1);
  expect(app.count("id:tab-3")).toBe(0);
});

test("'+' works even from a fresh welcome tab", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  expect(app.count("id:tab-0")).toBe(1);
  expect(app.count("id:tab-1")).toBe(0);

  await app.press("id:tab-new");
  await app.waitFor("id:tab-1");
  await app.press(row(REFACTOR));
  await app.waitFor("label:Refactor the transcript reducer");
  // Tab 0 remained the fresh draft while tab 1 navigated to Refactor.
  expect(app.count("id:tab-1")).toBe(1);
  await app.press("id:tab-0");
  await app.waitFor("text:What are we building?");
});

test("New session in the sidebar replaces the current tab without growing the strip", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.press(row(REFACTOR));
  await app.waitFor("label:Refactor the transcript reducer");
  expect(app.count("id:tab-1")).toBe(0);

  await app.press("id:sidebar-new-session");
  await app.waitFor("text:What are we building?");
  expect(app.count("id:tab-0")).toBe(1);
  expect(app.count("id:tab-1")).toBe(0);
});

test("sidebar documents open in the current tab by default and in a new tab when asked", async () => {
  const dir = tempDir("pipi-tabs-docs");
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    storage: {
      "harness.scenario": "welcome",
      "harness.distinct": "1",
      "harness.dataDir": dir,
      "harness.files": JSON.stringify({
        [`${dir}/docs/a.md`]: "# Alpha Note\n\nBody A.\n",
        [`${dir}/docs/b.md`]: "# Beta Note\n\nBody B.\n",
      }),
      "pipi.prefs.v1": "{}",
    },
  });
  await app.waitFor("text:What are we building?");
  await app.waitFor("id:sidebar-docs >> text:Alpha Note");

  // Plain click replaces the single tab with Alpha Note.
  await app.press("id:sidebar-docs >> text:Alpha Note");
  await app.waitFor("id:doc-editor");
  await app.waitFor("label:Alpha Note");
  expect(app.count("id:tab-1")).toBe(0);
  expect(app.spanStyle("id:tab-0 >> text:Alpha Note").italic).toBe(false);

  // Plain click on Beta Note replaces Alpha Note in place.
  await app.press("id:sidebar-docs >> text:Beta Note");
  await app.waitFor("label:Beta Note");
  expect(app.count("id:tab-1")).toBe(0);
  expect(app.count("label:Alpha Note")).toBe(0);

  // Open in New Tab keeps Beta Note and opens Alpha Note beside it.
  await app.rightClick("id:sidebar-docs >> text:Alpha Note");
  await app.chooseMenuItem("Open in New Tab");
  await app.waitFor("id:tab-1");
  await app.waitFor("label:Alpha Note");
  expect(app.count("label:Beta Note")).toBe(1);

  // Plain click on a session replaces only the active doc tab (Alpha Note), keeping Beta Note.
  await app.press(row(REFACTOR));
  await app.waitFor("label:Refactor the transcript reducer");
  expect(app.count("id:tab-1")).toBe(1);
  expect(app.count("id:tab-2")).toBe(0);
  expect(app.count("label:Beta Note")).toBe(1);
  expect(app.count("label:Alpha Note")).toBe(0);
});


test("the Windows title strip keeps explicit drag regions without crowding caption controls", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "windows",
    locale: "en-US",
    storage: { "harness.scenario": "welcome", "harness.distinct": "1", "pipi.prefs.v1": "{}" },
  });
  await app.waitFor("text:What are we building?");

  // The non-wallpaper sheet floats 7pt below the window top: that strip is an
  // explicit drag region on Windows, which has no hidden-title-bar fallback.
  const edge = app.layout("id:window-drag-top-edge");
  expect(edge?.y).toBe(0);
  expect(edge?.height).toBe(7);
  expect(edge?.width).toBe(1180);

  // The strip itself remains draggable, its scroll viewport included, while
  // interactive pills and buttons keep their own presses. The old split button
  // at the right end is gone so Windows' min/max/close controls own that edge.
  const bar = app.layout("id:tabbar");
  expect(bar?.height).toBe(44);
  expect(app.count("id:tab-new")).toBe(1);
  expect(app.count("id:tabbar-split-toggle")).toBe(0);
});

test("switching between default and wallpaper skins keeps top bar pills and sidebar controls on the exact same vertical line", async () => {
  const clean = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: { "harness.scenario": "welcome", "pipi.prefs.v1": JSON.stringify({ sidebarOpen: true }) },
  });
  await clean.waitFor("text:What are we building?");
  await clean.waitFor("id:tab-0");

  const jelly = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: {
      "harness.scenario": "welcome",
      "harness.wallpaper": JSON.stringify({ kind: "shader", preset: "jelly", path: "shader:jelly" }),
      "pipi.prefs.v1": JSON.stringify({ sidebarOpen: true }),
    },
  });
  await jelly.waitFor("text:What are we building?");
  await jelly.waitFor("id:tab-0");

  const centerY = (box: { y: number; height: number }) => box.y + box.height / 2;

  const cleanBar = clean.layout("id:tabbar")!;
  const jellyBar = jelly.layout("id:tabbar")!;
  // Clean skin sits inside the floating sheet's 7pt inset + 0.5pt hairline border.
  expect(cleanBar.y).toBeGreaterThanOrEqual(7);
  expect(cleanBar.y).toBeLessThanOrEqual(8);
  expect(cleanBar.height).toBe(44);
  expect(jellyBar.y).toBe(0);
  expect(jellyBar.height).toBe(51);

  for (const selector of ["id:tab-0", "id:tab-new", "label:Hide sidebar", "id:sidebar-new-session"]) {
    const a = clean.layout(selector)!;
    const b = jelly.layout(selector)!;
    expect(Math.abs(centerY(a) - centerY(b))).toBeLessThanOrEqual(1);
  }
});

test("closing the front tab opens its neighbour", async () => {
  const app = await launch();
  await twoTabs(app);

  await app.press("id:tab-1 >> label:Close tab");
  await app.waitUntil(() => app.count("id:tab-1") === 0);
  // The neighbour is on — its transcript was already seen, so it shows at once.
  await app.waitUntil(() => shows(app, REFACTOR));
});

test("double pressing a tab closes it instead of renaming it", async () => {
  const app = await launch();
  await twoTabs(app);

  await app.press("id:tab-1");
  await app.press("id:tab-1");
  await app.waitUntil(() => app.count("id:tab-1") === 0);
  expect(app.count("label:Session name")).toBe(0);
  await app.waitUntil(() => shows(app, REFACTOR));
});

test("⌘⇧] and ⌘⇧[ walk the strip", async () => {
  const app = await launch();
  await twoTabs(app);
  await app.waitUntil(() => shows(app, NOTES));

  await app.keyboard.press("mod+shift+[");
  await app.waitUntil(() => shows(app, REFACTOR));
  await app.keyboard.press("mod+shift+[");
  await app.waitUntil(() => shows(app, NOTES));
  await app.keyboard.press("mod+shift+]");
  await app.waitUntil(() => shows(app, REFACTOR));
});

test("dragging a tab reorders the strip", async () => {
  const app = await launch();
  await twoTabs(app);

  // Drag the first pill past the second's center; the strip trades their places.
  // The pill lifts (its shadow plate mounts) while the finger is still down.
  expect(app.count("id:tab-drag-lift")).toBe(0);
  await app.dragAndHold("id:tab-0", { x: 200, y: 0 });
  await app.waitFor("id:tab-drag-lift");
  await app.drop();
  await app.waitUntil(() => {
    const texts = app.texts();
    return texts.lastIndexOf(NOTES) < texts.lastIndexOf(REFACTOR);
  });
  // The drag was a reorder, not a select: the notes session is still the open one.
  expect(shows(app, NOTES)).toBe(true);
});

test("a rapid second drag normalizes the first pill instead of leaving it afloat", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: {
      "harness.scenario": "welcome",
      "harness.distinct": "1",
      "pipi.prefs.v1": "{}",
      "harness.trace": "0:20000",
      "harness.traceFilter": "^tab-drag:",
    },
  });
  await twoTabs(app);

  await app.dragAndHold("id:tab-0", { x: 200, y: 0 });
  await app.waitFor("id:tab-drag-lift");
  // Letting the first finger go inside the next drag's first step is the rapid
  // succession that used to strand the first pill mid-flight. The committed
  // first drop has already traded the strip's test ids by then.
  await app.dragAndHold("id:tab-0", { x: 160, y: 0 });
  await app.waitFor("id:tab-drag-lift");
  await app.drop();

  await app.waitUntil(() => Boolean(app.storage()["harness.traceOut"]), { timeout: 10000 });
  const samples = JSON.parse(app.storage()["harness.traceOut"]) as { t: number; id: string; v: Record<string, number> }[];
  const firstSamples = samples.filter((sample) => sample.id === "tab-drag:chat:/sessions/two.jsonl" && sample.v.dragX !== undefined);
  expect(firstSamples.length).toBeGreaterThan(0);
  expect(firstSamples.at(-1)?.v.dragX).toBe(0);
  expect(firstSamples.at(-1)?.v.lift).toBe(0);
});

test("edge scrolling keeps the held pill following the strip it scrolls", async () => {
  const dir = tempDir("pipi-tabs-edge");
  const docs = Array.from({ length: 18 }, (_, i) => `${dir}/docs/notes-${i}.md`);
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    storage: {
      "harness.scenario": "history",
      "harness.dataDir": dir,
      "harness.files": JSON.stringify(Object.fromEntries(docs.map((path, i) => [path, `# Notes ${i}\n`]))),
      "pipi.prefs.v1": JSON.stringify({ openTabs: [{ kind: "chat", ref: "/sessions/one.jsonl" }, ...docs.map((ref) => ({ kind: "doc", ref }))] }),
      "harness.trace": "0:8000",
      "harness.traceFilter": "^tab-drag:",
    },
  });
  await app.waitFor("id:tab-1");
  const pill = app.layout("id:tab-1")!;
  const bar = app.layout("id:tabbar")!;
  const travel = Math.ceil(bar.x + bar.width - (pill.x + pill.width / 2) - 20);

  await app.dragAndHold("id:tab-1", { x: travel, y: 0 });
  expect(app.count("id:tab-drag-lift")).toBe(1);
  await app.wait(700);
  await app.drop();

  await app.waitUntil(() => Boolean(app.storage()["harness.traceOut"]), { timeout: 10000 });
  const samples = JSON.parse(app.storage()["harness.traceOut"]) as { t: number; id: string; v: Record<string, number> }[];
  const own = samples.filter((sample) => sample.id === `tab-drag:doc:${docs[0]}` && sample.v.dragX !== undefined);
  const nonzero = own.filter((sample) => Math.abs(sample.v.dragX) > 0.01);
  expect(nonzero.length).toBeGreaterThan(0);
  const peak = Math.max(...nonzero.map((sample) => sample.v.dragX));
  // The finger itself travelled `travel` points; the rest of the follow is
  // strip scroll under the held pointer, so this drag only reaches farther
  // when edge scrolling is feeding the drag position instead of fighting it.
  expect(peak).toBeGreaterThan(travel + 120);
  const peakAt = nonzero.findIndex((sample) => sample.v.dragX === peak);
  const rise = nonzero.slice(0, peakAt + 1);
  const reversals = rise.slice(1).filter((sample, i) => sample.v.dragX < rise[i].v.dragX - 0.5).length;
  expect(reversals).toBe(0);
  expect(own.at(-1)?.v.dragX).toBe(0);
  expect(own.at(-1)?.v.lift).toBe(0);
});

test("Escape mid-drag hands the pill back: the order stands", async () => {
  const app = await launch();
  await twoTabs(app);

  await app.dragAndHold("id:tab-0", { x: 200, y: 0 });
  await app.waitFor("id:tab-drag-lift");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:tab-drag-lift") === 0);
  await app.drop();
  // Refactor is still the first pill, and notes is still the open session.
  const texts = app.texts();
  expect(texts.lastIndexOf(REFACTOR) < texts.lastIndexOf(NOTES)).toBe(true);
  expect(shows(app, NOTES)).toBe(true);
});

// The dropped file is real disk: a previous run's save would land its heading
// in this run's tab title. One scratch folder per run keeps each launch blank.
const scratch = tempDir("pipi-tabs");
const dropMd = (app: { dropFiles: (s: string, u: string[]) => Promise<void> }, name: string) =>
  app.dropFiles("id:tab-0", [`file://${scratch}/${name}.md`]);

test("a dropped .md file opens as a document tab", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await dropMd(app, "field%20notes");
  await app.waitFor("id:doc-editor");
  // The tab took the file's name, and the strip kept the session beside it.
  await app.waitFor("label:field notes");
  expect(app.count("id:tab-1")).toBe(1);
});

test("typing a heading into the editor renames its tab", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await dropMd(app, "scratch%20pad");
  await app.waitFor("id:doc-editor");
  await app.waitFor("label:scratch pad");
  await app.type("id:doc-editor", "# Field Notes");
  // The tab renames to the first heading once the debounced save lands.
  await app.waitFor("label:Field Notes", { timeout: 3000 });
});

test("the right-click menu closes a tab", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.press(row(REFACTOR));
  await app.waitFor("label:Refactor the transcript reducer");

  await app.rightClick("id:tab-0");
  await app.chooseMenuItem("Close Tab");
  // The last tab gone, a fresh draft takes the strip back.
  await app.waitFor("text:What are we building?");
  await app.waitUntil(() => app.count("id:tab-0") === 1);
});

// The document in front is read on a cadence its own writes set (store/tabs.ts):
// a boolean "is a document open" gate, a computed front document, and no timer
// while nothing can be seen. A tab reorder used to restart that watch — and with
// it a burst of re-reads — because the tabs' array changed underneath it.
interface DocWatchProbe {
  starts?: number;
  looks?: number;
  active?: number;
}
const docWatch = (app: Launched) => JSON.parse(app.storage()["harness.docWatch"] ?? "{}") as DocWatchProbe;

test("a document's disk watch follows the front document and survives a tab reorder", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  // A run that never settles keeps an agent working for the whole scenario.
  await app.type("label:Message", "never settle");
  await app.submit("label:Message");
  await app.waitFor("text:never settle");

  // A document opened beside the running chat is the only thing on screen, so it
  // is the only file looked at.
  await app.keyboard.press("mod+shift+n");
  await app.waitFor("label:Document");
  await app.waitUntil(() => docWatch(app).active === 1, { timeout: 5000 });
  expect(docWatch(app).starts).toBe(1);

  // Reordering the strip leaves the document in front and its watch untouched:
  // the tabs' order changed, but "a document is open" did not.
  await app.dragAndHold("id:tab-0", { x: 220, y: 0 });
  await app.waitFor("id:tab-drag-lift");
  await app.drop();
  await app.wait(400);
  expect(app.count("label:Document")).toBe(1);
  expect(docWatch(app).starts).toBe(1);
  expect(docWatch(app).active).toBe(1);

  // Nobody can see the window: nothing stays armed, and no look lands.
  await app.setLifecycle("background");
  await app.waitUntil(() => docWatch(app).active === 0, { timeout: 3000 });
  const dark = docWatch(app).looks ?? 0;
  await app.wait(1600);
  expect(docWatch(app).looks ?? 0).toBe(dark);

  // Back in front: armed again at once, and the file is read without waiting.
  await app.setLifecycle("active");
  await app.waitUntil(() => (docWatch(app).looks ?? 0) > dark, { timeout: 3000 });
  expect(docWatch(app).active).toBe(1);
}, 20000);

test("a split-pane document syncs from disk while an agent works, and landed edits never restart the watch", async () => {
  const dir = `/tmp/pipi-tabs-split-watch-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
  const docPath = `${dir}/docs/split-sync.md`;
  try {
    const app = await open("./Harness.tsx", {
      width: 1180,
      height: 780,
      platform: "macos",
      locale: "en-US",
      storage: {
        "harness.scenario": "welcome",
        "harness.distinct": "1",
        "harness.dataDir": dir,
        "harness.files": JSON.stringify({
          [docPath]: "# Split Sync\n\nInitial split body.\n",
        }),
        "pipi.prefs.v1": "{}",
      },
    });
    await app.waitFor("text:What are we building?");
    await app.waitFor("id:sidebar-docs >> text:Split Sync");

    // Open the document directly in Split View beside the primary chat (no doc tab).
    await app.rightClick("id:sidebar-docs >> text:Split Sync");
    await app.chooseMenuItem("Split Right");
    await app.waitFor("id:split-pane");
    await app.waitFor("id:split-pane >> text:Initial split body.");
    expect(app.count("id:tab-1")).toBe(0);

    // Start a long-running agent in the primary chat so the split doc is watched.
    await app.type("label:Message", "never settle");
    await app.submit("label:Message");
    await app.waitFor("text:never settle");

    await app.waitUntil(() => docWatch(app).active === 1, { timeout: 5000 });
    expect(docWatch(app).starts).toBe(1);

    // Land two consecutive disk edits: the split pane picks up both while
    // `starts` remains 1 (updateSeq must never tear down and restart the watch).
    await fs.writeFile(docPath, "# Split Sync\n\nFirst landed edit in split.\n");
    await app.waitFor("id:split-pane >> text:First landed edit in split.", { timeout: 5000 });
    expect(docWatch(app).starts).toBe(1);

    await fs.writeFile(docPath, "# Split Sync\n\nSecond landed edit in split.\n");
    await app.waitFor("id:split-pane >> text:Second landed edit in split.", { timeout: 5000 });
    expect(docWatch(app).starts).toBe(1);
    expect(docWatch(app).active).toBe(1);
  } finally {
    await removeTree(dir);
  }
}, 25000);
