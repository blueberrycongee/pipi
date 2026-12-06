import * as fs from "fs/promises";
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

// Visual verification for drag-to-split drop zones and live split chat on macOS:
//
//   nsh test SplitLook.test.tsx --target macos

const REFACTOR = "Refactor the transcript reducer";
const NOTES = "Release notes for 0.1";
const row = (title: string) => `id:sidebar-recents >> text:${title}`;

function expectSplitBelowTabBar(app: App) {
  const bar = app.layout("id:tabbar");
  const pane = app.layout("id:split-pane");
  const sash = app.layout("id:split-resize-sash");
  const hit = app.layout("id:split-resize-sash-hit");
  expect(bar).toBeTruthy();
  expect(pane).toBeTruthy();
  expect(sash).toBeTruthy();
  expect(hit).toBeTruthy();
  const bottom = bar!.y + bar!.height;
  for (const box of [pane!, sash!, hit!]) {
    expect(box.y).toBeGreaterThanOrEqual(bottom - 0.5);
    expect(box.y).toBeLessThanOrEqual(bottom + 0.5);
  }
  expect(hit!.height).toBeGreaterThan(100);
}

const launch = (colorScheme: "light" | "dark", extra: Record<string, string> = {}) =>
  open("./Harness.tsx", {
    width: 1220,
    height: 780,
    platform: "macos",
    locale: "en-US",
    colorScheme,
    storage: {
      "harness.scenario": "welcome",
      "harness.distinct": "1",
      "pipi.prefs.v1": JSON.stringify({ appearance: colorScheme }),
      ...extra,
    },
  });

test("split drop zones and side-by-side chat screenshots", async () => {
  await fs.mkdir(".nsh/shots", { recursive: true });
  // 1. Mid-drag drop zones over a live conversation (light).
  const dragShot = await launch("light", { "harness.then": "900:splitdrag:right" });
  await dragShot.waitFor("text:What are we building?");
  await dragShot.press(row(REFACTOR));
  await dragShot.waitFor(`label:Conversation >> text:${REFACTOR}`);
  await dragShot.waitFor("id:split-drop-right");
  await dragShot.wait(220);
  await dragShot.screenshot(".nsh/shots/split-drop-zones.png");

  for (const colorScheme of ["light", "dark"] as const) {
    for (const withWallpaper of [false, true]) {
      const app = await launch(colorScheme, withWallpaper ? { "harness.wallpaper": "{}" } : {});
      await app.waitFor("text:What are we building?");
      await app.press(row(REFACTOR));
      await app.waitFor(`label:Conversation >> text:${REFACTOR}`);
      await app.rightClick(row(NOTES));
      await app.chooseMenuItem("Split Right");
      await app.waitFor("id:split-pane");
      await app.waitFor(`id:split-pane >> text:${NOTES}`);
      await app.wait(220);
      expectSplitBelowTabBar(app);
      await app.screenshot(`.nsh/shots/split-chat-${withWallpaper ? "wallpaper-" : ""}${colorScheme}.png`);

      await app.press("id:split-swap");
      await app.waitFor("label:Left split pane");
      expectSplitBelowTabBar(app);
      await app.screenshot(`.nsh/shots/split-chat-${withWallpaper ? "wallpaper-" : ""}${colorScheme}-left.png`);
    }
  }
}, 120000);
