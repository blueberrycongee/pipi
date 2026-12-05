import { expect, open, test, type App } from "nsh/test";

// Pip's listening companion in the app, on the scripted Mac's music probe
// (`harness.musicPlaying`, `harness.then`'s `music:on|off`): the headphones'
// note (`id:pip-note`) shows only on a large idle stage while music has held,
// and nothing polls unless such a Pip is in front of the reader.
//
//   nsh test MusicCompanion.test.tsx

const WELCOME = "text:What are we building?";
const NOTES = "Release notes for 0.1";

const launch = (storage: Record<string, string>, options: { clock?: boolean; reducedMotion?: boolean; platform?: "macos" | "windows" } = {}) =>
  open("./Harness.tsx", {
    width: 1220,
    height: 780,
    platform: options.platform ?? "macos",
    locale: "en-US",
    ...(options.clock ? { clock: {} } : {}),
    ...(options.reducedMotion ? { reducedMotion: true } : {}),
    storage: { "harness.scenario": "welcome", "pipi.prefs.v1": "{}", ...storage },
  });

const notes = (app: App) => app.count("id:pip-note");
const probes = (app: App) => Number(app.storage()["harness.musicProbes"] ?? 0);
const prefs = (app: App) => JSON.parse(app.storage()["pipi.prefs.v1"] ?? "{}") as { pipListeningCompanion?: boolean };

test("a short chime never puts the headphones on; held music does, and a sent message takes them off", async () => {
  const app = await launch({ "harness.musicPlaying": "0", "harness.then": "1500:music:on;3500:music:off;9000:music:on" }, { clock: true });
  await app.waitFor(WELCOME);
  // The 2s chime passes under the enter hold: no headphones, however long we look.
  for (let t = 0; t < 7000; t += 250) {
    await app.wait(250);
    expect(notes(app)).toBe(0);
  }
  expect(probes(app)).toBeGreaterThan(2);
  // From 9s the music holds: the headphones go on once 2.8s of it were heard.
  await app.waitFor("id:pip-note", { timeout: 9000 });
  expect(notes(app)).toBe(1);

  await app.type("label:Message", "make a plan");
  await app.submit("label:Message");
  await app.wait(300);
  expect(notes(app)).toBe(0);
  // No stage, no poll.
  await app.waitFor("label:Send");
  const settled = probes(app);
  await app.wait(4000);
  expect(probes(app)).toBe(settled);
});

test("music that stops takes the headphones off after the exit hold, and a gap between tracks does not", async () => {
  const app = await launch({ "harness.musicPlaying": "1", "harness.then": "8000:music:off;9000:music:on;14000:music:off" }, { clock: true });
  await app.waitFor(WELCOME);
  await app.waitFor("id:pip-note", { timeout: 7000 });
  // On through the 1s gap at 8s; off once the silence from 14s has held 2.5s.
  for (let t = 0; t < 7500; t += 250) {
    await app.wait(250);
    expect(notes(app)).toBe(1);
  }
  await app.waitUntil(() => notes(app) === 0, { timeout: 8000 });
});

test("a window in the background, and coming back, stops and resumes the poll", async () => {
  const app = await launch({ "harness.musicPlaying": "1", "harness.musicInstant": "1" });
  await app.waitFor(WELCOME);
  await app.waitFor("id:pip-note");

  await app.setLifecycle("background");
  await app.waitUntil(() => notes(app) === 0);
  const hidden = probes(app);
  await app.wait(600);
  expect(probes(app)).toBe(hidden);

  await app.setLifecycle("active");
  await app.waitFor("id:pip-note");
  expect(probes(app)).toBeGreaterThan(hidden);
});

test("the setting (on by default, macOS only) turns the companion off and on, and About's Pip listens too", async () => {
  const app = await launch({ "harness.musicPlaying": "1", "harness.musicInstant": "1" });
  await app.waitFor(WELCOME);
  await app.waitFor("id:pip-note");

  await app.press("label:Settings");
  await app.waitFor("id:settings-nav-general");
  await app.press("id:settings-nav-general");
  await app.waitFor("id:settings-pip-listening");
  await app.waitFor("text:Listen along with music");
  await app.press("id:settings-pip-listening");
  await app.waitUntil(() => prefs(app).pipListeningCompanion === false);
  await app.waitUntil(() => notes(app) === 0);
  const off = probes(app);
  await app.wait(600);
  expect(probes(app)).toBe(off);

  await app.press("id:settings-nav-about");
  await app.wait(400);
  expect(notes(app)).toBe(0);
  await app.press("id:settings-nav-general");
  await app.press("id:settings-pip-listening");
  await app.waitUntil(() => prefs(app).pipListeningCompanion === true);
  await app.press("id:settings-nav-about");
  // Only About's 88pt Pip is in front of the reader now: one note, never two.
  await app.waitFor("id:pip-note");
  expect(notes(app)).toBe(1);

  const windows = await launch({}, { platform: "windows" });
  await windows.waitFor(WELCOME);
  await windows.press("label:Settings");
  await windows.press("id:settings-nav-general");
  await windows.waitFor("text:External editor");
  expect(windows.count("id:settings-pip-listening")).toBe(0);
  expect(windows.texts()).not.toContain("Listen along with music");
});

test("reduced motion never listens nor polls", async () => {
  const app = await launch({ "harness.musicPlaying": "1", "harness.musicInstant": "1" }, { reducedMotion: true });
  await app.waitFor(WELCOME);
  await app.wait(800);
  expect(notes(app)).toBe(0);
  expect(probes(app)).toBe(0);
});

test("with a split open only the focused pane's Pip listens", async () => {
  const app = await launch({ "harness.musicPlaying": "1", "harness.musicInstant": "1", "harness.distinct": "1" });
  await app.waitFor(WELCOME);
  await app.waitFor("id:pip-note");

  await app.dragAndHold(`id:sidebar-recents >> text:${NOTES}`, { x: 960, y: 120 });
  await app.waitFor("id:split-drop-right");
  await app.drop();
  await app.waitFor(`id:split-pane >> text:${NOTES}`);
  await app.wait(300);
  // The split pane (a conversation, no stage) has the focus: the primary welcome's Pip takes its headphones off.
  expect(notes(app)).toBe(0);

  // Back in the primary pane's composer, its welcome Pip listens again — and still only one.
  await app.press("label:Message");
  await app.waitFor("id:pip-note");
  expect(notes(app)).toBe(1);
});
