import { signal } from "nsh";

/**
 * Calibrated visual line estimation for sent user bubbles (`views/Rows.tsx`)
 * before the platform's first `onTextLayout` pass runs.
 *
 * Why this matters:
 * - A user bubble renders at `min(72%, 520pt)` (SMS) or `min(70%, 580pt)`
 *   (coding) of the 960pt stage (`lib/layout.ts`) with `14pt` text; the SMS
 *   bubble's inner text width tops out at `520 - 28 = 492pt` (~80 narrow Latin
 *   columns, not 68), the width `currentSmsBubbleInnerWidth` hands in here.
 * - Counting UTF-16 code units (`charCodeAt >= 0x2e80 ? 2 : 1`) treated every
 *   surrogate-pair emoji as 4 columns and ZWJ emoji clusters (`👨‍👩‍👧‍👦`) as
 *   18+ columns, systematically overestimating borderline messages so they
 *   rendered folded (`line-clamp-6`) on Frame 1 and popped open on Frame 2.
 * - Here we segment grapheme clusters (`Intl.Segmenter` when present, with an
 *   equivalent scalar-value cluster scanner for QuickJS), measure calibrated
 *   `14pt` glyph widths with word wrapping, and require a conservative margin
 *   (`USER_PREFOLD_LINES`) before pre-folding wrapped prose without hard breaks.
 */

/** A sent message that lays out past this many lines folds to a preview. */
export const USER_FOLD_LINES = 6;

/**
 * Wrapped prose without >6 hard line breaks only pre-folds ahead of
 * `onTextLayout` once its estimated height clearly clears the 6-line clamp, so
 * borderline messages (~5–7 lines) never fold on Frame 1 and pop open on Frame 2.
 */
export const USER_PREFOLD_LINES = 8;

/**
 * The measured visual line count of each user bubble's text, keyed by stable text content
 * signature + reading size so cold switches (which mint fresh row ids) hit the
 * measured line count on Frame 1 without folding/unfolding on Frame 2.
 */
const USER_LINE_COUNTS_LIMIT = 500;
const userLineCounts = signal<Record<string, number>>({});

export function userTextSig(text: string): string {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${text.length}:${(h >>> 0).toString(36)}`;
}

export function userLineMeasureKey(text: string, readingSizePt: number): string {
  return `${userTextSig(text)}:${readingSizePt}`;
}

export function measuredUserLineCount(text: string, readingSizePt: number): number | undefined {
  return userLineCounts()[userLineMeasureKey(text, readingSizePt)];
}

/** Records one native text-layout pass; returns whether the cached count changed. */
export function noteUserMeasuredLines(text: string, readingSizePt: number, n: number): boolean {
  const key = userLineMeasureKey(text, readingSizePt);
  if (n === userLineCounts()[key]) return false;
  userLineCounts.update((all) => {
    const keys = Object.keys(all);
    if (keys.length >= USER_LINE_COUNTS_LIMIT) {
      const trimmed: Record<string, number> = {};
      for (let i = keys.length - Math.floor(USER_LINE_COUNTS_LIMIT / 2); i < keys.length; i++) {
        trimmed[keys[i]] = all[keys[i]];
      }
      trimmed[key] = n;
      return trimmed;
    }
    return { ...all, [key]: n };
  });
  return true;
}

/** Typical inner text width (pt) of a `max-w-[70%] px-3.5` user bubble in the chat column. */
const USER_BUBBLE_INNER_PT = 504;

type GraphemeSegmenter = {
  segment(input: string): Iterable<{ segment: string }>;
};

const nativeSegmenter: GraphemeSegmenter | undefined = (() => {
  const intl = globalThis.Intl as { Segmenter?: new (locales?: string, options?: { granularity: "grapheme" }) => GraphemeSegmenter } | undefined;
  if (intl && typeof intl.Segmenter === "function") {
    return new intl.Segmenter("en", { granularity: "grapheme" });
  }
  return undefined;
})();

function isRegionalIndicator(cp: number): boolean {
  return cp >= 0x1f1e6 && cp <= 0x1f1ff;
}

function isEmojiScalar(cp: number): boolean {
  return (
    (cp >= 0x1f000 && cp <= 0x1faff) ||
    (cp >= 0x2600 && cp <= 0x27bf) ||
    cp === 0x231a ||
    cp === 0x231b ||
    (cp >= 0x23e9 && cp <= 0x23fa) ||
    cp === 0x2b50 ||
    cp === 0x2b55
  );
}

function isClusterContinuation(cp: number): boolean {
  return (
    cp === 0xfe0e ||
    cp === 0xfe0f ||
    cp === 0x20e3 ||
    (cp >= 0x1f3fb && cp <= 0x1f3ff) ||
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe20 && cp <= 0xfe2f) ||
    (cp >= 0xe0020 && cp <= 0xe007f) ||
    (cp >= 0xe0100 && cp <= 0xe01ef)
  );
}

function isFullwidthScalar(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3040 && cp <= 0xa4cf) ||
    (cp >= 0xa960 && cp <= 0xa97f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff01 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

/** Splits a single line into grapheme clusters without depending on `\p{...}` or `Intl.Segmenter` in QuickJS. */
export function splitGraphemes(line: string): string[] {
  if (!line) return [];
  if (nativeSegmenter) {
    const out: string[] = [];
    for (const part of nativeSegmenter.segment(line)) out.push(part.segment);
    return out;
  }
  const scalars = Array.from(line);
  const clusters: string[] = [];
  let i = 0;
  while (i < scalars.length) {
    let cluster = scalars[i]!;
    const first = cluster.codePointAt(0) ?? 0;
    i++;
    if (isRegionalIndicator(first) && i < scalars.length && isRegionalIndicator(scalars[i]!.codePointAt(0) ?? 0)) {
      cluster += scalars[i]!;
      i++;
    }
    while (i < scalars.length) {
      const cp = scalars[i]!.codePointAt(0) ?? 0;
      if (cp === 0x200d) {
        cluster += scalars[i]!;
        i++;
        if (i < scalars.length) {
          cluster += scalars[i]!;
          i++;
        }
        continue;
      }
      if (isClusterContinuation(cp)) {
        cluster += scalars[i]!;
        i++;
        continue;
      }
      break;
    }
    clusters.push(cluster);
  }
  return clusters;
}

function isNarrowAscii(cp: number): boolean {
  // i l 1 . , : ; ! | ' " ( ) [ ] t f j r I - /
  return (
    cp === 0x69 ||
    cp === 0x6c ||
    cp === 0x31 ||
    cp === 0x2e ||
    cp === 0x2c ||
    cp === 0x3a ||
    cp === 0x3b ||
    cp === 0x21 ||
    cp === 0x7c ||
    cp === 0x27 ||
    cp === 0x22 ||
    cp === 0x28 ||
    cp === 0x29 ||
    cp === 0x5b ||
    cp === 0x5d ||
    cp === 0x74 ||
    cp === 0x66 ||
    cp === 0x6a ||
    cp === 0x72 ||
    cp === 0x49 ||
    cp === 0x2d ||
    cp === 0x2f
  );
}

function isWideAscii(cp: number): boolean {
  // m w M W @ % & G O Q D H N U
  return (
    cp === 0x6d ||
    cp === 0x77 ||
    cp === 0x4d ||
    cp === 0x57 ||
    cp === 0x40 ||
    cp === 0x25 ||
    cp === 0x26 ||
    cp === 0x47 ||
    cp === 0x4f ||
    cp === 0x51 ||
    cp === 0x44 ||
    cp === 0x48 ||
    cp === 0x4e ||
    cp === 0x55
  );
}

/** Explicit newline-delimited paragraph count (`text.split("\n").length`). */
export function hardBreakLines(text: string): number {
  let count = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) count++;
  }
  return count;
}

function isEmojiCluster(cluster: string): boolean {
  const first = cluster.codePointAt(0) ?? 0;
  if (isEmojiScalar(first)) return true;
  if (cluster.length <= 1) return false;
  for (const ch of cluster) {
    const cp = ch.codePointAt(0) ?? 0;
    if (isEmojiScalar(cp) || cp === 0xfe0f || cp === 0x20e3) return true;
  }
  return false;
}

function legacyGraphemeWidth14(cluster: string): number {
  const first = cluster.codePointAt(0) ?? 0;
  if (first === 0x20) return 3.9;
  if (first === 0x09) return 15.6;
  if (isEmojiCluster(cluster)) return 16.5;
  if (isFullwidthScalar(first)) return 14.0;
  return isNarrowAscii(first) ? 4.1 : isWideAscii(first) ? 9.4 : 6.4;
}

function isCjkPunctuation(cp: number): boolean {
  return (
    (cp >= 0x3000 && cp <= 0x303f) ||
    (cp >= 0xff01 && cp <= 0xff20) ||
    (cp >= 0xff3b && cp <= 0xff40) ||
    (cp >= 0xff5b && cp <= 0xff65)
  );
}

function isVeryWideAscii(cp: number): boolean {
  // m w M W @ % — the glyphs that approach or exceed 12pt at 14pt type.
  return cp === 0x6d || cp === 0x77 || cp === 0x4d || cp === 0x57 || cp === 0x40 || cp === 0x25;
}

/**
 * Conservative 14pt advance widths for the throw animation's pre-layout bubble
 * estimate. Unlike the folding heuristic above, these widths err a few percent
 * wide of AppKit's system-font metrics: underestimating a bubble's width is what
 * aimed its first spring too far right and produced the visible slingshot.
 */
function conservativeGraphemeWidth14(cluster: string): number {
  const first = cluster.codePointAt(0) ?? 0;
  if (first === 0x20) return 4.2;
  if (first === 0x09) return 16.8;

  if (isEmojiCluster(cluster)) return 20.5;
  if (first < 0x80) {
    if (isNarrowAscii(first) || first === 0x22) return 6.8;
    if (isVeryWideAscii(first)) return 13.9;
    if ((first >= 0x41 && first <= 0x5a) || first === 0x26) return 11.1;
    return 9.1;
  }
  if (isCjkPunctuation(first)) return 7.6;
  if (isFullwidthScalar(first)) return 14.2;
  return 10.4;
}

function estimateParagraphLines(line: string, maxWidthPt: number, widthAt: (cluster: string) => number = legacyGraphemeWidth14): number {
  if (!line) return 1;
  const clusters = splitGraphemes(line);
  if (clusters.length === 0) return 1;
  let lines = 1;
  let cursorPt = 0;
  let wordPt = 0;

  const flushWord = () => {
    if (wordPt === 0) return;
    if (cursorPt > 0 && cursorPt + wordPt > maxWidthPt) {
      lines++;
      cursorPt = wordPt;
    } else {
      cursorPt += wordPt;
    }
    wordPt = 0;
  };

  for (const cluster of clusters) {
    const first = cluster.codePointAt(0) ?? 0;
    const chPt = widthAt(cluster);
    if (first === 0x20 || first === 0x09) {
      flushWord();
      if (cursorPt + chPt <= maxWidthPt) cursorPt += chPt;
      continue;
    }

    if (isEmojiCluster(cluster) || isFullwidthScalar(first)) {
      flushWord();
      if (cursorPt > 0 && cursorPt + chPt > maxWidthPt) {
        lines++;
        cursorPt = chPt;
      } else {
        cursorPt += chPt;
      }
      continue;
    }

    if (wordPt + chPt > maxWidthPt) {
      // Single unbroken token wider than the bubble wraps mid-token.
      if (cursorPt > 0) {
        lines++;
        cursorPt = 0;
      }
      lines += Math.floor((wordPt + chPt) / maxWidthPt);
      wordPt = (wordPt + chPt) % maxWidthPt;
    } else {
      wordPt += chPt;
    }
  }
  flushWord();
  return lines;
}

/**
 * Calibrated pre-layout line estimate for `UserRow` (`text-md` = 14pt in a
 * `~504pt` inner bubble). Counts grapheme clusters rather than UTF-16 code units.
 */
export function roughUserLines(text: string, maxWidthPt = USER_BUBBLE_INNER_PT, fontScale = 1): number {
  if (!text) return 0;
  let total = 0;
  for (const paragraph of text.split("\n")) {
    total += estimateParagraphLines(paragraph, maxWidthPt / fontScale);
  }
  return total;
}

export interface UserBubbleMetrics {
  /** Estimated outer bubble width in points, capped at the row's maximum. */
  width: number;
  /** Estimated outer bubble height in points, including vertical padding and the folded chevron seat. */
  height: number;
  /** Estimated wrapped line count before any fold clamp. */
  lines: number;
}

function realisticGraphemeWidth14(cluster: string): number {
  const first = cluster.codePointAt(0) ?? 0;
  if (first === 0x20) return 3.9;
  if (first === 0x09) return 15.6;
  if (isEmojiCluster(cluster)) return 16.5;
  if (isFullwidthScalar(first)) return 14.0;
  if (first < 0x80) {
    if (isNarrowAscii(first)) return 4.1;
    if (isVeryWideAscii(first)) return 10.5;
    if (first >= 0x41 && first <= 0x5a) return 8.6;
    return isWideAscii(first) ? 9.4 : 6.6;
  }
  return 9.0;
}

/**
 * Unbiased 14pt outer bubble width estimate for aligning the throw clone's
 * sliding ink with the composer text at frame 0 before native layout returns.
 */
export function estimateRealisticBubbleWidth(text: string, maxOuterWidthPt: number, fontScale = 1): number {
  const innerMax = Math.max(40, maxOuterWidthPt - 28);
  let widest = 0;
  for (const paragraph of text.split("\n")) {
    const unwrapped = splitGraphemes(paragraph).reduce((sum, cluster) => sum + realisticGraphemeWidth14(cluster), 0) * fontScale;
    widest = Math.max(widest, Math.min(innerMax, unwrapped));
  }
  return Math.min(maxOuterWidthPt, Math.max(32, widest + 28));
}

/**
 * Estimates an SMS user bubble before native text layout exists. Width is an
 * upper-bound estimate: once a paragraph wraps, the widest wrapped line is
 * approximated by the available inner width, so the resulting target is biased
 * left of the real right-aligned slot rather than past it.
 */
export function estimateUserBubbleMetrics(
  text: string,
  maxOuterWidthPt: number,
  fontScale = 1,
  folded = false,
  lineHeight = Math.round(20 * fontScale),
  verticalPadding = 14,
): UserBubbleMetrics {
  const innerMax = Math.max(40, maxOuterWidthPt - 28);
  let widest = 0;
  let lines = 0;
  for (const paragraph of text.split("\n")) {
    const unwrapped = splitGraphemes(paragraph).reduce((sum, cluster) => sum + conservativeGraphemeWidth14(cluster), 0) * fontScale;
    widest = Math.max(widest, Math.min(innerMax, unwrapped));
    lines += estimateParagraphLines(paragraph, innerMax / fontScale, conservativeGraphemeWidth14);
  }
  const shownLines = folded ? Math.min(lines, USER_FOLD_LINES) : lines;
  const chevron = folded && lines > USER_FOLD_LINES ? 22 : 0;
  return {
    width: Math.min(maxOuterWidthPt, widest + 28),
    height: shownLines * lineHeight + verticalPadding + chevron,
    lines,
  };
}
