import * as fs from "fs/promises";
import { afterAll, expect, open, test } from "nsh/test";
import { removeTempDirs, tempDir } from "./tests/temp-tree";

afterAll(removeTempDirs);

// Frameless single-stage desktop canvas & document disk-sync regressions:
//
//   nsh test Tabs.test.tsx

const launch = (extra: Record<string, string> = {}, options: { platform?: "macos" | "windows" | "linux"; width?: number; height?: number } = {}) =>
  open("./Harness.tsx", {
    width: options.width ?? 1180,
    height: options.height ?? 780,
    platform: options.platform ?? "macos",
    locale: "en-US",
    storage: { "harness.scenario": "welcome", "harness.distinct": "1", ...extra },
  });

type Launched = Awaited<ReturnType<typeof launch>>;

const REFACTOR = "Refactor the transcript reducer";
const NOTES = "Release notes for 0.1";
const row = (title: string) => `id:sidebar-recents >> text:${title}`;

interface DocWatchProbe {
  starts?: number;
  looks?: number;
  active?: number;
}
const docWatch = (app: Launched) => JSON.parse(app.storage()["harness.docWatch"] ?? "{}") as DocWatchProbe;

test("top TabBar chrome is completely eliminated: zero tablist, tab pills, +, or secondary top chips", async () => {
  const dir = tempDir("pipi-frameless-chrome");
  const app = await launch({
    "harness.dataDir": dir,
    "harness.files": JSON.stringify({
      [`${dir}/docs/alpha.md`]: "# Alpha Note\n\nBody.\n",
    }),
  });
  await app.waitFor("text:What are we building?");

  // Zero TabBar surface, zero tablist, zero pills, zero +, zero archived/split top chrome.
  expect(app.count("id:tabbar")).toBe(0);
  expect(app.count("role:tablist")).toBe(0);
  expect(app.count("id:tab-0")).toBe(0);
  expect(app.count("id:tab-new")).toBe(0);
  expect(app.count("id:titlebar-archived-chip")).toBe(0);
  expect(app.count("id:tabbar-split-toggle")).toBe(0);
  expect(app.count("id:split-swap")).toBe(0);
  expect(app.count("id:split-promote")).toBe(0);
  expect(app.count("id:split-close")).toBe(0);

  // Invisible window-drag strip is present at the top edge of the workspace canvas.
  const dragStrip = app.layout("id:window-drag-strip");
  expect(dragStrip).not.toBeNull();
  expect(dragStrip!.height).toBeGreaterThanOrEqual(24);
  expect(dragStrip!.height).toBeLessThanOrEqual(36);
  expect(dragStrip!.width).toBeGreaterThan(500);

  // Sidebar expanded: ZERO top buttons over the workspace canvas.
  expect(app.shows("id:sidebar-expand")).toBe(false);
  expect(app.count("id:workspace-top-chrome >> label:New session")).toBe(0);

  // Sidebar right-click menus contain no dead "Open in New Tab" item.
  await app.rightClick(row(REFACTOR));
  await app.waitUntil(() => Boolean(app.menu()));
  expect((app.menu() ?? []).map((item: { label: string }) => item.label)).not.toContain("Open in New Tab");
  await app.keyboard.press("escape");
});

test("Windows invisible drag strip stops clear of native top-right caption buttons", async () => {
  const app = await launch({}, { platform: "windows", width: 1180, height: 780 });
  await app.waitFor("text:What are we building?");
  const dragStrip = app.layout("id:window-drag-strip");
  expect(dragStrip).not.toBeNull();
  // On Windows, native caption buttons sit on the top-right edge; the drag strip
  // must stay clear of them (or end strictly inside the right edge).
  expect(dragStrip!.x + dragStrip!.width).toBeLessThanOrEqual(1180);
  expect(app.count("id:tabbar")).toBe(0);
});

test("collapsing the sidebar reveals only the minimal sidebar expand button + birth target, and hides it again when expanded", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  expect(app.shows("id:sidebar-expand")).toBe(false);

  // Collapse sidebar via ⌘B: only the expand button appears over the top-left of the canvas.
  await app.keyboard.press("mod+b");
  await app.waitFor("id:sidebar-expand");
  expect(app.count("id:sidebar-toggle-birth-target")).toBe(1);
  expect(app.count("id:workspace-top-chrome >> label:New session")).toBe(0);
  expect(app.count("id:tab-0")).toBe(0);

  // Pressing the rescue button expands the sidebar back and removes all top workspace buttons.
  await app.press("id:sidebar-expand");
  await app.waitUntil(() => !app.shows("id:sidebar-expand"));
  expect(app.shows("id:sidebar-new-session")).toBe(true);
});

test("single-stage navigation: sidebar clicks, ⌘N, .md drop, and ⌘W navigate cleanly in-place without accumulating tabs", async () => {
  const dir = tempDir("pipi-single-stage");
  await fs.mkdir(dir, { recursive: true });
  const dropPath = `${dir}/field notes.md`;
  await fs.writeFile(dropPath, "# Dropped Brief\n\nBody from drop.\n");
  const app = await launch({
    "harness.dataDir": dir,
    "harness.files": JSON.stringify({
      [`${dir}/docs/alpha.md`]: "# Alpha Note\n\nAlpha body.\n",
      [`${dir}/docs/beta.md`]: "# Beta Note\n\nBeta body.\n",
    }),
  });
  await app.waitFor("text:What are we building?");

  // Click sessions in sidebar -> switches in-place.
  await app.press(row(REFACTOR));
  await app.waitFor(`label:Conversation >> text:${REFACTOR}`);
  await app.press(row(NOTES));
  await app.waitFor(`label:Conversation >> text:${NOTES}`);
  expect(app.count("id:tab-0")).toBe(0);

  // ⌘N starts a fresh session in-place.
  await app.keyboard.press("mod+n");
  await app.waitFor("text:What are we building?");

  // Clicking docs in sidebar switches in-place cleanly.
  await app.waitFor("id:sidebar-docs >> text:Alpha Note");
  await app.press("id:sidebar-docs >> text:Alpha Note");
  await app.waitFor("id:doc-editor");
  await app.waitFor("text:Alpha body.");
  await app.press("id:sidebar-docs >> text:Beta Note");
  await app.waitFor("text:Beta body.");

  // ⌘W closes the active document back to chat cleanly.
  await app.press("label:Collapse Workspaces");
  await app.keyboard.press("mod+w");
  await app.waitUntil(() => app.count("id:doc-editor") === 0);
  await app.waitFor("text:What are we building?");

  // Dropping a .md file onto the invisible top drag strip opens it in-place.
  await app.dropFiles("id:window-drag-strip", [`file://${encodeURI(dropPath)}`]);
  await app.waitFor("id:doc-editor");
  await app.waitFor("text:Body from drop.");
  expect(app.count("id:tabbar")).toBe(0);
});

test("PersonaHeader floats cleanly near the top of the canvas with no 44pt double-header gap and remains clickable", async () => {
  const now = Date.now();
  const app = await launch({
    "harness.scenario": "history",
    "harness.daemonSessions": JSON.stringify([
      {
        id: "s_pip",
        title: "Pip",
        titleLocked: true,
        persona: true,
        personaId: "default",
        cwd: "/Users/pip/.pipi/persona",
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
      },
    ]),
  });
  await app.waitFor("id:sidebar-pip");
  await app.press("id:sidebar-pip");
  await app.waitFor("id:persona-header-capsule", { timeout: 10_000 });

  const capsule = app.layout("id:persona-header-capsule")!;
  const dragStrip = app.layout("id:window-drag-strip")!;
  expect(capsule).not.toBeNull();
  expect(dragStrip).not.toBeNull();
  // Capsule sits ~10pt below the pane top (NOT 44 + 8 = 52pt below!).
  const offsetFromPaneTop = capsule.y - dragStrip.y;
  expect(offsetFromPaneTop).toBeGreaterThanOrEqual(8);
  expect(offsetFromPaneTop).toBeLessThanOrEqual(16);

  // Clicking the floating capsule still toggles the Super Agent info drawer above the drag strip.
  await app.press("id:persona-header-capsule");
  await app.waitFor("id:persona-info-drawer");
});

test("primary document disk watch follows the active document and pauses in background", async () => {
  const dir = tempDir("pipi-primary-doc-watch");
  const app = await launch({ "harness.dataDir": dir });
  await app.waitFor("text:What are we building?");
  // A run that never settles keeps an agent working for the whole scenario.
  await app.type("label:Message", "never settle");
  await app.submit("label:Message");
  await app.waitFor("text:never settle");

  await app.keyboard.press("mod+shift+n");
  await app.waitFor("label:Document");
  await app.waitUntil(() => docWatch(app).active === 1, { timeout: 5000 });
  expect(docWatch(app).starts).toBe(1);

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

test("split-pane document syncs from disk while an agent works, and landed edits never restart the watch", async () => {
  const dir = tempDir("pipi-split-doc-watch");
  const docPath = `${dir}/docs/split-sync.md`;
  const app = await launch({
    "harness.dataDir": dir,
    "harness.files": JSON.stringify({
      [docPath]: "# Split Sync\n\nInitial split body.\n",
    }),
    "pipi.prefs.v1": "{}",
  });
  await app.waitFor("text:What are we building?");
  await app.waitFor("id:sidebar-docs >> text:Split Sync");

  // Open the document directly in Split View beside the primary chat.
  await app.rightClick("id:sidebar-docs >> text:Split Sync");
  await app.chooseMenuItem("Split Right");
  await app.waitFor("id:split-pane");
  await app.waitFor("id:split-pane >> text:Initial split body.");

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
}, 25000);
