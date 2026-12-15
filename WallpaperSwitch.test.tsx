// Regression: static and dynamic wallpapers share one slot — a switch between
// kinds must fully take effect on every reachable path. Pausing belongs to the
// wallpaper it was set on (a newly applied wallpaper always starts playing),
// pause controls exist only where something animates, and configuring a
// rotation folder never replaces the wallpaper already chosen.
//
//   nsh test WallpaperSwitch.test.tsx
import { expect, open, test } from "nsh/test";
import { WALLPAPER_PRESET_META, WALLPAPER_PRESET_RENDER_SCALE, WALLPAPER_PRESETS } from "./lib/wallpaper";

const VIDEO_WALLPAPER = {
  path: "/wallpapers/loop.mp4",
  name: "loop.mp4",
  width: 3840,
  height: 2160,
  adjustment: { focalX: 0.5, focalY: 0.5, zoom: 1 },
  kind: "video",
};

const PRESET = WALLPAPER_PRESETS[0];
const PRESET_META = WALLPAPER_PRESET_META[PRESET];

const PRESET_WALLPAPER = {
  path: `preset:${PRESET}`,
  name: PRESET_META.name,
  width: 1920,
  height: 1080,
  adjustment: { focalX: 0.5, focalY: 0.5, zoom: 1 },
  kind: "shader",
  preset: PRESET,
};

const prefs = (extra: Record<string, unknown>) =>
  JSON.stringify({
    workspaces: ["/Users/pip/code/pipi"],
    activeWorkspace: "/Users/pip/code/pipi",
    ...extra,
  });

const opts = (storage: Record<string, string>) => ({
  width: 1180,
  height: 780,
  platform: "macos" as const,
  locale: "en-US" as const,
  storage,
});

test("applying a new wallpaper always starts it playing — a pause never leaks onto the next kind", async () => {
  const app = await open(
    "./Harness.tsx",
    opts({
      "harness.scenario": "welcome",
      "pipi.prefs.v1": prefs({ wallpaper: VIDEO_WALLPAPER, wallpaperPaused: true }),
    }),
  );
  await app.waitFor("text:What are we building?");

  await app.press("label:Settings");
  await app.waitFor("text:Appearance");
  await app.press("id:wallpaper-advanced-toggle");
  // The stored video arrives paused: the row offers Resume.
  await app.waitFor("text:Resume");

  // Picking a live shader applies a new wallpaper — it plays, and its own
  // renderer takes over (a stale video element would still ask for the old src).
  await app.press(`text:${PRESET_META.en}`);
  await app.waitUntil(() => app.texts().filter((t) => t === "Pause").length > app.texts().filter((t) => t === "Resume").length);
  expect(app.texts().some((t) => t.includes(PRESET_META.name))).toBe(true);

  // Pausing the shader and picking a preset anew resumes playback too.
  await app.press("text:Pause");
  await app.waitUntil(() => app.texts().filter((t) => t === "Resume").length > app.texts().filter((t) => t === "Pause").length);
  await app.press(`text:${PRESET_META.en}`);
  await app.waitUntil(() => app.texts().filter((t) => t === "Pause").length > app.texts().filter((t) => t === "Resume").length);
});

test("switching a live shader for a still image drops every dynamic control", async () => {
  const app = await open(
    "./Harness.tsx",
    opts({
      "harness.scenario": "welcome",
      "harness.wallpaper": "{}",
      "pipi.prefs.v1": prefs({
        wallpaper: PRESET_WALLPAPER,
        wallpaperPaused: true,
        wallpaperEffect: "dither",
      }),
    }),
  );
  await app.waitFor("text:What are we building?");

  // The injected image replaces the stored shader before the app boots: what
  // arrives is a still image under a static effect — pausable by nothing.
  await app.press("label:Settings");
  await app.waitFor("text:Appearance");
  await app.press("id:wallpaper-advanced-toggle");
  await app.waitFor("text:Rain");
  const texts = app.texts();
  expect(texts.some((t) => t.includes("dmg-background"))).toBe(true);
  expect(texts).not.toContain("Pause");
  expect(texts).not.toContain("Resume");
  expect(texts).not.toContain("Mute");
  expect(texts).not.toContain("Video click action");

  // Turning an animated overlay on makes the same image pausable; back to a
  // static one removes it again.
  await app.press("text:Rain");
  await app.waitFor("text:Pause");
  await app.press("text:Dither");
  await app.waitUntil(() => !app.texts().includes("Pause"));
});

test("a stored overlay effect never paints over a dynamic wallpaper — it is the image's own", async () => {
  const app = await open(
    "./Harness.tsx",
    opts({
      "harness.scenario": "welcome",
      "pipi.prefs.v1": prefs({ wallpaper: VIDEO_WALLPAPER, wallpaperEffect: "rain" }),
    }),
  );
  await app.waitFor("text:What are we building?");

  await app.press("label:Settings");
  await app.waitFor("text:Appearance");
  await app.press("id:wallpaper-advanced-toggle");
  await app.waitFor("text:Pause");
  // The stored rain would overlay the video as a second animation — instead it
  // is masked: no picker, and the video keeps only its own pause control.
  expect(app.texts()).not.toContain("Wallpaper effect");
  expect(app.texts()).toContain("Pause");

  // A live shader is dynamic too — the picker stays away there as well.
  await app.press(`text:${PRESET_META.en}`);
  await app.waitUntil(() => app.texts().some((t) => t.includes(PRESET_META.name)));
  expect(app.texts()).not.toContain("Wallpaper effect");
});

test("dropping the animated overlay clears a pause nothing could undo", async () => {
  const app = await open(
    "./Harness.tsx",
    opts({
      "harness.scenario": "welcome",
      "harness.wallpaper": "{}",
      "pipi.prefs.v1": prefs({ wallpaperEffect: "rain", wallpaperPaused: true }),
    }),
  );
  await app.waitFor("text:What are we building?");

  await app.press("label:Settings");
  await app.waitFor("text:Appearance");
  await app.press("id:wallpaper-advanced-toggle");
  // The image under rain arrives paused — Resume is offered.
  await app.waitFor("text:Resume");

  // Switching to a static overlay leaves nothing to pause on: the stuck pause
  // is cleared together with the control that held it.
  await app.press("text:Dither");
  await app.waitUntil(() => !app.texts().includes("Resume") && !app.texts().includes("Pause"));

  // Picking rain again starts it playing — not frozen on the old pause.
  await app.press("text:Rain");
  await app.waitFor("text:Pause");
});

test("choosing a rotation folder never replaces the current wallpaper", async () => {
  const app = await open(
    "./Harness.tsx",
    opts({
      "harness.scenario": "welcome",
      "harness.pickedFolder": "/Users/pip/Pictures/wallpapers",
      "pipi.prefs.v1": prefs({ wallpaper: PRESET_WALLPAPER }),
    }),
  );
  await app.waitFor("text:What are we building?");

  await app.press("label:Settings");
  await app.waitFor("text:Appearance");
  await app.press("text:Choose folder");
  await app.waitUntil(() => app.texts().some((t) => t.includes("~/Pictures/wallpapers")));
  // The folder is remembered for ⌘U; the live shader stays applied.
  expect(app.texts().some((t) => t.includes(PRESET_META.name))).toBe(true);
});

test("choosing a rotation folder with no wallpaper reaches for one — and toasts when it cannot", async () => {
  const app = await open(
    "./Harness.tsx",
    opts({
      "harness.scenario": "welcome",
      "harness.pickedFolder": "/Users/pip/Pictures/wallpapers",
      "pipi.prefs.v1": prefs({}),
    }),
  );
  await app.waitFor("text:What are we building?");

  await app.press("label:Settings");
  await app.waitFor("text:Appearance");
  await app.press("text:Choose folder");
  // Headless has no native filesystem, so the immediate rotation attempt fails
  // loudly instead of silently leaving the folder half-configured.
  await app.waitUntil(() => app.texts().some((t) => t.startsWith("Could not switch wallpaper")));
  expect(app.texts().some((t) => t.includes("~/Pictures/wallpapers"))).toBe(true);
});

test("a pick that cannot be applied toasts the failure and keeps the current wallpaper", async () => {
  const app = await open(
    "./Harness.tsx",
    opts({
      "harness.scenario": "welcome",
      "harness.pickedImage": "/Users/pip/Pictures/photo.png",
      "pipi.prefs.v1": prefs({ wallpaper: PRESET_WALLPAPER }),
    }),
  );
  await app.waitFor("text:What are we building?");

  await app.press("label:Settings");
  await app.waitFor("text:Appearance");
  await app.press("text:Replace");
  await app.waitUntil(() => app.texts().some((t) => t.startsWith("Could not set wallpaper")));
  expect(app.texts().some((t) => t.includes(PRESET_META.name))).toBe(true);
});

/** mod+k lands while the shell settles now and then; pressing again is the user's own remedy. */
async function openPalette(app: Awaited<ReturnType<typeof open>>) {
  for (let i = 0; i < 3; i++) {
    await app.keyboard.press("mod+k");
    const shown = await app
      .waitFor("label:Commands", { timeout: 2500 })
      .then(() => true)
      .catch(() => false);
    if (shown) return;
  }
  throw new Error("command palette never opened");
}

test("pause exists only where something animates — palette and settings agree", async () => {
  const app = await open(
    "./Harness.tsx",
    opts({
      "harness.scenario": "welcome",
      "harness.wallpaper": "{}",
      "pipi.prefs.v1": prefs({ wallpaperEffect: "none" }),
    }),
  );
  await app.waitFor("text:What are we building?");

  // A still image under a static effect: no pause anywhere.
  await openPalette(app);
  await app.type("label:Commands", "dynamic wallpaper");
  expect(app.texts()).not.toContain("Pause Dynamic Wallpaper");
  expect(app.texts()).not.toContain("Resume Dynamic Wallpaper");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.texts().includes("What are we building?"));

  // Turn on an animated overlay effect: the same image becomes pausable.
  await app.press("label:Settings");
  await app.waitFor("id:wallpaper-advanced-toggle");
  await app.press("id:wallpaper-advanced-toggle");
  await app.waitFor("text:Wallpaper effect");
  await app.press("text:Rain");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:settings-nav-agents") === 0);

  await openPalette(app);
  await app.keyboard.press("mod+a");
  await app.type("label:Commands", "dynamic wallpaper");
  await app.waitFor("text:Pause Dynamic Wallpaper");
  await app.keyboard.press("escape");
});

test("switching between all four built-in live presets updates preset and keeps theme-synced presets free of dominantColor", async () => {
  const key = "pipi.prefs.v1";
  const app = await open(
    "./Harness.tsx",
    opts({
      "harness.scenario": "welcome",
      [key]: prefs({ wallpaperThemeColors: true, themePreset: "nord", accentColor: "auto" }),
    }),
  );
  await app.waitFor("text:What are we building?");
  await app.press("label:Settings");
  await app.waitFor("id:wallpaper-preset-aurora");

  for (const preset of ["aurora", "pixel", "ascii"] as const) {
    await app.press(`id:wallpaper-preset-${preset}`);
    await app.waitUntil(() => JSON.parse(app.storage()[key] ?? "{}").wallpaper?.preset === preset);
    const saved = JSON.parse(app.storage()[key] ?? "{}") as {
      wallpaper?: { preset?: string; name?: string; dominantColor?: string };
      wallpaperThemeColors?: boolean;
    };
    expect(saved.wallpaper?.name).toBe(WALLPAPER_PRESET_META[preset].name);
    expect(saved.wallpaper?.dominantColor).toBeUndefined();
    // User's stored wallpaperThemeColors preference is preserved for photos, yet never hijacks theme-synced presets.
    expect(saved.wallpaperThemeColors).toBe(true);
    expect(app.texts()).not.toContain("Wallpaper colors take priority");
  }

  await app.press("id:wallpaper-preset-jelly");
  await app.waitUntil(() => JSON.parse(app.storage()[key] ?? "{}").wallpaper?.preset === "jelly");
  const jellySaved = JSON.parse(app.storage()[key] ?? "{}") as {
    wallpaper?: { preset?: string; name?: string; dominantColor?: string };
  };
  expect(jellySaved.wallpaper?.name).toBe("Medusa");
  expect(jellySaved.wallpaper?.dominantColor).toBe("#3340c8");
});

type ShaderProbe = {
  mounted: boolean;
  preset: string;
  renderScale: number;
  paused: boolean;
};

function readShaderProbe(app: Awaited<ReturnType<typeof open>>): ShaderProbe | null {
  const raw = app.storage()["harness.wallpaperShader"];
  if (!raw) return null;
  return JSON.parse(raw) as ShaderProbe;
}

test("live shader applies per-preset renderScale and pauses/resumes on background, hide, and reduceMotion", async () => {
  const app = await open(
    "./Harness.tsx",
    opts({
      "harness.scenario": "welcome",
      "harness.wallpaperDebug": "1",
      "pipi.prefs.v1": prefs({ wallpaper: PRESET_WALLPAPER, wallpaperPauseMode: "inactive" }),
    }),
  );
  await app.waitFor("text:What are we building?");
  await app.waitUntil(() => readShaderProbe(app)?.mounted === true);

  // Initial preset (`aurora`) uses smooth 0.5 renderScale and plays while active.
  expect(readShaderProbe(app)).toEqual({
    mounted: true,
    preset: "aurora",
    renderScale: WALLPAPER_PRESET_RENDER_SCALE.aurora,
    paused: false,
  });

  // Leaving foreground pauses the live shader; returning to active resumes seamlessly.
  await app.setLifecycle("inactive");
  await app.waitUntil(() => readShaderProbe(app)?.paused === true);
  await app.setLifecycle("background");
  await app.waitUntil(() => readShaderProbe(app)?.paused === true);
  await app.setLifecycle("active");
  await app.waitUntil(() => readShaderProbe(app)?.paused === false);

  // Switching across all four presets updates renderScale per preset tier (`0.5` smooth, `0.75` crisp).
  await app.press("label:Settings");
  await app.waitFor("id:wallpaper-preset-jelly");
  for (const preset of ["jelly", "pixel", "ascii", "aurora"] as const) {
    await app.press(`id:wallpaper-preset-${preset}`);
    await app.waitUntil(
      () =>
        readShaderProbe(app)?.preset === preset &&
        readShaderProbe(app)?.renderScale === WALLPAPER_PRESET_RENDER_SCALE[preset],
    );
    expect(readShaderProbe(app)?.paused).toBe(false);
  }

  // Removing the wallpaper unmounts the <Shader> completely.
  await app.press("text:Remove");
  await app.waitUntil(() => readShaderProbe(app)?.mounted === false);
});

test("live shader pauses when macOS window hides (even under pauseMode=never) and under reduceMotion", async () => {
  const hiddenApp = await open(
    "./Harness.tsx",
    opts({
      "harness.scenario": "welcome",
      "harness.wallpaperDebug": "1",
      "pipi.prefs.v1": prefs({ wallpaper: PRESET_WALLPAPER, wallpaperPauseMode: "never" }),
    }),
  );
  await hiddenApp.waitFor("text:What are we building?");
  await hiddenApp.waitUntil(() => readShaderProbe(hiddenApp)?.mounted === true && readShaderProbe(hiddenApp)?.paused === false);

  // Closing the macOS window hides it without quitting: shader pauses while off-screen and resumes on reopen.
  await hiddenApp.window("main").pressClose();
  await hiddenApp.waitUntil(() => readShaderProbe(hiddenApp)?.paused === true);
  await hiddenApp.reopen();
  await hiddenApp.waitUntil(() => readShaderProbe(hiddenApp)?.paused === false);

  // System reduceMotion pauses live shader from boot.
  const reducedApp = await open("./Harness.tsx", {
    ...opts({
      "harness.scenario": "welcome",
      "harness.wallpaperDebug": "1",
      "pipi.prefs.v1": prefs({ wallpaper: PRESET_WALLPAPER, wallpaperPauseMode: "never" }),
    }),
    reducedMotion: true,
  });
  await reducedApp.waitFor("text:What are we building?");
  await reducedApp.waitUntil(() => readShaderProbe(reducedApp)?.mounted === true && readShaderProbe(reducedApp)?.paused === true);
  expect(readShaderProbe(reducedApp)?.renderScale).toBe(WALLPAPER_PRESET_RENDER_SCALE.aurora);
});

test("video wallpaper click-to-pause toggles pause and resume, while background and reduceMotion still short-circuit", async () => {
  const key = "pipi.prefs.v1";
  const readClicks = (a: Awaited<ReturnType<typeof open>>) =>
    JSON.parse(a.storage()["harness.wallpaperClickLog"] ?? "[]") as Array<{
      before: boolean;
      after: boolean;
      lifecycle: string;
    }>;

  // 1. Active video wallpaper: first click pauses, second click resumes (never deadlocks on userPaused).
  const app = await open(
    "./Harness.tsx",
    opts({
      "harness.scenario": "welcome",
      "harness.then": "150:wallpaperclick;350:wallpaperclick",
      [key]: prefs({
        wallpaper: VIDEO_WALLPAPER,
        wallpaperInteractive: true,
        wallpaperVideoClickAction: "pause",
        wallpaperPauseMode: "inactive",
        wallpaperPaused: false,
      }),
    }),
  );
  await app.waitFor("text:What are we building?");
  await app.waitUntil(() => readClicks(app).length === 2, { timeout: 3000 });
  expect(readClicks(app)).toEqual([
    { before: false, after: true, lifecycle: "active" },
    { before: true, after: false, lifecycle: "active" },
  ]);

  // 2. System-paused (background lifecycle): click interaction must short-circuit.
  const bgApp = await open(
    "./Harness.tsx",
    opts({
      "harness.scenario": "welcome",
      "harness.then": "1800:wallpaperclick",
      [key]: prefs({
        wallpaper: VIDEO_WALLPAPER,
        wallpaperInteractive: true,
        wallpaperVideoClickAction: "pause",
        wallpaperPauseMode: "background",
        wallpaperPaused: false,
      }),
    }),
  );
  await bgApp.waitFor("text:What are we building?");
  await bgApp.setLifecycle("background");
  await bgApp.waitUntil(() => readClicks(bgApp).length === 1, { timeout: 4000 });
  expect(readClicks(bgApp)).toEqual([{ before: false, after: false, lifecycle: "background" }]);

  // 3. System-paused (reduceMotion): click interaction must short-circuit.
  const reducedApp = await open("./Harness.tsx", {
    ...opts({
      "harness.scenario": "welcome",
      "harness.then": "150:wallpaperclick",
      [key]: prefs({
        wallpaper: VIDEO_WALLPAPER,
        wallpaperInteractive: true,
        wallpaperVideoClickAction: "pause",
        wallpaperPauseMode: "never",
        wallpaperPaused: false,
      }),
    }),
    reducedMotion: true,
  });
  await reducedApp.waitFor("text:What are we building?");
  await reducedApp.waitUntil(() => readClicks(reducedApp).length === 1, { timeout: 3000 });
  expect(readClicks(reducedApp)).toEqual([{ before: false, after: false, lifecycle: "active" }]);
});
