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

// `SessionPill` / `DocPill` popovers focus on the current session or document's
// own context (inline rename, workspace/worktree, parent-session jump, open
// documents when any exist, and New Document) without listing hidden chat tabs.
// `store/tabs.ts` preserves keyboard multi-tab & document navigation (`⌘T`,
// `⌘W`, `⌘⇧[` / `⌘⇧]`, context menus, dropped `.md` files, and disk watch).
//
//   nsh test Tabs.test.tsx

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
const shows = (app: { count: (s: string) => number }, title: string) => app.count(`label:Conversation >> text:${title}`) > 0;

type Launched = Awaited<ReturnType<typeof launch>>;

async function openPillPopover(app: Launched) {
  const isDoc = app.count("id:doc-pill") > 0;
  await app.press(isDoc ? "id:doc-pill" : "id:session-pill");
  await app.waitFor(isDoc ? "id:doc-pill-popover" : "id:session-pill-popover");
}

async function closePillPopover(app: Launched) {
  const popover = app.count("id:doc-pill-popover") > 0 ? "id:doc-pill-popover" : "id:session-pill-popover";
  if (app.count(popover) > 0) {
    await app.keyboard.press("escape");
    await app.waitUntil(() => app.count(popover) === 0);
  }
}

/** Two tabs opened explicitly: Refactor in tab 0, Release notes opened in a new tab beside it. */
async function twoTabs(app: Launched) {
  await app.waitFor("text:What are we building?");
  await app.press(row(REFACTOR));
  await app.waitFor("label:Refactor the transcript reducer");
  await app.rightClick(row(NOTES));
  await app.chooseMenuItem("Open in New Tab");
  await app.waitFor("label:Release notes for 0.1");
}

test("clicking in the sidebar switches inside the current tab without adding tabs, even after sending", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  expect(app.count("id:tabbar")).toBe(0);
  expect(app.count("id:session-pill")).toBe(1);
  expect(app.count("id:session-pill-tab-count")).toBe(0);

  await app.press(row(REFACTOR));
  await app.waitFor("label:Refactor the transcript reducer");
  expect(app.count("id:session-pill-tab-count")).toBe(0);
  expect(app.spanStyle("id:session-pill >> text:Refactor the transcript reducer").italic).toBe(false);
  await app.rightClick("id:session-pill");
  expect(app.menu()?.some((item) => item.label === "Keep Open")).toBe(false);
  await app.closeMenu();

  // Sending a message does not cause subsequent sidebar clicks to spawn extra tabs.
  await app.type("label:Message", "carry on");
  await app.submit("label:Message");
  await app.waitFor("text:carry on");

  await app.press(row(NOTES));
  await app.waitFor("label:Release notes for 0.1");
  expect(app.count("id:session-pill-tab-count")).toBe(0);
  expect(app.count("id:session-pill-title >> text:Refactor the transcript reducer")).toBe(0);

  // Cycling tabs stays on Release notes because no extra chat tab was spawned.
  await app.keyboard.press("mod+shift+[");
  await app.wait(150);
  expect(shows(app, NOTES)).toBe(true);
});

test("SessionPill popover focuses on current session context with no hidden tab list or New Tab, while ⌘T still works", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.press(row(REFACTOR));
  await app.waitFor("label:Refactor the transcript reducer");

  // Popover omits the old Open tabs list, Recent list, and New Tab button, and hides Open documents when none exist.
  await openPillPopover(app);
  expect(app.count("id:session-pill-open-tabs")).toBe(0);
  expect(app.count("id:session-pill-recent")).toBe(0);
  expect(app.count("id:session-pill-new-tab")).toBe(0);
  expect(app.count("id:session-pill-open-docs")).toBe(0);
  expect(app.count("id:session-pill-parent")).toBe(0);
  expect(app.count("id:session-pill-rename-input")).toBe(1);
  expect(app.count("id:session-pill-workspace-row")).toBe(1);
  expect(app.count("id:session-pill-new-doc")).toBe(1);
  await closePillPopover(app);

  // Pressing ⌘T still opens a fresh tab; sidebar clicks navigate inside the active tab without leaking chat rows into SessionPill.
  await app.keyboard.press("mod+t");
  await app.waitFor("text:What are we building?");
  await app.press(row(NOTES));
  await app.waitFor("label:Release notes for 0.1");

  await openPillPopover(app);
  expect(app.count("id:session-pill-open-tabs")).toBe(0);
  expect(app.count("id:session-pill-open-docs")).toBe(0);
  expect(app.count("id:session-pill-tab-count")).toBe(0);
  await closePillPopover(app);

  // ⌘⇧[ walks back to Refactor; clicking an already-open session switches to it rather than duplicating.
  await app.keyboard.press("mod+shift+[");
  await app.waitUntil(() => shows(app, REFACTOR));
  await app.press(row(NOTES));
  await app.waitUntil(() => shows(app, NOTES));

  // ⌘T opens a third tab; clicking another session populates it.
  await app.keyboard.press("mod+t");
  await app.waitFor("text:What are we building?");
  await app.press(row(LINUX));
  await app.waitFor(`label:${LINUX}`);
  await app.keyboard.press("mod+shift+[");
  await app.waitUntil(() => shows(app, NOTES));
});

test("⌘T works even from a fresh welcome tab and ⌘⇧[ switches back cleanly", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");

  await app.keyboard.press("mod+t");
  await app.press(row(REFACTOR));
  await app.waitFor("label:Refactor the transcript reducer");

  await app.keyboard.press("mod+shift+[");
  await app.waitFor("text:What are we building?");
});

test("New session in the sidebar replaces the current tab without growing the tab count", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.press(row(REFACTOR));
  await app.waitFor("label:Refactor the transcript reducer");

  await app.press("id:sidebar-new-session");
  await app.waitFor("text:What are we building?");
  await app.keyboard.press("mod+shift+[");
  await app.wait(150);
  expect(app.count("text:What are we building?")).toBeGreaterThan(0);
});

test("sidebar documents open in the current tab by default and appear alone in Open documents when kept open", async () => {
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
  await app.waitFor("id:doc-pill");
  await app.waitFor("label:Alpha Note");
  expect(app.count("id:session-pill-tab-count")).toBe(0);
  expect(app.spanStyle("id:doc-pill >> text:Alpha Note").italic).toBe(false);

  // Plain click on Beta Note replaces Alpha Note in place.
  await app.press("id:sidebar-docs >> text:Beta Note");
  await app.waitFor("label:Beta Note");

  // Open in New Tab keeps Beta Note and opens Alpha Note beside it.
  await app.rightClick("id:sidebar-docs >> text:Alpha Note");
  await app.chooseMenuItem("Open in New Tab");
  await app.waitFor("label:Alpha Note");

  // Plain click on a session replaces only the active doc tab (Alpha Note), keeping Beta Note.
  // SessionPill popover lists ONLY the open document (Beta Note), never historical chat sessions.
  await app.press(row(REFACTOR));
  await app.waitFor("label:Refactor the transcript reducer");
  await openPillPopover(app);
  await app.waitFor("id:session-pill-open-docs");
  expect(app.count("id:session-pill-doc-0 >> text:Beta Note")).toBe(1);
  expect(app.count("id:session-pill-doc-1")).toBe(0);
  expect(app.count(`id:session-pill-open-docs >> text:${REFACTOR}`)).toBe(0);

  // Clicking the document switches straight to it.
  await app.press("id:session-pill-doc-0");
  await app.waitFor("id:doc-editor");
  await app.waitFor("label:Beta Note");
});

test("the Windows top chrome keeps explicit full-bleed drag regions and centers the session pill", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "windows",
    locale: "en-US",
    storage: { "harness.scenario": "welcome", "harness.distinct": "1", "pipi.prefs.v1": "{}" },
  });
  await app.waitFor("text:What are we building?");

  // Main canvas runs full-bleed from y = 0, so no separate 7px top-edge drag overlay is needed.
  expect(app.count("id:window-drag-top-edge")).toBe(0);
  const pane = app.layout("id:sidebar-pane")!;
  expect(pane.y).toBe(0);
  expect(pane.height).toBe(780);

  const strip = app.layout("id:top-chrome-strip");
  const pill = app.layout("id:session-pill");
  expect(strip?.y).toBe(0);
  expect(strip?.height).toBe(51);
  expect(pill).toBeTruthy();
  expect(pill!.height).toBe(36);
  // Session pill is mathematically centered on the pane, independent of right-side controls,
  // and vertically centered on stripLine (29pt).
  const stripMidX = strip!.x + strip!.width / 2;
  const pillMidX = pill!.x + pill!.width / 2;
  expect(Math.abs(stripMidX - pillMidX)).toBeLessThanOrEqual(1);
  expect(Math.abs(pill!.y + pill!.height / 2 - 29)).toBeLessThanOrEqual(1);
});

test("switching between default and wallpaper skins keeps top chrome pills and sidebar controls on the exact same vertical line", async () => {
  const clean = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: { "harness.scenario": "welcome", "pipi.prefs.v1": JSON.stringify({ sidebarOpen: true }) },
  });
  await clean.waitFor("text:What are we building?");
  await clean.waitFor("id:session-pill");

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
  await jelly.waitFor("id:session-pill");

  const centerY = (box: { y: number; height: number }) => box.y + box.height / 2;

  const cleanBar = clean.layout("id:top-chrome-strip")!;
  const jellyBar = jelly.layout("id:top-chrome-strip")!;
  expect(cleanBar.y).toBe(0);
  expect(cleanBar.height).toBe(51);
  expect(jellyBar.y).toBe(0);
  expect(jellyBar.height).toBe(51);

  for (const selector of ["id:session-pill", "id:top-chrome-split", "id:top-chrome-more", "label:Hide sidebar", "id:sidebar-new-session"]) {
    const a = clean.layout(selector)!;
    const b = jelly.layout(selector)!;
    expect(Math.abs(centerY(a) - centerY(b))).toBeLessThanOrEqual(1);
  }
});

test("closing an open document from the popover returns to its neighbour and clears Open documents", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.press(row(REFACTOR));
  await app.waitFor("label:Refactor the transcript reducer");

  // Open a new document via the SessionPill popover footer.
  await openPillPopover(app);
  await app.press("id:session-pill-new-doc");
  await app.waitFor("id:doc-editor");
  await app.waitFor("id:doc-pill");

  // Close the document from DocPill's Open documents list: returns to Refactor and hides Open documents.
  await openPillPopover(app);
  await app.waitFor("id:session-pill-open-docs");
  await app.press("id:session-pill-doc-close-0");
  await app.waitUntil(() => app.count("id:doc-editor") === 0);
  await app.waitUntil(() => shows(app, REFACTOR));
  await closePillPopover(app);

  await openPillPopover(app);
  expect(app.count("id:session-pill-open-docs")).toBe(0);
});

test("SessionPill popover supports inline rename and parent-session quick jump for delegated sessions", async () => {
  const now = Date.now();
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    storage: {
      "harness.scenario": "welcome",
      "harness.distinct": "1",
      "harness.daemonSessions": JSON.stringify([
        {
          id: "s_parent_root",
          title: "Release notes for 0.1",
          titleLocked: true,
          file: "/sessions/four.jsonl",
          cwd: "/Users/pip/code/pipi",
          agentId: "pi",
          agentName: "Pi",
          driver: "pi",
          initiator: "user",
          runtimeMode: "full-access",
          status: "idle",
          unread: false,
          loaded: true,
          depth: 0,
          createdAt: now - 10_000,
          lastActive: now - 2_000,
        },
        {
          id: "s_child_task",
          title: "Refactor the transcript reducer",
          titleLocked: true,
          file: "/sessions/two.jsonl",
          parentId: "s_parent_root",
          initiator: "s_parent_root",
          cwd: "/Users/pip/code/pipi",
          agentId: "pi",
          agentName: "Pi",
          driver: "pi",
          runtimeMode: "full-access",
          status: "idle",
          unread: false,
          loaded: true,
          depth: 1,
          createdAt: now - 5_000,
          lastActive: now - 1_000,
        },
      ]),
      "pipi.prefs.v1": "{}",
    },
  });
  await app.waitFor("text:What are we building?");
  await app.press(row(REFACTOR));
  await app.waitFor("label:Refactor the transcript reducer");

  await openPillPopover(app);
  await app.waitFor("id:session-pill-rename-input");
  await app.waitFor("id:session-pill-parent");
  expect(app.count("id:session-pill-recent")).toBe(0);
  expect(app.count("id:session-pill-parent >> text:Back to Release notes for 0.1")).toBe(1);

  // Clicking the parent row jumps directly back to the parent session.
  await app.press("id:session-pill-parent");
  await app.waitUntil(() => shows(app, NOTES));
  await app.waitFor("label:Release notes for 0.1");

  // On the top-level parent session, no parent row is shown and inline rename works.
  await openPillPopover(app);
  expect(app.count("id:session-pill-parent")).toBe(0);
  await app.clear("id:session-pill-rename-input");
  await app.type("id:session-pill-rename-input", "Release 0.1 checklist");
  await app.submit("id:session-pill-rename-input");
  await app.waitFor("id:session-pill >> text:Release 0.1 checklist");
});

test("⌘⇧] and ⌘⇧[ walk open tabs and ⌘B / ⇧⌘B cycle and hide the sidebar", async () => {
  const app = await launch();
  await twoTabs(app);
  await app.waitUntil(() => shows(app, NOTES));

  await app.keyboard.press("mod+shift+[");
  await app.waitUntil(() => shows(app, REFACTOR));
  await app.keyboard.press("mod+shift+[");
  await app.waitUntil(() => shows(app, NOTES));
  await app.keyboard.press("mod+shift+]");
  await app.waitUntil(() => shows(app, REFACTOR));

  // Full sidebar open: no duplicate sidebar/compose buttons in TopChrome left slot.
  expect(app.count("id:top-chrome-sidebar")).toBe(0);
  // ⌘B cycles full -> rail; TopChrome shows the left expand & compose buttons.
  await app.keyboard.press("mod+b");
  await app.waitFor("id:top-chrome-sidebar");
  expect(app.count("id:top-chrome-new-session")).toBe(1);
  // ⌘B cycles rail -> full; TopChrome left buttons disappear again.
  await app.keyboard.press("mod+b");
  await app.waitUntil(() => app.count("id:top-chrome-sidebar") === 0);
  // ⇧⌘B hides the sidebar completely and restores it on a second press.
  await app.keyboard.press("mod+shift+b");
  await app.waitFor("id:top-chrome-sidebar");
  await app.keyboard.press("mod+shift+b");
  await app.waitUntil(() => app.count("id:top-chrome-sidebar") === 0);
});

const scratch = tempDir("pipi-tabs");
const dropMd = (app: { dropFiles: (s: string, u: string[]) => Promise<void> }, name: string) =>
  app.dropFiles("id:top-chrome-strip", [`file://${scratch}/${name}.md`]);

test("a dropped .md file on TopChrome opens as a document tab", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await dropMd(app, "field%20notes");
  await app.waitFor("id:doc-editor");
  await app.waitFor("id:doc-pill");
  await app.waitFor("label:field notes");
  await openPillPopover(app);
  await app.waitFor("id:session-pill-open-docs");
  expect(app.count("id:session-pill-doc-0 >> text:field notes")).toBe(1);
});

test("typing a heading into the editor renames its document pill", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await dropMd(app, "scratch%20pad");
  await app.waitFor("id:doc-editor");
  await app.waitFor("label:scratch pad");
  await app.type("id:doc-editor", "# Field Notes");
  await app.waitFor("label:Field Notes", { timeout: 3000 });
});

test("the right-click menu on SessionPill closes a tab", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.press(row(REFACTOR));
  await app.waitFor("label:Refactor the transcript reducer");

  await app.rightClick("id:session-pill");
  await app.chooseMenuItem("Close Tab");
  await app.waitFor("text:What are we building?");
  expect(app.count("id:session-pill")).toBe(1);
});

interface DocWatchProbe {
  starts?: number;
  looks?: number;
  active?: number;
}
const docWatch = (app: Launched) => JSON.parse(app.storage()["harness.docWatch"] ?? "{}") as DocWatchProbe;

test("a document's disk watch follows the front document and pauses when backgrounded", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.type("label:Message", "never settle");
  await app.submit("label:Message");
  await app.waitFor("text:never settle");

  await app.keyboard.press("mod+shift+n");
  await app.waitFor("label:Document");
  await app.waitUntil(() => docWatch(app).active === 1, { timeout: 5000 });
  expect(docWatch(app).starts).toBe(1);

  await app.setLifecycle("background");
  await app.waitUntil(() => docWatch(app).active === 0, { timeout: 3000 });
  const dark = docWatch(app).looks ?? 0;
  await app.wait(1600);
  expect(docWatch(app).looks ?? 0).toBe(dark);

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

    await app.rightClick("id:sidebar-docs >> text:Split Sync");
    await app.chooseMenuItem("Split Right");
    await app.waitFor("id:split-pane");
    await app.waitFor("id:split-pane >> text:Initial split body.");
    expect(app.count("id:session-pill-tab-count")).toBe(0);

    await app.type("label:Message", "never settle");
    await app.submit("label:Message");
    await app.waitFor("text:never settle");

    await app.waitUntil(() => docWatch(app).active === 1, { timeout: 5000 });
    expect(docWatch(app).starts).toBe(1);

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

test("hover top bar stays hidden at rest, reveals on top-strip hover without shifting layout, and frames PersonaHeader", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");

  // Coding pane: hover bar is hidden (opacity 0) at rest and SessionPill sits mathematically centered.
  expect(app.count("id:top-chrome-hover-bar-active")).toBe(0);
  const stripBefore = app.layout("id:top-chrome-strip")!;
  const pillBefore = app.layout("id:session-pill")!;
  expect(stripBefore.y).toBe(0);
  expect(stripBefore.height).toBe(51);
  expect(Math.abs(pillBefore.x + pillBefore.width / 2 - (stripBefore.x + stripBefore.width / 2))).toBeLessThanOrEqual(2);

  // Hovering the top strip reveals the translucent hover bar at 51pt without moving the pill.
  await app.hover("id:top-chrome-strip");
  await app.waitFor("id:top-chrome-hover-bar-active");
  const hoverBarCoding = app.layout("id:top-chrome-hover-bar-active")!;
  const pillDuring = app.layout("id:session-pill")!;
  expect(hoverBarCoding.height).toBe(51);
  expect(Math.abs(pillDuring.x - pillBefore.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(pillDuring.y - pillBefore.y)).toBeLessThanOrEqual(1);

  // Moving away hides the hover bar cleanly.
  await app.hover("id:sidebar-new-session");
  await app.waitUntil(() => app.count("id:top-chrome-hover-bar-active") === 0, { timeout: 2000 });

  // Open Pip and send a message so PersonaHeader enters reading mode: hover bar extends to 63pt
  // while the PersonaHeader name plate straddles cleanly below the 63pt bottom hairline.
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.");
  await app.type("label:Message", "hello hover bar");
  await app.submit("label:Message");
  await app.waitFor("id:persona-header-capsule");

  await app.hover("id:persona-header-hitarea");
  await app.waitFor("id:top-chrome-hover-bar-active");
  const hoverBarPersona = app.layout("id:top-chrome-hover-bar-active")!;
  const capsule = app.layout("id:persona-header-capsule")!;
  expect(hoverBarPersona.height).toBe(63);
  expect(capsule.y).toBeLessThan(hoverBarPersona.y + hoverBarPersona.height);
  expect(capsule.y + capsule.height).toBeGreaterThan(hoverBarPersona.y + hoverBarPersona.height);
});

test("⌘B toggles sidebar full ↔ rail, ⇧⌘B hides/restores, and TopChrome left controls avoid duplicates", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");

  // Full sidebar open: TopChrome hides duplicate sidebar/compose circles.
  expect(app.count("id:top-chrome-sidebar")).toBe(0);
  expect(app.count("id:top-chrome-new-session")).toBe(0);

  // ⌘B #1: full → rail (TopChrome shows sidebar expand + compose circles).
  await app.keyboard.press("mod+b");
  await app.waitFor("id:top-chrome-sidebar");
  expect(app.count("id:top-chrome-new-session")).toBe(1);

  // ⌘B #2: rail → full (TopChrome hides duplicate circles again).
  await app.keyboard.press("mod+b");
  await app.waitUntil(() => app.count("id:top-chrome-sidebar") === 0, { timeout: 2000 });
  expect(app.count("id:top-chrome-new-session")).toBe(0);

  // ⇧⌘B hides the sidebar completely (TopChrome shows sidebar expand + compose circles).
  await app.keyboard.press("mod+shift+b");
  await app.waitFor("id:top-chrome-sidebar");
  expect(app.count("id:top-chrome-new-session")).toBe(1);

  // ⌘B from hidden opens directly into full mode.
  await app.keyboard.press("mod+b");
  await app.waitUntil(() => app.count("id:top-chrome-sidebar") === 0, { timeout: 2000 });
  expect(app.count("id:top-chrome-new-session")).toBe(0);

  // ⇧⌘B toggles hidden ↔ restored directly.
  await app.keyboard.press("mod+shift+b");
  await app.waitFor("id:top-chrome-sidebar");
  await app.keyboard.press("mod+shift+b");
  await app.waitUntil(() => app.count("id:top-chrome-sidebar") === 0, { timeout: 2000 });
});
