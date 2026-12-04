import { expect, open, test, type App } from "nsh/test";
import { pipMotionPlan, type PipMotionPlan } from "./Pip";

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
