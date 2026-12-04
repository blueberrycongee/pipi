import { expect, open, test, type App } from "nsh/test";

const sample = (app: App) => {
  const line = app.texts().find((text) => text.startsWith("S:"));
  if (!line) throw new Error("missing skeleton probe");
  return Number(line.slice(2));
};

const stage = (sequence?: string) =>
  open("./dev/DocSkeletonStage.tsx", {
    width: 520,
    height: 420,
    platform: "macos",
    locale: "en-US",
    clock: {},
    ...(sequence ? { storage: { "skeleton.sequence": sequence } } : {}),
  });

test("the document skeleton's delayed fade is armed when show turns on, not at mount", async () => {
  const app = await stage();

  // The stage turns `show` on at 700ms, already past a mount-time 180+260ms
  // one-shot fade. Sixty milliseconds later the reactive fade is still inside
  // its own 180ms patience delay.
  await app.wait(760);
  expect(sample(app)).toBeLessThan(0.5);

  await app.wait(650);
  expect(sample(app)).toBe(1);
});

test("hiding the document skeleton mid-fade leaves no active animation behind", async () => {
  const app = await stage("hide");

  // Show at 700ms, hide at 950ms (mid-fade): the channel resets to zero and
  // stays exactly there instead of drifting on in the hidden pane.
  await app.wait(1100);
  const held: number[] = [];
  for (let i = 0; i < 4; i++) {
    await app.wait(100);
    held.push(sample(app));
  }
  expect(new Set(held)).toEqual(new Set([0]));
});

test("backgrounding the document skeleton mid-fade freezes it without a residual handle", async () => {
  const app = await stage();

  // Show at 700ms; the delayed fade is partway through by 950ms. Backgrounding
  // then resets it, and returning re-arms the same delayed entrance.
  await app.wait(950);
  await app.setLifecycle("background");
  await app.wait(180);
  const held: number[] = [];
  for (let i = 0; i < 3; i++) {
    await app.wait(100);
    held.push(sample(app));
  }
  expect(new Set(held)).toEqual(new Set([0]));

  await app.setLifecycle("active");
  await app.wait(650);
  expect(sample(app)).toBe(1);
});
