import { Canvas, cleanup, colorScheme, effect, PanResponder, signal, token, untracked, View } from "nsh";
import type { CanvasRenderingContext2D, GestureResponderEvent, JSX, KeyEvent, ViewRef } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { thinkingText, tr } from "../lib/i18n";
import { hapticSelection } from "../lib/layout";
import type { ThinkingLevel } from "../pi/protocol";
import { accentColor, themePreset } from "../store/prefs";
import { FOCUS_RING } from "./styles";

export type EffortFaderOrientation = "vertical" | "horizontal";
export type Read<T> = T | (() => T);

export interface RgbaColor {
  r: number;
  g: number;
  b: number;
  a: number;
}

const BAYER_4X4 = [
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5],
] as const;

const TRACK_CROSS_VERTICAL = 22;
const TRACK_CROSS_HORIZONTAL = 24;
const THUMB_MAIN = 10;
const THUMB_CROSS = 16;
const THUMB_RADIUS = 4;
const THUMB_INSET = 2.5;
const DITHER_CELL = 2;
const DRAG_THRESHOLD_PX = 4;

const readProp = <T,>(value: Read<T> | undefined, fallback: T): T =>
  typeof value === "function" ? (value as () => T)() : value ?? fallback;

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

export function isOffThinkingLevel(level: ThinkingLevel | string | undefined): boolean {
  if (!level) return false;
  const normalized = String(level).toLowerCase();
  return normalized === "off" || normalized === "none";
}

/** Parses runtime token hex strings (3, 4, 6, or 8 hex digits) or rgb/rgba strings into RGBA channels. */
export function parseTokenColor(raw: string): RgbaColor | null {
  const s = raw.trim();
  if (!s) return null;
  if (s.startsWith("#")) {
    const body = s.slice(1);
    if (body.length === 3 || body.length === 4) {
      const r = parseInt(body[0]! + body[0]!, 16);
      const g = parseInt(body[1]! + body[1]!, 16);
      const b = parseInt(body[2]! + body[2]!, 16);
      const a = body.length === 4 ? parseInt(body[3]! + body[3]!, 16) / 255 : 1;
      if ([r, g, b, a].some((n) => Number.isNaN(n))) return null;
      return { r, g, b, a };
    }
    if (body.length === 6 || body.length === 8) {
      const r = parseInt(body.slice(0, 2), 16);
      const g = parseInt(body.slice(2, 4), 16);
      const b = parseInt(body.slice(4, 6), 16);
      const a = body.length === 8 ? parseInt(body.slice(6, 8), 16) / 255 : 1;
      if ([r, g, b, a].some((n) => Number.isNaN(n))) return null;
      return { r, g, b, a };
    }
    return null;
  }
  const match = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i.exec(s);
  if (!match) return null;
  const r = Number(match[1]);
  const g = Number(match[2]);
  const b = Number(match[3]);
  const a = match[4] !== undefined ? Number(match[4]) : 1;
  if ([r, g, b, a].some((n) => Number.isNaN(n))) return null;
  return { r, g, b, a };
}

/** Standard sRGB relative luminance in [0, 1]. */
export function relativeLuma(color: RgbaColor): number {
  const toLinear = (channel: number) => {
    const v = clamp(channel / 255, 0, 1);
    return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * toLinear(color.r) + 0.7152 * toLinear(color.g) + 0.0722 * toLinear(color.b);
}

/** Linearly mixes two RGBA colors in sRGB space. */
export function mixRgba(base: RgbaColor, target: RgbaColor, ratio: number): RgbaColor {
  const t = clamp(ratio, 0, 1);
  return {
    r: Math.round(base.r + (target.r - base.r) * t),
    g: Math.round(base.g + (target.g - base.g) * t),
    b: Math.round(base.b + (target.b - base.b) * t),
    a: base.a + (target.a - base.a) * t,
  };
}

export function rgbaCss(color: RgbaColor, alphaOverride?: number): string {
  const alpha = alphaOverride !== undefined ? clamp(alphaOverride, 0, 1) : clamp(color.a, 0, 1);
  return `rgba(${Math.round(clamp(color.r, 0, 255))}, ${Math.round(clamp(color.g, 0, 255))}, ${Math.round(clamp(color.b, 0, 255))}, ${Math.round(alpha * 1000) / 1000})`;
}

/** Adaptive Bayer dither mix ratio: bright accents (e.g. dark graphite) blend toward dark brand-foreground. */
export function resolveBayerDotColor(brand: RgbaColor, brandForeground: RgbaColor): RgbaColor {
  const mixRatio = relativeLuma(brand) > 0.65 ? 0.38 : 0.45;
  return mixRgba(brand, brandForeground, mixRatio);
}

/** Center offset along the track's active axis (from origin: left for horizontal, bottom for vertical). */
export function levelCenterOffset(index: number, count: number, trackLen: number, trackCross: number): number {
  if (count <= 1) return trackLen / 2;
  const pad = Math.round(trackCross / 2);
  const span = Math.max(0, trackLen - pad * 2);
  const clamped = clamp(index, 0, count - 1);
  return pad + (clamped / (count - 1)) * span;
}

/** Maps a local coordinate along the track view (`localPos` from top-left) to the nearest discrete level index. */
export function indexFromAxis(
  localPos: number,
  trackLen: number,
  trackCross: number,
  count: number,
  orientation: EffortFaderOrientation,
): number {
  if (count <= 1) return 0;
  const pad = Math.round(trackCross / 2);
  const span = Math.max(0, trackLen - pad * 2);
  const fromOrigin = orientation === "vertical" ? trackLen - localPos : localPos;
  if (span <= 0) return fromOrigin >= trackLen / 2 ? count - 1 : 0;
  const t = clamp((fromOrigin - pad) / span, 0, 1);
  return clamp(Math.round(t * (count - 1)), 0, count - 1);
}

/** Resolves keyboard arrow/Home/End navigation to the next discrete level index, or undefined if unhandled/unchanged. */
export function stepIndexForKey(key: string, currentIndex: number, count: number): number | undefined {
  if (count <= 1) return undefined;
  const cur = clamp(currentIndex, 0, count - 1);
  let next: number | undefined;
  if (key === "ArrowUp" || key === "ArrowRight") next = Math.min(count - 1, cur + 1);
  else if (key === "ArrowDown" || key === "ArrowLeft") next = Math.max(0, cur - 1);
  else if (key === "Home") next = 0;
  else if (key === "End") next = count - 1;
  return next !== undefined && next !== cur ? next : undefined;
}

function traceRoundedRect(cx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2));
  cx.beginPath();
  cx.moveTo(x + radius, y);
  cx.arcTo(x + w, y, x + w, y + h, radius);
  cx.arcTo(x + w, y + h, x, y + h, radius);
  cx.arcTo(x, y + h, x, y, radius);
  cx.arcTo(x, y, x + w, y, radius);
  cx.closePath();
}

export function EffortFader(props: {
  orientation: EffortFaderOrientation;
  levels: Read<readonly ThinkingLevel[]>;
  value: Read<ThinkingLevel | undefined>;
  disabled?: Read<boolean>;
  onSelect: (level: ThinkingLevel) => void;
  onPreviewChange?: (level: ThinkingLevel | undefined) => void;
  testIDPrefix: string;
  class?: string;
  tooltip?: Read<JSX.Element | undefined>;
}) {
  const vertical = props.orientation === "vertical";
  const trackCross = vertical ? TRACK_CROSS_VERTICAL : TRACK_CROSS_HORIZONTAL;
  const dragIndex = signal<number | null>(null);

  let trackRef: ViewRef | undefined;
  let trackWidth = vertical ? 36 : 0;
  let trackHeight = vertical ? 0 : TRACK_CROSS_HORIZONTAL;
  let pageOriginX: number | null = null;
  let pageOriginY: number | null = null;
  let measureEpoch = 0;

  const levels = () => readProp(props.levels, [] as readonly ThinkingLevel[]);
  const currentValue = () => readProp(props.value, undefined as ThinkingLevel | undefined);
  const isDisabled = () => readProp(props.disabled, false) || levels().length <= 1;
  const activeIndex = () => {
    const list = levels();
    if (list.length === 0) return -1;
    const val = currentValue();
    if (!val) return 0;
    const idx = list.indexOf(val);
    return idx >= 0 ? idx : 0;
  };
  const displayIndex = () => {
    const drag = dragIndex();
    return drag !== null ? clamp(drag, 0, Math.max(0, levels().length - 1)) : activeIndex();
  };
  const displaySlots = () => {
    const list = levels();
    const mapped = list.map((level, idx) => ({ level, idx }));
    return vertical ? mapped.reverse() : mapped;
  };

  // Reset transient drag preview whenever the level ladder or disabled state changes.
  effect(() => {
    const signature = levels().join("|");
    const off = isDisabled();
    void signature;
    void off;
    if (untracked(dragIndex) !== null) {
      dragIndex.set(null);
      props.onPreviewChange?.(undefined);
    }
  });

  cleanup(() => {
    if (untracked(dragIndex) !== null) {
      props.onPreviewChange?.(undefined);
    }
  });

  const refreshTrackMeasure = () => {
    const node = trackRef;
    if (!node) return;
    const epoch = ++measureEpoch;
    void node.measure().then((res) => {
      if (!res || epoch !== measureEpoch) return;
      pageOriginX = res.pagePosition.x;
      pageOriginY = res.pagePosition.y;
      if (res.bounds.size.width > 0) trackWidth = res.bounds.size.width;
      if (res.bounds.size.height > 0) trackHeight = res.bounds.size.height;
    });
  };

  const resolveIndexFromEvent = (e: GestureResponderEvent): number => {
    const list = levels();
    const count = list.length;
    if (count <= 1) return 0;
    const trackLen = vertical ? trackHeight : trackWidth;
    if (trackLen <= 0) return clamp(activeIndex(), 0, count - 1);
    const localPos = vertical
      ? pageOriginY !== null
        ? e.pageY - pageOriginY
        : e.locationY
      : pageOriginX !== null
        ? e.pageX - pageOriginX
        : e.locationX;
    return indexFromAxis(localPos, trackLen, trackCross, count, props.orientation);
  };

  const commitIndex = (idx: number) => {
    if (isDisabled()) return;
    const list = levels();
    const level = list[clamp(idx, 0, list.length - 1)];
    if (!level) return;
    if (level !== currentValue()) {
      props.onSelect(level);
    }
  };

  const updateDragFromEvent = (e: GestureResponderEvent, triggerHapticOnChange: boolean) => {
    const list = levels();
    if (list.length <= 1) return;
    const nextIdx = resolveIndexFromEvent(e);
    const prevIdx = untracked(dragIndex);
    if (nextIdx !== prevIdx) {
      dragIndex.set(nextIdx);
      props.onPreviewChange?.(list[nextIdx]);
      if (triggerHapticOnChange && prevIdx !== null) {
        hapticSelection();
      }
    }
  };

  const shouldCaptureMove = (_e: GestureResponderEvent, g: { dx: number; dy: number }) => {
    if (isDisabled() || levels().length <= 1) return false;
    if (vertical) return Math.abs(g.dy) >= DRAG_THRESHOLD_PX;
    return Math.abs(g.dx) >= DRAG_THRESHOLD_PX && Math.abs(g.dx) > Math.abs(g.dy);
  };

  const pan = PanResponder.create({
    onMoveShouldSetPanResponderCapture: shouldCaptureMove,
    onMoveShouldSetPanResponder: shouldCaptureMove,
    onPanResponderTerminationRequest: () => false,
    onPanResponderGrant: (e) => {
      refreshTrackMeasure();
      const prevActive = activeIndex();
      updateDragFromEvent(e, false);
      const next = untracked(dragIndex);
      if (next !== null && next !== prevActive) {
        hapticSelection();
      }
    },
    onPanResponderMove: (e) => {
      updateDragFromEvent(e, true);
    },
    onPanResponderRelease: (e) => {
      const list = levels();
      const fallback = untracked(dragIndex);
      const finalIdx = list.length > 1 ? resolveIndexFromEvent(e) : fallback ?? activeIndex();
      dragIndex.set(null);
      props.onPreviewChange?.(undefined);
      if (finalIdx >= 0 && finalIdx < list.length) {
        commitIndex(finalIdx);
      }
    },
    onPanResponderTerminate: () => {
      dragIndex.set(null);
      props.onPreviewChange?.(undefined);
    },
  });

  const handleKeyDown = (e: KeyEvent) => {
    if (isDisabled()) return;
    const list = levels();
    const next = stepIndexForKey(e.key, activeIndex(), list.length);
    if (next !== undefined) {
      commitIndex(next);
    }
  };

  const drawFader = (cx: CanvasRenderingContext2D, size: { width: number; height: number }) => {
    // Subscribe to reactive scheme, theme preset, and accent so Canvas repaints immediately on theme switch.
    const dark = colorScheme() === "dark";
    themePreset();
    accentColor();

    const w = size.width;
    const h = size.height;
    if (w <= 0 || h <= 0) return;

    const list = levels();
    const disabled = isDisabled();
    const idx = displayIndex();
    const trackLen = vertical ? h : w;
    const cross = vertical ? w : h;
    const outerRadius = vertical ? 7 : 7.5;

    const sunkenRaw = String(token("sunken"));
    const hairlineRaw = String(token("hairline"));
    const hairlineHoverRaw = String(token("hairline-hover"));
    const fgRaw = String(token("foreground"));
    const cardRaw = String(token("card"));
    const brandRaw = String(token("brand"));
    const brandFgRaw = String(token("brand-foreground"));

    const fgRgba = parseTokenColor(fgRaw);
    const brandRgba = parseTokenColor(brandRaw);
    const brandFgRgba = parseTokenColor(brandFgRaw);

    // 1. Recessed pill track background + subtle 0.5px hairline outline
    traceRoundedRect(cx, 0.25, 0.25, w - 0.5, h - 0.5, outerRadius);
    cx.fillStyle = sunkenRaw;
    cx.fill();
    cx.strokeStyle = hairlineRaw;
    cx.lineWidth = 0.5;
    cx.stroke();

    if (disabled || list.length <= 1 || idx < 0) return;

    const count = list.length;
    const isOffZero = idx === 0 && isOffThinkingLevel(list[0]);
    const tickColor = fgRgba ? rgbaCss(fgRgba, dark ? 0.3 : 0.24) : hairlineHoverRaw;

    if (isOffZero) {
      // Unfilled discrete ticks for levels 1..count-1
      cx.fillStyle = tickColor;
      cx.beginPath();
      for (let i = 1; i < count; i++) {
        const offset = levelCenterOffset(i, count, trackLen, cross);
        if (vertical) {
          const ty = trackLen - offset;
          cx.rect((w - 6) / 2, ty - 0.6, 6, 1.2);
        } else {
          cx.rect(offset - 0.6, (h - 7) / 2, 1.2, 7);
        }
      }
      cx.fill();

      // Restrained neutral thumb capsule parked at the origin without high-saturation fill
      const thumbW = vertical ? THUMB_CROSS : THUMB_MAIN;
      const thumbH = vertical ? THUMB_MAIN : THUMB_CROSS;
      const thumbX = vertical ? (w - thumbW) / 2 : THUMB_INSET;
      const thumbY = vertical ? h - THUMB_INSET - thumbH : (h - thumbH) / 2;
      traceRoundedRect(cx, thumbX, thumbY, thumbW, thumbH, THUMB_RADIUS);
      cx.fillStyle = cardRaw;
      cx.fill();
      cx.strokeStyle = hairlineHoverRaw;
      cx.lineWidth = 0.75;
      cx.stroke();
      return;
    }

    const pad = Math.round(cross / 2);
    const minFill = Math.max(THUMB_MAIN + 5, pad + THUMB_MAIN / 2 + THUMB_INSET);
    const t = count > 1 ? idx / (count - 1) : 1;
    const fillLen = Math.min(trackLen, minFill + t * Math.max(0, trackLen - minFill));

    // 2. Discrete micro-ticks on the unfilled portion of the track
    cx.fillStyle = tickColor;
    cx.beginPath();
    for (let i = idx + 1; i < count; i++) {
      const offset = levelCenterOffset(i, count, trackLen, cross);
      if (offset <= fillLen + 2.5) continue;
      if (vertical) {
        const ty = trackLen - offset;
        cx.rect((w - 6) / 2, ty - 0.6, 6, 1.2);
      } else {
        cx.rect(offset - 0.6, (h - 7) / 2, 1.2, 7);
      }
    }
    cx.fill();

    // 3. Brand-filled pill + clipped 2pt 4x4 Bayer ordered dither gradient (single Path batch) + thumb capsule
    const fillX = 0;
    const fillY = vertical ? trackLen - fillLen : 0;
    const fillW = vertical ? w : fillLen;
    const fillH = vertical ? fillLen : h;

    cx.save();
    traceRoundedRect(cx, fillX, fillY, fillW, fillH, outerRadius);
    cx.fillStyle = brandRaw;
    cx.fill();
    cx.clip();

    const ditherSpan = Math.max(0, fillLen - THUMB_MAIN - THUMB_INSET - 1);
    if (ditherSpan >= DITHER_CELL && brandRgba && brandFgRgba) {
      const dotColor = rgbaCss(resolveBayerDotColor(brandRgba, brandFgRgba), 1);
      cx.beginPath();
      if (vertical) {
        const rows = Math.ceil(ditherSpan / DITHER_CELL);
        const cols = Math.ceil(w / DITHER_CELL);
        for (let row = 0; row < rows; row++) {
          const u = (row * DITHER_CELL + 1) / ditherSpan;
          if (u <= 0.12) continue;
          const density = Math.min(0.56, ((u - 0.12) / 0.88) * 0.56);
          const py = trackLen - (row + 1) * DITHER_CELL;
          for (let col = 0; col < cols; col++) {
            const threshold = (BAYER_4X4[row & 3]![col & 3]! + 0.5) / 16;
            if (density > threshold) {
              cx.rect(col * DITHER_CELL, py, DITHER_CELL, DITHER_CELL);
            }
          }
        }
      } else {
        const cols = Math.ceil(ditherSpan / DITHER_CELL);
        const rows = Math.ceil(h / DITHER_CELL);
        for (let col = 0; col < cols; col++) {
          const u = (col * DITHER_CELL + 1) / ditherSpan;
          if (u <= 0.12) continue;
          const density = Math.min(0.56, ((u - 0.12) / 0.88) * 0.56);
          const px = col * DITHER_CELL;
          for (let row = 0; row < rows; row++) {
            const threshold = (BAYER_4X4[row & 3]![col & 3]! + 0.5) / 16;
            if (density > threshold) {
              cx.rect(px, row * DITHER_CELL, DITHER_CELL, DITHER_CELL);
            }
          }
        }
      }
      cx.fillStyle = dotColor;
      cx.fill();
    }

    // 4. Inset thumb capsule in brand-foreground (pure white on light/vivid dark; dark ink on graphite dark)
    const thumbW = vertical ? THUMB_CROSS : THUMB_MAIN;
    const thumbH = vertical ? THUMB_MAIN : THUMB_CROSS;
    const thumbX = vertical ? (w - thumbW) / 2 : fillLen - THUMB_INSET - thumbW;
    const thumbY = vertical ? trackLen - fillLen + THUMB_INSET : (h - thumbH) / 2;
    traceRoundedRect(cx, thumbX, thumbY, thumbW, thumbH, THUMB_RADIUS);
    cx.fillStyle = brandFgRaw;
    cx.fill();
    cx.restore();
  };

  const trackLabel = () => {
    const list = levels();
    if (isDisabled() || list.length <= 1) return tr("This model does not support reasoning", "当前模型不支持思考深度");
    const lvl = list[displayIndex()];
    return lvl ? `${tr("Reasoning", "思考深度")}: ${thinkingText(lvl).label}` : tr("Reasoning", "思考深度");
  };

  return (
    <View
      ref={(node) => {
        trackRef = node;
      }}
      testID={`${props.testIDPrefix}-fader`}
      focusable={!isDisabled()}
      disabled={isDisabled()}
      accessibilityLabel={trackLabel()}
      accessibilityState={{ disabled: isDisabled() }}
      tooltip={readProp(props.tooltip, undefined as JSX.Element | undefined)}
      captureKeys={!isDisabled() ? ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"] : undefined}
      onKeyDown={handleKeyDown}
      onLayout={(e) => {
        if (e.bounds.size.width > 0) trackWidth = e.bounds.size.width;
        if (e.bounds.size.height > 0) trackHeight = e.bounds.size.height;
        refreshTrackMeasure();
      }}
      onTouchStartCapture={() => {
        if (!isDisabled()) refreshTrackMeasure();
      }}
      {...pan.panHandlers}
      class={`relative ${vertical ? "min-h-0 w-[36px] flex-1 items-center justify-center" : "h-[24px] w-full"} ${FOCUS_RING} rounded-lg ${
        props.class ?? ""
      }`}
    >
      <Canvas
        class={`pointer-events-none ${vertical ? "h-full w-[22px]" : "absolute inset-0"}`}
        draw={drawFader}
      />
      <If when={!isDisabled() && levels().length > 0}>
        <View class={`absolute inset-0 ${vertical ? "flex-col" : "flex-row"}`}>
          {displaySlots().map(({ level, idx }) => {
            const selected = () => activeIndex() === idx;
            const info = thinkingText(level);
            return (
              <BaseButton
                testID={`${props.testIDPrefix}-${level}`}
                role="radio"
                selected={selected()}
                accessibilityLabel={`${tr("Reasoning", "思考深度")}: ${info.label}`}
                onPress={() => commitIndex(idx)}
                class="min-h-0 min-w-0 flex-1 bg-transparent"
              />
            );
          })}
        </View>
      </If>
    </View>
  );
}
