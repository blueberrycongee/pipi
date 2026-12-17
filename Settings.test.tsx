// Regression: opening Settings and switching sections/subpages inside it
// must settle immediately without replaying stagger entrances, leaking hidden
// panes, re-mounting canvas-heavy tabs, or flashing Usage's empty state.
//
//   nsh test Settings.test.tsx
//   nsh test Settings.test.tsx --target macos
import { signal } from "nsh";
import type { AnimatedValue } from "nsh";
import { afterAll, expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { removeTempDirs, tempDir } from "./tests/temp-tree";
import { decodeLumGridAsync, pixelDiff } from "./dev/frames";
import { WALLPAPER_PRESET_META, WALLPAPER_PRESETS } from "./lib/wallpaper";
import { LayerActive } from "./ui/motion";
import { _setAboutStarProbe, AboutGitHubStar } from "./views/Settings";

afterAll(removeTempDirs);

const PRESET = WALLPAPER_PRESETS[0];
const PRESET_META = WALLPAPER_PRESET_META[PRESET];

const OUT = ".nsh/shots/settings";

async function tryShotBytes(app: App, path: string): Promise<Uint8Array | null> {
  try {
    return await app.screenshot(path);
  } catch {
    return null;
  }
}

test("Linux Settings covers the full window as a stage as the window resizes", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "linux",
    locale: "en-US",
    reducedMotion: true,
    storage: { "harness.scenario": "welcome" },
  });
  await app.waitFor("text:What are we building?");
  await app.press("label:Settings");
  await app.waitFor("id:settings-modal");

  const assertStageSize = (width: number, height: number) => {
    const stage = app.layout("id:settings-modal")!;
    expect({
      x: Math.round(stage.x),
      y: Math.round(stage.y),
      width: Math.round(stage.width),
      height: Math.round(stage.height),
    }).toEqual({ x: 0, y: 0, width, height });
    expect(Math.round(app.layout("id:settings-nav")!.width)).toBe(232);
  };
  assertStageSize(1180, 780);
  await app.setViewport(1000, 650);
  assertStageSize(1000, 650);
});

test("Settings switches sections and subpages without remounting or leaking hidden panes", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    storage: { "harness.scenario": "welcome" },
  });
  await app.waitFor("text:What are we building?");

  await app.press("label:Settings");
  await app.waitFor("id:settings-nav-agents");

  // Switching to Agents allows filtering by search and by Segmented filter (native Tabs).
  await app.press("id:settings-nav-agents");
  await app.waitFor("text:Coding Agent Harnesses");
  // The quiet default is local readiness: unsupported catalog engines stay
  // behind one disclosure until search or the person asks for them.
  expect(app.texts()).not.toContain("Qoder CLI");
  await app.press("id:agents-show-supported");
  await app.waitFor("text:Qoder CLI");
  await app.type("label:Search coding agents", "claude");
  expect(app.texts()).toContain("Claude Code");
  expect(app.texts()).not.toContain("Codex");

  await app.clear("label:Search coding agents");
  await app.type("label:Search coding agents", "qoder");
  expect(app.texts()).toContain("Qoder CLI");
  expect(app.texts()).not.toContain("Claude Code");

  await app.clear("label:Search coding agents");
  await app.press("text:ACP");
  await app.waitUntil(() => app.texts().includes("Devin") && !app.texts().includes("Claude Code"));
  await app.press("text:/^All \\(/");
  await app.waitFor("text:Claude Code");

  // Drill into Pi Providers: hidden Agents pane must stay out of visible texts while preserving state.
  await app.type("label:Search coding agents", "pi");
  await app.press("text:Providers");
  await app.waitFor("text:Anthropic");
  expect(app.texts()).toContain("Steering messages");
  expect(app.texts()).not.toContain("Coding Agent Harnesses");

  // Returning to Agents restores the visited pane with its search filter still intact.
  await app.press("id:settings-back");
  await app.waitFor("text:Coding Agent Harnesses");
  expect(app.value("label:Search coding agents")).toBe("pi");

  // Visiting Usage never flashes the false-empty copy when saved sessions already report usage.
  await app.press("id:settings-nav-usage");
  await app.waitFor("text:By agent");
  expect(app.texts()).not.toContain("No usage reported yet");

  // Escape from Usage (after Agents search input had focus) triggers close;
  // re-opening mid-close reverses smoothly without unmounting visited panes.
  await app.keyboard.press("escape");
  await app.wait(20);
  const midClose = app.count("id:settings-nav-agents") > 0;
  await app.press("label:Settings");
  await app.waitFor("text:Appearance");
  if (midClose) {
    await app.press("id:settings-nav-agents");
    await app.waitFor("text:Coding Agent Harnesses");
    expect(app.value("label:Search coding agents")).toBe("pi");
  }

  // Escape also closes Settings cleanly while a visible TextField inside Settings holds focus.
  await app.press("id:settings-nav-agents");
  await app.waitFor("text:Coding Agent Harnesses");
  await app.type("label:Search coding agents", "x");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:settings-nav-agents") === 0);
});

test("Escape steps out of an agent providers page before leaving Settings", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    storage: { "harness.scenario": "welcome" },
  });
  await app.waitFor("text:What are we building?");
  await app.press("label:Settings");
  await app.press("id:settings-nav-agents");
  await app.waitFor("text:Coding Agent Harnesses");
  await app.press("text:Providers");
  await app.waitFor("text:Anthropic");

  await app.keyboard.press("escape");
  await app.waitFor("text:Coding Agent Harnesses");
  expect(app.count("id:settings-nav-agents")).toBe(1);

  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:settings-nav-agents") === 0);
});

test("General appearance mounts the studio theme picker in one wide row and persists palette and accent choices", async () => {
  const key = "pipi.prefs.v1";
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 900,
    platform: "macos",
    locale: "en-US",
    storage: { "harness.scenario": "welcome" },
  });
  await app.waitFor("text:What are we building?");
  await app.press("label:Settings");
  await app.waitFor("id:theme-preset-default");

  const presetIds = ["default", "paper", "graphite", "nord", "tokyo", "catppuccin"];
  const boxes = presetIds.map((id) => {
    expect(app.count(`id:theme-preset-${id}`)).toBe(1);
    return app.layout(`id:theme-preset-${id}`)!;
  });
  expect(new Set(boxes.map((box) => Math.round(box.y))).size).toBe(1);
  const panel = app.layout("id:settings-modal-panel")!;
  for (const box of boxes) {
    expect(box.x).toBeGreaterThanOrEqual(panel.x - 0.5);
    expect(box.x + box.width).toBeLessThanOrEqual(panel.x + panel.width + 0.5);
  }
  for (const id of ["auto", "cobalt", "frost", "violet", "rose", "terracotta", "emerald", "graphite"]) {
    expect(app.count(`id:theme-accent-${id}`)).toBe(1);
  }

  const prefs = () => JSON.parse(app.storage()[key] ?? "{}") as { themePreset?: string; accentColor?: string };
  await app.press("id:theme-preset-paper");
  await app.waitUntil(() => prefs().themePreset === "paper");
  await app.press("id:theme-accent-terracotta");
  await app.waitUntil(() => prefs().accentColor === "terracotta");
  expect(prefs().themePreset).toBe("paper");
});

test("About pairs the fixed app icon with a single-line repository link", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180, height: 780, platform: "macos", locale: "en-US",
    storage: { "harness.scenario": "welcome" },
  });
  await app.waitFor("text:What are we building?");
  await app.press("label:Settings");
  expect(app.texts()).not.toContain("Cats");
  await app.press("id:pip-coat-toggle");
  await app.waitFor("text:Cats");
  await app.press("label:Calico");
  await app.press("id:settings-coat-style-classic");
  await app.waitFor("id:settings-coat-classic-siamese");
  await app.press("id:settings-coat-classic-siamese");
  await app.waitFor("text:Siamese · Classic");
  await app.press("id:pip-coat-toggle");
  await app.press("id:settings-nav-about");
  await app.waitFor("id:about-github");
  expect(app.count("id:about-app-icon")).toBe(1);
  const icon = app.layout("id:about-app-icon")!;
  expect(Math.round(icon.width)).toBe(88);
  expect(Math.round(icon.height)).toBe(88);
  expect(app.texts()).toContain("Support our open-source project");
  expect(app.count("id:about-github-star")).toBe(1);
  const labelBox = app.layout("text:Support our open-source project")!;
  const starBox = app.layout("id:about-github-star")!;
  const buttonBox = app.layout("id:about-github")!;
  expect(starBox.width).toBeGreaterThan(0);
  expect(starBox.height).toBeGreaterThan(0);
  expect(starBox.x).toBeGreaterThanOrEqual(labelBox.x + labelBox.width - 1);
  expect(starBox.x + starBox.width).toBeLessThanOrEqual(buttonBox.x + 1);
  expect(Math.abs((starBox.y + starBox.height / 2) - (labelBox.y + labelBox.height / 2))).toBeLessThanOrEqual(3);
  expect(app.texts()).not.toContain("Open source");
  expect(app.texts()).not.toContain("Source code, release notes, and feedback.");
  expect(app.texts()).toContain("Explore on GitHub");
  expect(app.texts()).not.toContain("Open Link");
  expect(app.texts()).not.toContain("Change its coat");
  await app.press("id:about-github");
  expect(app.openedUrls()).toEqual(["https://github.com/blueberrycongee/pipi"]);
});

test("About GitHub star respects reduced motion and cleans up on layer hide and unmount", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: { "harness.scenario": "welcome" },
  });
  await app.waitFor("text:What are we building?");
  await app.press("label:Settings");
  await app.press("id:settings-nav-about");
  await app.waitFor("id:about-github-star");
  expect(app.count("id:about-github-star")).toBe(1);
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:settings-nav-about") === 0);

  let probed: AnimatedValue | undefined;
  let stops = 0;
  const sets: number[] = [];
  _setAboutStarProbe((phase) => {
    probed = phase;
    const origStop = phase.stop.bind(phase);
    phase.stop = (() => {
      stops++;
      return origStop();
    }) as typeof phase.stop;
    const origSet = phase.set.bind(phase);
    phase.set = ((value: number) => {
      sets.push(value);
      return origSet(value);
    }) as typeof phase.set;
  });
  try {
    const mounted = signal(true);
    const active = signal(true);
    <If when={mounted()}>
      <LayerActive.Provider value={active}>
        <AboutGitHubStar />
      </LayerActive.Provider>
    </If>;
    expect(probed).toBeDefined();
    expect(sets).toContain(0);

    const stopsBeforeHide = stops;
    sets.length = 0;
    active.set(false);
    expect(stops).toBeGreaterThan(stopsBeforeHide);
    expect(sets).toContain(0);

    const stopsBeforeUnmount = stops;
    mounted.set(false);
    expect(stops).toBeGreaterThan(stopsBeforeUnmount);
  } finally {
    _setAboutStarProbe(null);
  }
});

test("About uses the studio mat and InkTag version while keeping the five-tap Mobile Beta unlock", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    storage: { "harness.scenario": "welcome" },
  });
  await app.waitFor("text:What are we building?");
  await app.press("label:Settings");
  await app.press("id:settings-nav-about");
  await app.waitFor("id:about-version");

  expect(app.count("id:about-studio-mat")).toBe(1);
  expect(app.texts().some((text) => /^v\d+\.\d+/.test(text))).toBe(true);
  expect(app.count("id:mobile-beta-panel")).toBe(0);
  for (let i = 0; i < 5; i++) await app.press("id:about-version");
  await app.waitFor("id:mobile-beta-panel");
});

test("an empty archive uses the archive EmptyMark", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    storage: { "harness.scenario": "welcome" },
  });
  await app.waitFor("text:What are we building?");
  await app.press("label:Settings");
  await app.press("id:settings-nav-archive");
  await app.waitFor("text:No archived conversations");

  expect(app.count("id:settings-archive-empty-mark")).toBe(1);
  const mark = app.layout("id:settings-archive-empty-mark")!;
  expect(Math.round(mark.width)).toBe(48);
  expect(Math.round(mark.height)).toBe(48);
});

test("Agents settings offers no session Switch or Active badge, so a press cannot change the running agent", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    storage: { "harness.scenario": "welcome" },
  });
  await app.waitFor("text:What are we building?");
  await app.press("label:Settings");
  await app.press("id:settings-nav-agents");
  await app.waitFor("text:Coding Agent Harnesses");
  await app.waitFor("text:Claude Code");
  // A row configures its harness only: the session's own engine is changed from the chat, never here.
  expect(app.count("text:/^Switch$/")).toBe(0);
  expect(app.count("text:/^Active$/")).toBe(0);
  // What the row still offers.
  expect(app.count("text:Providers")).toBeGreaterThan(0);
});

test("font sizes apply independently to chrome, chat, and code, persist, and reset", async () => {
  const key = "pipi.prefs.v1";
  const app = await open("./Harness.tsx", {
    width: 1180, height: 780, platform: "macos", locale: "en-US",
    storage: { "harness.scenario": "history", [key]: JSON.stringify({ fontSizes: { ui: 99, reading: 100, code: -5 } }) },
  });
  await app.waitFor("text:Here is the plan.");
  // Stored ui=99 clamps to 16pt: sidebar and session pill scale cleanly together.
  expect(app.spanStyle("id:sidebar-new-session >> text:New session").fontSize).toBe(16);
  expect(app.spanStyle("id:session-pill-title >> text:Look around and tell me what this project is").fontSize).toBe(15);

  await app.press("label:Settings");
  expect(app.enabled("label:Increase interface size")).toBe(false);
  expect(app.enabled("label:Increase body text size")).toBe(false);
  expect(app.enabled("label:Decrease code size")).toBe(false);
  await app.press("label:Decrease interface size");
  await app.press("label:Decrease body text size");
  await app.press("label:Increase code size");
  await app.press("label:Increase code size");
  expect(app.spanStyle("text:Sidebar & tab label").fontSize).toBe(15);
  expect(app.spanStyle("text:git diff --stat").fontSize).toBe(12);
  await tryShotBytes(app, `${OUT}-font-sizes.png`);
  expect(JSON.parse(app.storage()[key]).fontSizes).toEqual({ ui: 15, reading: 21, code: 12 });
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:settings-nav-general") === 0);
  expect(app.spanStyle("id:sidebar-new-session >> text:New session").fontSize).toBe(15);
  expect(app.spanStyle("id:session-pill-title >> text:Look around and tell me what this project is").fontSize).toBe(14);
  expect(app.spanStyle("label:Conversation >> text:Look around and tell me what this project is").fontSize).toBe(21);
  expect(app.spanStyle("text:Here is the plan.").fontSize).toBe(21);
  expect(app.spanStyle("text:const answer = 42;").fontSize).toBe(12);
  expect(app.spanStyle("text:Ask Pi…").fontSize).toBe(21);
  await app.press("label:Settings");
  await app.press("text:Reset sizes");
  expect(JSON.parse(app.storage()[key]).fontSizes).toEqual({ ui: 13, reading: 14, code: 11 });
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:settings-nav-general") === 0);
  expect(app.spanStyle("id:sidebar-new-session >> text:New session").fontSize).toBe(13);
  expect(app.spanStyle("id:session-pill-title >> text:Look around and tell me what this project is").fontSize).toBe(12);
});

test("Shortcuts lists real app bindings as physical split keycaps with zero zombie rows", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: { "harness.scenario": "welcome" },
  });
  await app.waitFor("text:What are we building?");

  await app.press("label:Settings");
  await app.waitFor("id:settings-nav-shortcuts");
  // Automations is a tab of its own now, not a Settings section.
  expect(app.count("id:settings-nav-automations")).toBe(0);
  await app.press("id:settings-nav-shortcuts");
  await app.waitFor("text:Complete the highlighted command");

  const texts = app.texts();
  for (const row of [
    "Command palette",
    "Keyboard shortcuts",
    "Hide or show sidebar",
    "Super Agent Details",
    "New tab",
    "Previous tab",
    "Next tab",
    "Switch to tab 1–9",
    "Reopen closed tab",
    "Toggle split view",
    "Toggle sidebar width",
    "Escape",
    "New session",
    "Compare agents",
    "Stop",
    "Open in split view",
    "Send",
    "Insert a new line",
    "Queue a follow-up",
    "Slash commands",
    "Ask Pip",
    "Switch image",
    "Zoom and reset image",
  ]) {
    expect(texts).toContain(row);
  }
  // Retired / zombie shortcuts are gone.
  for (const zombie of ["Toggle the bottom panel", "Super Agent Panel", "Next and previous tab"]) {
    expect(texts).not.toContain(zombie);
  }
  // Chords split into individual physical keycaps in Apple HIG order (no fused "⇧⌘O").
  expect(texts).not.toContain("⇧⌘O");
  expect(texts).not.toContain("⌘K");
  expect(app.count("id:shortcut-row-compare-agents >> text:⇧")).toBe(1);
  expect(app.count("id:shortcut-row-compare-agents >> text:⌘")).toBe(1);
  expect(app.count("id:shortcut-row-compare-agents >> text:O")).toBe(1);
  expect(app.count("id:shortcut-row-command-palette >> text:⌘")).toBe(1);
  expect(app.count("id:shortcut-row-command-palette >> text:K")).toBe(1);
  expect(app.count("id:shortcut-row-queue-followup >> text:⌘")).toBe(1);
  expect(app.count("id:shortcut-row-queue-followup >> text:↩")).toBe(1);
  expect(app.count("id:shortcut-row-switch-tab-number >> text:–")).toBe(1);
  expect(app.count("id:shortcut-row-complete-highlighted >> text:/")).toBe(1);
  expect(app.count("id:shortcut-row-complete-highlighted >> text:↩")).toBe(1);
  expect(app.count("id:shortcut-row-complete-highlighted >> text:⇥")).toBe(1);
  expect(app.count("id:shortcut-row-run-shell-command >> text:!")).toBe(1);
  expect(app.count("id:shortcut-row-run-shell-command >> text:!!")).toBe(1);
  expect(app.count("id:shortcut-row-lightbox-zoom >> text:+")).toBe(1);
  expect(app.count("id:shortcut-row-lightbox-zoom >> text:−")).toBe(1);
  expect(app.count("id:shortcut-row-lightbox-zoom >> text:0")).toBe(1);
});

test("Settings section switches land settled on the first frame", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    colorScheme: "dark",
    storage: { "harness.scenario": "history" },
  });
  await app.waitFor("text:Here is the plan.");

  await app.press("label:Settings");
  await app.waitFor("id:settings-nav-agents");
  await app.wait(300);

  const checkSwitch = async (label: string, targetSelector: string, readyText: string) => {
    const pressing = app.press(targetSelector);
    let landed = false;
    for (let i = 0; i < 120; i++) {
      if (app.texts().includes(readyText)) {
        landed = true;
        break;
      }
      await app.wait(10);
    }
    expect(landed).toBe(true);
    const b0 = await tryShotBytes(app, `${OUT}-${label}-f0.png`);
    const b1 = await tryShotBytes(app, `${OUT}-${label}-f1.png`);
    await pressing;
    await app.wait(500);
    const bs = await tryShotBytes(app, `${OUT}-${label}-settled.png`);
    if (b0 && b1 && bs) {
      const f0 = await decodeLumGridAsync(b0, 8);
      const f1 = await decodeLumGridAsync(b1, 8);
      const settled = await decodeLumGridAsync(bs, 8);
      const x0 = Math.round(settled.width * 0.35);
      const x1 = Math.round(settled.width * 0.82);
      const y0 = Math.round(settled.height * 0.15);
      const y1 = Math.round(settled.height * 0.85);
      expect(pixelDiff(f0, settled, x0, x1, y0, y1)).toBeLessThan(0.02);
      expect(pixelDiff(f1, settled, x0, x1, y0, y1)).toBeLessThan(0.02);
    }
  };

  await checkSwitch("general-to-agents", "id:settings-nav-agents", "Coding Agent Harnesses");
  await checkSwitch("agents-to-usage", "id:settings-nav-usage", "By agent");
  await checkSwitch("usage-to-general", "id:settings-nav-general", "Appearance");
}, 60000);

test("dynamic wallpaper entry points show in Settings and Command Palette, and stored dynamic prefs survive a reload", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    storage: {
      "harness.scenario": "welcome",
      "pipi.prefs.v1": JSON.stringify({
        workspaces: ["/Users/pip/code/pipi"],
        activeWorkspace: "/Users/pip/code/pipi",
        wallpaper: {
          path: `preset:${PRESET}`,
          name: PRESET_META.name,
          width: 1920,
          height: 1080,
          adjustment: { focalX: 0.5, focalY: 0.5, zoom: 1 },
          kind: "shader",
          preset: PRESET,
        },
        wallpaperEffect: "ripple",
        wallpaperInteractive: true,
        wallpaperAgentReactive: true,
        wallpaperPaused: true,
      }),
    },
  });
  await app.waitFor("text:What are we building?");

  await app.press("label:Settings");
  await app.waitFor("text:Appearance");
  expect(app.texts()).not.toContain("Interactive wallpaper");
  await app.press("id:wallpaper-advanced-toggle");
  await app.waitFor("text:Interactive wallpaper");
  const settingsTexts = app.texts();
  // A stored live shader wallpaper loads as itself — not normalized away.
  expect(settingsTexts).toContain("Live wallpaper presets");
  expect(settingsTexts).toContain(PRESET_META.en);
  expect(settingsTexts).toContain("Interactive wallpaper");
  expect(settingsTexts).toContain("React to agent activity");
  expect(settingsTexts).toContain("Auto-pause");
  // The stored overlay effect is masked on a live shader — the picker is a
  // still image's own control and stays out of dynamic kinds.
  expect(settingsTexts).not.toContain("Wallpaper effect");
  // The stored pause survived too: a pausable wallpaper offers Resume.
  expect(settingsTexts).toContain("Resume");

  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:settings-nav-agents") === 0);

  await app.keyboard.press("mod+k");
  // Ask for the feature by name: the palette's unfiltered viewport can start
  // lower in its virtualized rows, while the command itself must answer its keywords.
  await app.type("label:Commands", "wallpaper");
  await app.waitFor("text:Random Wallpaper");
  await app.waitUntil(() => app.texts().some((t) => t.includes("Live Wallpaper")));
  const paletteTexts = app.texts();
  expect(paletteTexts.some((t) => t.includes("Live Wallpaper"))).toBe(true);
  expect(paletteTexts).toContain("Resume Dynamic Wallpaper");
  await app.keyboard.press("escape");

  // With a still image and no animated effect, the dynamic controls exist but
  // pause/mute stay away — nothing on it can pause.
  const staticApp = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    storage: {
      "harness.scenario": "welcome",
      "harness.wallpaper": "{}",
      "pipi.prefs.v1": JSON.stringify({
        workspaces: ["/Users/pip/code/pipi"],
        activeWorkspace: "/Users/pip/code/pipi",
        wallpaperEffect: "none",
      }),
    },
  });
  await staticApp.waitFor("text:What are we building?");
  await staticApp.press("label:Settings");
  await staticApp.waitFor("text:Wallpaper");
  expect(staticApp.texts()).not.toContain("Wallpaper effect");
  await staticApp.press("id:wallpaper-advanced-toggle");
  await staticApp.waitFor("text:Wallpaper effect");
  const staticTexts = staticApp.texts();
  expect(staticTexts).toContain("Replace");
  expect(staticTexts).toContain("Dither");
  expect(staticTexts).toContain("ASCII");
  expect(staticTexts).toContain("Halftone");
  expect(staticTexts).toContain("Scanlines");
  expect(staticTexts).toContain("Ripple");
  expect(staticTexts).toContain("Rain");
  expect(staticTexts).toContain("Live wallpaper presets");
  expect(staticTexts).toContain("Interactive wallpaper");
  expect(staticTexts).toContain("React to agent activity");
  expect(staticTexts).toContain("Auto-pause");
  expect(staticTexts).toContain("Match wallpaper colors");
  expect(staticTexts).not.toContain("Pause");
  expect(staticTexts).not.toContain("Resume");
  expect(staticTexts).not.toContain("Mute");
  expect(staticTexts).not.toContain("Video click action");
});

test("General wallpaper preset cards render four aligned cards and theme-synced presets never hijack palette colors", async () => {
  const key = "pipi.prefs.v1";
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 900,
    platform: "macos",
    locale: "en-US",
    storage: {
      "harness.scenario": "welcome",
      [key]: JSON.stringify({
        workspaces: ["/Users/pip/code/pipi"],
        activeWorkspace: "/Users/pip/code/pipi",
        themePreset: "tokyo",
        accentColor: "auto",
        wallpaperThemeColors: true,
        wallpaper: {
          path: "preset:aurora",
          name: "Aurora",
          width: 1920,
          height: 1080,
          adjustment: { focalX: 0.5, focalY: 0.5, zoom: 1 },
          kind: "shader",
          preset: "aurora",
        },
      }),
    },
  });
  await app.waitFor("text:What are we building?");
  await app.press("label:Settings");
  await app.waitFor("id:wallpaper-preset-aurora");

  const ids = ["aurora", "pixel", "ascii", "jelly"] as const;
  const boxes = ids.map((id) => {
    expect(app.count(`id:wallpaper-preset-${id}`)).toBe(1);
    return app.layout(`id:wallpaper-preset-${id}`)!;
  });
  expect(new Set(boxes.map((b) => Math.round(b.y))).size).toBe(1);
  const panel = app.layout("id:settings-modal-panel")!;
  for (const box of boxes) {
    expect(box.x).toBeGreaterThanOrEqual(panel.x - 0.5);
    expect(box.x + box.width).toBeLessThanOrEqual(panel.x + panel.width + 0.5);
    expect(box.width).toBeGreaterThan(80);
  }

  // Even with wallpaperThemeColors stored true, aurora/pixel/ascii carry no dominantColor,
  // so ThemePicker shows no wallpaper tint takeover notice and Match wallpaper colors stays hidden.
  expect(app.texts()).not.toContain("Wallpaper colors take priority");
  await app.press("id:wallpaper-advanced-toggle");
  await app.waitFor("text:Interactive wallpaper");
  expect(app.texts()).not.toContain("Match wallpaper colors");

  // Switching across pixel and ascii preserves no dominantColor; jelly exposes Match wallpaper colors.
  await app.press("id:wallpaper-preset-pixel");
  await app.waitUntil(() => JSON.parse(app.storage()[key] ?? "{}").wallpaper?.preset === "pixel");
  expect(JSON.parse(app.storage()[key] ?? "{}").wallpaper?.dominantColor).toBeUndefined();
  expect(app.texts()).not.toContain("Match wallpaper colors");

  await app.press("id:wallpaper-preset-ascii");
  await app.waitUntil(() => JSON.parse(app.storage()[key] ?? "{}").wallpaper?.preset === "ascii");
  expect(JSON.parse(app.storage()[key] ?? "{}").wallpaper?.dominantColor).toBeUndefined();
  expect(app.texts()).not.toContain("Match wallpaper colors");

  await app.press("id:wallpaper-preset-jelly");
  await app.waitUntil(() => JSON.parse(app.storage()[key] ?? "{}").wallpaper?.preset === "jelly");
  expect(JSON.parse(app.storage()[key] ?? "{}").wallpaper?.dominantColor).toBe("#3340c8");
  await app.waitFor("text:Match wallpaper colors");
});

test("Settings opened over a document never opens Agent Space or brings it back with Pip's chat", async () => {
  const now = Date.now();
  const pip = {
    id: "s_pip", title: "Pip", titleLocked: true, persona: true, personaId: "default", cwd: "/Users/pip/.pipi/persona",
    agentId: "pi", agentName: "Pi", driver: "pi", runtimeMode: "full-access", status: "idle", unread: false, loaded: true,
    depth: 0, createdAt: now - 90_000, lastActive: now - 90_000,
  };
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    storage: {
      "harness.scenario": "welcome",
      "harness.dataDir": tempDir("pipi-settings-drawer"),
      "harness.files": "{}",
      "pipi.prefs.v1": "{}",
      "harness.daemonSessions": JSON.stringify([pip]),
    },
  });
  await app.waitFor("text:What are we building?");
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.");
  await app.keyboard.press("mod+shift+i");
  await app.waitFor("id:persona-inspector");

  // A document comes forward in a tab of its own: the Super Agent inspector belongs to
  // the chat surface, so switching to a document closes it automatically.
  await app.keyboard.press("mod+shift+n");
  await app.waitFor("label:Document");
  await app.waitUntil(() => app.count("id:persona-inspector") === 0);

  // Settings over the document is still over the document.
  await app.press("label:Settings");
  await app.waitFor("id:settings-nav-agents");
  await app.wait(320);
  expect(app.count("id:persona-inspector")).toBe(0);
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:settings-nav-agents") === 0);
  await app.wait(320);
  expect(app.shows("label:Document")).toBe(true);
  expect(app.count("id:persona-inspector")).toBe(0);

  // Returning to Pip's chat does not resurrect the dismissed inspector.
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.");
  expect(app.count("id:persona-inspector")).toBe(0);
});

test("Sessions settings offers one cleanup row for missing folders and finished temp runs, and clears both", async () => {
  const now = Date.now();
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: {
      "harness.scenario": "welcome",
      "harness.workspaceHealth": JSON.stringify({
        missingWorkspaces: ["/Users/pip/code/gone-project"],
        staleSessionIds: ["s_stale_temp"],
      }),
      "harness.daemonSessions": JSON.stringify([
        {
          id: "s_stale_temp",
          title: "Finished temp run",
          cwd: "/tmp/pipi-ws/w04",
          agentId: "pi",
          agentName: "Pi",
          driver: "pi",
          runtimeMode: "full-access",
          status: "idle",
          unread: false,
          loaded: false,
          depth: 0,
          createdAt: now - 60_000,
          lastActive: now - 60_000,
        },
      ]),
      "pipi.prefs.v1": JSON.stringify({
        workspaces: ["/Users/pip/code/pipi", "/Users/pip/code/gone-project"],
        activeWorkspace: "/Users/pip/code/pipi",
        onboardingCompleted: true,
        sidebarOpen: true,
      }),
    },
  });
  await app.waitFor("text:What are we building?");
  await app.press("label:Settings");
  await app.press("id:settings-nav-sessions");
  await app.waitUntil(() => app.texts().includes("Stale workspaces & background runs"));
  expect(app.texts()).toContain("1 missing folders · 1 finished temp runs");
  // Nothing was cleaned until the person pressed it: the missing folder stays listed.
  expect(JSON.parse(app.storage()["pipi.prefs.v1"] ?? "{}").workspaces).toContain("/Users/pip/code/gone-project");

  await app.press("id:clean-stale-workspaces");
  await app.waitUntil(() => !app.texts().includes("Stale workspaces & background runs"));
  expect(app.texts()).toContain("Cleaned up 1 missing folders and 1 stale runs");
  expect(JSON.parse(app.storage()["pipi.prefs.v1"] ?? "{}").workspaces).toEqual(["/Users/pip/code/pipi"]);
});

// ── ACP Registry ────────────────────────────────────────────────────────────

const ACP_REGISTRY_FIXTURE = {
  ok: true as const,
  fetchedAt: 1_700_000_000_000,
  cached: false,
  agents: [
    {
      id: "agoragentic-acp",
      name: "Agoragentic",
      version: "1.3.0",
      description: "Agent marketplace with pay-per-call capabilities.",
      repository: "https://github.com/rhein1/agoragentic-integrations",
      distributionKind: "npx" as const,
      command: "npx",
      packageName: "agoragentic-mcp@1.3.0",
      args: ["--acp"],
      env: {},
      platformSupported: true,
      installHint: "npx -y agoragentic-mcp@1.3.0 --acp",
    },
    {
      id: "claude-acp",
      name: "Claude Agent",
      version: "0.115.0",
      description: "ACP wrapper for Anthropic's Claude",
      repository: "https://github.com/agentclientprotocol/claude-agent-acp",
      distributionKind: "npx" as const,
      command: "npx",
      packageName: "@agentclientprotocol/claude-agent-acp@0.115.0",
      args: [],
      env: {},
      platformSupported: true,
      installHint: "npx -y @agentclientprotocol/claude-agent-acp@0.115.0",
    },
    {
      id: "autohand",
      name: "Autohand Code",
      version: "1.0.0",
      description: "An autonomous coding CLI.",
      repository: "https://github.com/autohandai/autohand",
      distributionKind: "binary" as const,
      command: "autohand",
      packageName: "",
      args: ["--acp"],
      env: {},
      platformSupported: true,
      installHint: "Install autohand from https://github.com/autohandai/autohand",
    },
    {
      id: "fast-agent",
      name: "fast-agent",
      version: "0.10.66",
      description: "Code and build agents with multi-provider support.",
      distributionKind: "uvx" as const,
      command: "uvx",
      packageName: "fast-agent-acp==0.10.66",
      args: ["-x"],
      env: {},
      platformSupported: true,
      installHint: "uvx fast-agent-acp==0.10.66 -x",
    },
  ],
};

test("Settings → Agents browses the official ACP registry lazily and adds an agent in one click", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 900,
    platform: "macos",
    locale: "en-US",
    storage: {
      "harness.scenario": "welcome",
      "harness.acpRegistry": JSON.stringify(ACP_REGISTRY_FIXTURE),
      "harness.acpRegistryCalls": "1",
    },
  });
  await app.waitFor("text:What are we building?");
  await app.press("label:Settings");
  await app.press("id:settings-nav-agents");
  await app.waitFor("text:Custom ACP Agents");

  // Collapsed and lazy: opening Settings does not touch the registry.
  await app.wait(200);
  expect(app.shows("id:acp-registry-panel")).toBe(false);
  expect(app.storage()["harness.acpRegistryCallsCount"] ?? "0").toBe("0");

  await app.press("id:acp-registry-toggle");
  await app.waitFor("text:Agoragentic");
  await app.waitUntil(() => (app.storage()["harness.acpRegistryCallsCount"] ?? "0") === "1");
  expect(app.texts()).toContain("Claude Agent");
  expect(app.texts()).toContain("Autohand Code");
  expect(app.texts()).toContain("npx");
  expect(app.texts()).toContain("uvx");
  expect(app.count("id:acp-registry-builtin-claude-acp")).toBe(1);
  expect(app.count("id:acp-registry-add-claude-acp")).toBe(0);
  await tryShotBytes(app, `${OUT}-acp-registry.png`);

  // Search narrows the list, shows an empty state for unmatched queries, and clears back.
  await app.type("label:Search the ACP registry", "autohand");
  expect(app.texts()).toContain("Autohand Code");
  expect(app.texts()).not.toContain("Agoragentic");
  await app.clear("label:Search the ACP registry");
  await app.type("label:Search the ACP registry", "no-such-registry-agent-xyz");
  await app.waitFor("text:No registry agents match your search.");
  await app.clear("label:Search the ACP registry");
  await app.waitFor("text:Agoragentic");

  // One click adds the npx entry with a stable id; the row becomes "Added".
  await app.press("id:acp-registry-add-agoragentic-acp");
  await app.waitUntil(() => {
    const prefs = JSON.parse(app.storage()["pipi.prefs.v1"] ?? "{}") as { customAgents?: { id: string; packageName?: string; distribution?: string }[] };
    return Boolean(prefs.customAgents?.some((agent) => agent.id === "acp-reg-agoragentic-acp" && agent.distribution === "npx"));
  });
  await app.waitFor("id:acp-registry-added-agoragentic-acp");
  expect(app.count("id:acp-registry-add-agoragentic-acp")).toBe(0);

  // One click also adds a uvx entry.
  await app.press("id:acp-registry-add-fast-agent");
  await app.waitUntil(() => {
    const prefs = JSON.parse(app.storage()["pipi.prefs.v1"] ?? "{}") as { customAgents?: { id: string; packageName?: string; distribution?: string }[] };
    return Boolean(prefs.customAgents?.some((agent) => agent.id === "acp-reg-fast-agent" && agent.distribution === "uvx"));
  });
  await app.waitFor("id:acp-registry-added-fast-agent");

  // A binary-only entry opens the custom form pre-filled for the CLI the person installed.
  await app.press("id:acp-registry-configure-autohand");
  await app.waitFor("text:Launch distribution");
  expect(app.value("label:Agent name")).toBe("Autohand Code");
  expect(app.value("label:Executable command")).toBe("autohand");
  expect(app.value("label:Command arguments")).toBe("--acp");
  expect(app.shows("id:acp-registry-panel")).toBe(false);
});

test("Settings → Agents handles an offline ACP registry gracefully and lets the user retry", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 900,
    platform: "macos",
    locale: "en-US",
    storage: {
      "harness.scenario": "welcome",
      "harness.acpRegistry": JSON.stringify({ ok: false, error: "the ACP registry could not be reached (offline or blocked)" }),
      "harness.acpRegistryCalls": "1",
    },
  });
  await app.waitFor("text:What are we building?");
  await app.press("label:Settings");
  await app.press("id:settings-nav-agents");
  await app.waitFor("text:Custom ACP Agents");

  await app.press("id:acp-registry-toggle");
  await app.waitFor("text:the ACP registry could not be reached (offline or blocked)");
  await app.waitUntil(() => (app.storage()["harness.acpRegistryCallsCount"] ?? "0") === "1");
  expect(app.shows("id:acp-registry-retry")).toBe(true);

  await app.press("id:acp-registry-retry");
  await app.waitUntil(() => (app.storage()["harness.acpRegistryCallsCount"] ?? "0") === "2");
});

test("Settings → Usage displays 2-tier pricing, cache hit rate, and switches timeframes cleanly", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    storage: { "harness.scenario": "welcome" },
  });
  await app.waitFor("text:What are we building?");
  await app.press("label:Settings");
  await app.press("id:settings-nav-usage");
  await app.waitFor("text:By agent");

  const allTexts = app.texts();
  expect(allTexts).toContain("≈$8.31");
  expect(allTexts).toContain("Reported $7.42 · Est. $0.89");
  expect(allTexts).toContain("255k in · 153k out · 92% cached");
  expect(allTexts).toContain("760 msgs · 1.9k tools");
  expect(allTexts).toContain("gpt-5.3-codex");
  expect(allTexts).not.toContain("Total");

  // Silent agent footnote appears in Tokens / Cost metrics (Sessions metric promotes Kimi to a row).
  await app.press("id:usage-metric-tokens");
  await app.waitFor("text:No usage reported: Kimi Code (2 sessions)");

  // Switch timeframe to Today: KPI cards and agent list update instantaneously.
  await app.press("text:Today");
  await app.waitFor("text:$1.60");
  const todayTexts = app.texts();
  expect(todayTexts).toContain("12k in · 14k out · 93% cached");
  expect(todayTexts).toContain("Peak 10:00 · 3");
  expect(todayTexts).not.toContain("Claude Code");
  await app.hover("id:usage-stat-sessions");
  await app.wait(800);
  await app.waitUntil(() => app.texts().some((text) => text.endsWith("80 msgs · 140 tools")));

  // Switch to 7d and back to All.
  await app.press("text:7d");
  await app.waitFor("text:Last 7 days");
  await app.press("text:All");
  await app.waitFor("text:≈$8.31");
});

test("Settings → Usage shows session rhythm by hour without losing tokens and cost", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    storage: { "harness.scenario": "welcome" },
  });
  await app.waitFor("text:What are we building?");
  await app.press("label:Settings");
  await app.press("id:settings-nav-usage");
  await app.waitFor("text:By agent");

  // Default metric is Sessions: silent agents become regular rows, footnote hides, By model labels its Tokens basis.
  expect(app.shows("id:usage-metric-sessions")).toBe(true);
  expect(app.shows("id:usage-model-basis")).toBe(true);
  expect(app.texts()).toContain("Kimi Code");
  expect(app.texts()).not.toContain("No usage reported: Kimi Code (2 sessions)");

  // Today renders 24 hourly slots with tooltip on active past hours and none on future hours.
  await app.press("text:Today");
  await app.waitFor("text:Today by hour");
  expect(app.shows("id:usage-chart")).toBe(true);
  for (let h = 0; h < 24; h++) {
    expect(app.shows(`id:usage-hour-${h}`)).toBe(true);
  }
  await app.hover("id:usage-hour-10");
  await app.wait(800);
  await app.waitFor("text:10:00–11:00 · 3 sessions · 160k tokens · $0.55");
  await app.hover("id:usage-hour-16");
  await app.wait(800);
  expect(app.texts().some((text) => text.includes("16:00–17:00"))).toBe(false);

  // Rolling 7d and 30d show calendar week / month session counts in the Sessions card detail.
  await app.press("text:7d");
  await app.waitFor("text:This week 9");
  await app.press("text:30d");
  await app.waitFor("text:This month 27");

  // Tokens and Cost modes keep full existing breakdown and silent footnote.
  await app.press("id:usage-metric-tokens");
  await app.waitFor("text:No usage reported: Kimi Code (2 sessions)");
  expect(app.shows("id:usage-model-basis")).toBe(false);
  await app.press("id:usage-metric-cost");
  await app.waitFor("text:≈$8.31");
  expect(app.texts()).toContain("No usage reported: Kimi Code (2 sessions)");

  // Legacy payload without rhythm gracefully falls back to 2 metrics, no Today chart, and msgs/tools detail.
  const legacyApp = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    storage: { "harness.scenario": "welcome", "harness.usageLegacy": "1" },
  });
  await legacyApp.waitFor("text:What are we building?");
  await legacyApp.press("label:Settings");
  await legacyApp.press("id:settings-nav-usage");
  await legacyApp.waitFor("text:By agent");
  expect(legacyApp.shows("id:usage-metric-sessions")).toBe(false);
  expect(legacyApp.shows("id:usage-metric-tokens")).toBe(true);
  expect(legacyApp.shows("id:usage-metric-cost")).toBe(true);
  await legacyApp.press("text:Today");
  await legacyApp.waitFor("text:80 msgs · 140 tools");
  expect(legacyApp.shows("id:usage-chart")).toBe(false);
});

test("Settings → Usage names why a model is unpriced and which price an alias borrows, without new badges", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    storage: { "harness.scenario": "welcome" },
  });
  await app.waitFor("text:What are we building?");
  await app.press("label:Settings");
  await app.press("id:settings-nav-usage");
  await app.waitFor("text:By model");

  const texts = app.texts();
  expect(texts).toContain("swe-2-1-medium");
  expect(texts.some((text) => text.endsWith(" · 9 calls · No public price"))).toBe(true);
  // A priced row carries no reason, and the alias row keeps its own id on screen.
  expect(texts.some((text) => text.endsWith(" · 14 calls"))).toBe(true);
  expect(texts.filter((text) => text.includes("No public price"))).toHaveLength(1);
  expect(texts).toContain("gemini-pro-orchestrator-neon");

  await app.hover("text:≈$8.31");
  await app.wait(800);
  await app.waitUntil(() =>
    app.texts().some((text) => text.endsWith(" · Estimated at public API list prices as of 2026-12-15; subscription plans may cost less.")),
  );

  await app.hover("text:264k · ≈$0.18");
  await app.wait(800);
  await app.waitFor("text:Priced as gemini-4-neon");
});

test("Settings → Memory presents cross-agent memories cleanly without schema jargon or budget meters", async () => {
  const now = Date.now();
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    storage: {
      "harness.scenario": "welcome",
      "pipi.prefs.v1": "{}",
      "harness.daemonSessions": JSON.stringify([
        {
          id: "s_pip", title: "Pip", titleLocked: true, persona: true, personaId: "default", cwd: "/Users/pip/.pipi/persona",
          agentId: "pi", agentName: "Pi", driver: "pi", runtimeMode: "full-access", status: "idle", unread: false, loaded: true,
          depth: 0, createdAt: now - 90_000, lastActive: now - 90_000,
        },
        {
          id: "s_researcher", title: "Researcher", titleLocked: true, persona: true, personaId: "researcher", cwd: "/Users/pip/.pipi/personas/researcher",
          agentId: "pi", agentName: "Pi", driver: "pi", runtimeMode: "full-access", status: "idle", unread: false, loaded: true,
          depth: 0, createdAt: now - 80_000, lastActive: now - 80_000,
        },
      ]),
      "harness.memories": JSON.stringify([
        { id: "m_shared", persona_id: "global", scope: "global", kind: "preference", title: "Prefer concise replies", content: "Always **keep** answers crisp", tags: "", pinned: 1, created_at: now - 3600_000, updated_at: now - 3600_000, archived_at: null },
        { id: "m_res", persona_id: "researcher", scope: "persona", kind: "decision", title: "Track systems papers", content: "Focus on `OSDI` and `SOSP`", tags: "", pinned: 0, created_at: now - 1800_000, updated_at: now - 1800_000, archived_at: null },
      ]),
    },
  });
  await app.waitFor("text:What are we building?");
  await app.press("label:Settings");
  await app.waitFor("id:settings-nav-memory");
  await app.press("id:settings-nav-memory");
  await app.waitFor("id:agent-memory-row-m_shared");
  await app.waitFor("id:agent-memory-row-m_res");

  expect(app.count("id:agent-memory-owner-global-m_shared")).toBe(1);
  expect(app.count("id:agent-memory-owner-persona-m_res")).toBe(1);
  expect(app.count("id:agent-memory-pinned-icon-m_shared")).toBe(1);
  expect(app.count("id:agent-memory-budget-value")).toBe(0);
  expect(app.count("id:agent-memory-capture")).toBe(0);
  expect(app.texts().some((t) => t.includes("Always keep answers crisp"))).toBe(true);
  expect(app.texts().some((t) => t.includes("Focus on OSDI and SOSP"))).toBe(true);
});

test("SettingsNav groups sections cleanly, supports bilingual search with Enter jump, and lets Escape clear search first", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: { "harness.scenario": "welcome" },
  });
  await app.waitFor("text:What are we building?");
  await app.press("label:Settings");
  await app.waitFor("id:settings-nav-search");

  // Duplicate identity row is gone; semantic visual groups are present.
  expect(app.count("id:settings-identity")).toBe(0);
  expect(app.texts()).toContain("How pipi works");
  expect(app.texts()).toContain("Records & App");

  // Searching filters results and Escape clears the query before closing Settings.
  await app.type("id:settings-nav-search", "快捷键");
  await app.waitFor("id:settings-search-hit-shortcuts");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.value("id:settings-nav-search") === "");
  expect(app.count("id:settings-nav-general")).toBe(1);

  // Typing and pressing Enter jumps directly to the matching section and clears search.
  await app.type("id:settings-nav-search", "shortcuts");
  await app.waitFor("id:settings-search-hit-shortcuts");
  await app.keyboard.press("enter");
  await app.waitFor("text:The keyboard's way around pipi.");
  expect(app.value("id:settings-nav-search")).toBe("");
});

test("General shows 3 Canvas appearance cards, de-trademarked palettes, dynamic subtitle, and transcript width for coding sessions", async () => {
  const key = "pipi.prefs.v1";
  const app = await open("./Harness.tsx", {
    width: 1440,
    height: 900,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: { "harness.scenario": "history" },
  });
  await app.waitFor("text:Here is the plan.");
  const initialComposer = Math.round(app.layout("id:composer-column")!.width);
  expect(initialComposer).toBe(960);

  await app.press("label:Settings");
  await app.waitFor("id:theme-appearance-light");
  expect(app.count("id:theme-appearance-system")).toBe(1);
  expect(app.count("id:theme-appearance-dark")).toBe(1);
  expect(app.texts()).toContain("Warm Paper");
  expect(app.texts()).toContain("Graphite");
  expect(app.texts()).not.toContain("Notion");
  expect(app.texts()).not.toContain("Linear");
  expect(app.texts()).toContain("pipi matches your system appearance.");

  await app.press("id:theme-appearance-light");
  await app.press("id:theme-preset-paper");
  await app.waitFor("text:Light appearance · Warm Paper");

  await app.press("id:settings-transcript-width-narrow");
  await app.waitUntil(() => JSON.parse(app.storage()[key] ?? "{}").transcriptWidth === "narrow");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:settings-nav-general") === 0);
  expect(Math.round(app.layout("id:composer-column")!.width)).toBe(720);

  await app.press("label:Settings");
  await app.waitFor("id:settings-transcript-width-wide");
  await app.press("id:settings-transcript-width-wide");
  await app.waitUntil(() => JSON.parse(app.storage()[key] ?? "{}").transcriptWidth === "wide");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:settings-nav-general") === 0);
  expect(Math.round(app.layout("id:composer-column")!.width)).toBeGreaterThan(1000);

  await app.press("label:Settings");
  await app.waitFor("id:settings-transcript-width-full");
  await app.type("id:settings-nav-search", "全宽");
  await app.waitFor("id:settings-search-hit-transcript-width");
  await app.keyboard.press("enter");
  await app.press("id:settings-transcript-width-full");
  await app.waitUntil(() => JSON.parse(app.storage()[key] ?? "{}").transcriptWidth === "full");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:settings-nav-general") === 0);
  // Hide sidebar so the pane widens past 1160px on a 1440px window and full width fills past wide's cap.
  await app.keyboard.press("mod+b");
  await app.waitUntil(() => Math.round(app.layout("id:composer-column")!.width) > 1160, { timeout: 4000 });
  expect(Math.round(app.layout("id:composer-column")!.width)).toBeGreaterThan(1160);
});

test("Sessions dims Can message in place when Let agents drive sessions is off", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: { "harness.scenario": "welcome" },
  });
  await app.waitFor("text:What are we building?");
  await app.press("label:Settings");
  await app.press("id:settings-nav-sessions");
  await app.waitFor("text:Can message");
  await app.press("label:Let agents drive sessions");
  await app.wait(100);
  // Stays mounted in place instead of collapsing height.
  expect(app.texts()).toContain("Can message");
});

test("narrow Settings Archive page renders a back button that returns to the section list", async () => {
  const app = await open("./Harness.tsx", {
    width: 560,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: { "harness.scenario": "welcome" },
  });
  await app.waitFor("text:What are we building?");
  await app.keyboard.press("mod+,");
  await app.waitFor("id:settings-nav-archive");

  await app.press("id:settings-nav-archive");
  await app.waitFor("text:Archive inactive conversations");
  await app.waitFor("id:settings-back");
  expect(app.count("id:settings-back >> text:Settings")).toBe(1);

  await app.press("id:settings-back");
  await app.waitFor("id:settings-nav-archive");
});

test("Escape clears Settings search first and steps back from Pi Providers without closing Settings on a single press", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: { "harness.scenario": "welcome" },
  });
  await app.waitFor("text:What are we building?");
  await app.press("label:Settings");
  await app.waitFor("id:settings-nav-agents");

  await app.press("id:settings-nav-agents");
  await app.waitFor("text:Coding Agent Harnesses");
  await app.press("text:Providers");
  await app.waitFor("text:Anthropic");

  // With both a search term and Pi Providers open: 1st Escape clears search, 2nd leaves Providers, 3rd leaves Settings.
  await app.type("id:settings-nav-search", "archive");
  await app.waitFor("id:settings-search-hit-archive");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.value("id:settings-nav-search") === "");
  await app.wait(220);
  expect(app.count("id:settings-nav-agents")).toBe(1);
  expect(app.count("text:Anthropic")).toBe(1);

  await app.keyboard.press("escape");
  await app.waitFor("text:Coding Agent Harnesses");
  await app.wait(220);
  expect(app.count("id:settings-nav-agents")).toBe(1);

  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:settings-nav-agents") === 0);
});


test("Shortcuts supports live search, group tabs, empty state clear, and layered Escape", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: { "harness.scenario": "welcome" },
  });
  await app.waitFor("text:What are we building?");

  await app.press("label:Settings");
  await app.waitFor("id:settings-nav-shortcuts");
  await app.press("id:settings-nav-shortcuts");
  await app.waitFor("id:shortcuts-search");

  // Group filter narrows visible sections.
  await app.press("id:shortcuts-group-input");
  await app.waitFor("id:shortcuts-section-input");
  expect(app.count("id:shortcuts-section-navigation")).toBe(0);
  expect(app.count("id:shortcuts-section-docs")).toBe(0);

  // Typing a search query searches across all groups automatically.
  await app.type("id:shortcuts-search", "split");
  await app.waitFor("id:shortcut-row-toggle-split-view");
  expect(app.count("id:shortcut-row-open-in-split-view")).toBe(1);
  expect(app.count("id:shortcuts-match-count")).toBe(1);

  // First Escape clears the shortcuts search without closing Settings.
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.value("id:shortcuts-search") === "");
  expect(app.count("id:settings-nav-shortcuts")).toBe(1);
  expect(app.count("id:shortcuts-section-navigation")).toBe(1);

  // No-match state renders empty card with a working Clear filter action.
  await app.type("id:shortcuts-search", "zzzz-no-match");
  await app.waitFor("id:shortcuts-empty");
  await app.press("id:shortcuts-clear-filter");
  await app.waitUntil(() => app.value("id:shortcuts-search") === "");
  expect(app.count("id:shortcuts-section-navigation")).toBe(1);

  // Second Escape with empty search closes Settings.
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:settings-nav-shortcuts") === 0);
});

test("Settings provides dialog/tablist semantics, keyboard search selection, roving vertical tabs, and focus return", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: { "harness.scenario": "welcome" },
  });
  await app.waitFor("text:What are we building?");
  await app.waitFor("id:composer-input");

  // Open Settings via shortcut: dialog semantics + auto-focus on nav search input.
  await app.keyboard.press("mod+,");
  await app.waitFor("id:settings-modal-panel");
  const dialogNode = app.accessibility("id:settings-modal-panel");
  expect(dialogNode?.role).toBe("dialog");
  expect(dialogNode?.label).toBe("Settings");
  const tablistNode = app.accessibility("label:Settings sections");
  expect(tablistNode?.role).toBe("tablist");
  expect(app.accessibility("id:settings-nav-general")?.role).toBe("tab");
  expect(app.accessibility("id:settings-nav-general")?.selected).toBe(true);

  // Typing immediately after opening lands in settings-nav-search (auto-focused on open).
  await app.wait(40);
  await app.keyboard.press("a");
  await app.waitUntil(() => app.value("id:settings-nav-search") === "a", { timeout: 2000 });

  // Multi-hit search: ArrowDown/ArrowUp move selected highlight without NaN, Enter navigates to highlighted hit.
  await app.clear("id:settings-nav-search");
  await app.type("id:settings-nav-search", "agent");
  await app.waitFor("id:settings-search-hit-agents");
  await app.waitFor("id:settings-search-hit-providers");
  await app.waitFor("id:settings-search-hit-agent-collab");
  expect(app.accessibility("id:settings-search-hit-agents")?.selected).toBe(true);
  expect(app.accessibility("id:settings-search-hit-providers")?.selected).toBe(false);

  await app.keyboard.press("down");
  await app.waitUntil(() => app.accessibility("id:settings-search-hit-providers")?.selected === true, { timeout: 2000 });
  expect(app.accessibility("id:settings-search-hit-agents")?.selected).toBe(false);

  await app.keyboard.press("up");
  await app.waitUntil(() => app.accessibility("id:settings-search-hit-agents")?.selected === true, { timeout: 2000 });

  // Step down to "agent-collab" (index 3, Sessions) and press Enter to jump to Sessions.
  await app.keyboard.press("down");
  await app.keyboard.press("down");
  await app.keyboard.press("down");
  await app.waitUntil(() => app.accessibility("id:settings-search-hit-agent-collab")?.selected === true, { timeout: 2000 });
  await app.keyboard.press("enter");
  await app.waitUntil(() => app.accessibility("id:settings-nav-sessions")?.selected === true, { timeout: 2000 });
  expect(app.value("id:settings-nav-search")).toBe("");

  // Zero-hit search guards ArrowDown/ArrowUp safely without crashing or NaN state.
  await app.type("id:settings-nav-search", "zzzznotfound");
  await app.waitFor("text:No matching settings");
  await app.keyboard.press("down");
  await app.keyboard.press("up");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.value("id:settings-nav-search") === "", { timeout: 2000 });

  // Native vertical <Tabs> roving keyboard navigation: Tab enters the single Tab stop at the selected tab (Sessions),
  // then ArrowDown/ArrowUp/Home/End move between tabs cleanly.
  await app.keyboard.press("tab");
  await app.keyboard.press("down");
  await app.waitUntil(() => app.accessibility("id:settings-nav-memory")?.selected === true, { timeout: 2000 });
  await app.keyboard.press("up");
  await app.waitUntil(() => app.accessibility("id:settings-nav-sessions")?.selected === true, { timeout: 2000 });
  await app.keyboard.press("end");
  await app.waitUntil(() => app.accessibility("id:settings-nav-about")?.selected === true, { timeout: 2000 });
  await app.keyboard.press("home");
  await app.waitUntil(() => app.accessibility("id:settings-nav-general")?.selected === true, { timeout: 2000 });

  // Focus inside the right-hand content pane must NOT let ArrowDown/ArrowUp hijack SettingsNav sections.
  await app.press("id:settings-nav-agents");
  await app.waitFor("label:Search coding agents");
  await app.type("label:Search coding agents", "pi");
  await app.keyboard.press("down");
  await app.keyboard.press("down");
  await app.wait(60);
  expect(app.accessibility("id:settings-nav-agents")?.selected).toBe(true);
  await app.clear("label:Search coding agents");

  // Shortcuts page lists the new split pane focus shortcuts.
  await app.press("id:settings-nav-shortcuts");
  await app.waitFor("text:Focus left or right pane");

  // Leaving Settings via Escape restores keyboard focus to the underlying chat composer.
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:settings-nav-general") === 0, { timeout: 2000 });
  await app.wait(40);
  await app.keyboard.press("k");
  await app.waitUntil(() => app.value("id:composer-input") === "k", { timeout: 2000 });
});

test("mod+/ toggles Shortcuts directly on desktop and lands straight on Shortcuts in narrow windows", async () => {
  const desktop = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: { "harness.scenario": "welcome" },
  });
  await desktop.waitFor("text:What are we building?");

  // Open Command Palette first, then press mod+/ — Palette closes and Shortcuts opens.
  await desktop.keyboard.press("mod+k");
  await desktop.waitFor("text:Current context");
  await desktop.keyboard.press("mod+/");
  await desktop.waitFor("id:shortcuts-search");
  expect(desktop.count("text:Current context")).toBe(0);

  // Pressing mod+/ again while on Shortcuts closes Settings.
  await desktop.keyboard.press("mod+/");
  await desktop.waitUntil(() => desktop.count("id:settings-nav-shortcuts") === 0);

  // Narrow window: mod+/ bypasses the section nav list and lands straight on Shortcuts with no overflow.
  const narrow = await open("./Harness.tsx", {
    width: 390,
    height: 844,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: { "harness.scenario": "welcome" },
  });
  await narrow.waitFor("text:What are we building?");
  await narrow.keyboard.press("mod+/");
  await narrow.waitFor("id:shortcuts-search");
  expect(narrow.shows("id:settings-nav-general")).toBe(false);
  const searchBox = narrow.layout("id:shortcuts-search")!;
  expect(searchBox).toBeTruthy();
  expect(searchBox.x + searchBox.width).toBeLessThanOrEqual(390.5);
  const tabRangeRow = narrow.layout("id:shortcut-row-switch-tab-number")!;
  expect(tabRangeRow).toBeTruthy();
  expect(tabRangeRow.x + tabRangeRow.width).toBeLessThanOrEqual(390.5);

  // Pressing mod+/ again closes Settings cleanly.
  await narrow.keyboard.press("mod+/");
  await narrow.waitUntil(() => narrow.count("id:shortcuts-search") === 0);
});

test("opening Settings directly on a paged agent does not steal focus to settings-nav-search", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: { "harness.scenario": "connect" },
  });
  await app.waitFor("text:Configure Pi");
  await app.press("text:Configure Pi");
  await app.waitFor("text:Anthropic");
  await app.wait(40);
  await app.keyboard.press("q");
  await app.wait(40);
  expect(app.value("id:settings-nav-search")).toBe("");
});
