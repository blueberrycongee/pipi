// Apple iMessage CKThrowAnimationManager-style Throw + Morph engine for
// Personal Agent (Pip SMS) outgoing messages.
//
// Fully compositor-driven choreography — zero per-frame JS:
// 1. Composer input bounds are kept cached in the chat pane's coordinate space
//    whenever the composer lays out or resizes, so pressing Enter captures the
//    exact origin synchronously and clears the input immediately for bursts.
// 2. The real message row mounts at its final full height inside `<List>` with
//    `opacity: 0` while in flight, so the native bottom-follow scroll makes
//    room cleanly without any vertical curtain clipping. The composer's own
//    multiline shrink is predicted in the same commit, so the list performs one
//    net scroll rather than jumping down and back up.
// 3. The instant Enter is pressed, the uniform scale, blue capsule opacity,
//    ink crossfades, tail fade and the position springs all start on the UI
//    thread — no first-frame stall, no rAF loop. The clone is anchored by its
//    right-bottom corner, exactly as the settled bubble is; its width morph is
//    a native `clip-path` transition, so glyphs are never non-uniformly
//    stretched or re-wrapped during flight.
// 4. The real bubble's slot is measured once a frame after mount and confirmed
//    once on the next frame (the first read can race bottom-follow's scroll
//    correction). Because a vertical list's content position is
//    scroll-invariant (`measuredBottom + scrollY` never changes as the list
//    scrolls), every later scroll event retargets the native springs
//    arithmetically — bursts, bottom-follow adjustments and animated returns
//    to bottom are tracked with zero additional `measure()` calls.
// 5. Handoff removes the clone and reveals the real bubble in one `batch()`
//    commit frame once the arc's controlled overshoot has played out and the
//    target has been quiet (sub-pixel landing, zero flicker, zero ghosting).

import {
  Animated,
  type AnimatedValue,
  batch,
  createAnimatedValue,
  Easing,
  reduceMotion,
  signal,
  type Signal,
  untracked,
  type ViewRef,
} from "nsh";
import { estimateUserBubbleMetrics } from "../lib/user-lines";
import { FONT_SIZES, readingSize } from "../store/prefs";

export interface ThrowRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ThrowTelemetry {
  id: string;
  originX: number;
  originY: number;
  targetX: number;
  targetY: number;
  landX: number;
  landY: number;
  errorPt: number;
  durationMs: number;
  /** JS-stepped animation frames — always 0 in the compositor-driven engine. */
  frames: number;
  movedX: number;
  movedY: number;
  /** Fixed width of the positioning unit, for converting its right edge back to the bubble's. */
  unitWidth: number;
  /** Measured final bubble size. */
  targetWidth: number;
  targetHeight: number;
  /** How many times the real bubble slot was measured across the bridge. */
  measures: number;
  /** How many times the native springs were retargeted after the initial launch. */
  retargets: number;
}

export interface SmsThrowFlight {
  id: string;
  text: string;
  folded: boolean;
  origin: ThrowRect;
  maxWidth: number;
  /** Fixed unscaled width of the throw unit. Its visual capsule is clipped narrower from the left; the right edge never moves within it. */
  unitWidth: number;
  /** The capsule width at lift-off: input text width plus bubble padding on both sides. */
  inputCapsuleWidth: number;
  /** Current left inset of the capsule clip in the unit's unscaled coordinates. */
  clipInset: Signal<number>;
  tx: AnimatedValue;
  ty: AnimatedValue;
  bgOpacity: AnimatedValue;
  darkTextOpacity: AnimatedValue;
  whiteTextOpacity: AnimatedValue;
  tailOpacity: AnimatedValue;
  scale: AnimatedValue;
  /** Translation of the zero-height positioning unit; `ty` is its right-bottom anchor line. */
  startX: number;
  startY: number;
  targetX: number;
  targetY: number;
  targetWidth: number;
  targetHeight: number;
  estimatedWidth: number;
  estimatedHeight: number;
  /** How much the composer input will collapse when the draft clears, predicted synchronously at send. */
  composerShrink: number;
  /** Estimated net list displacement after that collapse, used by the elastic lag wave. */
  netDisplacement: number;
  hasMeasuredTarget: boolean;
  startedAt: number;
  measures: number;
  retargets: number;
  /** Scroll-invariant content position of the slot's bottom (`measuredBottom + scrollY`). */
  invariantY: number;
  measuringTarget: boolean;
  measureScheduled: boolean;
  measureAttempts: number;
  /** The first slot read can race the list's bottom-follow correction; a same-slot read one frame later confirms the scroll-invariant Y. */
  measureConfirmed: boolean;
  /** A row landed or grew above this flight's slot after a measurement already started: its scroll-invariant Y is not trustworthy until measured again. */
  targetShifted: boolean;
  /** The measurement now crossing the bridge may predate that insertion, so one more read is owed after it returns. */
  remeasureAfterInflight: boolean;
  springSeq: number;
  finished: boolean;
  cancelled: boolean;
  clipStartFrame?: number;
  finishTimer?: ReturnType<typeof setTimeout>;
  maxTimer?: ReturnType<typeof setTimeout>;
  fallbackTimer?: ReturnType<typeof setTimeout>;
}

/** Matches `UserRow` SMS bubble padding (`px-3.5 py-2` = 14pt horizontal, 8pt vertical). */
const BUBBLE_PAD_X = 14;
const BUBBLE_PAD_Y = 8;

/**
 * Native spring parameters measured frame-by-frame from macOS iMessage. X is
 * the tauter of the two so the right edge reaches its rail first; Y is allowed
 * a light 2–3pt upward overshoot before it falls back into the seat.
 */
const THROW_SPRING_X = { stiffness: 300, damping: 30, mass: 1 };
const THROW_SPRING_Y = { stiffness: 155, damping: 18.5, mass: 1 };

/** Uniform whole-bubble scale, anchored at the right-bottom corner. */
const SCALE_START = 0.98;
const SCALE_CONTRACT = 0.84;
const SCALE_CONTRACT_MS = 150;
const SCALE_SPRING = { stiffness: 190, damping: 21, mass: 1 };

/** Morph channel timing (ms), all measured from the real-device send films. */
const WIDTH_MORPH_MS = 170;
const BG_OPACITY_MS = 170;
const DARK_TEXT_OUT_MS = 130;
const WHITE_TEXT_IN_DELAY_MS = 30;
const WHITE_TEXT_IN_END_MS = 170;
const TAIL_IN_MS = 140;
/** CSS easeOutCubic, used by the native clip-path width transition. */
const EASE_OUT_CUBIC_CSS = "cubic-bezier(0.33, 1, 0.68, 1)";

/** If the row never reaches layout (a virtualized edge case), continue toward the conservative estimate rather than freezing mid-air. */
const MEASURE_FALLBACK_MS = 140;
/** Visual settle window after the slot last moved. With the measured springs
 * this lets the small upward overshoot fall back fully before handoff. */
const SETTLE_MS = 460;
/** Hard safety ceiling (ms) so no orphan clone can ever linger on screen. */
const MAX_FLIGHT_MS = 850;
/** Retarget only when the slot moved visibly; early layout noise gets a wider deadband. */
const RETARGET_EPS_PT = 0.3;
const RETARGET_EARLY_EPS_PT = 1.5;
const RETARGET_EARLY_MS = 120;
/** The composer placeholder may return once the clone's left edge has cleared the field. */
const LAUNCH_HIDE_MS = 120;

/** The footer slot a send reserves (`36pt` while Throw hands off to the run) and the bottom padding inside an SMS row. */
const PIP_THROW_RESERVED_FOOTER_HEIGHT = 36;
const SMS_ROW_BOTTOM_PAD = 1.5;
/** A cluster-leading bubble's top padding; used only for the conservative short-content estimate. */
const SMS_ROW_LEAD_PAD = 14;

/** Identity token of one isolated persona surface's Throw + Morph state. */
export interface SmsThrowSurface {
  readonly label: string;
}

/** The primary workspace persona surface. Split panes receive tokens of their own. */
export const primarySmsThrowSurface: SmsThrowSurface = { label: "primary" };

export function createSmsThrowSurface(label: string): SmsThrowSurface {
  return { label };
}

interface SmsThrowSurfaceState {
  flights: Signal<SmsThrowFlight[]>;
  flyingIds: Signal<ReadonlySet<string>>;
  /** True briefly right after a flight launches so the composer placeholder does not collide with the lifting text. */
  launching: Signal<boolean>;
  launchHideTimer: ReturnType<typeof setTimeout> | undefined;
  /** Rows that launched via Throw + Morph in this conversation so `useSmsBubbleEntrance` skips them. */
  thrownIds: Set<string>;
  layerRoot: ViewRef | undefined;
  composerInput: ViewRef | undefined;
  paneWidth: number;
  paneHeight: number;
  cachedOrigin: ThrowRect | undefined;
  originMeasuring: boolean;
  originDirty: boolean;
  bubbleNodes: Map<string, ViewRef>;
  /** The list's animated scroll offset, registered by this surface — read once per flight, at measure time. */
  scrollFeed: AnimatedValue | undefined;
  scrollMetrics: { offset: number; maxOffset: number; contentHeight: number; viewportHeight: number; lastEventAt: number };
  composerInputMetrics: { frameHeight: number; restHeight: number };
  pendingSendInputSnapshot: { frameHeight: number; restHeight: number } | undefined;
  /** This list's current bottom padding (`foot().end`), mirrored by its chat pane. */
  throwFootEnd: number;
  /** This persona surface's currently laid-out working-footer slot: 0 at rest, 36 while reserved. */
  throwWorkingFooterHeight: number;
  composerShrinkListener: ((shrink: number) => void) | undefined;
}

function createSmsThrowSurfaceState(): SmsThrowSurfaceState {
  return {
    flights: signal<SmsThrowFlight[]>([]),
    flyingIds: signal<ReadonlySet<string>>(new Set()),
    launching: signal(false),
    launchHideTimer: undefined,
    thrownIds: new Set<string>(),
    layerRoot: undefined,
    composerInput: undefined,
    paneWidth: 760,
    paneHeight: 560,
    cachedOrigin: undefined,
    originMeasuring: false,
    originDirty: false,
    bubbleNodes: new Map<string, ViewRef>(),
    scrollFeed: undefined,
    scrollMetrics: { offset: 0, maxOffset: 0, contentHeight: 0, viewportHeight: 0, lastEventAt: 0 },
    composerInputMetrics: { frameHeight: 0, restHeight: 0 },
    pendingSendInputSnapshot: undefined,
    throwFootEnd: 0,
    throwWorkingFooterHeight: 0,
    composerShrinkListener: undefined,
  };
}

/** State lives behind a WeakMap: a closed split pane's token can be collected with its view. */
const surfaceStates = new WeakMap<SmsThrowSurface, SmsThrowSurfaceState>();

function surfaceState(surface: SmsThrowSurface = primarySmsThrowSurface): SmsThrowSurfaceState {
  let state = surfaceStates.get(surface);
  if (!state) {
    state = createSmsThrowSurfaceState();
    surfaceStates.set(surface, state);
  }
  return state;
}

const telemetry: ThrowTelemetry[] = [];

/** Harness-only artificial slot-measure latency, so regression tests exercise the real 1–2 frame layout race. */
let measureDelayForHarness = 0;

export function setSmsThrowMeasureDelayForHarness(ms: number) {
  measureDelayForHarness = Math.max(0, Math.min(200, ms));
}

export const activeThrowFlights = (surface?: SmsThrowSurface) => surfaceState(surface).flights();

export function isSmsThrowLaunching(surface?: SmsThrowSurface): boolean {
  return surfaceState(surface).launching();
}

export function isSmsBubbleFlying(rowId: string, surface?: SmsThrowSurface): boolean {
  return surfaceState(surface).flyingIds().has(rowId);
}

export function wasSmsBubbleThrown(rowId: string, surface?: SmsThrowSurface): boolean {
  return surfaceState(surface).thrownIds.has(rowId);
}

export function smsThrowTelemetry(): readonly ThrowTelemetry[] {
  return telemetry;
}

export function clearSmsThrowTelemetry() {
  telemetry.length = 0;
}

function smsColumnWidth(state: SmsThrowSurfaceState) {
  return Math.min(Math.max(200, state.paneWidth - 48), 720);
}

/** The single width basis shared by throw estimation and `UserRow`'s pre-layout fold decision. */
export function currentSmsBubbleInnerWidth(surface?: SmsThrowSurface) {
  return Math.max(40, Math.floor(smsColumnWidth(surfaceState(surface)) * 0.72) - 2 * BUBBLE_PAD_X);
}

/** The net upward displacement estimated for one in-flight user bubble, after the composer collapse. */
export function smsThrowNetDisplacement(rowId: string, surface?: SmsThrowSurface): number | undefined {
  return untracked(surfaceState(surface).flights).find((flight) => flight.id === rowId)?.netDisplacement;
}

/** Mirrors the message bar input's current and resting frame heights. */
export function noteSmsComposerInputMetrics(frameHeight: number, restHeight: number, surface?: SmsThrowSurface) {
  const state = surfaceState(surface);
  state.composerInputMetrics.frameHeight = Math.max(0, frameHeight);
  state.composerInputMetrics.restHeight = Math.max(0, restHeight);
}

/**
 * Captures the input height in the send press's own turn, before the cleared
 * draft can resize it. Harnesses and direct `send()` calls fall back to the
 * continuously mirrored metrics above.
 */
export function captureSmsComposerSendSnapshot(frameHeight: number, restHeight: number, surface?: SmsThrowSurface) {
  const state = surfaceState(surface);
  const snapshot = { frameHeight: Math.max(0, frameHeight), restHeight: Math.max(0, restHeight) };
  state.pendingSendInputSnapshot = snapshot;
  queueMicrotask(() => {
    if (state.pendingSendInputSnapshot === snapshot) state.pendingSendInputSnapshot = undefined;
  });
}

/** Mirrors the conversation list's composer-dependent bottom padding. */
export function noteThrowFootEnd(end: number, surface?: SmsThrowSurface) {
  surfaceState(surface).throwFootEnd = Math.max(0, end);
}

export function noteThrowWorkingFooterHeight(height: number, surface?: SmsThrowSurface) {
  surfaceState(surface).throwWorkingFooterHeight = Math.max(0, height);
}

/** The chat pane's one listener for a synchronous composer-collapse prediction. */
export function registerSmsThrowComposerShrinkListener(listener: ((shrink: number) => void) | undefined, surface?: SmsThrowSurface) {
  const state = surfaceState(surface);
  state.composerShrinkListener = listener;
  return () => {
    if (state.composerShrinkListener === listener) state.composerShrinkListener = undefined;
  };
}

export function setThrowPaneSize(width: number, height: number, surface?: SmsThrowSurface) {
  const state = surfaceState(surface);
  const widthChanged = state.paneWidth > 0 && width > 0 && Math.abs(width - state.paneWidth) > 2;
  if (width > 0) state.paneWidth = width;
  if (height > 0) state.paneHeight = height;
  if (widthChanged && untracked(state.flights).length > 0) {
    // Window width changed mid-flight (line wraps could shift): finish cleanly.
    cancelAllSmsThrows(surface);
  }
  refreshComposerOrigin(state);
}

export function registerThrowLayerRoot(node: ViewRef | undefined, surface?: SmsThrowSurface) {
  const state = surfaceState(surface);
  state.layerRoot = node;
  if (node) refreshComposerOrigin(state);
  else cancelAllSmsThrows(surface);
}

export function registerThrowComposerInput(node: ViewRef | undefined, surface?: SmsThrowSurface) {
  const state = surfaceState(surface);
  state.composerInput = node;
  if (node) refreshComposerOrigin(state);
  else state.cachedOrigin = undefined;
}

export function notifyThrowComposerLayout(surface?: SmsThrowSurface) {
  refreshComposerOrigin(surfaceState(surface));
}

/** Registers the conversation list's animated scroll offset so each flight can
 * read the exact scroll position once, in the same batch as its single slot measure. */
export function registerThrowScrollValue(value: AnimatedValue | undefined, surface?: SmsThrowSurface) {
  surfaceState(surface).scrollFeed = value;
}

/** Clears the registration only if it still names this feed (a retiring list
 * must not unregister its replacement). */
export function unregisterThrowScrollValue(value: AnimatedValue, surface?: SmsThrowSurface) {
  const state = surfaceState(surface);
  if (state.scrollFeed === value) state.scrollFeed = undefined;
}

/**
 * Mirrors the conversation list's scroll metrics (already flowing into the chat
 * pane's own `onScroll` — zero extra bridge cost). Content-height growth and
 * scroll movement both shift the bubble slot on screen; because each flight
 * keeps the slot's scroll-invariant bottom content position, retargeting here
 * is pure arithmetic — never another `measure()`.
 */
export function noteThrowScrollMetrics(offsetY: number, contentHeight: number, viewportHeight: number, surface?: SmsThrowSurface) {
  const state = surfaceState(surface);
  const scrollMetrics = state.scrollMetrics;
  scrollMetrics.offset = offsetY;
  scrollMetrics.contentHeight = contentHeight;
  scrollMetrics.viewportHeight = viewportHeight;
  scrollMetrics.maxOffset = Math.max(0, contentHeight - viewportHeight);
  scrollMetrics.lastEventAt = Date.now();
  const active = untracked(state.flights);
  if (active.length === 0) return;
  // Aim each flight at where its slot will REST (`invariant - maxOffset`), not
  // at where the scroll happens to be this frame: a send in a Pip conversation
  // always ends bottom-pinned, so the spring's target is static through the
  // native scroll animation — it converges once, uninterrupted, instead of
  // chasing a moving target. Only genuine growth of the scrollable content
  // (a burst sibling, a streaming reply) moves the resting slot and retargets.
  for (const flight of active) {
    if (flight.finished || flight.cancelled || !flight.hasMeasuredTarget || flight.targetShifted) continue;
    retargetFlight(state, flight, flight.targetX, flight.invariantY - scrollMetrics.maxOffset);
  }
}

/** True while the list is mid-scroll: events flow at scrollEventThrottle
 * granularity, so a short quiet gap means the scroll has come to rest. */
const SCROLL_QUIET_MS = 90;
function scrollAtRest(state: SmsThrowSurfaceState): boolean {
  const scrollMetrics = state.scrollMetrics;
  return scrollMetrics.lastEventAt === 0 || Date.now() - scrollMetrics.lastEventAt > SCROLL_QUIET_MS;
}

function refreshComposerOrigin(state: SmsThrowSurfaceState) {
  if (!state.layerRoot || !state.composerInput) return;
  if (state.originMeasuring) {
    state.originDirty = true;
    return;
  }
  const root = state.layerRoot;
  const input = state.composerInput;
  state.originMeasuring = true;
  void Promise.all([root.measure(), input.measure()])
    .then(([rootBox, inputBox]) => {
      state.originMeasuring = false;
      if (root === state.layerRoot && input === state.composerInput && rootBox && inputBox && inputBox.bounds.size.width > 0) {
        state.cachedOrigin = {
          x: inputBox.pagePosition.x - rootBox.pagePosition.x,
          y: inputBox.pagePosition.y - rootBox.pagePosition.y,
          width: inputBox.bounds.size.width,
          height: inputBox.bounds.size.height,
        };
      }
      if (state.originDirty) {
        state.originDirty = false;
        refreshComposerOrigin(state);
      }
    })
    .catch(() => {
      state.originMeasuring = false;
      state.originDirty = false;
    });
}

export function registerThrowBubbleNode(rowId: string, node: ViewRef | undefined, surface?: SmsThrowSurface) {
  if (!node) return;
  const state = surfaceState(surface);
  state.bubbleNodes.set(rowId, node);
  const flight = untracked(state.flights).find((f) => f.id === rowId);
  if (flight) scheduleTargetMeasure(state, flight);
  return () => {
    if (state.bubbleNodes.get(rowId) === node) state.bubbleNodes.delete(rowId);
  };
}

/**
 * A row landed or grew above this flight's real slot. Scrolling alone never
 * changes the slot's content-coordinate `invariantY`, but insertion above it
 * does — so the flight gets one lightweight re-measure and its native springs
 * bend onto the pushed-down seat instead of landing on the inserted row.
 * Ordinary flights keep their two-measure ceiling: this is armed only by an
 * actual transcript change before the target row.
 */
export function invalidateSmsThrowTarget(rowId: string, surface?: SmsThrowSurface) {
  const state = surfaceState(surface);
  const flight = untracked(state.flights).find((f) => f.id === rowId);
  if (!flight || flight.finished || flight.cancelled) return;
  if (!flight.hasMeasuredTarget && !flight.measuringTarget) return;
  flight.targetShifted = true;
  flight.measureConfirmed = false;
  flight.measureAttempts = Math.min(flight.measureAttempts, 1);
  if (flight.measuringTarget) flight.remeasureAfterInflight = true;
  else scheduleTargetMeasure(state, flight);
}

/** Measures the real bubble slot one frame after mount, then confirms it once
 * on the next frame. The first read bends the already-running estimate spring
 * onto the exact slot with its velocity intact; the confirmation catches a
 * bottom-follow scroll correction that can race the first read and otherwise
 * leaves `measuredBottom + scrollY` inconsistent. Never a per-frame loop: two
 * reads are the ceiling a healthy row ever reaches. */
function scheduleTargetMeasure(state: SmsThrowSurfaceState, flight: SmsThrowFlight) {
  if (flight.measureScheduled || flight.measureConfirmed || flight.cancelled || flight.finished) return;
  if (flight.hasMeasuredTarget && flight.measureAttempts >= 2) return;
  flight.measureScheduled = true;
  const measure = () => {
    flight.measureScheduled = false;
    measureFlightTarget(state, flight);
  };
  if (measureDelayForHarness > 0 && !flight.hasMeasuredTarget) setTimeout(measure, measureDelayForHarness);
  else requestAnimationFrame(measure);
}

function measureFlightTarget(state: SmsThrowSurfaceState, flight: SmsThrowFlight) {
  if (flight.measuringTarget || flight.measureConfirmed || flight.cancelled || flight.finished) return;
  const root = state.layerRoot;
  const node = state.bubbleNodes.get(flight.id);
  if (!root || !node) return;
  flight.measuringTarget = true;
  flight.measureAttempts++;
  flight.measures++;
  const scrollMetrics = state.scrollMetrics;
  const scrollRead = state.scrollFeed ? state.scrollFeed.getValue() : Promise.resolve(scrollMetrics.offset);
  void Promise.all([root.measure(), node.measure(), scrollRead])
    .then(([rootBox, bubbleBox, scrollY]) => {
      flight.measuringTarget = false;
      if (flight.cancelled || flight.finished) return;
      if (!rootBox || !bubbleBox || bubbleBox.bounds.size.width <= 0) {
        // Row not laid out yet — one retry next frame, never a per-frame loop.
        if (flight.measureAttempts < 2) scheduleTargetMeasure(state, flight);
        return;
      }
      const firstMeasure = !flight.hasMeasuredTarget;
      const mayPredateShift = flight.remeasureAfterInflight;
      flight.remeasureAfterInflight = false;
      if (mayPredateShift) {
        // This read crossed the bridge beside the insertion and may still name
        // the slot where it was before it. Do not let it become the invariant:
        // the next read is the first one known to be after the push-down.
        flight.measureConfirmed = false;
        flight.measureAttempts = Math.min(flight.measureAttempts, 1);
        scheduleTargetMeasure(state, flight);
        return;
      }
      const measuredX = bubbleBox.pagePosition.x - rootBox.pagePosition.x;
      const measuredY = bubbleBox.pagePosition.y - rootBox.pagePosition.y;
      const wasShifted = flight.targetShifted;
      flight.targetShifted = false;
      flight.targetWidth = bubbleBox.bounds.size.width;
      flight.targetHeight = bubbleBox.bounds.size.height;
      flight.clipInset.set(Math.max(0, flight.unitWidth - flight.targetWidth));
      // Scroll-invariant content bottom: measuredBottom + scrollY at the same
      // instant. As the list scrolls, the slot bottom's on-screen position is
      // always `invariantY - offset` — every later scroll event retargets with math.
      const measuredBottom = measuredY + flight.targetHeight;
      flight.invariantY = measuredBottom + scrollY;
      flight.hasMeasuredTarget = true;
      retargetFlight(state, flight, measuredX + flight.targetWidth - flight.unitWidth, flight.invariantY - scrollMetrics.maxOffset, firstMeasure || wasShifted);
      if (firstMeasure) scheduleTargetMeasure(state, flight);
      else flight.measureConfirmed = true;
    })
    .catch(() => {
      flight.measuringTarget = false;
    });
}

function armSettleClock(state: SmsThrowSurfaceState, flight: SmsThrowFlight) {
  clearTimeout(flight.finishTimer);
  flight.finishTimer = setTimeout(() => settleFlight(state, flight), SETTLE_MS);
}

/** Starts or seamlessly retargets the native flight springs. Re-invoking
 * `spring()` interrupts the running one on the UI thread — the arc bends toward
 * its corrected slot with its velocity intact, never a per-frame JS loop. */
function retargetFlight(state: SmsThrowSurfaceState, flight: SmsThrowFlight, x: number, y: number, force = false) {
  if (flight.cancelled || flight.finished) return;
  const eps = Date.now() - flight.startedAt < RETARGET_EARLY_MS ? RETARGET_EARLY_EPS_PT : RETARGET_EPS_PT;
  if (Math.abs(x - flight.targetX) < eps && Math.abs(y - flight.targetY) < eps) {
    // A measurement that confirms the estimate still has to start the settle
    // clock: the launch's own clock is deliberately left unarmed until then.
    if (force) armSettleClock(state, flight);
    return;
  }
  clearTimeout(flight.fallbackTimer);
  flight.fallbackTimer = undefined;
  const isRetarget = flight.springSeq > 0;
  flight.targetX = x;
  flight.targetY = y;
  if (isRetarget) flight.retargets++;
  flight.springSeq++;
  void flight.tx.spring(x, THROW_SPRING_X);
  void flight.ty.spring(y, THROW_SPRING_Y);
  // Land once the spring has had its visual settle window. Retargets (burst,
  // streaming growth) reset the clock; a list still scrolling holds the handoff
  // until it rests, because only then does the real bubble arrive at the resting
  // slot the clone has been covering.
  armSettleClock(state, flight);
}

function settleFlight(state: SmsThrowSurfaceState, flight: SmsThrowFlight) {
  if (flight.cancelled || flight.finished) return;
  if (flight.targetShifted || flight.measuringTarget || flight.measureScheduled || !scrollAtRest(state)) {
    clearTimeout(flight.finishTimer);
    flight.finishTimer = setTimeout(() => settleFlight(state, flight), 40);
    return;
  }
  // A reader who scrolled away from the bottom mid-flight leaves the bubble
  // resting where the scroll stopped, not at the bottom pin: aim there once —
  // the scroll is quiet, so this is the final retarget.
  const scrollMetrics = state.scrollMetrics;
  if (
    flight.hasMeasuredTarget &&
    scrollMetrics.maxOffset - scrollMetrics.offset > 4 &&
    Math.abs(flight.targetY - (flight.invariantY - scrollMetrics.offset)) > RETARGET_EPS_PT
  ) {
    retargetFlight(state, flight, flight.targetX, flight.invariantY - scrollMetrics.offset, true);
    return;
  }
  // The quiet-target window is a minimum, not a license to cut the controlled
  // fallback short. Read the compositor position once at handoff; if the last
  // fraction of the spring is still in flight, check again shortly rather than
  // visibly snapping the bubble down into its seat.
  void Promise.all([flight.tx.getValue(), flight.ty.getValue()])
    .then(([x, y]) => {
      if (flight.cancelled || flight.finished) return;
      if (Math.hypot(x - flight.targetX, y - flight.targetY) > 0.3) {
        clearTimeout(flight.finishTimer);
        flight.finishTimer = setTimeout(() => settleFlight(state, flight), 32);
        return;
      }
      finishFlight(state, flight);
    })
    .catch(() => finishFlight(state, flight));
}

function finishFlight(state: SmsThrowSurfaceState, flight: SmsThrowFlight) {
  if (flight.finished || flight.cancelled) return;
  flight.finished = true;
  clearTimeout(flight.finishTimer);
  clearTimeout(flight.maxTimer);
  clearTimeout(flight.fallbackTimer);
  cancelAnimationFrame(flight.clipStartFrame);
  flight.clipStartFrame = undefined;
  const now = Date.now();
  // Snap every channel to its exact final value in the same frame the clone is
  // removed and the real bubble revealed — because the target tracks the slot's
  // live position arithmetically, the real bubble is always exactly there.
  flight.tx.set(flight.targetX);
  flight.ty.set(flight.targetY);
  flight.bgOpacity.set(1);
  flight.whiteTextOpacity.set(1);
  flight.darkTextOpacity.set(0);
  flight.tailOpacity.set(1);
  flight.scale.set(1);
  if (flight.targetWidth > 0) flight.clipInset.set(Math.max(0, flight.unitWidth - flight.targetWidth));
  telemetry.push({
    id: flight.id,
    originX: Math.round(flight.startX * 10) / 10,
    originY: Math.round(flight.startY * 10) / 10,
    targetX: Math.round(flight.targetX * 10) / 10,
    targetY: Math.round(flight.targetY * 10) / 10,
    landX: Math.round(flight.targetX * 10) / 10,
    landY: Math.round(flight.targetY * 10) / 10,
    errorPt: 0,
    durationMs: Math.max(0, now - flight.startedAt),
    frames: 0,
    movedX: Math.round((flight.targetX - flight.startX) * 10) / 10,
    movedY: Math.round((flight.targetY - flight.startY) * 10) / 10,
    unitWidth: Math.round(flight.unitWidth * 10) / 10,
    targetWidth: Math.round(flight.targetWidth * 10) / 10,
    targetHeight: Math.round(flight.targetHeight * 10) / 10,
    measures: flight.measures,
    retargets: flight.retargets,
  });
  if (telemetry.length > 64) telemetry.splice(0, telemetry.length - 64);
  const id = flight.id;
  batch(() => {
    state.flyingIds.update((prev) => {
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
    state.flights.update((prev) => prev.filter((f) => f.id !== id));
  });
}

/** Starts the uniform scale, capsule opacity, ink crossfades and tail fade —
 * all native keyframes/timings on the UI thread, started the instant Enter is
 * pressed so the very first frame is already alive. */
function startMorphAnimations(flight: SmsThrowFlight) {
  const easeOutCubic = Easing.out(Easing.cubic);
  const easeOutQuad = Easing.out(Easing.quad);
  // 0.98 → 0.84 as the throw gathers itself, then one uniform spring home.
  // There is deliberately no scaleX/scaleY split: glyphs keep their shapes.
  void Animated.sequence([
    Animated.timing(flight.scale, { toValue: SCALE_CONTRACT, duration: SCALE_CONTRACT_MS, easing: easeOutCubic }),
    Animated.spring(flight.scale, { toValue: 1, ...SCALE_SPRING }),
  ]).start();
  void flight.bgOpacity.timing(1, { duration: BG_OPACITY_MS, easing: easeOutQuad });
  void flight.darkTextOpacity.timing(0, { duration: DARK_TEXT_OUT_MS, easing: easeOutCubic });
  void flight.whiteTextOpacity.timing(1, {
    duration: WHITE_TEXT_IN_END_MS - WHITE_TEXT_IN_DELAY_MS,
    delay: WHITE_TEXT_IN_DELAY_MS,
    easing: easeOutCubic,
  });
  void flight.tailOpacity.timing(1, { duration: TAIL_IN_MS, easing: easeOutQuad });
}

/** The conservative resting bottom of the new bubble before its row has laid out. */
function estimateRestingBubbleBottom(state: SmsThrowSurfaceState, estimatedHeight: number, composerShrink: number) {
  const scrollMetrics = state.scrollMetrics;
  const viewport = scrollMetrics.viewportHeight || state.paneHeight;
  const footAfter = Math.max(0, state.throwFootEnd - composerShrink);
  const pinnedBottom = viewport - footAfter - PIP_THROW_RESERVED_FOOTER_HEIGHT - SMS_ROW_BOTTOM_PAD;
  if (scrollMetrics.contentHeight <= 0) return Math.max(48, pinnedBottom);
  // In a short, unpinned conversation the padding under the list does not push
  // the rows: estimate the slot from the footer's current content position
  // instead. When the content does fill the viewport, the pinned bottom is the
  // higher of the two and correctly wins the min.
  const footerTop = scrollMetrics.contentHeight - Math.max(state.throwFootEnd, footAfter) - state.throwWorkingFooterHeight;
  const flowingBottom = footerTop + estimatedHeight + SMS_ROW_LEAD_PAD;
  return Math.max(48, Math.min(pinnedBottom, flowingBottom));
}

/**
 * Launches a Throw + Morph flight synchronously inside the send `batch()`.
 * The morph and the native flight springs start immediately — never a
 * first-frame stall or a parked takeoff — toward a conservative same-direction
 * estimate; the exact slot measurement then bends the in-flight springs with
 * their velocity intact. Returns `true` when the flight started (caller's real
 * bubble stays hidden until handoff); `false` under reduced motion.
 */
export function launchSmsThrow(rowId: string, text: string, opts?: { folded?: boolean; surface?: SmsThrowSurface }): boolean {
  if (untracked(reduceMotion)) return false;
  const state = surfaceState(opts?.surface);
  if (!text.trim() || !state.layerRoot) return false;

  const colW = smsColumnWidth(state);
  const colLeft = Math.max(24, (state.paneWidth - colW) / 2);
  const maxWidth = Math.floor(colW * 0.72);

  const origin: ThrowRect = state.cachedOrigin ?? {
    x: colLeft + 16,
    y: Math.max(48, state.paneHeight - 104),
    width: Math.max(120, colW - 52),
    height: 32,
  };

  const snapshot = state.pendingSendInputSnapshot;
  state.pendingSendInputSnapshot = undefined;
  const inputFrameHeight = snapshot?.frameHeight || state.composerInputMetrics.frameHeight || origin.height;
  const inputRestHeight = snapshot?.restHeight || state.composerInputMetrics.restHeight || inputFrameHeight;
  const composerShrink = Math.max(0, inputFrameHeight - inputRestHeight);
  // The composer bottom is stable as a multiline field grows and shrinks in the
  // docked bar, so the cached bottom remains the right lift-off line even when
  // the clear happens in this same commit.
  const originRight = origin.x + origin.width + BUBBLE_PAD_X;
  const originBottom = origin.y + origin.height;

  // Let the list shrink its composer padding in the caller's same batch. This
  // is what turns insertion-plus-collapse into one net scroll rather than a
  // down-then-up double jump.
  if (composerShrink > 0.5) state.composerShrinkListener?.(composerShrink);

  const folded = Boolean(opts?.folded);
  const fontScale = readingSize() / FONT_SIZES.reading.default;
  const estimate = estimateUserBubbleMetrics(text, maxWidth, fontScale, folded);
  const estimatedWidth = Math.min(maxWidth, estimate.width);
  const inputCapsuleWidth = Math.max(32, origin.width + 2 * BUBBLE_PAD_X);
  const unitWidth = Math.max(inputCapsuleWidth, maxWidth);
  const initialInset = Math.max(0, unitWidth - inputCapsuleWidth);
  const netDisplacement = Math.max(0, estimate.height - composerShrink);

  // The throw unit is zero-height: `ty` is the right-bottom anchor itself, so
  // no pre-layout height error can move the lift-off or landing bottom edge.
  const startX = originRight - unitWidth;
  const startY = originBottom;
  const rightRail = colLeft + colW;
  const estTargetX = rightRail - unitWidth;
  const estTargetY = estimateRestingBubbleBottom(state, estimate.height, composerShrink);

  const now = Date.now();
  const flight: SmsThrowFlight = {
    id: rowId,
    text,
    folded,
    origin,
    maxWidth,
    unitWidth,
    inputCapsuleWidth,
    clipInset: signal(initialInset),
    tx: createAnimatedValue(startX),
    ty: createAnimatedValue(startY),
    bgOpacity: createAnimatedValue(0),
    darkTextOpacity: createAnimatedValue(1),
    whiteTextOpacity: createAnimatedValue(0),
    tailOpacity: createAnimatedValue(0),
    scale: createAnimatedValue(SCALE_START),
    startX,
    startY,
    targetX: estTargetX,
    targetY: estTargetY,
    targetWidth: 0,
    targetHeight: 0,
    estimatedWidth,
    estimatedHeight: estimate.height,
    composerShrink,
    netDisplacement,
    hasMeasuredTarget: false,
    startedAt: now,
    measures: 0,
    retargets: 0,
    invariantY: 0,
    measuringTarget: false,
    measureScheduled: false,
    measureAttempts: 0,
    measureConfirmed: false,
    targetShifted: false,
    remeasureAfterInflight: false,
    springSeq: 0,
    finished: false,
    cancelled: false,
  };

  // Start the native animations before publishing the clone: when its view
  // mounts, its channels are already in motion instead of sitting one commit
  // at their initial values. The width morph itself is a native clip-path
  // transition; it is armed one frame after mount so the transition has an
  // initial clip to leave from.
  startMorphAnimations(flight);
  retargetFlight(state, flight, estTargetX, estTargetY, true);
  clearTimeout(flight.finishTimer);
  flight.finishTimer = undefined;

  state.thrownIds.add(rowId);
  clearTimeout(state.launchHideTimer);
  batch(() => {
    state.launching.set(true);
    state.flyingIds.update((prev) => {
      const next = new Set(prev);
      next.add(rowId);
      return next;
    });
    state.flights.update((prev) => [...prev.filter((item) => item.id !== rowId), flight]);
  });
  flight.clipStartFrame = requestAnimationFrame(() => {
    flight.clipStartFrame = undefined;
    if (!flight.cancelled && !flight.finished) flight.clipInset.set(Math.max(0, flight.unitWidth - flight.estimatedWidth));
  });
  state.launchHideTimer = setTimeout(() => {
    state.launchHideTimer = undefined;
    state.launching.set(false);
  }, LAUNCH_HIDE_MS);

  flight.fallbackTimer = setTimeout(() => {
    flight.fallbackTimer = undefined;
    if (!flight.hasMeasuredTarget) retargetFlight(state, flight, estTargetX, estTargetY, true);
  }, MEASURE_FALLBACK_MS);
  if (state.bubbleNodes.has(rowId)) scheduleTargetMeasure(state, flight);
  flight.maxTimer = setTimeout(() => finishFlight(state, flight), MAX_FLIGHT_MS);
  return true;
}

/** Immediately ends all active flights and reveals their real bubbles (session switch, resize, reduce motion). */
export function cancelAllSmsThrows(surface?: SmsThrowSurface) {
  const state = surfaceState(surface);
  clearTimeout(state.launchHideTimer);
  state.launchHideTimer = undefined;
  const active = untracked(state.flights);
  for (const flight of active) {
    flight.cancelled = true;
    clearTimeout(flight.finishTimer);
    clearTimeout(flight.maxTimer);
    clearTimeout(flight.fallbackTimer);
    cancelAnimationFrame(flight.clipStartFrame);
    flight.clipStartFrame = undefined;
  }
  if (active.length === 0 && untracked(state.flyingIds).size === 0 && !untracked(state.launching)) return;
  batch(() => {
    if (untracked(state.launching)) state.launching.set(false);
    if (untracked(state.flyingIds).size > 0) state.flyingIds.set(new Set());
    if (untracked(state.flights).length > 0) state.flights.set([]);
  });
}

/** Resets per-conversation throw tracking when switching conversations. */
export function resetSmsThrows(surface?: SmsThrowSurface) {
  const state = surfaceState(surface);
  cancelAllSmsThrows(surface);
  state.thrownIds.clear();
  state.bubbleNodes.clear();
  state.scrollMetrics.offset = 0;
  state.scrollMetrics.maxOffset = 0;
  state.scrollMetrics.contentHeight = 0;
  state.scrollMetrics.viewportHeight = 0;
  state.scrollMetrics.lastEventAt = 0;
  state.throwWorkingFooterHeight = 0;
  refreshComposerOrigin(state);
}

/** The CSS radius sequence used by the capsule clip, in top-left/top-right/bottom-right/bottom-left order. */
export function smsThrowClipRadii(slot?: { first: boolean; last: boolean }): string {
  if (!slot || (slot.first && slot.last)) return "18px 18px 5px 18px";
  if (slot.first) return "18px 18px 6px 18px";
  if (slot.last) return "18px 6px 5px 18px";
  return "18px 6px 6px 18px";
}

/** The native transition applied to the capsule clip's width. */
export const smsThrowClipTransition = {
  transitionProperty: "clip-path",
  transitionDuration: WIDTH_MORPH_MS,
  transitionTimingFunction: EASE_OUT_CUBIC_CSS,
} as const;
