// Streaming fade veil:
//
// - Streamed text commits to layout immediately (zero positional offset).
// - Each rendered element inside a row (`ElemVeil`) tracks its own previously
//   committed flat text independently, so multiple paragraphs, headings, list
//   items, blockquotes, and code blocks never clobber each other's fade state.
// - Per-chunk fade duration adapts to stream cadence via EMA (`clamp(ema * 3, 220, 340)`),
//   with a fast-stream boost when 3+ chunks are fading concurrently.
// - Attach baseline seeding prevents re-fading already-streamed content when
//   switching back to a session or recycling a `List` cell.

/** EMA seed for the inter-append gap (`VEIL_EMA_SEED_MS`). */
export const VEIL_EMA_SEED_MS = 92;
/** Duration clamp (`VEIL_MIN_FADE_MS` / `VEIL_MAX_FADE_MS`). */
export const VEIL_MIN_FADE_MS = 220;
export const VEIL_MAX_FADE_MS = 340;
/** Dissolve exponent (`1 - (1 - p)^3`, cubic ease-out). */
export const VEIL_CURVE_POW = 3;
/** Normalized progress at which the blurred mist overlay finishes focusing into the crisp base layer. */
export const VEIL_MIST_CUTOFF = 0.55;
/** Light-mode mist optical weight (balances perceived density across crisp + blurred layers). */
export const VEIL_MIST_WEIGHT_LIGHT = 0.90;
/** Dark-mode mist optical weight (slightly calmer to prevent halo glare on dark surfaces). */
export const VEIL_MIST_WEIGHT_DARK = 0.84;
/** Below this mist alpha, a span is skipped in the blur layer and the layer drops to idle (`opacity: 0`, no blur filter). */
export const VEIL_MIST_EPSILON = 0.005;
/** Maximum flat-text length of a single streaming block/item eligible for dual-layer mist blur.
 * Longer blocks gracefully degrade to single-layer cubic ease-out fade to avoid rebuilding two huge
 * `<Text>` trees and running full-height offscreen `CIGaussianBlur` every frame. */
export const VEIL_MIST_MAX_BLOCK_CHARS = 500;
/** Gap clamp feeding the EMA (`min(gap, 1000)`). */
const VEIL_GAP_CLAMP_MS = 1000;
/** First-seen text longer than this indicates re-attaching mid-reply: seed baseline. */
export const VEIL_ATTACH_SEED_CHARS = 240;

/**
 * How long the fade takes to travel the whole of one appended chunk (ms). A
 * chunk is what arrived between two frames: at a fast stream that is a couple
 * of words, at a burst a whole line. Lit on one frame it is a slab that pops;
 * travelling word by word it reads as the reply being written. Bounded, so a
 * long chunk is a sweep and not a crawl, and so no chunk outlives its fade by
 * more than this.
 */
export const VEIL_WAVE_MS = 44;

/** Text alpha for fade progress `p` (0..1): `1 - (1 - p)^3`. */
export function veilOpacity(p: number): number {
  const q = Math.min(1, Math.max(0, p));
  return 1 - Math.pow(1 - q, VEIL_CURVE_POW);
}

/** Exact Porter-Duff Source-Over decomposition of perceived opacity into crisp base + blurred mist layers. */
export interface VeilSplit {
  /** Total target perceived opacity: `1 - (1 - p)^3`. Used for inline backgrounds & settled check. */
  target: number;
  /** Crisp base layer text opacity. */
  crisp: number;
  /** Blurred mist overlay text opacity (`0` at `p <= 0` and `p >= VEIL_MIST_CUTOFF`). */
  mist: number;
}

/** Splits normalized progress `p` (0..1) into crisp + mist layer opacities conserving `crisp + mist * (1 - crisp) === target`. */
export function veilSplit(p: number, dark = false): VeilSplit {
  const q = Math.min(1, Math.max(0, p));
  if (q <= 0) return { target: 0, crisp: 0, mist: 0 };
  if (q >= 1) return { target: 1, crisp: 1, mist: 0 };
  const target = veilOpacity(q);
  if (q >= VEIL_MIST_CUTOFF) return { target, crisp: target, mist: 0 };
  const fog = 1 - q / VEIL_MIST_CUTOFF;
  const weight = dark ? VEIL_MIST_WEIGHT_DARK : VEIL_MIST_WEIGHT_LIGHT;
  const mist = target * fog * fog * weight;
  // Exact Porter-Duff Source-Over conservation: crisp + mist * (1 - crisp) === target
  const crisp = Math.min(1, Math.max(0, (target - mist) / (1 - mist)));
  return { target, crisp, mist };
}

/** Chunk fade duration from inter-append EMA (`clamp(ema * 3, 220, 340)`). */
export function veilDurationMs(emaMs: number): number {
  return Math.min(VEIL_MAX_FADE_MS, Math.max(VEIL_MIN_FADE_MS, emaMs * 3));
}

/** Fast-stream boost: 3+ concurrent chunks speed up by 30% each (`1 + 0.3 * max(0, n - 2)`). */
export function veilBoost(activeChunks: number): number {
  return 1 + 0.3 * Math.max(0, activeChunks - 2);
}

/** EMA update on a new append gap (`ema * 0.7 + min(gap, 1000) * 0.3`). */
export function veilEmaNext(emaMs: number, gapMs: number): number {
  return emaMs * 0.7 + Math.min(gapMs, VEIL_GAP_CLAMP_MS) * 0.3;
}

/** Longest common prefix length of `a` and `b`, snapped back so it never splits
 * a UTF-16 surrogate pair (`common_prefix`). */
export function commonPrefix(a: string, b: string): number {
  let p = 0;
  const n = Math.min(a.length, b.length);
  while (p < n && a.charCodeAt(p) === b.charCodeAt(p)) p++;
  if (p > 0 && p < b.length) {
    const c = b.charCodeAt(p - 1);
    if (c >= 0xd800 && c <= 0xdbff) p--;
  }
  return p;
}

/** One appended chunk of text mid-fade. */
export interface VeilChunk {
  /** UTF-16 range `[start, end)` within the element's flat text. */
  start: number;
  end: number;
  startedAt: number;
  /** Fade duration (ms) fixed at arrival from the cadence EMA. */
  durationMs: number;
  /** Where each word of the chunk starts fading, by its offset in the chunk, in ms from `startedAt`:
   * the fade travels through the chunk word by word instead of lighting all of it on one frame. */
  wave?: { last: number; at: Map<number, number> };
  /** Highest normalized progress its last word reached (below 0 until the wave gets there), so
   * retiring earlier chunks never regresses alpha. The chunk is done when its last word is. */
  peak?: number;
  /** Set when `pruneSettledChunks` removes this chunk, so `chunkAlpha` can skip the O(n) lookup. */
  settled?: boolean;
}

/** Per-element chunk tracker (`ElemVeil`). */
export interface ElemVeil {
  prev: string;
  chunks: VeilChunk[];
  emaMs: number;
  lastAppend: number | null;
}

/** Per-row veil state keyed by element discriminator (`RowVeil`). */
export interface RowVeil {
  elems: Map<string, ElemVeil>;
  /** True during the initial attach pass of a non-streaming or mid-stream-reattached row. */
  seeding: boolean;
  initialized: boolean;
  /** Block indexes already surfaced, so newly-created structural blocks can fade smoothly once. */
  seenBlocks: number;
  blockNodes: Map<number, unknown>;
}

const rowVeils = new Map<string, RowVeil>();
const seededVeilIds = new Set<string>();
const veilReleaseTimers = new Map<string, ReturnType<typeof setTimeout>>();
const SEEDED_VEIL_IDS_LIMIT = 2048;

function noteSeededVeilId(id: string): void {
  if (seededVeilIds.has(id)) seededVeilIds.delete(id);
  seededVeilIds.add(id);
  while (seededVeilIds.size > SEEDED_VEIL_IDS_LIMIT) {
    const oldest = seededVeilIds.keys().next().value;
    if (oldest === undefined) break;
    seededVeilIds.delete(oldest);
  }
}

/** Marks row ids whose initial attach pass should seed existing text without re-fading from alpha 0. */
export function markVeilsSeeded(ids: Iterable<string>): void {
  for (const id of ids) noteSeededVeilId(id);
}

/**
 * Marks row ids so their next veil pass adopts all current text and structural
 * blocks as settled — even if the row already had an initialized veil from a
 * cached/snapshot view before `landHistory` caught it up. Subsequent live
 * deltas after that pass continue fading normally.
 */
export function reseedVeils(ids: Iterable<string>): void {
  for (const id of ids) {
    noteSeededVeilId(id);
    const v = rowVeils.get(id);
    if (v) {
      v.seeding = true;
      for (const el of v.elems.values()) {
        el.chunks.length = 0;
      }
    }
  }
}

function createElemVeil(seed = ""): ElemVeil {
  return {
    prev: seed,
    chunks: [],
    emaMs: VEIL_EMA_SEED_MS,
    lastAppend: null,
  };
}

/** Returns (or creates) the `RowVeil` for row `id`. */
export function rowVeil(id: string): RowVeil {
  let v = rowVeils.get(id);
  if (!v) {
    v = {
      elems: new Map(),
      seeding: seededVeilIds.delete(id),
      initialized: false,
      seenBlocks: 0,
      blockNodes: new Map(),
    };
    rowVeils.set(id, v);
  } else if (seededVeilIds.delete(id)) {
    v.seeding = true;
  }
  return v;
}

/** Returns the `RowVeil` for row `id` only when one already exists. */
export function peekRowVeil(id: string): RowVeil | undefined {
  return rowVeils.get(id);
}

/** Begins a document pass on `v`, determining whether initial elements should seed without fading. */
export function beginVeilPass(v: RowVeil, totalChars: number, streaming: boolean): void {
  if (!v.initialized) {
    v.initialized = true;
    // Historical rows or mid-reply session re-attaches adopt existing text as baseline without fading.
    if (!streaming || totalChars > VEIL_ATTACH_SEED_CHARS) {
      v.seeding = true;
    }
  }
}

/** Completes the initial attach pass so any blocks/elements arriving afterwards fade normally. */
export function finishVeilPass(v: RowVeil): void {
  v.seeding = false;
}

/** Continuous CJK text has no spaces to take turns on: the wave steps through it a few glyphs at a time. */
const CJK_WAVE_STEP_CHARS = 3;
function charWidthAt(text: string, at: number): number {
  const first = text.charCodeAt(at);
  const second = text.charCodeAt(at + 1);
  return first >= 0xd800 && first <= 0xdbff && second >= 0xdc00 && second <= 0xdfff ? 2 : 1;
}

/** The unspaced-script ranges as number comparisons, so the per-glyph check allocates nothing. */
function isUnspacedScriptAt(text: string, at: number): boolean {
  const cp = text.codePointAt(at);
  if (cp === undefined || (cp >= 0xd800 && cp <= 0xdfff)) return false;
  return (
    (cp >= 0x2e80 && cp <= 0x9fff) ||
    (cp >= 0x3000 && cp <= 0x303f) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xac00 && cp <= 0xd7af) ||
    (cp >= 0xff00 && cp <= 0xffef) ||
    (cp >= 0x20000 && cp <= 0x2ebef)
  );
}

/** Starts inside one whitespace-delimited token: whole for a Latin word, every few glyphs through a CJK run. */
function waveTokenStarts(piece: string, start: number, end: number): number[] {
  const starts: number[] = [];
  let at = start;
  let plainStart: number | undefined;
  while (at < end) {
    const width = charWidthAt(piece, at);
    if (!isUnspacedScriptAt(piece, at)) {
      if (plainStart === undefined) plainStart = at;
      at += width;
      continue;
    }

    if (plainStart !== undefined) {
      starts.push(plainStart);
      plainStart = undefined;
    }
    starts.push(at);
    let stepped = 0;
    while (at < end && isUnspacedScriptAt(piece, at)) {
      at += charWidthAt(piece, at);
      stepped++;
      if (stepped === CJK_WAVE_STEP_CHARS && at < end && isUnspacedScriptAt(piece, at)) {
        starts.push(at);
        stepped = 0;
      }
    }
  }
  if (plainStart !== undefined) starts.push(plainStart);
  return starts;
}

/** One `\s` test as char codes (exactly the RegExp whitespace set), so the scan allocates no slice and starts no regex. */
function isWhitespaceCode(code: number): boolean {
  return (
    code === 0x20 ||
    (code >= 0x09 && code <= 0x0d) ||
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

/**
 * Where each word of an appended `piece` starts fading, by its offset in the
 * chunk, in ms from the chunk's arrival: every word takes its turn, the first
 * at once and the last `VEIL_WAVE_MS` later. A cut inside a word (a span
 * boundary in the renderer) reads the word it is in.
 */
export function waveOf(piece: string): { last: number; at: Map<number, number> } {
  const words: number[] = [];
  let at = 0;
  while (at < piece.length) {
    // A word runs to the space after it, so a word and the gap before the next fade as one.
    let stop = at;
    while (stop < piece.length && !isWhitespaceCode(piece.charCodeAt(stop))) stop++;
    if (stop > at) {
      for (const word of waveTokenStarts(piece, at, stop)) words.push(word);
    }
    at = stop + 1;
  }
  const turns = Math.max(1, words.length - 1);
  const map = new Map<number, number>();
  words.forEach((word, i) => map.set(word, Math.round((VEIL_WAVE_MS * i) / turns * 10) / 10));
  return { last: words.length > 1 ? map.get(words[words.length - 1])! : 0, at: map };
}

/** The delay (ms) a word `offset` characters into `chunk` waits for: the turn of the word it is in. */
export function waveDelay(chunk: VeilChunk, offset: number): number {
  const wave = chunk.wave;
  if (!wave) return 0;
  // The last word start at or before `offset`: its turn is the one this character waits for.
  let turn = 0;
  let found = false;
  for (const [at, waits] of wave.at) {
    if (at > offset) continue;
    if (!found || at >= turn) {
      turn = at;
      found = true;
    }
  }
  return found ? wave.at.get(turn)! : wave.last;
}

/** Advances a single element (`elemKey`) inside `v` to `text` at `now` (ms).
 * Idempotent when `text` is unchanged; returns active fading chunks for this element. */
export function advanceElemVeil(v: RowVeil, elemKey: string, text: string, now: number): VeilChunk[] {
  if (v.seeding) {
    const existing = v.elems.get(elemKey);
    if (existing) {
      existing.prev = text;
      existing.chunks.length = 0;
    } else {
      v.elems.set(elemKey, createElemVeil(text));
    }
    return [];
  }
  let el = v.elems.get(elemKey);
  if (!el) {
    el = createElemVeil();
    v.elems.set(elemKey, el);
  }

  if (text !== el.prev) {
    const p = commonPrefix(el.prev, text);
    el.chunks = el.chunks.filter((c) => {
      c.end = Math.min(c.end, p);
      return c.start < c.end;
    });
    if (text.length > p) {
      if (el.lastAppend !== null) {
        el.emaMs = veilEmaNext(el.emaMs, Math.max(0, now - el.lastAppend));
      }
      el.lastAppend = now;
      el.chunks.push({
        start: p,
        end: text.length,
        startedAt: now,
        durationMs: veilDurationMs(el.emaMs),
        wave: waveOf(text.slice(p)),
      });
    }
    el.prev = text;
  }

  pruneSettledChunks(el.chunks, now);
  return el.chunks;
}

/**
 * The last `now` each chunk array was pruned at. `chunkAlpha` runs once per
 * span, but a frame's spans share one `now`, and re-pruning the same chunks at
 * the same `now` is a no-op: peaks only ever rise, so the retained set and the
 * returned boost come out identical. Only the frame's first prune walks.
 */
const lastPruneAt = new WeakMap<VeilChunk[], number>();

/**
 * Prunes settled chunks in place at `now`, matching the per-frame
 * `ElemVeil::advance` retain (`elapsed * boost < duration_ms`). Mutating in
 * place keeps `chunkAlpha` monotonic across intermediate animation frames even
 * when no new text delta has arrived yet: once a boosted chunk reaches full
 * opacity it stays retired, so later frames never see `boost` snap backward
 * when its unboosted `durationMs` elapses.
 */
export function pruneSettledChunks(chunks: VeilChunk[], now: number): number {
  if (chunks.length === 0) return 1;
  if (lastPruneAt.get(chunks) === now) return veilBoost(chunks.length);
  const initialBoost = veilBoost(chunks.length);
  let write = 0;
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i];
    const p = Math.max(c.peak ?? Number.NEGATIVE_INFINITY, progressOf(c, now, initialBoost));
    c.peak = p;
    if (p < 1) {
      chunks[write++] = c;
    } else {
      c.settled = true;
    }
  }
  chunks.length = write;
  lastPruneAt.set(chunks, now);
  return veilBoost(chunks.length);
}

/** How far the fade of `c`'s last word has got at `now`: the wave reaches it `wave.last` after arrival. */
function progressOf(c: VeilChunk, now: number, boost: number): number {
  const spent = now - c.startedAt;
  if (!c.wave) return (spent * boost) / c.durationMs;
  return ((spent - c.wave.last) * boost) / c.durationMs;
}

/** Normalized progress (0..1) of `chunk` inside `chunks` at `now` (monotonic across retiring boosts). */
export function chunkProgress(chunks: VeilChunk[], chunk: VeilChunk, now: number, offset?: number): number {
  const boost = pruneSettledChunks(chunks, now);
  if (chunk.settled) return 1;
  // The last word's progress is the chunk's: what it has done, never undone by a later frame.
  const tail = Math.max(chunk.peak ?? Number.NEGATIVE_INFINITY, progressOf(chunk, now, boost));
  chunk.peak = tail;
  if (tail >= 1) {
    chunk.settled = true;
    const idx = chunks.indexOf(chunk);
    if (idx >= 0) chunks.splice(idx, 1);
    return 1;
  }
  const raw =
    offset === undefined || !chunk.wave
      ? tail
      : tail + (chunk.wave.last - waveDelay(chunk, offset)) / chunk.durationMs;
  return Math.min(1, Math.max(0, raw));
}

/** The text alpha (0..1) of `chunk` at `now`, one of the element's `chunks`: a
 * backed-up stream (3+ fading at once) runs its fades faster. 1 once settled. */
export function chunkAlpha(chunks: VeilChunk[], chunk: VeilChunk, now: number, offset?: number): number {
  return veilOpacity(chunkProgress(chunks, chunk, now, offset));
}

/** Crisp + blurred mist opacity split of `chunk` at `now`. */
export function chunkSplit(chunks: VeilChunk[], chunk: VeilChunk, now: number, offset?: number, dark = false): VeilSplit {
  return veilSplit(chunkProgress(chunks, chunk, now, offset), dark);
}

/**
 * Whether any chunk in `chunks` currently has a word with visible mist (`mist > VEIL_MIST_EPSILON`)
 * at `now`. Returns `false` at `p === 0` (arrival frame) and immediately once past `VEIL_MIST_CUTOFF`.
 */
export function chunksHaveActiveMist(chunks: VeilChunk[], now: number, dark = false): boolean {
  if (chunks.length === 0) return false;
  const boost = pruneSettledChunks(chunks, now);
  for (const c of chunks) {
    if (c.settled) continue;
    const tail = Math.max(c.peak ?? Number.NEGATIVE_INFINITY, progressOf(c, now, boost));
    if (tail >= 1) continue;
    const wave = c.wave;
    if (!wave || wave.at.size === 0) {
      if (veilSplit(tail, dark).mist > VEIL_MIST_EPSILON) return true;
      continue;
    }
    const head = tail + wave.last / c.durationMs;
    if (head <= 0 || tail >= VEIL_MIST_CUTOFF) continue;
    const spanLen = c.end - c.start;
    let checked = false;
    let firstWord = Number.POSITIVE_INFINITY;
    for (const [wordOffset, delay] of wave.at) {
      if (wordOffset < firstWord) firstWord = wordOffset;
      if (wordOffset >= spanLen) continue;
      checked = true;
      const p = tail + (wave.last - delay) / c.durationMs;
      if (veilSplit(p, dark).mist > VEIL_MIST_EPSILON) return true;
    }
    // Leading whitespace before the first word (or a chunk truncated before its first word)
    // maps via `waveDelay` to `wave.last`, whose progress is `tail`.
    if ((!checked || firstWord > 0) && veilSplit(tail, dark).mist > VEIL_MIST_EPSILON) {
      return true;
    }
  }
  return false;
}

/** Upper bound on when the last of `chunks` finishes fading — its last word, counted (0 when empty). */
export function veilEnd(chunks: readonly VeilChunk[]): number {
  let end = 0;
  for (const c of chunks) end = Math.max(end, c.startedAt + c.durationMs + (c.wave?.last ?? 0));
  return end;
}

/** Legacy single-element wrapper kept for compatibility. */
export function advanceVeil(v: RowVeil, text: string, now: number, attachSeeds = false): VeilChunk[] {
  beginVeilPass(v, text.length, !attachSeeds);
  const out = advanceElemVeil(v, "root", text, now);
  finishVeilPass(v);
  return out;
}

/** Settles all elements in `v` immediately (stream finished or reduced motion). */
export function settleVeil(v: RowVeil, text?: string): void {
  v.seeding = false;
  for (const el of v.elems.values()) {
    el.chunks = [];
  }
  if (text !== undefined) {
    const root = v.elems.get("root");
    if (root) root.prev = text;
  }
}

/** Whether any element in `v` still has chunks actively fading. */
export function veilIsFading(v: RowVeil): boolean {
  for (const el of v.elems.values()) {
    if (el.chunks.length > 0) return true;
  }
  return false;
}

/** Intersects chunk ranges with `[start, end)` shifted to local offsets (`slice_spans`). */
export function sliceChunks(chunks: readonly VeilChunk[], start: number, end: number): { start: number; end: number; chunk: VeilChunk }[] {
  if (chunks.length === 0 || start >= end) return [];
  const out: { start: number; end: number; chunk: VeilChunk }[] = [];
  for (const c of chunks) {
    const s = Math.max(c.start, start);
    const e = Math.min(c.end, end);
    if (s < e) out.push({ start: s - start, end: e - start, chunk: c });
  }
  return out;
}

function disposeRowVeil(v: RowVeil): void {
  for (const node of v.blockNodes.values()) {
    const stop = (node as { stop?: () => unknown } | null | undefined)?.stop;
    if (typeof stop === "function") void stop.call(node);
  }
  v.blockNodes.clear();
  v.elems.clear();
}

function cancelRowVeilRelease(id: string): void {
  const timer = veilReleaseTimers.get(id);
  if (timer !== undefined) clearTimeout(timer);
  veilReleaseTimers.delete(id);
}

/** A streaming row's veil is live again, so any settle-release timer for it is obsolete. */
export function keepRowVeil(id: string): void {
  cancelRowVeilRelease(id);
}

/** Disposes and forgets one row veil, optionally only when it is still the exact object the caller advanced. */
export function releaseRowVeil(id: string, expected?: RowVeil): boolean {
  cancelRowVeilRelease(id);
  const v = rowVeils.get(id);
  if (!v || (expected !== undefined && v !== expected)) return false;
  disposeRowVeil(v);
  rowVeils.delete(id);
  return true;
}

/**
 * Releases a settled row veil after its final text/block fades have had their
 * last frame. The exact object is checked before deletion: a same-id row that
 * somehow became live again is never released by the old pass.
 */
export function scheduleRowVeilRelease(id: string, delayMs: number): void {
  cancelRowVeilRelease(id);
  const expected = rowVeils.get(id);
  if (!expected) return;
  if (delayMs <= 0) {
    releaseRowVeil(id, expected);
    return;
  }
  veilReleaseTimers.set(
    id,
    setTimeout(() => {
      veilReleaseTimers.delete(id);
      releaseRowVeil(id, expected);
    }, delayMs),
  );
}

/** Diagnostic bound used by long-session memory tests. */
export function rowVeilCount(): number {
  return rowVeils.size;
}

/** Diagnostic bound used by long-session memory tests. */
export function seededVeilIdCount(): number {
  return seededVeilIds.size;
}

/** Evicts the veil state of rows whose conversation surface is being released. */
export function evictVeilRows(ids: Iterable<string>): void {
  for (const id of ids) {
    cancelRowVeilRelease(id);
    const v = rowVeils.get(id);
    if (v) {
      disposeRowVeil(v);
      rowVeils.delete(id);
    }
    seededVeilIds.delete(id);
    seededVeilIds.delete(`turn:${id}`);
    seededVeilIds.delete(`act:${id}`);
    seededVeilIds.delete(`media:${id}`);
    seededVeilIds.delete(`persona:${id}`);
    seededVeilIds.delete(`${id}#actions`);
  }
}

/** Clears all veil states across session switches. */
export function clearVeils(): void {
  for (const timer of veilReleaseTimers.values()) clearTimeout(timer);
  veilReleaseTimers.clear();
  for (const v of rowVeils.values()) disposeRowVeil(v);
  rowVeils.clear();
  seededVeilIds.clear();
}
