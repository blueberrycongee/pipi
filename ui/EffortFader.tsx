import { Canvas, cleanup, colorScheme, effect, PanResponder, reduceMotion, signal, token, untracked, View } from "nsh";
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

/** Slightly underdamped spring for crisp click/release settle with playful micro-overshoot. */
const SETTLE_SPRING_K = 440;
const SETTLE_SPRING_C = 25;
/** Tight magnetic-follow spring while actively dragging so pointer feels glued yet velvety. */
const DRAG_SPRING_K = 820;
const DRAG_SPRING_C = 44;
/** Lively snap-back spring for end-cap rubber-band overscroll. */
const RUBBER_SPRING_K = 380;
const RUBBER_SPRING_C = 20;
/** Strength of magnetic detent cling around each discrete notch (0 = linear, < 1 = monotonic). */
const MAGNETIC_DETENT_STRENGTH = 0.56;
/** Maximum normalized rubber-band stretch past track endpoints. */
const RUBBER_MAX_STRETCH = 0.14;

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

/** Maps a local coordinate along the track view (`localPos` from top-left) to continuous progress (0 = min, 1 = max; <0 or >1 = overscroll). */
export function axisProgressFromLocal(
  localPos: number,
  trackLen: number,
  trackCross: number,
  orientation: EffortFaderOrientation,
): number {
  const pad = Math.round(trackCross / 2);
  const span = Math.max(0, trackLen - pad * 2);
  const fromOrigin = orientation === "vertical" ? trackLen - localPos : localPos;
  if (span <= 0) return fromOrigin >= trackLen / 2 ? 1 : 0;
  return (fromOrigin - pad) / span;
}

/** Smooth monotonic magnetic-detent curve: gently clings near discrete notches and briskly snaps across midpoints. */
export function magneticDetentProgress(
  rawProgress: number,
  count: number,
  strength: number = MAGNETIC_DETENT_STRENGTH,
): number {
  if (count <= 1) return 0;
  const t = clamp(rawProgress, 0, 1);
  const steps = count - 1;
  const scaled = t * steps;
  const nearest = Math.round(scaled);
  const delta = scaled - nearest;
  const s = clamp(strength, 0, 0.92);
  const warped = delta - (s * Math.sin(2 * Math.PI * delta)) / (2 * Math.PI);
  return clamp((nearest + warped) / steps, 0, 1);
}

/** Damped elastomer rubber-band stretch when dragging past either track endpoint, bounded strictly within (-maxStretch, +maxStretch). */
export function rubberBandOverscroll(rawProgress: number, maxStretch: number = RUBBER_MAX_STRETCH): number {
  if (rawProgress >= 0 && rawProgress <= 1) return 0;
  const excess = rawProgress < 0 ? rawProgress : rawProgress - 1;
  const mag = Math.abs(excess);
  return Math.sign(excess) * maxStretch * (1 - 1 / (1 + mag * 3.2));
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
  const t = clamp(axisProgressFromLocal(localPos, trackLen, trackCross, orientation), 0, 1);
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
  const hoveredIndex = signal<number | null>(null);
  const frameTick = signal(0);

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

  const progressForIndex = (idx: number, count: number): number => {
    if (count <= 1 || idx <= 0) return 0;
    return clamp(idx / (count - 1), 0, 1);
  };

  // Continuous physics state driven by rAF only while moving/dragging (0 idle CPU).
  const initialList = untracked(levels);
  const initialIdx = untracked(activeIndex);
  let springPos = progressForIndex(initialIdx, initialList.length);
  let springVel = 0;
  let rubber = 0;
  let rubberVel = 0;
  let grab = 0;
  let grabTarget = 0;
  let detentPulse = 0;
  let pulseIdx = -1;
  let isDragging = false;
  let dragRaw = springPos;
  let dragVel = 0;
  let lastMoveRaw = springPos;
  let lastMoveAt = 0;
  let lastFrameAt = 0;
  let rafId: ReturnType<typeof requestAnimationFrame> | undefined;
  let prevSignature = `${initialList.join("|")}:${untracked(isDisabled) ? 1 : 0}`;
  let prevActiveIdx = initialIdx;

  const stopPhysics = () => {
    if (rafId !== undefined) {
      cancelAnimationFrame(rafId);
      rafId = undefined;
    }
  };

  const currentTargets = () => {
    const list = untracked(levels);
    const count = list.length;
    if (isDragging && count > 1) {
      return {
        pos: magneticDetentProgress(dragRaw, count),
        rubber: rubberBandOverscroll(dragRaw),
      };
    }
    return {
      pos: progressForIndex(untracked(activeIndex), count),
      rubber: 0,
    };
  };

  const snapPhysicsToRest = () => {
    stopPhysics();
    const targets = currentTargets();
    springPos = targets.pos;
    springVel = 0;
    rubber = targets.rubber;
    rubberVel = 0;
    grab = isDragging ? 1 : 0;
    detentPulse = 0;
    frameTick.update((n) => n + 1);
  };

  const stepPhysics = () => {
    rafId = undefined;
    const now = Date.now();
    const dt = clamp((now - lastFrameAt) / 1000, 0.004, 0.032);
    lastFrameAt = now;

    if (untracked(reduceMotion)) {
      snapPhysicsToRest();
      return;
    }

    const targets = currentTargets();
    const k = isDragging ? DRAG_SPRING_K : SETTLE_SPRING_K;
    const c = isDragging ? DRAG_SPRING_C : SETTLE_SPRING_C;

    // 1. Primary travel spring
    const accel = -k * (springPos - targets.pos) - c * springVel;
    springVel += accel * dt;
    springPos = clamp(springPos + springVel * dt, -0.22, 1.22);

    // 2. Elastomer rubber-band overscroll
    if (isDragging) {
      const blend = 1 - Math.exp(-dt * 26);
      rubber += (targets.rubber - rubber) * blend;
      rubberVel = 0;
    } else {
      const rAccel = -RUBBER_SPRING_K * (rubber - targets.rubber) - RUBBER_SPRING_C * rubberVel;
      rubberVel += rAccel * dt;
      rubber = clamp(rubber + rubberVel * dt, -0.2, 0.2);
    }

    // 3. Tactile thumb grip breathing + detent snap pulse decay
    const grabBlend = 1 - Math.exp(-dt * (grabTarget > grab ? 24 : 15));
    grab += (grabTarget - grab) * grabBlend;
    detentPulse *= Math.exp(-dt * 11);
    if (detentPulse < 0.006) detentPulse = 0;

    const settled =
      !isDragging &&
      Math.abs(springPos - targets.pos) < 0.0008 &&
      Math.abs(springVel) < 0.004 &&
      Math.abs(rubber - targets.rubber) < 0.0008 &&
      Math.abs(rubberVel) < 0.004 &&
      Math.abs(grab - grabTarget) < 0.004 &&
      detentPulse === 0;

    if (settled) {
      springPos = targets.pos;
      springVel = 0;
      rubber = targets.rubber;
      rubberVel = 0;
      grab = grabTarget;
      frameTick.update((n) => n + 1);
      return;
    }

    frameTick.update((n) => n + 1);
    rafId = requestAnimationFrame(stepPhysics);
  };

  const wakePhysics = () => {
    if (untracked(reduceMotion)) {
      snapPhysicsToRest();
      return;
    }
    if (rafId === undefined) {
      lastFrameAt = Date.now();
      rafId = requestAnimationFrame(stepPhysics);
    }
  };

  // Sync physics when the level ladder, disabled state, or selected level changes.
  effect(() => {
    const list = levels();
    const off = isDisabled();
    const idx = activeIndex();
    const signature = `${list.join("|")}:${off ? 1 : 0}`;
    const ladderChanged = signature !== prevSignature;
    prevSignature = signature;

    if (ladderChanged) {
      isDragging = false;
      grabTarget = 0;
      if (untracked(dragIndex) !== null) {
        dragIndex.set(null);
        props.onPreviewChange?.(undefined);
      }
      if (untracked(hoveredIndex) !== null) hoveredIndex.set(null);
      prevActiveIdx = idx;
      snapPhysicsToRest();
      return;
    }

    if (idx !== prevActiveIdx) {
      const dir = idx > prevActiveIdx ? 1 : -1;
      prevActiveIdx = idx;
      if (!isDragging) {
        if (untracked(reduceMotion)) {
          snapPhysicsToRest();
        } else {
          detentPulse = 1;
          pulseIdx = idx;
          grab = Math.max(grab, 0.45);
          springVel += dir * 0.55;
          wakePhysics();
        }
      }
    }
  });

  cleanup(() => {
    stopPhysics();
    isDragging = false;
    grabTarget = 0;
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

  const resolveRawProgressFromEvent = (e: GestureResponderEvent): number => {
    const list = levels();
    const count = list.length;
    if (count <= 1) return 0;
    const trackLen = vertical ? trackHeight : trackWidth;
    if (trackLen <= 0) return progressForIndex(activeIndex(), count);
    const localPos = vertical
      ? pageOriginY !== null
        ? e.pageY - pageOriginY
        : e.locationY
      : pageOriginX !== null
        ? e.pageX - pageOriginX
        : e.locationX;
    return axisProgressFromLocal(localPos, trackLen, trackCross, props.orientation);
  };

  const indexFromProgress = (rawProgress: number, count: number): number => {
    if (count <= 1) return 0;
    return clamp(Math.round(clamp(rawProgress, 0, 1) * (count - 1)), 0, count - 1);
  };

  const resolveIndexFromEvent = (e: GestureResponderEvent): number => {
    const list = levels();
    const count = list.length;
    if (count <= 1) return 0;
    const trackLen = vertical ? trackHeight : trackWidth;
    if (trackLen <= 0) return clamp(activeIndex(), 0, count - 1);
    return indexFromProgress(resolveRawProgressFromEvent(e), count);
  };

  const commitIndex = (idx: number) => {
    if (isDisabled()) return;
    const list = levels();
    const clampedIdx = clamp(idx, 0, list.length - 1);
    const level = list[clampedIdx];
    if (!level) return;
    if (level !== currentValue()) {
      props.onSelect(level);
    } else if (!untracked(reduceMotion)) {
      // Gentle tactile acknowledgement when tapping the already-active notch.
      detentPulse = 0.7;
      pulseIdx = clampedIdx;
      grab = Math.max(grab, 0.35);
      wakePhysics();
    }
  };

  const updateDragFromEvent = (e: GestureResponderEvent, triggerHapticOnChange: boolean) => {
    const list = levels();
    if (list.length <= 1) return;
    const now = Date.now();
    const raw = resolveRawProgressFromEvent(e);
    if (lastMoveAt > 0) {
      const dt = Math.max(0.006, (now - lastMoveAt) / 1000);
      const instVel = clamp((raw - lastMoveRaw) / dt, -14, 14);
      dragVel = dragVel * 0.55 + instVel * 0.45;
    }
    dragRaw = raw;
    lastMoveRaw = raw;
    lastMoveAt = now;

    const nextIdx = indexFromProgress(raw, list.length);
    const prevIdx = untracked(dragIndex);
    if (nextIdx !== prevIdx) {
      dragIndex.set(nextIdx);
      props.onPreviewChange?.(list[nextIdx]);
      if (prevIdx !== null) {
        const dir = nextIdx > prevIdx ? 1 : -1;
        springVel += dir * 0.9;
        detentPulse = 1;
        pulseIdx = nextIdx;
        if (triggerHapticOnChange) hapticSelection();
      }
    }
    wakePhysics();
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
      isDragging = true;
      grabTarget = 1;
      dragVel = 0;
      lastMoveAt = 0;
      const prevActive = activeIndex();
      updateDragFromEvent(e, false);
      const next = untracked(dragIndex);
      if (next !== null && next !== prevActive) {
        detentPulse = 0.85;
        pulseIdx = next;
        hapticSelection();
      }
      wakePhysics();
    },
    onPanResponderMove: (e) => {
      updateDragFromEvent(e, true);
    },
    onPanResponderRelease: (e) => {
      const list = levels();
      const fallback = untracked(dragIndex);
      const finalIdx = list.length > 1 ? resolveIndexFromEvent(e) : fallback ?? activeIndex();
      const recentFlick = lastMoveAt > 0 && Date.now() - lastMoveAt < 90;
      isDragging = false;
      grabTarget = 0;
      if (recentFlick && !untracked(reduceMotion)) {
        springVel += clamp(dragVel * 0.25, -2.6, 2.6);
      }
      dragVel = 0;
      dragIndex.set(null);
      props.onPreviewChange?.(undefined);
      if (finalIdx >= 0 && finalIdx < list.length) {
        commitIndex(finalIdx);
      }
      wakePhysics();
    },
    onPanResponderTerminate: () => {
      isDragging = false;
      grabTarget = 0;
      dragVel = 0;
      dragIndex.set(null);
      props.onPreviewChange?.(undefined);
      wakePhysics();
    },
  });

  const handleKeyDown = (e: KeyEvent) => {
    if (isDisabled()) return;
    const list = levels();
    const cur = activeIndex();
    const next = stepIndexForKey(e.key, cur, list.length);
    if (next !== undefined) {
      commitIndex(next);
      return;
    }
    // Playful end-cap cushion bump when nudging past the first or last level with arrow keys.
    if (!untracked(reduceMotion) && list.length > 1) {
      if ((e.key === "ArrowUp" || e.key === "ArrowRight") && cur >= list.length - 1) {
        rubberVel += 1.15;
        detentPulse = 0.55;
        pulseIdx = cur;
        wakePhysics();
      } else if ((e.key === "ArrowDown" || e.key === "ArrowLeft") && cur <= 0) {
        rubberVel -= 1.15;
        detentPulse = 0.55;
        pulseIdx = cur;
        wakePhysics();
      }
    }
  };

  const drawFader = (cx: CanvasRenderingContext2D, size: { width: number; height: number }) => {
    // Subscribe to reactive scheme, theme preset, accent, hover state, and physics frames.
    const dark = colorScheme() === "dark";
    themePreset();
    accentColor();
    frameTick();
    const hoverIdx = hoveredIndex();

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
    const cardRgba = parseTokenColor(cardRaw);
    const brandRgba = parseTokenColor(brandRaw);
    const brandFgRgba = parseTokenColor(brandFgRaw);
    const hairlineHoverRgba = parseTokenColor(hairlineHoverRaw);

    // Subtle elastomer cross-axis squeeze when rubber-banding or bouncing against either end cap.
    const overshootExcess = springPos > 1 ? springPos - 1 : springPos < 0 ? springPos : 0;
    const totalElastic = clamp(rubber + overshootExcess * 0.45, -0.18, 0.18);
    const elasticAbs = Math.abs(totalElastic);
    const squeeze = Math.min(2.2, elasticAbs * 11);

    const trackX = vertical ? squeeze : 0;
    const trackY = vertical ? 0 : squeeze;
    const trackW = Math.max(8, w - (vertical ? squeeze * 2 : 0));
    const trackH = Math.max(8, h - (vertical ? 0 : squeeze * 2));
    const effectiveCross = Math.max(8, cross - squeeze * 2);

    // 1. Recessed pill track background + subtle 0.5px hairline outline
    traceRoundedRect(cx, trackX + 0.25, trackY + 0.25, trackW - 0.5, trackH - 0.5, outerRadius);
    cx.fillStyle = sunkenRaw;
    cx.fill();
    cx.strokeStyle = hairlineRaw;
    cx.lineWidth = 0.5;
    cx.stroke();

    if (disabled || list.length <= 1 || idx < 0) return;

    const count = list.length;
    const hasOffZero = isOffThinkingLevel(list[0]);
    const renderPos = clamp(springPos, 0, 1);
    const activeMix = hasOffZero ? clamp(renderPos * (count - 1), 0, 1) : 1;

    // Dynamic capsule thumb dimensions: grip swell + velocity stretch + end-cap cushion + detent pop
    const speed = Math.abs(springVel);
    const velStretch = Math.min(1.6, speed * 0.22);
    const velTrim = Math.min(0.7, speed * 0.1);
    const capSquish = Math.min(2.4, elasticAbs * 14);
    const capWiden = Math.min(1.5, elasticAbs * 8);
    const gripSwell = grab * 1.6 + detentPulse * 0.7;

    const thumbMain = clamp(THUMB_MAIN + velStretch - capSquish, 7.2, 12.2);
    const thumbCross = clamp(THUMB_CROSS + gripSwell + capWiden - velTrim, 13.5, Math.max(13.5, effectiveCross - 3.6));
    const thumbW = vertical ? thumbCross : thumbMain;
    const thumbH = vertical ? thumbMain : thumbCross;

    const pad = Math.round(cross / 2);
    const offFill = thumbMain + THUMB_INSET * 2;
    const minFill = Math.max(offFill, pad + THUMB_MAIN / 2 + THUMB_INSET);
    const startFill = hasOffZero ? offFill + (minFill - offFill) * activeMix : minFill;
    const baseFillLen = startFill + renderPos * Math.max(0, trackLen - startFill);
    const fillLen = clamp(baseFillLen + totalElastic * 12, offFill, trackLen);

    // 2. Discrete micro-ticks on the unfilled portion of the track (+ hover magnet & detent flash)
    const baseTickAlpha = dark ? 0.3 : 0.24;
    for (let i = hasOffZero ? 1 : 0; i < count; i++) {
      const offset = levelCenterOffset(i, count, trackLen, cross);
      if (activeMix > 0.05 && offset <= fillLen + 2.5) continue;

      const isHovered = !isDragging && hoverIdx === i;
      const isPulsing = detentPulse > 0.02 && pulseIdx === i;
      const tickAlpha = clamp(
        baseTickAlpha + (isHovered ? 0.32 : 0) + (isPulsing ? 0.45 * detentPulse : 0),
        0,
        0.9,
      );
      const tickSpan = (vertical ? 6 : 7) + (isHovered ? 3 : 0) + (isPulsing ? 2.5 * detentPulse : 0);
      const tickThick = 1.2 + (isHovered ? 0.5 : 0) + (isPulsing ? 0.4 * detentPulse : 0);

      if (isHovered && fgRgba) {
        // Whisper-soft target halo behind hovered notch on desktop.
        const haloLen = 9;
        const haloCross = Math.min(effectiveCross - 4, tickSpan + 5);
        if (vertical) {
          const ty = trackLen - offset;
          traceRoundedRect(cx, (w - haloCross) / 2, ty - haloLen / 2, haloCross, haloLen, 3.5);
        } else {
          traceRoundedRect(cx, offset - haloLen / 2, (h - haloCross) / 2, haloLen, haloCross, 3.5);
        }
        cx.fillStyle = rgbaCss(fgRgba, dark ? 0.09 : 0.06);
        cx.fill();
      }

      cx.fillStyle = fgRgba ? rgbaCss(fgRgba, tickAlpha) : hairlineHoverRaw;
      if (vertical) {
        const ty = trackLen - offset;
        traceRoundedRect(cx, (w - tickSpan) / 2, ty - tickThick / 2, tickSpan, tickThick, tickThick / 2);
      } else {
        traceRoundedRect(cx, offset - tickThick / 2, (h - tickSpan) / 2, tickThick, tickSpan, tickThick / 2);
      }
      cx.fill();
    }

    // Pure resting off-zero state (no brand fill)
    if (activeMix <= 0.01) {
      const endOffset = clamp(THUMB_INSET + totalElastic * 6, 1.5, 4.5);
      const thumbX = vertical ? (w - thumbW) / 2 : endOffset;
      const thumbY = vertical ? h - endOffset - thumbH : (h - thumbH) / 2;
      traceRoundedRect(cx, thumbX, thumbY, thumbW, thumbH, THUMB_RADIUS);
      cx.fillStyle = cardRaw;
      cx.fill();
      cx.strokeStyle = hairlineHoverRaw;
      cx.lineWidth = 0.75;
      cx.stroke();
      return;
    }

    // 3. Brand-filled pill + clipped 2pt 4x4 Bayer ordered dither gradient (single Path batch) + thumb capsule
    const fillX = trackX;
    const fillY = vertical ? trackLen - fillLen : trackY;
    const fillW = vertical ? trackW : fillLen;
    const fillH = vertical ? fillLen : trackH;

    cx.save();
    traceRoundedRect(cx, fillX, fillY, fillW, fillH, outerRadius);
    cx.fillStyle = brandRgba && activeMix < 0.995 ? rgbaCss(brandRgba, activeMix) : brandRaw;
    cx.fill();
    cx.clip();

    const ditherSpan = Math.max(0, fillLen - thumbMain - THUMB_INSET - 1);
    if (ditherSpan >= DITHER_CELL && brandRgba && brandFgRgba) {
      const dotColor = rgbaCss(resolveBayerDotColor(brandRgba, brandFgRgba), activeMix);
      // Velocity and detent snaps briefly surge Bayer foam right behind the thumb, then settle back calm.
      const energySurge = Math.min(0.24, speed * 0.045 + detentPulse * 0.14 + elasticAbs * 0.45);
      cx.beginPath();
      if (vertical) {
        const rows = Math.ceil(ditherSpan / DITHER_CELL);
        const startCol = Math.floor(trackX / DITHER_CELL);
        const endCol = Math.ceil((trackX + trackW) / DITHER_CELL);
        for (let row = 0; row < rows; row++) {
          const u = (row * DITHER_CELL + 1) / ditherSpan;
          if (u <= 0.1) continue;
          const baseDensity = ((u - 0.1) / 0.9) * 0.56;
          const leadWeight = u > 0.35 ? (u - 0.35) / 0.65 : 0;
          const density = Math.min(0.76, baseDensity + energySurge * leadWeight * leadWeight);
          const py = trackLen - (row + 1) * DITHER_CELL;
          for (let col = startCol; col < endCol; col++) {
            const threshold = (BAYER_4X4[row & 3]![col & 3]! + 0.5) / 16;
            if (density > threshold) {
              cx.rect(col * DITHER_CELL, py, DITHER_CELL, DITHER_CELL);
            }
          }
        }
      } else {
        const cols = Math.ceil(ditherSpan / DITHER_CELL);
        const startRow = Math.floor(trackY / DITHER_CELL);
        const endRow = Math.ceil((trackY + trackH) / DITHER_CELL);
        for (let col = 0; col < cols; col++) {
          const u = (col * DITHER_CELL + 1) / ditherSpan;
          if (u <= 0.1) continue;
          const baseDensity = ((u - 0.1) / 0.9) * 0.56;
          const leadWeight = u > 0.35 ? (u - 0.35) / 0.65 : 0;
          const density = Math.min(0.76, baseDensity + energySurge * leadWeight * leadWeight);
          const px = col * DITHER_CELL;
          for (let row = startRow; row < endRow; row++) {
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

    // 4. Inset tactile thumb capsule (smoothly morphs from neutral card when waking up from Off)
    const activeInset = clamp(THUMB_INSET - elasticAbs * 3.5, 1.8, THUMB_INSET);
    const thumbX = vertical ? (w - thumbW) / 2 : fillLen - activeInset - thumbW;
    const thumbY = vertical ? trackLen - fillLen + activeInset : (h - thumbH) / 2;
    traceRoundedRect(cx, thumbX, thumbY, thumbW, thumbH, THUMB_RADIUS);
    if (cardRgba && brandFgRgba && activeMix < 0.995) {
      cx.fillStyle = rgbaCss(mixRgba(cardRgba, brandFgRgba, activeMix), 1);
    } else {
      cx.fillStyle = brandFgRaw;
    }
    cx.fill();

    if (activeMix < 0.98 && hairlineHoverRgba) {
      cx.strokeStyle = rgbaCss(hairlineHoverRgba, (1 - activeMix) * hairlineHoverRgba.a);
      cx.lineWidth = 0.75;
      cx.stroke();
    }

    // Subtle recessed hardware grip ridge across the capsule center (brightens subtly when grabbed)
    if (brandRgba && activeMix > 0.35) {
      const ridgeAlpha = (0.16 + grab * 0.22 + detentPulse * 0.12) * activeMix;
      const ridgeLen = Math.max(4, thumbCross * 0.44);
      const ridgeThick = 1.2;
      cx.fillStyle = rgbaCss(brandRgba, ridgeAlpha);
      if (vertical) {
        traceRoundedRect(
          cx,
          thumbX + (thumbW - ridgeLen) / 2,
          thumbY + (thumbH - ridgeThick) / 2,
          ridgeLen,
          ridgeThick,
          ridgeThick / 2,
        );
      } else {
        traceRoundedRect(
          cx,
          thumbX + (thumbW - ridgeThick) / 2,
          thumbY + (thumbH - ridgeLen) / 2,
          ridgeThick,
          ridgeLen,
          ridgeThick / 2,
        );
      }
      cx.fill();
    }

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
      onMouseLeave={() => {
        if (untracked(hoveredIndex) !== null) hoveredIndex.set(null);
      }}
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
                onMouseEnter={() => {
                  if (!isDisabled()) hoveredIndex.set(idx);
                }}
                onMouseLeave={() => {
                  if (untracked(hoveredIndex) === idx) hoveredIndex.set(null);
                }}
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
