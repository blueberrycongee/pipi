import {
  batch,
  cleanup,
  createAnimatedValue,
  effect,
  platform,
  reduceMotion,
  signal,
  untracked,
  View,
} from "nsh";
import type { AnimatedValue, ContextMenuEvent, GestureResponderEvent, JSX, MouseEvent, ScrollRef, ViewRef } from "nsh";
import { Haptics, isAvailable as hapticsAvailable } from "nsh/mobile";
import { compactLayout } from "../lib/layout";
import { endSplitDrag, isPointInWorkspace, moveSplitDrag, splitDrag, startSplitDrag, type SplitTarget } from "../store/split";
import { traceMotion } from "../ui/motion-trace";
import { registerTooltipSuppressor } from "../ui/Tip";

/**
 * The pointer rests while rows slide under it — a draft row opening or closing
 * shifts every row below as a session changes. A hover is the pointer's doing,
 * not the list's: until it moves again, the rows passing under it stay quiet
 * instead of lighting up one after the other (and one of them for good, beside
 * the row just opened).
 */
export const pointerResting = signal(false);
/** A row's wrapper: `group` carries its hover looks, which a resting pointer does not earn. */
export const hoverGroup = () => (pointerResting() ? "relative" : "group relative");

// ── Drag to reorder ─────────────────────────────────────────────────────────
//
// The sidebar's row lists accept a drag: 工作区's project rows (`"workspaces"`),
// each folder's sessions (`"ws:<cwd>"`), 最近's roots (`"recents"`), 文档's notes
// (`"docs"`), and the personal agents (`"personas"`). They share one scroll view.
//
// A drag lifts the row under the pointer: it grows a little, throws a shadow and
// rises above the list while the rows it passes flow to the slots it would
// leave them in. Every row owns its slot offset as a native spring, retargeted
// from wherever it is, so a reorder mid-flow bends into the next slot instead of
// restarting; the lifted row follows the pointer with no spring at all (a
// transform set on each move). Release commits the order at once and rebases
// each row's offset by the slot the commit gives it, so the commit itself
// cannot jump; the springs then land on the new layout (see `finishDrag`).
//
// Two input paths run the same machinery: a mouse press that travels past
// `DRAG_ARM_DISTANCE`, or rests past `DRAG_HOLD_MS`, lifts the row (the
// sidebar's container sees moves over every row), and a touch drag is claimed
// sideways-first by the row's pan recognizer (`panActivation`), so a plain
// vertical swipe stays the scroll view's.

/** Payload carried when dragging a sidebar row horizontally into the workspace to split. */
export type SplitDragInfo = { target: SplitTarget; title: string; agentId?: string };
/** Which list a draggable row belongs to and the id its order is kept under. */
export type DragSpec = { list: string; id: string; split?: SplitDragInfo };

/** The sidebar owns what each list holds and where a committed drop is written; the motion engine owns everything in between. */
type SidebarDragDelegate = {
  orderedIds: (list: string) => string[];
  writeOrder: (list: string, moved: string, ordered: string[]) => void;
  /** Logical content-coordinate frames of every row in a virtualized list, including rows not currently mounted. */
  framesForList?: (list: string) => DragFrame[];
};
let dragDelegate: SidebarDragDelegate | undefined;

export function configureSidebarDrag(delegate: SidebarDragDelegate) {
  dragDelegate = delegate;
}

function orderedIds(list: string): string[] {
  return dragDelegate?.orderedIds(list) ?? [];
}

function writeOrder(list: string, moved: string, ordered: string[]) {
  dragDelegate?.writeOrder(list, moved, ordered);
}

function framesForList(list: string): DragFrame[] | undefined {
  return dragDelegate?.framesForList?.(list);
}

/** Points of travel before a held row becomes a drag. */
const DRAG_ARM_DISTANCE = 6;
/** How long a press stays still before it lifts the row (a mouse, or a touch that does not scroll). */
const DRAG_HOLD_MS = 150;
/** Sideways travel that lets a row claim a touch drag from the scroll view around it. */
const DRAG_CLAIM_X = 12;
/** How far past the dragged list's viewport a drag may wander before it is called off. */
const DRAG_ESCAPE_MARGIN = 96;
/** How near the scroll viewport's edge a dragged row starts to scroll it, and how fast at the edge. */
const DRAG_EDGE = 40;
const DRAG_EDGE_SPEED = 200;

/**
 * The lift and the drop, and the flow of the other rows. Written as React
 * Native's physical spring (mass 1): `damping = ratio × 2√(stiffness)` — the
 * brief's `{ stiffness: 300, damping: 0.7 }`, `{ 280, 0.75 }`, `{ 350, 0.8 }`.
 */
const LIFT_SPRING = { stiffness: 300, damping: 24, mass: 1 } as const;
const FLOW_SPRING = { stiffness: 280, damping: 25, mass: 1 } as const;
const DROP_SPRING = { stiffness: 350, damping: 30, mass: 1 } as const;

/** A row's place in the dragged list: scroll-content coordinates for a scrolling list, page coordinates for a fixed one. */
type DragFrame = { id: string; top: number; height: number; trailing?: number };

/** The drag in flight and where its drop would land (`before` a row's id; `null` = past the last). */
export const rowDrag = signal<DragSpec | null>(null);
registerTooltipSuppressor(() => pointerResting() || rowDrag() !== null);
const dropTarget = signal<{ list: string; before: string | null } | null>(null);
/** The rows measured when the drag lifted, and the slot offset each row takes for the current target. */
const dragFrames = signal<DragFrame[]>([]);
const dragShifts = signal<Record<string, number>>({});
/** Targets kept through a drop's settle: the offsets are rebased on the commit, these finish the springs. */
const settleState = signal<{ list: string; targets: Record<string, number> } | null>(null);
/** The lifted row currently flying home after release; cleared on land, cancel, or a new drag. */
const settlingLift = signal<{ list: string; id: string; gen: number } | null>(null);
/** Fail-safe watchdog so a dropped native spring callback can never strand a row lifted or shifted. */
const SETTLE_WATCHDOG_MS = 1200;
let settleWatchdog: ReturnType<typeof setTimeout> | undefined;
/** The content top the lifted row takes if released now (`null`: the order would not change). */
let dragDropTop: number | null = null;
/** The insertion the current drag target holds (`dragTargetSet` says there is one). */
let dragTargetSet = false;
let dragTargetBefore: string | null = null;
/** A drop's settle; a newer drag supersedes the callbacks of an older one. */
let settleGeneration = 0;

/**
 * A list that runs its own drag. The engine still owns the press — the hold, the
 * arming distance, Escape, the release and the handoff to a split — and tells
 * the zone where the pointer is; the zone owns what moves and where a drop
 * lands. The Super Agents' board is one: its grid is laid out in two dimensions
 * and a drag crosses between it and the list under it.
 */
export type ZoneDrag = {
  begin: (spec: DragSpec, x: number, y: number) => void;
  move: (x: number, y: number) => void;
  scrollBy?: (deltaY: number) => void;
  /** `handoff`: the drag went on as a split drag, so nothing is left to land. */
  end: (commit: boolean, handoff: boolean) => void;
  /** Optional guard before handing off a zone drag to workspace split preview. */
  canHandoffToSplit?: (x: number, y: number) => boolean;
};
const zoneDrags = new Map<string, ZoneDrag>();
let activeZone: ZoneDrag | null = null;
let zoneHandoff = false;

function canHandoffZoneSplit(list: string, x: number, y: number): boolean {
  const check = zoneDrags.get(list)?.canHandoffToSplit;
  return !check || check(x, y);
}

export function registerZoneDrag(list: string, zone: ZoneDrag | null) {
  if (zone) zoneDrags.set(list, zone);
  else zoneDrags.delete(list);
}

/** A left-button press on a draggable row, not yet moved far enough (or held long enough) to lift it. */
let mouseArm: { spec: DragSpec; x: number; y: number } | null = null;
let holdTimer: ReturnType<typeof setTimeout> | undefined;
/** The drag's input path: the pointer that lifted it, or the row's pan after a touch claimed it. */
let dragVia: "pointer" | "pan" = "pointer";
/** The row or zone-touch handler that currently owns a held touch, so an unmount clears only its own hold. */
let touchOwner: object | null = null;
const isTouchHeld = () => touchOwner !== null;
/** Generation of in-flight `beginDrag` measure calls; cancelling invalidates pending measures immediately. */
let dragStartGen = 0;
let activeStartGen = 0;
const isDragStarting = () => activeStartGen !== 0;
/** The pointer (page Y), where it lifted, and the scroll offset it lifted at. */
let lastPointerX = Number.NaN;
let lastPointerY = Number.NaN;
let dragStartPointerY = Number.NaN;
let dragStartScrollY = 0;
/** The dragged list's viewport (page coordinates) and its box in the list's frame coordinates. */
let dragViewport: { top: number; bottom: number } | null = null;
let dragViewportTop = 0;
let dragViewportHeight = 0;
let dragListBounds: { top: number; bottom: number } | null = null;
/** The scroll's offset, and the furthest it needs to go for a scrolling list (content coordinates). */
let dragScrollY = 0;
let dragScrollMax = 0;

function resetDragGeometry() {
  dragViewport = null;
  dragViewportTop = 0;
  dragViewportHeight = 0;
  dragListBounds = null;
  dragStartPointerY = Number.NaN;
  dragStartScrollY = 0;
  dragScrollMax = 0;
}

function pointerEscapedViewport(y: number): boolean {
  return Boolean(
    dragViewport &&
    Number.isFinite(y) &&
    (y < dragViewport.top - DRAG_ESCAPE_MARGIN || y > dragViewport.bottom + DRAG_ESCAPE_MARGIN),
  );
}

/**
 * Each droppable list's rows (`list` → row `id` → mounted refs), for hit-testing a drag's pointer.
 * Stored as a set because `<List>` recycling can keep a hidden stale cell temporarily aliased
 * to a surviving row's index until the slot is rebound; a singleton map would overwrite and later
 * delete the visible cell's ref when the stale slot recycles.
 */
const dropRows = new Map<string, Map<string, Set<ViewRef>>>();
/** Each droppable list's container ref, and whether it lives outside the scroll view. */
const dropLists = new Map<string, ViewRef>();
const dropListFixed = new Map<string, boolean>();
/** The sidebar's one scroll view: the drag's edge scroll asks it. */
let sidebarScroll: ScrollRef | null = null;
/** Whether the active list moves with the scroll content or stands above it. */
let dragListFixed = false;
const activeDragScrollY = () => (dragListFixed ? 0 : dragScrollY);

export function registerSidebarDragScroll(ref: ScrollRef | null) {
  if (!ref) dragScrollY = 0;
  sidebarScroll = ref;
}

/** The scroll view moved under the drag: a scrolling list's follow and target move with it; a fixed list's do not. */
export function sidebarDragScrolled(offsetY: number) {
  const deltaY = offsetY - dragScrollY;
  dragScrollY = offsetY;
  if (activeZone) {
    if (deltaY) activeZone.scrollBy?.(deltaY);
  } else if (rowDrag() && !dragListFixed) {
    syncDragPosition();
    updateDragTarget(lastPointerY);
  }
}

/** One row's animated channels: its slot offset, the lifted row's follow, and its lift (grow, fade, plate). */
type RowAnim = {
  list: string;
  id: string;
  shift: AnimatedValue;
  dragY: AnimatedValue;
  lift: AnimatedValue;
  isLifted: () => boolean;
  isLive: () => boolean;
  isPanActive: () => boolean;
  resetPan: () => void;
  shiftTarget: number;
  shiftOffset: number;
  shiftRun: Promise<{ finished: boolean }>;
  dragYValue: number;
  dragYOffset: number;
  liftTarget: number;
  liftRun: Promise<{ finished: boolean }>;
};

/**
 * Mounted `DropRow` animation handles keyed by `(list, id)`. Stored as a set so a transient
 * duplicate mount (such as `<List>` leaving a hidden stale cell at a surviving row's index until
 * recycled) never overwrites or deletes the live visible cell's handle.
 */
const rowAnims = new Map<string, Set<RowAnim>>();
const animKey = (list: string, id: string) => `${list}\n${id}`;

function* allRowAnims(): IterableIterator<RowAnim> {
  for (const rows of rowAnims.values()) {
    for (const row of rows) yield row;
  }
}

function clearSettleWatchdog() {
  if (settleWatchdog !== undefined) clearTimeout(settleWatchdog);
  settleWatchdog = undefined;
}

function clearWatchdogIfIdle() {
  if (untracked(settleState) === null && untracked(settlingLift) === null) {
    clearSettleWatchdog();
  }
}

function armSettleWatchdog(gen: number) {
  clearSettleWatchdog();
  settleWatchdog = setTimeout(() => {
    settleWatchdog = undefined;
    if (gen !== settleGeneration || untracked(rowDrag)) return;
    forceIdleSettle();
  }, SETTLE_WATCHDOG_MS);
}

function springTo(value: AnimatedValue, to: number, spring: { stiffness: number; damping: number; mass: number }) {
  if (reduceMotion()) {
    value.set(to);
    return Promise.resolve({ finished: true });
  }
  return value.spring(to, spring);
}

function rowSpring(row: RowAnim, target: number) {
  if (row.shiftTarget === target) return row.shiftRun;
  row.shiftTarget = target;
  row.shiftRun = springTo(row.shift, target, FLOW_SPRING);
  return row.shiftRun;
}

function rowLift(row: RowAnim, target: number) {
  if (row.liftTarget === target) return row.liftRun;
  row.liftTarget = target;
  row.liftRun = springTo(row.lift, target, target ? LIFT_SPRING : DROP_SPRING);
  return row.liftRun;
}

/** Hard-resets a row's animated channels and pan state back to rest (zero shift, dragY, lift, and offsets). */
function hardResetRow(row: RowAnim) {
  void row.shift.stop();
  void row.dragY.stop();
  void row.lift.stop();
  row.shift.setOffset(0);
  row.shift.set(0);
  row.shiftOffset = 0;
  row.shiftTarget = 0;
  row.shiftRun = Promise.resolve({ finished: true });
  row.dragY.setOffset(0);
  row.dragY.set(0);
  row.dragYOffset = 0;
  row.dragYValue = 0;
  row.lift.set(0);
  row.liftTarget = 0;
  row.liftRun = Promise.resolve({ finished: true });
  row.resetPan();
}

/** Clears every pending settle signal and hard-lands all rows back to rest. */
function forceIdleSettle() {
  clearSettleWatchdog();
  batch(() => {
    settlingLift.set(null);
    settleState.set(null);
  });
  for (const row of allRowAnims()) hardResetRow(row);
}

function registerRowAnim(row: RowAnim) {
  const key = animKey(row.list, row.id);
  let rows = rowAnims.get(key);
  if (!rows) rowAnims.set(key, (rows = new Set()));
  rows.add(row);
}

function unregisterRowAnim(row: RowAnim) {
  const key = animKey(row.list, row.id);
  const rows = rowAnims.get(key);
  if (!rows) return;
  rows.delete(row);
  if (!rows.size) rowAnims.delete(key);
}

function registerDropRow(list: string, id: string, ref: ViewRef | null, expected?: ViewRef | null) {
  if (ref) {
    let rows = dropRows.get(list);
    if (!rows) dropRows.set(list, (rows = new Map()));
    let refs = rows.get(id);
    if (!refs) rows.set(id, (refs = new Set()));
    refs.add(ref);
    return;
  }
  const rows = dropRows.get(list);
  if (!rows) return;
  if (expected === undefined) {
    rows.delete(id);
  } else if (expected) {
    const refs = rows.get(id);
    if (refs) {
      refs.delete(expected);
      if (!refs.size) rows.delete(id);
    }
  }
  if (!rows.size) dropRows.delete(list);
}

export function registerDropList(list: string, ref: ViewRef | null, options?: { fixed?: boolean }) {
  if (ref) {
    dropLists.set(list, ref);
    dropListFixed.set(list, options?.fixed === true);
  } else {
    dropLists.delete(list);
    dropListFixed.delete(list);
  }
}

/** A press went down on a draggable row; a still press lifts it after `DRAG_HOLD_MS`. */
export function armMouseDrag(spec: DragSpec, y = Number.NaN, x = Number.NaN) {
  if (Number.isFinite(y)) lastPointerY = y;
  if (Number.isFinite(x)) lastPointerX = x;
  if (mouseArm && mouseArm.spec.list === spec.list && mouseArm.spec.id === spec.id) {
    if (!Number.isFinite(mouseArm.y) && Number.isFinite(y)) mouseArm.y = y;
    if (!Number.isFinite(mouseArm.x) && Number.isFinite(x)) mouseArm.x = x;
    return;
  }
  disarmMouseDrag();
  mouseArm = { spec, x, y };
  if (spec.list === "__split__") return;
  holdTimer = setTimeout(() => {
    holdTimer = undefined;
    const arm = mouseArm;
    if (!arm || rowDrag() || isDragStarting()) return;
    void beginDrag(arm.spec, "pointer");
  }, DRAG_HOLD_MS);
}

export function disarmMouseDrag() {
  if (holdTimer !== undefined) clearTimeout(holdTimer);
  holdTimer = undefined;
  mouseArm = null;
}

export function cancelSidebarDrag() {
  touchOwner = null;
  disarmMouseDrag();
  finishDrag(false);
}

/** A row is opening: its press is spoken for, so neither a touch nor an armed drag may finish it as a drop. */
export function clearRowDragPress() {
  touchOwner = null;
  disarmMouseDrag();
}

/**
 * Sidebar-to-split drag handoff is only valid when the desktop sidebar sits
 * beside the workspace. In `compactLayout()` (narrow desktop drawer or phone),
 * the drawer floats over the full-window workspace bounds, so every pointer
 * inside the drawer lies within `workspaceBounds`.
 */
function canSidebarHandoffToSplit(): boolean {
  return platform.desktop && !untracked(compactLayout);
}

/** True once the pointer has travelled past `DRAG_ARM_DISTANCE` from `(originX, originY)`. */
function exceededDragArmDistance(originX: number, originY: number, x: number, y: number): boolean {
  if (!Number.isFinite(originX) || !Number.isFinite(originY) || !Number.isFinite(x) || !Number.isFinite(y)) {
    return false;
  }
  return Math.max(Math.abs(x - originX), Math.abs(y - originY)) > DRAG_ARM_DISTANCE;
}

/** Hands an active or armed sidebar row drag off to the workspace's split drop overlay. */
function handoffSidebarToSplit(split: SplitDragInfo, x: number, y: number) {
  if (!canSidebarHandoffToSplit()) return;
  disarmMouseDrag();
  if (rowDrag()) {
    zoneHandoff = true;
    finishDrag(false);
    zoneHandoff = false;
  }
  startSplitDrag(
    {
      source: "sidebar",
      target: split.target,
      title: split.title,
      agentId: split.agentId,
      x,
      y,
    },
    () => pointerResting.set(false),
  );
}

/** Called from `Shell`'s window-level mouse move so dragging a sidebar row into the workspace hands off cleanly. */
export function notifySidebarPointerMove(x: number, y: number, pressed: boolean) {
  if (splitDrag()) return;
  if (!pressed) {
    // Any genuine pointer motion across the window ends the resting-pointer hold
    // so tooltips outside the sidebar (TopChrome, AgentUpdateCard, Composer) work
    // without first sweeping across the sidebar.
    if (pointerResting() && !rowDrag()) pointerResting.set(false);
    // A window-level mouse move with no button pressed proves the mouse is released,
    // even if a macOS pan gesture or touch-start was active during the drag.
    touchOwner = null;
    if (rowDrag()) finishDrag(true);
    else disarmMouseDrag();
    return;
  }
  const active = rowDrag();
  if (active) {
    if (canSidebarHandoffToSplit() && active.split && isPointInWorkspace(x, y) && canHandoffZoneSplit(active.list, x, y)) {
      handoffSidebarToSplit(active.split, x, y);
    } else if (activeZone) {
      lastPointerX = x;
      lastPointerY = y;
      activeZone.move(x, y);
    } else {
      lastPointerX = x;
      lastPointerY = y;
      if (pointerEscapedViewport(y)) {
        finishDrag(false);
        return;
      }
      syncDragPosition();
      updateDragTarget(y);
      startEdgeScroll();
    }
    return;
  }
  const arm = mouseArm;
  if (arm) {
    if (!Number.isFinite(arm.x)) arm.x = x;
    if (!Number.isFinite(arm.y)) arm.y = y;
    if (
      canSidebarHandoffToSplit() &&
      arm.spec.split &&
      exceededDragArmDistance(arm.x, arm.y, x, y) &&
      isPointInWorkspace(x, y) &&
      canHandoffZoneSplit(arm.spec.list, x, y)
    ) {
      handoffSidebarToSplit(arm.spec.split, x, y);
    }
  }
}

/** Called from `Shell`'s window-level mouse up so a sidebar drag released outside the sidebar never lingers. */
export function notifySidebarPointerUp() {
  if (splitDrag()) {
    disarmMouseDrag();
    return;
  }
  // A window-level mouse-up is a genuine button release (never a touch pan-steal press-up):
  // clear any stale touch hold and commit regardless of whether pan activated mid-drag.
  touchOwner = null;
  if (rowDrag()) finishDrag(true);
  else disarmMouseDrag();
}

/**
 * Calibrates logical content-coordinate frames against the rows that are currently
 * mounted and natively measured, so unmounted rows above/below the virtualized window
 * share the exact same native coordinate origin and monotonicity as mounted rows.
 */
function calibrateLogicalFrames(logicalFrames: DragFrame[], measuredById: Map<string, DragFrame>): DragFrame[] {
  const sorted = [...logicalFrames].sort((a, b) => a.top - b.top);
  const anchors: number[] = [];
  for (let i = 0; i < sorted.length; i++) {
    if (measuredById.has(sorted[i].id)) anchors.push(i);
  }
  if (!anchors.length) return sorted;

  const out: DragFrame[] = new Array(sorted.length);
  for (const idx of anchors) {
    const m = measuredById.get(sorted[idx].id)!;
    const orig = sorted[idx];
    out[idx] = orig.trailing !== undefined ? { ...m, trailing: orig.trailing } : m;
  }

  // Rows above the first mounted anchor keep their logical offsets relative to it.
  const firstA = anchors[0];
  const deltaBefore = out[firstA].top - sorted[firstA].top;
  for (let i = 0; i < firstA; i++) {
    const f = sorted[i];
    out[i] = { ...f, top: f.top + deltaBefore };
  }

  // Rows below the last mounted anchor keep their logical offsets relative to its bottom.
  const lastA = anchors[anchors.length - 1];
  const deltaAfter = out[lastA].top + out[lastA].height - (sorted[lastA].top + sorted[lastA].height);
  for (let i = lastA + 1; i < sorted.length; i++) {
    const f = sorted[i];
    out[i] = { ...f, top: f.top + deltaAfter };
  }

  // Any unmounted row between two mounted anchors maps proportionally between them.
  for (let k = 0; k + 1 < anchors.length; k++) {
    const prevA = anchors[k];
    const nextA = anchors[k + 1];
    if (nextA - prevA <= 1) continue;
    const logStart = sorted[prevA].top + sorted[prevA].height;
    const logEnd = sorted[nextA].top;
    const measStart = out[prevA].top + out[prevA].height;
    const measEnd = out[nextA].top;
    const logSpan = logEnd - logStart;
    const measSpan = Math.max(0, measEnd - measStart);
    const scale = logSpan > 0 ? measSpan / logSpan : 1;
    for (let i = prevA + 1; i < nextA; i++) {
      const f = sorted[i];
      out[i] = { ...f, top: measStart + (f.top - logStart) * scale };
    }
  }

  // Preserve monotonic non-decreasing tops even if a native measurement hiccuped.
  for (let i = 1; i < out.length; i++) {
    if (out[i].top < out[i - 1].top) {
      out[i] = { ...out[i], top: out[i - 1].top };
    }
  }
  return out;
}

/** Measures the list once and lifts the row; a release before the measure lands is dropped. */
async function beginDrag(spec: DragSpec, via: "pointer" | "pan") {
  if (rowDrag() || isDragStarting()) return;
  const zone = zoneDrags.get(spec.list);
  if (zone) {
    dragVia = via;
    const arm = mouseArm;
    disarmMouseDrag();
    settleGeneration++;
    forceIdleSettle();
    activeZone = zone;
    rowDrag.set(spec);
    pointerResting.set(true);
    if (hapticsAvailable) Haptics.impact("medium");
    zone.begin(spec, Number.isFinite(lastPointerX) ? lastPointerX : (arm?.x ?? Number.NaN), Number.isFinite(lastPointerY) ? lastPointerY : (arm?.y ?? Number.NaN));
    return;
  }
  const startGen = ++dragStartGen;
  activeStartGen = startGen;
  dragVia = via;
  const armY = mouseArm?.y ?? Number.NaN;
  disarmMouseDrag();
  clearSettleWatchdog();
  settleGeneration++;
  batch(() => {
    settlingLift.set(null);
    settleState.set(null);
    dragShifts.set({});
    dragFrames.set([]);
    dropTarget.set(null);
  });
  for (const row of allRowAnims()) hardResetRow(row);
  resetDragGeometry();
  dragTargetSet = false;
  dragTargetBefore = null;
  dragDropTop = null;
  rowDrag.set(spec);
  dragListFixed = dropListFixed.get(spec.list) === true;
  pointerResting.set(true);
  if (hapticsAvailable) Haptics.impact("medium");
  const rows = [...(dropRows.get(spec.list) ?? [])];
  const logicalFrames = framesForList(spec.list);
  const [listBox, viewBox, ...measured] = await Promise.all([
    dropLists.get(spec.list)?.measure().catch(() => null),
    sidebarScroll?.measure().catch(() => null),
    ...rows.map(async ([id, refs]) => {
      let fallback: { id: string; pageTop: number; height: number } | null = null;
      for (const ref of refs) {
        const m = await ref.measure().catch(() => null);
        if (!m) continue;
        const entry = { id, pageTop: m.pagePosition.y, height: m.bounds.size.height };
        if (entry.height > 0) return entry;
        fallback ??= entry;
      }
      return fallback;
    }),
  ]);
  if (activeStartGen === startGen) activeStartGen = 0;
  if (startGen !== dragStartGen) return;
  const d = rowDrag();
  if (d?.list !== spec.list || d.id !== spec.id) return;
  dragViewportTop = dragListFixed ? 0 : viewBox ? viewBox.pagePosition.y : 0;
  dragViewportHeight = dragListFixed ? (listBox?.bounds.size.height ?? 0) : viewBox ? viewBox.bounds.size.height : 0;
  dragViewport = dragListFixed
    ? listBox
      ? { top: listBox.pagePosition.y, bottom: listBox.pagePosition.y + listBox.bounds.size.height }
      : null
    : viewBox
      ? { top: viewBox.pagePosition.y, bottom: viewBox.pagePosition.y + viewBox.bounds.size.height }
      : null;
  dragStartScrollY = activeDragScrollY();
  let frame: { id: string; top: number; height: number } | undefined;
  let frames: DragFrame[];
  if (logicalFrames?.length) {
    // A virtualized sidebar knows every row's content-coordinate slot even
    // while most rows are unmounted. Calibrate that model with the rows that
    // are mounted right now — always including the pressed row — so type
    // scaling, native cell overhead and accumulated section gaps match the
    // platform layout without creating coordinate discontinuities at window edges.
    const measuredById = new Map(
      measured
        .filter((m): m is { id: string; pageTop: number; height: number } => m !== null && m.height > 0)
        .map((m) => [m.id, { id: m.id, top: m.pageTop - dragViewportTop + dragStartScrollY, height: m.height }]),
    );
    frames = calibrateLogicalFrames(logicalFrames, measuredById);
    frame = frames.find((f) => f.id === spec.id);
  } else {
    const measuredFrame = measured.find((m): m is { id: string; pageTop: number; height: number } => m !== null && m.id === spec.id);
    frames = measured
      .filter((m): m is { id: string; pageTop: number; height: number } => m !== null)
      .map((m) => ({ id: m.id, top: m.pageTop - dragViewportTop + dragStartScrollY, height: m.height }))
      .sort((a, b) => a.top - b.top);
    const found = frames.find((f) => f.id === spec.id);
    frame = found && measuredFrame ? { id: found.id, top: found.top, height: found.height } : undefined;
  }
  if (!frame || !frames.some((f) => f.id === spec.id)) {
    finishDrag(false);
    return;
  }
  dragFrames.set(frames);
  let minTop = frames[0].top;
  let maxBottom = frames[0].top + frames[0].height;
  for (let i = 1; i < frames.length; i++) {
    if (frames[i].top < minTop) minTop = frames[i].top;
    const bottom = frames[i].top + frames[i].height;
    if (bottom > maxBottom) maxBottom = bottom;
  }
  dragListBounds = logicalFrames?.length
    ? { top: minTop - DRAG_ARM_DISTANCE, bottom: maxBottom + DRAG_ARM_DISTANCE }
    : listBox
      ? {
          top: listBox.pagePosition.y - dragViewportTop + dragStartScrollY,
          bottom: listBox.pagePosition.y + listBox.bounds.size.height - dragViewportTop + dragStartScrollY,
        }
      : null;
  // Edge scrolling stops once the list's last row reaches the bottom: there is
  // nothing more of this list to reveal past it.
  dragScrollMax = dragListFixed ? 0 : Math.max(0, maxBottom + 24 - dragViewportHeight);
  dragStartPointerY = Number.isFinite(lastPointerY)
    ? lastPointerY
    : Number.isFinite(armY)
      ? armY
      : frame.top - dragStartScrollY + dragViewportTop + frame.height / 2;
  if (pointerEscapedViewport(lastPointerY)) {
    finishDrag(false);
    return;
  }
  syncDragPosition();
  updateDragTarget(dragStartPointerY);
  startEdgeScroll();
}

/** The lifted row follows the pointer: its own move plus the content scrolled under it. */
function syncDragPosition() {
  const d = rowDrag();
  if (!d || !Number.isFinite(lastPointerY) || !Number.isFinite(dragStartPointerY)) return;
  const rows = rowAnims.get(animKey(d.list, d.id));
  if (!rows?.size) return;
  const nextY = lastPointerY - dragStartPointerY + (activeDragScrollY() - dragStartScrollY);
  for (const row of rows) {
    row.dragYValue = nextY;
    row.dragY.set(nextY);
  }
}

/** Where `pageY` would drop the row: the midpoint of each measured row cuts it in two. */
function updateDragTarget(pageY: number) {
  const d = rowDrag();
  const frames = dragFrames();
  if (!d || !frames.length || !Number.isFinite(pageY)) return;
  const contentY = pageY - dragViewportTop + activeDragScrollY();
  const others = frames.filter((f) => f.id !== d.id);
  let insertion = others.length;
  for (let i = 0; i < others.length; i++) {
    if (contentY < others[i].top + others[i].height / 2) {
      insertion = i;
      break;
    }
  }
  const before = others[insertion]?.id ?? null;
  if (dragTargetSet && dragTargetBefore === before) return;
  const order = others.map((f) => f.id);
  order.splice(insertion, 0, d.id);
  const current = frames.map((f) => f.id);
  if (order.every((id, i) => id === current[i])) {
    dragTargetSet = false;
    dragTargetBefore = null;
    dragDropTop = null;
    dragShifts.set({});
    dropTarget.set(null);
    return;
  }
  // Lay the new order on the slots the list has now: small uniform spacing
  // (e.g. a workspace project's `pt-1` or persona gap) belongs to the slot
  // position, while larger inter-frame gaps come from nested non-draggable
  // rows (`recent-child:`, `workspace-child:`, expanded folder rows) that
  // travel WITH their parent item `frames[i].id`.
  const heightOf = new Map(frames.map((f) => [f.id, f.height]));
  const rawGaps: number[] = [];
  let minRowHeight = Number.POSITIVE_INFINITY;
  for (let i = 0; i < frames.length; i++) {
    if (frames[i].height > 0 && frames[i].height < minRowHeight) minRowHeight = frames[i].height;
    if (i + 1 < frames.length) {
      rawGaps.push(Math.max(0, frames[i + 1].top - (frames[i].top + frames[i].height)));
    }
  }
  const slotGapThreshold = Number.isFinite(minRowHeight) ? minRowHeight * 0.5 : 14;
  let slotGap = Number.POSITIVE_INFINITY;
  for (const g of rawGaps) {
    if (g < slotGapThreshold && g < slotGap) slotGap = g;
  }
  if (!Number.isFinite(slotGap)) slotGap = 0;
  const trailingOf = new Map<string, number>();
  for (let i = 0; i < frames.length; i++) {
    const explicit = frames[i].trailing;
    if (explicit !== undefined) trailingOf.set(frames[i].id, Math.max(0, explicit));
    else if (i < rawGaps.length) trailingOf.set(frames[i].id, Math.max(0, rawGaps[i] - slotGap));
    else trailingOf.set(frames[i].id, 0);
  }
  const tops = new Map<string, number>();
  let top = frames[0].top;
  for (let p = 0; p < order.length; p++) {
    const id = order[p];
    tops.set(id, top);
    const rowH = heightOf.get(id) ?? frames[p].height;
    const trail = trailingOf.get(id) ?? 0;
    top += rowH + trail + (p + 1 < order.length ? slotGap : 0);
  }
  dragTargetSet = true;
  dragTargetBefore = before;
  dragDropTop = tops.get(d.id) ?? null;
  const shifts: Record<string, number> = {};
  for (const f of others) shifts[f.id] = (tops.get(f.id) ?? f.top) - f.top;
  dragShifts.set(shifts);
  dropTarget.set({ list: d.list, before });
}

/**
 * Ends the drag: a committed drop applies the order the drag target last held.
 * Every row is rebased by the slot the commit gives it before the order lands,
 * so the natural layout jumps under offsets that cancel it; the springs finish
 * toward the targets the drag had them at, then fold the offsets away in place.
 */
export function finishDrag(commit: boolean) {
  const d = untracked(rowDrag);
  const target = untracked(dropTarget);
  const frames = untracked(dragFrames);
  const shifts = untracked(dragShifts);
  const targetTop = dragDropTop;
  // Invalidate any in-flight `beginDrag` measure and clear lingering touch/pan holds.
  activeStartGen = 0;
  dragStartGen++;
  touchOwner = null;
  for (const row of allRowAnims()) row.resetPan();
  stopEdgeScroll();
  dragListFixed = false;
  resetDragGeometry();
  if (activeZone) {
    const zone = activeZone;
    activeZone = null;
    disarmMouseDrag();
    batch(() => {
      zone.end(commit, zoneHandoff);
      rowDrag.set(null);
    });
    return;
  }
  if (!d) {
    settleGeneration++;
    batch(() => {
      dragFrames.set([]);
      dragShifts.set({});
      dragTargetSet = false;
      dragTargetBefore = null;
      dragDropTop = null;
      dropTarget.set(null);
    });
    forceIdleSettle();
    disarmMouseDrag();
    return;
  }
  const gen = ++settleGeneration;
  clearSettleWatchdog();
  let ids: string[] | null = null;
  let delta = 0;
  const draggedRows = [...(rowAnims.get(animKey(d.list, d.id)) ?? [])];
  const draggedFrame = frames.find((f) => f.id === d.id);
  if (commit && target?.list === d.list && targetTop !== null && draggedRows.length > 0 && draggedFrame) {
    const others = frames.filter((f) => f.id !== d.id).map((f) => f.id);
    const at = target.before === null ? others.length : others.indexOf(target.before);
    if (at >= 0) {
      ids = [...others];
      ids.splice(at, 0, d.id);
      delta = targetTop - draggedFrame.top;
      const current = orderedIds(d.list);
      if (ids.length === current.length && ids.every((id, i) => id === current[i])) ids = null;
    }
  }
  if (ids && draggedRows.length > 0) {
    const rebased = new Set<RowAnim>();
    for (const f of frames) {
      const rows = rowAnims.get(animKey(d.list, f.id));
      if (!rows) continue;
      for (const row of rows) {
        rebased.add(row);
        if (f.id === d.id) {
          row.dragYOffset = -delta;
          row.dragY.setOffset(-delta);
        } else {
          const shiftOffset = -(shifts[f.id] ?? 0);
          row.shiftOffset = shiftOffset;
          row.shift.setOffset(shiftOffset);
        }
      }
    }
    const settle = { list: d.list, targets: { ...shifts } };
    batch(() => {
      settlingLift.set({ list: d.list, id: d.id, gen });
      settleState.set(settle);
      dragFrames.set([]);
      dragShifts.set({});
      dragTargetSet = false;
      dragTargetBefore = null;
      dragDropTop = null;
      dropTarget.set(null);
      writeOrder(d.list, d.id, ids!);
      rowDrag.set(null);
    });
    const currentDragged = rowAnims.get(animKey(d.list, d.id));
    const survivingDragged: RowAnim[] = [];
    if (currentDragged) {
      for (const row of currentDragged) {
        if (rebased.has(row)) survivingDragged.push(row);
        else hardResetRow(row);
      }
    }
    for (const row of draggedRows) {
      if (!currentDragged?.has(row)) hardResetRow(row);
    }
    if (survivingDragged.length > 0) {
      finishLift(survivingDragged, delta, gen);
    } else {
      settlingLift.set(null);
    }
    let targetsChanged = false;
    const jobs: Promise<unknown>[] = [];
    for (const f of frames) {
      if (f.id === d.id) continue;
      const rows = rowAnims.get(animKey(d.list, f.id));
      if (!rows?.size) continue;
      let anyRebased = false;
      for (const row of rows) {
        if (!rebased.has(row)) {
          // The row remounted during `writeOrder()`, losing its `setOffset` rebase:
          // keep it parked at its new natural slot instead of springing onto a neighbor.
          hardResetRow(row);
          continue;
        }
        anyRebased = true;
        jobs.push(
          rowSpring(row, shifts[f.id] ?? 0).then(() => {
            if (gen !== settleGeneration) return;
            row.shift.setOffset(0);
            row.shift.set(0);
            row.shiftOffset = 0;
            row.shiftTarget = 0;
            row.shiftRun = Promise.resolve({ finished: true });
          }),
        );
      }
      if (!anyRebased && settle.targets[f.id] !== 0) {
        settle.targets[f.id] = 0;
        targetsChanged = true;
      }
    }
    if (jobs.length) {
      if (!reduceMotion()) armSettleWatchdog(gen);
      if (targetsChanged && untracked(settleState) === settle) {
        settleState.set({ list: settle.list, targets: { ...settle.targets } });
      }
      void Promise.all(jobs).then(() => {
        if (gen !== settleGeneration) return;
        settleState.set(null);
        clearWatchdogIfIdle();
      });
    } else {
      settleState.set(null);
      clearWatchdogIfIdle();
    }
    return;
  }
  // A cancelled drag, or a drop that changes nothing: every row flows home.
  const homeTargets: Record<string, number> = {};
  for (const f of frames) if (f.id !== d.id) homeTargets[f.id] = 0;
  batch(() => {
    settlingLift.set(draggedRows.length > 0 ? { list: d.list, id: d.id, gen } : null);
    settleState.set(frames.some((f) => f.id !== d.id) ? { list: d.list, targets: homeTargets } : null);
    dragFrames.set([]);
    dragShifts.set({});
    dragTargetSet = false;
    dragTargetBefore = null;
    dragDropTop = null;
    dropTarget.set(null);
    rowDrag.set(null);
  });
  const draggedSet = new Set(draggedRows);
  const currentDragged = rowAnims.get(animKey(d.list, d.id));
  const survivingDragged: RowAnim[] = [];
  if (currentDragged) {
    for (const row of currentDragged) {
      if (draggedSet.has(row)) survivingDragged.push(row);
      else hardResetRow(row);
    }
  }
  for (const row of draggedRows) {
    if (!currentDragged?.has(row)) hardResetRow(row);
  }
  if (survivingDragged.length > 0) {
    finishLift(survivingDragged, 0, gen);
  } else {
    settlingLift.set(null);
  }
  const homeJobs: Promise<unknown>[] = [];
  for (const f of frames) {
    if (f.id === d.id) continue;
    const rows = rowAnims.get(animKey(d.list, f.id));
    if (!rows) continue;
    for (const row of rows) {
      homeJobs.push(
        rowSpring(row, 0).then(() => {
          if (gen !== settleGeneration) return;
          row.shift.setOffset(0);
          row.shift.set(0);
          row.shiftOffset = 0;
          row.shiftTarget = 0;
          row.shiftRun = Promise.resolve({ finished: true });
        }),
      );
    }
  }
  if (homeJobs.length) {
    if (!reduceMotion()) armSettleWatchdog(gen);
    void Promise.all(homeJobs).then(() => {
      if (gen !== settleGeneration) return;
      settleState.set(null);
      clearWatchdogIfIdle();
    });
  } else {
    settleState.set(null);
    clearWatchdogIfIdle();
  }
}

/** Lands the lifted row: the drop's spring and the lift's fade, then its offsets fold away in place. */
function finishLift(rows: RowAnim[], delta: number, gen: number) {
  const liftDone = Promise.all(rows.map((row) => rowLift(row, 0)));
  if (reduceMotion()) {
    for (const row of rows) {
      row.dragY.setOffset(0);
      row.dragY.set(0);
      row.dragYOffset = 0;
      row.dragYValue = 0;
      row.lift.set(0);
      row.liftTarget = 0;
      row.liftRun = Promise.resolve({ finished: true });
    }
    if (gen === settleGeneration) {
      settlingLift.set(null);
      clearWatchdogIfIdle();
    }
    return;
  }
  armSettleWatchdog(gen);
  void Promise.all([...rows.map((row) => row.dragY.spring(delta, DROP_SPRING)), liftDone]).then(() => {
    if (gen !== settleGeneration) return;
    for (const row of rows) {
      row.dragY.setOffset(0);
      row.dragY.set(0);
      row.dragYOffset = 0;
      row.dragYValue = 0;
    }
    settlingLift.set(null);
    clearWatchdogIfIdle();
  });
}

/** A mouse release anywhere in the sidebar ends a pointer drag (or disarms one that never lifted). */
export function endMouseDrag() {
  // A touch's press-up is the pan telling the row it took the gesture, not the finger letting go.
  if (isTouchHeld()) return;
  if (rowDrag()) finishDrag(true);
  else disarmMouseDrag();
}

/** A mouse move over the sidebar tree: arms a held row past the threshold, then tracks the drop. */
export function sidebarDragMove(e: MouseEvent) {
  lastPointerX = e.pagePosition.x;
  lastPointerY = e.pagePosition.y;
  if (splitDrag()) return;
  if (e.pressedButton === "left") {
    const arm = mouseArm;
    if (!rowDrag() && arm) {
      if (!Number.isFinite(arm.x)) arm.x = e.pagePosition.x;
      if (!Number.isFinite(arm.y)) arm.y = e.pagePosition.y;
      if (
        canSidebarHandoffToSplit() &&
        arm.spec.split &&
        exceededDragArmDistance(arm.x, arm.y, e.pagePosition.x, e.pagePosition.y) &&
        isPointInWorkspace(e.pagePosition.x, e.pagePosition.y) &&
        canHandoffZoneSplit(arm.spec.list, e.pagePosition.x, e.pagePosition.y)
      ) {
        handoffSidebarToSplit(arm.spec.split, e.pagePosition.x, e.pagePosition.y);
        return;
      }
      if (arm.spec.list !== "__split__") {
        // A zone's rows may sit side by side: sideways travel lifts one as well.
        const sideways = zoneDrags.has(arm.spec.list) ? Math.abs(e.pagePosition.x - arm.x) : 0;
        if (Math.max(sideways, Math.abs(e.pagePosition.y - arm.y)) > DRAG_ARM_DISTANCE) void beginDrag(arm.spec, "pointer");
      }
    }
    const active = rowDrag();
    if (active) {
      if (
        canSidebarHandoffToSplit() &&
        active.split &&
        isPointInWorkspace(e.pagePosition.x, e.pagePosition.y) &&
        canHandoffZoneSplit(active.list, e.pagePosition.x, e.pagePosition.y)
      ) {
        handoffSidebarToSplit(active.split, e.pagePosition.x, e.pagePosition.y);
        return;
      }
      if (activeZone) {
        activeZone.move(e.pagePosition.x, e.pagePosition.y);
        return;
      }
      if (pointerEscapedViewport(lastPointerY)) {
        finishDrag(false);
        return;
      }
      syncDragPosition();
      updateDragTarget(lastPointerY);
      startEdgeScroll();
    }
  } else if (e.pressedButton === null) {
    // The button let go where no release was heard (a drag released off window).
    touchOwner = null;
    if (rowDrag()) finishDrag(true);
    else disarmMouseDrag();
  }
}

/** Starts a registered zone drag from a native `onPanStart` callback. */
export function startZonePanDrag(spec: DragSpec) {
  if (splitDrag() || spec.list === "__split__") return;
  const active = rowDrag();
  if (active) {
    if (active.list === spec.list && active.id === spec.id) dragVia = "pan";
    return;
  }
  void beginDrag(spec, "pan");
}

/**
 * The touches a zone's row or tile is dragged by: where a drag is heard as
 * touches rather than mouse moves, they arm it, carry it, hand it to the
 * workspace's split and end it, as `sidebarDragMove` and the release do.
 */
export function zoneDragTouches(spec: () => DragSpec, options?: { isPanActive?: () => boolean }) {
  const owner = {};
  let touchStartX = Number.NaN;
  let touchStartY = Number.NaN;
  cleanup(() => {
    if (touchOwner === owner) touchOwner = null;
    touchStartX = Number.NaN;
    touchStartY = Number.NaN;
  });
  const mine = () => {
    const active = rowDrag();
    const own = spec();
    return active?.list === own.list && active.id === own.id;
  };
  const end = (commit: boolean) => {
    if (touchOwner === owner) touchOwner = null;
    touchStartX = Number.NaN;
    touchStartY = Number.NaN;
    if (options?.isPanActive?.()) return;
    if (splitDrag()) endSplitDrag(commit);
    else if (mine()) finishDrag(commit);
    else if (!rowDrag()) disarmMouseDrag();
  };
  return {
    onTouchStart: (e: GestureResponderEvent) => {
      touchOwner = owner;
      touchStartX = e.pageX;
      touchStartY = e.pageY;
      lastPointerX = e.pageX;
      lastPointerY = e.pageY;
    },
    onTouchMove: (e: GestureResponderEvent) => {
      lastPointerX = e.pageX;
      lastPointerY = e.pageY;
      if (splitDrag()) {
        moveSplitDrag(e.pageX, e.pageY);
        return;
      }
      const own = spec();
      if (!Number.isFinite(touchStartX)) touchStartX = e.pageX;
      if (!Number.isFinite(touchStartY)) touchStartY = e.pageY;
      const dragged = mine() || exceededDragArmDistance(touchStartX, touchStartY, e.pageX, e.pageY);
      if (canSidebarHandoffToSplit() && dragged && own.split && isPointInWorkspace(e.pageX, e.pageY) && canHandoffZoneSplit(own.list, e.pageX, e.pageY)) {
        handoffSidebarToSplit(own.split, e.pageX, e.pageY);
        return;
      }
      const arm = mouseArm;
      if (!rowDrag() && !isDragStarting() && arm && arm.spec.list !== "__split__" && arm.spec.list === own.list && arm.spec.id === own.id) {
        if (!Number.isFinite(arm.x)) arm.x = e.pageX;
        if (!Number.isFinite(arm.y)) arm.y = e.pageY;
        if (Math.max(Math.abs(e.pageX - arm.x), Math.abs(e.pageY - arm.y)) > DRAG_ARM_DISTANCE) void beginDrag(arm.spec, "pointer");
      }
      if (mine()) activeZone?.move(e.pageX, e.pageY);
    },
    onTouchEnd: () => end(true),
    onTouchCancel: () => end(false),
  };
}


/** Test-only snapshot of the drag engine's logical coordinate model. */
export function _sidebarDragDebug() {
  return {
    frames: dragFrames(),
    viewport: dragViewport,
    viewportTop: dragViewportTop,
    startPointerY: dragStartPointerY,
    scrollY: activeDragScrollY(),
    lastPointerY,
    bounds: dragListBounds,
    target: dropTarget(),
    shifts: dragShifts(),
    dropTop: dragDropTop,
    settle: settleState(),
    settlingLift: settlingLift(),
    dragVia,
    dragStarting: isDragStarting(),
    touchHeld: isTouchHeld(),
    rowAnimKeys: [...rowAnims.keys()],
  };
}

/** Test-only synchronous readout of each mounted `DropRow`'s live animation channels and flags. */
export function _sidebarDragRowStates(list?: string) {
  return [...allRowAnims()]
    .filter((r) => list === undefined || r.list === list)
    .map((r) => ({
      list: r.list,
      id: r.id,
      lifted: r.isLifted(),
      live: r.isLive(),
      panActive: r.isPanActive(),
      shiftTarget: r.shiftTarget,
      shiftOffset: r.shiftOffset,
      dragY: r.dragYValue + r.dragYOffset,
      liftTarget: r.liftTarget,
    }));
}

/** Test-only hook to override `dropRows` measurement refs when testing logical-vs-measured calibration. */
export function _registerTestDropRow(list: string, id: string, ref: ViewRef | null) {
  if (ref) {
    let rows = dropRows.get(list);
    if (!rows) dropRows.set(list, (rows = new Map()));
    rows.set(id, new Set([ref]));
  } else {
    registerDropRow(list, id, null);
  }
}

/** Shared touch-responder wiring for `DropRow` (also exported for deterministic touch-escape regression tests). */
export function _createDropRowTouchHandlers(opts: {
  list: () => string;
  id: () => string;
  owner: object;
  split?: () => SplitDragInfo | undefined;
  isPanActive: () => boolean;
}) {
  let touchStartX = Number.NaN;
  let touchStartY = Number.NaN;
  return {
    dispose: () => {
      if (touchOwner === opts.owner) touchOwner = null;
      touchStartX = Number.NaN;
      touchStartY = Number.NaN;
    },
    onTouchStart: (e: GestureResponderEvent) => {
      touchOwner = opts.owner;
      touchStartX = e.pageX;
      touchStartY = e.pageY;
      lastPointerX = e.pageX;
      lastPointerY = e.pageY;
    },
    onTouchMove: (e: GestureResponderEvent) => {
      lastPointerX = e.pageX;
      lastPointerY = e.pageY;
      if (splitDrag()) {
        moveSplitDrag(e.pageX, e.pageY);
        return;
      }
      const d = rowDrag();
      const mine = Boolean(d && d.list === opts.list() && d.id === opts.id());
      if (!Number.isFinite(touchStartX)) touchStartX = e.pageX;
      if (!Number.isFinite(touchStartY)) touchStartY = e.pageY;
      const splitInfo = opts.split?.();
      const dragged = mine || exceededDragArmDistance(touchStartX, touchStartY, e.pageX, e.pageY);
      if (canSidebarHandoffToSplit() && dragged && splitInfo && isPointInWorkspace(e.pageX, e.pageY)) {
        handoffSidebarToSplit(splitInfo, e.pageX, e.pageY);
        return;
      }
      if (!mine) return;
      if (opts.isPanActive()) dragVia = "pan";
      if (pointerEscapedViewport(e.pageY)) {
        finishDrag(false);
        return;
      }
      syncDragPosition();
      updateDragTarget(e.pageY);
      startEdgeScroll();
    },
    onTouchEnd: () => {
      if (touchOwner === opts.owner) touchOwner = null;
      touchStartX = Number.NaN;
      touchStartY = Number.NaN;
      if (splitDrag()) {
        endSplitDrag(true);
        return;
      }
      if (!opts.isPanActive() && rowDrag()?.list === opts.list() && rowDrag()?.id === opts.id()) finishDrag(true);
      else if (!rowDrag()) disarmMouseDrag();
    },
    onTouchCancel: () => {
      if (touchOwner === opts.owner) touchOwner = null;
      touchStartX = Number.NaN;
      touchStartY = Number.NaN;
      if (splitDrag()) {
        endSplitDrag(false);
        return;
      }
      if (!opts.isPanActive() && rowDrag()?.list === opts.list() && rowDrag()?.id === opts.id()) finishDrag(false);
      else if (!rowDrag()) disarmMouseDrag();
    },
  };
}

/** One edge-scroll frame; stops when the pointer leaves the edges or the list has no more to show. */
let edgeFrame: number | undefined;
let edgeAt = 0;

function stopEdgeScroll() {
  cancelAnimationFrame(edgeFrame);
  edgeFrame = undefined;
  edgeAt = 0;
}

function startEdgeScroll() {
  if (edgeFrame !== undefined || !rowDrag() || dragListFixed) return;
  edgeAt = 0;
  edgeFrame = requestAnimationFrame(edgeTick);
}

function edgeTick() {
  edgeFrame = undefined;
  if (!rowDrag() || !dragViewport || !Number.isFinite(lastPointerY) || dragViewportHeight <= 0) return;
  const fromTop = lastPointerY - dragViewport.top;
  const fromBottom = dragViewport.bottom - lastPointerY;
  const closeness = (distance: number) => Math.min(1, Math.max(0, (DRAG_EDGE - distance) / DRAG_EDGE));
  let speed = 0;
  if (fromTop < DRAG_EDGE) speed = -DRAG_EDGE_SPEED * closeness(Math.max(0, fromTop));
  else if (fromBottom < DRAG_EDGE) speed = DRAG_EDGE_SPEED * closeness(Math.max(0, fromBottom));
  if (!speed) {
    edgeAt = 0;
    return;
  }
  const now = Date.now();
  const dt = edgeAt ? Math.min(64, now - edgeAt) : 16;
  edgeAt = now;
  const max = Math.max(dragScrollY, dragScrollMax);
  const next = Math.min(max, Math.max(0, dragScrollY + (speed * dt) / 1000));
  if (Math.abs(next - dragScrollY) < 0.25) return;
  dragScrollY = next;
  sidebarScroll?.scrollTo({ y: next, animated: false });
  syncDragPosition();
  updateDragTarget(lastPointerY);
  edgeFrame = requestAnimationFrame(edgeTick);
}

/**
 * A sidebar row the user can drag into a new place: a `View` wrapper that
 * registers its box for hit-testing, arms a mouse drag on press (touch drags
 * are claimed sideways-first by `panActivation`, so vertical swipes stay the
 * scroll view's) and follows the pointer once lifted. `list`/`id` match
 * `orderedIds`' view of the row.
 */
export function DropRow(props: {
  list: string;
  id: string;
  split?: () => SplitDragInfo;
  onContextMenu?: (e: ContextMenuEvent) => void;
  children?: JSX.Element;
}) {
  const spec = (): DragSpec => ({ list: props.list, id: props.id, ...(props.split ? { split: props.split() } : {}) });
  const dragging = () => rowDrag()?.list === props.list && rowDrag()?.id === props.id;
  const lifted = () => dragging() || (settlingLift()?.list === props.list && settlingLift()?.id === props.id);
  /** Whether this row has anything moving: the drag's list, a drop settling, or its own flight home. */
  const live = () => rowDrag()?.list === props.list || settleState()?.list === props.list || lifted();
  const shift = createAnimatedValue(0);
  const dragY = createAnimatedValue(0);
  const lift = createAnimatedValue(0);
  let panActive = false;
  const row: RowAnim = {
    list: props.list,
    id: props.id,
    shift,
    dragY,
    lift,
    isLifted: () => untracked(lifted),
    isLive: () => untracked(live),
    isPanActive: () => panActive,
    resetPan: () => {
      panActive = false;
    },
    shiftTarget: 0,
    shiftOffset: 0,
    shiftRun: Promise.resolve({ finished: true }),
    dragYValue: 0,
    dragYOffset: 0,
    liftTarget: 0,
    liftRun: Promise.resolve({ finished: true }),
  };
  const touch = _createDropRowTouchHandlers({
    list: () => props.list,
    id: () => props.id,
    owner: row,
    split: () => props.split?.(),
    isPanActive: () => panActive,
  });
  let dropRef: ViewRef | null = null;
  registerRowAnim(row);
  traceMotion(() => `sidebar-drag:${props.list}:${props.id}`, { shift, dragY, lift });
  cleanup(() => {
    touch.dispose();
    unregisterRowAnim(row);
    if (dropRef) {
      registerDropRow(row.list, row.id, null, dropRef);
      dropRef = null;
    }
    const activeLift = untracked(settlingLift);
    if (activeLift?.list === row.list && activeLift.id === row.id && !rowAnims.has(animKey(row.list, row.id))) {
      settlingLift.set(null);
      clearWatchdogIfIdle();
    }
    void shift.stop();
    void dragY.stop();
    void lift.stop();
  });
  const liftScale = lift.interpolate({ inputRange: [0, 1], outputRange: [1, 1.03] });
  const liftOpacity = lift.interpolate({ inputRange: [0, 1], outputRange: [1, 0.95] });
  const liveStyle = () => {
    if (!live()) return undefined;
    return {
      zIndex: lifted() ? 30 : undefined,
      transform: [{ translateY: shift }, { translateY: dragY }, { scale: liftScale }],
      opacity: liftOpacity,
    };
  };
  const targetShift = () => {
    const settle = settleState();
    if (settle?.list === props.list) {
      const at = settle.targets[props.id];
      if (at !== undefined) return at;
    }
    return dragShifts()[props.id] ?? 0;
  };
  effect(() => {
    const target = targetShift();
    untracked(() => void rowSpring(row, target));
  });
  effect(() => {
    const on = dragging();
    const activeLift = lifted();
    untracked(() => {
      if (on) {
        void rowLift(row, 1);
      } else if (activeLift) {
        void rowLift(row, 0);
      } else {
        // Hard fail-safe invariant: once neither dragging nor settling its lift,
        // a row can never retain residual lift, dragY offset, or stale pan state.
        void row.dragY.stop();
        void row.lift.stop();
        row.dragY.setOffset(0);
        row.dragY.set(0);
        row.dragYOffset = 0;
        row.dragYValue = 0;
        row.lift.set(0);
        row.liftTarget = 0;
        row.liftRun = Promise.resolve({ finished: true });
        panActive = false;
      }
    });
  });
  // The row follows the finger once its pan claims the gesture (sideways first:
  // `panActivation` keeps a vertical swipe the scroll view's), then lands where
  // the drop puts it.
  const panX = createAnimatedValue(0);
  const panY = createAnimatedValue(0);
  return (
    <View
      ref={(ref) => {
        if (ref) {
          dropRef = ref;
          registerDropRow(row.list, row.id, ref);
        } else if (dropRef) {
          registerDropRow(row.list, row.id, null, dropRef);
          dropRef = null;
        }
      }}
      class={hoverGroup()}
      style={liveStyle()}
      onContextMenu={props.onContextMenu}
      onPressDown={(e) => armMouseDrag(spec(), e.pagePosition.y, e.pagePosition.x)}
      onPressUp={endMouseDrag}
      pan={{ x: panX, y: panY }}
      panActivation={{ activeOffsetX: DRAG_CLAIM_X, failOffsetY: DRAG_CLAIM_X }}
      onPanStart={() => {
        if (splitDrag()) return;
        const active = rowDrag();
        if (active && (active.list !== props.list || active.id !== props.id)) return;
        panActive = true;
        if (active) dragVia = "pan";
        else void beginDrag(spec(), "pan");
        startEdgeScroll();
      }}
      onPanEnd={(e) => {
        panActive = false;
        panX.set(0);
        panY.set(0);
        if (splitDrag()) {
          endSplitDrag(!e.cancelled);
          return;
        }
        if (rowDrag()?.list === props.list && rowDrag()?.id === props.id) finishDrag(!e.cancelled);
      }}
      onTouchStart={touch.onTouchStart}
      onTouchMove={touch.onTouchMove}
      onTouchEnd={touch.onTouchEnd}
      onTouchCancel={touch.onTouchCancel}
    >
      {/* The lifted row's own surface: its shadow rides in with the lift, under the row. */}
      <If when={live()}>
        <View
          testID={dragging() ? "sidebar-drag-lift" : undefined}
          class="pointer-events-none absolute inset-0 rounded-md corner-squircle bg-sidebar-accent shadow-raised"
          style={{ opacity: lift }}
        />
      </If>
      {props.children}
    </View>
  );
}
