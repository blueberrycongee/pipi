import { Canvas, colorScheme } from "nsh";
import type { CanvasRenderingContext2D } from "nsh";
import { tr } from "../lib/i18n";
import {
  resolveShaderPaletteRgb,
  type RgbTuple,
  type ShaderPaletteRgb,
} from "../lib/theme-presets";
import type { WallpaperPreset } from "../lib/wallpaper";
import { accentColor, themePreset } from "../store/prefs";

const TAU = Math.PI * 2;

const BAYER4 = [
  0, 8, 2, 10,
  12, 4, 14, 6,
  3, 11, 1, 9,
  15, 7, 13, 5,
] as const;

const JELLY_LIGHT_INK: RgbTuple = [0.123, 0.178, 0.781];
const JELLY_LIGHT_WASH: RgbTuple = [0.506, 0.61, 0.891];
const JELLY_DARK_INK: RgbTuple = [0.742, 0.816, 1.0];
const JELLY_DARK_WASH: RgbTuple = [0.135, 0.223, 0.632];

/** Localized display label for each built-in live wallpaper preset (static `tr` literals for `INV-16`). */
export function wallpaperPresetLabel(preset: WallpaperPreset): string {
  switch (preset) {
    case "aurora":
      return tr("Diffused", "弥散");
    case "pixel":
      return tr("Pixel", "像素");
    case "ascii":
      return "ASCII";
    case "jelly":
      return tr("Jellyfish", "水母");
  }
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

function luma(c: RgbTuple): number {
  return 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2];
}

function mixRgb(a: RgbTuple, b: RgbTuple, t: number): RgbTuple {
  const f = clamp01(t);
  return [
    a[0] + (b[0] - a[0]) * f,
    a[1] + (b[1] - a[1]) * f,
    a[2] + (b[2] - a[2]) * f,
  ];
}

function rgba(c: RgbTuple, alpha = 1): string {
  const r = Math.round(clamp01(c[0]) * 255);
  const g = Math.round(clamp01(c[1]) * 255);
  const b = Math.round(clamp01(c[2]) * 255);
  return `rgba(${r}, ${g}, ${b}, ${clamp01(alpha)})`;
}

function hueShiftRgb(c: RgbTuple, deg: number): RgbTuple {
  const rad = (deg * Math.PI) / 180;
  const k = 0.57735027;
  const cs = Math.cos(rad);
  const sn = Math.sin(rad);
  const dot = k * (c[0] + c[1] + c[2]);
  const cx = k * (c[2] - c[1]);
  const cy = k * (c[0] - c[2]);
  const cz = k * (c[1] - c[0]);
  return [
    clamp01(c[0] * cs + cx * sn + k * dot * (1 - cs)),
    clamp01(c[1] * cs + cy * sn + k * dot * (1 - cs)),
    clamp01(c[2] * cs + cz * sn + k * dot * (1 - cs)),
  ];
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

function drawAuroraThumb(
  cx: CanvasRenderingContext2D,
  w: number,
  h: number,
  palette: ShaderPaletteRgb,
  dark: boolean,
) {
  const { paper, accent } = palette;
  cx.fillStyle = rgba(paper, 1);
  cx.fillRect(0, 0, w, h);

  const cmax = Math.max(accent[0], accent[1], accent[2]);
  const cmin = Math.min(accent[0], accent[1], accent[2]);
  const sat = cmax > 0.001 ? (cmax - cmin) / cmax : 0;
  const chromaKeep = smoothstep(0.06, 0.16, sat);
  const accL = luma(accent);
  const baseAccent = mixRgb([accL, accL, accL], accent, chromaKeep);

  const rotPos = hueShiftRgb(baseAccent, 18);
  const rotNeg = hueShiftRgb(baseAccent, -18);
  const rpL = luma(rotPos);
  const rnL = luma(rotNeg);
  const comp1 = mixRgb([rpL, rpL, rpL], rotPos, 0.65 * chromaKeep);
  const comp2 = mixRgb([rnL, rnL, rnL], rotNeg, 0.65 * chromaKeep);
  const comp3 = mixRgb(baseAccent, comp1, 0.45);

  const dL = Math.abs(luma(baseAccent) - luma(paper));
  const lumaCap = dark ? Math.min(1, 0.56 / Math.max(dL, 0.001)) : Math.min(1, 0.76 / Math.max(dL, 0.001));
  const peakAlpha = (dark ? 0.62 : 0.52) * lumaCap;

  const span = Math.max(w, h);
  const clouds: ReadonlyArray<{ x: number; y: number; r: number; color: RgbTuple; a: number }> = [
    { x: w * 0.78, y: h * 0.24, r: span * 0.42, color: baseAccent, a: peakAlpha },
    { x: w * 0.2, y: h * 0.78, r: span * 0.4, color: comp1, a: peakAlpha * 0.88 },
    { x: w * 0.28, y: h * 0.22, r: span * 0.3, color: comp2, a: peakAlpha * 0.62 },
    { x: w * 0.74, y: h * 0.82, r: span * 0.28, color: comp3, a: peakAlpha * 0.56 },
  ];

  for (const cloud of clouds) {
    const grad = cx.createRadialGradient(cloud.x, cloud.y, 0, cloud.x, cloud.y, cloud.r);
    grad.addColorStop(0, rgba(cloud.color, cloud.a));
    grad.addColorStop(0.48, rgba(cloud.color, cloud.a * 0.36));
    grad.addColorStop(1, rgba(cloud.color, 0));
    cx.fillStyle = grad;
    cx.fillRect(0, 0, w, h);
  }
}

function drawPixelThumb(
  cx: CanvasRenderingContext2D,
  w: number,
  h: number,
  palette: ShaderPaletteRgb,
  dark: boolean,
) {
  const { paper, accent, ink } = palette;
  cx.fillStyle = rgba(paper, 1);
  cx.fillRect(0, 0, w, h);

  const dL = Math.abs(luma(accent) - luma(paper));
  const lumaCap = dark ? Math.min(1, 0.48 / Math.max(dL, 0.001)) : Math.min(1, 0.74 / Math.max(dL, 0.001));
  const wash = mixRgb(paper, mixRgb(ink, accent, 0.45), (dark ? 0.22 : 0.18) * lumaCap);
  const accentInk = mixRgb(paper, mixRgb(accent, ink, 0.14), (dark ? 0.52 : 0.46) * lumaCap);

  const pitch = 4.5;
  const cols = Math.ceil(w / pitch);
  const rows = Math.ceil(h / pitch);

  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const nx = (col + 0.5) / Math.max(cols, 1) - 0.5;
      const ny = (row + 0.5) / Math.max(rows, 1) - 0.5;
      const w1 = 0.5 + 0.5 * Math.sin(nx * 5.2 + ny * 3.4 + 0.6);
      const w2 = 0.5 + 0.5 * Math.cos(nx * 3.4 - ny * 4.8 + 1.1);
      const radial = Math.hypot(nx * 1.1, ny * 1.3);
      const field = clamp01((0.44 * w1 + 0.36 * w2 + 0.28 * smoothstep(0.12, 0.72, radial)) * 0.92);

      const thresh = (BAYER4[(row & 3) * 4 + (col & 3)]! + 0.5) / 16;
      const scaled = Math.min(field, 0.999) * 3;
      const baseLvl = Math.floor(scaled);
      const q = (baseLvl + (scaled - baseLvl > thresh ? 1 : 0)) / 3;
      if (q <= 0.01) continue;

      const color = q < 0.5 ? mixRgb(paper, wash, q * 2) : mixRgb(wash, accentInk, (q - 0.5) * 2);
      cx.fillStyle = rgba(color, 1);
      cx.fillRect(col * pitch, row * pitch, pitch - 0.35, pitch - 0.35);
    }
  }
}

function drawAsciiGlyph(
  cx: CanvasRenderingContext2D,
  glyph: number,
  x: number,
  y: number,
  color: string,
) {
  cx.fillStyle = color;
  const s = 1.1;
  switch (glyph) {
    case 1: // middle dot
      cx.fillRect(x + 2 * s, y + 2 * s, s, s);
      break;
    case 2: // colon
      cx.fillRect(x + 2 * s, y + 1 * s, s, s);
      cx.fillRect(x + 2 * s, y + 3 * s, s, s);
      break;
    case 3: // hyphen
      cx.fillRect(x + 1 * s, y + 2 * s, 3 * s, s);
      break;
    case 4: // equals
      cx.fillRect(x + 1 * s, y + 1.2 * s, 3 * s, s);
      cx.fillRect(x + 1 * s, y + 3 * s, 3 * s, s);
      break;
    case 5: // plus
      cx.fillRect(x + 2 * s, y + 0.6 * s, s, 3.8 * s);
      cx.fillRect(x + 0.6 * s, y + 2 * s, 3.8 * s, s);
      break;
    default: // asterisk
      cx.fillRect(x + 2 * s, y + 0.5 * s, s, 4 * s);
      cx.fillRect(x + 0.8 * s, y + 1.2 * s, s, s);
      cx.fillRect(x + 3.2 * s, y + 1.2 * s, s, s);
      cx.fillRect(x + 1.2 * s, y + 2 * s, 2.6 * s, s);
      cx.fillRect(x + 0.8 * s, y + 2.8 * s, s, s);
      cx.fillRect(x + 3.2 * s, y + 2.8 * s, s, s);
      break;
  }
}

function drawAsciiThumb(
  cx: CanvasRenderingContext2D,
  w: number,
  h: number,
  palette: ShaderPaletteRgb,
  dark: boolean,
) {
  const { paper, accent, ink } = palette;
  cx.fillStyle = rgba(paper, 1);
  cx.fillRect(0, 0, w, h);

  const dL = Math.abs(luma(accent) - luma(paper));
  const lumaCap = dark ? Math.min(1, 0.66 / Math.max(dL, 0.001)) : 1;

  const stepX = 7.5;
  const stepY = 8.5;
  const cols = Math.floor((w - 6) / stepX);
  const rows = Math.floor((h - 4) / stepY);
  const offX = (w - cols * stepX) * 0.5;
  const offY = (h - rows * stepY) * 0.5;

  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const nx = (col + 0.5) / Math.max(cols, 1) - 0.5;
      const ny = (row + 0.5) / Math.max(rows, 1) - 0.5;
      const qx = nx + Math.sin(ny * 4.5 + 0.6) * 0.14;
      const qy = ny + Math.cos(nx * 4.1 + 1.1) * 0.12;
      const rA = 0.5 + 0.5 * Math.sin(qx * 6.4 + qy * 4.2 + 0.4);
      const rB = 0.5 + 0.5 * Math.cos(qx * 3.8 - qy * 6.0 + 1.6);
      const contour = Math.abs(Math.sin((rA * 0.62 + rB * 0.38) * Math.PI * 2));
      const elev = rA * 0.48 + rB * 0.32 + contour * 0.24;

      let glyph = 0;
      if (elev > 0.87) glyph = 6;
      else if (elev > 0.77) glyph = 5;
      else if (elev > 0.66) glyph = 4;
      else if (elev > 0.53) glyph = 3;
      else if (elev > 0.41) glyph = 2;
      else if (elev > 0.29) glyph = 1;
      if (glyph === 0) continue;

      const isAccent = glyph >= 4;
      const alpha = isAccent
        ? (0.5 + (glyph - 4) * 0.12) * lumaCap
        : 0.28 + (glyph - 1) * 0.08;
      const color = rgba(isAccent ? accent : ink, alpha);
      drawAsciiGlyph(cx, glyph, offX + col * stepX + 1, offY + row * stepY + 1.5, color);
    }
  }
}

function drawJellySilhouette(
  cx: CanvasRenderingContext2D,
  x: number,
  y: number,
  scale: number,
  angle: number,
  ink: RgbTuple,
  wash: RgbTuple,
  alpha: number,
) {
  cx.save();
  cx.translate(x, y);
  cx.rotate(angle);
  cx.scale(scale, scale);

  // Soft wash glow under the bell
  const glow = cx.createRadialGradient(0, -2, 2, 0, 2, 22);
  glow.addColorStop(0, rgba(wash, 0.55 * alpha));
  glow.addColorStop(0.65, rgba(wash, 0.18 * alpha));
  glow.addColorStop(1, rgba(wash, 0));
  cx.fillStyle = glow;
  cx.beginPath();
  cx.arc(0, 2, 22, 0, TAU);
  cx.fill();

  // Translucent jellyfish bell dome
  cx.beginPath();
  cx.moveTo(-12, 2);
  cx.bezierCurveTo(-13, -12, -5, -16, 0, -16);
  cx.bezierCurveTo(5, -16, 13, -12, 12, 2);
  cx.quadraticCurveTo(6, 5, 0, 4.2);
  cx.quadraticCurveTo(-6, 5, -12, 2);
  cx.closePath();
  cx.fillStyle = rgba(wash, 0.62 * alpha);
  cx.fill();
  cx.strokeStyle = rgba(ink, 0.82 * alpha);
  cx.lineWidth = 1.1;
  cx.stroke();

  // Inner crown core
  cx.beginPath();
  cx.arc(0, -6.5, 4.2, Math.PI, TAU);
  cx.fillStyle = rgba(ink, 0.26 * alpha);
  cx.fill();

  // Trailing oral arms and fine tentacles
  const strands: ReadonlyArray<[number, number, number, number]> = [
    [-8, 3, -11, 20],
    [-4.5, 4, -5.5, 24],
    [-1.5, 4.2, -0.5, 27],
    [1.8, 4.2, 3.2, 25],
    [5.2, 4, 7.2, 22],
    [8.4, 3, 10.8, 19],
  ];
  cx.lineCap = "round";
  for (let i = 0; i < strands.length; i++) {
    const [sx, sy, ex, ey] = strands[i]!;
    const sway = i % 2 === 0 ? -2.4 : 2.4;
    cx.beginPath();
    cx.moveTo(sx, sy);
    cx.quadraticCurveTo((sx + ex) * 0.5 + sway, (sy + ey) * 0.5, ex, ey);
    cx.strokeStyle = rgba(ink, (i === 2 || i === 3 ? 0.68 : 0.46) * alpha);
    cx.lineWidth = i === 2 || i === 3 ? 1.15 : 0.75;
    cx.stroke();
  }

  cx.restore();
}

function drawJellyThumb(
  cx: CanvasRenderingContext2D,
  w: number,
  h: number,
  palette: ShaderPaletteRgb,
  dark: boolean,
) {
  // Only paper syncs with the active theme; cobalt ink/wash stays true to Medusa.
  cx.fillStyle = rgba(palette.paper, 1);
  cx.fillRect(0, 0, w, h);

  const ink = dark ? JELLY_DARK_INK : JELLY_LIGHT_INK;
  const wash = dark ? JELLY_DARK_WASH : JELLY_LIGHT_WASH;

  // Faint scattered digit-sheet micro dots in open water
  cx.fillStyle = rgba(ink, dark ? 0.16 : 0.13);
  const dotStep = 8;
  for (let y = 5; y < h - 3; y += dotStep) {
    for (let x = 6; x < w - 4; x += dotStep) {
      const hVal = Math.sin(x * 12.9898 + y * 78.233) * 43758.5453;
      if (hVal - Math.floor(hVal) > 0.76) {
        cx.fillRect(x, y, 1.1, 1.6);
      }
    }
  }

  const baseScale = Math.min(w / 108, h / 56);
  // Distant smaller jellyfish (lower-left)
  drawJellySilhouette(cx, w * 0.28, h * 0.62, 0.54 * baseScale, 0.22, ink, wash, 0.72);
  // Foreground jellyfish (upper-right)
  drawJellySilhouette(cx, w * 0.7, h * 0.42, 0.96 * baseScale, -0.18, ink, wash, 1);
}

/**
 * Zero-shader `<Canvas>` miniature preview for any built-in live wallpaper preset.
 * Reactively mirrors the active palette, accent color, and light/dark appearance.
 */
export function WallpaperPresetPreview(props: { preset: WallpaperPreset }) {
  return (
    <Canvas
      class="h-full w-full"
      accessibilityElementsHidden
      draw={(cx, { width, height }) => {
        if (width <= 0 || height <= 0) return;
        const dark = colorScheme() === "dark";
        const palette = resolveShaderPaletteRgb(themePreset(), accentColor(), dark);
        switch (props.preset) {
          case "aurora":
            drawAuroraThumb(cx, width, height, palette, dark);
            return;
          case "pixel":
            drawPixelThumb(cx, width, height, palette, dark);
            return;
          case "ascii":
            drawAsciiThumb(cx, width, height, palette, dark);
            return;
          case "jelly":
            drawJellyThumb(cx, width, height, palette, dark);
            return;
        }
      }}
    />
  );
}
