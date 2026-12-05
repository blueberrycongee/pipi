// Subtle iMessage elastic lag for settled bubbles above a newly appended
// persona message: as `nsh`'s native critically damped spring scrolls the
// column upward, settled bubbles above trail by 1–5pt and gather back home
// without oscillation. Flying throw-animation slots are excluded so their
// landing targets stay pixel-exact.

import {
  Animated,
  cleanup,
  type CompositeAnimation,
  createAnimatedValue,
  effect,
  reduceMotion,
  untracked,
} from "nsh";
import type { AnimatedValue } from "nsh";
import { isPersonaSession } from "../store/app";
import { isSmsBubbleFlying, primarySmsThrowSurface, type SmsThrowSurface } from "./pip-throw";

/**
 * The lag's physics, in points and milliseconds. A row `rank` bubbles above
 * the arrival falls `min(rank, RANKS) * STEP` points behind the scroll (scaled
 * by how far the column moves, never past `CAP`), reaching it over
 * `RISE + rank * RISE_STEP` ms as the list pulls away, then springs home on a
 * firmly damped spring (ζ ≈ 0.92) that gathers home inside the scroll's own
 * settle window. Neighbours differ by `STEP` at most, well under the 3pt between
 * clustered bubbles, so rows never touch.
 */
export const LAG = {
  STEP: 0.6,
  CAP: 2.4,
  RANKS: 6,
  /** The glide the amplitudes are tuned for: a one-line bubble and its seat. */
  REFERENCE_GAP: 64,
  RISE: 28,
  RISE_STEP: 4,
  SPRING: { stiffness: 420, damping: 38, mass: 1 },
} as const;

export interface Wave {
  gap: number;
  ranks: ReadonlyMap<string, number>;
}

/** One row's own wave handler: the cell bound to that row id, and nothing else. */
export type LagListener = (wave: Wave) => void;

/**
 * A conversation's lag participants. The wave used to be a broadcast signal that
 * every mounted row subscribed to — one JS wake per row per arrival, almost all of
 * them reading a wave they are not in. The bus names its rows instead: `pushWave`
 * walks the <= `LAG.RANKS * 2` ranks it computed and wakes exactly those cells.
 */
interface LagBus {
  /** Row id → the cell showing it. Only rows a wave ranks are ever called. */
  rows: Map<string, LagListener>;
  /** Waves dispatched, and cells woken (probe). */
  waves: number;
  wakes: number;
}

const buses = new WeakMap<SmsThrowSurface, LagBus>();

function lagBus(surface: SmsThrowSurface = primarySmsThrowSurface): LagBus {
  let bus = buses.get(surface);
  if (!bus) {
    bus = { rows: new Map(), waves: 0, wakes: 0 };
    buses.set(surface, bus);
  }
  return bus;
}

/**
 * Registers one row's cell on its conversation's lag bus; returns the unregister.
 * A row that is not in a wave is not called — not even to look at it.
 */
export function subscribeBubbleLag(id: string, listener: LagListener, surface?: SmsThrowSurface): () => void {
  const bus = lagBus(surface);
  bus.rows.set(id, listener);
  return () => {
    if (bus.rows.get(id) === listener) bus.rows.delete(id);
  };
}

/** Test-only: what a surface's bus holds and has done (participants, waves, wakes). */
export function _bubbleLagBusForProbe(surface: SmsThrowSurface): { rows: number; waves: number; wakes: number } {
  const bus = buses.get(surface);
  return { rows: bus?.rows.size ?? 0, waves: bus?.waves ?? 0, wakes: bus?.wakes ?? 0 };
}

/**
 * Sends the wave up the column: `above` is the conversation's settled rows
 * above the arrival, nearest first; `gap` how far the column moves (positive:
 * upward scroll). Only the rows it ranks are woken, and only those that are
 * mounted are called at all.
 */
export function pushWave(above: readonly string[], gap: number, surface?: SmsThrowSurface) {
  if (untracked(reduceMotion) || Math.abs(gap) < 4) return;
  const bus = buses.get(surface ?? primarySmsThrowSurface);
  // Nobody on this conversation lags a bubble: a coding chat pushes no wave (and
  // subscribes no cell), so there is nothing to compute, allocate or wake.
  if (!bus || bus.rows.size === 0) return;
  const ranks = new Map<string, number>();
  let rank = 0;
  for (const id of above) {
    if (isSmsBubbleFlying(id, surface)) continue;
    ranks.set(id, ++rank);
    if (rank >= LAG.RANKS * 2) break;
  }
  if (ranks.size === 0) return;
  const wave: Wave = { gap, ranks };
  bus.waves++;
  for (const [id, rank] of ranks) {
    const listener = bus.rows.get(id);
    if (!listener) continue;
    bus.wakes++;
    listener(wave);
  }
}

/**
 * One settled row's lag. `participates` is the conversation's own answer to
 * "can bubbles trail here" (`isPersonaSession()`): a coding transcript's rows
 * subscribe to nothing and are never woken.
 */
export function useBubbleLag(
  id: () => string,
  surface?: SmsThrowSurface,
  participates: () => boolean = isPersonaSession,
): AnimatedValue {
  // The row's `<View>` binds this channel once, at mount (`views/Rows.tsx`), so it
  // is created here as every other row's motion is; what a coding chat saves is the
  // per-wave work below — no listener, no wake, no rank to read.
  const lag = createAnimatedValue(0);
  let running: CompositeAnimation | undefined;
  let bound = "";
  const stop = () => {
    running?.stop();
    running = undefined;
  };
  const listen: LagListener = (wave) => {
    const rowId = bound;
    if (!rowId) return;
    const rank = wave.ranks.get(rowId);
    if (!rank || reduceMotion()) return;
    if (isSmsBubbleFlying(rowId, surface)) {
      stop();
      lag.set(0);
      return;
    }
    const k = Math.min(rank, LAG.RANKS);
    const scale = Math.min(1.2, Math.max(0.55, Math.abs(wave.gap) / LAG.REFERENCE_GAP));
    const behind = Math.sign(wave.gap) * Math.min(LAG.CAP, k * LAG.STEP * scale);
    stop();
    running = Animated.sequence([
      Animated.timing(lag, { toValue: behind, duration: LAG.RISE + k * LAG.RISE_STEP, easing: "easeOut" }),
      Animated.spring(lag, { toValue: 0, ...LAG.SPRING }),
    ]);
    void running.start();
  };
  effect(() => {
    const rowId = id();
    const active = participates();
    return untracked(() => {
      if (!active || !rowId) {
        bound = rowId;
        stop();
        lag.set(0);
        return undefined;
      }
      if (rowId !== bound) {
        // A recycled cell carries no other row's motion.
        bound = rowId;
        stop();
        lag.set(0);
      }
      return subscribeBubbleLag(rowId, listen, surface);
    });
  });
  cleanup(stop);
  return lag;
}
