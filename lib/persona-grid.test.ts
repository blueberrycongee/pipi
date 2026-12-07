import { expect, test } from "nsh/test";
import {
  BOARD_REACH,
  boardGridHeight,
  boardTarget,
  gridColumns,
  gridHeight,
  gridRows,
  gridSlotAt,
  gridSlots,
  nearestGridSlot,
  placePersona,
  type BoardGeometry,
} from "./persona-grid";

// The pinned Super Agent grid's shape, and where a drag across it lands.
//
//   nsh test lib/persona-grid.test.ts

const METRICS = { width: 240, tileHeight: 42, gap: 6 };
const BOARD: BoardGeometry = { ...METRICS, gridPad: 6, rowHeight: 32 };

test("the grid balances its rows and columns across arbitrary counts without a 9-tile cap", () => {
  const shape = (count: number) => [gridColumns(count), gridRows(count)];
  expect(shape(0)).toEqual([0, 0]);
  expect(shape(1)).toEqual([1, 1]);
  expect(shape(2)).toEqual([2, 1]);
  expect(shape(3)).toEqual([3, 1]);
  expect(shape(4)).toEqual([2, 2]);
  expect(shape(5)).toEqual([3, 2]);
  expect(shape(6)).toEqual([3, 2]);
  expect(shape(7)).toEqual([3, 3]);
  expect(shape(8)).toEqual([3, 3]);
  expect(shape(9)).toEqual([3, 3]);
  expect(shape(10)).toEqual([3, 4]);
  expect(shape(11)).toEqual([3, 4]);
  expect(shape(12)).toEqual([3, 4]);
  expect(shape(13)).toEqual([3, 5]);
});

test("an empty grid takes no height, and each row adds a tile and a gap", () => {
  expect(gridHeight(0, 42, 6)).toBe(0);
  expect(gridHeight(1, 42, 6)).toBe(42);
  expect(gridHeight(3, 42, 6)).toBe(42);
  expect(gridHeight(4, 42, 6)).toBe(90);
  expect(gridHeight(6, 42, 6)).toBe(90);
  expect(gridHeight(7, 42, 6)).toBe(138);
  expect(boardGridHeight(0, BOARD)).toBe(0);
  expect(boardGridHeight(1, BOARD)).toBe(48);
  expect(boardGridHeight(4, BOARD)).toBe(96);
});

test("slots fill the width, row by row", () => {
  expect(gridSlots(0, METRICS)).toEqual([]);
  expect(gridSlots(1, METRICS)).toEqual([{ x: 0, y: 0, width: 240, height: 42 }]);
  expect(gridSlots(2, METRICS)).toEqual([
    { x: 0, y: 0, width: 117, height: 42 },
    { x: 123, y: 0, width: 117, height: 42 },
  ]);
  expect(gridSlots(3, METRICS).map((slot) => [slot.x, slot.width])).toEqual([
    [0, 76],
    [82, 76],
    [164, 76],
  ]);
  // Four are a square: two over two, never three and an orphan.
  expect(gridSlots(4, METRICS).map((slot) => [slot.x, slot.y])).toEqual([
    [0, 0],
    [123, 0],
    [0, 48],
    [123, 48],
  ]);
  // Six are three over three.
  expect(gridSlots(6, METRICS).map((slot) => [slot.x, slot.y])).toEqual([
    [0, 0],
    [82, 0],
    [164, 0],
    [0, 48],
    [82, 48],
    [164, 48],
  ]);
});

test("five are three over two, the short row left-aligned at the tiles' own width", () => {
  const slots = gridSlots(5, METRICS);
  expect(slots.map((slot) => [slot.x, slot.y])).toEqual([
    [0, 0],
    [82, 0],
    [164, 0],
    [0, 48],
    [82, 48],
  ]);
  expect(new Set(slots.map((slot) => slot.width))).toEqual(new Set([76]));
});

test("every count's tiles stay inside the grid and never overlap", () => {
  for (let count = 1; count <= 15; count++) {
    const slots = gridSlots(count, METRICS);
    expect(slots.length).toBe(count);
    for (const slot of slots) {
      expect(slot.x).toBeGreaterThanOrEqual(0);
      expect(slot.x + slot.width).toBeLessThanOrEqual(METRICS.width + 0.001);
      expect(slot.y + slot.height).toBeLessThanOrEqual(gridHeight(count, 42, 6));
    }
    for (let a = 0; a < slots.length; a++) {
      for (let b = a + 1; b < slots.length; b++) {
        const apart =
          slots[a].x + slots[a].width <= slots[b].x ||
          slots[b].x + slots[b].width <= slots[a].x ||
          slots[a].y + slots[a].height <= slots[b].y ||
          slots[b].y + slots[b].height <= slots[a].y;
        expect(apart).toBe(true);
      }
    }
  }
});

test("a point hits the tile it is over, and nothing over a gap or an empty cell", () => {
  expect(gridSlotAt(4, METRICS, 10, 10)).toBe(0);
  expect(gridSlotAt(4, METRICS, 200, 10)).toBe(1);
  expect(gridSlotAt(4, METRICS, 10, 60)).toBe(2);
  expect(gridSlotAt(4, METRICS, 200, 60)).toBe(3);
  expect(gridSlotAt(4, METRICS, 120, 10)).toBe(-1);
  expect(gridSlotAt(4, METRICS, 10, 44)).toBe(-1);
  // Five: the cell right of the second row's two tiles is empty.
  expect(gridSlotAt(5, METRICS, 200, 60)).toBe(-1);
  expect(gridSlotAt(5, METRICS, 100, 60)).toBe(4);
  expect(gridSlotAt(0, METRICS, 10, 10)).toBe(-1);
  expect(gridSlotAt(3, METRICS, -1, 10)).toBe(-1);
  expect(gridSlotAt(3, METRICS, 10, 42)).toBe(-1);
});

test("a dragged tile takes the nearest slot, wherever the pointer is", () => {
  expect(nearestGridSlot(0, METRICS, 10, 10)).toBe(-1);
  expect(nearestGridSlot(1, METRICS, 500, 500)).toBe(0);
  expect(nearestGridSlot(2, METRICS, 119, 10)).toBe(0);
  expect(nearestGridSlot(2, METRICS, 121, 10)).toBe(1);
  expect(nearestGridSlot(4, METRICS, 200, 80)).toBe(3);
  // Over five's empty cell, the last tile is the nearest.
  expect(nearestGridSlot(5, METRICS, 220, 70)).toBe(4);
  expect(nearestGridSlot(5, METRICS, 220, 10)).toBe(2);
  expect(nearestGridSlot(6, METRICS, -30, 200)).toBe(3);
});

test("a tile dragged inside the grid maps to the slot it is over", () => {
  // Three pinned, one in hand: two others, the grid shown at three tiles.
  const at = (x: number, y: number) => boardTarget({ x, y, pinned: 2, listed: 2, current: "grid", geometry: BOARD });
  expect(at(20, 20)).toEqual({ zone: "grid", index: 0 });
  expect(at(120, 20)).toEqual({ zone: "grid", index: 1 });
  expect(at(220, 20)).toEqual({ zone: "grid", index: 2 });
});

test("a tile leaves the grid below it and lands at the row under the pointer", () => {
  const at = (y: number, current: "grid" | "list") =>
    boardTarget({ x: 60, y, pinned: 1, listed: 2, current, geometry: BOARD });
  // Two tiles shown (one other and the dragged): the border is the air under that row.
  expect(at(44, "grid")?.zone).toBe("grid");
  expect(at(52, "grid")).toEqual({ zone: "list", index: 0 });
  // In the list the grid has closed to the one other tile, 48 tall with its air.
  expect(at(48 + 10, "list")).toEqual({ zone: "list", index: 0 });
  expect(at(48 + 40, "list")).toEqual({ zone: "list", index: 1 });
  expect(at(48 + 70, "list")).toEqual({ zone: "list", index: 2 });
  expect(at(48 + 110, "list")).toEqual({ zone: "list", index: 2 });
  // A pointer resting on the border stays in the zone it is in.
  expect(at(47, "grid")?.zone).toBe("grid");
  expect(at(47, "list")?.zone).toBe("list");
});

test("leaving a grid that loses a row needs the pointer below the taller grid", () => {
  // Four pinned, one in hand: 2x2 while it holds the tile, 3x1 once it lets go.
  const at = (y: number, current: "grid" | "list") =>
    boardTarget({ x: 60, y, pinned: 3, listed: 0, current, geometry: BOARD });
  expect(at(80, "grid")).toEqual({ zone: "grid", index: 2 });
  expect(at(100, "grid")).toEqual({ zone: "list", index: 0 });
  // Back in needs the pointer over the grid as it now stands, one row tall.
  expect(at(80, "list")).toEqual({ zone: "list", index: 0 });
  expect(at(30, "list")).toEqual({ zone: "grid", index: 0 });
});

test("a row is pinned at the slot under the pointer, in the grid it would make", () => {
  // Three pinned and a row coming in: the grid it sees is 2x2.
  const at = (x: number, y: number) => boardTarget({ x, y, pinned: 3, listed: 1, current: "list", geometry: BOARD });
  expect(at(200, 20)).toEqual({ zone: "grid", index: 1 });
  expect(at(40, 20)).toEqual({ zone: "grid", index: 0 });
  expect(at(40, 46)).toEqual({ zone: "list", index: 0 });
});

test("with nothing pinned, a row is pinned by dragging it above the list", () => {
  const at = (y: number, current: "grid" | "list") =>
    boardTarget({ x: 60, y, pinned: 0, listed: 2, current, geometry: BOARD });
  expect(at(10, "list")).toEqual({ zone: "list", index: 0 });
  expect(at(-2, "list")).toEqual({ zone: "list", index: 0 });
  expect(at(-8, "list")).toEqual({ zone: "grid", index: 0 });
  // The slot has opened under the pointer; it stays pinned until it leaves the slot's foot.
  expect(at(30, "grid")).toEqual({ zone: "grid", index: 0 });
  // Let go of, the grid closes again and the list starts at the top: 60 is in its second row.
  expect(at(60, "grid")).toEqual({ zone: "list", index: 1 });
});

test("dragging a 10th, 11th, or 12th+ tile into the grid lands in the grid across 4+ rows", () => {
  expect(boardTarget({ x: 60, y: 20, pinned: 8, listed: 1, current: "list", geometry: BOARD })).toEqual({ zone: "grid", index: 0 });
  expect(boardTarget({ x: 60, y: 20, pinned: 9, listed: 1, current: "list", geometry: BOARD })).toEqual({ zone: "grid", index: 0 });
  expect(boardTarget({ x: 60, y: 155, pinned: 9, listed: 1, current: "grid", geometry: BOARD })).toEqual({ zone: "grid", index: 9 });
  expect(boardTarget({ x: 200, y: 160, pinned: 11, listed: 1, current: "grid", geometry: BOARD })).toEqual({ zone: "grid", index: 11 });
  expect(boardTarget({ x: 60, y: 210, pinned: 12, listed: 1, current: "grid", geometry: BOARD })).toEqual({ zone: "grid", index: 12 });
  // Dropping below the expanded 4-row grid moves into the list.
  expect(boardTarget({ x: 60, y: 200, pinned: 9, listed: 1, current: "grid", geometry: BOARD })).toEqual({ zone: "list", index: 1 });
  expect(boardTarget({ x: 60, y: 160, pinned: 9, listed: 1, current: "list", geometry: BOARD })).toEqual({ zone: "list", index: 0 });
});

test("a release too far from the board lands nowhere", () => {
  const at = (x: number, y: number) => boardTarget({ x, y, pinned: 1, listed: 1, current: "grid", geometry: BOARD });
  expect(at(-BOARD_REACH - 1, 20)).toBe(null);
  expect(at(BOARD.width + BOARD_REACH + 1, 20)).toBe(null);
  expect(at(60, -BOARD_REACH - 1)).toBe(null);
  expect(at(60, 48 + 2 * 32 + BOARD_REACH + 1)).toBe(null);
  expect(at(60, 48 + 2 * 32 + BOARD_REACH - 1)).toEqual({ zone: "list", index: 1 });
});

test("placing moves one id between or within the zones and leaves the others in order", () => {
  expect(placePersona(["a", "b", "c"], ["x"], "a", { zone: "grid", index: 2 })).toEqual({ pinned: ["b", "c", "a"], listed: ["x"] });
  expect(placePersona(["a", "b"], ["x", "y"], "a", { zone: "list", index: 1 })).toEqual({ pinned: ["b"], listed: ["x", "a", "y"] });
  expect(placePersona(["a"], ["x", "y"], "y", { zone: "grid", index: 0 })).toEqual({ pinned: ["y", "a"], listed: ["x"] });
  expect(placePersona([], ["x"], "x", { zone: "grid", index: 5 })).toEqual({ pinned: ["x"], listed: [] });
  expect(placePersona(["a"], [], "a", { zone: "list", index: -3 })).toEqual({ pinned: [], listed: ["a"] });
});
