import { colorScheme, platform, token } from "nsh";

const MASK_STEPS = 6;
const FADE_GAIN = 12;
const FADE_DEPTH = 16;

const clamp01 = (n: number) => Math.max(0, Math.min(1, n));
const smooth = (t: number) => t * t * (3 - 2 * t);

function alphaHex(alpha: number): string {
  return Math.round(clamp01(alpha) * 255)
    .toString(16)
    .padStart(2, "0");
}

export function maskRamp(from: number, to: number, start: number, end: number): string[] {
  const stops: string[] = [];
  for (let i = 0; i <= MASK_STEPS; i++) {
    const t = i / MASK_STEPS;
    const at = Math.round((start + (end - start) * t) * 10) / 10;
    stops.push(`#000000${alphaHex(from + (to - from) * smooth(t))} ${at}px`);
  }
  return stops;
}

/** Soft scroll edge fade matched to the current background token (used by DocEditor and non-mask platforms). */
export function edgeFade(direction: "to bottom" | "to top", solidPx: number, fadePx: number): string {
  // Subscribe to scheme changes so theme switches immediately re-tint the scroll veil.
  colorScheme();
  let hex = String(token("background")).trim();
  if (hex.length === 4 && hex.startsWith("#")) {
    hex = `#${hex[1]}${hex[1]}${hex[2]}${hex[2]}${hex[3]}${hex[3]}`;
  }
  const base = hex.slice(0, 7);
  const stop = (alpha: number, px: number) => `${base}${alphaHex(alpha)} ${Math.round(px * 10) / 10}px`;
  const stops: string[] = [];
  if (solidPx > 0) stops.push(stop(1, 0), stop(1, solidPx));
  for (let i = 0; i <= MASK_STEPS; i++) {
    const t = i / MASK_STEPS;
    stops.push(stop(1 - smooth(t), solidPx + fadePx * t));
  }
  return `linear-gradient(${direction}, ${stops.join(", ")})`;
}

export function edgeFadeMask(height: number, hiddenAbove: number, hiddenBelow: number, opts?: { depth?: number; gain?: number }): string | undefined {
  if (height <= 0) return undefined;
  const gain = opts?.gain ?? FADE_GAIN;
  const topVisible = 1 - clamp01(hiddenAbove / gain);
  const bottomVisible = 1 - clamp01(hiddenBelow / gain);
  if (topVisible >= 1 && bottomVisible >= 1) return undefined;
  const depth = Math.min(opts?.depth ?? FADE_DEPTH, height / 3);
  const stops = [
    ...maskRamp(topVisible, 1, 0, depth),
    ...maskRamp(1, bottomVisible, height - depth, height),
  ];
  return `linear-gradient(to bottom, ${stops.join(", ")})`;
}

export const TRANSCRIPT_HEAD_FADE = 24;

/** How many masks the transcripts have built, exported for headless resize tests. */
export const transcriptMaskMetrics = { builds: 0 };

/**
 * One top-to-bottom mask (`maskImage` takes a single gradient) fading rows out
 * at both ends of what can be read:
 * - Above (desktop): rows fade smoothly from alpha 0 at the pane top (`0px`) to
 *   alpha 1 at `top` (`topVeilHeight(persona)`: 56pt coding / 84pt Super Agent
 *   plus `paneTopInset()`), so floating Liquid Glass top controls read cleanly
 *   over both the default full-bleed canvas and wallpapers.
 * - Below (desktop): rows fade to alpha 1 at `edge + 6`, alpha 0.4 at `edge - 14`
 *   (feeding soft color beneath the floating Liquid Glass composer capsule), and
 *   alpha 0 at 6pt above the pane bottom.
 * - Mobile (`!platform.desktop`): preserves the existing phone safe-area fade.
 */
export function transcriptMask(
  height: number,
  top: number,
  edge: number,
  floatingTop: boolean,
  topInset = 0,
  desktop = platform.desktop,
): string {
  transcriptMaskMetrics.builds++;
  if (!desktop) {
    const headStart = floatingTop ? Math.max(0, top + topInset - 10) : Math.max(0, top - TRANSCRIPT_HEAD_FADE);
    const headEnd = floatingTop ? top + TRANSCRIPT_HEAD_FADE + topInset : top;
    const stops = maskRamp(0, 1, headStart, headEnd);
    if (height > headEnd + edge + 24) {
      const footStart = height - (edge + 10);
      const footEnd = height - (edge - 4);
      stops.push(...maskRamp(1, 0, footStart, Math.max(footStart + 1, footEnd)));
    }
    return `linear-gradient(to bottom, ${stops.join(", ")})`;
  }

  const headStart = floatingTop ? 0 : Math.max(0, top - TRANSCRIPT_HEAD_FADE);
  const headEnd = Math.max(headStart + 1, top);
  const stops = maskRamp(0, 1, headStart, headEnd);
  if (height > headEnd + edge + 12) {
    const footEnd = Math.max(headEnd + 2, height - 6);
    const footStart = Math.max(headEnd + 1, height - (edge + 6));
    const footMid = Math.min(footEnd - 1, Math.max(footStart + 1, height - (edge - 14)));
    if (footEnd > footStart + 1) {
      if (footMid > footStart && footMid < footEnd) {
        stops.push(...maskRamp(1, 0.4, footStart, footMid), ...maskRamp(0.4, 0, footMid, footEnd).slice(1));
      } else {
        stops.push(...maskRamp(1, 0, footStart, footEnd));
      }
    }
  }
  return `linear-gradient(to bottom, ${stops.join(", ")})`;
}
