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

export function edgeFadeMask(height: number, hiddenAbove: number, hiddenBelow: number): string | undefined {
  if (height <= 0) return undefined;
  const topVisible = 1 - clamp01(hiddenAbove / FADE_GAIN);
  const bottomVisible = 1 - clamp01(hiddenBelow / FADE_GAIN);
  if (topVisible >= 1 && bottomVisible >= 1) return undefined;
  const depth = Math.min(FADE_DEPTH, height / 3);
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
 * - Above: without a wallpaper the title bar's own glass blurs rows behind it,
 *   so the fade runs inside the bar (`top - TRANSCRIPT_HEAD_FADE` → `top`) right up to
 *   its hairline; over a wallpaper the title bar has no band of its own, so the
 *   bar's whole height stays transparent (`0` → `top`) and rows fade in below
 *   it (`top` → `top + TRANSCRIPT_HEAD_FADE`), never crossing the title text.
 * - Below: rows fade out as they pass under the composer's top `edge`.
 */
export function transcriptMask(height: number, top: number, edge: number, overWallpaper: boolean): string {
  transcriptMaskMetrics.builds++;
  const headStart = overWallpaper ? Math.max(0, top - 4) : Math.max(0, top - TRANSCRIPT_HEAD_FADE);
  const headEnd = overWallpaper ? top + TRANSCRIPT_HEAD_FADE : top;
  const stops = maskRamp(0, 1, headStart, headEnd);
  if (height > headEnd + edge + 24) {
    const footStart = height - (edge + 10);
    const footEnd = height - (edge - 4);
    stops.push(...maskRamp(1, 0, footStart, Math.max(footStart + 1, footEnd)));
  }
  return `linear-gradient(to bottom, ${stops.join(", ")})`;
}
