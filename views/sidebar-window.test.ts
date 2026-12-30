import { expect, test } from "nsh/test";
import {
  anchoredSidebarOffset,
  nextSidebarWindowStart,
  SIDEBAR_WINDOW_EDGE_MARGIN,
  SIDEBAR_WINDOW_MIN_TOP_BUFFER,
  sidebarVisibleRange,
  sidebarWindowRowsFor,
  type SidebarAnchoredPlacement,
  type SidebarWindowPlacement,
} from "./sidebar-window";

const WINDOW_ROWS = 34;
const VIEWPORT = 600;

function layoutFor(heights: readonly number[]): SidebarWindowPlacement[] {
  let y = 0;
  return heights.map((outerHeight) => {
    const placement = { outerTop: y, outerHeight };
    y += outerHeight;
    return placement;
  });
}

const fixedLayout = (count: number, height = 28) => layoutFor(Array.from({ length: count }, () => height));
const contentHeight = (layout: readonly SidebarWindowPlacement[]) => {
  const last = layout[layout.length - 1];
  return last ? last.outerTop + last.outerHeight : 0;
};

test("window sizing carries the straddled row and hysteresis slack inside the cell budget", () => {
  expect(sidebarWindowRowsFor(0, 24, 34, 140)).toBe(34);
  expect(sidebarWindowRowsFor(556, 24, 34, 140)).toBe(34);
  const tallStandardRows = sidebarWindowRowsFor(676, 24, 34, 140);
  expect(tallStandardRows).toBe(38);
  expect(tallStandardRows + 2).toBeLessThanOrEqual(40);
});

test("the visible range treats exact row and viewport edges as outside", () => {
  const layout = layoutFor([34, 28, 26, 48]);
  expect(sidebarVisibleRange(layout, 34, 28)).toEqual({ first: 1, last: 1 });
  expect(sidebarVisibleRange(layout, 33, 28)).toEqual({ first: 0, last: 1 });
  expect(sidebarVisibleRange(layout, 88, 48)).toEqual({ first: 3, last: 3 });
});

test("the window holds inside its edge dead zone, then steps away in a block", () => {
  const layout = fixedLayout(120);
  const start = nextSidebarWindowStart(layout, 1400, 0, WINDOW_ROWS, VIEWPORT);
  expect(start).toBe(44);

  // Row 46 is still the first visible row: two rows remain parked above the viewport.
  expect(nextSidebarWindowStart(layout, 1288, start, WINDOW_ROWS, VIEWPORT)).toBe(start);

  // One point farther makes row 45 visible and breaks the two-row dead zone. The
  // next start is a block move, not a one-row chase of the scroll offset.
  const stepped = nextSidebarWindowStart(layout, 1287, start, WINDOW_ROWS, VIEWPORT);
  expect(stepped).toBe(40);
  expect(start - stepped).toBeGreaterThanOrEqual(SIDEBAR_WINDOW_MIN_TOP_BUFFER);

  const visible = sidebarVisibleRange(layout, 1287, VIEWPORT);
  expect(visible.first - stepped).toBeGreaterThanOrEqual(SIDEBAR_WINDOW_MIN_TOP_BUFFER);
  expect(stepped + WINDOW_ROWS - 1 - visible.last).toBeGreaterThanOrEqual(SIDEBAR_WINDOW_EDGE_MARGIN);
});

test("slow upward scrolling stays monotone through +6 to +28pt insertion rebounds and reaches the top", () => {
  const layout = fixedLayout(120);
  let offset = 2500;
  let start = nextSidebarWindowStart(layout, offset, 0, WINDOW_ROWS, VIEWPORT);
  const starts = [start];
  const steps = [1, 2, 3];

  for (let i = 0; offset > 0; i++) {
    offset = Math.max(0, offset - steps[i % steps.length]);
    const previous = start;
    start = nextSidebarWindowStart(layout, offset, start, WINDOW_ROWS, VIEWPORT);
    expect(start).toBeLessThanOrEqual(previous);
    if (start === previous) continue;

    // The native list may push the scroll offset back down while rows materialize
    // above the viewport. None of those bounces may move the window backward.
    for (const rebound of [6, 14, 28]) {
      expect(nextSidebarWindowStart(layout, offset + rebound, start, WINDOW_ROWS, VIEWPORT)).toBe(start);
    }
    starts.push(start);
  }

  expect(start).toBe(0);
  expect(starts.length).toBeGreaterThan(5);
  for (let i = 1; i < starts.length; i++) expect(starts[i]).toBeLessThan(starts[i - 1]);
});

test("slow downward scrolling stays monotone through reverse jitter and reaches the last window", () => {
  const layout = fixedLayout(120);
  const farthest = contentHeight(layout) - VIEWPORT;
  const maxStart = layout.length - WINDOW_ROWS;
  let offset = 0;
  let start = 0;
  const starts = [start];
  const steps = [1, 2, 3];

  for (let i = 0; offset < farthest; i++) {
    offset = Math.min(farthest, offset + steps[i % steps.length]);
    const previous = start;
    start = nextSidebarWindowStart(layout, offset, start, WINDOW_ROWS, VIEWPORT);
    expect(start).toBeGreaterThanOrEqual(previous);
    if (start === previous) continue;

    for (const rebound of [6, 14, 28]) {
      expect(nextSidebarWindowStart(layout, Math.max(0, offset - rebound), start, WINDOW_ROWS, VIEWPORT)).toBe(start);
    }
    starts.push(start);
  }

  expect(start).toBe(maxStart);
  expect(starts.length).toBeGreaterThan(5);
  for (let i = 1; i < starts.length; i++) expect(starts[i]).toBeGreaterThan(starts[i - 1]);
});

test("even the shortest rows keep enough slack for a worst-case +28pt rebound", () => {
  const rowHeight = 24;
  const viewport = 672;
  const windowRows = sidebarWindowRowsFor(viewport, rowHeight, 34, 140);
  expect(windowRows).toBe(37);

  const layout = fixedLayout(120, rowHeight);
  let offset = 2400;
  let start = nextSidebarWindowStart(layout, offset, 0, windowRows, viewport);
  let transitions = 0;
  while (offset > 0) {
    offset = Math.max(0, offset - 1);
    const previous = start;
    start = nextSidebarWindowStart(layout, offset, start, windowRows, viewport);
    expect(start).toBeLessThanOrEqual(previous);
    if (start === previous) continue;
    transitions++;
    expect(nextSidebarWindowStart(layout, offset + 28, start, windowRows, viewport)).toBe(start);
  }
  expect(transitions).toBeGreaterThan(10);
  expect(start).toBe(0);
});

test("collapsed content clamps a parked start, and re-expanded content can return to the real top", () => {
  const long = fixedLayout(120);
  const deep = nextSidebarWindowStart(long, 2500, 0, WINDOW_ROWS, VIEWPORT);
  expect(deep).toBeGreaterThan(0);

  expect(nextSidebarWindowStart(fixedLayout(30), 2500, deep, WINDOW_ROWS, VIEWPORT)).toBe(0);

  const shorter = fixedLayout(60);
  const maxStart = shorter.length - WINDOW_ROWS;
  const foot = contentHeight(shorter) - VIEWPORT;
  const clamped = nextSidebarWindowStart(shorter, foot, 80, WINDOW_ROWS, VIEWPORT);
  expect(clamped).toBe(maxStart);
  expect(clamped + WINDOW_ROWS).toBe(shorter.length);

  expect(nextSidebarWindowStart(long, 0, clamped, WINDOW_ROWS, VIEWPORT)).toBe(0);
});

function anchoredLayout(ids: readonly string[], height = 28): SidebarAnchoredPlacement[] {
  let y = 0;
  return ids.map((id) => {
    const placement = { id, outerTop: y, outerHeight: height };
    y += height;
    return placement;
  });
}

test("resizing Super Agents anchors only a viewport that has scrolled past them", () => {
  const rows = anchoredLayout(Array.from({ length: 40 }, (_, i) => `r${i}`));
  const below = (height: number) => rows.map((row) => ({ ...row, outerTop: height + row.outerTop }));
  const before = below(320);
  const after = below(368);
  expect(sidebarVisibleRange(before, 20, 300)).toEqual({ first: 0, last: -1 });
  expect(anchoredSidebarOffset(before, after, 150, 300)).toBe(150);
  expect(anchoredSidebarOffset(before, after, 420, 300)).toBe(468);
});

test("anchoredSidebarOffset follows insertions and removals above the viewport without disturbing top rest or reorders", () => {
  const base = anchoredLayout(Array.from({ length: 40 }, (_, i) => `r${i}`));

  // Resting at y = 0 stays pinned to the top even when rows are prepended.
  const prepended = anchoredLayout(["new-a", "new-b", ...base.map((r) => r.id)]);
  expect(anchoredSidebarOffset(base, prepended, 0, 300)).toBe(0);

  // Scrolled down to y = 560 (row r20): prepending 2 rows above shifts offset by +56pt.
  expect(anchoredSidebarOffset(base, prepended, 560, 300)).toBe(616);

  // Removing 5 rows above the viewport shifts offset up by -140pt.
  const trimmedAbove = anchoredLayout(base.slice(5).map((r) => r.id));
  expect(anchoredSidebarOffset(base, trimmedAbove, 560, 300)).toBe(420);

  // Pure reorder (same count & total height) leaves scroll offset untouched.
  const reorderedIds = base.map((r) => r.id);
  [reorderedIds[20], reorderedIds[21]] = [reorderedIds[21], reorderedIds[20]];
  expect(anchoredSidebarOffset(base, anchoredLayout(reorderedIds), 560, 300)).toBe(560);

  // If the top visible row itself disappears, anchor falls back to the next surviving visible row.
  const removedFirstVisible = anchoredLayout([
    "extra-above",
    ...base.filter((r) => r.id !== "r20").map((r) => r.id),
  ]);
  // r21 was at 21*28 = 588; after +1 above and -1 (r20) above it, r21 is still at 588 -> delta 0.
  expect(anchoredSidebarOffset(base, removedFirstVisible, 560, 300)).toBe(560);
});
