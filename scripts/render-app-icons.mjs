#!/usr/bin/env node
// Deterministically renders pipi's 10 selectable App Icons from `scripts/logo.mjs`:
//
//   node scripts/render-app-icons.mjs
//   node scripts/render-app-icons.mjs --preview /tmp/pipi-app-icons-preview.png
//
// Outputs:
// - `assets/app-icons/<id>.png`       256×256 UI & Windows taskbar squircle icon
// - `assets/app-icons/<id>-dock.png`  512×512 macOS Dock icon (Apple HIG ~82.4% squircle + soft shadow)
//
// Zero external dependencies (Node built-in `node:zlib` only).

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import { logo, LOGO_GRID } from "./logo.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, "assets", "app-icons");

/** @typedef {{
 *   id: string;
 *   top: string;
 *   bottom: string;
 *   glow: string;
 *   glowAlpha: number;
 *   rimTop: string;
 *   rimTopAlpha: number;
 *   rimBottom: string;
 *   rimBottomAlpha: number;
 *   edgeStroke: string;
 *   edgeStrokeAlpha: number;
 *   catInk: string;
 *   catFace: string;
 *   catShadowAlpha: number;
 *   brushed?: boolean;
 * }} AppIconSpec */

/** @type {readonly AppIconSpec[]} */
export const APP_ICON_SPECS = [
  {
    id: "classic",
    top: "#FFFFFF",
    bottom: "#F1ECE2",
    glow: "#FFFFFF",
    glowAlpha: 0.42,
    rimTop: "#FFFFFF",
    rimTopAlpha: 0.72,
    rimBottom: "#A09585",
    rimBottomAlpha: 0.14,
    edgeStroke: "#262321",
    edgeStrokeAlpha: 0.11,
    catInk: "#262321",
    catFace: "#FFFEF9",
    catShadowAlpha: 0.04,
  },
  {
    id: "obsidian",
    top: "#2D2F36",
    bottom: "#111216",
    glow: "#585E6E",
    glowAlpha: 0.24,
    rimTop: "#FFFFFF",
    rimTopAlpha: 0.24,
    rimBottom: "#FFFFFF",
    rimBottomAlpha: 0.07,
    edgeStroke: "#FFFFFF",
    edgeStrokeAlpha: 0.12,
    catInk: "#F6F2E8",
    catFace: "#1B1C22",
    catShadowAlpha: 0.24,
  },
  {
    id: "cobalt",
    top: "#3375FA",
    bottom: "#173FB3",
    glow: "#82B2FF",
    glowAlpha: 0.34,
    rimTop: "#FFFFFF",
    rimTopAlpha: 0.30,
    rimBottom: "#8CB5FF",
    rimBottomAlpha: 0.08,
    edgeStroke: "#0B1F63",
    edgeStrokeAlpha: 0.16,
    catInk: "#F7FAFF",
    catFace: "#1A44B8",
    catShadowAlpha: 0.18,
  },
  {
    id: "emerald",
    top: "#218B68",
    bottom: "#0D4E3B",
    glow: "#6FE0B8",
    glowAlpha: 0.26,
    rimTop: "#FFFFFF",
    rimTopAlpha: 0.26,
    rimBottom: "#7BE0BD",
    rimBottomAlpha: 0.08,
    edgeStroke: "#06291F",
    edgeStrokeAlpha: 0.16,
    catInk: "#EFFBF4",
    catFace: "#105440",
    catShadowAlpha: 0.18,
  },
  {
    id: "violet",
    top: "#6D4CE0",
    bottom: "#38208F",
    glow: "#B49BFF",
    glowAlpha: 0.30,
    rimTop: "#FFFFFF",
    rimTopAlpha: 0.28,
    rimBottom: "#BEA8FF",
    rimBottomAlpha: 0.08,
    edgeStroke: "#1C0E52",
    edgeStrokeAlpha: 0.16,
    catInk: "#F7F3FF",
    catFace: "#3D2499",
    catShadowAlpha: 0.18,
  },
  {
    id: "terracotta",
    top: "#E66D45",
    bottom: "#AD3F21",
    glow: "#FFB494",
    glowAlpha: 0.30,
    rimTop: "#FFFFFF",
    rimTopAlpha: 0.28,
    rimBottom: "#FFC1A8",
    rimBottomAlpha: 0.08,
    edgeStroke: "#5E1E0D",
    edgeStrokeAlpha: 0.14,
    catInk: "#FFF8F2",
    catFace: "#A93D20",
    catShadowAlpha: 0.16,
  },
  {
    id: "crimson",
    top: "#D43652",
    bottom: "#8A172C",
    glow: "#FF8DA2",
    glowAlpha: 0.28,
    rimTop: "#FFFFFF",
    rimTopAlpha: 0.28,
    rimBottom: "#FF9EB0",
    rimBottomAlpha: 0.08,
    edgeStroke: "#4E0A17",
    edgeStrokeAlpha: 0.16,
    catInk: "#FFF3F5",
    catFace: "#88182D",
    catShadowAlpha: 0.18,
  },
  {
    id: "amber",
    top: "#F9CB5C",
    bottom: "#DD931F",
    glow: "#FFF0B3",
    glowAlpha: 0.44,
    rimTop: "#FFFFFF",
    rimTopAlpha: 0.48,
    rimBottom: "#7D4908",
    rimBottomAlpha: 0.14,
    edgeStroke: "#7A4908",
    edgeStrokeAlpha: 0.14,
    catInk: "#2B1B0E",
    catFace: "#FFF9EA",
    catShadowAlpha: 0.06,
  },
  {
    id: "matcha",
    top: "#CEE5B8",
    bottom: "#95BC77",
    glow: "#F2FFE3",
    glowAlpha: 0.42,
    rimTop: "#FFFFFF",
    rimTopAlpha: 0.52,
    rimBottom: "#355124",
    rimBottomAlpha: 0.14,
    edgeStroke: "#243D1D",
    edgeStrokeAlpha: 0.12,
    catInk: "#1B2E22",
    catFace: "#F7FCF2",
    catShadowAlpha: 0.05,
  },
  {
    id: "silver",
    top: "#ECEFF5",
    bottom: "#B6BFCB",
    glow: "#FFFFFF",
    glowAlpha: 0.50,
    rimTop: "#FFFFFF",
    rimTopAlpha: 0.68,
    rimBottom: "#4D5566",
    rimBottomAlpha: 0.14,
    edgeStroke: "#323846",
    edgeStrokeAlpha: 0.12,
    catInk: "#22262E",
    catFace: "#FAFBFD",
    catShadowAlpha: 0.06,
    brushed: true,
  },
];

// ── Math & SDF helpers ──────────────────────────────────────────────────────

const hex = (color) => [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16) / 255);
const mix = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const cover = (d) => clamp01(0.5 - d);

function flatten(d, steps = 20) {
  const lines = [];
  let pts = null;
  let at = [0, 0];
  for (const [op, ...n] of d) {
    if (op === "M") {
      pts = [[n[0], n[1]]];
      lines.push({ pts, closed: false });
      at = [n[0], n[1]];
    } else if (op === "L") {
      pts.push([n[0], n[1]]);
      at = [n[0], n[1]];
    } else if (op === "Q") {
      const [x0, y0] = at;
      for (let i = 1; i <= steps; i++) {
        const t = i / steps;
        const u = 1 - t;
        pts.push([
          u * u * x0 + 2 * u * t * n[0] + t * t * n[2],
          u * u * y0 + 2 * u * t * n[1] + t * t * n[3],
        ]);
      }
      at = [n[2], n[3]];
    } else if (op === "C") {
      const [x0, y0] = at;
      for (let i = 1; i <= steps; i++) {
        const t = i / steps;
        const u = 1 - t;
        pts.push([
          u ** 3 * x0 + 3 * u * u * t * n[0] + 3 * u * t * t * n[2] + t ** 3 * n[4],
          u ** 3 * y0 + 3 * u * u * t * n[1] + 3 * u * t * t * n[3] + t ** 3 * n[5],
        ]);
      }
      at = [n[4], n[5]];
    } else {
      lines[lines.length - 1].closed = true;
      pts.push(pts[0]);
    }
  }
  return lines;
}

function dSegmentSq(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const l = dx * dx + dy * dy;
  let t = l ? ((px - ax) * dx + (py - ay) * dy) / l : 0;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const rx = px - ax - dx * t;
  const ry = py - ay - dy * t;
  return rx * rx + ry * ry;
}

function preparePath(shape) {
  const lines = flatten(shape.d);
  const segs = [];
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const { pts } of lines) {
    for (let i = 0; i < pts.length; i++) {
      const [x, y] = pts[i];
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (i > 0) segs.push([pts[i - 1][0], pts[i - 1][1], x, y]);
    }
  }
  const pad = (shape.width ?? 2) / 2 + 4;
  const edge = (x, y) => {
    let m = Infinity;
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i];
      const d = dSegmentSq(x, y, s[0], s[1], s[2], s[3]);
      if (d < m) m = d;
    }
    return Math.sqrt(m);
  };
  const inside = (x, y) => {
    let w = 0;
    for (const { pts, closed } of lines) {
      if (!closed) continue;
      for (let i = 0; i + 1 < pts.length; i++) {
        const [ax, ay] = pts[i];
        const [bx, by] = pts[i + 1];
        if ((ay <= y) !== (by <= y) && x < ax + ((y - ay) * (bx - ax)) / (by - ay)) w ^= 1;
      }
    }
    return w === 1;
  };
  return {
    fill: shape.fill ? (x, y) => (inside(x, y) ? -1 : 1) * edge(x, y) : null,
    stroke: shape.stroke ? (x, y) => edge(x, y) - (shape.width ?? 2) / 2 : null,
    minX: minX - pad,
    maxX: maxX + pad,
    minY: minY - pad,
    maxY: maxY + pad,
  };
}

const preparedLogo = logo.map(preparePath);

/**
 * Precomputes exact SDF coverage layers for the ink-ear cat at a given canvas
 * layout so all 10 colorways share the identical mathematically crisp mark.
 */
function buildCatMasks(size, ox, oy, side) {
  const scale = side / LOGO_GRID;
  const outer = new Float32Array(size * size);
  const face = new Float32Array(size * size);
  const features = new Float32Array(size * size);
  const shadow = new Float32Array(size * size);

  const outerShape = preparedLogo[0];
  const faceShape = preparedLogo[1];
  const featureShapes = preparedLogo.slice(2);

  const shadowDy = side * 0.022;
  const shadowBlur = Math.max(1.5, side * 0.028);

  const yStart = Math.max(0, Math.floor(oy - shadowBlur * 2));
  const yEnd = Math.min(size, Math.ceil(oy + side + shadowBlur * 3));
  const xStart = Math.max(0, Math.floor(ox - shadowBlur * 2));
  const xEnd = Math.min(size, Math.ceil(ox + side + shadowBlur * 2));

  for (let y = yStart; y < yEnd; y++) {
    const gy = (y + 0.5 - oy) / scale;
    const sgy = (y + 0.5 - (oy + shadowDy)) / scale;
    for (let x = xStart; x < xEnd; x++) {
      const gx = (x + 0.5 - ox) / scale;
      const i = y * size + x;

      if (gx >= outerShape.minX && gx <= outerShape.maxX && gy >= outerShape.minY && gy <= outerShape.maxY) {
        const dOuter = outerShape.fill(gx, gy) * scale;
        const cOuter = cover(dOuter);
        if (cOuter > 0) outer[i] = cOuter;
      }

      if (gx >= outerShape.minX - 6 && gx <= outerShape.maxX + 6 && sgy >= outerShape.minY - 6 && sgy <= outerShape.maxY + 6) {
        const dShadow = outerShape.fill(gx, sgy) * scale;
        if (dShadow < shadowBlur * 2.5) {
          const t = dShadow <= 0 ? 1 : Math.exp(-((dShadow / shadowBlur) ** 2) * 1.6);
          if (t > 0.004) shadow[i] = t;
        }
      }

      if (gx >= faceShape.minX && gx <= faceShape.maxX && gy >= faceShape.minY && gy <= faceShape.maxY) {
        const cFace = cover(faceShape.fill(gx, gy) * scale);
        if (cFace > 0) face[i] = cFace;
      }

      let feat = 0;
      for (let k = 0; k < featureShapes.length; k++) {
        const s = featureShapes[k];
        if (gx < s.minX || gx > s.maxX || gy < s.minY || gy > s.maxY) continue;
        if (s.fill) {
          const a = cover(s.fill(gx, gy) * scale);
          if (a > 0) feat = feat + a * (1 - feat);
        }
        if (s.stroke) {
          const a = cover(s.stroke(gx, gy) * scale);
          if (a > 0) feat = feat + a * (1 - feat);
        }
      }
      if (feat > 0) features[i] = feat;
    }
  }

  return { outer, face, features, shadow };
}

function createCanvas(width, height = width) {
  const px = new Float64Array(width * height * 4);
  return {
    width,
    height,
    px,
    over(i, color, a) {
      if (a <= 0) return;
      const o = i * 4;
      const ba = px[o + 3];
      const oa = a + ba * (1 - a);
      if (oa <= 0) return;
      const inv = 1 / oa;
      const keep = ba * (1 - a);
      px[o] = (color[0] * a + px[o] * keep) * inv;
      px[o + 1] = (color[1] * a + px[o + 1] * keep) * inv;
      px[o + 2] = (color[2] * a + px[o + 2] * keep) * inv;
      px[o + 3] = oa;
    },
  };
}

function encodePng({ width, height, px }) {
  const stride = width * 4 + 1;
  const raw = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const rowOut = y * stride + 1;
    const rowIn = y * width * 4;
    for (let x = 0; x < width * 4; x++) {
      const v = px[rowIn + x];
      raw[rowOut + x] = v <= 0 ? 0 : v >= 1 ? 255 : Math.round(v * 255);
    }
  }
  const chunk = (type, data) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, "latin1");
    const tail = Buffer.alloc(4);
    tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
    return Buffer.concat([head, data, tail]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/**
 * Signed distance (in pixels) to a continuous macOS squircle (superellipse n=5)
 * centered at `(cx, cy)` with half-width `half`.
 */
function squircleDist(px, py, cx, cy, half) {
  const nx = Math.abs(px - cx) / half;
  const ny = Math.abs(py - cy) / half;
  const k = (nx ** 5 + ny ** 5) ** 0.2;
  return (k - 1) * half * 0.92;
}

/**
 * Renders one icon variant.
 * - `dock: false` → 256×256 UI & Windows taskbar squircle filling the canvas cleanly.
 * - `dock: true`  → 512×512 macOS Dock icon with Apple HIG ~82.4% squircle + soft drop shadow.
 */
function renderIcon(spec, { size, dock, masks }) {
  const target = createCanvas(size);
  const top = hex(spec.top);
  const bottom = hex(spec.bottom);
  const glow = hex(spec.glow);
  const rimTop = hex(spec.rimTop);
  const rimBottom = hex(spec.rimBottom);
  const edgeStroke = hex(spec.edgeStroke);
  const catInk = hex(spec.catInk);
  const catFace = hex(spec.catFace);

  const tileSide = dock ? size * 0.824 : size - 2;
  const half = tileSide / 2;
  const cx = size / 2;
  const cy = dock ? size * 0.494 : size / 2;

  const rimWidth = Math.max(1.25, tileSide * 0.0115);
  const edgeWidth = Math.max(1.0, tileSide * 0.0065);
  const dropOffsetY = size * 0.022;
  const dropBlur = size * 0.036;
  const ambientBlur = size * 0.014;
  const shadowRgb = [0.04, 0.05, 0.08];

  for (let y = 0; y < size; y++) {
    const py = y + 0.5;
    const nyTile = clamp01((py - (cy - half)) / tileSide);
    const baseRow = mix(top, bottom, nyTile ** 1.06);

    for (let x = 0; x < size; x++) {
      const px = x + 0.5;
      const i = y * size + x;
      const d = squircleDist(px, py, cx, cy, half);

      // macOS Dock drop shadow (grounded soft key shadow + subtle ambient contact shadow)
      if (dock && d > -2) {
        const dDrop = squircleDist(px, py, cx, cy + dropOffsetY, half * 0.992);
        if (dDrop > -dropBlur && dDrop < dropBlur * 2.8) {
          const s = dDrop <= 0 ? 1 : Math.exp(-((dDrop / dropBlur) ** 2) * 1.75);
          if (s > 0.002) target.over(i, shadowRgb, 0.24 * s);
        }
        const dAmb = squircleDist(px, py, cx, cy + size * 0.006, half * 0.998);
        if (dAmb > -ambientBlur && dAmb < ambientBlur * 2.4) {
          const sa = dAmb <= 0 ? 1 : Math.exp(-((dAmb / ambientBlur) ** 2) * 2.0);
          if (sa > 0.002) target.over(i, shadowRgb, 0.14 * sa);
        }
      }

      const tileAlpha = cover(d);
      if (tileAlpha <= 0) continue;

      let c = baseRow;

      // Subtle top-center studio sheen for depth
      const gx = (px - cx) / (tileSide * 0.68);
      const gy = (py - (cy - half * 0.62)) / (tileSide * 0.58);
      const g = Math.exp(-(gx * gx + gy * gy) * 1.45);
      if (g > 0.005) c = mix(c, glow, spec.glowAlpha * g);

      // Subtle brushed metallic horizontal micro-sheen on Silver
      if (spec.brushed) {
        const diag = Math.sin(((px - cx) * 0.35 + (py - cy) * 0.95) / (tileSide * 0.18));
        const sheen = 0.025 * diag;
        c = [clamp01(c[0] + sheen), clamp01(c[1] + sheen), clamp01(c[2] + sheen * 1.05)];
      }

      // Subtle vignette near bottom corners for tactile curvature
      const vx = (px - cx) / half;
      const vy = (py - (cy - half * 0.1)) / half;
      const v = clamp01((vx * vx + vy * vy - 0.55) * 0.55);
      if (v > 0) c = mix(c, [c[0] * 0.88, c[1] * 0.88, c[2] * 0.90], v * 0.24);

      target.over(i, c, tileAlpha);

      // Crisp inner bevel highlight (top edge brighter, bottom subtle grounding)
      if (d < 0 && d > -rimWidth * 2.4) {
        const innerBand = cover(-d - rimWidth) * (1 - cover(-d));
        if (innerBand > 0) {
          const topWeight = clamp01(1 - nyTile * 1.55);
          const bottomWeight = clamp01((nyTile - 0.55) * 2.2);
          if (topWeight > 0) target.over(i, rimTop, tileAlpha * innerBand * spec.rimTopAlpha * topWeight);
          if (bottomWeight > 0) target.over(i, rimBottom, tileAlpha * innerBand * spec.rimBottomAlpha * bottomWeight);
        }
      }

      // Delicate hairline outer contour inside the squircle so light icons read on light Dock and dark icons read on dark Dock
      if (d < 0.5 && d > -edgeWidth * 2.0) {
        const edgeBand = cover(Math.abs(d + edgeWidth * 0.55) - edgeWidth * 0.55);
        if (edgeBand > 0) target.over(i, edgeStroke, tileAlpha * edgeBand * spec.edgeStrokeAlpha);
      }

      // Cat mark: soft grounding shadow → outer silhouette + ink ear → inner face → eyes/nose/mouth/whiskers
      const cs = masks.shadow[i];
      if (cs > 0) target.over(i, [0.04, 0.03, 0.05], tileAlpha * cs * spec.catShadowAlpha);

      const co = masks.outer[i];
      if (co > 0) target.over(i, catInk, tileAlpha * co);

      const cf = masks.face[i];
      if (cf > 0) target.over(i, catFace, tileAlpha * cf);

      const cfeat = masks.features[i];
      if (cfeat > 0) target.over(i, catInk, tileAlpha * cfeat);
    }
  }

  return target;
}

/** Composes a visual verification proof sheet showing all 10 icons on light & dark surfaces. */
function renderPreviewSheet(uiCanvases, dockCanvases) {
  const cols = 5;
  const rows = 2;
  const uiSize = 112;
  const gap = 22;
  const pad = 28;
  const panelW = pad * 2 + cols * uiSize + (cols - 1) * gap;
  const panelH = pad * 2 + rows * uiSize + (rows - 1) * gap;
  const dockSize = 96;
  const dockBandH = dockSize + 44;
  const W = panelW * 2;
  const H = panelH + dockBandH * 2;
  const sheet = createCanvas(W, H);

  const lightBg = hex("#F5F6F8");
  const darkBg = hex("#18191D");
  const lightDockBg = hex("#DCE3EE");
  const darkDockBg = hex("#0F1117");

  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      let bg;
      if (y < panelH) bg = x < panelW ? lightBg : darkBg;
      else if (y < panelH + dockBandH) bg = lightDockBg;
      else bg = darkDockBg;
      sheet.over(y * W + x, bg, 1);
    }
  }

  const blitDownsampled = (src, dx, dy, dstSize) => {
    const step = src.width / dstSize;
    for (let y = 0; y < dstSize; y++) {
      for (let x = 0; x < dstSize; x++) {
        // 2×2 box filter
        let r = 0, g = 0, b = 0, a = 0;
        for (let sy = 0; sy < 2; sy++) {
          for (let sx = 0; sx < 2; sx++) {
            const ix = Math.min(src.width - 1, Math.floor((x + (sx + 0.5) / 2) * step));
            const iy = Math.min(src.height - 1, Math.floor((y + (sy + 0.5) / 2) * step));
            const o = (iy * src.width + ix) * 4;
            const pa = src.px[o + 3];
            r += src.px[o] * pa;
            g += src.px[o + 1] * pa;
            b += src.px[o + 2] * pa;
            a += pa;
          }
        }
        a /= 4;
        if (a > 0.001) sheet.over((dy + y) * W + (dx + x), [r / (4 * a), g / (4 * a), b / (4 * a)], a);
      }
    }
  };

  // Top-left: 2x5 UI icons on light surface; Top-right: 2x5 UI icons on dark surface
  uiCanvases.forEach((c, idx) => {
    const col = idx % cols;
    const row = Math.floor(idx / cols);
    const x0 = pad + col * (uiSize + gap);
    const y0 = pad + row * (uiSize + gap);
    blitDownsampled(c, x0, y0, uiSize);
    blitDownsampled(c, panelW + x0, y0, uiSize);
  });

  // Bottom two bands: all 10 macOS Dock icons in a row on light and dark Docks
  const dockGap = 18;
  const totalDockW = dockCanvases.length * dockSize + (dockCanvases.length - 1) * dockGap;
  const dockStartX = Math.floor((W - totalDockW) / 2);
  dockCanvases.forEach((c, idx) => {
    const x = dockStartX + idx * (dockSize + dockGap);
    blitDownsampled(c, x, panelH + 22, dockSize);
    blitDownsampled(c, x, panelH + dockBandH + 22, dockSize);
  });

  return sheet;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const previewIdx = process.argv.indexOf("--preview");
  const previewPath = previewIdx >= 0 ? process.argv[previewIdx + 1] : undefined;

  mkdirSync(outDir, { recursive: true });

  const uiSize = 256;
  const uiLogoSide = Math.round(uiSize * 0.855);
  const uiOx = (uiSize - uiLogoSide) / 2 + uiSize * 0.014;
  const uiOy = (uiSize - uiLogoSide) / 2 + uiSize * 0.008;
  const uiMasks = buildCatMasks(uiSize, uiOx, uiOy, uiLogoSide);

  const dockSize = 512;
  const dockTileSide = dockSize * 0.824;
  const dockLogoSide = Math.round(dockTileSide * 0.855);
  const dockCy = dockSize * 0.494;
  const dockOx = (dockSize - dockLogoSide) / 2 + dockTileSide * 0.014;
  const dockOy = dockCy - dockLogoSide / 2 + dockTileSide * 0.008;
  const dockMasks = buildCatMasks(dockSize, dockOx, dockOy, dockLogoSide);

  const uiCanvases = [];
  const dockCanvases = [];

  for (const spec of APP_ICON_SPECS) {
    const uiCanvas = renderIcon(spec, { size: uiSize, dock: false, masks: uiMasks });
    const dockCanvas = renderIcon(spec, { size: dockSize, dock: true, masks: dockMasks });
    writeFileSync(join(outDir, `${spec.id}.png`), encodePng(uiCanvas));
    writeFileSync(join(outDir, `${spec.id}-dock.png`), encodePng(dockCanvas));
    uiCanvases.push(uiCanvas);
    dockCanvases.push(dockCanvas);
  }

  if (previewPath) {
    mkdirSync(dirname(previewPath), { recursive: true });
    writeFileSync(previewPath, encodePng(renderPreviewSheet(uiCanvases, dockCanvases)));
    console.log(`preview written: ${previewPath}`);
  }

  console.log(`app icons written: ${APP_ICON_SPECS.length} variants (ui + dock) in assets/app-icons/`);
}
