import { expect, open, test, type App } from "nsh/test";
import { LISTENING_MIN_SIZE, pipListeningMotionPlan, pipMotionPlan, type PipMotionPlan } from "./Pip";

const bodyIterations = (body: PipMotionPlan["body"]) => (typeof body === "object" ? body.iterations ?? 1 : 1);

const textWithPrefix = (app: App, prefix: string) => {
  const line = app.texts().find((text) => text.startsWith(prefix));
  if (!line) throw new Error(`missing probe text ${prefix}`);
  return line.slice(prefix.length);
};

const sample = (app: App) => textWithPrefix(app, "S:");
const events = (app: App) => textWithPrefix(app, "E:").split("|").filter(Boolean);

const collect = async (app: App, count: number, stepMs: number) => {
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    await app.wait(stepMs);
    out.push(sample(app));
  }
  return out;
};

test("idle is still and sleep never plans infinite motion; only active moods move", () => {
  const idle = pipMotionPlan("idle", 96);
  expect(idle.blink).toBe("none");
  expect(idle.body).toBeUndefined();
  expect(idle.wag).toBeUndefined();

  const sleep = pipMotionPlan("sleep", 96);
  expect(bodyIterations(sleep.body)).not.toBe("infinite");
  expect(sleep.wag?.iterations ?? 1).not.toBe("infinite");
  expect(sleep.blink).not.toBe("loop");

  for (const mood of ["think", "work", "write"] as const) {
    const plan = pipMotionPlan(mood, 96);
    expect(bodyIterations(plan.body)).toBe("infinite");
  }
  expect(pipMotionPlan("work", 96).wag?.iterations).toBe("infinite");
  expect(bodyIterations(pipMotionPlan("happy", 96).body)).not.toBe("infinite");
  expect(pipMotionPlan("happy", 96).wag?.iterations).toBe(2);
});

test("idle and sleep settle still, work keeps moving, and idle, still, or unmount stops it cleanly", async () => {
  const app = await open("../dev/PipMoodStage.tsx", {
    width: 320,
    height: 240,
    platform: "macos",
    locale: "en-US",
    clock: {},
  });

  await app.wait(5000);
  expect(new Set(await collect(app, 4, 160)).size).toBe(1);

  await app.press("id:mood-sleep");
  await app.wait(5000);
  expect(new Set(await collect(app, 4, 160)).size).toBe(1);

  await app.press("id:mood-work");
  await app.wait(300);
  expect(new Set(await collect(app, 5, 130)).size).toBeGreaterThan(1);

  await app.press("id:mood-idle");
  await app.wait(5000);
  expect(new Set(await collect(app, 4, 160)).size).toBe(1);

  await app.press("id:mood-work");
  await app.wait(300);
  await app.press("id:toggle-still");
  await app.wait(150);
  expect(events(app).at(-1)).toBe("rest");
  expect(new Set(await collect(app, 4, 160)).size).toBe(1);

  const beforeUnmount = events(app).length;
  await app.press("id:toggle-mounted");
  await app.wait(150);
  expect(events(app).length).toBe(beforeUnmount + 1);
  expect(events(app).at(-1)).toBe("rest");
  expect(new Set(await collect(app, 3, 160)).size).toBe(1);
});

test("layer and surface inactivity rest every mascot loop and returning resumes it", async () => {
  const app = await open("../dev/PipMoodStage.tsx", {
    width: 520,
    height: 240,
    platform: "macos",
    locale: "en-US",
    clock: {},
  });

  await app.press("id:mood-work");
  await app.wait(300);
  expect(new Set(await collect(app, 4, 130)).size).toBeGreaterThan(1);

  await app.press("id:toggle-layer");
  await app.wait(150);
  expect(events(app).at(-1)).toBe("rest");
  expect(new Set(await collect(app, 4, 150)).size).toBe(1);

  await app.press("id:toggle-layer");
  await app.wait(180);
  expect(events(app).at(-1)).toBe("start:work");
  expect(new Set(await collect(app, 4, 130)).size).toBeGreaterThan(1);

  await app.press("id:toggle-surface");
  await app.wait(150);
  expect(events(app).at(-1)).toBe("rest");
  expect(new Set(await collect(app, 4, 150)).size).toBe(1);

  await app.press("id:toggle-surface");
  await app.wait(180);
  expect(events(app).at(-1)).toBe("start:work");
  expect(new Set(await collect(app, 4, 130)).size).toBeGreaterThan(1);
});

test("surface inactivity clears a pending blink timer too", async () => {
  const app = await open("../dev/PipMoodStage.tsx", {
    width: 520,
    height: 240,
    platform: "macos",
    locale: "en-US",
    clock: {},
  });

  await app.press("id:mood-think");
  await app.wait(300);
  await app.press("id:toggle-surface");
  await app.wait(2500);
  const lids = (await collect(app, 4, 120)).map((line) => line.split(",")[0]);
  expect(new Set(lids)).toEqual(new Set(["1.000"]));
});

test("reduced motion never starts mascot motion", async () => {
  const app = await open("../dev/PipMoodStage.tsx", {
    width: 320,
    height: 240,
    platform: "macos",
    locale: "en-US",
    clock: {},
    reducedMotion: true,
  });

  await app.wait(1000);
  expect(events(app).some((event) => event.startsWith("start:"))).toBe(false);
  expect(new Set(await collect(app, 3, 160)).size).toBe(1);
});

const probeCount = (app: App) => Number(textWithPrefix(app, "P:"));

test("listening is a slow nod with a light wag, and the brand's idle plan stays still", () => {
  const plan = pipListeningMotionPlan(96);
  expect(bodyIterations(plan.body)).toBe("infinite");
  expect(typeof plan.body === "object" && plan.body.duration).toBe(2720);
  expect(plan.wag).toEqual({ angle: 0.11, duration: 2720, iterations: "infinite" });
  expect(pipListeningMotionPlan(96).wag!.angle).toBeLessThan(pipMotionPlan("work", 96).wag!.angle / 2);
  expect(LISTENING_MIN_SIZE).toBe(44);
});

test("music puts a listening Pip into its nod after the enter hold; work takes over and idle brings it back", async () => {
  const app = await open("../dev/PipMoodStage.tsx", { width: 520, height: 240, platform: "macos", locale: "en-US", clock: {} });

  // Not opted in: nothing polls, however long.
  await app.press("id:toggle-music");
  await app.wait(4000);
  expect(probeCount(app)).toBe(0);

  await app.press("id:toggle-listening");
  await app.wait(1600);
  expect(probeCount(app)).toBeGreaterThan(0);
  expect(events(app).includes("start:listening")).toBe(false);
  await app.wait(3200);
  expect(events(app).at(-1)).toBe("start:listening");
  expect(app.count("id:pip-note")).toBe(1);
  expect(new Set(await collect(app, 6, 230)).size).toBeGreaterThan(1);

  await app.press("id:mood-work");
  await app.wait(60);
  expect(events(app).at(-1)).toBe("start:work");
  // The headphones come off in 150ms, and a working Pip asks for no poll.
  await app.wait(400);
  expect(app.count("id:pip-note")).toBe(0);
  const busy = probeCount(app);
  await app.wait(4000);
  expect(probeCount(app)).toBe(busy);

  await app.press("id:mood-idle");
  await app.wait(5000);
  expect(events(app).at(-1)).toBe("start:listening");

  // The music stops: after the exit hold Pip is idle and still again.
  await app.press("id:toggle-music");
  await app.wait(5000);
  expect(events(app).at(-1)).toBe("start:idle");
  expect(app.count("id:pip-note")).toBe(0);
  expect(new Set(await collect(app, 4, 160)).size).toBe(1);
});

test("a hidden layer, a stilled or small Pip, and reduced motion never listen nor poll", async () => {
  const app = await open("../dev/PipMoodStage.tsx", { width: 520, height: 240, platform: "macos", locale: "en-US", clock: {} });
  await app.press("id:toggle-music");
  await app.press("id:toggle-listening");
  await app.wait(5000);
  expect(events(app).at(-1)).toBe("start:listening");

  await app.press("id:toggle-layer");
  await app.wait(150);
  expect(events(app).at(-1)).toBe("rest");
  const hidden = probeCount(app);
  await app.wait(4000);
  expect(probeCount(app)).toBe(hidden);
  expect(new Set(await collect(app, 4, 160)).size).toBe(1);
  await app.press("id:toggle-layer");
  await app.wait(5000);
  expect(events(app).at(-1)).toBe("start:listening");

  await app.press("id:toggle-still");
  await app.wait(150);
  expect(events(app).at(-1)).toBe("rest");
  await app.press("id:toggle-still");
  await app.wait(5000);
  expect(events(app).at(-1)).toBe("start:listening");

  await app.press("id:toggle-small");
  await app.wait(5000);
  expect(events(app).at(-1)).not.toBe("start:listening");
  expect(app.count("id:pip-note")).toBe(0);
  const smallProbes = probeCount(app);
  await app.wait(4000);
  expect(probeCount(app)).toBe(smallProbes);

  const reduced = await open("../dev/PipMoodStage.tsx", { width: 520, height: 240, platform: "macos", locale: "en-US", clock: {}, reducedMotion: true });
  await reduced.press("id:toggle-music");
  await reduced.press("id:toggle-listening");
  await reduced.wait(5000);
  expect(probeCount(reduced)).toBe(0);
  expect(events(reduced).some((event) => event.startsWith("start:"))).toBe(false);
});

test("a probe that keeps failing is given up after three tries in a row", async () => {
  const app = await open("../dev/PipMoodStage.tsx", { width: 560, height: 240, platform: "macos", locale: "en-US", clock: {} });
  await app.press("id:toggle-failing");
  await app.press("id:toggle-music");
  await app.press("id:toggle-listening");
  await app.wait(10_000);
  expect(probeCount(app)).toBe(3);
  expect(events(app).includes("start:listening")).toBe(false);
});

const allocCount = (app: App) => Number(textWithPrefix(app, "A:"));

test("custom photo avatar acquires listening host lazily (0 native nodes while silent) and gates on mood, pref, background, layer, surface, and reduced motion", async () => {
  const app = await open("../dev/PersonaListeningStage.tsx", { width: 560, height: 240, platform: "macos", locale: "en-US", clock: {} });

  // Not opted in: zero probes, zero native animated nodes allocated.
  await app.wait(600);
  expect(probeCount(app)).toBe(0);
  expect(allocCount(app)).toBe(0);
  expect(app.count("id:persona-listening-note")).toBe(0);

  // Opted in while silent: acquires host & polls, still allocates 0 native animated nodes.
  await app.press("id:toggle-listening");
  await app.wait(2000);
  expect(probeCount(app)).toBeGreaterThan(0);
  expect(allocCount(app)).toBe(0);
  expect(app.count("id:persona-listening-note")).toBe(0);

  // Music starts: after enter hold, note mounts, lazy nodes allocate once, sway/note animate.
  await app.press("id:toggle-music");
  await app.wait(5000);
  expect(app.count("id:persona-listening-note")).toBe(1);
  expect(events(app).at(-1)).toBe("start:persona-listening");
  expect(allocCount(app)).toBe(3);
  expect(new Set(await collect(app, 5, 220)).size).toBeGreaterThan(1);

  // Mood switches to work: briskly hides note, stops sway/note, and releases host (stops polling).
  await app.press("id:mood-work");
  await app.wait(250);
  expect(app.count("id:persona-listening-note")).toBe(0);
  expect(events(app).at(-1)).toBe("rest:persona-listening");
  expect(new Set(await collect(app, 4, 150)).size).toBe(1);
  const busyProbes = probeCount(app);
  await app.wait(3000);
  expect(probeCount(app)).toBe(busyProbes);

  // Back to idle: resumes listening without re-allocating native nodes.
  await app.press("id:mood-idle");
  await app.wait(5000);
  expect(app.count("id:persona-listening-note")).toBe(1);
  expect(events(app).at(-1)).toBe("start:persona-listening");
  expect(allocCount(app)).toBe(3);

  // Turning off pipListeningCompanion stops immediately and halts polling.
  await app.press("id:toggle-pref");
  await app.wait(150);
  expect(app.count("id:persona-listening-note")).toBe(0);
  expect(events(app).at(-1)).toBe("rest:persona-listening");
  expect(new Set(await collect(app, 4, 150)).size).toBe(1);
  const prefOffProbes = probeCount(app);
  await app.wait(3000);
  expect(probeCount(app)).toBe(prefOffProbes);
  await app.press("id:toggle-pref");
  await app.wait(5000);
  expect(app.count("id:persona-listening-note")).toBe(1);

  // Window backgrounding cuts off listening & polling immediately; returning active resumes.
  await app.setLifecycle("background");
  await app.wait(150);
  expect(app.count("id:persona-listening-note")).toBe(0);
  expect(events(app).at(-1)).toBe("rest:persona-listening");
  expect(new Set(await collect(app, 4, 150)).size).toBe(1);
  const bgProbes = probeCount(app);
  await app.wait(3000);
  expect(probeCount(app)).toBe(bgProbes);
  await app.setLifecycle("active");
  await app.wait(5000);
  expect(app.count("id:persona-listening-note")).toBe(1);

  // Reduced motion never polls, never allocates, and never mounts the note.
  const reduced = await open("../dev/PersonaListeningStage.tsx", {
    width: 560,
    height: 240,
    platform: "macos",
    locale: "en-US",
    clock: {},
    reducedMotion: true,
  });
  await reduced.press("id:toggle-music");
  await reduced.press("id:toggle-listening");
  await reduced.wait(5000);
  expect(probeCount(reduced)).toBe(0);
  expect(allocCount(reduced)).toBe(0);
  expect(reduced.count("id:persona-listening-note")).toBe(0);
  expect(events(reduced).length).toBe(0);
});
