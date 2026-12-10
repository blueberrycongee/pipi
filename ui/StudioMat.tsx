import { Canvas, colorScheme, computed, signal, token } from "nsh";
import type { CanvasRenderingContext2D, ViewStyle } from "nsh";
import { resizeBurstActive } from "../lib/resize";
import { wallpaper } from "../store/prefs";

export type StudioMatPattern = "dots" | "radial";

const DOT_RADIUS = 0.75;
const TAU = Math.PI * 2;
const clamp01 = (n: number) => Math.max(0, Math.min(1, n));

function alphaByte(alpha: number): string {
  return Math.round(clamp01(alpha) * 255)
    .toString(16)
    .padStart(2, "0");
}

/** A resolved theme color at a fraction of its own alpha. */
function withAlpha(color: string, alpha: number): string {
  let c = color.trim();
  if (c.length === 4 && c.startsWith("#")) {
    c = `#${c[1]}${c[1]}${c[2]}${c[2]}${c[3]}${c[3]}`;
  }
  if (!c.startsWith("#") || c.length < 7) return color;
  const own = c.length >= 9 ? parseInt(c.slice(7, 9), 16) / 255 : 1;
  return `${c.slice(0, 7)}${alphaByte(alpha * own)}`;
}

function fillDots(cx: CanvasRenderingContext2D, dots: readonly (readonly [number, number])[], color: string) {
  if (!dots.length) return;
  cx.fillStyle = color;
  cx.beginPath();
  for (const [x, y] of dots) {
    cx.moveTo(x + DOT_RADIUS, y);
    cx.arc(x, y, DOT_RADIUS, 0, TAU);
  }
  cx.fill();
}

/** How far a radial-mat dot has faded toward the mat's edges, smoothly and without a hard horizon. */
function radialWeight(x: number, y: number, width: number, height: number): number {
  const nx = (x - width / 2) / Math.max(width / 2, 1);
  const ny = (y - height / 2) / Math.max(height / 2, 1);
  const distance = Math.sqrt(nx * nx + ny * ny);
  const t = clamp01((1.16 - distance) / 0.72);
  return t * t * (3 - 2 * t);
}

/**
 * A silent precision dot mat: one static canvas, no animation clock, no corner
 * furniture. It yields the stage entirely whenever a wallpaper is active.
 */
export function StudioMat(props: {
  pattern?: StudioMatPattern;
  /** Alias for `pattern="radial"`; an explicit boolean wins over `pattern`. */
  radialFade?: boolean;
  /** The 10pt pitch used by miniature theme-preview cards; the studio pitch is 16pt. */
  dense?: boolean;
  class?: string;
  style?: ViewStyle;
  testID?: string;
}) {
  const radial = () => props.radialFade ?? (props.pattern === "radial");
  const pitch = () => (props.dense ? 10 : 16);
  const frameWidth = signal(0);
  const frameHeight = signal(0);
  let settledWidth = 0;
  let settledHeight = 0;
  const matStyle = computed(() => {
    const width = frameWidth();
    const height = frameHeight();
    if (!resizeBurstActive()) {
      if (width > 0 && height > 0) {
        settledWidth = width;
        settledHeight = height;
      }
      return props.style;
    }
    if (settledWidth <= 0 || settledHeight <= 0) return props.style;
    return { ...(props.style ?? {}), width: settledWidth, height: settledHeight };
  });
  return (
    <If when={!wallpaper()}>
      <Canvas
        testID={props.testID}
        class={`pointer-events-none absolute inset-0 ${props.class ?? ""}`}
        style={matStyle()}
        onLayout={(e) => {
          const { width, height } = e.bounds.size;
          if (width !== frameWidth()) frameWidth.set(width);
          if (height !== frameHeight()) frameHeight.set(height);
        }}
        accessibilityElementsHidden
        draw={(cx, { width, height }) => {
          if (width <= 0 || height <= 0) return;
          const dark = colorScheme() === "dark";
          const ink = String(token("pip-line") || token("foreground"));
          const alpha = dark ? 0.05 : 0.04;
          const step = pitch();
          if (!radial()) {
            cx.fillStyle = withAlpha(ink, alpha);
            cx.beginPath();
            for (let y = step / 2; y < height; y += step) {
              for (let x = step / 2; x < width; x += step) {
                cx.moveTo(x + DOT_RADIUS, y);
                cx.arc(x, y, DOT_RADIUS, 0, TAU);
              }
            }
            cx.fill();
            return;
          }

          // Quantize the fade into a few alpha passes: still one static canvas,
          // but never thousands of tiny state changes while painting it once.
          const buckets = new Map<number, [number, number][]>();
          for (let y = step / 2; y < height; y += step) {
            for (let x = step / 2; x < width; x += step) {
              const level = Math.round(radialWeight(x, y, width, height) * 24) / 24;
              if (level <= 0) continue;
              const bucket = buckets.get(level);
              if (bucket) bucket.push([x, y]);
              else buckets.set(level, [[x, y]]);
            }
          }
          for (const [level, bucket] of buckets) fillDots(cx, bucket, withAlpha(ink, alpha * level));
        }}
      />
    </If>
  );
}
