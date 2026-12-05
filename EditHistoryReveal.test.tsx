import { expect, open, test, type App } from "nsh/test";

const height = (app: App) => {
  const line = app.texts().find((text) => text.startsWith("H:"));
  if (!line) throw new Error("missing edit-history height");
  return Number(line.slice(2));
};

test("the first edit-history expansion animates even when opening beats the first layout measurement", async () => {
  const app = await open("./dev/EditHistoryRevealStage.tsx", {
    width: 360,
    height: 240,
    platform: "macos",
    locale: "en-US",
    clock: {},
  });

  // At 100ms the stage opens and measures in the same turn. The first frames
  // must spring upward from zero rather than snapping straight to 120pt.
  await app.wait(116);
  expect(height(app)).toBeLessThan(40);
  await app.wait(84);
  expect(height(app)).toBeGreaterThan(0);
  expect(height(app)).toBeLessThan(120);

  await app.wait(1000);
  expect(height(app)).toBe(120);
});

test("opening folded edit history under reduceMotion() snaps straight to the measured height without springing", async () => {
  const app = await open("./dev/EditHistoryRevealStage.tsx", {
    width: 360,
    height: 240,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    clock: {},
  });

  // At 100ms the stage opens and measures 120pt in the same turn. With reduced
  // motion enabled, the first layout measurement must snap straight to 120pt
  // instead of starting the spring animation.
  await app.wait(116);
  expect(height(app)).toBe(120);
});
