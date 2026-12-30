export type SidebarWindowPlacement = {
  outerTop: number;
  outerHeight: number;
};

export type SidebarAnchoredPlacement = SidebarWindowPlacement & {
  id: string;
};

export type SidebarVisibleRange = {
  first: number;
  last: number;
};

export const SIDEBAR_WINDOW_EDGE_MARGIN = 2;
export const SIDEBAR_WINDOW_MIN_TOP_BUFFER = 4;
/** Four rows on each side absorb a two-row reverse bounce while preserving the two-row dead zone. */
export const SIDEBAR_WINDOW_MIN_SLACK_ROWS = SIDEBAR_WINDOW_MIN_TOP_BUFFER * 2;

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

export function sidebarWindowRowsFor(
  viewportHeight: number,
  shortestRowHeight: number,
  minRows: number,
  maxRows: number,
): number {
  if (viewportHeight <= 0) return minRows;
  const visibleUpperBound = Math.ceil(viewportHeight / shortestRowHeight) + 1;
  return Math.max(minRows, Math.min(maxRows, visibleUpperBound + SIDEBAR_WINDOW_MIN_SLACK_ROWS));
}

export function sidebarVisibleRange(
  layout: readonly SidebarWindowPlacement[],
  offsetY: number,
  viewportHeight: number,
): SidebarVisibleRange {
  if (layout.length === 0) return { first: 0, last: -1 };
  let lo = 0;
  let hi = layout.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (layout[mid].outerTop + layout[mid].outerHeight > offsetY) hi = mid;
    else lo = mid + 1;
  }
  const first = Math.min(lo, layout.length - 1);
  if (viewportHeight <= 0) return { first, last: first };

  const viewportEnd = offsetY + viewportHeight;
  if (viewportEnd <= layout[0].outerTop) return { first: 0, last: -1 };
  lo = 0;
  hi = layout.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (layout[mid].outerTop < viewportEnd) lo = mid + 1;
    else hi = mid;
  }
  return { first, last: Math.max(first, Math.min(layout.length - 1, lo - 1)) };
}

export function nextSidebarWindowStart(
  layout: readonly SidebarWindowPlacement[],
  offsetY: number,
  currentStart: number,
  windowRows: number,
  viewportHeight: number,
): number {
  const rows = Math.max(0, Math.floor(windowRows));
  const maxStart = Math.max(0, layout.length - rows);
  if (layout.length === 0 || rows === 0 || maxStart === 0) return 0;

  const start = clamp(Math.floor(currentStart), 0, maxStart);
  const { first, last } = sidebarVisibleRange(layout, offsetY, viewportHeight);
  const windowLast = start + rows - 1;
  const coversViewport = first >= start && last <= windowLast;
  const topSafe = start === 0 || first >= start + SIDEBAR_WINDOW_EDGE_MARGIN;
  const bottomSafe = start === maxStart || last <= windowLast - SIDEBAR_WINDOW_EDGE_MARGIN;
  if (coversViewport && topSafe && bottomSafe) return start;

  const visibleRows = Math.max(1, last - first + 1);
  if (visibleRows >= rows) return clamp(first, 0, maxStart);
  const slack = rows - visibleRows;
  const topBuffer = Math.min(slack, Math.max(SIDEBAR_WINDOW_MIN_TOP_BUFFER, Math.floor(slack / 2)));
  return clamp(first - topBuffer, 0, maxStart);
}

/**
 * Keeps the viewport anchored to the first surviving visible row when rows are
 * inserted or removed above it while the reader is scrolled down. Resting at
 * the top (`offsetY <= 0`) and pure reorders (same row count and total height)
 * do not shift the scroll offset.
 */
export function anchoredSidebarOffset(
  prevLayout: readonly SidebarAnchoredPlacement[],
  nextLayout: readonly SidebarAnchoredPlacement[],
  offsetY: number,
  viewportHeight: number,
): number {
  if (offsetY <= 0 || prevLayout.length === 0 || nextLayout.length === 0) return Math.max(0, offsetY);
  // Keep the Super Agents section still while it occupies the top of the viewport.
  if (offsetY < prevLayout[0].outerTop) return offsetY;
  const prevLast = prevLayout[prevLayout.length - 1];
  const nextLast = nextLayout[nextLayout.length - 1];
  const prevTotal = prevLast.outerTop + prevLast.outerHeight;
  const nextTotal = nextLast.outerTop + nextLast.outerHeight;
  if (prevLayout.length === nextLayout.length && prevTotal === nextTotal) return offsetY;

  const { first, last } = sidebarVisibleRange(prevLayout, offsetY, viewportHeight);
  const nextTopById = new Map<string, number>();
  for (const item of nextLayout) nextTopById.set(item.id, item.outerTop);
  for (let i = first; i <= last; i++) {
    const prev = prevLayout[i];
    const nextTop = nextTopById.get(prev.id);
    if (nextTop !== undefined) return Math.max(0, offsetY + (nextTop - prev.outerTop));
  }
  return offsetY;
}
