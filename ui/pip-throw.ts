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
//    once mid-flight, as soon as the read can be paired with the right scroll
//    commit (the first read can race bottom-follow's correction). Because a
//    vertical list's content
//    position is scroll-invariant (`measuredBottom + scrollY` never changes as
//    the list scrolls), every later scroll event retargets the native springs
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
  platform,
  reduceMotion,
  signal,
  type Signal,
  untracked,
  type ViewRef,
} from "nsh";
import { chatStageWidth, smsUserBubbleMaxWidth } from "../lib/layout";
import { estimateRealisticBubbleWidth, estimateUserBubbleMetrics, hardBreakLines } from "../lib/user-lines";
import { hasUserMarkdown } from "../lib/user-markdown";
import { FONT_SIZES, readingSize } from "../store/prefs";
import { bubbleLineHeight } from "./typography";

export interface ThrowRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ThrowTelemetry {
  id: string;
  surface: string;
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
  /** Retargets after the arc had visibly settled (`LATE_RETARGET_MS`) that no transcript shift asked for; a healthy send has none. */
  lateRetargets: number;
  /** How many times the handoff gate read the compositor channels across the bridge. */
  gateReads: number;
  /** When the confirming slot read landed, ms after launch; -1 when it never did. */
  confirmAtMs: number;
  /** Scale read by the handoff gate; a healthy landing is exactly 1. */
  scaleAtHandoff: number;
  /** Left-edge error implied by the scale channel alone. */
  scaleErrorPt: number;
  /** Position error against the statically verified bubble slot. */
  verifiedErrorPt: number;
  /** How long the scale channel had already been finished when the handoff opened. */
  scaleSteadyMs: number;
  /** Whether the width clip came off before the real bubble was revealed. */
  clipCleared: boolean;
}

export interface SmsThrowFlight {
  id: string;
  text: string;
  folded: boolean;
  origin: ThrowRect;
  maxWidth: number;
  /** Fixed unscaled width of the throw unit. Its visual capsule is clipped narrower from the left; the right edge never moves within it. */
  unitWidth: number;
  /** The capsule width at lift-off: full input width plus bubble padding on both sides (iMessage wide-to-narrow morph). */
  inputCapsuleWidth: number;
  /** Both colors share one glyph layout and glide rightward with the shrinking clip edge when no paragraph reflows. */
  sharedInk: boolean;
  /** Unbiased outer bubble width estimate used to align sliding ink at frame 0. */
  realisticWidth: number;
  /** Vertical inset the composer input applies above and below its text. */
  inputVerticalPadding: number;
  /** Current left inset of the capsule clip in the unit's unscaled coordinates. */
  clipInset: Signal<number>;
  /** Exact laid-out capsule width once the width morph is done and the clip can come off; undefined while clipping. */
  unclippedWidth: Signal<number | undefined>;
  /** When the clip target last changed; the native transition restarts from there. */
  clipChangedAt: number;
  widthLockTimer?: ReturnType<typeof setTimeout>;
  tx: AnimatedValue;
  ty: AnimatedValue;
  /** Pure compositor translateX carrying unified ink from composer left into the right-aligned bubble. */
  textSlideX: AnimatedValue;
  textSlideStarted: boolean;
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
  lateRetargets: number;
  gateReads: number;
  confirmAt?: number;
  confirmTimer?: ReturnType<typeof setTimeout>;
  /** Scroll-invariant content position of the slot's bottom (`measuredBottom + scrollY`). */
  invariantY: number;
  measuringTarget: boolean;
  measureScheduled: boolean;
  measureAttempts: number;
  /** The first slot read can race bottom-follow; the confirming read happens mid-flight once its scroll commit can be paired, while the arc can still absorb it. */
  measureConfirmed: boolean;
  /** Scroll-metrics revision when the flight launched; confirmation cannot use pre-launch quiet as post-send rest. */
  scrollRevisionAtLaunch: number;
  /** A row landed or grew above this flight's slot after a measurement already started: its scroll-invariant Y is not trustworthy until measured again. */
  targetShifted: boolean;
  /** The measurement now crossing the bridge may predate that insertion, so one more read is owed after it returns. */
  remeasureAfterInflight: boolean;
  /** The last resting slot scroll metrics asked for while the early-noise deadband held off a spring restart. */
  pendingScrollTarget?: { x: number; y: number };
  pendingScrollTimer?: ReturnType<typeof setTimeout>;
  /** Real on-screen slot geometry from the confirming read. */
  verifiedTarget?: { x: number; y: number; invariantY: number; width: number; height: number; at: number };
  /** Last composite error evaluated by the handoff gate. */
  lastErrorPt?: number;
  springSeq: number;
  finished: boolean;
  cancelled: boolean;
  clipStartFrame?: number;
  finishTimer?: ReturnType<typeof setTimeout>;
  maxTimer?: ReturnType<typeof setTimeout>;
  fallbackTimer?: ReturnType<typeof setTimeout>;
  /** Resolves when the scale gather's keyframes end (or are interrupted). */
  scaleDone: Promise<void>;
}

/** Matches `UserRow` SMS bubble padding (`px-3.5 py-[7px]` = 14pt horizontal, 7pt vertical). */
const BUBBLE_PAD_X = 14;
const BUBBLE_PAD_Y = 7;

/** Matches composer input horizontal inset (`pl-0.5` = 2pt). */
const INPUT_TEXT_INSET = 2;

/**
 * Native spring parameters calibrated to macOS iMessage. X stays near critical
 * damping so the right edge tracks cleanly onto the rail; Y keeps a light
 * 2–3pt upward overshoot before settling into its seat.
 */
const THROW_SPRING_X = { stiffness: 300, damping: 31.5, mass: 1 };
const THROW_SPRING_Y = { stiffness: 155, damping: 18.5, mass: 1 };

/**
 * Uniform whole-bubble gather, anchored at the right-bottom corner. Starts at 1
 * (zero frame-0 jump), contracts softly to 0.968, and returns to exact 1.000
 * long before handoff.
 */
const SCALE_START = 1;
const SCALE_CONTRACT = 0.968;
const SCALE_MORPH_MS = 250;
const SCALE_STEADY_GUARD_MS = 40;
const SCALE_FINAL_EPS = 0.0002;

/**
 * Morph channel timing (ms). The capsule width squeeze and unified text glide
 * share Apple's fluid deceleration curve so the shrinking left wall carries
 * the text smoothly into the bubble; the tail blooms once the capsule narrows.
 */
const WIDTH_MORPH_MS = 210;
const WIDTH_MORPH_CSS = "cubic-bezier(0.32, 0.72, 0, 1)" as const;
const WIDTH_MORPH_EASING = Easing.bezier(0.32, 0.72, 0, 1);
const BG_OPACITY_MS = 170;
const DARK_TEXT_OUT_MS = 112;
const SHARED_DARK_TEXT_OUT_MS = 84;
const WHITE_TEXT_IN_DELAY_MS = 12;
const WHITE_TEXT_IN_END_MS = 96;
const TAIL_IN_DELAY_MS = 64;
const TAIL_IN_MS = BG_OPACITY_MS - TAIL_IN_DELAY_MS;

/** If the row never reaches layout (a virtualized edge case), continue toward the conservative estimate rather than freezing mid-air. */
const MEASURE_FALLBACK_MS = 140;
/** Visual settle window after the slot last moved. With the measured springs
 * this lets the small upward overshoot fall back fully before handoff. */
const SETTLE_MS = 460;
/** The overshoot-free ease that carries a spring's last sub-point residual
 * into the seat at handoff, so the landing waits on one native completion
 * rather than re-reading the bridge until the spring tail decays. */
const SETTLE_GLIDE_MS = 120;
/** Hard safety ceiling (ms) so no orphan clone can ever linger on screen. A
 * healthy late retarget is allowed to finish its own quiet window; this ceiling
 * is only for a target that never goes quiet. */
const MAX_FLIGHT_MS = 1600;
/** Retarget only when the slot moved visibly; early layout noise gets a wider deadband. */
const RETARGET_EPS_PT = 0.3;
/** Real slot measurements never use the early-noise deadband. */
const MEASURE_RETARGET_EPS_PT = 0.15;
/** The visible handoff gate: position, scale-induced edge error and verified-slot error all stay inside it. */
const HANDOFF_ERROR_EPS_PT = 0.15;
/** Extra beat after the native width transition before the clip layer comes off. */
const WIDTH_UNLOCK_GUARD_MS = 24;

const RETARGET_EARLY_EPS_PT = 1.5;
const RETARGET_EARLY_MS = 120;
/** The confirming slot read never waits past the arc's main sweep for the scroll to go quiet. */
const CONFIRM_BY_MS = 260;
/** Past this age the arc reads as landed: a correction there must not restart the underdamped spring. */
const LATE_RETARGET_MS = 350;
/** The largest landed residual eased in place; anything bigger is a real move and gets the spring again. */
const LATE_RESIDUAL_MAX_PT = 2.5;
/** Duration of that overshoot-free ease into the corrected seat. */
const LATE_GLIDE_MS = 80;
/** The composer placeholder may return once the clone's left edge has cleared the field. */
const LAUNCH_HIDE_MS = 120;

/** The footer slot a send reserves (`36pt` while Throw hands off to the run), the receipt row under the latest SMS bubble, and the bottom padding inside an SMS row. */
const PIP_THROW_RESERVED_FOOTER_HEIGHT = 36;
const SMS_RECEIPT_HEIGHT = 24;
const SMS_ROW_BOTTOM_PAD = platform.desktop ? 2 : 1.5;
/** A cluster-leading bubble's top padding; used only for the conservative short-content estimate. */
const SMS_ROW_LEAD_PAD = 14;
/**
 * Maximum vertical flight distance (pt) from composer lift-off to the bubble's
 * resting seat for Throw + Morph. Bottom-pinned sends hop ~100–160pt cleanly;
 * empty or sparse top-of-thread sends (350–650pt) drag on the soft vertical
 * spring and fall back to `useSmsBubbleEntrance` pop-in instead.
 */
export const MAX_THROW_VERTICAL_SPAN_PT = 220;
/**
 * Maximum off-bottom distance (pt) allowed when launching Throw + Morph while
 * not actively tail-following (matches `FOLLOW_THRESHOLD`).
 */
export const MAX_THROW_OFF_BOTTOM_PT = 48;
/** Even while tail-following (e.g. rapid bursts growing content mid-glide), never launch Throw + Morph from far above the end. */
const MAX_THROW_FOLLOWING_LAG_PT = 180;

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
  label: string;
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
  horizontalPadding: number;
  cachedOrigin: ThrowRect | undefined;
  originMeasuring: boolean;
  originDirty: boolean;
  bubbleNodes: Map<string, ViewRef>;
  /** The list's animated scroll offset, registered by this surface — read once per flight, at measure time. */
  scrollFeed: AnimatedValue | undefined;
  scrollMetrics: { offset: number; maxOffset: number; contentHeight: number; viewportHeight: number; lastEventAt: number };
  /** Measured content extent before the list has ever overflowed/scrolled (does not touch `scrollRevision` or `lastEventAt`). */
  unscrolledContentHeight: number;
  unscrolledViewportHeight: number;
  /** Whether the surface is currently following the tail (`tail`/`horizon` or `nearBottom`). */
  scrollFollowing: boolean;
  /** Latest distance-from-end reported by the pane (covers growth while released in `free` mode). */
  reportedDistanceFromEnd: number;
  scrollRevision: number;
  scrollDirection: 1 | -1;
  composerInputMetrics: { frameHeight: number; restHeight: number };
  pendingSendInputSnapshot: { frameHeight: number; restHeight: number } | undefined;
  /** This list's current bottom padding (`foot().end`), mirrored by its chat pane. */
  throwFootEnd: number;
  /** This persona surface's currently laid-out working-footer slot: 0 at rest, 36 while reserved. */
  throwWorkingFooterHeight: number;
  composerShrinkListener: ((shrink: number) => void) | undefined;
}

function createSmsThrowSurfaceState(surface: SmsThrowSurface): SmsThrowSurfaceState {
  return {
    label: surface.label,
    flights: signal<SmsThrowFlight[]>([]),
    flyingIds: signal<ReadonlySet<string>>(new Set()),
    launching: signal(false),
    launchHideTimer: undefined,
    thrownIds: new Set<string>(),
    layerRoot: undefined,
    composerInput: undefined,
    paneWidth: 760,
    paneHeight: 560,
    horizontalPadding: 24,
    cachedOrigin: undefined,
    originMeasuring: false,
    originDirty: false,
    bubbleNodes: new Map<string, ViewRef>(),
    scrollFeed: undefined,
    scrollMetrics: { offset: 0, maxOffset: 0, contentHeight: 0, viewportHeight: 0, lastEventAt: 0 },
    unscrolledContentHeight: 0,
    unscrolledViewportHeight: 0,
    scrollFollowing: true,
    reportedDistanceFromEnd: 0,
    scrollRevision: 0,
    scrollDirection: 1,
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
    state = createSmsThrowSurfaceState(surface);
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

/** Harness-only scroll phase skew added to the first slot read, standing in for a real machine's `measure()`/scroll-feed phase lag at peak bottom-follow velocity. */
let scrollSkewForHarness = 0;

export function setSmsThrowScrollSkewForHarness(pt: number) {
  scrollSkewForHarness = Number.isFinite(pt) ? Math.max(-8, Math.min(8, pt)) : 0;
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
  return chatStageWidth(state.paneWidth, state.horizontalPadding, true);
}

/** The single width basis shared by throw estimation and `UserRow`'s pre-layout fold decision. */
export function currentSmsBubbleInnerWidth(surface?: SmsThrowSurface) {
  return Math.max(40, smsUserBubbleMaxWidth(smsColumnWidth(surfaceState(surface))) - 2 * BUBBLE_PAD_X);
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

/** Mirrors whether the surface is tail-following and how far off the bottom it rests. */
export function noteThrowScrollState(following: boolean, distanceFromEnd: number, surface?: SmsThrowSurface) {
  const state = surfaceState(surface);
  state.scrollFollowing = following;
  state.reportedDistanceFromEnd = Number.isFinite(distanceFromEnd) ? Math.max(0, distanceFromEnd) : 0;
}

/**
 * Mirrors measured content extent for short conversations that have not yet
 * overflowed the viewport (so `onScroll` has never fired). Kept separate from
 * `scrollMetrics` so it never perturbs `scrollRevision` or `scrollAtRest`.
 */
export function noteThrowContentExtent(contentHeight: number, viewportHeight: number, surface?: SmsThrowSurface) {
  const state = surfaceState(surface);
  if (state.scrollMetrics.lastEventAt > 0 && state.scrollMetrics.maxOffset > 0.5) return;
  if (Number.isFinite(contentHeight) && contentHeight > 0) state.unscrolledContentHeight = contentHeight;
  if (Number.isFinite(viewportHeight) && viewportHeight > 0) state.unscrolledViewportHeight = viewportHeight;
}

/** The chat pane's one listener for a synchronous composer-collapse prediction. */
export function registerSmsThrowComposerShrinkListener(listener: ((shrink: number) => void) | undefined, surface?: SmsThrowSurface) {
  const state = surfaceState(surface);
  state.composerShrinkListener = listener;
  return () => {
    if (state.composerShrinkListener === listener) state.composerShrinkListener = undefined;
  };
}

export function setThrowPaneSize(width: number, height: number, surface?: SmsThrowSurface, horizontalPadding = 24) {
  const state = surfaceState(surface);
  if (Number.isFinite(horizontalPadding)) state.horizontalPadding = Math.max(0, horizontalPadding);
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
  const delta = offsetY - scrollMetrics.offset;
  if (delta > 0.01) state.scrollDirection = 1;
  else if (delta < -0.01) state.scrollDirection = -1;
  scrollMetrics.offset = offsetY;
  scrollMetrics.contentHeight = contentHeight;
  scrollMetrics.viewportHeight = viewportHeight;
  scrollMetrics.maxOffset = Math.max(0, contentHeight - viewportHeight);
  scrollMetrics.lastEventAt = Date.now();
  state.scrollRevision++;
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
    retargetFlight(state, flight, flight.targetX, flight.invariantY - scrollMetrics.maxOffset, false, "scroll");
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
  flight.verifiedTarget = undefined;
  clearTimeout(flight.confirmTimer);
  flight.confirmTimer = undefined;
  flight.measureAttempts = Math.min(flight.measureAttempts, 1);
  if (flight.measuringTarget) flight.remeasureAfterInflight = true;
  else scheduleTargetMeasure(state, flight);
}

/**
 * Drops the fixed-width clip shell once its native width transition has had
 * one extra beat to finish. The right edge never moves: the laid-out shell
 * simply becomes exactly the width the clip was already showing, so the same
 * pixels remain while the offscreen clipping layer goes away before handoff.
 */
function scheduleWidthUnlock(flight: SmsThrowFlight) {
  if (flight.cancelled || flight.finished || untracked(flight.unclippedWidth) !== undefined) return;
  clearTimeout(flight.widthLockTimer);
  const elapsed = flight.clipChangedAt ? Date.now() - flight.clipChangedAt : WIDTH_MORPH_MS + WIDTH_UNLOCK_GUARD_MS;
  const wait = Math.max(0, WIDTH_MORPH_MS + WIDTH_UNLOCK_GUARD_MS - elapsed);
  flight.widthLockTimer = setTimeout(() => {
    flight.widthLockTimer = undefined;
    if (flight.cancelled || flight.finished || untracked(flight.unclippedWidth) !== undefined) return;
    const width = flight.targetWidth > 0 ? flight.targetWidth : flight.unitWidth - untracked(flight.clipInset);
    if (width > 0) flight.unclippedWidth.set(width);
  }, wait);
}

function startTextSlide(flight: SmsThrowFlight) {
  if (!flight.sharedInk || flight.textSlideStarted || flight.cancelled || flight.finished) return;
  flight.textSlideStarted = true;
  void flight.textSlideX
    .timing(0, { duration: WIDTH_MORPH_MS, easing: WIDTH_MORPH_EASING })
    .then(() => {
      if (!flight.cancelled && !flight.finished) flight.textSlideX.set(0);
    })
    .catch(() => undefined);
}

function moveClipInset(flight: SmsThrowFlight, inset: number) {
  const next = Math.max(0, inset);
  const width = flight.unitWidth - next;
  if (untracked(flight.unclippedWidth) !== undefined) {
    flight.clipInset.set(next);
    if (width > 0) flight.unclippedWidth.set(width);
    return;
  }
  // Release the clip after the morph finishes even if the width already matches.
  if (flight.clipChangedAt && Math.abs(untracked(flight.clipInset) - next) < 0.01) return;
  flight.clipInset.set(next);
  flight.clipChangedAt = Date.now();
  scheduleWidthUnlock(flight);
}

/** Measures the real bubble slot one frame after mount, then confirms it once
 * mid-flight (`scheduleConfirmMeasure`). The first read bends the
 * already-running estimate spring onto the exact slot with its velocity intact;
 * the confirmation reads the real slot again instead of trusting a
 * scroll-invariant calculation made during peak bottom-follow velocity, early
 * enough that the arc absorbs any difference. Never a per-frame loop: a quiet
 * single send takes two reads; later transcript growth honestly re-verifies the
 * moved slot. */
function scheduleTargetMeasure(state: SmsThrowSurfaceState, flight: SmsThrowFlight) {
  if (flight.measureScheduled || flight.measuringTarget || flight.measureConfirmed || flight.cancelled || flight.finished) return;
  if (flight.hasMeasuredTarget && !flight.targetShifted) return;
  flight.measureScheduled = true;
  const measure = () => {
    flight.measureScheduled = false;
    measureFlightTarget(state, flight);
  };
  if (measureDelayForHarness > 0 && !flight.hasMeasuredTarget) setTimeout(measure, measureDelayForHarness);
  else requestAnimationFrame(measure);
}

/**
 * Arms the one confirming slot read for the moment the list's scroll goes
 * quiet, but never later than `CONFIRM_BY_MS`: the correction then lands while
 * the spring is still on its main sweep, instead of kicking a bubble that
 * already reads as landed.
 */
function scheduleConfirmMeasure(state: SmsThrowSurfaceState, flight: SmsThrowFlight) {
  clearTimeout(flight.confirmTimer);
  flight.confirmTimer = undefined;
  if (flight.measureConfirmed || flight.cancelled || flight.finished) return;
  const now = Date.now();
  const lastEventAt = state.scrollMetrics.lastEventAt;
  const quietIn = lastEventAt === 0 ? 0 : Math.max(0, SCROLL_QUIET_MS + 1 - (now - lastEventAt));
  const dueIn = Math.max(0, CONFIRM_BY_MS - (now - flight.startedAt));
  const scrollObserved = state.scrollRevision !== flight.scrollRevisionAtLaunch;
  // At least a frame after the read that armed it. Before the first post-launch
  // metrics commit there is no evidence about bottom-follow, so wait for the deadline.
  const wait = Math.max(16, Math.min(scrollObserved ? quietIn : dueIn, dueIn));
  flight.confirmTimer = setTimeout(() => {
    flight.confirmTimer = undefined;
    if (flight.measureConfirmed || flight.cancelled || flight.finished) return;
    const due = Date.now() - flight.startedAt >= CONFIRM_BY_MS;
    const scrollObservedNow = state.scrollRevision !== flight.scrollRevisionAtLaunch;
    if (flight.measuringTarget || flight.measureScheduled || flight.targetShifted || (!due && (!scrollObservedNow || !scrollAtRest(state)))) {
      if (!flight.measuringTarget && !flight.measureScheduled && !flight.targetShifted) scheduleConfirmMeasure(state, flight);
      return;
    }
    measureFlightTarget(state, flight, "confirm");
  }, wait);
}

function measureFlightTarget(state: SmsThrowSurfaceState, flight: SmsThrowFlight, mode: "slot" | "confirm" | "handoff" = "slot") {
  if (flight.measuringTarget || flight.measureConfirmed || flight.cancelled || flight.finished) return;
  const root = state.layerRoot;
  const node = state.bubbleNodes.get(flight.id);
  if (!root || !node) return;
  const confirming = mode !== "slot";
  // Read the feed only after the layout measure resolves: that orders the two
  // reads instead of letting the feed answer from an earlier commit. Either
  // channel can still be one commit behind the other, so the paired offset is
  // the farther one in the scroll direction already observed.
  flight.measuringTarget = true;
  flight.measureAttempts++;
  flight.measures++;
  const scrollMetrics = state.scrollMetrics;
  const skew = mode === "slot" && !flight.hasMeasuredTarget ? scrollSkewForHarness : 0;
  void Promise.all([root.measure(), node.measure()])
    .then(async ([rootBox, bubbleBox]) => {
      const liveScrollY = state.scrollFeed ? await state.scrollFeed.getValue() : scrollMetrics.offset;
      flight.measuringTarget = false;
      if (flight.cancelled || flight.finished) return;
      const stationary = mode === "handoff" || scrollAtRest(state);
      const scrollY = (state.scrollDirection < 0 ? Math.min(liveScrollY, scrollMetrics.offset) : Math.max(liveScrollY, scrollMetrics.offset)) + skew;
      if (!rootBox || !bubbleBox || bubbleBox.bounds.size.width <= 0) {
        // Row not laid out yet — one retry next frame, never a per-frame loop.
        if (!confirming && !flight.hasMeasuredTarget && flight.measureAttempts < 2) scheduleTargetMeasure(state, flight);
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
      moveClipInset(flight, flight.unitWidth - flight.targetWidth);
      startTextSlide(flight);
      // Scroll-invariant content bottom: measuredBottom + scrollY at the same
      // instant. As the list scrolls, the slot bottom's on-screen position is
      // always `invariantY - offset` — every later scroll event retargets with math.
      const measuredBottom = measuredY + flight.targetHeight;
      flight.invariantY = measuredBottom + scrollY;
      flight.hasMeasuredTarget = true;
      const targetX = measuredX + flight.targetWidth - flight.unitWidth;
      // While the list scrolls the target is where bottom-follow will rest.
      // Once it is still, the measured bottom itself is the only truthful
      // target — including a sub-point off-bottom rest.
      const targetY = confirming && stationary ? measuredBottom : flight.invariantY - scrollMetrics.maxOffset;
      if (confirming) {
        const now = Date.now();
        flight.verifiedTarget = { x: targetX, y: targetY, invariantY: flight.invariantY, width: flight.targetWidth, height: flight.targetHeight, at: now };
        flight.measureConfirmed = true;
        flight.confirmAt = now - flight.startedAt;
      }
      // A bottom below the pinned rest cannot be a real target: the first read
      // can resolve one scroll commit before `maxOffset` catches up. Keep the
      // launch estimate for that commit; the following metrics event retargets once.
      const targetBelowRestingBottom = !confirming && targetY - pinnedRestingBubbleBottom(state, flight.composerShrink) > MEASURE_RETARGET_EPS_PT;
      if (!targetBelowRestingBottom) retargetFlight(state, flight, targetX, targetY, !confirming && (firstMeasure || wasShifted), "measure");
      if (!flight.measureConfirmed) scheduleConfirmMeasure(state, flight);
    })
    .catch(() => {
      flight.measuringTarget = false;
    });
}

function armSettleClock(state: SmsThrowSurfaceState, flight: SmsThrowFlight) {
  clearTimeout(flight.finishTimer);
  flight.finishTimer = setTimeout(() => settleFlight(state, flight), SETTLE_MS);
}

type RetargetSource = "estimate" | "measure" | "scroll" | "handoff";

function clearPendingScrollTarget(flight: SmsThrowFlight) {
  clearTimeout(flight.pendingScrollTimer);
  flight.pendingScrollTimer = undefined;
  flight.pendingScrollTarget = undefined;
}

function scheduleScrollTargetCatchup(state: SmsThrowSurfaceState, flight: SmsThrowFlight) {
  if (flight.pendingScrollTimer || !flight.pendingScrollTarget || flight.cancelled || flight.finished) return;
  const wait = Math.max(0, RETARGET_EARLY_MS - (Date.now() - flight.startedAt));
  flight.pendingScrollTimer = setTimeout(() => {
    flight.pendingScrollTimer = undefined;
    const pending = flight.pendingScrollTarget;
    flight.pendingScrollTarget = undefined;
    if (!pending || flight.cancelled || flight.finished) return;
    retargetFlight(state, flight, pending.x, pending.y, false, "handoff");
  }, wait);
}

/** Starts or seamlessly retargets the native flight springs. Re-invoking
 * `spring()` interrupts the running one on the UI thread — the arc bends toward
 * its corrected slot with its velocity intact, never a per-frame JS loop. */
function retargetFlight(state: SmsThrowSurfaceState, flight: SmsThrowFlight, x: number, y: number, force = false, source: RetargetSource = "scroll") {
  if (flight.cancelled || flight.finished) return false;
  const age = Date.now() - flight.startedAt;
  const eps = source === "measure" || source === "handoff" ? MEASURE_RETARGET_EPS_PT : source === "scroll" && age < RETARGET_EARLY_MS ? RETARGET_EARLY_EPS_PT : RETARGET_EPS_PT;
  const shift = Math.max(Math.abs(x - flight.targetX), Math.abs(y - flight.targetY));
  const unchanged = shift <= eps;
  const mustStartInitialSpring = flight.springSeq === 0 && force;
  if (unchanged && !mustStartInitialSpring) {
    if (source === "measure" || source === "handoff") {
      // Even when the difference is too small to justify restarting the native
      // spring, the bookkeeping target is the exact measured slot for the final snap.
      clearPendingScrollTarget(flight);
      flight.targetX = x;
      flight.targetY = y;
    } else if (source === "scroll" && age < RETARGET_EARLY_MS) {
      flight.pendingScrollTarget = { x, y };
      scheduleScrollTargetCatchup(state, flight);
    }
    if (force) armSettleClock(state, flight);
    return false;
  }
  clearPendingScrollTarget(flight);
  clearTimeout(flight.fallbackTimer);
  flight.fallbackTimer = undefined;
  const isRetarget = flight.springSeq > 0;
  const small = shift <= LATE_RESIDUAL_MAX_PT;
  const late = isRetarget && !force && age > LATE_RETARGET_MS;
  flight.targetX = x;
  flight.targetY = y;
  if (isRetarget) flight.retargets++;
  if (late) flight.lateRetargets++;
  flight.springSeq++;
  if (late && small) {
    // The arc already reads as landed. Restarting the underdamped spring from
    // near-zero velocity would swing the bubble back through a second, visible
    // overshoot and hold the handoff another settle window; ease the residual
    // straight into the seat instead and hand off as soon as it is there.
    const glide = { duration: LATE_GLIDE_MS, easing: Easing.out(Easing.cubic) };
    void flight.tx.timing(x, glide);
    void flight.ty.timing(y, glide);
    clearTimeout(flight.finishTimer);
    flight.finishTimer = setTimeout(() => settleFlight(state, flight), LATE_GLIDE_MS + 16);
    return true;
  }
  void flight.tx.spring(x, THROW_SPRING_X);
  void flight.ty.spring(y, THROW_SPRING_Y);
  // Land once the spring has had its visual settle window. A real move (burst,
  // streaming growth, a re-measure after a shift) resets the clock; a small
  // in-flight correction bends the running arc without stretching it. A list
  // still scrolling holds the handoff until it rests, because only then does
  // the real bubble arrive at the resting slot the clone has been covering.
  if (force || !small || flight.finishTimer === undefined) armSettleClock(state, flight);
  return true;
}

function settleFlight(state: SmsThrowSurfaceState, flight: SmsThrowFlight) {
  if (flight.cancelled || flight.finished) return;
  if (flight.targetShifted || flight.measuringTarget || flight.measureScheduled || !scrollAtRest(state)) {
    clearTimeout(flight.finishTimer);
    flight.finishTimer = setTimeout(() => settleFlight(state, flight), 40);
    return;
  }
  if (!flight.measureConfirmed) {
    if (!flight.measuringTarget && !flight.measureScheduled) measureFlightTarget(state, flight, "handoff");
    clearTimeout(flight.finishTimer);
    flight.finishTimer = setTimeout(() => settleFlight(state, flight), 40);
    return;
  }
  // Read the compositor position, the scale channel and the list's live scroll
  // offset in one handoff gate. The scroll feed is fresher than the last scroll
  // event: even a sub-point off-bottom rest position is part of the real slot,
  // so there is no deadband left to absorb into a visible landing jump.
  const scrollMetrics = state.scrollMetrics;
  const scrollRead = state.scrollFeed ? state.scrollFeed.getValue() : Promise.resolve(scrollMetrics.offset);
  flight.gateReads++;
  void Promise.all([flight.tx.getValue(), flight.ty.getValue(), flight.scale.getValue(), scrollRead])
    .then(([x, y, scale, liveOffset]) => {
      if (flight.cancelled || flight.finished) return;
      if (flight.targetShifted || flight.measuringTarget || flight.measureScheduled || !flight.measureConfirmed || !scrollAtRest(state)) {
        clearTimeout(flight.finishTimer);
        flight.finishTimer = setTimeout(() => settleFlight(state, flight), 40);
        return;
      }
      const handoffTargetY = flight.hasMeasuredTarget ? flight.invariantY - liveOffset : flight.targetY;
      if (liveOffset > scrollMetrics.maxOffset) scrollMetrics.maxOffset = liveOffset;
      if (flight.hasMeasuredTarget && Math.abs(flight.targetY - handoffTargetY) > MEASURE_RETARGET_EPS_PT) {
        retargetFlight(state, flight, flight.targetX, handoffTargetY, false, "handoff");
        return;
      }
      if (flight.hasMeasuredTarget) flight.targetY = handoffTargetY;
      const positionErrorPt = Math.hypot(x - flight.targetX, y - flight.targetY);
      const scaleSpan = Math.max(flight.targetWidth || flight.estimatedWidth, flight.targetHeight || flight.estimatedHeight, 100);
      const scaleErrorPt = Math.abs(scale - 1) * scaleSpan;
      const verified = flight.verifiedTarget;
      const verifiedErrorPt = verified ? Math.hypot(x - verified.x, y - (verified.invariantY - liveOffset)) : positionErrorPt;
      const errorPt = Math.max(positionErrorPt, scaleErrorPt, verifiedErrorPt);
      flight.lastErrorPt = errorPt;
      const scaleWaitMs = SCALE_MORPH_MS + SCALE_STEADY_GUARD_MS - (Date.now() - flight.startedAt);
      if (Math.abs(scale - 1) > SCALE_FINAL_EPS || scaleWaitMs > 0) {
        // The gather is a fixed-length keyframe curve: wait for it once
        // instead of re-reading the bridge until it ends.
        clearTimeout(flight.finishTimer);
        flight.finishTimer = undefined;
        if (scaleWaitMs <= 0) flight.scale.set(1);
        const seq = flight.springSeq;
        void flight.scaleDone
          .catch(() => undefined)
          .then(() => {
            if (flight.springSeq !== seq || flight.finishTimer !== undefined || flight.cancelled || flight.finished) return;
            const remaining = SCALE_MORPH_MS + SCALE_STEADY_GUARD_MS - (Date.now() - flight.startedAt);
            flight.finishTimer = setTimeout(() => settleFlight(state, flight), Math.max(16, remaining));
          });
        return;
      }
      if (positionErrorPt > HANDOFF_ERROR_EPS_PT) {
        glideIntoSeat(state, flight);
        return;
      }
      if (verified && verifiedErrorPt > HANDOFF_ERROR_EPS_PT) {
        // The verified slot's live-offset seat differs from `flight.targetY`
        // (e.g. a sub-point off-bottom rest below the old quarter-point deadband):
        // sync the target to the verified seat and glide into it instead of
        // stalling until `MAX_FLIGHT_MS`.
        flight.targetX = verified.x;
        flight.targetY = verified.invariantY - liveOffset;
        glideIntoSeat(state, flight);
        return;
      }
      if (errorPt > HANDOFF_ERROR_EPS_PT) return;
      finishFlight(state, flight, { errorPt, scaleAtHandoff: scale, scaleErrorPt, verifiedErrorPt });
    })
    .catch(() => finishFlight(state, flight));
}

/** Eases the remaining residual into the seat and runs the handoff gate once more when it lands. */
function glideIntoSeat(state: SmsThrowSurfaceState, flight: SmsThrowFlight) {
  clearTimeout(flight.finishTimer);
  flight.finishTimer = undefined;
  const seq = ++flight.springSeq;
  const glide = { duration: SETTLE_GLIDE_MS, easing: Easing.out(Easing.cubic) };
  void Promise.all([flight.tx.timing(flight.targetX, glide), flight.ty.timing(flight.targetY, glide)])
    .then(() => {
      // A retarget meanwhile owns the flight now, with its own settle clock.
      if (flight.springSeq !== seq || flight.cancelled || flight.finished) return;
      settleFlight(state, flight);
    })
    .catch(() => {
      if (flight.springSeq !== seq || flight.cancelled || flight.finished) return;
      finishFlight(state, flight);
    });
}

function finishFlight(
  state: SmsThrowSurfaceState,
  flight: SmsThrowFlight,
  handoff?: { errorPt: number; scaleAtHandoff: number; scaleErrorPt: number; verifiedErrorPt: number },
) {
  if (flight.finished || flight.cancelled) return;
  flight.finished = true;
  clearTimeout(flight.finishTimer);
  clearTimeout(flight.maxTimer);
  clearTimeout(flight.fallbackTimer);
  clearTimeout(flight.confirmTimer);
  clearPendingScrollTarget(flight);
  clearTimeout(flight.widthLockTimer);
  flight.widthLockTimer = undefined;
  cancelAnimationFrame(flight.clipStartFrame);
  flight.clipStartFrame = undefined;
  const now = Date.now();
  // Snap every channel to its exact final value in the same frame the clone is
  // removed and the real bubble revealed — because the target tracks the slot's
  // live position arithmetically, the real bubble is always exactly there.
  flight.tx.set(flight.targetX);
  flight.ty.set(flight.targetY);
  flight.textSlideX.set(0);
  flight.bgOpacity.set(1);
  flight.whiteTextOpacity.set(1);
  flight.darkTextOpacity.set(0);
  flight.tailOpacity.set(1);
  flight.scale.set(1);
  if (flight.targetWidth > 0) flight.clipInset.set(Math.max(0, flight.unitWidth - flight.targetWidth));
  telemetry.push({
    id: flight.id,
    surface: state.label,
    originX: Math.round(flight.startX * 1000) / 1000,
    originY: Math.round(flight.startY * 1000) / 1000,
    targetX: Math.round(flight.targetX * 1000) / 1000,
    targetY: Math.round(flight.targetY * 1000) / 1000,
    landX: Math.round(flight.targetX * 1000) / 1000,
    landY: Math.round(flight.targetY * 1000) / 1000,
    errorPt: Math.round((handoff?.errorPt ?? flight.lastErrorPt ?? 0) * 1000) / 1000,
    durationMs: Math.max(0, now - flight.startedAt),
    frames: 0,
    movedX: Math.round((flight.targetX - flight.startX) * 10) / 10,
    movedY: Math.round((flight.targetY - flight.startY) * 10) / 10,
    unitWidth: Math.round(flight.unitWidth * 1000) / 1000,
    targetWidth: Math.round(flight.targetWidth * 1000) / 1000,
    targetHeight: Math.round(flight.targetHeight * 1000) / 1000,
    measures: flight.measures,
    retargets: flight.retargets,
    lateRetargets: flight.lateRetargets,
    gateReads: flight.gateReads,
    confirmAtMs: flight.confirmAt ?? -1,
    scaleAtHandoff: Math.round((handoff?.scaleAtHandoff ?? 1) * 1000000) / 1000000,
    scaleErrorPt: Math.round((handoff?.scaleErrorPt ?? 0) * 1000) / 1000,
    verifiedErrorPt: Math.round((handoff?.verifiedErrorPt ?? flight.lastErrorPt ?? 0) * 1000) / 1000,
    scaleSteadyMs: Math.max(0, now - flight.startedAt - SCALE_MORPH_MS),
    clipCleared: untracked(flight.unclippedWidth) !== undefined,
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
function startMorphAnimations(flight: SmsThrowFlight, onScaleDone: () => void) {
  const easeOutCubic = Easing.out(Easing.cubic);
  const easeOutQuad = Easing.out(Easing.quad);
  // A slight gather keeps the iMessage lift, but the scale curve is exact:
  // no spring overshoot past 1, and ease-in-out's zero terminal velocity leaves
  // the ink at 1.000 long before the landing gate opens.
  void Animated.keyframes(flight.scale, {
    keyframes: [
      { offset: 0, value: SCALE_START, easing: easeOutCubic },
      { offset: 0.44, value: SCALE_CONTRACT, easing: Easing.inOut(Easing.quad) },
      { offset: 1, value: 1 },
    ],
    duration: SCALE_MORPH_MS,
  }).start(() => {
    if (!flight.cancelled && !flight.finished) flight.scale.set(1);
    onScaleDone();
  });
  void flight.bgOpacity.timing(1, { duration: BG_OPACITY_MS, easing: easeOutQuad });
  void flight.darkTextOpacity.timing(0, {
    duration: flight.sharedInk ? SHARED_DARK_TEXT_OUT_MS : DARK_TEXT_OUT_MS,
    easing: flight.sharedInk ? Easing.inOut(Easing.quad) : easeOutCubic,
  });
  void flight.whiteTextOpacity.timing(1, {
    duration: WHITE_TEXT_IN_END_MS - WHITE_TEXT_IN_DELAY_MS,
    delay: WHITE_TEXT_IN_DELAY_MS,
    easing: easeOutCubic,
  });
  void flight.tailOpacity.timing(1, {
    duration: TAIL_IN_MS,
    delay: TAIL_IN_DELAY_MS,
    easing: Easing.inOut(Easing.quad),
  });
}

export interface SmsThrowEligibilityInput {
  reducedMotion: boolean;
  hasText: boolean;
  hasLayerRoot: boolean;
  contentHeight: number;
  distanceFromBottom: number;
  following: boolean;
  verticalSpan: number;
}

/**
 * Pure Throw + Morph admission gate. Returns `true` only when the conversation
 * has laid-out content near the bottom of the viewport and the bubble's flight
 * from composer to seat is a crisp short hop (`<= MAX_THROW_VERTICAL_SPAN_PT`).
 * First messages, sparse top-of-viewport threads, and sends triggered while
 * scrolled up in history return `false` so `useSmsBubbleEntrance` pops them in
 * cleanly without a slow cross-screen flight.
 */
export function evaluateSmsThrowEligibility(input: SmsThrowEligibilityInput): boolean {
  if (input.reducedMotion || !input.hasText || !input.hasLayerRoot) return false;
  if (!Number.isFinite(input.contentHeight) || input.contentHeight <= 0) return false;
  const dist = Number.isFinite(input.distanceFromBottom) ? Math.max(0, input.distanceFromBottom) : Infinity;
  if ((!input.following && dist > MAX_THROW_OFF_BOTTOM_PT) || dist > MAX_THROW_FOLLOWING_LAG_PT) return false;
  if (!Number.isFinite(input.verticalSpan) || input.verticalSpan < 0 || input.verticalSpan > MAX_THROW_VERTICAL_SPAN_PT) return false;
  return true;
}

function effectiveContentHeight(state: SmsThrowSurfaceState) {
  return state.scrollMetrics.contentHeight > 0 ? state.scrollMetrics.contentHeight : state.unscrolledContentHeight;
}

function pinnedRestingBubbleBottom(state: SmsThrowSurfaceState, composerShrink: number) {
  const viewport = state.scrollMetrics.viewportHeight || state.unscrolledViewportHeight || state.paneHeight;
  const footAfter = Math.max(0, state.throwFootEnd - composerShrink);
  return viewport - footAfter - PIP_THROW_RESERVED_FOOTER_HEIGHT - SMS_RECEIPT_HEIGHT - SMS_ROW_BOTTOM_PAD;
}

/** The conservative resting bottom of the new bubble before its row has laid out. */
function estimateRestingBubbleBottom(state: SmsThrowSurfaceState, estimatedHeight: number, composerShrink: number) {
  const contentHeight = effectiveContentHeight(state);
  const pinnedBottom = pinnedRestingBubbleBottom(state, composerShrink);
  const footAfter = Math.max(0, state.throwFootEnd - composerShrink);
  if (contentHeight <= 0) return Math.max(48, pinnedBottom);
  // In a short, unpinned conversation the padding under the list does not push
  // the rows: estimate the slot from the footer's current content position
  // instead. When the content does fill the viewport, the pinned bottom is the
  // higher of the two and correctly wins the min.
  const footerTop = contentHeight - Math.max(state.throwFootEnd, footAfter) - state.throwWorkingFooterHeight;
  const flowingBottom = footerTop + estimatedHeight + SMS_ROW_LEAD_PAD;
  return Math.max(48, Math.min(pinnedBottom, flowingBottom));
}

/**
 * Launches a Throw + Morph flight synchronously inside the send `batch()`.
 * The morph and the native flight springs start immediately — never a
 * first-frame stall or a parked takeoff — toward a conservative same-direction
 * estimate; the exact slot measurement then bends the in-flight springs with
 * their velocity intact. Returns `true` when the flight started (caller's real
 * bubble stays hidden until handoff); `false` under reduced motion or when the
 * send should use `useSmsBubbleEntrance` pop-in instead (empty/short thread
 * cross-screen hop or scrolled-up history return).
 */
export function launchSmsThrow(rowId: string, text: string, opts?: { folded?: boolean; surface?: SmsThrowSurface }): boolean {
  if (untracked(reduceMotion)) return false;
  const state = surfaceState(opts?.surface);
  if (!text.trim() || !state.layerRoot || hasUserMarkdown(text)) return false;

  const colW = smsColumnWidth(state);
  const colLeft = Math.max(state.horizontalPadding, (state.paneWidth - colW) / 2);
  const maxWidth = smsUserBubbleMaxWidth(colW);

  const origin: ThrowRect = state.cachedOrigin ?? {
    x: colLeft + 16,
    y: Math.max(48, state.paneHeight - 104),
    width: Math.max(120, colW - 52),
    height: 32,
  };

  const snapshot = state.pendingSendInputSnapshot;
  state.pendingSendInputSnapshot = undefined;
  const inputFrameHeight = snapshot?.frameHeight || state.composerInputMetrics.frameHeight || origin.height;
  const fallbackInputRestHeight = platform.desktop
    ? Math.max(36, bubbleLineHeight() + 14)
    : Math.max(32, Math.ceil((32 * readingSize()) / FONT_SIZES.reading.default));
  const measuredInputRestHeight = snapshot?.restHeight || state.composerInputMetrics.restHeight;
  const inputRestHeight = measuredInputRestHeight || inputFrameHeight;
  const inputVerticalPadding = Math.max(0, ((measuredInputRestHeight || fallbackInputRestHeight) - bubbleLineHeight()) / 2);
  const composerShrink = Math.max(0, inputFrameHeight - inputRestHeight);
  // The composer bottom is stable as a multiline field grows and shrinks in the
  // docked bar, so the cached bottom remains the right lift-off line even when
  // the clear happens in this same commit.
  const originRight = origin.x + origin.width + BUBBLE_PAD_X;
  const originBottom = origin.y + origin.height;

  const folded = Boolean(opts?.folded);
  const fontScale = readingSize() / FONT_SIZES.reading.default;
  const estimate = estimateUserBubbleMetrics(text, maxWidth, fontScale, folded, bubbleLineHeight(), 2 * BUBBLE_PAD_Y);
  const estimatedWidth = Math.min(maxWidth, estimate.width);
  const inputCapsuleWidth = Math.max(32, origin.width + 2 * BUBBLE_PAD_X);
  const sharedInk = !folded && estimate.lines === hardBreakLines(text) && estimatedWidth < maxWidth - 2 && estimatedWidth < inputCapsuleWidth - 4;
  const realisticWidth = sharedInk ? Math.min(estimatedWidth, estimateRealisticBubbleWidth(text, maxWidth, fontScale)) : estimatedWidth;
  const initialTextSlideX = sharedInk ? Math.min(0, -(inputCapsuleWidth - realisticWidth) + INPUT_TEXT_INSET) : 0;
  const unitWidth = Math.max(inputCapsuleWidth, Math.ceil(maxWidth) + 1);
  const initialInset = Math.max(0, unitWidth - inputCapsuleWidth);
  const netDisplacement = Math.max(0, estimate.height - composerShrink);

  // The throw unit is zero-height: `ty` is the right-bottom anchor itself, so
  // no pre-layout height error can move the lift-off or landing bottom edge.
  const startX = originRight - unitWidth;
  const startY = originBottom;
  const rightRail = colLeft + colW;
  const estTargetX = rightRail - unitWidth;
  const estTargetY = estimateRestingBubbleBottom(state, estimate.height, composerShrink);

  const contentHeight = effectiveContentHeight(state);
  const scrollGap = state.scrollMetrics.contentHeight > 0 ? Math.max(0, state.scrollMetrics.maxOffset - state.scrollMetrics.offset) : 0;
  const distanceFromBottom = Math.max(scrollGap, state.reportedDistanceFromEnd);
  if (
    !evaluateSmsThrowEligibility({
      reducedMotion: false,
      hasText: true,
      hasLayerRoot: true,
      contentHeight,
      distanceFromBottom,
      following: state.scrollFollowing,
      verticalSpan: startY - estTargetY,
    })
  ) {
    return false;
  }

  // Let the list shrink its composer padding in the caller's same batch. This
  // is what turns insertion-plus-collapse into one net scroll rather than a
  // down-then-up double jump.
  if (composerShrink > 0.5) state.composerShrinkListener?.(composerShrink);

  const now = Date.now();
  let scaleDone!: () => void;
  const flight: SmsThrowFlight = {
    id: rowId,
    text,
    folded,
    origin,
    maxWidth,
    unitWidth,
    inputCapsuleWidth,
    sharedInk,
    realisticWidth,
    inputVerticalPadding,
    clipInset: signal(initialInset),
    unclippedWidth: signal<number | undefined>(undefined),
    clipChangedAt: 0,
    tx: createAnimatedValue(startX),
    ty: createAnimatedValue(startY),
    textSlideX: createAnimatedValue(initialTextSlideX),
    textSlideStarted: false,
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
    lateRetargets: 0,
    gateReads: 0,
    invariantY: 0,
    measuringTarget: false,
    measureScheduled: false,
    measureAttempts: 0,
    measureConfirmed: false,
    scrollRevisionAtLaunch: state.scrollRevision,
    targetShifted: false,
    remeasureAfterInflight: false,
    springSeq: 0,
    finished: false,
    cancelled: false,
    scaleDone: new Promise<void>((resolve) => (scaleDone = resolve)),
  };

  // Start the native animations before publishing the clone: when its view
  // mounts, its channels are already in motion instead of sitting one commit
  // at their initial values. The width morph itself is a native clip-path
  // transition; it is armed one frame after mount so the transition has an
  // initial clip to leave from.
  startMorphAnimations(flight, scaleDone);
  // Keep the launch settle clock armed. If the first slot read races
  // bottom-follow and the confirming read matches the estimate, neither read
  // restarts the spring; the handoff gate still needs to fire on schedule.
  retargetFlight(state, flight, estTargetX, estTargetY, true, "estimate");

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
    if (flight.cancelled || flight.finished) return;
    if (!flight.hasMeasuredTarget) {
      moveClipInset(flight, flight.unitWidth - (flight.sharedInk ? flight.realisticWidth : flight.estimatedWidth));
    }
    startTextSlide(flight);
  });
  state.launchHideTimer = setTimeout(() => {
    state.launchHideTimer = undefined;
    state.launching.set(false);
  }, LAUNCH_HIDE_MS);

  flight.fallbackTimer = setTimeout(() => {
    flight.fallbackTimer = undefined;
    if (!flight.hasMeasuredTarget) retargetFlight(state, flight, estTargetX, estTargetY, true, "estimate");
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
    clearTimeout(flight.confirmTimer);
    clearPendingScrollTarget(flight);
    clearTimeout(flight.widthLockTimer);
    flight.widthLockTimer = undefined;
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
  state.unscrolledContentHeight = 0;
  state.unscrolledViewportHeight = 0;
  state.scrollFollowing = true;
  state.reportedDistanceFromEnd = 0;
  state.scrollDirection = 1;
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
  transitionTimingFunction: WIDTH_MORPH_CSS,
} as const;
