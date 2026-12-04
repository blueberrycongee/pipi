import { expect, open, test } from "nsh/test";

const probe = (raw: string | undefined) => JSON.parse(raw ?? "{}") as { keyframes?: number; activeIntervals?: number; flips?: number };

test("the focused composer caret blinks discretely and stops in the background", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    clock: {},
  });
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.");
  await app.type("label:Message", "a quiet caret probe");
  await app.waitFor("id:composer-caret");
  await app.waitUntil(() => Boolean(app.storage()["harness.composerCaret"]));
  const before = probe(app.storage()["harness.composerCaret"]);
  await app.wait(1700);
  const idle = probe(app.storage()["harness.composerCaret"]);
  expect(idle.keyframes ?? 0).toBe(0);
  expect(idle.activeIntervals).toBe(1);
  expect((idle.flips ?? 0) - (before.flips ?? 0)).toBeGreaterThanOrEqual(2);

  await app.setLifecycle("background");
  await app.wait(120);
  const background = probe(app.storage()["harness.composerCaret"]);
  expect(background.activeIntervals).toBe(0);
  expect(background.keyframes ?? 0).toBe(0);
}, 10000);
