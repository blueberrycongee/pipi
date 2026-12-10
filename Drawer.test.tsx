import { expect, open, test } from "nsh/test";

test("the phone-narrow window keeps the sidebar a drawer: the tap that picks a session sends it away", async () => {
  const app = await open("./Harness.tsx", {
    width: 390,
    height: 844,
    platform: "macos",
    locale: "en-US",
    storage: { "harness.scenario": "welcome" },
  });
  await app.waitFor("text:What are we building?");

  // The split is gone: no session list beside the pane, a sidebar button in the bar.
  if (app.shows("text:Look around and tell me wh")) throw new Error("sidebar took a slice of the pane");
  await app.press("label:Show sidebar");
  await app.waitFor("id:sidebar-drawer");
  await app.waitFor("text:Workspaces");

  // Picking a session lands its conversation and sends the drawer away.
  await app.press("text:Refactor the transcript reducer >> nth=0");
  await app.waitUntil(() => !app.shows("id:sidebar-drawer"));
});

test("a tap on the scrim sends the drawer away", async () => {
  const app = await open("./Harness.tsx", {
    width: 390,
    height: 844,
    platform: "macos",
    locale: "en-US",
    storage: { "harness.scenario": "welcome" },
  });
  await app.waitFor("text:What are we building?");
  await app.press("label:Show sidebar");
  await app.waitFor("id:sidebar-scrim");
  await app.press("id:sidebar-scrim");
  await app.waitUntil(() => !app.shows("id:sidebar-drawer"));
});

test("a window that narrows to a phone's width and widens again keeps its own sidebar state", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    storage: { "harness.scenario": "welcome" },
  });
  await app.waitFor("text:Workspaces");

  // Narrow: the split gives way; the pref is untouched.
  await app.setViewport(390, 844);
  await app.waitUntil(() => !app.shows("id:sidebar-drawer") && app.shows("label:Show sidebar"));
  if (app.shows("text:Workspaces")) throw new Error("in-flow sidebar kept its slice on a narrow window");

  // The drawer opens over the pane, then the window widens: the pref's split is back.
  await app.press("label:Show sidebar");
  await app.waitFor("id:sidebar-drawer");
  await app.setViewport(1180, 780);
  await app.waitUntil(() => !app.shows("id:sidebar-drawer") && app.shows("text:Workspaces"));
});

test("a rightward swipe opens the drawer, a leftward swipe closes it, and a vertical drag leaves it shut", async () => {
  const app = await open("./Harness.tsx", {
    width: 390,
    height: 844,
    platform: "macos",
    locale: "en-US",
    storage: { "harness.scenario": "welcome" },
  });
  await app.waitFor("text:What are we building?");

  // A vertical drag never pulls the drawer out.
  await app.drag("id:sidebar-pane", { y: 180 });
  await app.wait(250);
  if (app.shows("id:sidebar-drawer")) throw new Error("vertical drag opened the drawer");

  // A rightward swipe pulls the drawer out.
  await app.drag("id:sidebar-pane", { x: 220 });
  await app.waitFor("id:sidebar-drawer");
  await app.waitFor("text:Workspaces");

  // A leftward swipe on the drawer sends it back shut.
  await app.drag("id:sidebar-drawer", { x: -220 });
  await app.waitUntil(() => !app.shows("id:sidebar-drawer"));
});

test("narrow desktop drawer keeps GroupHeading compact with zero overlap over the first project row", async () => {
  const app = await open("./Harness.tsx", {
    width: 620,
    height: 780,
    platform: "macos",
    locale: "en-US",
    storage: { "harness.scenario": "welcome" },
  });
  await app.waitFor("text:What are we building?");
  await app.press("label:Show sidebar");
  await app.waitFor("id:sidebar-drawer");
  await app.waitFor("id:sidebar-workspaces-heading");

  const assertCompactGroupHeading = (headingId: string, actionId: string, nextRowSelector: string) => {
    const heading = app.layout(headingId);
    const action = app.layout(actionId);
    const nextRow = app.layout(nextRowSelector);
    expect(heading).not.toBeNull();
    expect(action).not.toBeNull();
    expect(nextRow).not.toBeNull();
    // Desktop narrow drawer keeps compact 24pt headings (never 44pt mobile touch blocks).
    expect(heading!.height).toBeLessThanOrEqual(28);
    expect(action!.height).toBeLessThanOrEqual(26);
    expect(action!.y + action!.height).toBeLessThanOrEqual(heading!.y + heading!.height + 0.5);
    // Group heading box must stay strictly above the row beneath it (zero downward overflow).
    expect(heading!.y + heading!.height).toBeLessThanOrEqual(nextRow!.y);
  };

  assertCompactGroupHeading("id:sidebar-workspaces-heading", "id:sidebar-workspaces-action", "label:Collapse pip");
  assertCompactGroupHeading("id:sidebar-recents-heading", "id:sidebar-recents-action", "id:sidebar-recents >> text:Look around and tell me what this project is");

  // Hovering Workspaces keeps the same compact hover box and never spills onto the project row below.
  await app.hover("id:sidebar-workspaces-heading");
  assertCompactGroupHeading("id:sidebar-workspaces-heading", "id:sidebar-workspaces-action", "label:Collapse pip");
});

test("narrow desktop drawer never hijacks a jittered session click into split drag and closes cleanly on open", async () => {
  const app = await open("./Harness.tsx", {
    width: 620,
    height: 780,
    platform: "macos",
    locale: "en-US",
    storage: { "harness.scenario": "welcome", "harness.distinct": "1" },
  });
  await app.waitFor("text:What are we building?");
  await app.press("label:Show sidebar");
  await app.waitFor("id:sidebar-drawer");
  const checks: Array<{ title: string; delta: { x: number; y: number } }> = [
    { title: "Refactor the transcript reducer", delta: { x: 2, y: 0 } },
    { title: "Release notes for 0.1", delta: { x: 5, y: 2 } },
    { title: "Why does the build fail on Linux?", delta: { x: 8, y: 0 } },
  ];

  // Pressing a session and jittering 2px–8px before releasing inside the overlay drawer
  // must never trigger split-drag preview or open a split pane — it opens the session and closes the drawer.
  for (const { title, delta } of checks) {
    if (!app.shows("id:sidebar-drawer")) {
      await app.press("label:Show sidebar");
      await app.waitFor("id:sidebar-drawer");
    }
    const sessionRow = `id:sidebar-recents >> text:${title}`;
    await app.waitFor(sessionRow);
    await app.dragAndHold(sessionRow, delta);
    expect(app.count("id:split-drop-overlay")).toBe(0);
    expect(app.count("id:split-drop-left")).toBe(0);
    expect(app.count("id:split-drop-right")).toBe(0);
    expect(app.count("id:split-pane")).toBe(0);
    await app.drop();
    await app.waitFor(`label:${title}`);
    await app.waitUntil(() => !app.shows("id:sidebar-drawer"));
    expect(app.count("id:split-pane")).toBe(0);
    expect(app.count("id:split-drop-overlay")).toBe(0);
    expect(app.count("id:sidebar-drag-lift")).toBe(0);
  }

  // Reopening the drawer and clicking the already-open session also closes the drawer cleanly.
  await app.press("label:Show sidebar");
  await app.waitFor("id:sidebar-drawer");
  await app.press("id:sidebar-recents >> text:Why does the build fail on Linux?");
  await app.waitUntil(() => !app.shows("id:sidebar-drawer"));
  expect(app.count("id:split-pane")).toBe(0);
});
