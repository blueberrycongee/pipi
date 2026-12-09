import { fontScale, platform } from "nsh";
import manifest from "../nsh.json";
import { codeSize, FONT_SIZES, readingSize, uiSize } from "../store/prefs";

const scale = manifest.tailwind.fontSize;
export type FontToken = keyof typeof scale;

const HEIGHT_TOKEN: Record<number, string> = {
  20: "h-5",
  24: "h-6",
  26: "h-6.5",
  28: "h-7",
  32: "h-8",
  36: "h-9",
  40: "h-10",
  44: "h-11",
  48: "h-12",
  56: "h-14",
};

const MIN_HEIGHT_TOKEN: Record<number, string> = {
  28: "min-h-7",
  32: "min-h-8",
  36: "min-h-9",
  44: "min-h-11",
};

/** Current interface scale ratio relative to the 13pt desktop default. */
export function uiScale(): number {
  return uiSize() / FONT_SIZES.ui.default;
}

/**
 * Interface / system-chrome typography: preserves the entire type ladder and
 * its line-height ratios across sidebar, tabs, menus, settings and controls;
 * returns the original Tailwind token verbatim at the 13pt default.
 */
export function uiType(token: FontToken = "base"): string {
  const ratio = uiScale();
  if (ratio === 1) return `text-${token}`;
  const [points, leading] = scale[token];
  return `text-[${Math.max(9, Math.round(points * ratio))}px]/[${leading}]`;
}

/**
 * Computes a chrome row or control height in points matched to the current
 * interface size. Each +1pt of UI text adds +2pt of row height (~1.5pt line
 * height + ~0.5pt vertical breathing room) on an even 2pt grid so single-line
 * rows, pills and inputs never clip or lose vertical optical balance.
 */
export function uiRowHeight(base: number, opts?: { min?: number; max?: number }): number {
  const delta = uiSize() - FONT_SIZES.ui.default;
  const max = opts?.max ?? Number.POSITIVE_INFINITY;
  if (!platform.desktop && fontScale() > 1) {
    const scaled = Math.round(base * (1 + (fontScale() - 1) * 0.8));
    return Math.min(max, Math.max(base, scaled));
  }
  if (delta === 0) return base;
  const min = opts?.min ?? (base <= 24 ? 24 : base <= 28 ? 26 : Math.max(24, base - 4));
  return Math.min(max, Math.max(min, base + delta * 2));
}

/** Fixed height class (`h-*`) that tracks `uiRowHeight`, verbatim at default. */
export function uiHeight(base: number, opts?: { min?: number; max?: number }): string {
  const px = uiRowHeight(base, opts);
  if (px === base && HEIGHT_TOKEN[base]) return HEIGHT_TOKEN[base];
  return `h-[${px}px]`;
}

/** Minimum height class (`min-h-*`) that tracks `uiRowHeight`, verbatim at default. */
export function uiMinHeight(base: number, opts?: { min?: number; max?: number }): string {
  const px = uiRowHeight(base, opts);
  if (px === base && MIN_HEIGHT_TOKEN[base]) return MIN_HEIGHT_TOKEN[base];
  return `min-h-[${px}px]`;
}

/** Gently damped icon sizing so marks stay optically balanced alongside larger or smaller UI text. */
export function uiIconSize(base: number): number {
  const ratio = uiScale();
  if (ratio === 1) return base;
  return Math.max(10, Math.round(base * (1 + (ratio - 1) * 0.6)));
}

/** The reading font size in points after the user's reading scale is applied. */
export function readingFontSize(token: FontToken = "md"): number {
  const ratio = readingSize() / FONT_SIZES.reading.default;
  const [points] = scale[token];
  return Math.round(points * ratio);
}

/** Keep the type ladder and its line-height ratios; at the default use the original token verbatim. */
export function readingType(token: FontToken = "md"): string {
  const ratio = readingSize() / FONT_SIZES.reading.default;
  if (ratio === 1) return `text-${token}`;
  const [, leading] = scale[token];
  return `text-[${readingFontSize(token)}px]/[${leading}]`;
}

export function readingTypeLineHeight(token: FontToken = "md"): number {
  const [, leading] = scale[token];
  return readingFontSize(token) * leading;
}

/**
 * Relaxed reading line height as explicit integer points. A point value stays
 * fixed in nested inline text, where a unitless multiple would be recomputed
 * at the smaller font size.
 */
export function readingLineHeight(token: FontToken = "md"): number {
  return Math.round(readingFontSize(token) * 1.625);
}

/** `readingLineHeight` as a Tailwind class. */
export function readingLeading(token: FontToken = "md"): string {
  return `leading-[${readingLineHeight(token)}px]`;
}

/**
 * Chat-bubble reading typography on phones: starts at a comfortable 16pt/22px
 * instead of the desktop's denser 14pt/20px bubble size, while user type
 * settings keep scaling the whole ladder.
 */
function mobileBubbleMetrics(token: FontToken = "md"): { size: number; leading: number } {
  const mobileBodyBoost = 16 / scale.md[0];
  const ratio = (readingSize() / FONT_SIZES.reading.default) * mobileBodyBoost;
  const [points] = scale[token];
  const size = Math.max(9, Math.round(points * ratio));
  const leading = Math.max(Math.ceil(size * 1.25), Math.round(size * (22 / 16)));
  return { size, leading };
}

/** Chat bubble line height in integer points (`20px` at 14pt desktop default; `22px` at 16pt mobile default). */
export function bubbleLineHeight(token: FontToken = "md"): number {
  if (!platform.desktop) return mobileBubbleMetrics(token).leading;
  return Math.round(readingFontSize(token) * 1.43);
}

/** `bubbleLineHeight` as a Tailwind class. */
export function bubbleLeading(token: FontToken = "md"): string {
  return `leading-[${bubbleLineHeight(token)}px]`;
}

/** Reading type locked to the compact integer chat-bubble line grid (`14/20` desktop, `16/22` mobile). */
export function bubbleType(token: FontToken = "md"): string {
  if (!platform.desktop) {
    const { size, leading } = mobileBubbleMetrics(token);
    return `text-[${size}px]/[${leading}px]`;
  }
  return `${readingType(token)} ${bubbleLeading(token)}`;
}

/** Inline code size in integer points (`12pt` at the 14pt reading default). */
export function inlineCodeSize(token: FontToken = "md"): number {
  return Math.max(10, Math.round(readingFontSize(token) * 0.86));
}

/** Alias used by mobile touch bubble surfaces & tests. */
export function bubbleReadingType(token: FontToken = "md"): string {
  return platform.desktop ? readingType(token) : bubbleType(token);
}

export function bubbleReadingLineHeight(token: FontToken = "md"): number {
  return platform.desktop ? readingLineHeight(token) : bubbleLineHeight(token);
}

export function bubbleReadingLeading(token: FontToken = "md"): string {
  return platform.desktop ? readingLeading(token) : bubbleLeading(token);
}

export function codeType(): string {
  return codeSize() === FONT_SIZES.code.default ? "text-xs" : `text-[${codeSize()}px]/[${scale.xs[1]}]`;
}
