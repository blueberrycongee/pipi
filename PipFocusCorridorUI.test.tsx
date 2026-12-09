import { expect, open, test } from "nsh/test";

const LONG_ANSWER = Array.from(
  { length: 18 },
  (_, i) => `Paragraph ${i + 1} with enough words to wrap and make the bubble tall for the focus corridor test.`,
).join("\n\n");

let drawn: boolean | undefined;

async function realPlatform(app: Awaited<ReturnType<typeof open>>) {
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

async function launchHistory(messages: unknown[], width = 900, height = 640) {
  const app = await open("./Harness.tsx", {
    width,
    height,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: { "harness.scenario": "history", "harness.history": JSON.stringify(messages) },
  });
  await app.press("id:sidebar-pip");
  return app;
}

async function replyFocusFirstBubble(app: Awaited<ReturnType<typeof open>>, selector: string) {
  await app.rightClick(selector);
  await app.waitFor("id:pip-message-menu");
  await app.wait(180);
  await app.press("id:pip-menu-reply");
  await app.waitFor("id:pip-reply-focus-layer");
}

test("an overflowing reply focus locks to the corridor, starts scrolled at the reading anchor, and isolates inner scrolling", async () => {
  const app = await launchHistory([
    { role: "assistant", content: [{ type: "text", text: LONG_ANSWER }], provider: "test", model: "test", timestamp: 1, stopReason: "stop" },
  ]);
  await app.waitFor("id:pip-sms-bubble");
  const original = app.layout("id:pip-sms-bubble")!;
  const firstLine = "text:Paragraph 1 with enough words to wrap and make the bubble tall for the focus corridor test.";
  const firstBefore = app.layout(firstLine)!;

  await replyFocusFirstBubble(app, "id:pip-sms-bubble");
  await app.waitFor("id:pip-reply-focus-scroll");
  await app.wait(420);

  expect(app.count("id:pip-sms-bubble")).toBe(0);
  const scroll = app.layout("id:pip-reply-focus-scroll")!;
  const bubble = app.layout("id:pip-reply-focus-bubble")!;
  expect(scroll.height).toBe(bubble.height);
  expect(scroll.height).toBeGreaterThanOrEqual(160);
  expect(scroll.height).toBeLessThan(original.height);
  expect(app.shows("id:pip-reply-focus-scroll-clip")).toBe(true);

  // The internal scroller is pre-anchored upward instead of starting at line one:
  // this is the zero-eye-travel handoff for a bubble whose top began offscreen.
  const firstAfter = app.layout(firstLine)!;
  if (!(await realPlatform(app))) {
    expect(Math.abs(firstBefore.y - firstAfter.y)).toBeLessThanOrEqual(1);
    expect(scroll.y - firstAfter.y).toBeGreaterThan(120);
  }

  await app.scroll("id:pip-reply-focus-scroll", -240);
  await app.wait(120);
  expect(app.shows("id:pip-reply-focus-layer")).toBe(true);
  expect(app.shows("id:pip-reply-focus-scroll")).toBe(true);

  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:pip-reply-focus-layer"));
  expect(app.count("id:pip-sms-bubble")).toBe(1);
});

test("composer growth re-measures the reply corridor live", async () => {
  const app = await launchHistory([
    { role: "assistant", content: [{ type: "text", text: LONG_ANSWER }], provider: "test", model: "test", timestamp: 1, stopReason: "stop" },
  ]);
  await app.waitFor("id:pip-sms-bubble");
  await replyFocusFirstBubble(app, "id:pip-sms-bubble");
  await app.waitFor("id:pip-reply-focus-scroll");
  await app.wait(420);
  const before = app.layout("id:pip-reply-focus-scroll")!.height;

  await app.paste("label:Message", { text: "one\ntwo\nthree\nfour\nfive" });
  await app.waitUntil(() => {
    const height = app.layout("id:pip-reply-focus-scroll")?.height ?? before;
    return height < before - 40;
  });
  expect(app.layout("id:pip-reply-focus-scroll")!.height).toBeLessThan(before - 40);

  await app.clear("label:Message");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:pip-reply-focus-layer"));
});

test("a folded long user bubble expands naturally inside reply focus", async () => {
  const longUser = Array.from({ length: 36 }, (_, i) => `Line ${i + 1} of a very long user message that should expand inside focus.`).join("\n");
  const app = await launchHistory([{ role: "user", content: longUser, timestamp: 1 }]);
  await app.waitFor("id:message-bubble");
  const folded = app.layout("id:message-bubble")!;

  await replyFocusFirstBubble(app, "id:message-bubble");
  await app.waitFor("id:pip-reply-focus-scroll");
  await app.wait(420);

  const expanded = app.layout("id:pip-reply-focus-scroll")!;
  expect(expanded.height).toBeGreaterThan(folded.height + 120);
  expect(app.count("id:message-bubble")).toBe(0);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:pip-reply-focus-layer"));
  expect(app.count("id:message-bubble")).toBe(1);
});
