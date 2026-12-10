// The phone composer's run-time pair of sends: the send button queues behind the
// reply, the steer button interrupts at its next step — a phone has no ⌘↵.
//
//   nsh test PhoneComposer.test.tsx --target macos   # writes .nsh/shots/phone-*.png
import { expect, open, test } from "nsh/test";
import { composerUsesNativeCaret } from "./views/Composer";

test("a narrow desktop composer shows Stop+Send side by side while running, and queues via mod+enter", async () => {
  const app = await open("./Harness.tsx", {
    width: 390,
    height: 844,
    platform: "macos",
    locale: "en-US",
    storage: { "harness.scenario": "slow" },
  });
  await app.waitFor("text:What are we building?");
  await app.type("label:Message", "make a long plan");
  await app.submit("label:Message");
  await app.waitFor("text:Part 3 of the plan", { timeout: 60000 });

  // While running with a draft: side-by-side `[⏹]` + `[↑]`; ⌘Enter queues, Send interrupts at the next step.
  await app.type("label:Message", "also update the readme");
  await app.waitFor("id:composer-stop");
  await app.waitFor("id:composer-send");
  await app.keyboard.press("mod+enter");
  await app.waitFor("text:also update the readme");
  await app.type("label:Message", "then run the tests");
  await app.press("label:Interrupt & send");
  await app.waitFor("text:then run the tests");
  // The screenshot draws on a real platform only (`--target macos`).
  try {
    await app.screenshot(".nsh/shots/phone-queue.png");
  } catch {
    // headless
  }
}, 90000);

const phoneHarness = (scenario = "history") =>
  open("./Harness.tsx", {
    width: 390,
    height: 844,
    platform: "ios",
    locale: "en-US",
    safeArea: { top: 59, bottom: 34 },
    storage: { "harness.scenario": scenario },
  });

const centerY = (box: { y: number; height: number }) => box.y + box.height / 2;

test("the phone coding composer aligns its hint with the native text and grows by whole lines", async () => {
  expect(composerUsesNativeCaret(false, false, false)).toBe(true);
  expect(composerUsesNativeCaret(false, true, false)).toBe(true);
  expect(composerUsesNativeCaret(true, true, true)).toBe(false);
  expect(composerUsesNativeCaret(true, true, false)).toBe(true);
  expect(composerUsesNativeCaret(true, false, false)).toBe(true);
  expect(composerUsesNativeCaret(true, false, true)).toBe(true);

  const app = await phoneHarness();
  await app.waitFor("label:Message");
  const docked = app.layout("id:composer-docked")!;
  expect(docked.height).toBe(60);
  expect(docked.y + docked.height).toBe(818);
  const input = app.layout("id:composer-input")!;
  const hint = app.layout("text:Ask Pi…")!;
  // The native editor's text container has no fragment inset; the app-drawn
  // hint sits exactly over that first glyph and on the same first-line box.
  expect(hint.x - input.x).toBe(0);
  expect(Math.abs(hint.y - input.y)).toBeLessThanOrEqual(1);
  expect(hint.height).toBe(22);

  await app.paste("id:composer-input", { text: "one\ntwo\nthree" });
  await app.waitUntil(() => (app.layout("id:composer-input")?.height ?? 0) >= 66);
  expect(app.shows("text:Ask Pi…")).toBe(false);
  expect(app.layout("id:composer-input")!.height).toBe(66);
}, 30000);

test("the phone persona capsule centers text and hint, keeps the native caret, and grows without padding jitter", async () => {
  const app = await phoneHarness();
  await app.waitFor("label:Show sidebar");
  await app.press("label:Show sidebar");
  await app.waitFor("id:sidebar-pip");
  await app.press("id:sidebar-pip");
  await app.waitFor("id:mobile-composer-field");

  const docked = app.layout("id:composer-docked")!;
  expect(docked.height).toBe(60);
  expect(docked.y + docked.height).toBe(818);
  const capsule = app.layout("id:mobile-composer-field")!;
  const input = app.layout("id:composer-input")!;
  const hint = app.layout("id:composer-placeholder")!;
  expect(input.height).toBe(22);
  expect(Math.abs(centerY(input) - centerY(capsule))).toBeLessThanOrEqual(1);
  expect(Math.abs(centerY(hint) - centerY(input))).toBeLessThanOrEqual(1);
  expect(hint.x - input.x).toBe(0);

  // The phone never draws the desktop caret substitute, before or while editing:
  // the host caret remains the one touch can drag and select with.
  expect(app.count("id:composer-caret")).toBe(0);
  await app.type("id:composer-input", "hello Pip");
  await app.wait(100);
  expect(app.count("id:composer-caret")).toBe(0);

  await app.paste("id:composer-input", { text: "one\ntwo\nthree" });
  await app.waitUntil(() => (app.layout("id:composer-input")?.height ?? 0) >= 66);
  const grownInput = app.layout("id:composer-input")!;
  const grownCapsule = app.layout("id:mobile-composer-field")!;
  expect(grownInput.height).toBe(66);
  expect(grownCapsule.height).toBeGreaterThan(capsule.height + 40);
  expect(grownInput.y + grownInput.height).toBeLessThanOrEqual(grownCapsule.y + grownCapsule.height - 7);
}, 30000);

test("the phone persona capsule's stop button keeps the send button's size", async () => {
  const app = await phoneHarness("slow");
  await app.waitFor("label:Show sidebar");
  await app.press("label:Show sidebar");
  await app.waitFor("id:sidebar-pip");
  await app.press("id:sidebar-pip");
  await app.waitFor("id:mobile-composer-field");

  const capsuleBefore = app.layout("id:mobile-composer-field")!;
  await app.type("id:composer-input", "hello Pip");
  await app.press("label:Send");
  await app.waitFor("id:composer-stop", { timeout: 20000 });

  const stop = app.layout("id:composer-stop")!;
  expect(stop.width).toBe(32);
  expect(stop.height).toBe(32);
  const capsuleAfter = app.layout("id:mobile-composer-field")!;
  expect(Math.abs(capsuleAfter.height - capsuleBefore.height)).toBeLessThanOrEqual(1);
}, 30000);
