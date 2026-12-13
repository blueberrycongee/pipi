// Phone-native interaction & gesture tests:
// - Swipe right to pull out the left sidebar drawer, swipe left to close (including
//   after button-open so `grabProgress` never teleports), partial drag snaps back,
//   and vertical scrolls stay untouched.
// - Top chrome keeps only floating Liquid Glass buttons (no renameable title bar).
// - Composer pickers (Agent, Model, Permissions, Workspace) open native bottom sheets
//   instead of desktop popovers, and the drawer omits desktop's duplicate hide button.
//
//   nsh test MobileGesture.test.tsx
//   nsh test MobileGesture.test.tsx --target macos   # also saves .nsh/shots/mobile-native-*.png
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const OUT = ".nsh/shots";

async function shot(app: App, name: string) {
  try {
    await app.wait(350);
    await app.screenshot(`${OUT}/${name}.png`);
  } catch {
    // headless renders no pixels
  }
}

const phoneOpts = (scenario = "history") => ({
  width: 390,
  height: 844,
  platform: "macos" as const,
  locale: "en-US",
  storage: { "harness.scenario": scenario },
});

test("swipe right pulls out the left sidebar drawer and swipe left closes it smoothly", async () => {
  const app = await open("./Harness.tsx", phoneOpts("history"));
  await app.waitFor("label:Show sidebar");
  expect(app.shows("id:sidebar-drawer")).toBe(false);

  // Vertical scroll on the conversation never triggers the drawer.
  await app.drag("label:Conversation", { y: -140 });
  expect(app.shows("id:sidebar-drawer")).toBe(false);

  // Leftward swipe while closed never triggers the drawer.
  await app.drag("label:Conversation", { x: -160 });
  expect(app.shows("id:sidebar-drawer")).toBe(false);

  // Short hesitant rightward drag springs back closed (does not falsely open).
  await app.drag("label:Conversation", { x: 36 });
  await app.waitUntil(() => !app.shows("id:sidebar-drawer"));

  // Decisive rightward swipe pulls the drawer open.
  await app.drag("label:Conversation", { x: 220 });
  await app.waitFor("id:sidebar-drawer");
  await app.waitFor("text:Workspaces");
  await shot(app, "mobile-native-drawer");

  // Swiping left on the open drawer sends it cleanly back closed.
  await app.drag("id:sidebar-drawer", { x: -200 });
  await app.waitUntil(() => !app.shows("id:sidebar-drawer"));
});

test("opening the drawer via button then swiping left closes it cleanly without jumping", async () => {
  const app = await open("./Harness.tsx", phoneOpts("welcome"));
  await app.waitFor("text:What are we building?");

  await app.press("label:Show sidebar");
  await app.waitFor("id:sidebar-drawer");
  await app.waitFor("text:Workspaces");

  // Desktop's duplicate "Hide sidebar" icon button is omitted inside the mobile drawer.
  expect(app.shows("label:Hide sidebar")).toBe(false);

  // Swiping left after opening via button tracks smoothly from open (progress = 1) to closed.
  await app.drag("id:sidebar-drawer", { x: -200 });
  await app.waitUntil(() => !app.shows("id:sidebar-drawer"));
});

test("compact/mobile top bar has floating Liquid Glass buttons only and no renameable title", async () => {
  const app = await open("./Harness.tsx", phoneOpts("history"));
  await app.waitFor("label:Show sidebar");
  await app.waitFor("label:New session");

  // No editable/renameable title field in compact/phone chrome.
  expect(app.shows("id:session-title")).toBe(false);
  await shot(app, "mobile-native-chat");
  await app.setColorScheme("dark");
  await shot(app, "mobile-native-chat-dark");
});

test("compact composer engine panel and workspace sheet fit cleanly inside a narrow window", async () => {
  const app = await open("./Harness.tsx", phoneOpts("welcome"));
  await app.waitFor("text:What are we building?");
  await shot(app, "mobile-native-welcome");

  // Unified engine/model/thinking panel opens from the compact 24x24 engine icon inside the capsule.
  await app.press("id:composer-engine");
  await app.waitFor("id:composer-run-engine-panel");
  await app.waitFor("text:Reasoning");
  // Narrow 390px viewport falls back cleanly to horizontal EffortFader (showing the full active level label).
  await app.waitFor("id:composer-run-model-controls >> text:Medium");
  const panel = app.layout("id:composer-run-engine-panel")!;
  const controls = app.layout("id:composer-run-model-controls")!;
  expect(panel.width).toBeLessThanOrEqual(390);
  expect(controls.x + controls.width).toBeLessThanOrEqual(panel.x + panel.width + 1);
  await shot(app, "mobile-native-model-sheet");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:composer-run-engine-panel"));

  // Workspace switcher on welcome opens a bottom sheet.
  await app.press("label:Project this session works in");
  await app.waitFor("text:Workspace");
  await app.waitFor("text:Add Project Folder…");
  await app.press("label:Close");
  await app.waitUntil(() => !app.shows("text:Add Project Folder…"));
});
