// Geometric regressions for layout shifts: interactive controls and reserved
// media/probe slots must measure exactly the same before and after the state
// or bytes that used to move them arrive.
//
//   nsh test LayoutShift.test.tsx
import * as fs from "fs/promises";
import { afterAll, expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { removeTempDirs, removeTree, tempDir } from "./tests/temp-tree";

afterAll(removeTempDirs);
import brandImageUrl from "./assets/brand/dmg-background@2x.png";
import wideVideoUrl from "./dev/media-fixture-wide.mp4";

const assetUrl = (asset: unknown) => (typeof asset === "string" ? asset : (asset as { url: string }).url);
const brandImageAsset = assetUrl(brandImageUrl);
const wideVideoAsset = assetUrl(wideVideoUrl);

type Box = { x: number; y: number; width: number; height: number };

function expectSameBox(before: Box | null | undefined, after: Box | null | undefined) {
  expect(before).toBeDefined();
  expect(after).toBeDefined();
  expect(after!.x).toBe(before!.x);
  expect(after!.y).toBe(before!.y);
  expect(after!.width).toBe(before!.width);
  expect(after!.height).toBe(before!.height);
}

function expectQuestionTopRow(app: App, scope: string) {
  const title = app.layout(`${scope} >> id:question-title`);
  const pager = app.layout(`${scope} >> id:question-pager`);
  expect(title).toBeDefined();
  expect(pager).toBeDefined();
  expect(Math.abs(title!.y - pager!.y)).toBeLessThanOrEqual(1);
  expect(title!.x + title!.width).toBeLessThanOrEqual(pager!.x + 0.5);
}

function questionControlBoxes(app: App, scope: string, action: "question-next" | "question-submit") {
  return {
    pager: app.layout(`${scope} >> id:question-pager`),
    skip: app.layout(`${scope} >> id:question-skip`),
    action: app.layout(`${scope} >> id:${action}`),
  };
}

test("a button whose label flips in place keeps its exact frame", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    storage: {
      "harness.scenario": "welcome",
      "harness.wallpaper": JSON.stringify({ kind: "shader", preset: "jelly" }),
    },
  });
  await app.waitFor("text:What are we building?");
  await app.press("label:Settings");
  await app.waitFor("id:wallpaper-advanced-toggle");
  await app.press("id:wallpaper-advanced-toggle");
  await app.waitFor("id:wallpaper-pause-toggle");

  const before = app.layout("id:wallpaper-pause-toggle");
  await app.press("id:wallpaper-pause-toggle");
  const after = app.layout("id:wallpaper-pause-toggle");
  expectSameBox(before, after);
});

test("the running turn timer is already slotted before its first digit", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 1500,
    platform: "macos",
    locale: "en-US",
    storage: { "harness.scenario": "stream", "harness.pace": "0" },
  });
  await app.waitFor("text:What are we building?");
  await app.type("label:Message", "confirm the command");
  await app.submit("label:Message");
  await app.waitFor("label:Conversation >> text:Working");

  // The one-second tick arrives asynchronously. Its slot is already there,
  // empty, and measures exactly the same once the first digit lands.
  expect(app.count("id:turn-timer")).toBe(1);
  expect(app.texts().some((text) => /^\d+s$/.test(text))).toBe(false);
  const before = app.layout("id:turn-timer")!;

  await app.waitUntil(() => app.texts().some((text) => /^\d+s$/.test(text)), { timeout: 5000 });
  const after = app.layout("id:turn-timer")!;
  expectSameBox(before, after);
});

test("the onboarding agent probe never moves the permission controls", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: {
      "harness.scenario": "welcome",
      "harness.onboarding": "true",
      "harness.agents": "[]",
      "harness.probeDelay": "2400",
    },
  });
  await app.waitFor("id:onboarding-root");
  await app.press("id:onboarding-continue");
  await app.press("id:onboarding-continue");
  await app.waitFor("id:onboarding-mode-segmented");
  await app.waitFor("text:Checking your PATH…");

  const before = app.layout("id:onboarding-mode-segmented");
  await app.waitFor("text:No coding agent found yet. Install one now, or continue and set it up later.", { timeout: 5000 });
  const after = app.layout("id:onboarding-mode-segmented");
  expectSameBox(before, after);
});

test("an inline image keeps the frame it reserved while its file is probed", async () => {
  const tmpDir = tempDir("pipi-layout-shift-media");
  await fs.mkdir(tmpDir, { recursive: true });
  const imagePath = `${tmpDir}/wallpaper.png`;
  await fs.writeFile(imagePath, new Uint8Array(await (await fetch(brandImageAsset)).arrayBuffer()));

  try {
    const app = await open("./Harness.tsx", {
      width: 1120,
      height: 820,
      platform: "macos",
      locale: "en-US",
      storage: {
        "harness.scenario": "welcome",
        "harness.reply": `Here is the image: ![Wallpaper](${imagePath})`,
      },
    });
    await app.waitFor("text:What are we building?");
    await app.type("label:Message", "show the image");
    await app.submit("label:Message");
    await app.waitFor("id:media-image-card", { timeout: 10_000 });

    const before = app.layout("id:media-image-card");
    await app.wait(900);
    const after = app.layout("id:media-image-card");
    expectSameBox(before, after);
  } finally {
    await fs.unlink(imagePath).catch(() => undefined);
    await removeTree(tmpDir);
  }
}, 30000);

test("video playback time never moves the seek control", async () => {
  const tmpDir = tempDir("pipi-layout-shift-video");
  await fs.mkdir(tmpDir, { recursive: true });
  const videoPath = `${tmpDir}/wide-cut.mp4`;
  await fs.writeFile(videoPath, new Uint8Array(await (await fetch(wideVideoAsset)).arrayBuffer()));

  try {
    const app = await open("./Harness.tsx", {
      width: 1120,
      height: 820,
      platform: "macos",
      locale: "en-US",
      storage: {
        "harness.scenario": "welcome",
        "harness.reply": `Here is the final cut: [wide-cut.mp4](${videoPath})`,
      },
    });
    await app.waitFor("text:What are we building?");
    await app.type("label:Message", "show the video");
    await app.submit("label:Message");
    await app.waitFor("id:media-video-scrubber", { timeout: 10_000 });

    const before = app.layout("id:media-video-scrubber");
    await app.press("label:Play");
    await app.wait(700);
    const after = app.layout("id:media-video-scrubber");
    expectSameBox(before, after);
  } finally {
    await fs.unlink(videoPath).catch(() => undefined);
    await removeTree(tmpDir);
  }
}, 30000);

test("the update action keeps one frame through download, ready, and install", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    storage: {
      "pipi.prefs.v1": JSON.stringify({ autoDownloadUpdates: false }),
      "harness.update": JSON.stringify({ version: "0.3.0", notes: "Stability fixes.", bytes: 3000, rate: 1 }),
    },
  });
  await app.waitFor("text:What are we building?");
  await app.waitFor("text:pipi 0.3.0 is available", { timeout: 8000 });
  await app.waitFor("id:update-card-action");

  const available = app.layout("id:update-card-action");
  await app.press("id:update-card-action");
  await app.waitFor("text:Downloading pipi 0.3.0");
  expectSameBox(available, app.layout("id:update-card-action"));

  await app.waitFor("text:pipi 0.3.0 is ready", { timeout: 5000 });
  await app.waitFor("text:Restart", { timeout: 3000 });
  await app.wait(450);
  expectSameBox(available, app.layout("id:update-card-action"));

  await app.press("id:update-card-action");
  await app.waitFor("text:Restarting pipi 0.3.0");
  expectSameBox(available, app.layout("id:update-card-action"));
}, 20000);

test("a stepped composer question shares its first row with the pager and keeps controls in place", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    storage: { "harness.scenario": "history" },
  });
  await app.waitFor("text:Here is the plan.");
  await app.type("label:Message", "ask a question");
  await app.submit("label:Message");
  await app.waitFor("id:composer-docked >> id:question-form");

  const scope = "id:composer-docked";
  expectQuestionTopRow(app, scope);
  const before = questionControlBoxes(app, scope, "question-next");

  await app.press("id:composer-docked >> text:Pear");
  await app.waitFor("id:composer-docked >> text:Which toppings do you want?");
  expectQuestionTopRow(app, scope);
  const after = questionControlBoxes(app, scope, "question-submit");
  expectSameBox(before.pager, after.pager);
  expectSameBox(before.skip, after.skip);
  expectSameBox(before.action, after.action);
}, 20000);

test("a stepped persona question shares its first row with the pager and keeps controls in place", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 1100,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: { "harness.scenario": "stream" },
  });
  await app.waitFor("text:What are we building?");
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.");
  await app.type("label:Message", "ask a question");
  await app.submit("label:Message");
  await app.waitFor("id:persona-question-bubble >> id:question-form");

  const scope = "id:persona-question-bubble";
  expectQuestionTopRow(app, scope);
  const before = questionControlBoxes(app, scope, "question-next");

  await app.press("id:persona-question-bubble >> text:Pear");
  await app.waitFor("id:persona-question-bubble >> text:Which toppings do you want?");
  expectQuestionTopRow(app, scope);
  const after = questionControlBoxes(app, scope, "question-submit");
  expectSameBox(before.pager, after.pager);
  expectSameBox(before.skip, after.skip);
  expectSameBox(before.action, after.action);
}, 20000);

test("single, long, compact, and introduced questions keep the heading hierarchy tight", async () => {
  const app = await open("./dev/QuestionFormStage.tsx", {
    width: 1280,
    height: 720,
    platform: "macos",
    locale: "en-US",
  });
  await app.waitFor("id:stage-single >> id:question-form");

  const singleForm = app.layout("id:stage-single >> id:question-form")!;
  const singleTitle = app.layout("id:stage-single >> id:question-title")!;
  expect(Math.abs(singleTitle.y - singleForm.y)).toBeLessThanOrEqual(0.5);
  expect(app.count("id:stage-single >> id:question-pager")).toBe(0);
  expect(app.count("id:stage-single >> id:question-context")).toBe(0);

  expectQuestionTopRow(app, "id:stage-short-multi");
  expectQuestionTopRow(app, "id:stage-long-multi");
  expectQuestionTopRow(app, "id:stage-introduced");

  const shortTitle = app.layout("id:stage-short-multi >> id:question-title")!;
  const longTitle = app.layout("id:stage-long-multi >> id:question-title")!;
  const shortPager = app.layout("id:stage-short-multi >> id:question-pager")!;
  const longPager = app.layout("id:stage-long-multi >> id:question-pager")!;
  expect(longTitle.height).toBeGreaterThan(shortTitle.height);
  expect(longPager.width).toBe(shortPager.width);
  expect(longPager.height).toBe(shortPager.height);

  const introducedHeading = app.layout("id:stage-introduced >> id:question-heading")!;
  const introducedContext = app.layout("id:stage-introduced >> id:question-context")!;
  expect(introducedContext.y).toBeGreaterThanOrEqual(introducedHeading.y + introducedHeading.height);
}, 20000);
