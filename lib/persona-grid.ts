/**
 * The geometry of the sidebar's pinned Super Agent grid, and of a drag across
 * it and the list below. Pure: no view, no store — coordinates are the board's
 * own, its origin the grid's top left corner, y growing downwards.
 */

/** The most tiles the grid holds: three rows of three. */
export const PINNED_MAX = 9;

export type GridMetrics = { width: number; tileHeight: number; gap: number };
export type GridRect = { x: number; y: number; width: number; height: number };

/** One tile fills the row, two and three share it, four are a square, and five on run three across. */
export function gridColumns(count: number): number {
  if (count <= 0) return 0;
  if (count <= 3) return count;
  if (count === 4) return 2;
  return 3;
}

export function gridRows(count: number): number {
  const columns = gridColumns(count);
  return columns ? Math.ceil(count / columns) : 0;
}

/** The grid's own height: nothing at all without a tile. */
export function gridHeight(count: number, tileHeight: number, gap: number): number {
  const rows = gridRows(count);
  return rows ? rows * tileHeight + (rows - 1) * gap : 0;
}

/** Every tile's box. A short last row keeps the width of the rows above it and starts at the left. */
export function gridSlots(count: number, metrics: GridMetrics): GridRect[] {
  const columns = gridColumns(count);
  if (!columns) return [];
  const width = (metrics.width - (columns - 1) * metrics.gap) / columns;
  const slots: GridRect[] = [];
  for (let i = 0; i < count; i++) {
    const column = i % columns;
    const row = Math.floor(i / columns);
    slots.push({
      x: column * (width + metrics.gap),
      y: row * (metrics.tileHeight + metrics.gap),
      width,
      height: metrics.tileHeight,
    });
  }
  return slots;
}

/** The tile under a point, or -1 over a gap, an empty cell or outside the grid. */
export function gridSlotAt(count: number, metrics: GridMetrics, x: number, y: number): number {
  return gridSlots(count, metrics).findIndex(
    (slot) => x >= slot.x && x < slot.x + slot.width && y >= slot.y && y < slot.y + slot.height,
  );
}

/**
 * The slot a dragged tile would take, wherever the pointer is: the row it is
 * level with, then the nearest tile of that row — so the empty cells of a
 * short last row mean its last tile, never a tile of the row above.
 */
export function nearestGridSlot(count: number, metrics: GridMetrics, x: number, y: number): number {
  const slots = gridSlots(count, metrics);
  if (!slots.length) return -1;
  const columns = gridColumns(count);
  const pitch = metrics.tileHeight + metrics.gap;
  const row = Math.min(gridRows(count) - 1, Math.max(0, Math.floor((y + metrics.gap / 2) / pitch)));
  let best = row * columns;
  for (let i = best; i < Math.min(count, (row + 1) * columns); i++) {
    const distance = Math.abs(x - (slots[i].x + slots[i].width / 2));
    if (distance < Math.abs(x - (slots[best].x + slots[best].width / 2))) best = i;
  }
  return best;
}

export type BoardZone = "grid" | "list";
export type BoardTarget = { zone: BoardZone; index: number };
/** The grid's metrics, the air it keeps above the list (`gridPad`) and a list row's height. */
export type BoardGeometry = GridMetrics & { gridPad: number; rowHeight: number };

/** How far past the board a drag may wander and still land on it. */
export const BOARD_REACH = 48;
/** The travel that keeps a pointer on the zones' border from flipping between them. */
const ZONE_SLACK = 4;

/** The room the grid takes in the board: its tiles and the air under them. */
export function boardGridHeight(count: number, geometry: BoardGeometry): number {
  return count > 0 ? gridHeight(count, geometry.tileHeight, geometry.gap) + geometry.gridPad : 0;
}

/**
 * Where a release at (`x`, `y`) would put the dragged Super Agent. `pinned` and
 * `listed` count the others, never the one in hand. The zones' border moves
 * with the zone the drag is in: the grid is as tall as it is with the dragged
 * tile while it holds it, and as it is without it otherwise — so a tile leaves
 * below the grid it is shown in, and a row comes in over the grid it sees. With
 * nothing pinned the grid has no height: a row is pinned by dragging it above
 * the list. `null`: too far from the board to land anywhere.
 */
export function boardTarget(input: {
  x: number;
  y: number;
  pinned: number;
  listed: number;
  current: BoardZone | null;
  geometry: BoardGeometry;
}): BoardTarget | null {
  const { x, y, pinned, listed, current, geometry } = input;
  const open = boardGridHeight(pinned + 1, geometry);
  const rest = boardGridHeight(pinned, geometry);
  if (x < -BOARD_REACH || x > geometry.width + BOARD_REACH) return null;
  if (y < -BOARD_REACH || y > Math.max(open, rest) + (listed + 1) * geometry.rowHeight + BOARD_REACH) return null;
  const canPin = pinned < PINNED_MAX;
  const inGrid =
    canPin &&
    (current === "grid"
      ? y <= open - geometry.gridPad / 2 + ZONE_SLACK
      : y < (pinned ? rest - geometry.gridPad / 2 : 0) - ZONE_SLACK);
  if (inGrid) return { zone: "grid", index: nearestGridSlot(pinned + 1, geometry, x, y) };
  // The others make room: the row the pointer is in is the one the dragged takes.
  const index = Math.floor((y - rest) / geometry.rowHeight);
  return { zone: "list", index: Math.min(listed, Math.max(0, index)) };
}

/** Both zones' orders with `id` taken from wherever it was and placed at `target`. */
export function placePersona(
  pinned: readonly string[],
  listed: readonly string[],
  id: string,
  target: BoardTarget,
): { pinned: string[]; listed: string[] } {
  const nextPinned = pinned.filter((other) => other !== id);
  const nextListed = listed.filter((other) => other !== id);
  const into = target.zone === "grid" ? nextPinned : nextListed;
  into.splice(Math.min(into.length, Math.max(0, target.index)), 0, id);
  return { pinned: nextPinned, listed: nextListed };
}
