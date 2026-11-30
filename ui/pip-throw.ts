// Apple iMessage CKThrowAnimationManager-style Throw + Morph engine for
// Personal Agent (Pip SMS) outgoing messages.
//
// Fully compositor-driven choreography — zero per-frame JS:
// 1. Composer input bounds are kept cached in the chat pane's coordinate space
//    whenever the composer lays out or resizes, so pressing Enter captures the
//    exact origin synchronously and clears the input immediately for bursts.
// 2. The real message row mounts at its final full height inside `<List>` with
//    `opacity: 0` while in flight, so the native bottom-follow scroll makes
//    room cleanly without any vertical curtain clipping.
// 3. The instant Enter is pressed, liquid elastic keyframes (`scaleX`,
//    `scaleY`), the blue pill's wrap (`bgScaleX`, `bgOpacity`), ink crossfades,
//    the tail fade and a small momentum-free takeoff all start on the UI
//    thread — no first-frame stall, no rAF loop, no `.set()`. The flight
//    springs never launch toward a guessed width: they start from the first
//    exact slot measurement, so a wide bubble cannot be flung right and snapped
//    back.
// 4. The real bubble's slot is measured once a frame after mount and confirmed
//    once on the next frame (the first read can race bottom-follow's scroll
//    correction). Because a vertical list's content position is
//    scroll-invariant (`measuredY + scrollY` never changes as the list
//    scrolls), every later scroll event retargets the native springs
//    arithmetically — bursts, bottom-follow adjustments and animated returns
//    to bottom are tracked with zero additional `measure()` calls.
// 5. Handoff removes the clone and reveals the real bubble in one `batch()`
//    commit frame the moment the native springs settle (sub-pixel landing,
//    zero flicker, zero ghosting).

import {
  type AnimatedValue,
  batch,
  createAnimatedValue,
  Easing,
  reduceMotion,
  signal,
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
  tx: AnimatedValue;
  ty: AnimatedValue;
  bgOpacity: AnimatedValue;
  darkTextOpacity: AnimatedValue;
  whiteTextOpacity: AnimatedValue;
  tailOpacity: AnimatedValue;
  scaleX: AnimatedValue;
  scaleY: AnimatedValue;
  bgScaleX: AnimatedValue;
  startX: number;
  startY: number;
  targetX: number;
  targetY: number;
  targetWidth: number;
  targetHeight: number;
  hasMeasuredTarget: boolean;
  startedAt: number;
  measures: number;
  retargets: number;
  /** Scroll-invariant content position of the slot (`measuredY + scrollY`). */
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
  finishTimer?: ReturnType<typeof setTimeout>;
  maxTimer?: ReturnType<typeof setTimeout>;
  fallbackTimer?: ReturnType<typeof setTimeout>;
}

/** Matches `UserRow` SMS bubble padding (`px-3.5 py-2` = 14pt horizontal, 8pt vertical). */
const BUBBLE_PAD_X = 14;
const BUBBLE_PAD_Y = 8;

/**
 * Native spring parameters — X converges slightly ahead of Y to carve the natural
 * upward-right iMessage throw arc, settling crisply in ~280–320ms with almost no
 * residual oscillation (ζx ≈ 0.96, ζy ≈ 0.93).
 */
const THROW_SPRING_X = { stiffness: 550, damping: 45, mass: 1 };
const THROW_SPRING_Y = { stiffness: 360, damping: 35, mass: 1 };

/** Blue pill bloom, wrap & text ink crossfade duration (ms). */
const MORPH_MS = 90;
/** The blue capsule blooms by a fixed visual amount, not a percentage of a wide bubble. */
const BG_SCALEX_EXTRA_PT = 14;
const BG_SCALEX_MAX = 1.15;
/** If the row never reaches layout (a virtualized edge case), continue toward the conservative estimate rather than freezing mid-air. */
const MEASURE_FALLBACK_MS = 140;
/** Liquid elastic takeoff: the whole unit tightens slightly, stretches vertically
 * at the rise peak and settles back to 1.0 before landing. */
const SCALE_START = 0.94;
const SCALE_MS = 285;
/** Tail fades in softly during the second half of the arc as the bubble docks right. */
const TAIL_START_MS = 120;
const TAIL_END_MS = 235;
/** Visual settle window (ms) after the slot last moved: with THROW_SPRING_X/Y the
 * arc is visually at rest ~300–340ms after the final retarget (the native
 * spring promise resolves far later — its rest threshold is strict by design —
 * long after the motion has visibly stopped). Handoff waits for a quiet target
 * so the clone never snaps while chasing a scrolling or streaming transcript. */
const SETTLE_MS = 380;
/** Hard safety ceiling (ms) so no orphan clone can ever linger on screen. */
const MAX_FLIGHT_MS = 900;
/** Retarget only when the slot moved visibly; sub-pixel scroll noise is ignored. */
const RETARGET_EPS_PT = 0.3;

const flights = signal<SmsThrowFlight[]>([]);
const flyingIds = signal<ReadonlySet<string>>(new Set());
/** True briefly right after a flight launches so the composer placeholder does not collide with the lifting text. */
const launching = signal(false);
let launchHideTimer: ReturnType<typeof setTimeout> | undefined;
/** Rows that launched via Throw + Morph in this conversation so `useSmsBubbleEntrance` skips them. */
const thrownIds = new Set<string>();
const telemetry: ThrowTelemetry[] = [];

let layerRoot: ViewRef | undefined;
let composerInput: ViewRef | undefined;
let paneWidth = 760;
let paneHeight = 560;
let cachedOrigin: ThrowRect | undefined;
let originMeasuring = false;
let originDirty = false;

const bubbleNodes = new Map<string, ViewRef>();

/** The list's animated scroll offset, registered by the chat pane — read once per flight, at measure time. */
let scrollFeed: AnimatedValue | undefined;
/** Harness-only artificial slot-measure latency, so regression tests exercise the real 1–2 frame layout race. */
let measureDelayForHarness = 0;

export function setSmsThrowMeasureDelayForHarness(ms: number) {
  measureDelayForHarness = Math.max(0, Math.min(200, ms));
}
/** Latest scroll metrics mirrored from the chat pane's own `onScroll` (no extra bridge traffic). */
const scrollMetrics = { offset: 0, maxOffset: 0, lastEventAt: 0 };

export const activeThrowFlights = () => flights();

export function isSmsThrowLaunching(): boolean {
  return launching();
}

export function isSmsBubbleFlying(rowId: string): boolean {
  return flyingIds().has(rowId);
}

export function wasSmsBubbleThrown(rowId: string): boolean {
  return thrownIds.has(rowId);
}

export function smsThrowTelemetry(): readonly ThrowTelemetry[] {
  return telemetry;
}

export function clearSmsThrowTelemetry() {
  telemetry.length = 0;
}

export function setThrowPaneSize(width: number, height: number) {
  const widthChanged = paneWidth > 0 && width > 0 && Math.abs(width - paneWidth) > 2;
  if (width > 0) paneWidth = width;
  if (height > 0) paneHeight = height;
  if (widthChanged && untracked(flights).length > 0) {
    // Window width changed mid-flight (line wraps could shift): finish cleanly.
    cancelAllSmsThrows();
  }
  refreshComposerOrigin();
}

export function registerThrowLayerRoot(node: ViewRef | undefined) {
  layerRoot = node;
  if (node) refreshComposerOrigin();
  else cancelAllSmsThrows();
}

export function registerThrowComposerInput(node: ViewRef | undefined) {
  composerInput = node;
  if (node) refreshComposerOrigin();
  else cachedOrigin = undefined;
}

export function notifyThrowComposerLayout() {
  refreshComposerOrigin();
}

/** Registers the conversation list's animated scroll offset so each flight can
 * read the exact scroll position once, in the same batch as its single slot measure. */
export function registerThrowScrollValue(value: AnimatedValue | undefined) {
  scrollFeed = value;
}

/** Clears the registration only if it still names this feed (a retiring list
 * must not unregister its replacement). */
export function unregisterThrowScrollValue(value: AnimatedValue) {
  if (scrollFeed === value) scrollFeed = undefined;
}

/**
 * Mirrors the conversation list's scroll metrics (already flowing into the chat
 * pane's own `onScroll` — zero extra bridge cost). Content-height growth and
 * scroll movement both shift the bubble slot on screen; because each flight
 * keeps the slot's scroll-invariant content position, retargeting here is pure
 * arithmetic — never another `measure()`.
 */
export function noteThrowScrollMetrics(offsetY: number, contentHeight: number, viewportHeight: number) {
  scrollMetrics.offset = offsetY;
  scrollMetrics.maxOffset = Math.max(0, contentHeight - viewportHeight);
  scrollMetrics.lastEventAt = Date.now();
  const active = untracked(flights);
  if (active.length === 0) return;
  // Aim each flight at where its slot will REST (`invariant - maxOffset`), not
  // at where the scroll happens to be this frame: a send in a Pip conversation
  // always ends bottom-pinned, so the spring's target is static through the
  // native scroll animation — it converges once, uninterrupted, instead of
  // chasing a moving target. Only genuine growth of the scrollable content
  // (a burst sibling, a streaming reply) moves the resting slot and retargets.
  for (const flight of active) {
    if (flight.finished || flight.cancelled || !flight.hasMeasuredTarget || flight.targetShifted) continue;
    retargetFlight(flight, flight.targetX, flight.invariantY - scrollMetrics.maxOffset);
  }
}

/** True while the list is mid-scroll: events flow at scrollEventThrottle
 * granularity, so a short quiet gap means the scroll has come to rest. */
const SCROLL_QUIET_MS = 90;
function scrollAtRest(): boolean {
  return scrollMetrics.lastEventAt === 0 || Date.now() - scrollMetrics.lastEventAt > SCROLL_QUIET_MS;
}

function refreshComposerOrigin() {
  if (!layerRoot || !composerInput) return;
  if (originMeasuring) {
    originDirty = true;
    return;
  }
  const root = layerRoot;
  const input = composerInput;
  originMeasuring = true;
  void Promise.all([root.measure(), input.measure()])
    .then(([rootBox, inputBox]) => {
      originMeasuring = false;
      if (root === layerRoot && input === composerInput && rootBox && inputBox && inputBox.bounds.size.width > 0) {
        cachedOrigin = {
          x: inputBox.pagePosition.x - rootBox.pagePosition.x,
          y: inputBox.pagePosition.y - rootBox.pagePosition.y,
          width: inputBox.bounds.size.width,
          height: inputBox.bounds.size.height,
        };
      }
      if (originDirty) {
        originDirty = false;
        refreshComposerOrigin();
      }
    })
    .catch(() => {
      originMeasuring = false;
      originDirty = false;
    });
}

export function registerThrowBubbleNode(rowId: string, node: ViewRef | undefined) {
  if (!node) return;
  bubbleNodes.set(rowId, node);
  const flight = untracked(flights).find((f) => f.id === rowId);
  if (flight) scheduleTargetMeasure(flight);
  return () => {
    if (bubbleNodes.get(rowId) === node) bubbleNodes.delete(rowId);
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
export function invalidateSmsThrowTarget(rowId: string) {
  const flight = untracked(flights).find((f) => f.id === rowId);
  if (!flight || flight.finished || flight.cancelled) return;
  if (!flight.hasMeasuredTarget && !flight.measuringTarget) return;
  flight.targetShifted = true;
  flight.measureConfirmed = false;
  flight.measureAttempts = Math.min(flight.measureAttempts, 1);
  if (flight.measuringTarget) flight.remeasureAfterInflight = true;
  else scheduleTargetMeasure(flight);
}

/** Measures the real bubble slot one frame after mount, then confirms it once
 * on the next frame. The first read bends the already-running estimate spring
 * onto the exact slot with its velocity intact; the confirmation catches a
 * bottom-follow scroll correction that can race the first read and otherwise
 * leaves `measuredY + scrollY` inconsistent. Never a per-frame loop: two reads
 * are the ceiling a healthy row ever reaches. */
function scheduleTargetMeasure(flight: SmsThrowFlight) {
  if (flight.measureScheduled || flight.measureConfirmed || flight.cancelled || flight.finished) return;
  if (flight.hasMeasuredTarget && flight.measureAttempts >= 2) return;
  flight.measureScheduled = true;
  const measure = () => {
    flight.measureScheduled = false;
    measureFlightTarget(flight);
  };
  if (measureDelayForHarness > 0 && !flight.hasMeasuredTarget) setTimeout(measure, measureDelayForHarness);
  else requestAnimationFrame(measure);
}

function measureFlightTarget(flight: SmsThrowFlight) {
  if (flight.measuringTarget || flight.measureConfirmed || flight.cancelled || flight.finished) return;
  const root = layerRoot;
  const node = bubbleNodes.get(flight.id);
  if (!root || !node) return;
  flight.measuringTarget = true;
  flight.measureAttempts++;
  flight.measures++;
  const scrollRead = scrollFeed ? scrollFeed.getValue() : Promise.resolve(scrollMetrics.offset);
  void Promise.all([root.measure(), node.measure(), scrollRead])
    .then(([rootBox, bubbleBox, scrollY]) => {
      flight.measuringTarget = false;
      if (flight.cancelled || flight.finished) return;
      if (!rootBox || !bubbleBox || bubbleBox.bounds.size.width <= 0) {
        // Row not laid out yet — one retry next frame, never a per-frame loop.
        if (flight.measureAttempts < 2) scheduleTargetMeasure(flight);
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
        scheduleTargetMeasure(flight);
        return;
      }
      const measuredX = bubbleBox.pagePosition.x - rootBox.pagePosition.x;
      const measuredY = bubbleBox.pagePosition.y - rootBox.pagePosition.y;
      const wasShifted = flight.targetShifted;
      flight.targetShifted = false;
      flight.targetWidth = bubbleBox.bounds.size.width;
      flight.targetHeight = bubbleBox.bounds.size.height;
      // Scroll-invariant content position: measuredY + scrollY at the same
      // instant. As the list scrolls, the slot's on-screen position is always
      // `invariantY - offset` — every later scroll event retargets with math.
      flight.invariantY = measuredY + scrollY;
      flight.hasMeasuredTarget = true;
      retargetFlight(flight, measuredX, flight.invariantY - scrollMetrics.maxOffset, firstMeasure || wasShifted);
      if (firstMeasure) scheduleTargetMeasure(flight);
      else flight.measureConfirmed = true;
    })
    .catch(() => {
      flight.measuringTarget = false;
    });
}

/** Starts or seamlessly retargets the native flight springs. Re-invoking
 * `spring()` interrupts the running one on the UI thread — the arc bends toward
 * its corrected slot with no JS per frame and no visible restart. */
function retargetFlight(flight: SmsThrowFlight, x: number, y: number, force = false) {
  if (flight.cancelled || flight.finished) return;
  if (!force && Math.abs(x - flight.targetX) < RETARGET_EPS_PT && Math.abs(y - flight.targetY) < RETARGET_EPS_PT) return;
  clearTimeout(flight.fallbackTimer);
  flight.fallbackTimer = undefined;
  const isRetarget = flight.springSeq > 0;
  flight.targetX = x;
  flight.targetY = y;
  if (isRetarget) flight.retargets++;
  flight.springSeq++;
  clearTimeout(flight.finishTimer);
  void flight.tx.spring(x, THROW_SPRING_X);
  void flight.ty.spring(y, THROW_SPRING_Y);
  // Land once the spring has had its visual settle window. Retargets (burst,
  // streaming growth) reset the clock; a list still scrolling holds the handoff
  // until it rests, because only then does the real bubble arrive at the resting
  // slot the clone has been covering.
  clearTimeout(flight.finishTimer);
  flight.finishTimer = setTimeout(() => settleFlight(flight), SETTLE_MS);
}

function settleFlight(flight: SmsThrowFlight) {
  if (flight.cancelled || flight.finished) return;
  if (flight.targetShifted || flight.measuringTarget || flight.measureScheduled || !scrollAtRest()) {
    clearTimeout(flight.finishTimer);
    flight.finishTimer = setTimeout(() => settleFlight(flight), 40);
    return;
  }
  // A reader who scrolled away from the bottom mid-flight leaves the bubble
  // resting where the scroll stopped, not at the bottom pin: aim there once —
  // the scroll is quiet, so this is the final retarget.
  if (
    flight.hasMeasuredTarget &&
    scrollMetrics.maxOffset - scrollMetrics.offset > 4 &&
    Math.abs(flight.targetY - (flight.invariantY - scrollMetrics.offset)) > RETARGET_EPS_PT
  ) {
    retargetFlight(flight, flight.targetX, flight.invariantY - scrollMetrics.offset, true);
    return;
  }
  finishFlight(flight);
}

function finishFlight(flight: SmsThrowFlight) {
  if (flight.finished || flight.cancelled) return;
  flight.finished = true;
  clearTimeout(flight.finishTimer);
  clearTimeout(flight.maxTimer);
  clearTimeout(flight.fallbackTimer);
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
  flight.scaleX.set(1);
  flight.scaleY.set(1);
  flight.bgScaleX.set(1);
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
    measures: flight.measures,
    retargets: flight.retargets,
  });
  if (telemetry.length > 64) telemetry.splice(0, telemetry.length - 64);
  const id = flight.id;
  batch(() => {
    flyingIds.update((prev) => {
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
    flights.update((prev) => prev.filter((f) => f.id !== id));
  });
}

/** Starts the elastic deformation, pill wrap, ink crossfades and tail fade —
 * all native keyframes/timings on the UI thread, started the instant Enter is
 * pressed so the very first frame is already alive. */
function startMorphAnimations(flight: SmsThrowFlight) {
  const easeOutCubic = Easing.out(Easing.cubic);
  const easeInOutCubic = Easing.inOut(Easing.cubic);
  // Liquid vertical stretch: tightens at takeoff, peaks ~1.05 at the rise's
  // acceleration peak (~108ms), dips a hair below 1 and settles exactly at 1.
  void flight.scaleY.keyframes(
    [
      { offset: 0, value: SCALE_START, easing: easeOutCubic },
      { offset: 0.38, value: 1.05, easing: easeInOutCubic },
      { offset: 0.72, value: 0.997, easing: easeOutCubic },
      { offset: 1, value: 1 },
    ],
    { duration: SCALE_MS },
  );
  // Counter-squash: the width stays slightly narrow through the stretch, then
  // returns to 1.0 with the faintest organic overshoot.
  void flight.scaleX.keyframes(
    [
      { offset: 0, value: SCALE_START, easing: easeOutCubic },
      { offset: 0.38, value: 0.976, easing: easeInOutCubic },
      { offset: 0.72, value: 1.004, easing: easeOutCubic },
      { offset: 1, value: 1 },
    ],
    { duration: SCALE_MS },
  );
  // The blue capsule blooms slightly wider than the words and hugs them within
  // MORPH_MS — never the whole empty input row.
  void flight.bgScaleX.timing(1, { duration: MORPH_MS, easing: easeOutCubic });
  void flight.bgOpacity.timing(1, { duration: MORPH_MS, easing: easeOutCubic });
  void flight.whiteTextOpacity.timing(1, { duration: MORPH_MS, easing: easeOutCubic });
  void flight.darkTextOpacity.timing(0, { duration: MORPH_MS, easing: easeOutCubic });
  void flight.tailOpacity.timing(1, {
    duration: TAIL_END_MS - TAIL_START_MS,
    delay: TAIL_START_MS,
    easing: Easing.out(Easing.quad),
  });
}

/**
 * Launches a Throw + Morph flight synchronously inside the send `batch()`.
 * The morph and the native flight springs start immediately — never a
 * first-frame stall or a parked takeoff — toward a conservative same-direction
 * estimate; the exact slot measurement then bends the in-flight springs with
 * their velocity intact. Returns `true` when the flight started (caller's real
 * bubble stays hidden until handoff); `false` under reduced motion.
 */
export function launchSmsThrow(rowId: string, text: string, opts?: { folded?: boolean }): boolean {
  if (untracked(reduceMotion)) return false;
  if (!text.trim() || !layerRoot) return false;

  const colW = Math.min(Math.max(200, paneWidth - 48), 720);
  const colLeft = Math.max(24, (paneWidth - colW) / 2);
  const maxWidth = Math.floor(colW * 0.72);

  const origin: ThrowRect = cachedOrigin ?? {
    x: colLeft + 16,
    y: Math.max(48, paneHeight - 104),
    width: Math.max(120, colW - 52),
    height: 32,
  };

  // Place the clone so its text top-left (`x + BUBBLE_PAD_X`, `y + BUBBLE_PAD_Y`)
  // coincides pixel-for-pixel with the text's position inside the composer input.
  const startX = Math.max(4, origin.x - BUBBLE_PAD_X);
  const startY = Math.max(4, origin.y - BUBBLE_PAD_Y);
  const folded = Boolean(opts?.folded);
  const fontScale = readingSize() / FONT_SIZES.reading.default;
  const estimate = estimateUserBubbleMetrics(text, maxWidth, fontScale, folded);
  // Width is padded rather than squeezed: the fallback target may sit left of
  // the real right-aligned slot, never meaningfully past it.
  const estimatedWidth = Math.min(maxWidth, estimate.width + 4);
  const estTargetX = Math.max(colLeft, colLeft + colW - estimatedWidth);
  // Height deliberately errs shallow: if the estimate is wrong the measured
  // correction continues upward rather than folding the arc back down.
  const estTargetY = Math.max(48, startY - estimate.height - 4);
  const bgScaleXStart = Math.min(BG_SCALEX_MAX, 1 + BG_SCALEX_EXTRA_PT / Math.max(32, estimate.width));

  const now = Date.now();
  const flight: SmsThrowFlight = {
    id: rowId,
    text,
    folded,
    origin,
    maxWidth,
    tx: createAnimatedValue(startX),
    ty: createAnimatedValue(startY),
    bgOpacity: createAnimatedValue(0),
    darkTextOpacity: createAnimatedValue(1),
    whiteTextOpacity: createAnimatedValue(0),
    tailOpacity: createAnimatedValue(0),
    scaleX: createAnimatedValue(SCALE_START),
    scaleY: createAnimatedValue(SCALE_START),
    bgScaleX: createAnimatedValue(bgScaleXStart),
    startX,
    startY,
    targetX: estTargetX,
    targetY: estTargetY,
    targetWidth: 0,
    targetHeight: 0,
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
  // at their initial values. The estimate is deliberately conservative in the
  // direction of travel (left of the right-aligned seat, below its final rise),
  // so the exact measurement keeps bending the arc forward rather than pulling
  // it back. Do not arm the settle clock yet: a row that never lays out gets
  // the fallback below first.
  startMorphAnimations(flight);
  retargetFlight(flight, estTargetX, estTargetY, true);
  clearTimeout(flight.finishTimer);
  flight.finishTimer = undefined;

  thrownIds.add(rowId);
  clearTimeout(launchHideTimer);
  batch(() => {
    launching.set(true);
    flyingIds.update((prev) => {
      const next = new Set(prev);
      next.add(rowId);
      return next;
    });
    flights.update((prev) => [...prev.filter((item) => item.id !== rowId), flight]);
  });
  launchHideTimer = setTimeout(() => {
    launchHideTimer = undefined;
    launching.set(false);
  }, MORPH_MS + 45);

  flight.fallbackTimer = setTimeout(() => {
    flight.fallbackTimer = undefined;
    if (!flight.hasMeasuredTarget) retargetFlight(flight, estTargetX, estTargetY, true);
  }, MEASURE_FALLBACK_MS);
  if (bubbleNodes.has(rowId)) scheduleTargetMeasure(flight);
  flight.maxTimer = setTimeout(() => finishFlight(flight), MAX_FLIGHT_MS);
  return true;
}

/** Immediately ends all active flights and reveals their real bubbles (session switch, resize, reduce motion). */
export function cancelAllSmsThrows() {
  clearTimeout(launchHideTimer);
  launchHideTimer = undefined;
  const active = untracked(flights);
  for (const flight of active) {
    flight.cancelled = true;
    clearTimeout(flight.finishTimer);
    clearTimeout(flight.maxTimer);
    clearTimeout(flight.fallbackTimer);
  }
  if (active.length === 0 && untracked(flyingIds).size === 0 && !untracked(launching)) return;
  batch(() => {
    if (untracked(launching)) launching.set(false);
    if (untracked(flyingIds).size > 0) flyingIds.set(new Set());
    if (untracked(flights).length > 0) flights.set([]);
  });
}

/** Resets per-conversation throw tracking when switching conversations. */
export function resetSmsThrows() {
  cancelAllSmsThrows();
  thrownIds.clear();
  bubbleNodes.clear();
  scrollMetrics.offset = 0;
  scrollMetrics.maxOffset = 0;
  scrollMetrics.lastEventAt = 0;
  refreshComposerOrigin();
}
