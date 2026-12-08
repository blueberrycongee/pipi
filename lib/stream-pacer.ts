import { batch, signal } from "nsh";

/**
 * Adaptive frame-paced buffer for streaming reply text.
 *
 * Bursty network deltas (> 8 chars) drain across frame-aligned 16ms ticks with
 * exponential catch-up (`ceil(backlog * 0.3)`, at least 6 chars) so sudden multi-line packets
 * flow into layout smoothly without multi-line jumps, while settled messages,
 * historical loads, seeded re-attaches, and `reduceMotion` always bypass buffering.
 *
 * A cut is also a fade boundary (`veil.ts`): half a word fading in, then the
 * other half fading in again, reads as a broken typewriter. So each cut lands
 * on a word's edge — back first, then forward — and what is left at the end
 * of a reply drains in one piece rather than a syllable a frame.
 */

const PACER_TICK_MS = 16;
/** A frame drain should win by a wide margin; this timer only takes over where rAF is never pumped. */
const PACER_FRAME_FALLBACK_MS = 40;
const PACER_IMMEDIATE_CHARS = 8;
const PACER_SEED_CHARS = 240;

interface PacerEntry {
  raw: string;
  shownLen: number;
  tick: ReturnType<typeof signal<number>>;
}

const entries = new Map<string, PacerEntry>();
const seededIds = new Set<string>();
const SEEDED_IDS_LIMIT = 2048;
let drainFrame: ReturnType<typeof requestAnimationFrame> | undefined;
let drainFallback: ReturnType<typeof setTimeout> | undefined;
let drainScheduled = false;
let drainTimeoutMode = false;
let lastDrainAt: number | undefined;

function noteSeededId(id: string): void {
  if (seededIds.has(id)) seededIds.delete(id);
  seededIds.add(id);
  while (seededIds.size > SEEDED_IDS_LIMIT) {
    const oldest = seededIds.keys().next().value;
    if (oldest === undefined) break;
    seededIds.delete(oldest);
  }
}

function commonSafePrefix(a: string, b: string): number {
  let p = 0;
  const n = Math.min(a.length, b.length);
  while (p < n && a.charCodeAt(p) === b.charCodeAt(p)) p++;
  if (p > 0 && p < b.length) {
    const c = b.charCodeAt(p - 1);
    if (c >= 0xd800 && c <= 0xdbff) p--;
  }
  return p;
}

/**
 * How far a cut may move to land on a word's edge instead of inside one. A cut
 * is a fade boundary: half a word fading in, then the other half fading in
 * again, reads as a broken typewriter. It looks back first (it never commits
 * more than its own step), then forward (finishing the word it landed in), so
 * each word fades once, whole.
 */
const PACER_BACK_WITHIN = 24;
const PACER_FORWARD_WITHIN = 8;
/** Below this much left to commit, the rest goes in one piece: no use cutting a
 * word's tail into frames of a syllable each. */
const PACER_TAIL_CHARS = 12;

/** CJK and other unspaced scripts: their words are laid out by the shaper, so a
 * cut between two of their glyphs is not a cut inside a word to the reader. */
const UNSPACED = /[\u2E80-\u9FFF\u3000-\u303F\uF900-\uFAFF\uAC00-\uD7AF\uFF00-\uFFEF]/;

const WS_RE = /\s/;
const WORD_RE = /[\p{L}\p{N}]/u;

/** Whether a break may fall between `a` and `b`: on a space or punctuation, or
 * anywhere in a script without word gaps — never between two letters of a word. */
function breakableHere(a: string, b: string): boolean {
  const ac = a.charCodeAt(0);
  const bc = b.charCodeAt(0);
  if (ac <= 0x20 || bc <= 0x20 || a === " " || b === " " || a === "\t" || b === "\t" || a === "\n" || b === "\n") return true;
  if (UNSPACED.test(a) || UNSPACED.test(b)) return true;
  return !(WORD_RE.test(a) && WORD_RE.test(b));
}

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/** Moves `end` onto the nearest clean break (back first, then forward); left where it is when none is near. */
function snapToWord(raw: string, pos: number, end: number): number {
  if (end <= pos || end >= raw.length) return end;
  const clean = (at: number) =>
    at > pos &&
    at < raw.length &&
    !isHighSurrogate(raw.charCodeAt(at - 1)) &&
    !isLowSurrogate(raw.charCodeAt(at)) &&
    breakableHere(raw[at - 1], raw[at]);
  if (clean(end)) return end;
  for (let at = end - 1; at > pos && end - at <= PACER_BACK_WITHIN; at--) {
    if (clean(at)) return at;
  }
  for (let at = end + 1; at < raw.length && at - end <= PACER_FORWARD_WITHIN; at++) {
    if (clean(at)) return at;
  }
  return end;
}

/** How many chars a frame takes of what is left, before the cut is moved onto a word's edge. */
const PACER_STEP_SHARE = 0.3;
const PACER_STEP_MIN = 6;

function nextSliceEnd(raw: string, pos: number, rem: number): number {
  // What is left is not worth cutting again: it drains as one piece.
  if (rem <= Math.max(PACER_IMMEDIATE_CHARS, PACER_TAIL_CHARS)) return raw.length;
  const step = Math.max(PACER_STEP_MIN, Math.ceil(rem * PACER_STEP_SHARE));
  let end = Math.min(raw.length, pos + step);
  // A cut never falls inside a character whose UTF-16 form is two code units.
  if (end > pos && end < raw.length && isHighSurrogate(raw.charCodeAt(end - 1))) end++;
  return snapToWord(raw, pos, end);
}

function clearDrainHandles() {
  if (drainFrame !== undefined) {
    cancelAnimationFrame(drainFrame);
    drainFrame = undefined;
  }
  if (drainFallback !== undefined) {
    clearTimeout(drainFallback);
    drainFallback = undefined;
  }
}

function cancelDrainSchedule() {
  clearDrainHandles();
  drainScheduled = false;
  drainTimeoutMode = false;
  lastDrainAt = undefined;
}

function hasPendingDrain(): boolean {
  for (const entry of entries.values()) {
    if (entry.shownLen < entry.raw.length) return true;
  }
  return false;
}

function stopDrainIfIdle() {
  if (!hasPendingDrain()) cancelDrainSchedule();
}

function drain() {
  drainScheduled = false;
  lastDrainAt = Date.now();
  let again = false;
  batch(() => {
    for (const entry of entries.values()) {
      const rem = entry.raw.length - entry.shownLen;
      if (rem <= 0) continue;
      entry.shownLen = nextSliceEnd(entry.raw, entry.shownLen, rem);
      entry.tick.update((n) => (n ?? 0) + 1);
      if (entry.shownLen < entry.raw.length) again = true;
    }
  });
  if (again) {
    ensureDrainScheduled();
  } else {
    drainTimeoutMode = false;
    lastDrainAt = undefined;
  }
}

function frameDrain() {
  drainFrame = undefined;
  if (!drainScheduled) return;
  if (drainTimeoutMode) {
    // A living frame takes back ownership immediately after a hidden/headless
    // timeout spell; the long fallback is only insurance if frames stop again.
    drainTimeoutMode = false;
    if (drainFallback !== undefined) {
      clearTimeout(drainFallback);
      drainFallback = setTimeout(timeoutDrain, PACER_FRAME_FALLBACK_MS);
    }
  }
  const now = Date.now();
  if (lastDrainAt !== undefined && now - lastDrainAt < PACER_TICK_MS) {
    // At 120Hz a frame arrives twice inside one logical tick: wait for the next
    // frame rather than doubling the stream's wall-clock drain rate.
    drainFrame = requestAnimationFrame(frameDrain);
    return;
  }
  if (drainFallback !== undefined) {
    clearTimeout(drainFallback);
    drainFallback = undefined;
  }
  drain();
}

function timeoutDrain() {
  drainFallback = undefined;
  if (!drainScheduled) return;
  if (drainFrame !== undefined) {
    cancelAnimationFrame(drainFrame);
    drainFrame = undefined;
    // Headless tests expose but never pump rAF. After one missed frame, finish
    // this drain on plain 16ms timers; the next drain tries rAF first again.
    drainTimeoutMode = true;
  }
  drain();
}

function scheduleDrain() {
  const canFrame = typeof requestAnimationFrame === "function" && typeof cancelAnimationFrame === "function";
  if (canFrame) drainFrame = requestAnimationFrame(frameDrain);
  drainFallback = setTimeout(timeoutDrain, drainTimeoutMode || !canFrame ? PACER_TICK_MS : PACER_FRAME_FALLBACK_MS);
}

function ensureDrainScheduled() {
  if (drainScheduled) return;
  drainScheduled = true;
  scheduleDrain();
}

/** Marks existing row ids as seeded so initial re-attaches display existing text immediately. */
export function markPacersSeeded(ids: Iterable<string>): void {
  for (const id of ids) noteSeededId(id);
}

/** Diagnostic bound used by long-session memory tests. */
export function seededPacerCount(): number {
  return seededIds.size;
}

/** Diagnostic count of live per-row pacer entries. */
export function pacedEntryCount(): number {
  return entries.size;
}

/** Whether a drain frame or fallback timer is currently scheduled (diagnostic). */
export function pacerDrainActive(): boolean {
  return drainScheduled;
}

/** Evicts pacer state for rows whose conversation surface is being released. */
export function evictPacerRows(ids: Iterable<string>): void {
  for (const id of ids) {
    entries.delete(id);
    seededIds.delete(id);
    seededIds.delete(`turn:${id}`);
    seededIds.delete(`act:${id}`);
    seededIds.delete(`media:${id}`);
    seededIds.delete(`persona:${id}`);
    seededIds.delete(`${id}#actions`);
  }
  stopDrainIfIdle();
}

/** Clears all pacer buffers and timers across conversation switches. */
export function clearPacers(): void {
  cancelDrainSchedule();
  entries.clear();
  seededIds.clear();
}

/** Returns the display-ready prefix for a streaming reply row.
 * When `seed` is true (e.g. during attach hydration/replay), adopts `text` whole
 * as the baseline so subsequent live deltas pace smoothly from its end. */
export function pacedStreamText(id: string, text: string, streaming: boolean, reduced = false, seed = false): string {
  if (!streaming || reduced) {
    // A settled row with no pacing state anywhere has nothing to evict and no drain to stop.
    if (entries.size === 0 && seededIds.size === 0) return text;
    evictPacerRows([id]);
    return text;
  }

  if (seededIds.delete(id) || seed) {
    const prev = entries.get(id);
    entries.set(id, { raw: text, shownLen: text.length, tick: prev?.tick ?? signal(0) });
    stopDrainIfIdle();
    return text;
  }

  let entry = entries.get(id);
  if (!entry) {
    if (text.length > PACER_SEED_CHARS) {
      entries.set(id, { raw: text, shownLen: text.length, tick: signal(0) });
      stopDrainIfIdle();
      return text;
    }
    entry = { raw: text, shownLen: 0, tick: signal(0) };
    entries.set(id, entry);
  }

  if (text !== entry.raw) {
    if (entry.shownLen > 0) {
      // Whether what is already shown still heads the new text. Compared in
      // place against `raw` — no `slice` copy — and a shorter text or a changed
      // edge char rejects in O(1); only a plausible append walks the prefix.
      const raw = entry.raw;
      const shown = entry.shownLen;
      let heads = text.length >= shown && text.charCodeAt(shown - 1) === raw.charCodeAt(shown - 1);
      for (let i = 0; heads && i < shown - 1; i++) {
        if (text.charCodeAt(i) !== raw.charCodeAt(i)) heads = false;
      }
      if (!heads) {
        // A replacement, not an append: rewind to what survived. The first
        // difference lies inside the shown window, so scanning `raw` finds the
        // same prefix the shown slice would.
        entry.shownLen = commonSafePrefix(raw, text);
      }
    }
    entry.raw = text;
  }

  const rem = text.length - entry.shownLen;
  if (rem <= PACER_IMMEDIATE_CHARS) {
    entry.shownLen = text.length;
    return text;
  }

  if (entry.shownLen === 0 || !drainScheduled) {
    const startingIdle = !drainScheduled;
    entry.shownLen = nextSliceEnd(text, entry.shownLen, rem);
    // A row joining a drain already in flight waits for that frame chain; only
    // the first slice of an idle chain starts its 16ms clock.
    if (startingIdle && entry.shownLen < text.length) lastDrainAt = Date.now();
  }
  entry.tick();
  if (entry.shownLen < text.length) ensureDrainScheduled();
  return text.slice(0, entry.shownLen);
}
