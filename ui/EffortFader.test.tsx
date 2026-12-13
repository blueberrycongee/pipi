import { expect, open, test } from "nsh/test";
import {
  axisProgressFromLocal,
  indexFromAxis,
  levelCenterOffset,
  magneticDetentProgress,
  parseTokenColor,
  relativeLuma,
  resolveBayerDotColor,
  rubberBandOverscroll,
  stepIndexForKey,
} from "./EffortFader";

// Focused coverage for EffortFader: discrete index mapping across 2/3/4/6 levels,
// inverted vertical ordering, single-commit out-of-track dragging, disabled state,
// graphite dark-mode high-contrast dither color, and keyboard navigation.
//
//   nsh test ui/EffortFader.test.tsx

const HASH = String.fromCharCode(35);

function launchStage(
  storage: Record<string, string> = {},
  colorScheme: "light" | "dark" = "light",
) {
  return open("../dev/EffortFaderStage.tsx", {
    width: 480,
    height: 320,
    platform: "macos",
    locale: "en-US",
    colorScheme,
    clock: {},
    storage,
  });
}

function readState(app: any) {
  return JSON.parse(app.storage()["fader.state"] ?? "{}");
}

test("indexFromAxis maps 2, 3, 4, and 6 discrete levels cleanly in both horizontal and vertical orientations", () => {
  for (const count of [2, 3, 4, 6]) {
    const trackLen = 200;
    const hCross = 24;
    const vCross = 22;

    for (let i = 0; i < count; i++) {
      const hCenter = levelCenterOffset(i, count, trackLen, hCross);
      expect(indexFromAxis(hCenter, trackLen, hCross, count, "horizontal")).toBe(i);

      const vCenterFromBottom = levelCenterOffset(i, count, trackLen, vCross);
      const vLocalY = trackLen - vCenterFromBottom;
      expect(indexFromAxis(vLocalY, trackLen, vCross, count, "vertical")).toBe(i);
    }

    // Out-of-bounds drags clamp cleanly to the first and last discrete index.
    expect(indexFromAxis(-60, trackLen, hCross, count, "horizontal")).toBe(0);
    expect(indexFromAxis(trackLen + 60, trackLen, hCross, count, "horizontal")).toBe(count - 1);
    expect(indexFromAxis(-60, trackLen, vCross, count, "vertical")).toBe(count - 1);
    expect(indexFromAxis(trackLen + 60, trackLen, vCross, count, "vertical")).toBe(0);
  }
});

test("parseTokenColor and resolveBayerDotColor adapt to bright dark-graphite accents with clear contrast", () => {
  expect(parseTokenColor(`${HASH}f0a`)).toEqual({ r: 255, g: 0, b: 170, a: 1 });
  expect(parseTokenColor(`${HASH}4361EE`)).toEqual({ r: 67, g: 97, b: 238, a: 1 });
  const withAlpha = parseTokenColor(`${HASH}e5e5eaff`);
  expect(withAlpha).toEqual({ r: 229, g: 229, b: 234, a: 1 });

  // Cobalt brand (lower luma) mixes 45% toward white brand-foreground -> brighter dither dots.
  const cobalt = parseTokenColor(`${HASH}4361EE`)!;
  const white = parseTokenColor(`${HASH}FFFFFF`)!;
  expect(relativeLuma(cobalt)).toBeLessThan(0.65);
  const cobaltDot = resolveBayerDotColor(cobalt, white);
  expect(relativeLuma(cobaltDot)).toBeGreaterThan(relativeLuma(cobalt));

  // Dark graphite brand (high luma > 0.65) mixes 38% toward dark ink brand-foreground -> visibly darker dither dots.
  const graphiteDark = parseTokenColor(`${HASH}E5E5EA`)!;
  const darkInk = parseTokenColor(`${HASH}1C1C1E`)!;
  expect(relativeLuma(graphiteDark)).toBeGreaterThan(0.65);
  const graphiteDot = resolveBayerDotColor(graphiteDark, darkInk);
  expect(relativeLuma(graphiteDot)).toBeLessThan(relativeLuma(graphiteDark) - 0.2);
});

test("hotzones render highest-on-top vertically, support direct click, and update accessibility selected", async () => {
  const app = await launchStage({
    "fader.levels": JSON.stringify(["off", "minimal", "low", "medium", "high", "xhigh"]),
    "fader.initial": "medium",
  });
  await app.waitFor("id:v-thinking-fader");

  // Vertical hotzones must be ordered top-to-bottom from highest (xhigh) to lowest (off).
  const topBtn = app.layout("id:v-thinking-xhigh")!;
  const midBtn = app.layout("id:v-thinking-medium")!;
  const botBtn = app.layout("id:v-thinking-off")!;
  expect(topBtn.y).toBeLessThan(midBtn.y);
  expect(midBtn.y).toBeLessThan(botBtn.y);

  expect(app.accessibility("id:v-thinking-medium")?.selected).toBe(true);
  await app.press("id:v-thinking-xhigh");
  await app.waitUntil(() => app.accessibility("id:v-thinking-xhigh")?.selected === true);
  expect(readState(app).vCommits).toEqual(["xhigh"]);

  expect(app.accessibility("id:h-thinking-medium")?.selected).toBe(true);
  await app.press("id:h-thinking-high");
  await app.waitUntil(() => app.accessibility("id:h-thinking-high")?.selected === true);
  expect(readState(app).hCommits).toEqual(["high"]);
});

test("out-of-track drag updates selection with a single commit on release and horizontal fader ignores vertical scroll drags", async () => {
  const app = await launchStage({
    "fader.levels": JSON.stringify(["off", "low", "medium", "high"]),
    "fader.initial": "low",
  });
  await app.waitFor("id:v-thinking-fader");

  // Drag vertical fader upward past the top edge -> single commit to "high".
  await app.drag("id:v-thinking-fader", { x: 0, y: -180 });
  await app.waitUntil(() => app.accessibility("id:v-thinking-high")?.selected === true);
  expect(readState(app).vCommits).toEqual(["high"]);

  // Drag horizontal fader rightward past the right edge -> single commit to "high".
  await app.drag("id:h-thinking-fader", { x: 200, y: 0 });
  await app.waitUntil(() => app.accessibility("id:h-thinking-high")?.selected === true);
  expect(readState(app).hCommits).toEqual(["high"]);

  // A vertical drag on the horizontal fader (|dy| > |dx|) must not capture or alter selection.
  await app.drag("id:h-thinking-fader", { x: -10, y: 80 });
  await app.wait(60);
  expect(readState(app).hSelected).toBe("high");
  expect(readState(app).hCommits).toEqual(["high"]);
});

test("disabled fader renders cleanly, exposes disabled accessibility state, and ignores drags", async () => {
  const app = await launchStage({
    "fader.levels": JSON.stringify(["off", "low", "high"]),
    "fader.initial": "low",
    "fader.disabled": "1",
  });
  await app.waitFor("id:v-thinking-fader");
  expect(app.accessibility("id:v-thinking-fader")?.disabled).toBe(true);
  expect(app.accessibility("id:h-thinking-fader")?.disabled).toBe(true);
  expect(app.count("id:v-thinking-high")).toBe(0);
  expect(app.count("id:h-thinking-high")).toBe(0);

  await app.drag("id:v-thinking-fader", { x: 0, y: -120 }).catch(() => undefined);
  await app.wait(60);
  expect(readState(app).vCommits).toEqual([]);
});

test("stepIndexForKey handles ArrowUp/ArrowRight/ArrowDown/ArrowLeft/Home/End with bounds clamping", () => {
  expect(stepIndexForKey("ArrowUp", 1, 4)).toBe(2);
  expect(stepIndexForKey("ArrowRight", 1, 4)).toBe(2);
  expect(stepIndexForKey("ArrowDown", 1, 4)).toBe(0);
  expect(stepIndexForKey("ArrowLeft", 1, 4)).toBe(0);
  expect(stepIndexForKey("Home", 2, 4)).toBe(0);
  expect(stepIndexForKey("End", 1, 4)).toBe(3);

  // At bounds or on unrelated keys, returns undefined (no redundant commit).
  expect(stepIndexForKey("ArrowUp", 3, 4)).toBeUndefined();
  expect(stepIndexForKey("ArrowDown", 0, 4)).toBeUndefined();
  expect(stepIndexForKey("Home", 0, 4)).toBeUndefined();
  expect(stepIndexForKey("End", 3, 4)).toBeUndefined();
  expect(stepIndexForKey("Enter", 1, 4)).toBeUndefined();
  expect(stepIndexForKey("ArrowUp", 0, 1)).toBeUndefined();
});

test("dark graphite theme renders high-contrast faders without error and supports click + drag", async () => {
  const app = await launchStage(
    {
      "fader.levels": JSON.stringify(["low", "medium", "high", "xhigh"]),
      "fader.initial": "medium",
      "pipi.prefs.v1": JSON.stringify({ themePreset: "graphite", accentColor: "graphite" }),
    },
    "dark",
  );
  await app.waitFor("id:h-thinking-fader");
  expect(app.accessibility("id:h-thinking-medium")?.selected).toBe(true);
  await app.press("id:h-thinking-xhigh");
  await app.waitUntil(() => app.accessibility("id:h-thinking-xhigh")?.selected === true);
  await app.drag("id:v-thinking-fader", { x: 0, y: -160 });
  await app.waitUntil(() => app.accessibility("id:v-thinking-xhigh")?.selected === true);
  expect(readState(app).hCommits).toEqual(["xhigh"]);
  expect(readState(app).vCommits).toEqual(["xhigh"]);
});

test("magneticDetentProgress clings near notches, stays strictly monotonic, and preserves exact notch centers", () => {
  for (const count of [2, 4, 6]) {
    const steps = count - 1;
    // Exact fixed points at every discrete notch.
    for (let i = 0; i < count; i++) {
      const notch = i / steps;
      expect(Math.abs(magneticDetentProgress(notch, count) - notch)).toBeLessThan(1e-9);
    }

    // Strictly monotonic across [0, 1].
    let prev = -1;
    for (let s = 0; s <= 100; s++) {
      const val = magneticDetentProgress(s / 100, count);
      expect(val).toBeGreaterThanOrEqual(prev);
      prev = val;
    }

    // Magnetic cling: slightly past a notch is pulled closer to that notch than linear.
    const eps = 0.15 / steps;
    expect(magneticDetentProgress(eps, count)).toBeLessThan(eps);
    // Midpoint stays exact halfway (0.5 / steps) before briskly crossing to the next notch.
    const mid = 0.5 / steps;
    expect(Math.abs(magneticDetentProgress(mid, count) - mid)).toBeLessThan(1e-9);
  }
});

test("axisProgressFromLocal and rubberBandOverscroll expose smooth bounded elastomer stretch past endpoints", () => {
  expect(axisProgressFromLocal(-40, 200, 24, "horizontal")).toBeLessThan(0);
  expect(axisProgressFromLocal(240, 200, 24, "horizontal")).toBeGreaterThan(1);
  expect(axisProgressFromLocal(-40, 200, 22, "vertical")).toBeGreaterThan(1);
  expect(axisProgressFromLocal(240, 200, 22, "vertical")).toBeLessThan(0);

  // Zero inside [0, 1].
  expect(rubberBandOverscroll(0)).toBe(0);
  expect(rubberBandOverscroll(0.5)).toBe(0);
  expect(rubberBandOverscroll(1)).toBe(0);

  // Symmetric, monotonic, and strictly bounded outside [0, 1].
  const smallOver = rubberBandOverscroll(1.1);
  const bigOver = rubberBandOverscroll(3.0);
  expect(smallOver).toBeGreaterThan(0);
  expect(bigOver).toBeGreaterThan(smallOver);
  expect(bigOver).toBeLessThan(0.14);
  expect(Math.abs(rubberBandOverscroll(-0.1) + smallOver)).toBeLessThan(1e-9);
  expect(Math.abs(rubberBandOverscroll(-2.0) + bigOver)).toBeLessThan(1e-9);
});
