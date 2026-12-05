import {
  batch,
  cleanup,
  createAnimatedValue,
  effect,
  reduceMotion,
  signal,
  untracked,
  View,
} from "nsh";
import type { AnimatedValue, ContextMenuEvent, GestureResponderEvent, JSX, MouseEvent, ScrollRef, ViewRef } from "nsh";
import { Haptics, isAvailable as hapticsAvailable } from "nsh/mobile";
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
// (`"docs"`), and the pinned personal agents (`"personas"`). The first four live
// in the scroll view; personal agents are a fixed list above it, measured in
// page coordinates instead of scroll-content coordinates.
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
type DragFrame = { id: string; top: number; height: number };

/** The drag in flight and where its drop would land (`before` a row's id; `null` = past the last). */
export const rowDrag = signal<DragSpec | null>(null);
registerTooltipSuppressor(() => pointerResting() || rowDrag() !== null);
const dropTarget = signal<{ list: string; before: string | null } | null>(null);
/** The rows measured when the drag lifted, and the slot offset each row takes for the current target. */
const dragFrames = signal<DragFrame[]>([]);
const dragShifts = signal<Record<string, number>>({});
/** Targets kept through a drop's settle: the offsets are rebased on the commit, these finish the springs. */
const settleState = signal<{ list: string; targets: Record<string, number> } | null>(null);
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
  /** `handoff`: the drag went on as a split drag, so nothing is left to land. */
  end: (commit: boolean, handoff: boolean) => void;
};
const zoneDrags = new Map<string, ZoneDrag>();
let activeZone: ZoneDrag | null = null;
let zoneHandoff = false;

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
let dragStarting = false;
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

/** Each droppable list's rows (`list` → row `id` → ref), for hit-testing a drag's pointer. */
const dropRows = new Map<string, Map<string, ViewRef>>();
/** Each droppable list's container ref, and whether it lives outside the scroll view. */
const dropLists = new Map<string, ViewRef>();
const dropListFixed = new Map<string, boolean>();
/** The sidebar's one scroll view: the drag's edge scroll asks it. */
let sidebarScroll: ScrollRef | null = null;
/** Whether the active list moves with the scroll content or stands above it. */
let dragListFixed = false;
const activeDragScrollY = () => (dragListFixed ? 0 : dragScrollY);

export function registerSidebarDragScroll(ref: ScrollRef | null) {
  sidebarScroll = ref;
}

/** The scroll view moved under the drag: a scrolling list's follow and target move with it; a fixed list's do not. */
export function sidebarDragScrolled(offsetY: number) {
  dragScrollY = offsetY;
  if (rowDrag() && !dragListFixed) {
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
  setLifted: (lifted: boolean) => void;
  shiftTarget: number;
  shiftRun: Promise<{ finished: boolean }>;
  liftTarget: number;
  liftRun: Promise<{ finished: boolean }>;
};

const rowAnims = new Map<string, RowAnim>();
const animKey = (list: string, id: string) => `${list}\n${id}`;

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

/** Folds offsets a previous drop left (or a settle still finishing) into their values, at rest. */
function normalizeRow(row: RowAnim) {
  void row.shift.stop();
  void row.dragY.stop();
  void row.lift.stop();
  row.shift.flattenOffset();
  row.dragY.setOffset(0);
  row.dragY.set(0);
  row.lift.set(0);
  row.liftTarget = 0;
  row.liftRun = Promise.resolve({ finished: true });
  row.setLifted(false);
  row.shiftTarget = 0;
  row.shiftRun = springTo(row.shift, 0, FLOW_SPRING);
}

function registerRowAnim(row: RowAnim) {
  rowAnims.set(animKey(row.list, row.id), row);
}

function unregisterRowAnim(row: RowAnim) {
  const key = animKey(row.list, row.id);
  if (rowAnims.get(key) === row) rowAnims.delete(key);
}

function registerDropRow(list: string, id: string, ref: ViewRef | null, expected?: ViewRef | null) {
  if (ref) {
    let rows = dropRows.get(list);
    if (!rows) dropRows.set(list, (rows = new Map()));
    rows.set(id, ref);
    return;
  }
  const rows = dropRows.get(list);
  if (rows && (expected === undefined || rows.get(id) === expected)) {
    rows.delete(id);
    if (!rows.size) dropRows.delete(list);
  }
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
    if (!arm || rowDrag() || dragStarting) return;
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

/** Hands an active or armed sidebar row drag off to the workspace's split drop overlay. */
function handoffSidebarToSplit(split: SplitDragInfo, x: number, y: number) {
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
    if (rowDrag() && dragVia === "pointer") finishDrag(true);
    else if (!rowDrag()) disarmMouseDrag();
    return;
  }
  const active = rowDrag();
  if (active && dragVia === "pointer") {
    if (active.split && isPointInWorkspace(x, y)) {
      handoffSidebarToSplit(active.split, x, y);
    } else if (activeZone) {
      lastPointerX = x;
      lastPointerY = y;
      activeZone.move(x, y);
    } else {
      lastPointerX = x;
      lastPointerY = y;
      if (pointerEscapedViewport(y)) finishDrag(false);
    }
    return;
  }
  const arm = mouseArm;
  if (arm?.spec.split && isPointInWorkspace(x, y)) {
    handoffSidebarToSplit(arm.spec.split, x, y);
  }
}

/** Called from `Shell`'s window-level mouse up so a sidebar drag released outside the sidebar never lingers. */
export function notifySidebarPointerUp() {
  if (splitDrag()) {
    disarmMouseDrag();
    return;
  }
  endMouseDrag();
}

/** Measures the list once and lifts the row; a release before the measure lands is dropped. */
async function beginDrag(spec: DragSpec, via: "pointer" | "pan") {
  if (rowDrag() || dragStarting) return;
  const zone = zoneDrags.get(spec.list);
  if (zone) {
    dragVia = via;
    const arm = mouseArm;
    disarmMouseDrag();
    activeZone = zone;
    rowDrag.set(spec);
    pointerResting.set(true);
    if (hapticsAvailable) Haptics.impact("medium");
    zone.begin(spec, Number.isFinite(lastPointerX) ? lastPointerX : (arm?.x ?? Number.NaN), Number.isFinite(lastPointerY) ? lastPointerY : (arm?.y ?? Number.NaN));
    return;
  }
  dragStarting = true;
  dragVia = via;
  const armY = mouseArm?.y ?? Number.NaN;
  disarmMouseDrag();
  settleGeneration++;
  settleState.set(null);
  for (const row of rowAnims.values()) if (row.list === spec.list) normalizeRow(row);
  resetDragGeometry();
  dragShifts.set({});
  dragFrames.set([]);
  dragTargetSet = false;
  dragTargetBefore = null;
  dragDropTop = null;
  dropTarget.set(null);
  rowDrag.set(spec);
  dragListFixed = dropListFixed.get(spec.list) === true;
  pointerResting.set(true);
  if (hapticsAvailable) Haptics.impact("medium");
  const rows = [...(dropRows.get(spec.list) ?? [])];
  const logicalFrames = framesForList(spec.list);
  const [listBox, viewBox, ...measured] = await Promise.all([
    dropLists.get(spec.list)?.measure().catch(() => null),
    sidebarScroll?.measure().catch(() => null),
    ...rows.map(async ([id, ref]) => {
      const m = await ref.measure().catch(() => null);
      return m ? { id, pageTop: m.pagePosition.y, height: m.bounds.size.height } : null;
    }),
  ]);
  dragStarting = false;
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
    // scaling, native cell overhead and accumulated section gaps exactly match
    // the platform layout where it can be measured.
    const measuredById = new Map(
      measured
        .filter((m): m is { id: string; pageTop: number; height: number } => m !== null && m.height > 0)
        .map((m) => [m.id, { id: m.id, top: m.pageTop - dragViewportTop + dragStartScrollY, height: m.height }]),
    );
    frames = [...logicalFrames]
      .sort((a, b) => a.top - b.top)
      .map((f) => measuredById.get(f.id) ?? f);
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
  const firstRow = frames[0];
  const lastRow = frames[frames.length - 1];
  dragListBounds = logicalFrames?.length
    ? { top: firstRow.top - DRAG_ARM_DISTANCE, bottom: lastRow.top + lastRow.height + DRAG_ARM_DISTANCE }
    : listBox
      ? {
          top: listBox.pagePosition.y - dragViewportTop + dragStartScrollY,
          bottom: listBox.pagePosition.y + listBox.bounds.size.height - dragViewportTop + dragStartScrollY,
        }
      : null;
  // Edge scrolling stops once the list's last row reaches the bottom: there is
  // nothing more of this list to reveal past it.
  const last = frames[frames.length - 1];
  dragScrollMax = dragListFixed ? 0 : Math.max(0, last.top + last.height + 24 - dragViewportHeight);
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
  const row = rowAnims.get(animKey(d.list, d.id));
  if (!row) return;
  row.dragY.set(lastPointerY - dragStartPointerY + (activeDragScrollY() - dragStartScrollY));
}

/** Where `pageY` would drop the row: the midpoint of each measured row cuts it in two. */
function updateDragTarget(pageY: number) {
  const d = rowDrag();
  const frames = dragFrames();
  if (!d || !frames.length || !Number.isFinite(pageY)) return;
  const contentY = pageY - dragViewportTop + activeDragScrollY();
  if (
    dragListBounds &&
    (contentY < dragListBounds.top - DRAG_ARM_DISTANCE || contentY > dragListBounds.bottom + DRAG_ARM_DISTANCE)
  )
    return;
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
  // Lay the new order on the slots the list has now: each slot keeps the gap
  // that follows it in the real layout, so rows of different heights land
  // without overlapping (a project section's `pt-1` belongs to its position).
  const heightOf = new Map(frames.map((f) => [f.id, f.height]));
  const tops = new Map<string, number>();
  let top = frames[0].top;
  for (let p = 0; p < order.length; p++) {
    const id = order[p];
    tops.set(id, top);
    const gap = frames[p + 1] ? Math.max(0, frames[p + 1].top - (frames[p].top + frames[p].height)) : 0;
    top += (heightOf.get(id) ?? frames[p].height) + gap;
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
    batch(() => {
      settleState.set(null);
      dragFrames.set([]);
      dragShifts.set({});
      dragTargetSet = false;
      dragDropTop = null;
      dropTarget.set(null);
    });
    disarmMouseDrag();
    return;
  }
  const gen = ++settleGeneration;
  let ids: string[] | null = null;
  let delta = 0;
  const dragged = rowAnims.get(animKey(d.list, d.id));
  const draggedFrame = frames.find((f) => f.id === d.id);
  if (commit && target?.list === d.list && targetTop !== null && dragged && draggedFrame) {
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
  if (ids && dragged) {
    const rebased = new Map<string, RowAnim>();
    for (const f of frames) {
      const key = animKey(d.list, f.id);
      const row = rowAnims.get(key);
      if (!row) continue;
      rebased.set(key, row);
      if (f.id === d.id) row.dragY.setOffset(-delta);
      else row.shift.setOffset(-(shifts[f.id] ?? 0));
    }
    const settle = { list: d.list, targets: { ...shifts } };
    batch(() => {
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
    if (currentDragged === dragged) {
      finishLift(dragged, delta, gen);
    } else if (currentDragged) {
      void currentDragged.dragY.stop();
      void currentDragged.lift.stop();
      currentDragged.dragY.setOffset(0);
      currentDragged.dragY.set(0);
      currentDragged.lift.set(0);
      currentDragged.liftTarget = 0;
      currentDragged.liftRun = Promise.resolve({ finished: true });
      currentDragged.setLifted(false);
    }
    let targetsChanged = false;
    const jobs: Promise<unknown>[] = [];
    for (const f of frames) {
      if (f.id === d.id) continue;
      const key = animKey(d.list, f.id);
      const row = rowAnims.get(key);
      if (!row) continue;
      if (row !== rebased.get(key)) {
        // The row remounted during `writeOrder()`, losing its `setOffset` rebase:
        // keep it parked at its new natural slot instead of springing onto a neighbor.
        void row.shift.stop();
        row.shift.setOffset(0);
        row.shift.set(0);
        row.shiftTarget = 0;
        row.shiftRun = Promise.resolve({ finished: true });
        if (settle.targets[f.id] !== 0) {
          settle.targets[f.id] = 0;
          targetsChanged = true;
        }
        continue;
      }
      jobs.push(
        rowSpring(row, shifts[f.id] ?? 0).then(() => {
          if (gen !== settleGeneration) return;
          row.shift.flattenOffset();
          row.shiftTarget = 0;
        }),
      );
    }
    if (jobs.length) {
      if (targetsChanged && untracked(settleState) === settle) {
        settleState.set({ list: settle.list, targets: { ...settle.targets } });
      }
      void Promise.all(jobs).then(() => {
        if (gen !== settleGeneration) return;
        settleState.set(null);
      });
    } else {
      settleState.set(null);
    }
    return;
  }
  // A cancelled drag, or a drop that changes nothing: every row flows home.
  const homeTargets: Record<string, number> = {};
  for (const f of frames) if (f.id !== d.id) homeTargets[f.id] = 0;
  batch(() => {
    settleState.set(frames.some((f) => f.id !== d.id) ? { list: d.list, targets: homeTargets } : null);
    dragFrames.set([]);
    dragShifts.set({});
    dragTargetSet = false;
    dragTargetBefore = null;
    dragDropTop = null;
    dropTarget.set(null);
    rowDrag.set(null);
  });
  if (dragged && rowAnims.get(animKey(d.list, d.id)) === dragged) finishLift(dragged, 0, gen);
  const homeJobs: Promise<unknown>[] = [];
  for (const f of frames) {
    if (f.id === d.id) continue;
    const row = rowAnims.get(animKey(d.list, f.id));
    if (!row) continue;
    homeJobs.push(
      rowSpring(row, 0).then(() => {
        if (gen !== settleGeneration) return;
        row.shift.flattenOffset();
        row.shiftTarget = 0;
      }),
    );
  }
  if (homeJobs.length) {
    void Promise.all(homeJobs).then(() => {
      if (gen !== settleGeneration) return;
      settleState.set(null);
    });
  } else {
    settleState.set(null);
  }
}

/** Lands the lifted row: the drop's spring and the lift's fade, then its offsets fold away in place. */
function finishLift(row: RowAnim, delta: number, gen: number) {
  const liftDone = rowLift(row, 0);
  if (reduceMotion()) {
    row.dragY.setOffset(0);
    row.dragY.set(0);
    void liftDone.then(() => {
      if (gen === settleGeneration) row.setLifted(false);
    });
    return;
  }
  void Promise.all([row.dragY.spring(delta, DROP_SPRING), liftDone]).then(() => {
    if (gen !== settleGeneration) return;
    row.dragY.flattenOffset();
    row.setLifted(false);
  });
}

/** A mouse release anywhere in the sidebar ends a pointer drag (or disarms one that never lifted). */
export function endMouseDrag() {
  // A touch's press-up is the pan telling the row it took the gesture, not the finger letting go.
  if (isTouchHeld()) return;
  if (rowDrag() && dragVia === "pointer") finishDrag(true);
  else if (!rowDrag()) disarmMouseDrag();
}

/** A mouse move over the sidebar tree: arms a held row past the threshold, then tracks the drop. */
export function sidebarDragMove(e: MouseEvent) {
  lastPointerX = e.pagePosition.x;
  lastPointerY = e.pagePosition.y;
  if (splitDrag()) return;
  if (e.pressedButton === "left") {
    const arm = mouseArm;
    if (!rowDrag() && arm) {
      if (arm.spec.split && isPointInWorkspace(e.pagePosition.x, e.pagePosition.y)) {
        handoffSidebarToSplit(arm.spec.split, e.pagePosition.x, e.pagePosition.y);
        return;
      }
      if (arm.spec.list !== "__split__") {
        if (!Number.isFinite(arm.x)) arm.x = e.pagePosition.x;
        // A zone's rows may sit side by side: sideways travel lifts one as well.
        const sideways = zoneDrags.has(arm.spec.list) ? Math.abs(e.pagePosition.x - arm.x) : 0;
        if (!Number.isFinite(arm.y)) arm.y = e.pagePosition.y;
        else if (Math.max(sideways, Math.abs(e.pagePosition.y - arm.y)) > DRAG_ARM_DISTANCE) void beginDrag(arm.spec, "pointer");
      }
    }
    if (rowDrag() && dragVia === "pointer") {
      if (rowDrag()?.split && isPointInWorkspace(e.pagePosition.x, e.pagePosition.y)) {
        handoffSidebarToSplit(rowDrag()!.split!, e.pagePosition.x, e.pagePosition.y);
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
    if (rowDrag() && dragVia === "pointer") finishDrag(true);
    else if (!rowDrag()) disarmMouseDrag();
  }
}

/**
 * The touches a zone's row or tile is dragged by: where a drag is heard as
 * touches rather than mouse moves, they arm it, carry it, hand it to the
 * workspace's split and end it, as `sidebarDragMove` and the release do.
 */
export function zoneDragTouches(spec: () => DragSpec) {
  const owner = {};
  cleanup(() => {
    if (touchOwner === owner) touchOwner = null;
  });
  const mine = () => {
    const active = rowDrag();
    const own = spec();
    return active?.list === own.list && active.id === own.id;
  };
  const end = (commit: boolean) => {
    if (touchOwner === owner) touchOwner = null;
    if (splitDrag()) endSplitDrag(commit);
    else if (mine()) finishDrag(commit);
    else if (!rowDrag()) disarmMouseDrag();
  };
  return {
    onTouchStart: (e: GestureResponderEvent) => {
      touchOwner = owner;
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
      if (own.split && isPointInWorkspace(e.pageX, e.pageY)) {
        handoffSidebarToSplit(own.split, e.pageX, e.pageY);
        return;
      }
      const arm = mouseArm;
      if (!rowDrag() && !dragStarting && arm && arm.spec.list === own.list && arm.spec.id === own.id) {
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
    settle: settleState(),
    touchHeld: isTouchHeld(),
    rowAnimKeys: [...rowAnims.keys()],
  };
}

/** Shared touch-responder wiring for `DropRow` (also exported for deterministic touch-escape regression tests). */
export function _createDropRowTouchHandlers(opts: {
  list: () => string;
  id: () => string;
  owner: object;
  split?: () => SplitDragInfo | undefined;
  isPanActive: () => boolean;
}) {
  return {
    dispose: () => {
      if (touchOwner === opts.owner) touchOwner = null;
    },
    onTouchStart: (e: GestureResponderEvent) => {
      touchOwner = opts.owner;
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
      const splitInfo = opts.split?.();
      if (splitInfo && isPointInWorkspace(e.pageX, e.pageY)) {
        handoffSidebarToSplit(splitInfo, e.pageX, e.pageY);
        return;
      }
      const d = rowDrag();
      if (!d || d.list !== opts.list() || d.id !== opts.id()) return;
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
      if (splitDrag()) {
        endSplitDrag(true);
        return;
      }
      if (!opts.isPanActive() && rowDrag()?.list === opts.list() && rowDrag()?.id === opts.id()) finishDrag(true);
      else if (!rowDrag()) disarmMouseDrag();
    },
    onTouchCancel: () => {
      if (touchOwner === opts.owner) touchOwner = null;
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
  const shift = createAnimatedValue(0);
  const dragY = createAnimatedValue(0);
  const lift = createAnimatedValue(0);
  const lifted = signal(false);
  const row: RowAnim = {
    list: props.list,
    id: props.id,
    shift,
    dragY,
    lift,
    setLifted: (on) => lifted.set(on),
    shiftTarget: 0,
    shiftRun: Promise.resolve({ finished: true }),
    liftTarget: 0,
    liftRun: Promise.resolve({ finished: true }),
  };
  let panActive = false;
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
    void shift.stop();
    void dragY.stop();
    void lift.stop();
  });
  const liftScale = lift.interpolate({ inputRange: [0, 1], outputRange: [1, 1.03] });
  const liftOpacity = lift.interpolate({ inputRange: [0, 1], outputRange: [1, 0.95] });
  /** Whether this row has anything moving: the drag's list, a drop settling, or its own flight home. */
  const live = () => rowDrag()?.list === props.list || settleState()?.list === props.list || lifted();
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
    untracked(() => {
      if (on) {
        lifted.set(true);
        void rowLift(row, 1);
      } else if (lifted()) {
        void rowLift(row, 0);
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
        panActive = true;
        if (splitDrag()) return;
        if (rowDrag()?.list === props.list && rowDrag()?.id === props.id) dragVia = "pan";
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
