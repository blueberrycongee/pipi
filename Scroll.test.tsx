// Scroll behavior while a reply streams: the view follows the reply until the
// reader scrolls up, then holds where they left it however the reply grows
// (never pulled back to the end); the jump pill, or scrolling back down to the
// end, follows again.
//
//   nsh test Scroll.test.tsx --target macos    # on the real list
//
// The pill shows only for a reader the view has been released to, so it is
// what tells a view that holds from one pulled back to the end.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const launch = (scenario = "stream") =>
  open("./Harness.tsx", { width: 1180, height: 780, platform: "macos", locale: "en-US", storage: { "harness.scenario": scenario } });

const PILL = "label:Scroll to bottom";

async function streamTo(app: App, part: number) {
  await app.waitFor("text:What are we building?");
  await app.type("label:Message", "make a long plan");
  await app.submit("label:Message");
  await app.waitFor(`text:Part ${part} of the plan`, { timeout: 20000 });
}

test("scrolling up while a reply streams releases the view, and it holds", async () => {
  const app = await launch();
  await streamTo(app, 8);
  expect(app.shows(PILL)).toBe(false); // following: at the end

  await app.scroll("label:Conversation", -400);
  await app.waitFor(PILL, { timeout: 2000 });
  // The reply keeps growing; the view is not pulled back.
  for (let i = 0; i < 6; i++) {
    await app.wait(350);
    expect(app.shows(PILL)).toBe(true);
  }

  // The pill goes to the end and follows again: the reply grows, the view stays at its end.
  await app.press(PILL);
  for (let i = 0; i < 4; i++) {
    await app.wait(350);
    expect(app.shows(PILL)).toBe(false);
  }
}, 60000);

test("a small upward scroll also releases the view", async () => {
  const app = await launch();
  await streamTo(app, 10); // enough reply for the conversation to overflow the window
  await app.scroll("label:Conversation", -60);
  await app.waitFor(PILL, { timeout: 2000 });
  for (let i = 0; i < 6; i++) {
    await app.wait(350);
    expect(app.shows(PILL)).toBe(true);
  }
}, 60000);

test("a fold pressed while a short reply streams shows no pill: there is nothing below to jump to", async () => {
  const app = await launch("slow");
  await app.waitFor("text:What are we building?");
  await app.type("label:Message", "make a plan");
  await app.submit("label:Message");
  await app.waitFor("text:Read package.json", { timeout: 20000 });
  await app.press("text:Read package.json");
  for (let i = 0; i < 4; i++) {
    await app.wait(350);
    expect(app.shows(PILL)).toBe(false);
  }
}, 60000);

test("scrolling back down to the end follows again", async () => {
  const app = await launch();
  await streamTo(app, 8);
  await app.scroll("label:Conversation", -400);
  await app.waitFor(PILL, { timeout: 2000 });
  await app.wait(400);
  await app.scroll("label:Conversation", 4000);
  for (let i = 0; i < 5; i++) {
    await app.wait(350);
    expect(app.shows(PILL)).toBe(false);
  }
}, 60000);

test("spring-back at the streaming end keeps following", async () => {
  for (let attempt = 0; attempt < 4; attempt++) {
    const app = await launch();
    await streamTo(app, 8);
    await app.scroll("label:Conversation", -400);
    await app.waitFor(PILL, { timeout: 2000 });
    await app.wait(400);
    let following = false;
    for (let n = 0; n < 4 && !following; n++) {
      await app.scroll("label:Conversation", 4000);
      await app.wait(500);
      following = !app.shows(PILL);
    }
    expect(following).toBe(true);
  }
}, 180000);

const PHONE_PART24 = "text:Part 24 of the plan";
const PHONE_PART20 = "text:Part 20 of the plan";

async function openPhoneLongHistory(app: App) {
  await app.waitFor("text:What are we building?");
  await app.press("label:Show sidebar");
  await app.waitFor("id:sidebar-drawer");
  await app.press("text:Look around and tell me what this project is >> nth=0");
  await app.waitFor(PHONE_PART24, { timeout: 10000 });
  await app.wait(150);
}

const phoneLongHarness = () =>
  open("./Harness.tsx", {
    width: 390,
    height: 844,
    platform: "ios",
    locale: "en-US",
    storage: { "harness.scenario": "welcome", "harness.long": "1" },
  });

test("a phone keyboard contraction pushes a followed tail up with the composer", async () => {
  const app = await phoneLongHarness();
  await openPhoneLongHistory(app);
  const before = app.layout(PHONE_PART24)!;
  expect(before.clipped).toBe(false);

  // Headless has no software keyboard of its own; shrinking the phone viewport is
  // the same pane contraction `env(keyboard-inset-height)` gives Chat on device.
  await app.setViewport(390, 544);
  await app.waitUntil(() => {
    const after = app.layout(PHONE_PART24);
    return Boolean(after && !after.clipped && Math.abs(before.y - after.y - 300) <= 2);
  });
  expect(app.shows(PILL)).toBe(false);
}, 30000);

test("a phone keyboard contraction pushes history by the keyboard delta so lower rows stay readable", async () => {
  const app = await phoneLongHarness();
  await openPhoneLongHistory(app);
  await app.scroll("label:Conversation", -500);
  await app.waitFor(PILL, { timeout: 2000 });
  await app.wait(150);
  const before = app.layout(PHONE_PART20)!;
  expect(before.clipped).toBe(false);

  await app.setViewport(390, 544);
  await app.waitUntil(() => {
    const after = app.layout(PHONE_PART20);
    return Boolean(after && !after.clipped && Math.abs(before.y - after.y - 300) <= 2);
  });
  expect(app.shows(PILL)).toBe(true);
}, 30000);
