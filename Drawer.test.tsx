import { open, test } from "nsh/test";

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
