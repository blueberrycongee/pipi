import { batch, createAnimatedValue, reduceMotion, signal, untracked } from "nsh";
import type { AnimatedValue, ScrollRef, ViewRef } from "nsh";
import { type BoardTarget } from "../lib/persona-grid";
import {
  listedPersonalAgentIds,
  pinnedPersonalAgentIds,
  placePersonalAgent,
  reorderPersonalAgents,
} from "../store/app";
import { setPinnedPersonalAgentIds, storedPinnedPersonalAgentIds } from "../store/prefs";
import { registerTooltipSuppressor } from "../ui/Tip";
import { finishDrag, registerZoneDrag, rowDrag, type DragSpec } from "./sidebar-drag";

// ── Narrow sidebar rail drag-to-reorder ─────────────────────────────────────
//
// Single-column vertical drag-and-drop for Super Agent tiles in `SidebarRail`:
// - Lifts the grabbed tile smoothly under the pointer (`LIFT_SPRING`) while
//   siblings glide apart on springs (`FLOW_SPRING`) to preview the drop slot.
// - Commits to the exact same store model as the expanded sidebar (`pinned` +
//   `listed` + `personaOrder`), rebasing offsets in the same `batch()` frame
//   so nothing flickers or snaps back.
// - Hands off seamlessly to split-view drag when the pointer crosses out of
//   the rail's right edge into the main workspace.

export const RAIL_DRAG_LIST = "rail-personas";
export const RAIL_TILE_HEIGHT = 78;
export const RAIL_TILE_GAP = 6;

const FLOW_SPRING = { stiffness: 280, damping: 25, mass: 1 } as const;
const LIFT_SPRING = { stiffness: 300, damping: 24, mass: 1 } as const;
const DROP_SPRING = { stiffness: 350, damping: 30, mass: 1 } as const;

/** Travel past which a press becomes a drag (so release never opens the tile). */
const PRESS_SLOP = 6;
/** Horizontal pull right before a rail drag may hand off while still inside the rail's padding. */
const SPLIT_PULL_X = 36;
/** Distance outside the rail bounds that cancels a wandering vertical drag. */
const RAIL_ESCAPE_MARGIN = 96;
/** Near-edge auto-scroll band and max speed inside the rail's `<Scroll>`. */
const RAIL_EDGE_ZONE = 40;
const RAIL_EDGE_SPEED = 220;
/** Fail-safe watchdog so a dropped native spring callback can never strand a tile lifted or shifted. */
const SETTLE_WATCHDOG_MS = 1200;

export type RailFrame = { id: string; top: number; height: number };

export type RailReorderResult = {
  changed: boolean;
  pinned: string[];
  listed: string[];
  order: string[];
  /**
   * Direct `placePersonalAgent` target when the placement fits in one zone op;
   * `null` when unchanged or when dragging a listed item into a capped `pinnedMax`
   * pinned section overflows the last pinned item into `listed[0]`.
   */
  target: BoardTarget | null;
};

/**
 * Pure mapping from a single-column rail drop (`id` → `toIndex`) back to the
 * expanded sidebar's two-zone model (`pinned` + `listed`), guaranteeing:
 * 1. `[...result.pinned, ...result.listed]` equals `id` moved to `toIndex` (never snaps back),
 * 2. `result.pinned.length <= pinnedMax` always holds (overflowing the last pinned item
 *    to `listed[0]` when inserting a listed item into a capped pinned section).
 */
export function reorderRailPersonas(
  pinned: readonly string[],
  listed: readonly string[],
  id: string,
  toIndex: number,
  pinnedMax: number = Number.POSITIVE_INFINITY,
): RailReorderResult {
  const k = Math.min(pinnedMax, pinned.length);
  const currentPinned = pinned.slice(0, k);
  const currentListed = [...pinned.slice(k), ...listed];
  const order = [...currentPinned, ...currentListed];
  const n = order.length;
  const fromIndex = order.indexOf(id);

  if (fromIndex < 0 || n <= 1) {
    return { changed: false, pinned: currentPinned, listed: currentListed, order, target: null };
  }

  const clamped = Math.max(0, Math.min(n - 1, Math.trunc(toIndex)));
  if (clamped === fromIndex) {
    return { changed: false, pinned: currentPinned, listed: currentListed, order, target: null };
  }

  const nextOrder = order.filter((other) => other !== id);
  nextOrder.splice(clamped, 0, id);

  const wasPinned = fromIndex < k;
  let nextPinnedCount: number;
  let target: BoardTarget | null;

  if (wasPinned) {
    if (clamped < k) {
      nextPinnedCount = k;
      target = { zone: "grid", index: clamped };
    } else {
      nextPinnedCount = k - 1;
      target = { zone: "list", index: clamped - (k - 1) };
    }
  } else {
    if (clamped >= k) {
      nextPinnedCount = k;
      target = { zone: "list", index: clamped - k };
    } else if (k < pinnedMax) {
      nextPinnedCount = k + 1;
      target = { zone: "grid", index: clamped };
    } else {
      // Pinned grid is already at capacity: `id` enters at `clamped` and the
      // trailing pinned item flows smoothly into `listed[0]`.
      nextPinnedCount = pinnedMax;
      target = null;
    }
  }

  nextPinnedCount = Math.max(0, Math.min(pinnedMax, nextPinnedCount));
  const nextPinned = nextOrder.slice(0, nextPinnedCount);
  const nextListed = nextOrder.slice(nextPinnedCount);

  return {
    changed: true,
    pinned: nextPinned,
    listed: nextListed,
    order: nextOrder,
    target,
  };
}

/**
 * Pure slot hit-test for a single-column rail: uses midpoints between
 * consecutive snapshot slot centers so crossing halfway into a neighbor's slot
 * slides that neighbor out of the way cleanly with zero oscillation.
 */
export function railTargetIndex(frames: readonly RailFrame[], contentCenterY: number): number {
  if (frames.length <= 1) return 0;
  for (let i = 0; i < frames.length - 1; i++) {
    const c0 = frames[i].top + frames[i].height / 2;
    const c1 = frames[i + 1].top + frames[i + 1].height / 2;
    if (contentCenterY < (c0 + c1) / 2) return i;
  }
  return frames.length - 1;
}

/**
 * Computes sibling displacement shifts (`shownTop - naturalTop`) and the
 * dragged tile's landing top for placing `dragId` at `targetIndex`.
 */
export function railSlotLayout(
  frames: readonly RailFrame[],
  dragId: string,
  targetIndex: number,
): { shifts: Record<string, number>; dropTop: number; order: string[] } {
  const current = frames.map((f) => f.id);
  const fromIndex = current.indexOf(dragId);
  if (fromIndex < 0 || frames.length <= 1) {
    return { shifts: {}, dropTop: frames[fromIndex]?.top ?? frames[0]?.top ?? 0, order: current };
  }
  const clamped = Math.max(0, Math.min(frames.length - 1, Math.trunc(targetIndex)));
  const others = frames.filter((f) => f.id !== dragId);
  const order = others.map((f) => f.id);
  order.splice(clamped, 0, dragId);

  let gap = RAIL_TILE_GAP;
  if (frames.length >= 2) {
    gap = Math.max(0, frames[1].top - (frames[0].top + frames[0].height));
  }
  const heightOf = new Map(frames.map((f) => [f.id, f.height]));
  const tops = new Map<string, number>();
  let y = frames[0].top;
  for (let i = 0; i < order.length; i++) {
    const id = order[i];
    tops.set(id, y);
    y += (heightOf.get(id) ?? frames[i].height) + (i + 1 < order.length ? gap : 0);
  }
  const shifts: Record<string, number> = {};
  for (const f of others) {
    shifts[f.id] = (tops.get(f.id) ?? f.top) - f.top;
  }
  return {
    shifts,
    dropTop: tops.get(dragId) ?? frames[fromIndex].top,
    order,
  };
}

/** Persists a rail drop into the shared store without touching `store/*`. */
export function commitRailOrder(id: string, toIndex: number): RailReorderResult {
  const pinned = untracked(pinnedPersonalAgentIds);
  const listed = untracked(listedPersonalAgentIds);
  const plan = reorderRailPersonas(pinned, listed, id, toIndex);
  if (!plan.changed) return plan;
  if (plan.target) {
    placePersonalAgent(id, plan.target);
  } else {
    const unseen = untracked(storedPinnedPersonalAgentIds).filter(
      (other) => other !== id && !plan.pinned.includes(other) && !plan.listed.includes(other),
    );
    batch(() => {
      setPinnedPersonalAgentIds([...plan.pinned, ...unseen]);
      reorderPersonalAgents([...plan.pinned, ...plan.listed]);
    });
  }
  return plan;
}

// ── Live rail drag state & animations ───────────────────────────────────────

export type RailDragState = {
  id: string;
  fromIndex: number;
  targetIndex: number;
};

export const railDrag = signal<RailDragState | null>(null);
registerTooltipSuppressor(() => railDrag() !== null);

const railFrames = signal<RailFrame[]>([]);
const railShifts = signal<Record<string, number>>({});
const railSettleState = signal<{ targets: Record<string, number> } | null>(null);
const railSettlingLift = signal<{ id: string; gen: number } | null>(null);

export const railTileDragging = (id: string) => railDrag()?.id === id;
export const railTileLifted = (id: string) => railTileDragging(id) || railSettlingLift()?.id === id;
export const railTileLive = (id: string) => railDrag() !== null || railSettleState() !== null || railTileLifted(id);
export function railTileShiftTarget(id: string): number {
  const settle = railSettleState();
  if (settle) {
    const at = settle.targets[id];
    if (at !== undefined) return at;
  }
  return railShifts()[id] ?? 0;
}

export type RailTileAnim = {
  id: string;
  shift: AnimatedValue;
  dragY: AnimatedValue;
  lift: AnimatedValue;
  resetPan: () => void;
  shiftTarget: number;
  shiftOffset: number;
  shiftRun: Promise<{ finished: boolean }>;
  dragYValue: number;
  dragYOffset: number;
  liftTarget: number;
  liftRun: Promise<{ finished: boolean }>;
};

const tileAnims = new Map<string, RailTileAnim>();
const tileRefs = new Map<string, ViewRef>();
let railContainerRef: ViewRef | null = null;
let railScrollRef: ScrollRef | null = null;
let railScrollY = 0;

let railBox: { left: number; right: number; top: number; bottom: number } | null = null;
let knownRailWidth = 0;
let scrollViewport: { top: number; bottom: number; height: number } | null = null;
let dragStartScrollY = 0;
let dragScrollMax = 0;
let dragStartPointerY = Number.NaN;
let dragDropTop: number | null = null;
let lastPointerX = Number.NaN;
let lastPointerY = Number.NaN;
let dragDirection: -1 | 0 | 1 = 0;

let pressDown = { x: Number.NaN, y: Number.NaN };
let pressTaken = false;
let pressTimer: ReturnType<typeof setTimeout> | undefined;

let dragGen = 0;
let settleGen = 0;
let measuring = false;
let earlyRelease: { commit: boolean; handoff: boolean } | null = null;
let settleWatchdog: ReturnType<typeof setTimeout> | undefined;
let edgeFrame: number | undefined;
let edgeAt = 0;

export function createRailTileAnim(id: string, resetPan: () => void): RailTileAnim {
  return {
    id,
    shift: createAnimatedValue(0),
    dragY: createAnimatedValue(0),
    lift: createAnimatedValue(0),
    resetPan,
    shiftTarget: 0,
    shiftOffset: 0,
    shiftRun: Promise.resolve({ finished: true }),
    dragYValue: 0,
    dragYOffset: 0,
    liftTarget: 0,
    liftRun: Promise.resolve({ finished: true }),
  };
}

export function registerRailTileAnim(tile: RailTileAnim) {
  tileAnims.set(tile.id, tile);
}

export function unregisterRailTileAnim(tile: RailTileAnim) {
  if (tileAnims.get(tile.id) === tile) tileAnims.delete(tile.id);
  const settling = untracked(railSettlingLift);
  if (settling?.id === tile.id && !tileAnims.has(tile.id)) {
    railSettlingLift.set(null);
    clearWatchdogIfIdle();
  }
}

export function registerRailTileRef(id: string, ref: ViewRef | null, expected?: ViewRef | null) {
  if (ref) {
    tileRefs.set(id, ref);
    return;
  }
  if (expected === undefined || tileRefs.get(id) === expected) tileRefs.delete(id);
}

export function registerRailContainer(ref: ViewRef | null) {
  railContainerRef = ref;
  if (!ref) railBox = null;
}

export function setRailWidth(width: number) {
  if (width > 0) knownRailWidth = width;
}

export function registerRailScroll(ref: ScrollRef | null) {
  railScrollRef = ref;
  if (!ref) {
    railScrollY = 0;
    scrollViewport = null;
  }
}

export function railScrollChanged(offsetY: number) {
  railScrollY = Math.max(0, offsetY);
  if (untracked(railDrag)) {
    syncDragPosition();
    updateDragTarget();
  }
}

export function railPressDown(x: number, y: number) {
  clearTimeout(pressTimer);
  pressTaken = false;
  pressDown = { x, y };
  lastPointerX = x;
  lastPointerY = y;
  void railContainerRef?.measure().then(
    (box) => {
      if (!box) return;
      knownRailWidth = box.bounds.size.width;
      railBox = {
        left: box.pagePosition.x,
        right: box.pagePosition.x + box.bounds.size.width,
        top: box.pagePosition.y,
        bottom: box.pagePosition.y + box.bounds.size.height,
      };
    },
    () => undefined,
  );
}

function markPressTravel(x: number, y: number) {
  if (
    Number.isFinite(pressDown.x) &&
    Number.isFinite(pressDown.y) &&
    Math.max(Math.abs(x - pressDown.x), Math.abs(y - pressDown.y)) > PRESS_SLOP
  ) {
    pressTaken = true;
  }
}

/** Whether the press that just ended carried a drag (so `onPress` must not open the tile). */
export function railPressTaken(): boolean {
  const taken = pressTaken;
  pressTaken = false;
  return taken;
}

function springTo(value: AnimatedValue, to: number, spring: { stiffness: number; damping: number; mass: number }) {
  if (reduceMotion()) {
    void value.stop();
    value.set(to);
    return Promise.resolve({ finished: true });
  }
  return value.spring(to, spring);
}

export function railShiftSpring(tile: RailTileAnim, target: number) {
  if (tile.shiftTarget === target) return tile.shiftRun;
  tile.shiftTarget = target;
  tile.shiftRun = springTo(tile.shift, target, FLOW_SPRING);
  return tile.shiftRun;
}

export function railLiftSpring(tile: RailTileAnim, target: number) {
  if (tile.liftTarget === target) return tile.liftRun;
  tile.liftTarget = target;
  tile.liftRun = springTo(tile.lift, target, target ? LIFT_SPRING : DROP_SPRING);
  return tile.liftRun;
}

export function resetTileDragAndLift(tile: RailTileAnim) {
  void tile.dragY.stop();
  void tile.lift.stop();
  tile.dragY.setOffset(0);
  tile.dragY.set(0);
  tile.dragYOffset = 0;
  tile.dragYValue = 0;
  tile.lift.set(0);
  tile.liftTarget = 0;
  tile.liftRun = Promise.resolve({ finished: true });
  tile.resetPan();
}

function hardResetTile(tile: RailTileAnim) {
  void tile.shift.stop();
  tile.shift.setOffset(0);
  tile.shift.set(0);
  tile.shiftOffset = 0;
  tile.shiftTarget = 0;
  tile.shiftRun = Promise.resolve({ finished: true });
  resetTileDragAndLift(tile);
}

function clearSettleWatchdog() {
  if (settleWatchdog !== undefined) clearTimeout(settleWatchdog);
  settleWatchdog = undefined;
}

function clearWatchdogIfIdle() {
  if (untracked(railSettleState) === null && untracked(railSettlingLift) === null) {
    clearSettleWatchdog();
  }
}

function armSettleWatchdog(gen: number) {
  clearSettleWatchdog();
  settleWatchdog = setTimeout(() => {
    settleWatchdog = undefined;
    if (gen !== settleGen || untracked(railDrag)) return;
    forceIdleSettle();
  }, SETTLE_WATCHDOG_MS);
}

function forceIdleSettle() {
  clearSettleWatchdog();
  batch(() => {
    railSettlingLift.set(null);
    railSettleState.set(null);
  });
  for (const tile of tileAnims.values()) hardResetTile(tile);
}

function stopEdgeScroll() {
  if (edgeFrame !== undefined) cancelAnimationFrame(edgeFrame);
  edgeFrame = undefined;
  edgeAt = 0;
}

function startEdgeScroll() {
  if (edgeFrame !== undefined || !untracked(railDrag) || !scrollViewport || dragScrollMax <= 0) return;
  edgeAt = 0;
  edgeFrame = requestAnimationFrame(edgeTick);
}

function edgeTick() {
  edgeFrame = undefined;
  if (!untracked(railDrag) || !scrollViewport || !Number.isFinite(lastPointerY) || scrollViewport.height <= 0) return;
  const fromTop = lastPointerY - scrollViewport.top;
  const fromBottom = scrollViewport.bottom - lastPointerY;
  const closeness = (distance: number) => Math.min(1, Math.max(0, (RAIL_EDGE_ZONE - distance) / RAIL_EDGE_ZONE));
  let speed = 0;
  if (fromTop < RAIL_EDGE_ZONE && dragDirection < 0) speed = -RAIL_EDGE_SPEED * closeness(Math.max(0, fromTop));
  else if (fromBottom < RAIL_EDGE_ZONE && dragDirection > 0) speed = RAIL_EDGE_SPEED * closeness(Math.max(0, fromBottom));
  if (!speed) {
    edgeAt = 0;
    return;
  }
  const now = Date.now();
  const dt = edgeAt ? Math.min(64, now - edgeAt) : 16;
  edgeAt = now;
  const max = Math.max(railScrollY, dragScrollMax);
  const next = Math.min(max, Math.max(0, railScrollY + (speed * dt) / 1000));
  if (Math.abs(next - railScrollY) < 0.25) return;
  railScrollY = next;
  railScrollRef?.scrollTo({ y: next, animated: false });
  syncDragPosition();
  updateDragTarget();
  edgeFrame = requestAnimationFrame(edgeTick);
}

function pointerEscapedRail(x: number, y: number): boolean {
  if (railBox) {
    if (Number.isFinite(y) && (y < railBox.top - RAIL_ESCAPE_MARGIN || y > railBox.bottom + RAIL_ESCAPE_MARGIN)) return true;
    if (Number.isFinite(x) && x < railBox.left - RAIL_ESCAPE_MARGIN) return true;
    return false;
  }
  if (scrollViewport && Number.isFinite(y)) {
    return y < scrollViewport.top - RAIL_ESCAPE_MARGIN || y > scrollViewport.bottom + RAIL_ESCAPE_MARGIN;
  }
  return false;
}

/**
 * Dual-intent horizontal handoff guard:
 * Inside the 92pt rail, tiles sit up to 8pt from the right edge (`x = 84`) which
 * overlaps `isPointInWorkspace`'s 8pt leading margin. Require the pointer to
 * actually cross the rail's right edge (`railBox.right`, ~92pt) or travel
 * deliberately right (`>= SPLIT_PULL_X`) before switching from vertical reorder
 * to workspace split preview.
 */
function canHandoffToSplit(x: number, _y: number): boolean {
  if (!Number.isFinite(x)) return false;
  const rightEdge = railBox?.right ?? knownRailWidth;
  if (rightEdge > 0 && x >= rightEdge) return true;
  if (Number.isFinite(pressDown.x) && x - pressDown.x >= SPLIT_PULL_X) return true;
  return rightEdge <= 0;
}

function syncDragPosition() {
  const drag = untracked(railDrag);
  if (!drag || !Number.isFinite(lastPointerY) || !Number.isFinite(dragStartPointerY)) return;
  const tile = tileAnims.get(drag.id);
  if (!tile) return;
  const nextY = lastPointerY - dragStartPointerY + (railScrollY - dragStartScrollY);
  tile.dragYValue = nextY;
  tile.dragY.set(nextY);
}

function updateDragTarget() {
  const drag = untracked(railDrag);
  const frames = untracked(railFrames);
  if (!drag || frames.length <= 1) return;
  const dragFrame = frames.find((f) => f.id === drag.id);
  const tile = tileAnims.get(drag.id);
  if (!dragFrame || !tile) return;

  const dragCenterY = dragFrame.top + dragFrame.height / 2 + tile.dragYValue;
  const nextIndex = railTargetIndex(frames, dragCenterY);
  if (nextIndex === drag.targetIndex) return;

  const layout = railSlotLayout(frames, drag.id, nextIndex);
  dragDropTop = nextIndex === drag.fromIndex ? null : layout.dropTop;
  batch(() => {
    railShifts.set(nextIndex === drag.fromIndex ? {} : layout.shifts);
    railDrag.set({ ...drag, targetIndex: nextIndex });
  });
}

function begin(spec: DragSpec, x: number, y: number) {
  const mine = ++dragGen;
  measuring = true;
  earlyRelease = null;
  clearTimeout(pressTimer);
  clearSettleWatchdog();
  stopEdgeScroll();
  settleGen++;
  forceIdleSettle();

  if (Number.isFinite(x)) lastPointerX = x;
  if (Number.isFinite(y)) lastPointerY = y;
  dragDirection = 0;
  if (Number.isFinite(pressDown.y) && Number.isFinite(lastPointerY)) {
    const dy = lastPointerY - pressDown.y;
    if (dy < -1) dragDirection = -1;
    else if (dy > 1) dragDirection = 1;
  }
  markPressTravel(lastPointerX, lastPointerY);

  const refs = [...tileRefs.entries()];
  if (refs.length <= 1) {
    measuring = false;
    finishDrag(false);
    return;
  }

  void Promise.all([
    railContainerRef?.measure().catch(() => null),
    railScrollRef?.measure().catch(() => null),
    ...refs.map(async ([id, ref]) => {
      const m = await ref.measure().catch(() => null);
      return m && m.bounds.size.height > 0 ? { id, pageTop: m.pagePosition.y, height: m.bounds.size.height } : null;
    }),
  ]).then(([containerBox, viewBox, ...measured]) => {
    if (mine !== dragGen) return;
    measuring = false;
    const early = earlyRelease;
    earlyRelease = null;

    if (!early) {
      const active = untracked(rowDrag);
      if (active?.list !== spec.list || active.id !== spec.id) return;
    }

    if (containerBox) {
      knownRailWidth = containerBox.bounds.size.width;
      railBox = {
        left: containerBox.pagePosition.x,
        right: containerBox.pagePosition.x + containerBox.bounds.size.width,
        top: containerBox.pagePosition.y,
        bottom: containerBox.pagePosition.y + containerBox.bounds.size.height,
      };
    }

    if (early?.handoff) return;

    const viewportTop = viewBox ? viewBox.pagePosition.y : 0;
    const viewportHeight = viewBox ? viewBox.bounds.size.height : 0;
    scrollViewport = viewBox
      ? { top: viewBox.pagePosition.y, bottom: viewBox.pagePosition.y + viewBox.bounds.size.height, height: viewBox.bounds.size.height }
      : null;
    dragStartScrollY = railScrollY;

    const frames: RailFrame[] = measured
      .filter((m): m is { id: string; pageTop: number; height: number } => m !== null)
      .map((m) => ({ id: m.id, top: m.pageTop - viewportTop + dragStartScrollY, height: m.height }))
      .sort((a, b) => a.top - b.top);

    const fromIndex = frames.findIndex((f) => f.id === spec.id);
    if (fromIndex < 0 || frames.length <= 1) {
      if (!early) finishDrag(false);
      return;
    }

    const last = frames[frames.length - 1];
    dragScrollMax = viewportHeight > 0 ? Math.max(0, last.top + last.height + 16 - viewportHeight) : 0;
    const dragFrame = frames[fromIndex];
    dragStartPointerY = Number.isFinite(pressDown.y)
      ? pressDown.y
      : Number.isFinite(lastPointerY)
        ? lastPointerY
        : dragFrame.top - dragStartScrollY + viewportTop + dragFrame.height / 2;

    dragDropTop = null;
    batch(() => {
      railFrames.set(frames);
      railShifts.set({});
      railDrag.set({ id: spec.id, fromIndex, targetIndex: fromIndex });
    });

    if (pointerEscapedRail(lastPointerX, lastPointerY)) {
      if (early) end(false, false);
      else finishDrag(false);
      return;
    }

    syncDragPosition();
    updateDragTarget();
    startEdgeScroll();

    if (early) end(early.commit, early.handoff);
  });
}

function move(x: number, y: number) {
  const prevY = lastPointerY;
  if (Number.isFinite(x)) lastPointerX = x;
  if (Number.isFinite(y)) {
    if (Number.isFinite(prevY)) {
      const dy = y - prevY;
      if (dy < -0.5) dragDirection = -1;
      else if (dy > 0.5) dragDirection = 1;
    }
    lastPointerY = y;
  }
  markPressTravel(lastPointerX, lastPointerY);
  if (measuring || !untracked(railDrag)) return;
  if (pointerEscapedRail(lastPointerX, lastPointerY)) {
    finishDrag(false);
    return;
  }
  syncDragPosition();
  updateDragTarget();
  startEdgeScroll();
}

function finishRailLift(tile: RailTileAnim, delta: number, gen: number) {
  const liftDone = railLiftSpring(tile, 0);
  if (reduceMotion()) {
    resetTileDragAndLift(tile);
    if (gen === settleGen) {
      railSettlingLift.set(null);
      clearWatchdogIfIdle();
    }
    return;
  }
  armSettleWatchdog(gen);
  void Promise.all([tile.dragY.spring(delta, DROP_SPRING), liftDone]).then(() => {
    if (gen !== settleGen) return;
    tile.dragY.setOffset(0);
    tile.dragY.set(0);
    tile.dragYOffset = 0;
    tile.dragYValue = 0;
    railSettlingLift.set(null);
    clearWatchdogIfIdle();
  });
}

function end(commit: boolean, handoff: boolean) {
  clearTimeout(pressTimer);
  pressTimer = setTimeout(() => {
    pressTaken = false;
  }, 0);
  pressDown = { x: Number.NaN, y: Number.NaN };
  stopEdgeScroll();

  if (measuring) {
    earlyRelease = { commit, handoff };
    return;
  }

  dragGen++;
  const drag = untracked(railDrag);
  const frames = untracked(railFrames);
  const shifts = untracked(railShifts);
  const targetTop = dragDropTop;
  dragDropTop = null;
  dragStartPointerY = Number.NaN;
  dragScrollMax = 0;
  dragDirection = 0;

  for (const tile of tileAnims.values()) tile.resetPan();

  if (!drag) {
    settleGen++;
    batch(() => {
      railFrames.set([]);
      railShifts.set({});
    });
    forceIdleSettle();
    return;
  }

  const gen = ++settleGen;
  clearSettleWatchdog();
  const dragged = tileAnims.get(drag.id);
  const draggedFrame = frames.find((f) => f.id === drag.id);

  // Handoff to split drag: drop reorder state immediately and let siblings glide home.
  if (handoff) {
    const homeTargets: Record<string, number> = {};
    for (const f of frames) if (f.id !== drag.id) homeTargets[f.id] = 0;
    batch(() => {
      railSettlingLift.set(null);
      railSettleState.set(frames.some((f) => f.id !== drag.id) ? { targets: homeTargets } : null);
      railFrames.set([]);
      railShifts.set({});
      railDrag.set(null);
    });
    if (dragged) resetTileDragAndLift(dragged);
    settleSiblingsHome(frames, drag.id, gen);
    return;
  }

  const moved = commit && drag.targetIndex !== drag.fromIndex && targetTop !== null && draggedFrame !== undefined;

  if (moved && dragged && draggedFrame) {
    const delta = targetTop - draggedFrame.top;
    if (reduceMotion()) {
      batch(() => {
        railFrames.set([]);
        railShifts.set({});
        commitRailOrder(drag.id, drag.targetIndex);
        railDrag.set(null);
      });
      forceIdleSettle();
      return;
    }

    const rebased = new Map<string, RailTileAnim>();
    for (const f of frames) {
      const tile = tileAnims.get(f.id);
      if (!tile) continue;
      rebased.set(f.id, tile);
      if (f.id === drag.id) {
        tile.dragYOffset = -delta;
        tile.dragY.setOffset(-delta);
      } else {
        const shiftOffset = -(shifts[f.id] ?? 0);
        tile.shiftOffset = shiftOffset;
        tile.shift.setOffset(shiftOffset);
      }
    }

    const settle = { targets: { ...shifts } };
    batch(() => {
      railSettlingLift.set({ id: drag.id, gen });
      railSettleState.set(settle);
      railFrames.set([]);
      railShifts.set({});
      commitRailOrder(drag.id, drag.targetIndex);
      railDrag.set(null);
    });

    const currentDragged = tileAnims.get(drag.id);
    if (currentDragged === dragged) {
      finishRailLift(dragged, delta, gen);
    } else {
      railSettlingLift.set(null);
      if (currentDragged) hardResetTile(currentDragged);
      hardResetTile(dragged);
    }

    let targetsChanged = false;
    const jobs: Promise<unknown>[] = [];
    for (const f of frames) {
      if (f.id === drag.id) continue;
      const tile = tileAnims.get(f.id);
      if (!tile) continue;
      if (tile !== rebased.get(f.id)) {
        hardResetTile(tile);
        if (settle.targets[f.id] !== 0) {
          settle.targets[f.id] = 0;
          targetsChanged = true;
        }
        continue;
      }
      jobs.push(
        railShiftSpring(tile, shifts[f.id] ?? 0).then(() => {
          if (gen !== settleGen) return;
          tile.shift.setOffset(0);
          tile.shift.set(0);
          tile.shiftOffset = 0;
          tile.shiftTarget = 0;
          tile.shiftRun = Promise.resolve({ finished: true });
        }),
      );
    }

    if (jobs.length) {
      armSettleWatchdog(gen);
      if (targetsChanged && untracked(railSettleState) === settle) {
        railSettleState.set({ targets: { ...settle.targets } });
      }
      void Promise.all(jobs).then(() => {
        if (gen !== settleGen) return;
        railSettleState.set(null);
        clearWatchdogIfIdle();
      });
    } else {
      railSettleState.set(null);
      clearWatchdogIfIdle();
    }
    return;
  }

  // Cancelled or dropped back into its original slot: every tile springs home.
  const homeTargets: Record<string, number> = {};
  for (const f of frames) if (f.id !== drag.id) homeTargets[f.id] = 0;
  batch(() => {
    railSettlingLift.set(dragged ? { id: drag.id, gen } : null);
    railSettleState.set(frames.some((f) => f.id !== drag.id) ? { targets: homeTargets } : null);
    railFrames.set([]);
    railShifts.set({});
    railDrag.set(null);
  });
  const currentDragged = tileAnims.get(drag.id);
  if (dragged && currentDragged === dragged) {
    finishRailLift(dragged, 0, gen);
  } else {
    railSettlingLift.set(null);
    if (currentDragged) hardResetTile(currentDragged);
    if (dragged) hardResetTile(dragged);
  }
  settleSiblingsHome(frames, drag.id, gen);
}

function settleSiblingsHome(frames: readonly RailFrame[], dragId: string, gen: number) {
  const jobs: Promise<unknown>[] = [];
  for (const f of frames) {
    if (f.id === dragId) continue;
    const tile = tileAnims.get(f.id);
    if (!tile) continue;
    jobs.push(
      railShiftSpring(tile, 0).then(() => {
        if (gen !== settleGen) return;
        tile.shift.setOffset(0);
        tile.shift.set(0);
        tile.shiftOffset = 0;
        tile.shiftTarget = 0;
        tile.shiftRun = Promise.resolve({ finished: true });
      }),
    );
  }
  if (jobs.length) {
    if (!reduceMotion()) armSettleWatchdog(gen);
    void Promise.all(jobs).then(() => {
      if (gen !== settleGen) return;
      railSettleState.set(null);
      clearWatchdogIfIdle();
    });
  } else {
    railSettleState.set(null);
    clearWatchdogIfIdle();
  }
}

/** Hard-clears all rail drag state (unmount / sidebar hidden / tests). */
export function resetRailDrag() {
  dragGen++;
  settleGen++;
  measuring = false;
  earlyRelease = null;
  clearTimeout(pressTimer);
  pressTaken = false;
  pressDown = { x: Number.NaN, y: Number.NaN };
  dragStartPointerY = Number.NaN;
  dragDropTop = null;
  dragScrollMax = 0;
  dragDirection = 0;
  stopEdgeScroll();
  batch(() => {
    railDrag.set(null);
    railFrames.set([]);
    railShifts.set({});
  });
  forceIdleSettle();
}

/** Test-only snapshot of the rail drag state machine. */
export function _railDragDebug() {
  return {
    drag: railDrag(),
    frames: railFrames(),
    shifts: railShifts(),
    settle: railSettleState(),
    settlingLift: railSettlingLift(),
    measuring,
    pressTaken,
    railBox,
    scrollViewport,
    scrollY: railScrollY,
    tileIds: [...tileAnims.keys()],
  };
}

registerZoneDrag(RAIL_DRAG_LIST, { begin, move, end, canHandoffToSplit });
