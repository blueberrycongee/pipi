/** Shared geometry for Apple Messages-style reply and long-press focus. Pure data in, pure data out. */

export type PipFocusMode = "reply" | "longPress";
export type PipFocusBubbleSide = "left" | "right";

export interface PipFocusCorridorInput {
  mode: PipFocusMode;
  paneWidth: number;
  paneHeight: number;
  /** The original bubble's frame in the focus pane's coordinates. */
  rawX?: number;
  rawY: number;
  rawWidth?: number;
  rawHeight: number;
  /** The fully expanded replica's unclipped height. */
  naturalHeight: number;
  /** Desktop: the relevant top chrome lower edge; mobile reply: the conversation bar's lower edge. */
  topChromeBottom: number;
  /** Distance the composer occupies at the pane's foot, including its floating inset. */
  composerFootHeight?: number;
  bottomSafeArea?: number;
  /** Mobile long-press measures its capsule from the safe-area top, not the conversation bar bottom. */
  safeAreaTop?: number;
  tapbackHeight?: number;
  tapbackGap?: number;
  tapbackWidth?: number;
  /** Height of an optional bottom action menu accompanying a long press. */
  menuHeight?: number;
  desktop: boolean;
  side?: PipFocusBubbleSide;
}

export interface PipFocusCorridorGeometry {
  corridorTop: number;
  corridorBottom: number;
  corridorHeight: number;
  overflowing: boolean;
  targetY: number;
  targetHeight: number;
  deltaY: number;
  liftScale: number;
  initialScrollY: number;
  tapbackTop: number;
  tapbackX: number;
}

export const PIP_FOCUS_MIN_CORRIDOR_HEIGHT = 160;
export const PIP_FOCUS_TAPBACK_HEIGHT = 40;
export const PIP_FOCUS_TAPBACK_GAP = 10;
/** Six 32pt tapback seats, five 4pt gaps, and the capsule's horizontal padding. */
export const PIP_FOCUS_TAPBACK_WIDTH = 220;
export const PIP_FOCUS_HORIZONTAL_MARGIN = 12;

export function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.max(min, Math.min(max, value));
}

const finite = (value: number | undefined, fallback = 0) => (typeof value === "number" && Number.isFinite(value) ? value : fallback);

/**
 * Resolves the safe focus corridor and the replica's landing pose.
 *
 * Reply keeps the composer and persona header crisp; long-press floats its tapback
 * capsule above the bubble, so its corridor begins below that capsule. When the
 * replica is taller than the corridor it locks to the corridor and reports the
 * initial inner scroll offset that preserves the reader's current lines.
 */
export function computePipFocusCorridor(input: PipFocusCorridorInput): PipFocusCorridorGeometry {
  const paneWidth = Math.max(0, finite(input.paneWidth));
  const paneHeight = Math.max(0, finite(input.paneHeight));
  const rawX = finite(input.rawX);
  const rawY = finite(input.rawY);
  const rawWidth = Math.max(0, finite(input.rawWidth));
  const naturalHeight = Math.max(0, finite(input.naturalHeight, finite(input.rawHeight)));
  const topChromeBottom = finite(input.topChromeBottom);
  const composerFootHeight = Math.max(0, finite(input.composerFootHeight));
  const bottomSafeArea = Math.max(0, finite(input.bottomSafeArea));
  const tapbackHeight = Math.max(0, finite(input.tapbackHeight, PIP_FOCUS_TAPBACK_HEIGHT));
  const tapbackGap = Math.max(0, finite(input.tapbackGap, PIP_FOCUS_TAPBACK_GAP));
  const tapbackWidth = Math.max(0, finite(input.tapbackWidth, PIP_FOCUS_TAPBACK_WIDTH));
  const menuHeight = input.menuHeight === undefined ? undefined : Math.max(0, finite(input.menuHeight));

  const corridorTop = input.mode === "reply"
    ? input.desktop
      ? 104
      : topChromeBottom + 16
    : input.desktop
      ? topChromeBottom + 12 + tapbackHeight + tapbackGap
      : finite(input.safeAreaTop, topChromeBottom) + 12 + tapbackHeight + tapbackGap;

  const corridorBottom = input.mode === "reply"
    ? paneHeight - composerFootHeight - 20
    : menuHeight === undefined
      ? paneHeight - bottomSafeArea - 28
      : paneHeight - bottomSafeArea - 16 - menuHeight - 10;

  const corridorHeight = Math.max(PIP_FOCUS_MIN_CORRIDOR_HEIGHT, corridorBottom - corridorTop);
  // The minimum-height corridor is real layout room even when a very short pane put
  // `corridorBottom` above it; clamping against this effective bottom never inverts.
  const effectiveBottom = Math.max(corridorBottom, corridorTop + corridorHeight);
  const overflowing = naturalHeight > corridorHeight;

  const targetY = overflowing
    ? corridorTop
    : clamp(rawY, corridorTop, effectiveBottom - naturalHeight);
  const targetHeight = overflowing ? corridorHeight : naturalHeight;
  const deltaY = targetY - rawY;
  const liftScale = overflowing ? 1.0 : naturalHeight > corridorHeight * 0.65 ? 1.01 : 1.025;
  const initialScrollY = overflowing
    ? clamp(corridorTop - rawY, 0, Math.max(0, naturalHeight - corridorHeight))
    : 0;
  const tapbackTop = targetY - tapbackGap - tapbackHeight;

  const alignedX = input.side === "right" ? rawX + rawWidth - tapbackWidth : rawX;
  const tapbackX = clamp(
    alignedX,
    PIP_FOCUS_HORIZONTAL_MARGIN,
    Math.max(PIP_FOCUS_HORIZONTAL_MARGIN, paneWidth - PIP_FOCUS_HORIZONTAL_MARGIN - tapbackWidth),
  );

  return {
    corridorTop,
    corridorBottom,
    corridorHeight,
    overflowing,
    targetY,
    targetHeight,
    deltaY,
    liftScale,
    initialScrollY,
    tapbackTop,
    tapbackX,
  };
}
