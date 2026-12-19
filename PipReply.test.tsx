import { afterAll, expect, open, test } from "nsh/test";
import { removeTempDirs, tempDir } from "./tests/temp-tree";

afterAll(removeTempDirs);

// Personal Agent quote-reply, tapback and sticker interactions.
//
//   nsh test PipReply.test.tsx

const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const launch = (storage: Record<string, string> = {}) =>
  open("./Harness.tsx", {
    width: 1180,
    height: 1100,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: { "harness.scenario": "stream", "harness.reply": "Target answer.", ...storage },
  });

const openPipWithReply = async (app: Awaited<ReturnType<typeof launch>>) => {
  // Opening is asynchronous; a second press joins the in-flight persona start rather than duplicating it.
  await app.press("id:sidebar-pip");
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.");
  await app.type("label:Message", "first question");
  await app.submit("label:Message");
  await app.waitFor("text:Target answer.");
  await app.waitUntil(() => !app.shows("id:pip-typing-bubble"));
};

const near = (a: number, b: number) => Math.abs(a - b) <= 0.51;

const waitForReplyFocus = async (app: Awaited<ReturnType<typeof launch>>) => {
  await app.waitFor("id:pip-reply-focus-layer");
  await app.wait(180);
};

const waitForPipMenu = async (app: Awaited<ReturnType<typeof launch>>) => {
  await app.waitFor("id:pip-message-menu");
  await app.wait(180);
};

let drawn: boolean | undefined;

async function realPlatform(app: Awaited<ReturnType<typeof launch>>) {
  if (drawn !== undefined) return drawn;
  try {
    await app.screenshot();
    drawn = true;
  } catch (error) {
    if (!(error instanceof Error) || error.message !== "a screenshot needs a real platform, which draws the app: run the test with `--target`") throw error;
    drawn = false;
  }
  return drawn;
}

const WIDE_MENU_TEXT =
  "GitHub Release: https://github.com/blueberrycongee/pipi/releases/tag/v0.2.46 (12 assets live, non draft / non prerelease) " +
  "Release CI: https://github.com/blueberrycongee/pipi/actions/runs/46174787466 (macOS signed notarized / Windows / Linux / GitHub Release all green) " +
  "Git commits and verification details fill this bubble so it becomes very wide in the conversation.";

const expectMenuInsideWindow = (menu: { x: number; y: number; width: number; height: number }, width: number, height: number) => {
  expect(menu.x).toBeGreaterThanOrEqual(12);
  expect(menu.y).toBeGreaterThanOrEqual(12);
  expect(menu.x + menu.width).toBeLessThanOrEqual(width - 12);
  expect(menu.y + menu.height).toBeLessThanOrEqual(height - 12);
};

/** The actions seat must touch the bubble and reach through the visible button: no unhovered gap. */
const expectContinuousActionStrip = (app: Awaited<ReturnType<typeof launch>>, bubbleSelector: string, side: "left" | "right") => {
  const bubble = app.layout(bubbleSelector)!;
  const bridge = app.layout(`${bubbleSelector} >> id:pip-message-actions-bridge`)!;
  const action = app.layout(`${bubbleSelector} >> id:pip-message-actions`)!;
  expect(bridge).toBeTruthy();
  expect(action).toBeTruthy();
  expect(bridge.width).toBe(32);
  expect(near(bridge.y, bubble.y)).toBe(true);
  expect(near(bridge.height, bubble.height)).toBe(true);
  if (side === "left") {
    expect(near(bridge.x, bubble.x + bubble.width)).toBe(true);
    expect(near(action.x, bubble.x + bubble.width + 8)).toBe(true);
    expect(near(action.x + action.width, bridge.x + bridge.width)).toBe(true);
  } else {
    expect(near(bridge.x + bridge.width, bubble.x)).toBe(true);
    expect(near(action.x + action.width, bubble.x - 8)).toBe(true);
    expect(near(action.x, bridge.x)).toBe(true);
  }
  expect(near(action.y + action.height / 2, bubble.y + bubble.height / 2)).toBe(true);
};

const expectMediaActionStrip = (app: Awaited<ReturnType<typeof launch>>, mediaSelector: string) => {
  const media = app.layout(mediaSelector)!;
  const bridge = app.layout("id:pip-message-actions-bridge")!;
  const action = app.layout("id:pip-message-actions")!;
  expect(bridge.width).toBe(32);
  expect(near(bridge.x + bridge.width, media.x)).toBe(true);
  expect(near(action.x, bridge.x)).toBe(true);
  expect(near(action.x + action.width, media.x - 8)).toBe(true);
  expect(near(action.y + action.height / 2, bridge.y + bridge.height / 2)).toBe(true);
};

const reactAndExpectCompactCluster = async (app: Awaited<ReturnType<typeof launch>>, first: string, second: string, useActionsOnNative = false) => {
  const firstBefore = app.layout(first);
  const before = app.layout(second);
  expect(firstBefore).toBeTruthy();
  expect(before).toBeTruthy();
  if (useActionsOnNative && (await realPlatform(app))) await app.press("id:pip-message-actions >> nth=1");
  else await app.rightClick(second);
  await waitForPipMenu(app);
  await app.press("id:pip-tapback-❤️");
  await app.waitFor("id:pip-message-tapback");
  await app.wait(120);
  const firstAfter = app.layout(first)!;
  const after = app.layout(second)!;
  expect(near(after.y, before!.y)).toBe(true);
  expect(near(firstAfter.y, firstBefore!.y)).toBe(true);
  const gapBefore = before!.y - (firstBefore!.y + firstBefore!.height);
  const gapAfter = after.y - (firstAfter.y + firstAfter.height);
  expect(near(gapAfter, gapBefore)).toBe(true);
  const tapback = app.layout("id:pip-message-tapback")!;
  expect(tapback.clipped).toBe(false);
  expect(near(tapback.y, after.y - 12)).toBe(true);
  return before!;
};

test("reply enters blur-focus, Escape and backdrop cancel, and sending restores a clean quote card", async () => {
  const app = await launch();
  await openPipWithReply(app);
  const composerBefore = app.layout("id:composer-docked")!;
  expect(composerBefore).toBeTruthy();

  await app.rightClick("id:pip-sms-bubble");
  await waitForPipMenu(app);
  expect(app.shows("id:pip-tapback-row")).toBe(true);
  await app.press("id:pip-menu-reply");
  await waitForReplyFocus(app);
  expect(app.shows("id:pip-reply-focus-bubble")).toBe(true);
  expect(app.shows("id:composer-reply-strip")).toBe(false);
  expect(app.shows("text:Reply…")).toBe(true);
  const composerFocused = app.layout("id:composer-docked")!;
  expect(Math.abs(composerFocused.height - composerBefore.height)).toBeLessThanOrEqual(1);

  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:pip-reply-focus-layer"));
  expect(app.shows("id:composer-reply-strip")).toBe(false);

  await app.rightClick("id:pip-sms-bubble");
  await waitForPipMenu(app);
  await app.press("id:pip-menu-reply");
  await waitForReplyFocus(app);
  await app.press("id:pip-reply-focus-backdrop");
  await app.waitUntil(() => !app.shows("id:pip-reply-focus-layer"));

  await app.rightClick("id:pip-sms-bubble");
  await waitForPipMenu(app);
  await app.press("id:pip-menu-reply");
  await waitForReplyFocus(app);
  expect(app.shows("id:composer-reply-strip")).toBe(false);
  await app.type("label:Message", "plain answer back");
  await app.submit("label:Message");

  await app.waitFor("id:pip-quote-preview");
  await app.waitFor("text:plain answer back");
  await app.waitUntil(() => !app.shows("id:pip-reply-focus-layer"));
  expect(app.shows("id:composer-reply-strip")).toBe(false);
  expect(app.count("text:<pipi-reply")).toBe(0);
  expect(app.count("text:pipi-reply")).toBe(0);
  expect(app.count("id:pip-quote-preview >> text:Target answer.")).toBeGreaterThan(0);

  await app.press("id:pip-sms-bubble >> id:pip-message-actions");
  await waitForPipMenu(app);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:pip-message-menu"));
});

test("leaving and returning to the persona conversation drops reply focus", async () => {
  const app = await launch();
  await openPipWithReply(app);

  await app.rightClick("id:pip-sms-bubble");
  await waitForPipMenu(app);
  await app.press("id:pip-menu-reply");
  await waitForReplyFocus(app);
  expect(app.shows("id:composer-reply-strip")).toBe(false);

  await app.press("id:sidebar-new-session");
  await app.waitFor("text:What are we building?");
  expect(app.shows("id:pip-reply-focus-layer")).toBe(false);

  await app.press("id:sidebar-pip");
  await app.waitFor("text:Target answer.");
  expect(app.shows("id:pip-reply-focus-layer")).toBe(false);
  expect(app.shows("id:composer-reply-strip")).toBe(false);
});

test("hover message actions form a continuous strip beside incoming and outgoing bubbles", async () => {
  const app = await launch();
  await openPipWithReply(app);

  expectContinuousActionStrip(app, "id:pip-sms-bubble", "left");
  expectContinuousActionStrip(app, "id:message-bubble", "right");

  expect(app.count("id:pip-sms-bubble >> label:Copy reply")).toBe(1);
  expect(app.viewStyle("id:pip-sms-bubble >> label:Copy reply")?.effectiveOpacity).toBe(0);
  await app.hover("id:pip-sms-bubble");
  expect(app.viewStyle("id:pip-sms-bubble >> id:pip-message-actions")?.effectiveOpacity).toBe(1);
  expect(app.viewStyle("id:pip-sms-bubble >> label:Copy reply")?.effectiveOpacity).toBe(1);
  await app.hover("id:pip-sms-bubble >> id:pip-message-actions");
  expect(app.viewStyle("id:pip-sms-bubble >> id:pip-message-actions")?.effectiveOpacity).toBe(1);
  await app.press("id:pip-sms-bubble >> id:pip-message-actions");
  await waitForPipMenu(app);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:pip-message-menu"));
});

test("wide incoming bubble menus seat clear of the bubble and window edges, including stickers", async () => {
  const history = JSON.stringify([
    { role: "assistant", content: [{ type: "text", text: WIDE_MENU_TEXT }], provider: "test", model: "test", timestamp: 1, stopReason: "stop" },
  ]);
  const app = await launch({ "harness.scenario": "history", "harness.history": history });
  await app.press("id:sidebar-pip");
  await app.waitFor("id:pip-sms-bubble");

  for (const width of [1180, 800]) {
    await app.setViewport(width, 800);
    await app.press("id:pip-sms-bubble >> id:pip-message-actions");
    await waitForPipMenu(app);
    await app.wait(180);
    const bubble = app.layout("id:pip-sms-bubble")!;
    const menu = app.layout("id:pip-message-menu")!;
    expect(menu).toBeTruthy();
    expectMenuInsideWindow(menu, width, 800);
    const horizontallyClear = menu.x + menu.width <= bubble.x - 7 || menu.x >= bubble.x + bubble.width + 7;
    const verticallyClear = menu.y + menu.height <= bubble.y - 7 || menu.y >= bubble.y + bubble.height + 7;
    expect(horizontallyClear || verticallyClear).toBe(true);
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("id:pip-message-menu"));
  }

  await app.press("id:pip-sms-bubble >> id:pip-message-actions");
  await waitForPipMenu(app);
  await app.press("id:pip-menu-stickers");
  await app.waitFor("id:pip-sticker-panel");
  await app.wait(180);
  const bubble = app.layout("id:pip-sms-bubble")!;
  const stickers = app.layout("id:pip-message-menu")!;
  expectMenuInsideWindow(stickers, 800, 800);
  expect(stickers.y).toBeGreaterThanOrEqual(bubble.y + bubble.height + 7);
});

test("short bubble action menus keep their side seats beside incoming and outgoing bubbles", async () => {
  const history = JSON.stringify([
    { role: "assistant", content: [{ type: "text", text: "short" }], provider: "test", model: "test", timestamp: 1, stopReason: "stop" },
    { role: "user", content: "mine", timestamp: 2 },
  ]);
  const app = await launch({ "harness.scenario": "history", "harness.history": history });
  await app.press("id:sidebar-pip");
  await app.waitFor("id:pip-sms-bubble");
  await app.waitFor("id:message-bubble");

  await app.press("id:pip-sms-bubble >> id:pip-message-actions");
  await waitForPipMenu(app);
  const incomingBubble = app.layout("id:pip-sms-bubble")!;
  const incomingMenu = app.layout("id:pip-message-menu")!;
  expectMenuInsideWindow(incomingMenu, 1180, 1100);
  expect(incomingMenu.x).toBeGreaterThanOrEqual(incomingBubble.x + incomingBubble.width + 7);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:pip-message-menu"));

  await app.press("id:message-bubble >> id:pip-message-actions");
  await waitForPipMenu(app);
  const outgoingBubble = app.layout("id:message-bubble")!;
  const outgoingMenu = app.layout("id:pip-message-menu")!;
  expectMenuInsideWindow(outgoingMenu, 1180, 1100);
  expect(outgoingMenu.x + outgoingMenu.width).toBeLessThanOrEqual(outgoingBubble.x - 7);
});

test("wide outgoing bubbles near the bottom and very tall bubbles keep the menu inside the window", async () => {
  const tall = Array.from({ length: 12 }, (_, index) => `Paragraph ${index + 1}. ${WIDE_MENU_TEXT}`).join("\n\n");
  const history = JSON.stringify([
    { role: "assistant", content: [{ type: "text", text: tall }], provider: "test", model: "test", timestamp: 1, stopReason: "stop" },
    { role: "user", content: WIDE_MENU_TEXT, timestamp: 2 },
  ]);
  const app = await launch({ "harness.scenario": "history", "harness.history": history });
  await app.setViewport(900, 640);
  await app.press("id:sidebar-pip");
  await app.waitFor("id:message-bubble");

  await app.press("id:message-bubble >> id:pip-message-actions");
  await waitForPipMenu(app);
  await app.wait(180);
  const outgoingBubble = app.layout("id:message-bubble")!;
  const outgoingMenu = app.layout("id:pip-message-menu")!;
  expectMenuInsideWindow(outgoingMenu, 900, 640);
  expect(outgoingMenu.y + outgoingMenu.height).toBeLessThanOrEqual(outgoingBubble.y - 7);

  await app.press("id:pip-menu-stickers");
  await app.waitFor("id:pip-sticker-panel");
  await app.wait(180);
  const stickers = app.layout("id:pip-message-menu")!;
  expectMenuInsideWindow(stickers, 900, 640);
  expect(stickers.y + stickers.height).toBeLessThanOrEqual(outgoingBubble.y - 7);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:pip-message-menu"));

  await app.press("id:pip-sms-bubble >> id:pip-message-actions");
  await waitForPipMenu(app);
  await app.wait(180);
  const tallMenu = app.layout("id:pip-message-menu")!;
  expect(app.layout("id:pip-sms-bubble")!.clipped).toBe(true);
  expectMenuInsideWindow(tallMenu, 900, 640);
});

test("press-and-hold opens long-press focus with only the tapback capsule; quick presses and drags never do", async () => {
  const history = JSON.stringify([
    { role: "assistant", content: [{ type: "text", text: "press and hold these ordinary selectable words" }], provider: "test", model: "test", timestamp: 1, stopReason: "stop" },
    { role: "user", content: "mine", timestamp: 2 },
  ]);
  const app = await launch({ "harness.scenario": "history", "harness.history": history });
  await app.press("id:sidebar-pip");
  await app.waitFor("id:pip-sms-bubble");

  await app.press("id:pip-sms-bubble");
  await app.wait(450);
  expect(app.shows("id:pip-longpress-focus-layer")).toBe(false);
  expect(app.shows("id:pip-message-menu")).toBe(false);

  await app.drag("id:pip-sms-bubble", { x: 24, y: 0 });
  await app.wait(450);
  expect(app.shows("id:pip-longpress-focus-layer")).toBe(false);
  expect(app.shows("id:pip-message-menu")).toBe(false);

  await app.longPress("id:pip-sms-bubble");
  await app.waitFor("id:pip-longpress-focus-layer");
  await app.waitFor("id:pip-tapback-capsule");
  expect(app.shows("id:pip-menu-reply")).toBe(false);
  expect(app.shows("id:pip-message-menu")).toBe(false);
  expectMenuInsideWindow(app.layout("id:pip-tapback-capsule")!, 1180, 1100);
  expect(app.count("id:pip-sms-bubble")).toBe(0);
  await app.press("id:pip-tapback-👍");
  await app.waitUntil(() => !app.shows("id:pip-longpress-focus-layer"));
  expect(app.shows("id:pip-message-tapback")).toBe(true);
  expect(app.count("id:pip-sms-bubble")).toBe(1);

  await app.longPress("id:message-bubble");
  await app.waitFor("id:pip-longpress-focus-layer");
  await app.waitFor("id:pip-tapback-capsule");
  expect(app.shows("id:pip-menu-reply")).toBe(false);
  expect(app.shows("id:pip-message-menu")).toBe(false);
  expectMenuInsideWindow(app.layout("id:pip-tapback-capsule")!, 1180, 1100);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:pip-longpress-focus-layer"));
});

test("a quote reply in a reloaded persona history is restored without exposing the wire tag", async () => {
  const wire = '<pipi-reply target="a:1#b0" author="Pip" side="left">Target answer.</pipi-reply>\n\nrestored reply words';
  const history = JSON.stringify([
    { role: "assistant", content: [{ type: "text", text: "Target answer." }], provider: "test", model: "test", timestamp: 1, stopReason: "stop" },
    { role: "user", content: wire, timestamp: 2 },
    { role: "assistant", content: [{ type: "text", text: "Understood." }], provider: "test", model: "test", timestamp: 3, stopReason: "stop" },
  ]);
  const app = await launch({ "harness.scenario": "history", "harness.history": history });
  await app.press("id:sidebar-pip");
  await app.waitFor("id:pip-quote-preview");
  expect(app.shows("text:restored reply words")).toBe(true);
  expect(app.count("text:pipi-reply")).toBe(0);
  await app.press("id:pip-quote-preview");
  expect(app.shows("text:Target answer.")).toBe(true);
});

test("tapbacks toggle locally and Pip, emoji, and custom image stickers attach and remove without sending anything", async () => {
  const dataDir = tempDir("pipi-reply-test-data");
  const stickerFile = `${dataDir}/sticker-source.png`;
  const app = await launch({
    "harness.pickedImage": stickerFile,
    "harness.dataDir": dataDir,
    "harness.files": JSON.stringify({ [stickerFile]: "fake png bytes for copy" }),
  });
  await openPipWithReply(app);
  const bubblesBefore = app.count("id:message-bubble");

  await app.rightClick("id:pip-sms-bubble");
  await waitForPipMenu(app);
  await app.press("id:pip-tapback-❤️");
  await app.waitFor("id:pip-message-tapback");
  await app.waitUntil(() => !app.shows("id:pip-message-menu"));

  await app.rightClick("id:pip-sms-bubble");
  await waitForPipMenu(app);
  await app.press("id:pip-tapback-❤️");
  await app.waitUntil(() => !app.shows("id:pip-message-tapback"));
  await app.waitUntil(() => !app.shows("id:pip-message-menu"));

  await app.rightClick("id:pip-sms-bubble");
  await waitForPipMenu(app);
  await app.press("id:pip-menu-stickers");
  await app.waitFor("id:pip-sticker-panel");
  await app.press("id:pip-sticker-mood-happy");
  await app.waitFor("id:pip-message-sticker");
  await app.waitUntil(() => !app.shows("id:pip-message-menu"));
  await app.press("id:pip-message-sticker");
  await app.waitUntil(() => !app.shows("id:pip-message-sticker"));

  await app.rightClick("id:pip-sms-bubble");
  await waitForPipMenu(app);
  await app.press("id:pip-menu-stickers");
  await app.press("id:pip-sticker-emoji-😂");
  await app.waitFor("id:pip-message-sticker");
  await app.waitUntil(() => !app.shows("id:pip-message-menu"));

  await app.rightClick("id:pip-sms-bubble");
  await waitForPipMenu(app);
  await app.press("id:pip-menu-stickers");
  await app.press("id:pip-sticker-add-custom");
  await app.waitUntil(() => app.count("id:pip-message-sticker") >= 2);

  const stored = JSON.parse(app.storage()["pipi.message-interactions.v1"] ?? "{}") as {
    messages?: Record<string, Record<string, { stickers?: unknown[] }>>;
    customStickers?: { path?: string }[];
  };
  expect(Object.keys(stored.messages ?? {}).length).toBeGreaterThan(0);
  expect(stored.customStickers?.[0]?.path?.includes("/stickers/")).toBe(true);
  expect(app.count("id:message-bubble")).toBe(bubblesBefore);

});


test("pure image user messages expose persona actions and focus without an empty text bubble", async () => {
  const png = PNG_1X1;
  const history = JSON.stringify([
    { role: "user", content: [{ type: "image", data: png, mimeType: "image/png" }], timestamp: 1 },
  ]);
  const app = await launch({ "harness.scenario": "history", "harness.history": history });
  await app.press("id:sidebar-pip");
  await app.waitFor("id:message-image");
  expect(app.count("id:pip-message-actions")).toBeGreaterThan(0);
  expectMediaActionStrip(app, "id:message-image");

  await app.rightClick("id:message-image");
  await waitForPipMenu(app);
  await app.press("id:pip-tapback-❤️");
  await app.waitFor("id:pip-message-tapback");
  await app.waitUntil(() => !app.shows("id:pip-message-menu"));

  await app.rightClick("id:message-image");
  await waitForPipMenu(app);
  await app.press("id:pip-menu-reply");
  await waitForReplyFocus(app);
  expect(app.shows("id:pip-reply-focus-text-bubble")).toBe(false);
  await app.keyboard.press("escape");
});


test("menus on an image-plus-text user message anchor to the text bubble while reply lifts the whole cluster", async () => {
  const image = { type: "image", data: PNG_1X1, mimeType: "image/png" };
  const history = JSON.stringify([
    { role: "assistant", content: [{ type: "text", text: "Send me anything." }], provider: "test", model: "test", timestamp: 1, stopReason: "stop" },
    { role: "user", content: [{ type: "text", text: "look at this screenshot" }, image], timestamp: 2 },
    { role: "assistant", content: [{ type: "text", text: "Got it." }], provider: "test", model: "test", timestamp: 3, stopReason: "stop" },
  ]);
  const app = await launch({ "harness.scenario": "history", "harness.history": history });
  await app.press("id:sidebar-pip");
  await app.waitFor("id:message-image");
  await app.waitFor("id:message-bubble");
  const imageBox = app.layout("id:message-image")!;
  const bubble = app.layout("id:message-bubble")!;
  expect(imageBox.y + imageBox.height).toBeLessThanOrEqual(bubble.y);

  // Long-press focus lifts the whole image-plus-text cluster; its capsule seats
  // ten points above that lifted cluster and aligns to the outgoing bubble's right edge.
  await app.longPress("id:message-bubble");
  await app.waitFor("id:pip-longpress-focus-layer");
  await app.waitFor("id:pip-tapback-capsule");
  expect(app.shows("id:pip-message-menu")).toBe(false);
  const capsule = app.layout("id:pip-tapback-capsule")!;
  const lifted = app.layout("id:pip-longpress-focus-bubble")!;
  expect(capsule.y + capsule.height).toBeLessThanOrEqual(lifted.y - 7);
  expect(Math.abs(capsule.x + capsule.width - (lifted.x + lifted.width))).toBeLessThanOrEqual(2);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:pip-longpress-focus-layer"));

  // The ... menu keeps its side seat beside the bubble, centered on the bubble.
  await app.press("id:message-bubble >> id:pip-message-actions");
  await waitForPipMenu(app);
  const menu = app.layout("id:pip-message-menu")!;
  expectMenuInsideWindow(menu, 1180, 1100);
  expect(menu.x + menu.width).toBeLessThanOrEqual(bubble.x - 7);
  expect(near(menu.y + menu.height / 2, bubble.y + bubble.height / 2)).toBe(true);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:pip-message-menu"));

  // Reply focus still measures the whole cluster: images and bubble veil, and
  // the lift lands where the cluster stood.
  await app.rightClick("id:message-bubble");
  await waitForPipMenu(app);
  await app.press("id:pip-menu-reply");
  await waitForReplyFocus(app);
  expect(app.count("id:message-image")).toBe(0);
  expect(app.count("id:message-bubble")).toBe(0);
  const focus = app.layout("id:pip-reply-focus-bubble")!;
  expect(near(focus.y, imageBox.y)).toBe(true);
  expect(focus.y + focus.height).toBeGreaterThanOrEqual(bubble.y + bubble.height - 1);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:pip-reply-focus-layer"));
  expect(app.count("id:message-bubble")).toBe(1);
  expect(app.count("id:message-image")).toBe(1);
});

test("menus on an image-only user message anchor to the media block", async () => {
  const image = { type: "image", data: PNG_1X1, mimeType: "image/png" };
  const history = JSON.stringify([
    { role: "assistant", content: [{ type: "text", text: "Send me anything." }], provider: "test", model: "test", timestamp: 1, stopReason: "stop" },
    { role: "user", content: [image], timestamp: 2 },
    { role: "assistant", content: [{ type: "text", text: "Got it." }], provider: "test", model: "test", timestamp: 3, stopReason: "stop" },
  ]);
  const app = await launch({ "harness.scenario": "history", "harness.history": history });
  await app.press("id:sidebar-pip");
  await app.waitFor("id:message-image");
  expect(app.count("id:message-bubble")).toBe(0);
  const imageBox = app.layout("id:message-image")!;

  // With no text bubble the media node is the anchor: the menu seats beside it.
  await app.rightClick("id:message-image");
  await waitForPipMenu(app);
  const menu = app.layout("id:pip-message-menu")!;
  expectMenuInsideWindow(menu, 1180, 1100);
  expect(menu.x + menu.width).toBeLessThanOrEqual(imageBox.x - 7);
  expect(near(menu.y + menu.height / 2, imageBox.y + imageBox.height / 2)).toBe(true);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:pip-message-menu"));
});

test("file-only user messages never quote or focus their attachment wire markup", async () => {
  const attachment = '<attachment path="/tmp/review.png" kind="image" mime="image/png" size="12" />';
  const history = JSON.stringify([{ role: "user", content: attachment, timestamp: 1 }]);
  const app = await launch({ "harness.scenario": "history", "harness.history": history });
  await app.press("id:sidebar-pip");
  await app.waitFor("id:media-file-card");
  expect(app.count("id:pip-message-actions")).toBeGreaterThan(0);
  expectMediaActionStrip(app, "id:media-file-card");

  await app.press("id:pip-message-actions");
  await waitForPipMenu(app);
  await app.press("id:pip-menu-reply");
  await waitForReplyFocus(app);
  expect(app.shows("id:composer-reply-strip")).toBe(false);
  expect(app.count("text:<attachment")).toBe(0);
  expect(app.shows("id:pip-reply-focus-text-bubble")).toBe(false);
  await app.keyboard.press("escape");
});

test("stored tapbacks and stickers are restored when a persona conversation is opened again", async () => {
  const stored = JSON.stringify({
    version: 1,
    messages: {
      "default:s_fake_2": {
        "a:1#b0": {
          tapback: "❤️",
          stickers: [{ id: "restored", kind: "emoji", emoji: "😂", rotation: -3 }],
        },
      },
    },
    customStickers: [],
  });
  const history = JSON.stringify([
    { role: "assistant", content: [{ type: "text", text: "Target answer." }], provider: "test", model: "test", timestamp: 1, stopReason: "stop" },
  ]);
  const app = await launch({ "harness.scenario": "history", "harness.history": history, "pipi.message-interactions.v1": stored });
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Target answer.");
  await app.waitFor("id:pip-message-tapback");
  expect(app.shows("id:pip-message-sticker")).toBe(true);
});

test("a tapback on a clustered bubble keeps the cluster compact, and removing it changes nothing", async () => {
  const history = JSON.stringify([
    {
      role: "assistant",
      content: [{ type: "text", text: "First bubble.\n\nSecond bubble.\n\nThird bubble." }],
      provider: "test",
      model: "test",
      timestamp: 1,
      stopReason: "stop",
    },
  ]);
  const app = await launch({ "harness.scenario": "history", "harness.history": history });
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Third bubble.");
  const first = "id:pip-sms-bubble >> nth=0";
  const second = "id:pip-sms-bubble >> nth=1";
  const before = await reactAndExpectCompactCluster(app, first, second);

  await app.rightClick(second);
  await waitForPipMenu(app);
  await app.press("id:pip-tapback-❤️");
  await app.waitUntil(() => !app.shows("id:pip-message-tapback"));
  await app.wait(120);
  const box = app.layout(second)!;
  expect(Math.abs(box.y - before.y)).toBeLessThan(1);
});

test("a tapback on a consecutive outgoing bubble keeps the cluster compact", async () => {
  const history = JSON.stringify([
    { role: "user", content: "First outgoing.", timestamp: 1 },
    { role: "user", content: "Second outgoing.", timestamp: 2 },
  ]);
  const app = await launch({ "harness.scenario": "history", "harness.history": history });
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Second outgoing.");
  const second = "id:message-bubble >> nth=1";
  await reactAndExpectCompactCluster(app, "id:message-bubble >> nth=0", second);
});

test("a tapback on a consecutive media bubble keeps the cluster compact", async () => {
  const png = PNG_1X1;
  const image = (alt: string) => `![${alt}](data:image/png;base64,${png})`;
  const history = JSON.stringify([
    {
      role: "assistant",
      content: [{ type: "text", text: `${image("one")}\n\n${image("two")}` }],
      provider: "test",
      model: "test",
      timestamp: 1,
      stopReason: "stop",
    },
  ]);
  const app = await launch({ "harness.scenario": "history", "harness.history": history });
  await app.press("id:sidebar-pip");
  await app.waitUntil(() => app.count("id:pip-sms-bubble") >= 2);
  await app.wait(300);
  const first = "id:pip-sms-bubble >> nth=0";
  const second = "id:pip-sms-bubble >> nth=1";
  await reactAndExpectCompactCluster(app, first, second, true);
});

test("a tapback on a consecutive outgoing media bubble keeps the cluster compact", async () => {
  const image = { type: "image", data: PNG_1X1, mimeType: "image/png" };
  const history = JSON.stringify([
    { role: "user", content: [image], timestamp: 1 },
    { role: "user", content: [image], timestamp: 2 },
  ]);
  const app = await launch({ "harness.scenario": "history", "harness.history": history });
  await app.press("id:sidebar-pip");
  await app.waitUntil(() => app.count("id:message-image") >= 2);
  const first = "id:message-image >> nth=0";
  const second = "id:message-image >> nth=1";
  await reactAndExpectCompactCluster(app, first, second);
});

test("clicking a quote preview scrolls the anchored original message back into view", async () => {
  const messages: unknown[] = [
    { role: "assistant", content: [{ type: "text", text: "Original target answer." }], provider: "test", model: "test", timestamp: 1, stopReason: "stop" },
  ];
  for (let i = 0; i < 28; i++) {
    messages.push(
      { role: "user", content: `filler question ${i}`, timestamp: 10 + i * 3 },
      { role: "assistant", content: [{ type: "text", text: `filler answer ${i}\n\n${"Enough words to fill the conversation. ".repeat(4)}` }], provider: "test", model: "test", timestamp: 11 + i * 3, stopReason: "stop" },
    );
  }
  messages.push({
    role: "user",
    content: '<pipi-reply target="a:1#b0" author="Pip" side="left">Original target answer.</pipi-reply>\n\nback to the first answer',
    timestamp: 200,
  });
  const app = await launch({ "harness.scenario": "history", "harness.history": JSON.stringify(messages) });
  await app.press("id:sidebar-pip");
  await app.waitFor("id:pip-quote-preview");
  const before = app.layout("text:Original target answer.");
  expect(before).toBeTruthy();
  await app.press("id:pip-quote-preview");
  if (!(await realPlatform(app))) {
    await app.waitUntil(() => {
      const after = app.layout("text:Original target answer.");
      return Boolean(after && before && after.y < before.y - 160);
    });
  } else {
    await app.waitFor("text:Jump to latest");
  }
});

test("focus keeps rich markdown and wrap-boundary incoming bubbles on the same box", async () => {
  const rich = [
    "**Release checklist** with `inline code` and enough prose to make the first paragraph wrap close to the bubble boundary in the transcript.",
    "",
    "1. Verify the **signed** macOS build and the `notarization` ticket.",
    "2. Compare every returned width and height before the reply lift.",
    "3. Keep the same line breaks, padding, radius, and typography in the lifted copy.",
  ].join("\n");
  const boundary = "汉".repeat(432);

  const check = async (text: string, boundaryCanary = false) => {
    const history = JSON.stringify([
      { role: "assistant", content: [{ type: "text", text }], provider: "test", model: "test", timestamp: 1, stopReason: "stop" },
    ]);
    const app = await launch({ "harness.scenario": "history", "harness.history": history });
    await app.press("id:sidebar-pip");
    await app.waitFor("id:pip-sms-bubble");
    const count = app.count("id:pip-sms-bubble");
    const selector = count === 1 ? "id:pip-sms-bubble" : `id:pip-sms-bubble >> nth=${count - 1}`;
    const before = app.layout(selector)!;
    expect(before).toBeTruthy();
    if (boundaryCanary) {
      expect(Math.abs(before.width - 576)).toBeLessThanOrEqual(0.51);
      if (!(await realPlatform(app))) expect(before.height).toBe(161);
    }

    await app.rightClick(selector);
    await waitForPipMenu(app);
    await app.press("id:pip-menu-reply");
    await waitForReplyFocus(app);
    const copy = app.layout("id:pip-reply-focus-bubble")!;
    const textCopy = app.layout("id:pip-reply-focus-text-bubble")!;
    for (const box of [copy, textCopy]) {
      expect(Math.abs(box.x - before.x)).toBeLessThanOrEqual(1);
      expect(Math.abs(box.y - before.y)).toBeLessThanOrEqual(1);
      expect(Math.abs(box.width - before.width)).toBeLessThanOrEqual(1);
      expect(Math.abs(box.height - before.height)).toBeLessThanOrEqual(1);
    }
  };

  await check(rich);
  await check(boundary, true);
});

test("focus veils the original, coincides with it exactly, and restores it on exit", async () => {
  const app = await launch();
  await openPipWithReply(app);
  expect(app.count("id:pip-sms-bubble")).toBe(1);
  const before = app.layout("id:pip-sms-bubble")!;
  expect(before.hidden).toBe(false);

  await app.rightClick("id:pip-sms-bubble");
  await waitForPipMenu(app);
  await app.press("id:pip-menu-reply");
  await waitForReplyFocus(app);

  // One object: the transcript original is veiled while its replica carries the focus —
  // the bubble's test id leaves the tree entirely, and the replica sits exactly where it sat.
  expect(app.count("id:pip-sms-bubble")).toBe(0);
  const copy = app.layout("id:pip-reply-focus-bubble")!;
  expect(copy).toBeTruthy();
  expect(Math.abs(copy.x - before.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(copy.y - before.y)).toBeLessThanOrEqual(1);
  expect(Math.abs(copy.width - before.width)).toBeLessThanOrEqual(1);
  expect(app.shows("id:pip-reply-focus-text-bubble")).toBe(true);

  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:pip-reply-focus-layer"));
  expect(app.count("id:pip-sms-bubble")).toBe(1);
  const restored = app.layout("id:pip-sms-bubble")!;
  expect(Math.abs(restored.y - before.y)).toBeLessThanOrEqual(1);
});

test("the focus replica tracks the conversation when it scrolls", async () => {
  const messages: unknown[] = [
    { role: "assistant", content: [{ type: "text", text: "The very first answer." }], provider: "test", model: "test", timestamp: 1, stopReason: "stop" },
  ];
  for (let i = 0; i < 20; i++) {
    messages.push(
      { role: "user", content: `filler question ${i}`, timestamp: 10 + i * 3 },
      { role: "assistant", content: [{ type: "text", text: `filler answer ${i}\n\n${"Enough words to fill the conversation. ".repeat(4)}` }], provider: "test", model: "test", timestamp: 11 + i * 3, stopReason: "stop" },
    );
  }
  const app = await launch({ "harness.scenario": "history", "harness.history": JSON.stringify(messages) });
  await app.press("id:sidebar-pip");
  await app.waitFor("text:filler answer 19");
  const count = app.count("id:pip-sms-bubble");
  expect(count).toBeGreaterThan(10);
  const target = `id:pip-sms-bubble >> nth=${count - 1}`;

  await app.rightClick(target);
  await waitForPipMenu(app);
  await app.press("id:pip-menu-reply");
  await waitForReplyFocus(app);
  expect(app.count("id:pip-sms-bubble")).toBe(count - 1);

  // The replica moves with the scrolled conversation by the same delta as a sibling row.
  const copyBefore = app.layout("id:pip-reply-focus-bubble")!;
  const refBefore = app.layout("text:filler answer 18")!;
  expect(refBefore).toBeTruthy();
  await app.scroll("label:Conversation", -60);
  if (!(await realPlatform(app))) {
    await app.waitUntil(() => {
      const moved = app.layout("text:filler answer 18");
      return Boolean(moved && refBefore && Math.abs(moved.y - refBefore.y) > 40);
    });
    const copyAfter = app.layout("id:pip-reply-focus-bubble")!;
    const refAfter = app.layout("text:filler answer 18")!;
    const copyDelta = copyAfter.y - copyBefore.y;
    const refDelta = refAfter.y - refBefore.y;
    expect(Math.abs(copyDelta)).toBeGreaterThan(40);
    expect(Math.abs(copyDelta - refDelta)).toBeLessThanOrEqual(2);
  } else {
    await app.wait(250);
    expect(app.shows("id:pip-reply-focus-layer")).toBe(true);
  }

  const veiledCount = app.count("id:pip-sms-bubble");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:pip-reply-focus-layer"));
  expect(app.count("id:pip-sms-bubble")).toBe(veiledCount + 1);
});

test("reopening the message menu during its exit keeps it alive and actionable", async () => {
  const app = await launch();
  await openPipWithReply(app);

  await app.rightClick("id:pip-sms-bubble");
  await waitForPipMenu(app);
  await app.keyboard.press("escape");
  await app.wait(40);
  await app.rightClick("id:pip-sms-bubble");
  await waitForPipMenu(app);

  expect(app.count("id:pip-message-menu")).toBe(1);
  await app.press("id:pip-menu-reply");
  await waitForReplyFocus(app);
  expect(app.shows("id:pip-reply-focus-layer")).toBe(true);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:pip-reply-focus-layer"));
});

test("reduced motion focuses and restores instantly with the same continuity state", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 1100,
    platform: "macos",
    locale: "en-US",
    clock: {},
    reducedMotion: true,
    storage: { "harness.scenario": "stream", "harness.reply": "Target answer." },
  });
  await openPipWithReply(app);
  await app.rightClick("id:pip-sms-bubble");
  await waitForPipMenu(app);
  await app.press("id:pip-menu-reply");
  await waitForReplyFocus(app);
  expect(app.count("id:pip-sms-bubble")).toBe(0);
  expect(app.shows("id:composer-reply-strip")).toBe(false);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:pip-reply-focus-layer"));
  expect(app.count("id:pip-sms-bubble")).toBe(1);
});

test("ordinary coding sessions keep their native menu and no persona interaction chrome", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.type("label:Message", "plain coding message");
  await app.submit("label:Message");
  await app.waitFor("text:plain coding message");
  await app.rightClick("id:message-bubble");
  expect(app.shows("id:pip-message-menu")).toBe(false);
  expect(app.shows("id:composer-reply-strip")).toBe(false);
});

test("clicking outside the focused bubble exits reply focus across the pane while composer input is focused", async () => {
  const app = await launch();
  await openPipWithReply(app);

  let firstEntry = true;
  const enterFocus = async () => {
    if (firstEntry) {
      firstEntry = false;
      await app.rightClick("id:pip-sms-bubble");
    } else {
      await app.press("id:pip-sms-bubble >> id:pip-message-actions");
    }
    await waitForPipMenu(app);
    await app.press("id:pip-menu-reply");
    await waitForReplyFocus(app);
    await app.press("label:Message");
  };

  await enterFocus();
  const layer = app.layout("id:pip-reply-focus-layer")!;
  const bubble = app.layout("id:pip-reply-focus-bubble")!;
  const composer = app.layout("id:composer-column")!;
  expect(layer).toBeTruthy();
  expect(bubble).toBeTruthy();
  expect(composer).toBeTruthy();

  const rel = (absX: number, absY: number) => ({
    x: Math.round(absX - layer.x),
    y: Math.round(absY - layer.y),
  });

  // 1. Left of the focused bubble (same Y band)
  await app.press("id:pip-reply-focus-backdrop", { position: rel(layer.x + 12, bubble.y + bubble.height / 2) });
  await app.waitUntil(() => !app.shows("id:pip-reply-focus-layer"));

  // 2. Right of the focused bubble (same Y band)
  await enterFocus();
  await app.press("id:pip-reply-focus-backdrop", { position: rel(bubble.x + bubble.width + 60, bubble.y + bubble.height / 2) });
  await app.waitUntil(() => !app.shows("id:pip-reply-focus-layer"));

  // 3. Below the focused bubble (middle of the pane above Composer)
  await enterFocus();
  await app.press("id:pip-reply-focus-backdrop", { position: rel(layer.x + layer.width / 2, (bubble.y + bubble.height + composer.y) / 2) });
  await app.waitUntil(() => !app.shows("id:pip-reply-focus-layer"));

  // 4. Above the focused bubble
  await enterFocus();
  await app.press("id:pip-reply-focus-backdrop", { position: rel(layer.x + layer.width / 2, Math.max(layer.y + 80, bubble.y - 40)) });
  await app.waitUntil(() => !app.shows("id:pip-reply-focus-layer"));

  // 5. Left of composer-column (same Y band as composer)
  await enterFocus();
  await app.press("id:pip-reply-focus-backdrop", { position: rel(layer.x + 8, composer.y + composer.height / 2) });
  await app.waitUntil(() => !app.shows("id:pip-reply-focus-layer"));

  // 6. TopChrome empty area (top 20pt of the chat pane, clear of buttons and PersonaHeader)
  await enterFocus();
  await app.press("id:pip-reply-focus-backdrop", { position: rel(layer.x + 180, layer.y + 20) });
  await app.waitUntil(() => !app.shows("id:pip-reply-focus-layer"));

  // 7. Clicking the already-selected Super Agent in Sidebar clears reply focus
  await enterFocus();
  await app.press("id:sidebar-pip");
  await app.waitUntil(() => !app.shows("id:pip-reply-focus-layer"));

  // 8. Clicking ON the focused bubble itself does NOT exit reply focus
  await enterFocus();
  const bubbleCenter = rel(bubble.x + bubble.width / 2, bubble.y + bubble.height / 2);
  if (await realPlatform(app)) {
    try {
      await app.press("id:pip-reply-focus-backdrop", { position: bubbleCenter });
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || (error as { code?: string }).code !== "ERR_NSH_TEST_COVERED") throw error;
    }
  } else {
    await expect(app.press("id:pip-reply-focus-backdrop", { position: bubbleCenter })).rejects.toMatchObject({ code: "ERR_NSH_TEST_COVERED" });
  }
  await app.wait(150);
  expect(app.shows("id:pip-reply-focus-layer")).toBe(true);

  // 9. Clicking inside Composer Input keeps reply focus open so user can type and send
  await app.press("label:Message");
  await app.type("label:Message", "focused reply text");
  expect(app.shows("id:pip-reply-focus-layer")).toBe(true);
  await app.submit("label:Message");
  await app.waitUntil(() => !app.shows("id:pip-reply-focus-layer"));
  await app.waitFor("text:focused reply text");
}, 60_000);

test("clicking outside an outgoing focused bubble exits reply focus across the pane", async () => {
  const app = await launch();
  await openPipWithReply(app);

  const enterOutgoingReply = async () => {
    await app.rightClick("id:message-bubble");
    await waitForPipMenu(app);
    await app.press("id:pip-menu-reply");
    await waitForReplyFocus(app);
    await app.press("label:Message");
  };

  await enterOutgoingReply();
  const layer = app.layout("id:pip-reply-focus-layer")!;
  const outBubble = app.layout("id:pip-reply-focus-bubble")!;
  const composer = app.layout("id:composer-column")!;
  expect(layer).toBeTruthy();
  expect(outBubble).toBeTruthy();
  const rel = (absX: number, absY: number) => ({
    x: Math.round(absX - layer.x),
    y: Math.round(absY - layer.y),
  });

  await app.press("id:pip-reply-focus-backdrop", { position: rel(layer.x + 12, outBubble.y + outBubble.height / 2) });
  await app.waitUntil(() => !app.shows("id:pip-reply-focus-layer"));

  await enterOutgoingReply();
  await app.press("id:pip-reply-focus-backdrop", { position: rel(outBubble.x + outBubble.width + 8, outBubble.y + outBubble.height / 2) });
  await app.waitUntil(() => !app.shows("id:pip-reply-focus-layer"));

  await enterOutgoingReply();
  await app.press("id:pip-reply-focus-backdrop", { position: rel(layer.x + layer.width / 2, (outBubble.y + outBubble.height + composer.y) / 2) });
  await app.waitUntil(() => !app.shows("id:pip-reply-focus-layer"));

  await enterOutgoingReply();
  await app.press("id:pip-reply-focus-backdrop", { position: rel(layer.x + layer.width / 2, Math.max(layer.y + 80, outBubble.y - 40)) });
  await app.waitUntil(() => !app.shows("id:pip-reply-focus-layer"));
}, 60_000);

test("clicking outside a long-press focused bubble exits long-press focus across the pane", async () => {
  const app = await launch();
  await openPipWithReply(app);

  await app.longPress("id:pip-sms-bubble");
  await app.waitFor("id:pip-longpress-focus-layer");
  await app.wait(180);
  const lpLayer = app.layout("id:pip-longpress-focus-layer")!;
  const lpBubble = app.layout("id:pip-longpress-focus-bubble")!;
  const composer = app.layout("id:composer-column")!;
  const lpRel = (absX: number, absY: number) => ({
    x: Math.round(absX - lpLayer.x),
    y: Math.round(absY - lpLayer.y),
  });
  await app.press("id:pip-longpress-focus-backdrop", { position: lpRel(lpLayer.x + 12, lpBubble.y + lpBubble.height / 2) });
  await app.waitUntil(() => !app.shows("id:pip-longpress-focus-layer"));

  await app.longPress("id:pip-sms-bubble");
  await app.waitFor("id:pip-longpress-focus-layer");
  await app.wait(180);
  await app.press("id:pip-longpress-focus-backdrop", { position: lpRel(lpBubble.x + lpBubble.width + 60, lpBubble.y + lpBubble.height / 2) });
  await app.waitUntil(() => !app.shows("id:pip-longpress-focus-layer"));

  await app.longPress("id:pip-sms-bubble");
  await app.waitFor("id:pip-longpress-focus-layer");
  await app.wait(180);
  await app.press("id:pip-longpress-focus-backdrop", { position: lpRel(lpLayer.x + lpLayer.width / 2, (lpBubble.y + lpBubble.height + composer.y) / 2) });
  await app.waitUntil(() => !app.shows("id:pip-longpress-focus-layer"));

  await app.longPress("id:pip-sms-bubble");
  await app.waitFor("id:pip-longpress-focus-layer");
  await app.wait(180);
  await app.press("id:sidebar-pip");
  await app.waitUntil(() => !app.shows("id:pip-longpress-focus-layer"));
}, 60_000);
