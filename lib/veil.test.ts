import { expect, test } from "nsh/test";
import {
  advanceVeil,
  chunkAlpha,
  chunkProgress,
  chunksHaveActiveMist,
  chunkSplit,
  clearVeils,
  commonPrefix,
  evictVeilRows,
  markVeilsSeeded,
  peekRowVeil,
  pruneSettledChunks,
  rowVeil,
  settleVeil,
  sliceChunks,
  VEIL_CURVE_POW,
  VEIL_EMA_SEED_MS,
  VEIL_MAX_FADE_MS,
  VEIL_MIN_FADE_MS,
  VEIL_MIST_CUTOFF,
  VEIL_MIST_EPSILON,
  VEIL_MIST_MAX_BLOCK_CHARS,
  VEIL_MIST_WEIGHT_DARK,
  VEIL_MIST_WEIGHT_LIGHT,
  veilBoost,
  veilDurationMs,
  veilEmaNext,
  veilEnd,
  veilOpacity,
  veilSplit,
  waveDelay,
  waveOf,
  type RowVeil,
  type VeilChunk,
} from "./veil";
import { closeHangingInline, mendSettledStrongEmphasis, mendStreamingMarkdown, PENDING_LINK_URL } from "./mend";

const fresh = (): RowVeil => ({ elems: new Map(), seeding: false, initialized: false, seenBlocks: 0, blockNodes: new Map() });
const seeded = (v: RowVeil): RowVeil => { v.initialized = true; return v; };

test("veil constants and cadence math", () => {
  // Final blur-in constants: cubic ease-out, 220–340ms clamp, 92ms EMA seed (~276ms initial).
  expect(VEIL_CURVE_POW).toBe(3);
  expect(VEIL_MIN_FADE_MS).toBe(220);
  expect(VEIL_MAX_FADE_MS).toBe(340);
  expect(VEIL_EMA_SEED_MS).toBe(92);
  expect(VEIL_MIST_MAX_BLOCK_CHARS).toBe(500);
  // duration = clamp(ema*3, 220, 340); seed 92 -> 276, fast stream -> floor, slow -> ceiling.
  expect(veilDurationMs(92)).toBe(276);
  expect(veilDurationMs(30)).toBe(220);
  expect(veilDurationMs(120)).toBe(340);
  // ema = ema*0.7 + min(gap,1000)*0.3.
  expect(veilEmaNext(160, 100)).toBe(160 * 0.7 + 100 * 0.3);
  expect(veilEmaNext(160, 5000)).toBe(160 * 0.7 + 1000 * 0.3);
  // boost = 1 + 0.3*max(0, n-2).
  expect(veilBoost(0)).toBe(1);
  expect(veilBoost(2)).toBe(1);
  expect(Math.abs(veilBoost(3) - 1.3) < 1e-6).toBe(true);
  expect(Math.abs(veilBoost(5) - 1.9) < 1e-6).toBe(true);
});

test("veil opacity curve: 1-(1-p)^3 cubic ease-out, clamped, monotonic", () => {
  expect(veilOpacity(0)).toBe(0);
  expect(veilOpacity(1)).toBe(1);
  const mid = veilOpacity(0.5);
  expect(mid).toBeGreaterThan(0.5);
  expect(Math.abs(mid - (1 - Math.pow(0.5, 3))) < 1e-6).toBe(true);
  expect(veilOpacity(-1)).toBe(0);
  expect(veilOpacity(2)).toBe(1);
  expect(veilOpacity(0.2)).toBeLessThan(veilOpacity(0.4));
});

test("veilSplit conserves Porter-Duff Source-Over opacity and separates light/dark weights", () => {
  expect(veilSplit(-0.5)).toEqual({ target: 0, crisp: 0, mist: 0 });
  expect(veilSplit(0)).toEqual({ target: 0, crisp: 0, mist: 0 });
  expect(veilSplit(1)).toEqual({ target: 1, crisp: 1, mist: 0 });
  expect(veilSplit(2)).toEqual({ target: 1, crisp: 1, mist: 0 });

  // At and past VEIL_MIST_CUTOFF (0.55), mist drops to 0 and crisp equals target.
  for (const p of [VEIL_MIST_CUTOFF, 0.6, 0.8, 0.99]) {
    const light = veilSplit(p, false);
    const dark = veilSplit(p, true);
    expect(light.mist).toBe(0);
    expect(light.crisp).toBe(light.target);
    expect(dark.mist).toBe(0);
    expect(dark.crisp).toBe(dark.target);
  }

  // Exact Porter-Duff Source-Over conservation across the active mist window.
  for (let i = 1; i < 100; i++) {
    const p = i / 100;
    for (const dark of [false, true]) {
      const { target, crisp, mist } = veilSplit(p, dark);
      const composed = crisp + mist * (1 - crisp);
      expect(Math.abs(composed - target)).toBeLessThan(1e-12);
      expect(crisp).toBeGreaterThanOrEqual(0);
      expect(crisp).toBeLessThanOrEqual(1);
      expect(mist).toBeGreaterThanOrEqual(0);
      expect(mist).toBeLessThanOrEqual(target);
    }
    if (p < VEIL_MIST_CUTOFF) {
      const light = veilSplit(p, false);
      const dark = veilSplit(p, true);
      expect(light.mist).toBeGreaterThan(0);
      expect(dark.mist).toBeGreaterThan(0);
      expect(VEIL_MIST_WEIGHT_DARK).toBeLessThan(VEIL_MIST_WEIGHT_LIGHT);
      expect(dark.mist).toBeLessThan(light.mist);
      expect(dark.crisp).toBeGreaterThan(light.crisp);
      expect(dark.target).toBe(light.target);
    }
  }
});

test("chunkSplit stays monotonic and same-frame consistent after pruneSettledChunks", () => {
  const v = seeded(fresh());
  advanceVeil(v, "aaa ", 0);
  advanceVeil(v, "aaa bbb ", 40);
  const chunks = advanceVeil(v, "aaa bbb ccc", 80);
  const tail = chunks[2];

  // Single-frame consistency: pruning once and querying chunkSplit multiple times at the same `now`
  // must return identical values without advancing peak twice.
  const t0 = 130;
  pruneSettledChunks(chunks, t0);
  const first = chunkSplit(chunks, tail, t0, 0, false);
  const second = chunkSplit(chunks, tail, t0, 0, false);
  expect(second).toEqual(first);
  expect(Math.abs(chunkAlpha(chunks, tail, t0, 0) - veilOpacity(chunkProgress(chunks, tail, t0, 0)))).toBeLessThan(1e-12);

  // Across intermediate frames, target and crisp remain monotonic and mist drops to 0 by cutoff.
  let prevTarget = 0;
  let sawMist = false;
  for (let t = 80; t <= 600; t += 8) {
    pruneSettledChunks(chunks, t);
    const s = chunkSplit(chunks, tail, t, 0, false);
    expect(s.target).toBeGreaterThanOrEqual(prevTarget - 1e-6);
    if (s.mist > VEIL_MIST_EPSILON) sawMist = true;
    prevTarget = s.target;
  }
  expect(sawMist).toBe(true);
  expect(prevTarget).toBe(1);
});

test("chunksHaveActiveMist is false at frame 0, true during mist window, and false past cutoff", () => {
  expect(chunksHaveActiveMist([], 1000)).toBe(false);

  // Single-word chunk (no wave delay).
  const single: VeilChunk[] = [{ start: 0, end: 5, startedAt: 1000, durationMs: 200 }];
  // Frame 0 (p === 0): mist is 0 -> false.
  expect(chunksHaveActiveMist(single, 1000)).toBe(false);
  // Mid-mist window (p = 0.2): mist > epsilon -> true.
  expect(chunksHaveActiveMist(single, 1040)).toBe(true);
  // Past VEIL_MIST_CUTOFF (p = 0.55 at t = 1110): mist === 0 -> false.
  expect(chunksHaveActiveMist(single, 1110)).toBe(false);
  expect(chunksHaveActiveMist(single, 1200)).toBe(false);

  // Multi-word wave chunk: head leads tail by 44ms.
  const waved: VeilChunk[] = [
    { start: 0, end: 18, startedAt: 2000, durationMs: 200, wave: waveOf("one two three four") },
  ];
  // Arrival frame (t = 2000): head p = 0, tail p = -0.22 -> no active mist yet.
  expect(chunksHaveActiveMist(waved, 2000)).toBe(false);
  // Early frame (t = 2016): head p = 0.08 -> active mist.
  expect(chunksHaveActiveMist(waved, 2016)).toBe(true);
  // At t = 2115: head p = 0.575 (>= cutoff), but tail p = (115 - 44)/200 = 0.355 (< cutoff) -> still active!
  expect(chunksHaveActiveMist(waved, 2115)).toBe(true);
  // At t = 2154: tail p = (154 - 44)/200 = 0.55 (cutoff) -> mist unmounts immediately!
  expect(chunksHaveActiveMist(waved, 2154)).toBe(false);
});

test("common prefix never splits a surrogate pair", () => {
  expect(commonPrefix("é", "è")).toBe(0); // wait: é/è differ in the low byte of a single char
  expect(commonPrefix("ab", "ab")).toBe(2);
  const a = "x🚀y";
  const b = "x🚀z"; // share "x🚀" (3 code units), differ at y/z
  expect(commonPrefix(a, b)).toBe(3);
  // If the prefix would end after a high surrogate, snap back.
  const c = "x🚀";
  expect(commonPrefix("x\uD83D\uDE80y", c)).toBe(3); // whole surrogate pair is shared
  // A prefix that would end inside a surrogate pair snaps back to the boundary.
  expect(commonPrefix("x\uD83D", "x\uD83D\uDE80")).toBe(1);
});

test("row veil: first-seen text is the baseline, only appends fade, chunks settle once", () => {
  const v = seeded(fresh());
  v.elems.set("root", { prev: "already on screen", chunks: [], emaMs: 160, lastAppend: null }); // attach adopted the text as its baseline
  const chunks = advanceVeil(v, "already on screen plus", 1000);
  expect(chunks).toHaveLength(1);
  expect(chunks[0].start).toBe(17);
  expect(chunks[0].end).toBe(22);
  // Settled after its duration (340ms max): never fades again.
  expect(advanceVeil(v, "already on screen plus", 1000 + 350)).toHaveLength(0);
  // A later append veils only the new suffix.
  const next = advanceVeil(v, "already on screen plus more", 1600);
  expect(next).toHaveLength(1);
  expect(next[0].start).toBe(22);
});

test("concurrent chunks fade independently; rewrites keep the committed prefix", () => {
  const v = seeded(fresh());
  advanceVeil(v, "one ", 0);
  const chunks = advanceVeil(v, "one two ", 100);
  expect(chunks).toHaveLength(2);
  expect(chunks[0].start).toBe(0);
  expect(chunks[1].start).toBe(4);
  // Non-append rewrite (markdown resolving): prefix kept, tail re-veiled.
  v.elems.set("root", { prev: "intro **bol", chunks: [{ start: 0, end: 11, startedAt: 0, durationMs: 400 }], emaMs: 160, lastAppend: null });
  const spans = advanceVeil(v, "intro bold", 50);
  expect(spans).toHaveLength(2);
  expect(spans[0].end).toBe(6);
  expect(spans[1].start).toBe(6);
});

test("settle clears the veil; sliceChunks shifts to local offsets", () => {
  const v = seeded(fresh());
  advanceVeil(v, "hello", 0);
  settleVeil(v, "hello");
  expect(advanceVeil(v, "hello", 10)).toHaveLength(0);
  const v2 = seeded(fresh());
  const chunks = advanceVeil(v2, "helloworld", 0);
  const local = sliceChunks(chunks, 5, 10);
  expect(local).toHaveLength(1);
  expect(local[0].start).toBe(0);
  expect(local[0].end).toBe(5);
  expect(sliceChunks(chunks, 20, 30)).toHaveLength(0);
});

test("rowVeil: a row first seen non-streaming seeds; a live row's first chunk fades", () => {
  clearVeils();
  // Not streaming at first sight (history, session switch): baseline, no fade.
  const history = rowVeil("history-row");
  expect(advanceVeil(history, "full reply", 0, true)).toHaveLength(0);
  // A streaming row seen already past a screenful is a re-attach: it seeds too.
  const mid = rowVeil("mid-row");
  expect(advanceVeil(mid, "x".repeat(300), 0)).toHaveLength(0);
  // A streaming row first seen short: its first text fades like any chunk.
  const live = rowVeil("live-row");
  const chunks = advanceVeil(live, "first text", 0);
  expect(chunks).toHaveLength(1);
  expect(chunks[0].start).toBe(0);
  // A short streaming row seeded on session landing (`markVeilsSeeded`) treats its initial text as committed baseline,
  // and only fades subsequent live deltas.
  markVeilsSeeded(["landed-short"]);
  const landed = rowVeil("landed-short");
  expect(advanceVeil(landed, "short baseline", 0)).toHaveLength(0);
  const delta = advanceVeil(landed, "short baseline + live delta", 40);
  expect(delta).toHaveLength(1);
  expect(delta[0].start).toBe("short baseline".length);
  clearVeils();
});

test("evictVeilRows removes only named rows, stops block animations, and drops their seeded marks", () => {
  clearVeils();
  const kept = rowVeil("kept-row");
  const gone = rowVeil("gone-row");
  let stopped = 0;
  gone.blockNodes.set(0, {
    stop: () => {
      stopped++;
    },
  });
  markVeilsSeeded(["seeded-gone", "turn:seeded-gone", "act:seeded-gone", "seeded-gone#actions"]);

  evictVeilRows(["gone-row", "seeded-gone"]);

  expect(peekRowVeil("gone-row")).toBeUndefined();
  expect(peekRowVeil("kept-row")).toBe(kept);
  expect(stopped).toBe(1);
  expect(gone.blockNodes.size).toBe(0);
  expect(gone.elems.size).toBe(0);
  expect(rowVeil("seeded-gone").seeding).toBe(false);
  clearVeils();
});

test("chunkAlpha stays monotonic across intermediate animation frames when boosted chunks retire", () => {
  const v = seeded(fresh());
  advanceVeil(v, "aaa ", 0);
  advanceVeil(v, "aaa bbb ", 40);
  const chunks = advanceVeil(v, "aaa bbb ccc", 80);
  expect(chunks).toHaveLength(3);
  const tailChunk = chunks[2];

  // Sample every 10ms across the entire fade without arriving deltas: alpha must never dip backward!
  let prevAlpha = 0;
  for (let t = 80; t <= 500; t += 10) {
    const a = chunkAlpha(chunks, tailChunk, t);
    expect(a).toBeGreaterThanOrEqual(prevAlpha - 1e-6);
    prevAlpha = a;
  }
  expect(prevAlpha).toBe(1);
});

test("a word's alpha never falls back when retiring chunks drop the live boost", () => {
  const target: VeilChunk = { start: 0, end: 7, startedAt: 0, durationMs: 100, wave: waveOf("one two") };
  const fillers: VeilChunk[] = Array.from({ length: 4 }, (_, i) => ({
    start: 8 + i * 4,
    end: 12 + i * 4,
    startedAt: 0,
    durationMs: 100,
  }));
  const chunks: VeilChunk[] = [target, ...fillers];

  // At 40ms all five chunks are active (boost 1.9); by 56ms the four older
  // chunks retire under that boost and the live boost drops to 1. The head
  // word's fixed wave lead must not drop with it.
  let previous = 0;
  for (let at = 0; at <= 144; at += 4) {
    const alpha = chunkAlpha(chunks, target, at, 0);
    expect(alpha).toBeGreaterThanOrEqual(previous - 1e-6);
    previous = alpha;
  }
  expect(previous).toBe(1);
});

test("continuous CJK text fades in small glyph steps without splitting surrogate pairs", () => {
  expect([...waveOf("一二三四五六七").at]).toEqual([[0, 0], [3, 22], [6, 44]]);

  const extended = waveOf("\u{20000}\u{20001}\u{20002}\u{20003}");
  expect([...extended.at.keys()]).toEqual([0, 6]);
  for (const key of extended.at.keys()) expect(key % 2).toBe(0);
});

test("closeHangingInline mends hanging inline edge cases", () => {
  // Trailing whitespace: closer goes BEFORE trailing space so it stays right-flanking
  expect(closeHangingInline("**bold ")).toBe("**bold** ");
  expect(closeHangingInline("*em\n")).toBe("*em*\n");

  // Half-streamed closers and nested closers
  expect(closeHangingInline("**bold*")).toBe("**bold**");
  expect(closeHangingInline("~~gone~")).toBe("~~gone~~");
  expect(closeHangingInline("**a *b")).toBe("**a *b***");
  expect(closeHangingInline("_a **b")).toBe("_a **b**_");

  // Intraword `*` and `_` stay literal
  expect(closeHangingInline("2*3 equals 6")).toBe("2*3 equals 6");
  expect(closeHangingInline("snake_case_name")).toBe("snake_case_name");

  // Setext heading flash guard: closers go above the underline, zero-width space appended
  expect(closeHangingInline("para\n-")).toBe("para\n-\u200B");
  expect(closeHangingInline("**b\n-")).toBe("**b**\n-\u200B");

  // Math shielding, prices, shell variables, and half display closers
  expect(closeHangingInline("so $x_{1} + b")).toBe("so $x_{1} + b");
  expect(closeHangingInline("so $a_1 * b_2$ done")).toBe("so $a_1 * b_2$ done");
  expect(closeHangingInline("costs $5 and **bo")).toBe("costs $5 and **bo**");
  expect(closeHangingInline("$$x^2$")).toBe("$$x^2$$");
  expect(closeHangingInline("echo $PATH:$HOME/bin **bo")).toBe("echo $PATH:$HOME/bin **bo**");
  expect(closeHangingInline("Escape \\[ in regex, **bold")).toBe("Escape \\[ in regex, **bold**");

  // Links & emphasis inside links
  expect(closeHangingInline("[docs](https://x.dev/lo")).toBe(`[docs](${PENDING_LINK_URL})`);
  expect(closeHangingInline("[**a")).toBe(`[**a**](${PENDING_LINK_URL})`);
  expect(closeHangingInline("**a [b")).toBe(`**a [b](${PENDING_LINK_URL})**`);

  // Closed code fence with blank lines inside does not confuse trailing inline mending
  const withFence = "```ts\nconst a = 1;\n\nconst b = 2;\n```\n**trailing bold ";
  expect(mendStreamingMarkdown(withFence).source).toBe("```ts\nconst a = 1;\n\nconst b = 2;\n```\n**trailing bold** ");
});

test("settled strong emphasis edge whitespace is repaired conservatively for display", () => {
  expect(mendSettledStrongEmphasis("4. ** prototype 方向**")).toBe("4.  **prototype 方向**");
  expect(mendSettledStrongEmphasis("5. **release 计划 **")).toBe("5. **release 计划** ");
  expect(mendSettledStrongEmphasis("6. ** final 验收 **")).toBe("6.  **final 验收** ");
  expect(mendSettledStrongEmphasis("normal **bold** text")).toBe("normal **bold** text");

  const fenced = "```md\n** literal **\n```\n** repair me **";
  expect(mendSettledStrongEmphasis(fenced)).toBe("```md\n** literal **\n```\n **repair me** ");
  expect(mendSettledStrongEmphasis("use `** literal **` code")).toBe("use `** literal **` code");
  expect(mendSettledStrongEmphasis("math $**x**$ stays put")).toBe("math $**x**$ stays put");
});

test("a chunk's fade travels word by word: the head leads, each word takes its turn, all settled together", () => {
  const v = seeded(fresh());
  const chunks = advanceVeil(v, "one two three four", 1000);
  expect(chunks).toHaveLength(1);
  const chunk = chunks[0];
  // Four words: the first starts on arrival, the last at the end of the wave.
  expect([...waveOf("one two three four").at]).toEqual([[0, 0], [4, 14.7], [8, 29.3], [14, 44]]);
  expect(waveDelay(chunk, 0)).toBe(0);
  expect(waveDelay(chunk, 8)).toBe(29.3); // "three" is the third word
  expect(waveDelay(chunk, 14)).toBe(44);
  // The head is the furthest along; a word inside holds back by its delay.
  // An EMA of 92ms gives a 276ms fade, and the wave is 44ms: well inside it by 120ms.
  const head = chunkAlpha(chunks, chunk, 1120);
  const fourth = chunkAlpha(chunks, chunk, 1120, 14);
  expect(chunkAlpha(chunks, chunk, 1120, 0)).toBeGreaterThan(fourth);
  expect(head).toBeGreaterThanOrEqual(fourth);
  // Nothing is never beyond the head, and no word goes backwards.
  let last = 0;
  for (let at = 1000; at < 1400; at += 8) {
    const alpha = chunkAlpha(chunks, chunk, at, 14);
    expect(alpha).toBeGreaterThanOrEqual(last);
    last = alpha;
  }
  // The chunk is done only once its last word is: the wave is counted, not cut off.
  expect(veilEnd([chunk])).toBe(1000 + chunk.durationMs + 44);
  expect(chunkAlpha(chunks, chunk, 1000 + chunk.durationMs + 48)).toBe(1);
  expect(chunks).toHaveLength(0);
});
