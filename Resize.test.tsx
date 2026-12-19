import { expect, open, test } from "nsh/test";
import type { App, OpenOptions, ViewLayout } from "nsh/test";
import { KEEP_ALIVE_CODING_LIMIT } from "./lib/session-switch";

// Window and split resizing must spend its layout work on the transcript the
// reader is looking at. A parked Keep-Alive surface keeps its last non-zero
// size far offscreen instead of reflowing with every viewport pixel, and the
// split pane keeps its own single live transcript rather than growing another
// hidden pool.
//
//   nsh test Resize.test.tsx

const launch = (scenario = "welcome", extra: Record<string, string> = {}, platform: "macos" | "windows" | "linux" = "macos", viewport: Pick<OpenOptions, "width" | "height" | "clock"> = {}) =>
  open("./Harness.tsx", {
    width: 1180,
    height: 780,
    ...viewport,
    platform,
    locale: "en-US",
    storage: { "harness.scenario": scenario, "harness.distinct": "1", "harness.resizeDebug": "1", ...extra },
  });

const REFACTOR = "Refactor the transcript reducer";
const NOTES = "Release notes for 0.1";
const LOOK = "Look around and tell me what this project is";
const WHY = "Why does the build fail on Linux?";
const PERSONA_HISTORY = JSON.stringify([
  { role: "user", content: "Hello Pip", timestamp: 1 },
  {
    role: "assistant",
    content: [{ type: "text", text: "Hello." }],
    provider: "test",
    model: "test",
    timestamp: 2,
    stopReason: "stop",
  },
]);
const RESIZE_HISTORY_PAIRS = 24;
const resizeProbeText = (n: number) => `Resize probe ${n}: keep this bottom-pinned transcript steady while the window crosses the narrow folding boundary.`;
const resizeReplyText = (n: number) => {
  const paragraph = (part: string, seed: number, letter: string) =>
    `Resize reply ${n} ${part}: ${"the transcript wraps across another line while the end stays anchored without oscillation ".repeat(4)}${letter.repeat(seed)}`;
  const paragraphs = [
    paragraph("alpha", (n * 17) % 43, "x"),
    paragraph("beta", (n * 29) % 37, "y"),
    paragraph("gamma", 11 + ((n * 13) % 31), "z"),
    paragraph("delta", 7 + ((n * 19) % 29), "w"),
    paragraph("epsilon", 17 + ((n * 23) % 23), "v"),
  ];
  return paragraphs.slice(0, n >= RESIZE_HISTORY_PAIRS - 7 ? paragraphs.length : 2).join("\n\n");
};
const LONG_RESIZE_HISTORY = Array.from({ length: RESIZE_HISTORY_PAIRS }, (_, i) => [
  {
    role: "user",
    content: resizeProbeText(i + 1),
    timestamp: i * 10 + 1,
  },
  {
    role: "assistant",
    content: [
      {
        type: "text",
        text: resizeReplyText(i + 1),
      },
    ],
    provider: "test",
    model: "test",
    timestamp: i * 10 + 2,
    stopReason: "stop",
  },
]).flat();
const row = (title: string) => `id:sidebar-recents >> text:${title}`;

type Parking = {
  live: boolean;
  hidden: boolean;
  left: number;
  width: number;
  height: number;
  measuredLeft: number;
  measuredWidth: number;
  measuredHeight: number;
};

function surfaces(app: App): Map<number, ViewLayout> {
  const found = new Map<number, ViewLayout>();
  for (let key = 1; key <= 40; key++) {
    const layout = app.layout(`id:chat-surface-${key}`);
    if (layout) found.set(key, layout);
  }
  return found;
}


function parkingEntries(app: App): Array<[string, Parking]> {
  return Object.entries(JSON.parse(app.storage()["harness.surfaceParking"] ?? "{}") as Record<string, Parking>);
}

function parking(app: App, key: number): Parking {
  const all = JSON.parse(app.storage()["harness.surfaceParking"] ?? "{}") as Record<string, Parking>;
  const entry = all[String(key)];
  expect(entry).not.toBe(undefined);
  return entry;
}

function visibleSurfaceKey(app: App): number {
  for (const [key, layout] of surfaces(app)) {
    if (!layout.hidden && layout.x > -1000) return key;
  }
  return -1;
}

type GlassEntry = { glassEffect?: string; backdropFilter?: string };
type GlassSnapshot = {
  burst?: boolean;
  count?: number;
  topChrome?: GlassEntry;
  personaCapsule?: GlassEntry;
  sidebar?: GlassEntry;
  composer?: GlassEntry;
  paneVeilReading?: GlassEntry;
  glassRegular?: GlassEntry;
  backdropOnly?: GlassEntry;
  sidebarBlur?: GlassEntry;
  stageCanvas?: GlassEntry;
};

function readGlass(app: App): GlassSnapshot {
  return JSON.parse(app.storage()["harness.topGlass"] ?? "{}") as GlassSnapshot;
}

function readBurstGlass(app: App): GlassSnapshot {
  return JSON.parse(app.storage()["harness.topGlassDuringBurst"] ?? "{}") as GlassSnapshot;
}

type ChatResizeMetrics = {
  scrollSamples: number;
  scrollYReversals: number;
  contentSizeReversals: number;
  viewableSamples: number;
  viewableReversals: number;
  scrollYs?: number[];
  contentSizes?: number[];
  viewableFirsts?: number[];
};

function readChatResizeMetrics(app: App): ChatResizeMetrics {
  return {
    scrollSamples: 0,
    scrollYReversals: 0,
    contentSizeReversals: 0,
    viewableSamples: 0,
    viewableReversals: 0,
    ...JSON.parse(app.storage()["harness.chatResizeMetrics"] ?? "{}"),
  };
}

function expectTopGlassAtRest(app: App) {
  const glass = readGlass(app);
  for (const surface of ["topChrome", "personaCapsule"] as const) {
    const native = glass[surface]?.glassEffect;
    if (native) expect(native).toBe("clear");
    expect(glass[surface]?.backdropFilter).toBe(native ? "blur(32px) saturate(190%)" : "blur(28px) saturate(180%)");
  }
}

function expectTopGlassDuringBurst(app: App, hadNativeGlass: boolean) {
  const glass = readGlass(app);
  for (const surface of ["topChrome", "personaCapsule"] as const) {
    if (hadNativeGlass) {
      expect(glass[surface]?.glassEffect).toBe("clear");
      expect(glass[surface]?.backdropFilter).toBe("blur(32px) saturate(190%)");
    } else {
      // On macOS, backdropFilter-only surfaces (NSVisualEffectView) stay hardware-composited across resize bursts.
      expect(glass[surface]?.backdropFilter).toBe("blur(28px) saturate(180%)");
    }
  }
}

function expectMacNativeGlassActive(app: App) {
  const glass = readGlass(app);
  expect(glass.glassRegular?.glassEffect).toBe("regular");
  expect(glass.glassRegular?.backdropFilter).toBe("blur(28px) saturate(180%)");
  expect(glass.sidebar?.glassEffect).toBe("regular");
  if (glass.topChrome?.glassEffect === "clear") {
    expect(glass.composer?.glassEffect).toBe("regular");
    expect(glass.composer?.backdropFilter).toBe("blur(28px) saturate(180%)");
  } else {
    expect(glass.composer?.glassEffect ?? "").toBe("");
    expect(glass.composer?.backdropFilter).toBe("blur(28px) saturate(180%)");
  }
}

test("a parked Keep-Alive surface keeps its locked size offscreen while the visible transcript follows resize", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");

  await app.press(row(REFACTOR));
  await app.waitFor(`label:Conversation >> text:${REFACTOR}`);
  await app.wait(120);
  const firstKey = visibleSurfaceKey(app);
  expect(firstKey).toBeGreaterThan(0);
  const firstLive = app.layout(`id:chat-surface-${firstKey}`)!;
  expect(firstLive.hidden).toBe(false);
  expect(firstLive.width).toBeGreaterThan(500);
  expect(firstLive.x).toBeGreaterThan(-1000);

  await app.press(row(NOTES));
  await app.waitFor(`label:Conversation >> text:${NOTES}`);
  await app.wait(160);
  const secondKey = visibleSurfaceKey(app);
  expect(secondKey).toBeGreaterThan(0);
  expect(secondKey).not.toBe(firstKey);

  const parkedBefore = parking(app, firstKey);
  expect(parkedBefore.hidden).toBe(true);
  expect(parkedBefore.width).toBe(firstLive.width);
  expect(parkedBefore.height).toBe(firstLive.height);
  expect(parkedBefore.left).toBeLessThan(-50000);
  expect(parkedBefore.measuredLeft).toBeLessThan(-50000);
  expect(parkedBefore.measuredWidth).toBe(firstLive.width);
  expect(parkedBefore.measuredHeight).toBe(firstLive.height);

  const liveBeforeResize = app.layout(`id:chat-surface-${secondKey}`)!;
  await app.setViewport(920, 780);
  const liveAfterResize = app.layout(`id:chat-surface-${secondKey}`)!;
  const parkedAfterResize = parking(app, firstKey);

  expect(liveAfterResize.hidden).toBe(false);
  expect(liveAfterResize.x).toBeGreaterThan(-1000);
  expect(liveBeforeResize.width - liveAfterResize.width).toBeGreaterThan(200);
  expect(parkedAfterResize.hidden).toBe(true);
  expect(parkedAfterResize.width).toBe(firstLive.width);
  expect(parkedAfterResize.height).toBe(firstLive.height);
  expect(parkedAfterResize.left).toBeLessThan(-50000);
  expect(parkedAfterResize.measuredLeft).toBeLessThan(-50000);
  expect(parkedAfterResize.measuredWidth).toBe(firstLive.width);
  expect(parkedAfterResize.measuredHeight).toBe(firstLive.height);

  // Coming back restores full-width live layout at the new viewport size.
  await app.press(row(REFACTOR));
  await app.waitFor(`label:Conversation >> text:${REFACTOR}`);
  await app.wait(120);
  const returned = app.layout(`id:chat-surface-${firstKey}`)!;
  expect(returned.hidden).toBe(false);
  expect(returned.x).toBeGreaterThan(-1000);
  expect(Math.abs(returned.width - liveAfterResize.width)).toBeLessThanOrEqual(2);
  expect(Math.abs(returned.height - liveAfterResize.height)).toBeLessThanOrEqual(2);
}, 60000);

test("resizing then returning to a parked conversation shows it without a blank frame", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.press(row(REFACTOR));
  await app.waitFor(`label:Conversation >> text:${REFACTOR}`);
  await app.press(row(NOTES));
  await app.waitFor(`label:Conversation >> text:${NOTES}`);
  await app.wait(160);
  await app.setViewport(960, 760);

  await app.press(row(REFACTOR));
  const frames: boolean[] = [];
  for (let elapsed = 0; elapsed < 480; elapsed += 16) {
    frames.push(app.count(`label:Conversation >> text:${REFACTOR}`) > 0 || app.count(`label:Conversation >> text:${NOTES}`) > 0);
    await app.wait(16);
  }
  expect(frames.every(Boolean)).toBe(true);
  expect(app.count(`label:Conversation >> text:${REFACTOR}`)).toBeGreaterThan(0);
}, 60000);

test("split chats do not mount or accumulate main Keep-Alive surfaces", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.press(row(REFACTOR));
  await app.waitFor(`label:Conversation >> text:${REFACTOR}`);
  await app.wait(120);
  const primaryCount = parkingEntries(app).length;
  expect(primaryCount).toBeGreaterThan(0);

  const splitSurfaceCount = () => {
    let total = 0;
    for (let key = 1; key <= 40; key++) total += app.count(`id:split-pane >> id:chat-surface-${key}`);
    return total;
  };

  await app.rightClick(row(NOTES));
  await app.chooseMenuItem("Split Right");
  await app.waitFor("id:split-pane");
  await app.waitFor(`id:split-pane >> text:${NOTES}`);
  expect(parkingEntries(app).length).toBe(primaryCount);
  expect(splitSurfaceCount()).toBe(0);

  await app.rightClick(row(LOOK));
  await app.chooseMenuItem("Split Right");
  await app.waitFor(`id:split-pane >> text:${LOOK}`);
  expect(parkingEntries(app).length).toBe(primaryCount);
  expect(splitSurfaceCount()).toBe(0);
}, 60000);

test("the main Keep-Alive pool is bounded while sessions cycle through it", async () => {
  const now = Date.now();
  const cycled = Array.from({ length: KEEP_ALIVE_CODING_LIMIT + 2 }, (_, idx) => ({
    path: `/sessions/pool-${idx}.jsonl`,
    id: `pool-${idx}`,
    name: `Pool session ${idx}`,
    firstMessage: "",
    messageCount: 4,
    created: now - (idx + 1) * 60_000,
    modified: now - (idx + 1) * 60_000,
  }));
  const app = await launch("welcome", { "harness.sessions": JSON.stringify(cycled) });
  await app.waitFor("text:What are we building?");

  for (const item of cycled) {
    await app.press(row(item.name));
    await app.waitFor(`label:Conversation >> text:${item.name}`);
    await app.wait(80);
  }

  const entries = parkingEntries(app);
  expect(entries.length).toBe(KEEP_ALIVE_CODING_LIMIT);
  expect(entries.filter(([, entry]) => entry.live).length).toBe(1);
  expect(entries.filter(([, entry]) => entry.hidden).length).toBe(KEEP_ALIVE_CODING_LIMIT - 1);
}, 60000);

test("a window resize raises one short burst signal and then settles it", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.wait(80);
  expect(app.storage()["harness.resizeBurst"] ?? "").not.toBe("1");

  await app.setViewport(1010, 760);
  await app.waitUntil(() => (app.storage()["harness.resizeBurst"] ?? "") === "1", { timeout: 1000 });
  await app.waitUntil(() => (app.storage()["harness.resizeBurst"] ?? "") !== "1", { timeout: 1000 });
}, 30000);

test("a width-only window resize never rebuilds the transcript mask", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.press(row(REFACTOR));
  await app.waitFor(`label:Conversation >> text:${REFACTOR}`);
  await app.wait(140);

  const builds = () => Number(app.storage()["harness.transcriptMaskBuilds"] ?? 0);
  const before = builds();
  expect(before).toBeGreaterThan(0);
  await app.setViewport(980, 780);
  await app.wait(140);
  expect(builds()).toBe(before);

  await app.setViewport(980, 720);
  await app.waitUntil(() => builds() > before, { timeout: 1000 });
}, 30000);

test("a long bottom-pinned transcript stays steady through critical narrow width steps and coalesces vertical mask rebuilds", async () => {
  const app = await launch(
    "history",
    {
      "harness.history": JSON.stringify(LONG_RESIZE_HISTORY),
      "pipi.prefs.v1": JSON.stringify({ sidebarOpen: false, onboardingCompleted: true }),
    },
    "macos",
    { width: 740, height: 780, clock: {} },
  );
  await app.waitUntil(() => app.texts().some((text) => text.includes("Resize probe ")), { timeout: 5000 });
  await app.setViewport(740, 780);
  await app.wait(80);
  await app.scroll("label:Conversation", 10000).catch(() => undefined);
  await app.waitFor(`text:${resizeProbeText(RESIZE_HISTORY_PAIRS)}`);
  await app.wait(260);
  expect(app.shows("label:Scroll to bottom")).toBe(false);
  expect(app.storage()["harness.resizeBurst"] ?? "").not.toBe("1");

  const metricsBefore = readChatResizeMetrics(app);
  const conversationBefore = app.layout("label:Conversation");
  for (let width = 738; width >= 688; width -= 2) {
    await app.setViewport(width, 780);
    await app.wait(20);
  }
  await app.wait(220);
  const conversationAfter = app.layout("label:Conversation");
  console.log(`[resize geometry] conversation=${conversationBefore?.width}x${conversationBefore?.height} -> ${conversationAfter?.width}x${conversationAfter?.height}`);
  const metricsAfterWidth = readChatResizeMetrics(app);
  const scrollSamples = metricsAfterWidth.scrollSamples - metricsBefore.scrollSamples;
  const viewableSamples = metricsAfterWidth.viewableSamples - metricsBefore.viewableSamples;
  const yReversals = metricsAfterWidth.scrollYReversals - metricsBefore.scrollYReversals;
  const contentSizeReversals = metricsAfterWidth.contentSizeReversals - metricsBefore.contentSizeReversals;
  const viewableReversals = metricsAfterWidth.viewableReversals - metricsBefore.viewableReversals;
  console.log(`[resize scan] scrollSamples=${scrollSamples} yReversals=${yReversals} contentSizeReversals=${contentSizeReversals} viewableSamples=${viewableSamples} viewableReversals=${viewableReversals} ys=${JSON.stringify(metricsAfterWidth.scrollYs ?? [])} content=${JSON.stringify(metricsAfterWidth.contentSizes ?? [])} firsts=${JSON.stringify(metricsAfterWidth.viewableFirsts ?? [])}`);
  expect(scrollSamples).toBeGreaterThan(0);
  expect(yReversals).toBe(0);
  expect(viewableReversals).toBe(0);

  const builds = () => Number(app.storage()["harness.transcriptMaskBuilds"] ?? 0);
  const maskBefore = builds();
  for (let height = 776; height >= 700; height -= 4) {
    await app.setViewport(688, height);
    await app.wait(16);
  }
  const maskDuring = builds();
  const burstStillActive = app.storage()["harness.resizeBurst"] === "1";
  console.log(`[resize mask] before=${maskBefore} during=${maskDuring} steps=20 burst=${burstStillActive ? "1" : ""}`);
  if (burstStillActive) {
    expect(maskDuring - maskBefore).toBeLessThanOrEqual(1);
    await app.waitUntil(() => builds() > maskDuring, { timeout: 1000 });
  } else {
    expect(maskDuring - maskBefore).toBeLessThanOrEqual(20);
  }
}, 60000);

test("a split sash drag raises the resize burst while it is active", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.press(row(REFACTOR));
  await app.waitFor(`label:Conversation >> text:${REFACTOR}`);
  await app.rightClick(row(NOTES));
  await app.chooseMenuItem("Split Right");
  await app.waitFor("id:split-pane");
  await app.wait(180);
  expect(app.storage()["harness.resizeBurst"] ?? "").not.toBe("1");

  await app.dragAndHold("id:split-resize-sash-hit", { x: -40 });
  await app.waitUntil(() => (app.storage()["harness.resizeBurst"] ?? "") === "1", { timeout: 1000 });
  await app.drop();
  await app.waitUntil(() => (app.storage()["harness.resizeBurst"] ?? "") !== "1", { timeout: 1000 });
}, 30000);

test("the top chrome and persona capsule respect glassDuringResize across window and split-sash resize bursts", async () => {
  const app = await launch("history", { "harness.history": PERSONA_HISTORY });
  await app.waitFor("id:sidebar-pip");
  await app.press("id:sidebar-pip");
  await app.waitFor("id:persona-header-capsule");
  await app.wait(120);
  expect(app.storage()["harness.resizeBurst"] ?? "").not.toBe("1");
  expectTopGlassAtRest(app);
  const hadNativeGlass = readGlass(app).topChrome?.glassEffect === "clear";

  await app.setViewport(1010, 760);
  await app.waitUntil(() => (app.storage()["harness.resizeBurst"] ?? "") === "1", { timeout: 1000 });
  expectTopGlassDuringBurst(app, hadNativeGlass);
  await app.waitUntil(() => (app.storage()["harness.resizeBurst"] ?? "") !== "1", { timeout: 1000 });
  expectTopGlassAtRest(app);

  await app.rightClick(row(NOTES));
  await app.chooseMenuItem("Split Right");
  await app.waitFor("id:split-pane");
  await app.waitFor(`id:split-pane >> text:${NOTES}`);
  await app.wait(180);
  expect(app.storage()["harness.resizeBurst"] ?? "").not.toBe("1");

  await app.dragAndHold("id:split-resize-sash-hit", { x: -40 });
  await app.waitUntil(() => (app.storage()["harness.resizeBurst"] ?? "") === "1", { timeout: 1000 });
  expectTopGlassDuringBurst(app, hadNativeGlass);
  await app.drop();
  await app.waitUntil(() => (app.storage()["harness.resizeBurst"] ?? "") !== "1", { timeout: 1000 });
  expectTopGlassAtRest(app);
}, 30000);

test("macOS keeps both native glassEffect and backdropFilter-only surfaces active during window resize and split-sash drag", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.press(row(REFACTOR));
  await app.waitFor(`label:Conversation >> text:${REFACTOR}`);
  await app.wait(120);
  await app.waitUntil(() => readGlass(app).burst === false, { timeout: 1000 });

  expectMacNativeGlassActive(app);
  expect(readGlass(app).backdropOnly?.backdropFilter).toBe("blur(22px) saturate(170%)");
  expect(readGlass(app).sidebarBlur?.backdropFilter).toBe("blur(18px) saturate(170%)");

  // Window resize burst: both native glassEffect and backdropFilter-only stay mounted on macOS.
  await app.setViewport(1010, 760);
  await app.waitUntil(() => readGlass(app).burst === true, { timeout: 1000 });
  expectMacNativeGlassActive(app);
  expect(readGlass(app).backdropOnly?.backdropFilter).toBe("blur(22px) saturate(170%)");
  expect(readGlass(app).sidebarBlur?.backdropFilter).toBe("blur(18px) saturate(170%)");

  await app.waitUntil(() => readGlass(app).burst === false, { timeout: 1000 });
  expectMacNativeGlassActive(app);
  expect(readGlass(app).backdropOnly?.backdropFilter).toBe("blur(22px) saturate(170%)");
  expect(readGlass(app).sidebarBlur?.backdropFilter).toBe("blur(18px) saturate(170%)");

  // Split-sash drag: both native glassEffect and backdropFilter-only stay mounted on macOS.
  await app.rightClick(row(NOTES));
  await app.chooseMenuItem("Split Right");
  await app.waitFor("id:split-pane");
  await app.waitFor(`id:split-pane >> text:${NOTES}`);
  await app.wait(180);
  await app.waitUntil(() => readGlass(app).burst === false, { timeout: 1000 });

  await app.dragAndHold("id:split-resize-sash-hit", { x: -40 });
  await app.waitUntil(() => readGlass(app).burst === true, { timeout: 1000 });
  expectMacNativeGlassActive(app);
  expect(readGlass(app).backdropOnly?.backdropFilter).toBe("blur(22px) saturate(170%)");
  expect(readGlass(app).sidebarBlur?.backdropFilter).toBe("blur(18px) saturate(170%)");

  await app.drop();
  await app.waitUntil(() => readGlass(app).burst === false, { timeout: 1000 });
  expectMacNativeGlassActive(app);
  expect(readGlass(app).backdropOnly?.backdropFilter).toBe("blur(22px) saturate(170%)");
  expect(readGlass(app).sidebarBlur?.backdropFilter).toBe("blur(18px) saturate(170%)");
}, 30000);

test("macOS Super Agent reading veil keeps PAGE_GLASS and StageSurface blur mounted over ASCII wallpaper during resize", async () => {
  const asciiWallpaper = {
    path: "preset:ascii",
    name: "ASCII",
    width: 1920,
    height: 1080,
    adjustment: { focalX: 0.5, focalY: 0.5, zoom: 1 },
    kind: "shader",
    preset: "ascii",
  };
  const app = await launch("history", {
    "harness.history": PERSONA_HISTORY,
    "pipi.prefs.v1": JSON.stringify({ wallpaper: asciiWallpaper, sidebarOpen: true, onboardingCompleted: true }),
  });
  await app.waitFor("id:sidebar-pip");
  await app.press("id:sidebar-pip");
  await app.waitFor("id:persona-header-capsule");
  await app.wait(260);
  await app.waitUntil(() => readGlass(app).burst === false, { timeout: 1000 });

  expect(readGlass(app).paneVeilReading?.backdropFilter).toBe("blur(22px) saturate(170%)");
  expect(readGlass(app).stageCanvas?.backdropFilter).toBe("blur(36px) saturate(160%)");

  const burstCountBefore = readBurstGlass(app).count ?? 0;
  await app.setViewport(980, 740);
  await app.waitUntil(() => (readBurstGlass(app).count ?? 0) > burstCountBefore, { timeout: 1000 });
  const duringWindowResize = readBurstGlass(app);
  expect(duringWindowResize.burst).toBe(true);
  expect(duringWindowResize.paneVeilReading?.backdropFilter).toBe("blur(22px) saturate(170%)");
  expect(duringWindowResize.stageCanvas?.backdropFilter).toBe("blur(36px) saturate(160%)");

  await app.waitUntil(() => readGlass(app).burst === false, { timeout: 1000 });
  expect(readGlass(app).paneVeilReading?.backdropFilter).toBe("blur(22px) saturate(170%)");
  expect(readGlass(app).stageCanvas?.backdropFilter).toBe("blur(36px) saturate(160%)");

  await app.rightClick(row(NOTES));
  await app.chooseMenuItem("Split Right");
  await app.waitFor("id:split-pane");
  await app.waitFor(`id:split-pane >> text:${NOTES}`);
  await app.wait(180);
  await app.waitUntil(() => readGlass(app).burst === false, { timeout: 1000 });

  await app.dragAndHold("id:split-resize-sash-hit", { x: -40 });
  await app.waitUntil(() => readGlass(app).burst === true, { timeout: 1000 });
  expect(readGlass(app).paneVeilReading?.backdropFilter).toBe("blur(22px) saturate(170%)");
  expect(readGlass(app).stageCanvas?.backdropFilter).toBe("blur(36px) saturate(160%)");
  await app.drop();
  await app.waitUntil(() => readGlass(app).burst === false, { timeout: 1000 });
  expect(readGlass(app).paneVeilReading?.backdropFilter).toBe("blur(22px) saturate(170%)");
  expect(readGlass(app).stageCanvas?.backdropFilter).toBe("blur(36px) saturate(160%)");
}, 30000);

test("non-macOS glassDuringResize still drops glass and backdropFilter during window resize bursts", async () => {
  const app = await launch("welcome", { "harness.wallpaper": "{}" }, "windows");
  await app.waitFor("text:What are we building?");
  await app.wait(120);
  await app.waitUntil(() => readGlass(app).burst === false, { timeout: 1000 });

  expect(readGlass(app).glassRegular?.glassEffect).toBe("regular");
  expect(readGlass(app).composer?.backdropFilter).toBe("blur(28px) saturate(180%)");
  expect(readGlass(app).backdropOnly?.backdropFilter).toBe("blur(22px) saturate(170%)");
  expect(readGlass(app).sidebarBlur?.backdropFilter).toBe("blur(18px) saturate(170%)");
  expect(readGlass(app).stageCanvas?.backdropFilter).toBe("blur(36px) saturate(160%)");

  const before = readBurstGlass(app).count ?? 0;
  await app.setViewport(1010, 760);
  await app.waitUntil(() => (readBurstGlass(app).count ?? 0) > before, { timeout: 1000 });
  const during = readBurstGlass(app);
  expect(during.burst).toBe(true);
  expect(during.glassRegular?.glassEffect).toBe("");
  expect(during.glassRegular?.backdropFilter).toBe("");
  expect(during.composer?.glassEffect).toBe("");
  expect(during.composer?.backdropFilter).toBe("");
  expect(during.backdropOnly?.backdropFilter).toBe("");
  expect(during.sidebarBlur?.backdropFilter).toBe("");
  expect(during.stageCanvas?.backdropFilter).toBe("");

  await app.waitUntil(() => readGlass(app).burst === false, { timeout: 1000 });
  expect(readGlass(app).glassRegular?.glassEffect).toBe("regular");
  expect(readGlass(app).composer?.backdropFilter).toBe("blur(28px) saturate(180%)");
  expect(readGlass(app).backdropOnly?.backdropFilter).toBe("blur(22px) saturate(170%)");
  expect(readGlass(app).sidebarBlur?.backdropFilter).toBe("blur(18px) saturate(170%)");
  expect(readGlass(app).stageCanvas?.backdropFilter).toBe("blur(36px) saturate(160%)");
}, 30000);
