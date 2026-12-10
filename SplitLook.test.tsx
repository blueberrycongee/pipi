import * as fs from "fs/promises";
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

// Visual verification for drag-to-split drop zones and live split chat on macOS:
//
//   nsh test SplitLook.test.tsx --target macos

const REFACTOR = "Refactor the transcript reducer";
const NOTES = "Release notes for 0.1";
const row = (title: string) => `id:sidebar-recents >> text:${title}`;

function expectSplitTopChromeAligned(app: App) {
  const primaryBar = app.layout("id:top-chrome-strip");
  const splitBar = app.layout("id:split-top-chrome-strip");
  const pane = app.layout("id:split-pane");
  const sash = app.layout("id:split-resize-sash");
  const hit = app.layout("id:split-resize-sash-hit");
  expect(primaryBar).toBeTruthy();
  expect(splitBar).toBeTruthy();
  expect(pane).toBeTruthy();
  expect(sash).toBeTruthy();
  expect(hit).toBeTruthy();
  expect(Math.abs(primaryBar!.y - splitBar!.y)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(primaryBar!.height - splitBar!.height)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(pane!.y - sash!.y)).toBeLessThanOrEqual(0.5);
  expect(hit!.height).toBeGreaterThan(100);
}

function expectSplitComposersAligned(app: App) {
  const splitBar = app.layout("id:split-pane >> id:composer-message-bar");
  const a = app.layout("id:composer-message-bar >> nth=0");
  const b = app.layout("id:composer-message-bar >> nth=1");
  expect(splitBar).toBeTruthy();
  expect(a).toBeTruthy();
  expect(b).toBeTruthy();
  expect(Math.abs(a!.height - b!.height)).toBeLessThanOrEqual(0.5);
  expect(Math.abs((a!.y + a!.height) - (b!.y + b!.height))).toBeLessThanOrEqual(0.5);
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
      expectSplitTopChromeAligned(app);
      expectSplitComposersAligned(app);
      await app.screenshot(`.nsh/shots/split-chat-${withWallpaper ? "wallpaper-" : ""}${colorScheme}.png`);

      await app.press("id:split-swap");
      await app.waitFor("label:Left split pane");
      expectSplitTopChromeAligned(app);
      expectSplitComposersAligned(app);
      await app.screenshot(`.nsh/shots/split-chat-${withWallpaper ? "wallpaper-" : ""}${colorScheme}-left.png`);
    }
  }

  // Super Agent (left) + Coding session (right) side-by-side: bottom edges stay 100% flush.
  const mixed = await launch("light");
  await mixed.waitFor("text:What are we building?");
  await mixed.press("id:sidebar-pip");
  await mixed.waitFor("text:Hey, I'm Pip.");
  await mixed.type("label:Message", "hello Pip");
  await mixed.submit("label:Message");
  await mixed.waitFor("label:Conversation >> text:Here is the plan.");
  await mixed.rightClick(row(REFACTOR));
  await mixed.chooseMenuItem("Split Right");
  await mixed.waitFor("id:split-pane");
  await mixed.waitFor(`id:split-pane >> text:${REFACTOR}`);
  await mixed.wait(220);
  expectSplitComposersAligned(mixed);
  await mixed.screenshot(".nsh/shots/split-mixed-coding-persona-light.png");
}, 120000);
