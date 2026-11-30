import { expect, open, test } from "nsh/test";
import { decodeLumGrid, lum } from "./dev/frames";

// Personal Agent's macOS Messages-style reply and bubble interactions.
//
//   nsh test PipReplyLook.test.tsx --target macos

const near = (a: number, b: number) => Math.abs(a - b) <= 0.51;

for (const colorScheme of ["light", "dark"] as const) {
  test(`quote reply focus, Liquid Glass menu, tapbacks and stickers ${colorScheme}`, async () => {
    const app = await open("./Harness.tsx", {
      width: 1180,
      height: 780,
      platform: "macos",
      locale: "en-US",
      colorScheme,
      clock: {},
      storage: { "harness.scenario": "stream", "harness.reply": "Target answer." },
    });
    await app.press("id:sidebar-pip");
    await app.waitFor("text:Hey, I'm Pip.");
    await app.type("label:Message", "first question");
    await app.submit("label:Message");
    await app.waitFor("text:Target answer.");
    await app.waitUntil(() => !app.shows("id:pip-typing-bubble"));
    await app.wait(250);

    await app.press("id:pip-sms-bubble >> id:pip-message-actions");
    await app.waitFor("id:pip-message-menu");
    await app.wait(180);
    await app.screenshot(`.nsh/shots/pip-message-menu-${colorScheme}.png`);

    await app.press("id:pip-tapback-❤️");
    await app.waitFor("id:pip-message-tapback");
    await app.waitUntil(() => !app.shows("id:pip-message-menu"));
    await app.press("id:pip-sms-bubble >> id:pip-message-actions");
    await app.waitFor("id:pip-message-menu");
    await app.press("id:pip-menu-stickers");
    await app.waitFor("id:pip-sticker-panel");
    await app.wait(160);
    await app.screenshot(`.nsh/shots/pip-sticker-panel-${colorScheme}.png`);
    await app.press("id:pip-sticker-mood-happy");
    await app.waitFor("id:pip-message-sticker");
    await app.waitUntil(() => !app.shows("id:pip-message-menu"));

    await app.press("id:pip-sms-bubble >> id:pip-message-actions");
    await app.waitFor("id:pip-message-menu");
    await app.press("id:pip-menu-reply");
    await app.waitFor("id:pip-reply-focus-layer");
    await app.wait(480);
    await app.screenshot(`.nsh/shots/pip-reply-focus-${colorScheme}.png`);
    expect(app.shows("id:composer-reply-strip")).toBe(false);

    await app.type("label:Message", "plain answer back");
    await app.submit("label:Message");
    await app.waitFor("id:pip-quote-preview");
    await app.waitUntil(() => !app.shows("id:pip-typing-bubble"));
    expect(app.count("text:pipi-reply")).toBe(0);

    await app.screenshot(`.nsh/shots/pip-reply-thread-${colorScheme}.png`);
  }, 60000);

  test(`a tapback keeps an incoming cluster compact without cell clipping ${colorScheme}`, async () => {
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
    const app = await open("./Harness.tsx", {
      width: 1180,
      height: 780,
      platform: "macos",
      locale: "en-US",
      colorScheme,
      clock: {},
      storage: {
        "harness.scenario": "history",
        "harness.history": history,
      },
    });
    await app.press("id:sidebar-pip");
    await app.waitFor("text:Third bubble.");
    const firstBefore = app.layout("id:pip-sms-bubble >> nth=0")!;
    const secondBefore = app.layout("id:pip-sms-bubble >> nth=1")!;
    expect(firstBefore).toBeTruthy();
    expect(secondBefore).toBeTruthy();

    await app.press("id:pip-message-actions >> nth=1");
    await app.waitFor("id:pip-message-menu");
    await app.press("id:pip-tapback-❤️");
    await app.waitFor("id:pip-message-tapback");
    await app.waitUntil(() => !app.shows("id:pip-message-menu"));
    await app.hover("id:sidebar-pip");
    await app.wait(250);

    expect(app.count("id:pip-sms-bubble")).toBe(3);
    const firstAfter = app.layout("id:pip-sms-bubble >> nth=0")!;
    const secondAfter = app.layout("id:pip-sms-bubble >> nth=1")!;
    const tapback = app.layout("id:pip-message-tapback")!;
    expect(near(firstAfter.y, firstBefore.y)).toBe(true);
    expect(near(secondAfter.y, secondBefore.y)).toBe(true);
    expect(near(secondAfter.y - (firstAfter.y + firstAfter.height), secondBefore.y - (firstBefore.y + firstBefore.height))).toBe(true);
    expect(tapback.clipped).toBe(false);
    expect(near(tapback.y, secondAfter.y - 12)).toBe(true);
    await app.screenshot(`.nsh/shots/pip-tapback-cluster-${colorScheme}.png`);
  }, 60000);

  test(`outgoing tapbacks stay compact over short and wide preceding bubbles ${colorScheme}`, async () => {
    const history = JSON.stringify([
      { role: "user", content: "short above", timestamp: 1 },
      { role: "user", content: "This lower bubble is deliberately wider so the tapback corner has empty air above it.", timestamp: 2 },
      { role: "user", content: "This wider upper bubble deliberately reaches across the next bubble's tapback corner.", timestamp: 3 },
      { role: "user", content: "short", timestamp: 4 },
    ]);
    const app = await open("./Harness.tsx", {
      width: 1180,
      height: 780,
      platform: "macos",
      locale: "en-US",
      colorScheme,
      clock: {},
      storage: { "harness.scenario": "history", "harness.history": history },
    });
    await app.press("id:sidebar-pip");
    await app.waitFor("text:short");
    const before = [0, 1, 2, 3].map((index) => app.layout(`id:message-bubble >> nth=${index}`)!);
    expect(before.every(Boolean)).toBe(true);

    await app.rightClick("id:message-bubble >> nth=1");
    await app.waitFor("id:pip-message-menu");
    await app.press("id:pip-tapback-👍");
    await app.waitFor("id:pip-message-tapback");
    await app.waitUntil(() => !app.shows("id:pip-message-menu"));
    await app.wait(120);

    await app.rightClick("id:message-bubble >> nth=3");
    await app.waitFor("id:pip-message-menu");
    await app.press("id:pip-tapback-👍");
    await app.waitUntil(() => app.count("id:pip-message-tapback") >= 2);
    await app.waitUntil(() => !app.shows("id:pip-message-menu"));
    await app.hover("id:sidebar-pip");
    await app.wait(250);

    const after = [0, 1, 2, 3].map((index) => app.layout(`id:message-bubble >> nth=${index}`)!);
    for (let index = 0; index < 4; index++) expect(near(after[index].y, before[index].y)).toBe(true);

    const openTapback = app.layout("id:pip-message-tapback >> nth=0")!;
    const collisionTapback = app.layout("id:pip-message-tapback >> nth=1")!;
    expect(openTapback.clipped).toBe(false);
    expect(collisionTapback.clipped).toBe(false);
    expect(near(openTapback.y, after[1].y - 12)).toBe(true);
    expect(near(collisionTapback.y, after[3].y - 12)).toBe(true);

    const overlapX = Math.min(collisionTapback.x + collisionTapback.width, after[2].x + after[2].width) - Math.max(collisionTapback.x, after[2].x);
    const overlapY = Math.min(collisionTapback.y + collisionTapback.height, after[2].y + after[2].height) - Math.max(collisionTapback.y, after[2].y);
    expect(overlapX).toBeGreaterThan(0);
    expect(overlapY).toBeGreaterThan(0);

    const probeX = collisionTapback.x + collisionTapback.width / 2;
    const probeY = collisionTapback.y + 5;
    expect(probeX).toBeGreaterThan(after[2].x + 1);
    expect(probeX).toBeLessThan(after[2].x + after[2].width - 1);
    expect(probeY).toBeGreaterThan(after[2].y + 1);
    expect(probeY).toBeLessThan(after[2].y + after[2].height - 1);

    const png = await app.screenshot(`.nsh/shots/pip-tapback-outgoing-cluster-${colorScheme}.png`);
    const grid = decodeLumGrid(png, 2);
    const scale = (grid.width * grid.step) / 1180;
    const at = (x: number, y: number) =>
      lum(
        grid,
        Math.min(grid.width - 1, Math.max(0, Math.round((x * scale) / grid.step))),
        Math.min(grid.height - 1, Math.max(0, Math.round((y * scale) / grid.step))),
      );
    const bubbleBlue = at(after[2].x + after[2].width - 8, after[2].y + after[2].height / 2);
    const badgeOverBubble = at(probeX, probeY);
    expect(Math.abs(badgeOverBubble - bubbleBlue)).toBeGreaterThan(12);
  }, 60000);
}
