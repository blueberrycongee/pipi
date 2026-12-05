import { expect, open, test } from "nsh/test";

// The composer draws its own caret (`id:composer-caret`) instead of the
// platform's, so a focused, idle composer must not pay for it: the blink is a
// two-state loop on the compositor (`AnimatedValue.keyframes` with a `steps(2)`
// curve at 2 frames a second), and no JS timer wakes while the caret sits there.
//
//   nsh test ComposerCaretIdle.test.tsx

interface CaretProbe {
  keyframesStarted?: number;
  activeKeyframes?: number;
  intervalsStarted?: number;
  activeIntervals?: number;
  blink?: { duration?: number; steps?: number; frameRate?: number; iterations?: string };
}

const probe = (raw: string | undefined) => JSON.parse(raw ?? "{}") as CaretProbe;

const launch = (options: { reducedMotion?: boolean } = {}) =>
  open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion: options.reducedMotion ?? false,
    clock: {},
  });

type Launched = Awaited<ReturnType<typeof launch>>;

/** Focuses the composer with a word typed in it and returns once the caret shows. */
async function focusComposer(app: Launched) {
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.");
  await app.type("label:Message", "a quiet caret probe");
  await app.waitFor("id:composer-caret");
  await app.waitUntil(() => Boolean(app.storage()["harness.composerCaret"]));
}

const caret = (app: Launched) => probe(app.storage()["harness.composerCaret"]);

test("the focused composer caret blinks on the compositor, never on a JS interval", async () => {
  const app = await launch();
  await focusComposer(app);

  const typed = caret(app);
  // The caret lit on the edit; the loop it restarted is the compositor's, and it
  // asks for the caret's two states twice a second — nothing finer, nothing in JS.
  expect(typed.keyframesStarted ?? 0).toBeGreaterThanOrEqual(1);
  expect(typed.activeKeyframes).toBe(1);
  expect(typed.intervalsStarted ?? 0).toBe(0);
  expect(typed.activeIntervals ?? 0).toBe(0);
  expect(typed.blink).toEqual({ duration: 1060, steps: 2, frameRate: 2, iterations: "infinite" });

  // Idle: the loop the compositor holds is the same one, tick after tick. A JS
  // drumbeat would have restarted it (or flipped the value) thousands of times.
  await app.wait(600);
  const settled = caret(app);
  await app.wait(1700);
  const idle = caret(app);
  expect(idle.activeKeyframes).toBe(1);
  expect(idle.keyframesStarted).toBe(settled.keyframesStarted ?? 0);
  expect(idle.intervalsStarted ?? 0).toBe(0);
  expect(idle.activeIntervals ?? 0).toBe(0);

  // Backgrounded: the loop is stopped at once, not left running unwatched.
  await app.setLifecycle("background");
  await app.wait(120);
  const background = caret(app);
  expect(background.activeKeyframes).toBe(0);
  expect(background.intervalsStarted ?? 0).toBe(0);
  expect(background.activeIntervals ?? 0).toBe(0);
}, 20000);

test("a caret that must not move holds still: one solid frame, no loop", async () => {
  const app = await launch({ reducedMotion: true });
  await focusComposer(app);
  await app.wait(600);
  const still = caret(app);
  expect(still.keyframesStarted ?? 0).toBe(0);
  expect(still.activeKeyframes ?? 0).toBe(0);
  expect(still.intervalsStarted ?? 0).toBe(0);
  expect(still.activeIntervals ?? 0).toBe(0);
}, 20000);
