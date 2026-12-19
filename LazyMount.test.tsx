import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

// A `LazyMount` child is built on its first open with `open` already true. The
// layer it wraps must enter from the hidden pose as every later open does —
// mounting settled made the first ⌘K, ⌘, and ⌘⇧O a cut, and only the second
// open a glide.

const layers = (app: App) =>
  JSON.parse(app.storage()["harness.floatingLayers"] ?? "{}") as { mounts: number; entrances: number };

test("a lazy overlay is built on its first open and enters from the hidden pose", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
  });
  await app.waitFor("text:What are we building?");
  await app.wait(150);

  // Nothing of the palette exists before it is asked for, so nothing has
  // entered on the app's behalf either.
  const boot = layers(app);
  expect(app.count("label:Commands")).toBe(0);
  expect(boot.mounts).toBeGreaterThan(0);
  expect(boot.entrances).toBe(0);

  await app.keyboard.press("mod+k");
  await app.waitFor("label:Commands");
  await app.waitUntil(() => layers(app).entrances === 1);
  // One layer more than at boot — the palette's — and it is the one entering.
  expect(layers(app).mounts).toBe(boot.mounts + 1);

  // Closed and opened again it is the same layer: it glides on its own, with
  // no second mount and no second entrance-on-mount.
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("label:Commands") === 0);
  await app.keyboard.press("mod+k");
  await app.waitFor("label:Commands");
  await app.wait(260);
  expect(layers(app)).toEqual({ mounts: boot.mounts + 1, entrances: 1 });

  // Settings is lazily built on its first open too, but as a workspace stage it
  // is deliberately not another FloatingLayer entrance.
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("label:Commands") === 0);
  await app.keyboard.press("mod+,");
  await app.waitFor("text:Appearance");
  expect(layers(app)).toEqual({ mounts: boot.mounts + 1, entrances: 1 });
});

test("under reduced motion a lazy overlay arrives settled, with no entrance to play", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
  });
  await app.waitFor("text:What are we building?");
  await app.wait(150);
  const boot = layers(app);
  await app.keyboard.press("mod+k");
  await app.waitFor("label:Commands");
  await app.wait(220);
  // It is built (the first open still costs nothing before it) and it is not
  // an entrance: only the pose it was asked for.
  expect(layers(app)).toEqual({ mounts: boot.mounts + 1, entrances: boot.entrances });
});

test("the palette counts foreground opens and mounts settled on the fifth visit after restart", async () => {
  const key = "pipi.paletteVisits.v1";
  const launch = (visits: string) => open("./Harness.tsx", {
    width: 1180, height: 780, platform: "macos", locale: "en-US", clock: {},
    storage: { [key]: visits },
  });
  const app = await launch("4x");
  await app.waitFor("text:What are we building?");
  await app.setLifecycle("background");
  await app.keyboard.press("mod+k");
  await app.setLifecycle("active");
  expect(app.storage()[key]).toBe("4x");
  await app.keyboard.press("escape");
  for (let visit = 1; visit <= 4; visit++) {
    await app.keyboard.press("mod+k");
    await app.type("label:Commands", "Pip");
    await app.keyboard.press("escape");
    await app.waitUntil(() => app.count("label:Commands") === 0);
    expect(app.storage()[key]).toBe(String(visit));
  }
  const saved = app.storage()[key];
  app.dispose();

  const again = await launch(saved);
  await again.waitFor("text:What are we building?");
  await again.waitUntil(() => layers(again).mounts > 0);
  const boot = layers(again);
  await again.keyboard.press("mod+k");
  await again.type("label:Commands", "Pip");
  await again.waitFor("id:palette-row-super-agent-default");
  await again.waitUntil(() => layers(again).mounts > boot.mounts);
  expect(again.storage()[key]).toBe("5");
  expect(layers(again)).toEqual({ mounts: boot.mounts + 1, entrances: boot.entrances });
});
