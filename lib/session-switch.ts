// Unified session-switch presentation commit & curtain state machine.
//
// Mental model: "Persistent shell, atomic content swap; instant sidebar response,
// monotonic canvas transitions."
//
// - Hot switches (0ms, pooled surface + visited transcript) flip atomically on
//   the click frame at steady opacity 1.
// - Warm switches (< 250ms patience) hold the outgoing surface & chrome steady
//   while the target loads/measures off-stage, then commit all stage chrome +
//   transcript in one atomic batch with zero blank frame and zero opacity dip.
// - Slow switches (> 250ms patience) monotonically dim the outgoing canvas once
//   (1 -> 0), keep persistent outer chrome mounted (updating to the target's
//   static identity only once the canvas is veiled at 0), and monotonically
//   reveal (0 -> 1) only after the destination surface has settled & committed.

/** Patience threshold (ms) before a cold switch dims the outgoing canvas. */
export const SWITCH_PATIENCE_MS = 250;
/** Duration (ms) for dimming the outgoing canvas once a switch outlasts patience. */
export const SWITCH_LEAVE_MS = 120;
/** Duration (ms) for revealing a committed destination after dimming/veiling. */
export const SWITCH_ARRIVE_MS = 130;
/** Upper bound (ms) for an off-stage cold surface to measure & anchor before revealing. */
export const COLD_SETTLE_MAX_MS = 80;

/** Hot Keep-Alive surface pool capacities per conversation kind. */
export const KEEP_ALIVE_PERSONA_LIMIT = 6;
export const KEEP_ALIVE_CODING_LIMIT = 4;
/** Combined concrete-row ceiling across parked surfaces to cap memory on giant histories. */
export const KEEP_ALIVE_PARKED_ROW_BUDGET = 2400;
/** Idle duration (ms) before a parked persona surface slims down to its lightweight scroll anchor. */
export const HIDDEN_SURFACE_EVICT_MS = 300_000;
/** Shorter parked coding-surface retention: transcripts can remount while persona hot switching stays pooled. */
export const HIDDEN_CODING_SURFACE_EVICT_MS = 90_000;
/** Lightweight scroll anchors retained even after surface eviction. */
export const SURFACE_SCROLL_ANCHOR_LIMIT = 32;

export type StageScreen = "starting" | "failed" | "connect" | "welcome" | "transcript";

/**
 * Monotonic opacity curtain states for the transcript pane:
 * - `"steady"`   : opacity = 1 (rest, hot switch, or warm switch within patience)
 * - `"dimming"`  : opacity animating monotonically 1 -> 0 (slow switch past patience)
 * - `"veiled"`   : opacity = 0 (outgoing canvas gone; waiting for target to commit)
 * - `"revealing"`: opacity animating monotonically 0 -> 1 (target ALREADY committed)
 */
export type CurtainPhase = "steady" | "dimming" | "veiled" | "revealing";

export type CurtainTransition =
  | { kind: "none"; phase: CurtainPhase }
  | { kind: "dim"; phase: "dimming" | "veiled"; toOpacity: 0; immediate: boolean }
  | { kind: "reveal"; phase: "revealing" | "steady"; toOpacity: 1; immediate: boolean };

export interface CurtainInput {
  /** True only after a slow switch has exceeded `SWITCH_PATIENCE_MS`. */
  leaving: boolean;
  /** True once the destination screen/surface is settled & committed as presented. */
  targetCommitted: boolean;
  reducedMotion: boolean;
}

/**
 * Computes the next curtain action. By construction, `"dim"` only occurs while
 * `leaving` is true and `"reveal"` only occurs after `targetCommitted` is true
 * and `leaving` is false — preventing the old surface from ever flashing back
 * to opacity 1 while a cold target is still settling off-stage.
 */
export function transitionCurtain(current: CurtainPhase, input: CurtainInput): CurtainTransition {
  if (input.leaving) {
    if (current === "dimming" || current === "veiled") return { kind: "none", phase: current };
    return {
      kind: "dim",
      phase: input.reducedMotion ? "veiled" : "dimming",
      toOpacity: 0,
      immediate: input.reducedMotion,
    };
  }
  if (!input.targetCommitted) {
    return { kind: "none", phase: current };
  }
  if (current === "steady" || current === "revealing") {
    return { kind: "none", phase: current };
  }
  return {
    kind: "reveal",
    phase: input.reducedMotion ? "steady" : "revealing",
    toOpacity: 1,
    immediate: input.reducedMotion,
  };
}

/** Advances a timed curtain phase when its animation clock finishes. */
export function finishCurtainPhase(current: CurtainPhase): CurtainPhase {
  if (current === "dimming") return "veiled";
  if (current === "revealing") return "steady";
  return current;
}

export interface SurfacePresentation<TPersona = unknown> {
  key: number;
  persona: boolean;
  daemonId?: string;
  personaSession?: TPersona;
  personaName: string;
  working: boolean;
}

export interface PresentationInput<TPersona = unknown> {
  /** Last committed stage screen (never drops to an unmounted `"waiting"` state during warm switches). */
  settledScreen: StageScreen;
  /** Current curtain phase of the monotonic pane opacity machine. */
  curtain: CurtainPhase;
  /** True while a slow switch (> 250ms) is dimmed out waiting on its destination. */
  leaving: boolean;
  /** True while a warm switch (<= 250ms) holds the outgoing surface waiting on local data. */
  snapPending: boolean;
  /** True when a cold transcript surface is mounted & measuring off-stage underneath. */
  coldTargetPending: boolean;
  /** True on non-compact desktop where empty welcome/starting uses centered hero layout. */
  heroLayout: boolean;
  /** Currently presented Keep-Alive surface (defined when `settledScreen === "transcript"`). */
  presentedSurface?: SurfacePresentation<TPersona>;
  /** Target session metadata derived from heading/current daemon state. */
  targetPersona: boolean;
  targetPersonaSession?: TPersona;
  targetPersonaName: string;
  targetWorking: boolean;
  /** Frozen welcome identity held while Welcome waits for a cold transcript target to settle. */
  heldWelcomePersona: boolean;
  heldWelcomePersonaSession?: TPersona;
  heldWelcomePersonaName: string;
}

export interface PresentationCommit<TPersona = unknown> {
  /** Committed stage screen shown on screen. */
  stage: StageScreen;
  /**
   * True when the persistent reading shell (`HeaderBand`, `PaneVeil` reading wash,
   * `TopChrome` reading state, and `PersonaHeader` in persona mode) stays mounted.
   */
  readingShell: boolean;
  /**
   * True while an outgoing surface is still visibly presented during a warm hold
   * or mid-dim transition; all stage chrome (header, SessionPill, Composer) stays
   * locked to the outgoing identity so every element flips together on commit.
   */
  holdingOutgoing: boolean;
  /** True while the transcript container must remain laid out (presented or off-stage settling). */
  transcriptLayerVisible: boolean;
  /** True when the presented surface key is actively shown on stage. */
  surfacePresented: boolean;
  /** True when the presented chrome is in Super Agent (persona) mode. */
  persona: boolean;
  /** Persona record synchronized atomically with the presented shell. */
  personaSession?: TPersona;
  /** Persona display name synchronized atomically with `PersonaHeader` and `Composer`. */
  personaName: string;
  /** Working/busy state synchronized atomically across `PersonaHeader` and `Composer`. */
  working: boolean;
  /** True only when the committed stage is hero welcome/starting on desktop. */
  hero: boolean;
  /** True only past slow-switch patience when waiting on a non-hero destination. */
  waitingOverlay: boolean;
}

export function samePresentationCommit<TPersona>(
  a: PresentationCommit<TPersona>,
  b: PresentationCommit<TPersona>,
): boolean {
  return (
    a.stage === b.stage &&
    a.readingShell === b.readingShell &&
    a.holdingOutgoing === b.holdingOutgoing &&
    a.transcriptLayerVisible === b.transcriptLayerVisible &&
    a.surfacePresented === b.surfacePresented &&
    a.persona === b.persona &&
    a.personaSession === b.personaSession &&
    a.personaName === b.personaName &&
    a.working === b.working &&
    a.hero === b.hero &&
    a.waitingOverlay === b.waitingOverlay
  );
}

/**
 * Derives one atomic presentation frame for the entire chat stage (`HeaderBand`,
 * `TopChrome`, `PersonaHeader`, `PaneVeil`, transcript surfaces, and `Composer`).
 */
export function derivePresentation<TPersona>(input: PresentationInput<TPersona>): PresentationCommit<TPersona> {
  const stage = input.settledScreen;
  const isTranscript = stage === "transcript";
  const hero = input.heroLayout && (stage === "welcome" || stage === "starting");
  const transcriptLayerVisible = isTranscript || input.coldTargetPending;
  const waitingOverlay = input.leaving && !hero;

  const transitionInFlight = input.snapPending || input.coldTargetPending || input.leaving;
  const veiledWaiting = input.curtain === "veiled" && (input.leaving || input.coldTargetPending);

  if (isTranscript) {
    if (veiledWaiting) {
      // Outgoing canvas is completely hidden (opacity 0): keep the reading shell
      // mounted and transition persistent chrome cleanly to the target's static identity.
      return {
        stage,
        readingShell: true,
        holdingOutgoing: false,
        transcriptLayerVisible,
        surfacePresented: input.presentedSurface !== undefined,
        persona: input.targetPersona,
        personaSession: input.targetPersona ? input.targetPersonaSession : undefined,
        personaName: input.targetPersonaName,
        working: input.targetWorking,
        hero: false,
        waitingOverlay,
      };
    }
    const surface = input.presentedSurface;
    if (surface) {
      const holdingOutgoing =
        transitionInFlight && (input.snapPending || input.coldTargetPending || input.curtain === "dimming");
      return {
        stage,
        readingShell: true,
        holdingOutgoing,
        transcriptLayerVisible,
        surfacePresented: true,
        persona: surface.persona,
        personaSession: surface.persona ? (surface.personaSession ?? input.targetPersonaSession) : undefined,
        personaName: surface.personaName,
        working: holdingOutgoing ? surface.working : input.targetWorking,
        hero: false,
        waitingOverlay,
      };
    }
  }

  const holdWelcome = (stage === "welcome" || stage === "starting") && (input.snapPending || input.coldTargetPending);
  const persona = holdWelcome ? input.heldWelcomePersona : input.targetPersona;
  const personaSession = persona
    ? (holdWelcome ? input.heldWelcomePersonaSession : input.targetPersonaSession)
    : undefined;
  const personaName = holdWelcome ? input.heldWelcomePersonaName : input.targetPersonaName;

  return {
    stage,
    readingShell: false,
    holdingOutgoing: holdWelcome,
    transcriptLayerVisible,
    surfacePresented: false,
    persona,
    personaSession,
    personaName,
    working: holdWelcome ? false : input.targetWorking,
    hero,
    waitingOverlay,
  };
}

export interface PooledSurfaceRecord {
  key: number;
  persona: boolean;
  rowCount: number;
  /** Monotonic recency stamp; lower is older (LRU). */
  order: number;
}

export interface SurfacePoolLimits {
  persona: number;
  coding: number;
  parkedRowBudget: number;
}

export const DEFAULT_SURFACE_POOL_LIMITS: SurfacePoolLimits = {
  persona: KEEP_ALIVE_PERSONA_LIMIT,
  coding: KEEP_ALIVE_CODING_LIMIT,
  parkedRowBudget: KEEP_ALIVE_PARKED_ROW_BUDGET,
};

/**
 * Selects LRU Keep-Alive surfaces to evict under per-kind count limits and a
 * combined parked-row budget, never evicting any protected (active or currently
 * presented) surface.
 */
export function selectSurfaceEvictions(
  surfaces: readonly PooledSurfaceRecord[],
  protectKeys: ReadonlySet<number>,
  limits: SurfacePoolLimits = DEFAULT_SURFACE_POOL_LIMITS,
): number[] {
  const evicted = new Set<number>();
  const ordered = [...surfaces].sort((a, b) => a.order - b.order);

  const pruneKind = (persona: boolean, limit: number) => {
    let count = 0;
    for (const s of ordered) if (s.persona === persona && !evicted.has(s.key)) count++;
    if (count <= limit) return;
    for (const s of ordered) {
      if (count <= limit) break;
      if (s.persona !== persona || evicted.has(s.key) || protectKeys.has(s.key)) continue;
      evicted.add(s.key);
      count--;
    }
  };

  pruneKind(false, limits.coding);
  pruneKind(true, limits.persona);

  let parkedRows = 0;
  for (const s of ordered) {
    if (!evicted.has(s.key) && !protectKeys.has(s.key)) parkedRows += Math.max(0, s.rowCount);
  }
  if (parkedRows > limits.parkedRowBudget) {
    for (const s of ordered) {
      if (parkedRows <= limits.parkedRowBudget) break;
      if (evicted.has(s.key) || protectKeys.has(s.key)) continue;
      evicted.add(s.key);
      parkedRows -= Math.max(0, s.rowCount);
    }
  }

  return [...evicted];
}

/**
 * Detects double-flash luminance/opacity patterns ("down -> up -> down -> up"
 * or more than one valley) in a sampled curve for regression tests.
 */
export function countOpacityValleys(samples: readonly number[], epsilon = 0.02): number {
  let dir: -1 | 0 | 1 = 0;
  let valleys = 0;
  let last = samples[0];
  if (last === undefined) return 0;
  for (let i = 1; i < samples.length; i++) {
    const cur = samples[i];
    const delta = cur - last;
    if (Math.abs(delta) <= epsilon) continue;
    const nextDir: -1 | 1 = delta > 0 ? 1 : -1;
    if (dir === -1 && nextDir === 1) valleys++;
    dir = nextDir;
    last = cur;
  }
  return valleys;
}
