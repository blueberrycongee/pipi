import { batch, computed, createAnimatedValue, reduceMotion, signal, untracked } from "nsh";
import type { AnimatedValue, ViewRef } from "nsh";
import {
  boardGridHeight,
  boardTarget,
  gridSlots,
  placePersona,
  type BoardGeometry,
  type BoardTarget,
  type BoardZone,
  type GridRect,
} from "../lib/persona-grid";
import { listedPersonalAgentIds, pinnedPersonalAgentIds, placePersonalAgent } from "../store/app";
import { sidebarWidth } from "../store/prefs";
import { uiRowHeight } from "../ui/typography";
import { finishDrag, registerZoneDrag, rowDrag, type DragSpec } from "./sidebar-drag";

// ── The Super Agents' board ─────────────────────────────────────────────────
//
// The pinned tiles (a grid that balances itself: `lib/persona-grid.ts`) over
// the list of the rest, and the drag that carries a Super Agent within and
// between them. What a drag would do is shown as it goes: the tiles are laid
// out as a release now would leave them, the rows keep their layout and wear
// the difference as a transform, and both get there on native springs that
// start from wherever they are (`createFlow`) — a layout that moves under a
// tile or row is taken back out of its offset in the same turn, so nothing
// jumps. A drop writes the order the preview already shows. Only the grid's
// and the list's heights change by layout, on a scoped `ViewRef.animateLayout`
// (`PipRow`) — never `LayoutAnimation.configureNext`, which would carry a
// running chat's list along.

/** A tile's height, the gap between tiles, and the air between the grid and the list. */
export const TILE_HEIGHT = 42;
export const TILE_GAP = 6;
export const GRID_PAD = 6;
/** The tile a drag carries: one square chip, whatever the width of the slot it came from. */
export const LIFT_TILE = 44;

const FLOW_SPRING = { stiffness: 280, damping: 25, mass: 1 } as const;
const LIFT_SPRING = { stiffness: 300, damping: 24, mass: 1 } as const;
const DROP_SPRING = { stiffness: 350, damping: 30, mass: 1 } as const;
/** The grid and the list opening and closing: the tiles' and rows' own spring, so they move as one. */
export const BOARD_LAYOUT_SPRING = { type: "spring", ...FLOW_SPRING } as const;
/** The fade that takes a landed preview off the tile or row it stood for. */
const HANDOVER_MS = 120;
/** How far a press travels before its release is no longer a press. */
const PRESS_SLOP = 6;

/** The board's width as laid out; before its first layout, what the sidebar's own width leaves it. */
const measuredWidth = signal(0);
export const boardWidth = () => measuredWidth() || Math.max(0, sidebarWidth() - 16);
export function setBoardWidth(width: number) {
  if (width > 0) measuredWidth.set(width);
}

export function boardGeometry(): BoardGeometry {
  return { width: boardWidth(), tileHeight: TILE_HEIGHT, gap: TILE_GAP, gridPad: GRID_PAD, rowHeight: uiRowHeight(32) };
}

type BoardDrag = { id: string; from: BoardZone; at: number; target: BoardTarget | null };
/** The drag in flight, where it lifted from, and where a release would put it (`target: null`: back). */
export const boardDrag = signal<BoardDrag | null>(null);
/** The Super Agent the floating preview stands for, from the lift until its drop has landed. */
export const boardPreview = signal<string | null>(null);
/** Whose tile or row stays unseen while the preview flies to it. */
const landing = signal<string | null>(null);
/** Whether the preview stands in for this Super Agent's tile or row right now. */
export const boardHides = (id: string) => boardDrag()?.id === id || landing() === id;

/** A pin or unpin asked for by name (the menu): the board moves for it as it does for a drag. */
let acting = false;
let actingTimer: ReturnType<typeof setTimeout> | undefined;
const fresh = new Set<string>();
export function boardAct(id: string, change: () => void) {
  acting = true;
  fresh.add(id);
  clearTimeout(actingTimer);
  batch(change);
  actingTimer = setTimeout(() => {
    acting = false;
    fresh.clear();
  }, 0);
}
/** Whether this tile or row was just put there by name: it alone arrives, once. */
export function boardArrives(id: string): boolean {
  return fresh.delete(id);
}
/** Whether the board is moving by the reader's hand: only then do tiles and rows flow rather than land. */
export const boardMoves = () => acting || untracked(boardDrag) !== null || untracked(landing) !== null;
/** Whether a drag (or its landing) is what moves it. */
export const boardLive = () => untracked(boardDrag) !== null || untracked(landing) !== null;

/** Both zones as a release now would leave them. */
export const boardOrder = computed(() => {
  const pinned = pinnedPersonalAgentIds();
  const listed = listedPersonalAgentIds();
  const drag = boardDrag();
  if (!drag?.target) return { pinned, listed };
  return placePersona(pinned, listed, drag.id, drag.target);
});

/** The grid's room in the board: what a release now would need. */
export const boardGridBox = computed(() => boardGridHeight(boardOrder().pinned.length, boardGeometry()));

/** A tile's box as a release now would leave it; a tile on its way out of the grid keeps the one it has. */
export function tileRect(id: string): GridRect | null {
  const geometry = boardGeometry();
  const order = boardOrder().pinned;
  const shown = gridSlots(order.length, geometry)[order.indexOf(id)];
  if (shown) return shown;
  const pinned = pinnedPersonalAgentIds();
  return gridSlots(pinned.length, geometry)[pinned.indexOf(id)] ?? null;
}

/** The slot a release would pin the dragged Super Agent to. */
export function receivingSlot(): GridRect | null {
  const drag = boardDrag();
  if (drag?.target?.zone !== "grid") return null;
  return gridSlots(boardOrder().pinned.length, boardGeometry())[drag.target.index] ?? null;
}

/** A list row's top as laid out and as a release now would leave it, from the list's own top. */
export function rowTops(id: string): { natural: number; shown: number } | null {
  const rowHeight = uiRowHeight(32);
  const index = listedPersonalAgentIds().indexOf(id);
  if (index < 0) return null;
  const at = boardOrder().listed.indexOf(id);
  return { natural: index * rowHeight, shown: (at < 0 ? index : at) * rowHeight };
}

/** The list's height while a drag changes how many rows it shows; its rows' own otherwise. */
export function listBoxHeight(): number | undefined {
  return boardDrag() ? boardOrder().listed.length * uiRowHeight(32) : undefined;
}

/** Where the drop line is drawn in the list — the top of the room the rows made; none where nothing would change. */
export function listDropLine(): number | null {
  const drag = boardDrag();
  const target = drag?.target;
  if (!drag || target?.zone !== "list") return null;
  if (drag.from === "list" && drag.at === target.index) return null;
  return target.index * uiRowHeight(32);
}

/**
 * One coordinate of a tile or row, as an offset from where layout puts it.
 * `update(natural, shown)` flows the offset to `shown - natural`; when layout
 * itself moved (`natural` changed) the offset first takes that move back, so
 * what is on screen stays where it was and flows on from there.
 */
export function createFlow() {
  const value = createAnimatedValue(0);
  let natural: number | undefined;
  let offset = 0;
  let target = 0;
  let run = 0;
  return {
    value,
    update(nextNatural: number, shown: number, animate = true) {
      const first = natural === undefined;
      const moved = natural === undefined ? 0 : nextNatural - natural;
      natural = nextNatural;
      const nextTarget = shown - nextNatural;
      const settle = first || !animate || reduceMotion();
      if (!first && !moved && nextTarget === target && !settle) return;
      target = nextTarget;
      const mine = ++run;
      if (settle) {
        void value.stop();
        offset = 0;
        value.setOffset(0);
        value.set(target);
        return;
      }
      if (moved) {
        offset -= moved;
        value.setOffset(offset);
      }
      void value.spring(target - offset, FLOW_SPRING).then(({ finished }) => {
        if (!finished || mine !== run || !offset) return;
        value.flattenOffset();
        offset = 0;
      });
    },
    stop: () => void value.stop(),
  };
}

/** A tile's plate, eased from the width it had to the width it has: a scale, since a width cannot spring. */
export function createStretch() {
  const value = createAnimatedValue(1);
  let width: number | undefined;
  return {
    value,
    update(next: number, animate = true) {
      const before = width;
      width = next;
      if (before === undefined || before === next) {
        if (!animate || reduceMotion()) {
          void value.stop();
          value.set(1);
        }
        return;
      }
      void value.stop();
      if (!animate || reduceMotion() || next <= 0) {
        value.set(1);
        return;
      }
      value.set(before / next);
      void value.spring(1, FLOW_SPRING);
    },
    stop: () => void value.stop(),
  };
}

// ── The preview a drag carries ──────────────────────────────────────────────

/** The pointer in the board's coordinates; the tile face rides it, the row face only its height. */
export const previewX = createAnimatedValue(0);
export const previewY = createAnimatedValue(0);
/** What is left of where the tile was grabbed: it eases under the pointer. */
export const tileGrabX = createAnimatedValue(0);
export const tileGrabY = createAnimatedValue(0);
/** Where a row was grabbed: a row stays under the pointer as it was taken. */
export const rowGrabY = createAnimatedValue(0);
/** 0: the row face. 1: the tile face. */
export const previewMorph = createAnimatedValue(0);
/** The lift: the shadow the preview rides on. */
export const previewLift = createAnimatedValue(0);
/** The preview itself: there from the lift, faded off what it lands on. */
export const previewPresence = createAnimatedValue(0);
/** The carried tile face's real layout box: the slot it is landing in, never a scaled imitation of one. */
export const previewTileWidth = signal(LIFT_TILE);
export const previewTileHeight = signal(LIFT_TILE);

const previewValues = [previewX, previewY, tileGrabX, tileGrabY, rowGrabY, previewMorph, previewLift, previewPresence];

let previewTile: ViewRef | null = null;
export function registerPreviewTile(ref: ViewRef | null | undefined) {
  previewTile = ref ?? null;
}

/** Resizes the preview's tile face as layout, so its squircle corners are true at every size. */
function sizeTilePreview(width: number, height: number, animate = true) {
  if (previewTileWidth() === width && previewTileHeight() === height) return;
  if (animate && !reduceMotion()) previewTile?.animateLayout(BOARD_LAYOUT_SPRING);
  batch(() => {
    previewTileWidth.set(width);
    previewTileHeight.set(height);
  });
}

type Origin = { x: number; y: number };
let board: ViewRef | null = null;
let origin: Origin = { x: 0, y: 0 };
/** The board's place on the page, read when the press went down: the lift then needs no wait. */
let primed: Origin | null = null;
let primeRun = 0;
let pointer = { x: Number.NaN, y: Number.NaN };
let face: BoardZone = "list";
let generation = 0;
/** The lift is waiting for the board's place; a release meanwhile is kept and lands once it is known. */
let measuring = false;
let released: { commit: boolean; handoff: boolean } | null = null;
let pressDown = { x: Number.NaN, y: Number.NaN };
let pressTaken = false;
let pressTimer: ReturnType<typeof setTimeout> | undefined;

export function registerBoard(ref: ViewRef | null | undefined) {
  board = ref ?? null;
}

/** A press went down on a tile or row: a drag that follows knows where the board is. */
export function boardPressDown(x: number, y: number) {
  clearTimeout(pressTimer);
  pressTaken = false;
  pressDown = { x, y };
  const mine = ++primeRun;
  primed = null;
  void board?.measure().then(
    (box) => {
      if (mine !== primeRun || !box) return;
      primed = box.pagePosition;
      setBoardWidth(box.bounds.size.width);
    },
    () => undefined,
  );
}

/** A press that carried something away is a drag's; one merely held long enough to lift it is still a press. */
function takePress(x: number, y: number) {
  if (Math.max(Math.abs(x - pressDown.x), Math.abs(y - pressDown.y)) > PRESS_SLOP) pressTaken = true;
}

/** Whether the press that just ended was a drag's: its release is a drop, never an open. */
export function boardPressTaken(): boolean {
  const taken = pressTaken;
  pressTaken = false;
  return taken;
}

function spring(value: AnimatedValue, to: number, config: { stiffness: number; damping: number; mass: number }) {
  if (reduceMotion()) {
    void value.stop();
    value.set(to);
    return Promise.resolve({ finished: true });
  }
  return value.spring(to, config);
}

function faceTo(next: BoardZone) {
  face = next;
  void spring(previewMorph, next === "grid" ? 1 : 0, FLOW_SPRING);
}

type Place = { zone: BoardZone; index: number; x: number; y: number; width: number; height: number };

/** Where the dragged one lies now: its zone, its place there, and its center in the board's coordinates. */
function homeOf(id: string): Place | null {
  const geometry = boardGeometry();
  const pinned = untracked(pinnedPersonalAgentIds);
  const at = pinned.indexOf(id);
  if (at >= 0) {
    const slot = gridSlots(pinned.length, geometry)[at];
    return { zone: "grid", index: at, x: slot.x + slot.width / 2, y: slot.y + slot.height / 2, width: slot.width, height: slot.height };
  }
  const row = untracked(listedPersonalAgentIds).indexOf(id);
  if (row < 0) return null;
  return {
    zone: "list",
    index: row,
    x: geometry.width / 2,
    y: boardGridHeight(pinned.length, geometry) + (row + 0.5) * geometry.rowHeight,
    width: geometry.width,
    height: geometry.rowHeight,
  };
}

/** A target's place in the layout a drop there leaves. */
function placeOf(id: string, target: BoardTarget): Place {
  const geometry = boardGeometry();
  const next = placePersona(untracked(pinnedPersonalAgentIds), untracked(listedPersonalAgentIds), id, target);
  if (target.zone === "grid") {
    const slot = gridSlots(next.pinned.length, geometry)[next.pinned.indexOf(id)];
    return { ...target, x: slot.x + slot.width / 2, y: slot.y + slot.height / 2, width: slot.width, height: slot.height };
  }
  return {
    ...target,
    x: geometry.width / 2,
    y: boardGridHeight(next.pinned.length, geometry) + (next.listed.indexOf(id) + 0.5) * geometry.rowHeight,
    width: geometry.width,
    height: geometry.rowHeight,
  };
}

function lift(id: string, at: Origin): boolean {
  const home = homeOf(id);
  if (!home) return false;
  origin = at;
  const px = Number.isFinite(pointer.x) ? pointer.x - origin.x : home.x;
  const py = Number.isFinite(pointer.y) ? pointer.y - origin.y : home.y;
  face = home.zone;
  for (const value of previewValues) void value.stop();
  previewX.set(px);
  previewY.set(py);
  tileGrabX.set(home.zone === "grid" ? home.x - px : 0);
  tileGrabY.set(home.zone === "grid" ? home.y - py : 0);
  rowGrabY.set(home.zone === "list" ? home.y - py : 0);
  previewMorph.set(home.zone === "grid" ? 1 : 0);
  sizeTilePreview(home.zone === "grid" ? home.width : LIFT_TILE, home.zone === "grid" ? home.height : LIFT_TILE, false);
  previewLift.set(0);
  previewPresence.set(1);
  batch(() => {
    landing.set(null);
    boardPreview.set(id);
    boardDrag.set({ id, from: home.zone, at: home.index, target: { zone: home.zone, index: home.index } });
  });
  void spring(previewLift, 1, LIFT_SPRING);
  void spring(tileGrabX, 0, LIFT_SPRING);
  void spring(tileGrabY, 0, LIFT_SPRING);
  move(pointer.x, pointer.y);
  return true;
}

function begin(spec: DragSpec, x: number, y: number) {
  const mine = ++generation;
  pointer = { x, y };
  released = null;
  clearTimeout(pressTimer);
  takePress(x, y);
  if (primed) {
    measuring = false;
    if (!lift(spec.id, primed)) finishDrag(false);
    return;
  }
  measuring = true;
  void (board ? board.measure().catch(() => null) : Promise.resolve(null)).then((box) => {
    if (mine !== generation) return;
    measuring = false;
    const early = released;
    released = null;
    if (!early) {
      const active = untracked(rowDrag);
      if (active?.list !== spec.list || active.id !== spec.id) return;
    }
    if (box) setBoardWidth(box.bounds.size.width);
    if (early?.handoff) return;
    if (!box || !lift(spec.id, box.pagePosition)) {
      if (!early) finishDrag(false);
      return;
    }
    if (early) end(early.commit, false);
  });
}

function move(x: number, y: number) {
  pointer = { x, y };
  takePress(x, y);
  const drag = untracked(boardDrag);
  if (!drag || measuring || !Number.isFinite(x) || !Number.isFinite(y)) return;
  const bx = x - origin.x;
  const by = y - origin.y;
  previewX.set(bx);
  previewY.set(by);
  const target = boardTarget({
    x: bx,
    y: by,
    pinned: untracked(pinnedPersonalAgentIds).filter((id) => id !== drag.id).length,
    listed: untracked(listedPersonalAgentIds).filter((id) => id !== drag.id).length,
    current: face,
    geometry: boardGeometry(),
  });
  if (target?.zone === "grid") {
    const slot = placeOf(drag.id, target);
    sizeTilePreview(slot.width, slot.height, face === "grid");
  }
  if (target?.zone === drag.target?.zone && target?.index === drag.target?.index) return;
  const next = target ? target.zone : drag.from;
  if (next !== face) {
    // A tile turned row is taken at its middle: nothing is left of where a row was grabbed.
    if (next === "list") void spring(rowGrabY, 0, FLOW_SPRING);
    faceTo(next);
  }
  boardDrag.set({ ...drag, target });
}

function clearPreview() {
  for (const value of previewValues) void value.stop();
  previewPresence.set(0);
  previewLift.set(0);
  batch(() => {
    landing.set(null);
    boardPreview.set(null);
    boardDrag.set(null);
  });
}

function end(commit: boolean, handoff: boolean) {
  // The release that ends the drag may still be heard as a press on what it lifted.
  clearTimeout(pressTimer);
  pressTimer = setTimeout(() => (pressTaken = false), 0);
  if (measuring) {
    released = { commit, handoff };
    return;
  }
  const mine = ++generation;
  const drag = untracked(boardDrag);
  if (!drag) return;
  if (handoff) {
    clearPreview();
    return;
  }
  const home = homeOf(drag.id);
  const target = commit ? drag.target : null;
  const moves = target !== null && home !== null && (target.zone !== home.zone || target.index !== home.index);
  const at = moves && target ? placeOf(drag.id, target) : home;
  if (!at || reduceMotion()) {
    if (moves && target) placePersonalAgent(drag.id, target);
    clearPreview();
    return;
  }
  if (at.zone === "grid") sizeTilePreview(at.width, at.height, false);
  batch(() => {
    landing.set(drag.id);
    if (moves && target) placePersonalAgent(drag.id, target);
    boardDrag.set(null);
  });
  face = at.zone;
  void Promise.all([
    previewX.spring(at.x, DROP_SPRING),
    previewY.spring(at.y, DROP_SPRING),
    tileGrabX.spring(0, DROP_SPRING),
    tileGrabY.spring(0, DROP_SPRING),
    rowGrabY.spring(0, DROP_SPRING),
    previewLift.spring(0, DROP_SPRING),
    spring(previewMorph, at.zone === "grid" ? 1 : 0, DROP_SPRING),
  ]).then(() => {
    if (mine !== generation) return;
    // The tile or row comes back under the preview, which then fades off it.
    landing.set(null);
    void previewPresence.timing(0, { duration: HANDOVER_MS }).then(() => {
      if (mine === generation) boardPreview.set(null);
    });
  });
}

registerZoneDrag("personas", { begin, move, end });
