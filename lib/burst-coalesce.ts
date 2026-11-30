/**
 * Typing-aware burst coalescing for personal-agent chat.
 *
 * The module is deliberately UI-blind: it only decides when a session's already
 * shown bubbles should be flushed toward the engine. Timers are injectable so
 * every transition is testable on a manual clock.
 */

export const BURST_BASE_SILENCE_MS = 1200;
export const BURST_TYPING_PAUSE_MS = 2500;
export const BURST_HARD_CAP_MS = 10_000;

export type BurstFlushReason = "silence" | "typing-pause" | "hard-cap" | "explicit";

export interface BurstClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const systemBurstClock: BurstClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

interface Batch<T> {
  items: T[];
  firstAt: number;
  lastSendAt: number;
  lastTypingAt: number;
  typing: boolean;
  timer?: unknown;
  timerAt?: number;
  timerReason?: BurstFlushReason;
}

/**
 * Coalesces each session independently. A batch is due after 1.2s of silence;
 * typing or IME composition holds it, but never past 2.5s since the last edit
 * and never past 10s from its first bubble.
 */
export class BurstCoalescer<T> {
  #batches = new Map<string, Batch<T>>();
  #clock: BurstClock;
  #flush: (session: string, items: T[], reason: BurstFlushReason) => void;

  constructor(options: { flush: (session: string, items: T[], reason: BurstFlushReason) => void; clock?: BurstClock }) {
    this.#flush = options.flush;
    this.#clock = options.clock ?? systemBurstClock;
  }

  /** Adds one already-visible bubble to the session's batch. */
  add(session: string, item: T) {
    const now = this.#clock.now();
    const batch = this.#batches.get(session);
    if (!batch) {
      const next: Batch<T> = { items: [item], firstAt: now, lastSendAt: now, lastTypingAt: now, typing: false };
      this.#batches.set(session, next);
      this.#schedule(session, next);
      return;
    }
    batch.items.push(item);
    batch.lastSendAt = now;
    this.#schedule(session, batch);
  }

  /**
   * Typing state of the session's composer: non-empty draft or active IME
   * composition. Each `true` is a keystroke-level hold; returning to `false`
   * puts the batch back on its short silence settle.
   */
  noteTyping(session: string, typing: boolean) {
    const batch = this.#batches.get(session);
    if (!batch) return;
    batch.typing = typing;
    if (typing) batch.lastTypingAt = this.#clock.now();
    this.#schedule(session, batch);
  }

  /** Whether a batch is waiting for this session. */
  has(session: string): boolean {
    return this.#batches.has(session);
  }

  /** The number of bubbles waiting in this session's batch. */
  size(session: string): number {
    return this.#batches.get(session)?.items.length ?? 0;
  }

  /** Flushes one session now, synchronously. False when it had nothing buffered. */
  flushSession(session: string, reason: BurstFlushReason = "explicit"): boolean {
    const batch = this.#batches.get(session);
    if (!batch) return false;
    this.#take(session, batch);
    this.#flush(session, batch.items, reason);
    return true;
  }

  /** Flushes every session now (used only for whole-app lifecycle boundaries). */
  flushAll(reason: BurstFlushReason = "explicit") {
    for (const session of [...this.#batches.keys()]) this.flushSession(session, reason);
  }

  /** Cancels a batch without sending it (the user's explicit Stop), returning its payloads. */
  cancel(session: string): T[] {
    const batch = this.#batches.get(session);
    if (!batch) return [];
    this.#take(session, batch);
    return batch.items;
  }

  /** Drops all batches without flushing (store teardown / hot reload). */
  clear() {
    for (const [session, batch] of this.#batches) this.#take(session, batch);
  }

  #take(session: string, batch: Batch<T>) {
    if (batch.timer !== undefined) this.#clock.clearTimeout(batch.timer);
    batch.timer = undefined;
    this.#batches.delete(session);
  }

  #schedule(session: string, batch: Batch<T>) {
    if (batch.timer !== undefined) this.#clock.clearTimeout(batch.timer);
    batch.timer = undefined;

    const now = this.#clock.now();
    const capAt = batch.firstAt + BURST_HARD_CAP_MS;
    const silenceAt = batch.lastSendAt + BURST_BASE_SILENCE_MS;
    const pauseAt = batch.lastTypingAt + BURST_TYPING_PAUSE_MS;
    let dueAt: number;
    let reason: BurstFlushReason;
    if (batch.typing) {
      dueAt = Math.min(pauseAt, capAt);
      reason = dueAt === capAt ? "hard-cap" : "typing-pause";
    } else {
      dueAt = Math.min(silenceAt, capAt);
      reason = dueAt === capAt ? "hard-cap" : "silence";
    }
    batch.timerAt = dueAt;
    batch.timerReason = reason;
    batch.timer = this.#clock.setTimeout(() => {
      const current = this.#batches.get(session);
      if (current !== batch || batch.timerAt !== dueAt) return;
      this.#take(session, batch);
      this.#flush(session, batch.items, batch.timerReason ?? reason);
    }, Math.max(0, dueAt - now));
  }
}

/** Joins the visible text of one coalesced burst for the engine. */
export function joinBurstTexts(texts: readonly string[]): string {
  return texts.filter((text) => text.length > 0).join("\n\n");
}
