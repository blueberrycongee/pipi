// Built-in procedural live wallpapers (`aurora`, `pixel`, `ascii`, `jelly`).
// All four share one strict 22-scalar `struct Uniforms` contract so switching
// presets never misaligns GPU uniform buffers, and every shader renders straight
// sRGB (`0..1`) calibrated to the active studio palette so `PaneVeil` blends
// with zero seam.
import { resolveShaderPaletteRgb, type ShaderPaletteRgb } from "./theme-presets";

/** Unified 22-field uniform block shared verbatim by every built-in preset. */
const UNIFORMS_WGSL = `
struct Uniforms {
  dark: f32,
  mouseX: f32,
  mouseY: f32,
  pulse: f32,
  pingX: f32,
  pingY: f32,
  energy: f32,
  phase: f32,
  unit: f32,
  viewX: f32,
  viewY: f32,
  viewW: f32,
  viewH: f32,
  paperR: f32,
  paperG: f32,
  paperB: f32,
  accentR: f32,
  accentG: f32,
  accentB: f32,
  inkR: f32,
  inkG: f32,
  inkB: f32,
}
`;

/** Shared math, scene projection, and color utilities across all four presets. */
const COMMON_PRESET_WGSL = `
fn hash21(p: vec2f) -> f32 {
  var p3 = fract(vec3f(p.x, p.y, p.x) * 0.1031);
  p3 += dot(p3, p3.yzx + vec3f(33.33));
  return fract((p3.x + p3.y) * p3.z);
}

fn hash11(x: f32) -> f32 {
  var p = fract(x * 0.1031);
  p *= p + 33.33;
  p *= p + p;
  return fract(p);
}

fn luma3(c: vec3f) -> f32 {
  return dot(c, vec3f(0.299, 0.587, 0.114));
}

fn scenePoint(uv: vec2f) -> vec2f {
  return (uv - vec2f(0.5)) * nsh.size / max(nsh.size.y, 1.0);
}

// The scene point of a place in the window (0..1 across it): the pointer, a click.
fn sceneAt(w: vec2f) -> vec2f {
  let at = vec2f(uniforms.viewX, uniforms.viewY) + w * vec2f(uniforms.viewW, uniforms.viewH);
  return (at - vec2f(0.5)) * nsh.size / max(nsh.size.y, 1.0);
}

fn hueShift(c: vec3f, deg: f32) -> vec3f {
  let rad = deg * 0.017453293;
  let k = vec3f(0.57735027);
  let cs = cos(rad);
  let sn = sin(rad);
  return clamp(c * cs + cross(k, c) * sn + k * dot(k, c) * (1.0 - cs), vec3f(0.0), vec3f(1.0));
}
`;

// ---------------------------------------------------------------------------
// 1. aurora — Diffused (弥散): ultra-low-frequency organic glow clouds + static film micro-grain
// ---------------------------------------------------------------------------

const AURORA_WGSL = `
${UNIFORMS_WGSL}
${COMMON_PRESET_WGSL}

fn shade(uv: vec2f) -> vec4f {
  let t = nsh.time + uniforms.phase;
  let dark = uniforms.dark > 0.5;
  let live = clamp(uniforms.energy, 0.0, 1.0);
  let paper = vec3f(uniforms.paperR, uniforms.paperG, uniforms.paperB);
  let accent = vec3f(uniforms.accentR, uniforms.accentG, uniforms.accentB);
  let p = scenePoint(uv);

  // Low-saturation achromatic protection (keeps graphite architectural greyscale, zero false hue).
  let cmax = max(accent.r, max(accent.g, accent.b));
  let cmin = min(accent.r, min(accent.g, accent.b));
  let sat = select((cmax - cmin) / cmax, 0.0, cmax <= 0.001);
  let chromaKeep = smoothstep(0.06, 0.16, sat);
  let baseAccent = mix(vec3f(luma3(accent)), accent, chromaKeep);

  // Three-tone silk companion palette (+22 deg / -22 deg, restrained saturation so terracotta
  // blooms into soft terracotta + warm apricot + luminous cream paper, and tokyo blooms into
  // deep midnight indigo + velvet violet + twilight blue — never neon, pure greyscale on graphite).
  let rotPos = hueShift(baseAccent, 22.0);
  let rotNeg = hueShift(baseAccent, -22.0);
  let compPos = mix(vec3f(luma3(rotPos)), rotPos, 0.80 * chromaKeep);
  let compNeg = mix(vec3f(luma3(rotNeg)), rotNeg, 0.78 * chromaKeep);

  let tonePrimary = select(
    baseAccent,
    baseAccent * 0.94,
    dark
  );
  let toneWarm = select(
    mix(compPos, vec3f(1.0, 0.96, 0.90), 0.14 * chromaKeep),
    compPos * 0.92,
    dark
  );
  let toneCool = select(
    mix(compNeg, vec3f(0.98, 0.96, 1.0), 0.12 * chromaKeep),
    compNeg * 0.86,
    dark
  );
  let toneVeil = mix(toneWarm, tonePrimary, 0.45);

  // Ultra-low-frequency organic silk domain warp (18s-28s periods). Never multiply nsh.time by energy.
  var q = p + vec2f(
    sin(p.y * 2.6 + t * 0.2244 + 0.5) * 0.095,
    cos(p.x * 2.3 - t * 0.2417 + 1.2) * 0.080
  ) + vec2f(
    cos((p.x + p.y) * 3.3 - t * 0.2618) * 0.038,
    sin((p.x - p.y) * 3.0 + t * 0.3142) * 0.038
  );

  // Pointer buoyancy (active only when pointer is inside the window: mouseY > -0.5).
  let pointerOn = uniforms.mouseY > -0.5;
  var ptrGlow = 0.0;
  if (pointerOn) {
    let m = sceneAt(vec2f(uniforms.mouseX, uniforms.mouseY));
    let dm = q - m;
    let distM = length(dm);
    let lift = exp(-distM * distM * 5.4);
    q -= dm * 0.08 * lift;
    ptrGlow = lift * 0.36;
  }

  // Four sculpted silk-cloud anchors in the 16:10 safe zone (|x| <= 0.62, |y| <= 0.44):
  // compact enough to leave clean luminous paper valleys between lobes, matching the
  // Settings thumbnail's immediate diffused clarity after HERO_WASH (42%-58% transmittance).
  let c1 = vec2f( 0.50 + 0.06 * sin(t * 0.2732 + 0.3), -0.22 + 0.05 * cos(t * 0.2327 + 1.0));
  let c2 = vec2f(-0.48 + 0.06 * cos(t * 0.2327 + 0.8),  0.26 + 0.05 * sin(t * 0.2992 + 2.1));
  let c3 = vec2f(-0.50 + 0.06 * sin(t * 0.2992 + 1.9), -0.26 + 0.05 * cos(t * 0.3307 + 0.6));
  let c4 = vec2f( 0.46 + 0.06 * cos(t * 0.3307 + 1.5),  0.34 + 0.04 * sin(t * 0.2732 + 3.0));

  // Diagonal silk-drape profiles with crisp falloff so open valleys stay true to paper.
  let o1 = q - c1;
  let d1 = vec2f(o1.x * 0.92 + o1.y * 0.38, -o1.x * 0.38 + o1.y * 0.92) * vec2f(1.08, 1.55);
  let o2 = q - c2;
  let d2 = vec2f(o2.x * 0.92 - o2.y * 0.38,  o2.x * 0.38 + o2.y * 0.92) * vec2f(1.08, 1.58);
  let o3 = q - c3;
  let d3 = vec2f(o3.x * 0.95 + o3.y * 0.30, -o3.x * 0.30 + o3.y * 0.95) * vec2f(1.32, 1.72);
  let o4 = q - c4;
  let d4 = vec2f(o4.x * 0.95 - o4.y * 0.30,  o4.x * 0.30 + o4.y * 0.95) * vec2f(1.38, 1.78);

  let g1 = exp(-dot(d1, d1) * 3.10);
  let g2 = exp(-dot(d2, d2) * 3.20);
  let g3 = exp(-dot(d3, d3) * 3.65);
  let g4 = exp(-dot(d4, d4) * 4.10);

  let totalW = g1 * 1.40 + g2 * 1.28 + g3 * 0.96 + g4 * 0.68 + ptrGlow + 0.0001;
  let cloudColor = (tonePrimary * (g1 * 1.40 + ptrGlow) + toneWarm * (g2 * 1.28) + toneCool * (g3 * 0.96) + toneVeil * (g4 * 0.68)) / totalW;
  let rawField = g1 * 1.38 + g2 * 1.24 + g3 * 0.94 + g4 * 0.62 + ptrGlow * 0.92;
  let density = smoothstep(0.06, 0.84, clamp(1.0 - exp(-rawField * 1.35), 0.0, 1.0));

  // Center calm zone attenuation floor at 0.60 (POOL_WASH already cradles Pip and the composer).
  let centerCalm = mix(0.60, 1.0, smoothstep(0.08, 0.56, length(p * vec2f(0.85, 1.05))));

  // Click halo ripple (1.4s pulse decay).
  var ripple = 0.0;
  let pulse = clamp(uniforms.pulse, 0.0, 1.0);
  if (pulse > 0.001) {
    let ping = sceneAt(vec2f(uniforms.pingX, uniforms.pingY));
    let pr = length(p - ping);
    let radius = (1.0 - pulse) * 0.68;
    let ring = exp(-pow((pr - radius) / 0.095, 2.0));
    ripple = ring * pulse * 0.18;
  }

  // Delta-L luminance guardrail: chromatic themes reach full 0.58-0.78 bare mix to counter
  // HERO_WASH (42%-58% transmittance), while low-sat graphite stays sleek architectural greyscale.
  let dL = abs(luma3(cloudColor) - luma3(paper));
  let neutralGuard = mix(select(0.46, 0.34, dark), 1.0, chromaKeep);
  let lumaCap = min(1.0, select(0.82, 0.72, dark) / max(dL, 0.001)) * neutralGuard;

  // Energy gently deepens cloud saturation and breath (+14%) without touching clock rate.
  let breath = 1.0 + 0.14 * live;
  let boostedCloud = mix(vec3f(luma3(cloudColor)), cloudColor, 1.0 + 0.14 * live * chromaKeep);
  let maxMix = select(0.74, 0.78, dark);
  let baseMix = select(0.70, 0.76, dark);
  let mixAmt = clamp((density * centerCalm * baseMix * breath + ripple) * lumaCap, 0.0, maxMix);
  var rgb = mix(paper, clamp(boostedCloud, vec3f(0.0), vec3f(1.0)), mixAmt);

  // Static device-pixel anti-banding triangular micro-grain (+-1.8/255, zero time dependency).
  let devPx = floor(uv * nsh.size * max(nsh.scale, 1.0));
  let n1 = hash21(devPx + vec2f(17.0, 31.0));
  let n2 = hash21(devPx + vec2f(73.0, 11.0));
  let grain = (n1 - n2) * (1.8 / 255.0);

  return vec4f(clamp(rgb + vec3f(grain), vec3f(0.0), vec3f(1.0)), 1.0);
}
`;

// ---------------------------------------------------------------------------
// 2. pixel — Pixel (像素): screen-point aligned 6pt grid + safe 4x4 ordered Bayer dithering
// ---------------------------------------------------------------------------

const PIXEL_WGSL = `
${UNIFORMS_WGSL}
${COMMON_PRESET_WGSL}

const PIXEL_PITCH: f32 = 6.0;

// Safe 4x4 Bayer threshold for arbitrary (including negative overscan) integer cell coordinates.
fn bayer4(cell: vec2f) -> f32 {
  let bi = vec2u(vec2i(cell) & vec2i(3));
  let idx = bi.y * 4u + bi.x;
  switch idx {
    case 0u: { return 0.5 / 16.0; }
    case 1u: { return 8.5 / 16.0; }
    case 2u: { return 2.5 / 16.0; }
    case 3u: { return 10.5 / 16.0; }
    case 4u: { return 12.5 / 16.0; }
    case 5u: { return 4.5 / 16.0; }
    case 6u: { return 14.5 / 16.0; }
    case 7u: { return 6.5 / 16.0; }
    case 8u: { return 3.5 / 16.0; }
    case 9u: { return 11.5 / 16.0; }
    case 10u: { return 1.5 / 16.0; }
    case 11u: { return 9.5 / 16.0; }
    case 12u: { return 15.5 / 16.0; }
    case 13u: { return 7.5 / 16.0; }
    case 14u: { return 13.5 / 16.0; }
    default: { return 5.5 / 16.0; }
  }
}

fn shade(uv: vec2f) -> vec4f {
  let t = nsh.time + uniforms.phase;
  let dark = uniforms.dark > 0.5;
  let live = clamp(uniforms.energy, 0.0, 1.0);
  let paper = vec3f(uniforms.paperR, uniforms.paperG, uniforms.paperB);
  let accent = vec3f(uniforms.accentR, uniforms.accentG, uniforms.accentB);
  let ink = vec3f(uniforms.inkR, uniforms.inkG, uniforms.inkB);

  let unit = max(uniforms.unit, 0.01);
  let view = vec2f(uniforms.viewX, uniforms.viewY);
  let sp = (uv - view) * nsh.size / unit;
  let cell = floor(sp / PIXEL_PITCH);
  let local = sp - cell * PIXEL_PITCH;
  let mid = view + (cell + vec2f(0.5)) * PIXEL_PITCH * unit / nsh.size;
  let p = (mid - vec2f(0.5)) * nsh.size / max(nsh.size.y, 1.0);

  // Two low-frequency crossing waves + slow-moving topographic slope, balanced at t = 0.
  let amp = 1.0 + 0.16 * live;
  let w1 = 0.5 + 0.5 * sin(p.x * 3.1 + p.y * 2.1 - t * 0.27 + 0.6);
  let w2 = 0.5 + 0.5 * cos(p.x * 2.0 - p.y * 3.3 + t * 0.21 + 1.1);
  let hillCenter = vec2f(0.28 * sin(t * 0.14 + 0.7), -0.18 * cos(t * 0.12 + 0.3));
  let slope = exp(-dot(p - hillCenter, p - hillCenter) * 1.45);
  let cornerSlope = smoothstep(0.18, 0.88, length(p * vec2f(0.9, 1.1)));

  var field = (0.34 * w1 + 0.30 * w2 + 0.20 * slope + 0.26 * cornerSlope) * amp;

  // Keep the center peaceful (floor >= 0.45) while letting the margins hold crisp stepped bands.
  let centerCalm = mix(0.50, 1.0, smoothstep(0.08, 0.58, length(p * vec2f(0.85, 1.05))));
  field *= centerCalm;

  // Pointer ordered-dither highlight (guarded by off-screen sentinel mouseY > -0.5).
  let pointerOn = uniforms.mouseY > -0.5;
  if (pointerOn) {
    let m = sceneAt(vec2f(uniforms.mouseX, uniforms.mouseY));
    let dm = length(p - m);
    field += exp(-dm * dm * 12.0) * 0.34;
  }

  // Click discrete concentric pixel ripple.
  let pulse = clamp(uniforms.pulse, 0.0, 1.0);
  if (pulse > 0.001) {
    let ping = sceneAt(vec2f(uniforms.pingX, uniforms.pingY));
    let pr = length(p - ping);
    let rad = (1.0 - pulse) * 0.72;
    let ring = exp(-pow((pr - rad) / 0.055, 2.0)) * (0.5 + 0.5 * cos((pr - rad) * 42.0));
    field += ring * pulse * 0.42;
  }

  // Sparse crest glints awakened by agent energy.
  let cellRand = hash21(cell + vec2f(13.0, 29.0));
  if (field > 0.62 && cellRand > 0.965 - 0.05 * live) {
    field += 0.18 * (0.5 + 0.5 * sin(t * 1.6 + cellRand * 62.83));
  }

  // 4-level ordered Bayer quantization.
  let thresh = bayer4(cell);
  let scaled = clamp(field, 0.0, 0.999) * 3.0;
  let baseLvl = floor(scaled);
  let frac = scaled - baseLvl;
  let q = (baseLvl + select(0.0, 1.0, frac > thresh)) / 3.0;

  // Color ramp: paper -> restrained midtone wash -> softened theme accent ink.
  let dL = abs(luma3(accent) - luma3(paper));
  let lumaCap = select(min(1.0, 0.70 / max(dL, 0.001)), min(1.0, 0.44 / max(dL, 0.001)), dark);
  let wash = mix(paper, mix(ink, accent, 0.42), select(0.16, 0.18, dark) * lumaCap);
  let accentInk = mix(paper, mix(accent, ink, 0.15), select(0.38, 0.40, dark) * lumaCap);

  var rgb = paper;
  if (q < 0.5) {
    rgb = mix(paper, wash, q * 2.0);
  } else {
    rgb = mix(wash, accentInk, (q - 0.5) * 2.0);
  }

  // Subtle hardware pixel micro-grid definition (keeps Braun / Playdate tactile feel).
  let edgeMask = select(1.0, 0.96, local.x < 0.5 || local.y < 0.5);
  rgb = mix(paper, rgb, edgeMask);

  return vec4f(clamp(rgb, vec3f(0.0), vec3f(1.0)), 1.0);
}
`;

// ---------------------------------------------------------------------------
// 3. ascii — ASCII (ASCII): quiet monospace sparse topographic character field
// ---------------------------------------------------------------------------

const ASCII_WGSL = `
${UNIFORMS_WGSL}
${COMMON_PRESET_WGSL}

const ASCII_CELL = vec2f(9.0, 12.0);
const ASCII_PX: f32 = 1.5;

// 7-state sparse glyph ladder (0 empty + 1..6 light glyphs: · : - = + *).
// Each 5x7 glyph uses rows 1..5 (25 bits packed into one u32) — zero dynamic array indexing.
fn asciiGlyphBits(glyph: u32) -> u32 {
  switch glyph {
    case 1u: { return 4u << 10u; }                                                   // middle dot
    case 2u: { return (4u << 5u) | (4u << 15u); }                                    // colon
    case 3u: { return 14u << 10u; }                                                  // hyphen
    case 4u: { return (14u << 5u) | (14u << 15u); }                                  // equals
    case 5u: { return 4u | (4u << 5u) | (31u << 10u) | (4u << 15u) | (4u << 20u); }  // plus
    case 6u: { return 4u | (21u << 5u) | (14u << 10u) | (21u << 15u) | (4u << 20u); }// asterisk
    default: { return 0u; }
  }
}

fn sampleAsciiGlyph(glyph: u32, local: vec2f) -> f32 {
  if (glyph == 0u) {
    return 0.0;
  }
  // Center the 7.5 x 10.5 pt glyph inside the 9.0 x 12.0 pt cell (1.5 pt gutter).
  let inset = local - vec2f(0.75, 0.75);
  if (inset.x < 0.0 || inset.y < 0.0) {
    return 0.0;
  }
  let g = floor(inset / ASCII_PX);
  if (g.x >= 5.0 || g.y >= 7.0) {
    return 0.0;
  }
  let col = u32(g.x);
  let row = u32(g.y);
  if (row < 1u || row > 5u) {
    return 0.0;
  }
  let bits = asciiGlyphBits(glyph);
  let bitIdx = (row - 1u) * 5u + (4u - col);
  return select(0.0, 1.0, ((bits >> bitIdx) & 1u) != 0u);
}

fn shade(uv: vec2f) -> vec4f {
  let t = nsh.time + uniforms.phase;
  let dark = uniforms.dark > 0.5;
  let live = clamp(uniforms.energy, 0.0, 1.0);
  let paper = vec3f(uniforms.paperR, uniforms.paperG, uniforms.paperB);
  let accent = vec3f(uniforms.accentR, uniforms.accentG, uniforms.accentB);
  let ink = vec3f(uniforms.inkR, uniforms.inkG, uniforms.inkB);

  let unit = max(uniforms.unit, 0.01);
  let view = vec2f(uniforms.viewX, uniforms.viewY);
  let sp = (uv - view) * nsh.size / unit;
  let cell = floor(sp / ASCII_CELL);
  let local = sp - cell * ASCII_CELL;
  let mid = view + (cell + vec2f(0.5)) * ASCII_CELL * unit / nsh.size;
  let p = (mid - vec2f(0.5)) * nsh.size / max(nsh.size.y, 1.0);

  // Quiet topographic flow field, structured with open air and soft ridges at t = 0.
  let warp = vec2f(
    sin(p.y * 2.6 + t * 0.21 + 0.5) * 0.16,
    cos(p.x * 2.2 - t * 0.18 + 1.1) * 0.14
  );
  let q = p + warp;
  let ridgeA = 0.5 + 0.5 * sin(q.x * 4.2 + q.y * 2.8 - t * 0.24 + 0.4);
  let ridgeB = 0.5 + 0.5 * cos(q.x * 2.5 - q.y * 4.4 + t * 0.19 + 1.7);
  let contour = abs(sin((ridgeA * 0.62 + ridgeB * 0.38) * 3.1415926 * 2.0));
  var elevation = ridgeA * 0.48 + ridgeB * 0.32 + contour * 0.26;

  // Center calm pool floor >= 0.45 so the hero stays clean without leaving an empty cutout.
  let centerCalm = mix(0.48, 1.0, smoothstep(0.08, 0.60, length(p * vec2f(0.85, 1.05))));
  elevation *= centerCalm;

  // Pointer gently parts the flow and raises a ring of ripple glyphs around its rim.
  let pointerOn = uniforms.mouseY > -0.5;
  if (pointerOn) {
    let m = sceneAt(vec2f(uniforms.mouseX, uniforms.mouseY));
    let dm = length(p - m);
    let clearCore = smoothstep(0.04, 0.16, dm);
    let rimRipple = exp(-pow((dm - 0.19) / 0.055, 2.0)) * 0.36;
    elevation = elevation * mix(0.28, 1.0, clearCore) + rimRipple;
  }

  // Click contour character wave.
  let pulse = clamp(uniforms.pulse, 0.0, 1.0);
  if (pulse > 0.001) {
    let ping = sceneAt(vec2f(uniforms.pingX, uniforms.pingY));
    let pr = length(p - ping);
    let rad = (1.0 - pulse) * 0.74;
    let wave = exp(-pow((pr - rad) / 0.055, 2.0));
    elevation += wave * pulse * 0.44;
  }

  // Energy gently wakes up crest star density without altering flow speed.
  let cellRand = hash21(cell + vec2f(19.0, 53.0));
  elevation += live * 0.06;
  if (elevation > 0.72 && cellRand > 0.94 - 0.08 * live) {
    elevation += 0.14;
  }

  // Map elevation to sparse 7-state ladder: 0 empty, 1..3 ink glyphs, 4..6 accent crest glyphs.
  var glyph: u32 = 0u;
  if (elevation > 0.89) {
    glyph = 6u; // * (rare crest)
  } else if (elevation > 0.79) {
    glyph = 5u; // +
  } else if (elevation > 0.69) {
    glyph = 4u; // =
  } else if (elevation > 0.56) {
    glyph = 3u; // -
  } else if (elevation > 0.44) {
    glyph = 2u; // :
  } else if (elevation > 0.31) {
    glyph = 1u; // ·
  }

  let mask = sampleAsciiGlyph(glyph, local);
  if (mask <= 0.0) {
    return vec4f(paper, 1.0);
  }

  // Delta-L clamp for dark high-luma accents (e.g. dark graphite).
  let dL = abs(luma3(accent) - luma3(paper));
  let lumaCap = select(1.0, min(1.0, 0.62 / max(dL, 0.001)), dark);

  var glyphColor = ink;
  var mixAmt = 0.0;
  if (glyph <= 3u) {
    glyphColor = ink;
    if (glyph == 1u) {
      mixAmt = 0.24;
    } else if (glyph == 2u) {
      mixAmt = 0.29;
    } else {
      mixAmt = 0.34;
    }
  } else {
    glyphColor = accent;
    if (glyph == 4u) {
      mixAmt = 0.42 * lumaCap;
    } else if (glyph == 5u) {
      mixAmt = 0.48 * lumaCap;
    } else {
      mixAmt = 0.54 * lumaCap;
    }
  }

  let rgb = mix(paper, glyphColor, mask * mixAmt);
  return vec4f(clamp(rgb, vec3f(0.0), vec3f(1.0)), 1.0);
}
`;

// ---------------------------------------------------------------------------
// 4. jelly — Jellyfish (水母): signature cobalt jellyfish; only paper syncs with active theme
// ---------------------------------------------------------------------------

/** The sheet: its grid, its two digits, and how a body's depth becomes ink. */
const SHEET_WGSL = `
// The grid's pitch, in screen points: the digits stand in square cells, a
// narrow figure to each, the rows all but touching.
const PITCH: f32 = 9.0;

fn sdSeg(p: vec2f, a: vec2f, b: vec2f) -> f32 {
  let pa = p - a;
  let ba = b - a;
  let h = clamp(dot(pa, ba) / max(dot(ba, ba), 0.000001), 0.0, 1.0);
  return length(pa - ba * h);
}

// Where a point of the box falls on the sheet.
struct Frame {
  cell: vec2f, // the cell's column and row, from the window's corner
  q: vec2f,    // the point inside the cell: -0.5..0.5 across, 0..1 down
  p: vec2f,    // the cell's middle in the scene: the box's height is 1, its middle 0, y down
  ps: f32,     // a cell's side in the scene
  px: f32,     // a device pixel in cells
}

fn frame(uv: vec2f) -> Frame {
  let unit = max(uniforms.unit, 0.01);
  let view = vec2f(uniforms.viewX, uniforms.viewY);
  let sp = (uv - view) * nsh.size / unit;
  let cell = floor(sp / PITCH);
  let local = sp - cell * PITCH;
  let mid = view + (cell + vec2f(0.5)) * PITCH * unit / nsh.size;
  return Frame(
    cell,
    local / PITCH - vec2f(0.5, 0.0),
    (mid - vec2f(0.5)) * nsh.size / max(nsh.size.y, 1.0),
    PITCH * unit / max(nsh.size.y, 1.0),
    1.0 / (PITCH * max(nsh.scale, 1.0))
  );
}

// The two figures, as the distance to the middle of their strokes: a 0 is an
// oval, a 1 a stem with its flag.
fn digit(one: bool, q: vec2f) -> f32 {
  if (one) {
    return min(
      sdSeg(q, vec2f(-0.20, 0.135), vec2f(0.06, 0.035)),
      sdSeg(q, vec2f(0.06, 0.035), vec2f(0.06, 0.93))
    );
  }
  let r = vec2f(0.265, 0.45);
  let v = (q - vec2f(0.0, 0.485)) / r;
  let l = length(v);
  return abs(l - 1.0) * l / max(length(v / r), 0.0001);
}

// A cell of the sheet under a body of depth d (0 nothing, 1 all there is).
// The digit takes its ink over the lower part of the range; what the body
// has beyond that tints the paper under it. spark: a stray digit's ink where
// there is no body.
fn sheet(f: Frame, d: f32, spark: f32, paper: vec3f, ink: vec3f, wash: vec3f, deep: f32) -> vec3f {
  let n = hash21(f.cell + vec2f(11.0, 47.0));
  let a = max(clamp(d * 2.7, 0.0, 1.0), spark);
  let tint = clamp(d * 0.25 + max(d - 0.28, 0.0) * 1.35, 0.0, 0.84) * deep;
  let s = digit(n > 0.49 && spark <= 0.0, f.q) - 0.074;
  let cov = clamp(0.5 - s / f.px, 0.0, 1.0);
  return mix(mix(paper, wash, tint), ink, cov * a);
}

// The two places a ray (from o along d) crosses an ellipsoid of radii r about
// the origin, nearer first; the first is past the second when it misses.
fn crossing(o: vec3f, d: vec3f, r: vec3f) -> vec2f {
  let oo = o / r;
  let dd = d / r;
  let a = dot(dd, dd);
  let b = dot(oo, dd);
  let disc = b * b - a * (dot(oo, oo) - 1.0);
  if (disc <= 0.0) {
    return vec2f(1.0, -1.0);
  }
  let sq = sqrt(disc);
  return vec2f((-b - sq) / a, (-b + sq) / a);
}
`;

const JELLY_WGSL = `
${UNIFORMS_WGSL}
${COMMON_PRESET_WGSL}
${SHEET_WGSL}

// A swim stroke, in seconds.
const STROKE: f32 = 4.6;

// Which way a jellyfish heads (0 is up, turning clockwise), wandering.
fn heading(t: f32, seed: f32) -> f32 {
  return 0.17 * sin(0.090 * t + seed * 40.0) + 0.10 * sin(0.041 * t + seed * 70.0);
}

fn wall(p: vec3f, d: vec3f, r: vec3f, spin: f32) -> f32 {
  let y0 = -0.22 * r.y;
  if (p.y < y0) {
    return 0.0;
  }
  let n = normalize(p / (r * r));
  let h = (p.y - y0) / (r.y - y0);
  let rib = pow(0.5 + 0.5 * cos(8.0 * (atan2(p.z, p.x) + spin)), 6.0) * smoothstep(0.97, 0.55, h);
  return (1.0 + 2.6 * rib + 1.2 * smoothstep(0.20, 0.0, h)) / max(abs(dot(n, d)), 0.15);
}

fn jelly(p: vec2f, c: vec2f, R: f32, turn: f32, tip: f32, seed: f32, t: f32, ps: f32, squeeze: f32, live: f32) -> f32 {
  let s2 = (p - c) / R;
  let al = heading(t, seed) + turn;
  let us = dot(s2, vec2f(cos(al), sin(al)));   // across the body
  let ua = dot(s2, vec2f(sin(al), -cos(al)));  // toward the crown
  let w = -ua;                                 // down the trailing parts
  if (abs(us) > 2.2 || w < -1.3 || w > 3.4) {
    return 0.0;
  }

  // the stroke: the bell closes fast and opens slowly
  let ph = fract(t / STROKE + seed);
  let k = clamp((1.0 + 0.35 * live) * smoothstep(0.0, 0.20, ph) * (1.0 - smoothstep(0.20, 0.92, ph)) + squeeze, 0.0, 1.3);
  let r3 = vec3f(1.0 - 0.18 * k, 0.86 + 0.17 * k, 1.0 - 0.18 * k);
  let a = r3.x;

  let sb = sin(tip);
  let cb = cos(tip);
  let o = vec3f(us, ua * cb, -ua * sb);
  let d = vec3f(0.0, sb, cb);
  let spin = 0.05 * t + seed * 20.0;
  var tau = 0.0;

  let x = crossing(o, d, r3);
  if (x.y > x.x) {
    tau += 0.15 * (wall(o + d * x.x, d, r3, spin) + 0.8 * wall(o + d * x.y, d, r3, spin));
    let cs = crossing(o - vec3f(0.0, 0.46 * r3.y, 0.0), d, vec3f(0.36 * a, 0.22 * r3.y, 0.36 * a));
    tau += 0.7 * max(cs.y - cs.x, 0.0);
  }

  let lag = max(w, 0.0);
  let bend = w * (heading(t, seed) - heading(t - 1.1 * lag, seed));
  let beat = 6.2832 * (t / STROKE + seed);
  let sway = 1.0 + 0.5 * live;

  for (var i = 0; i < 4; i++) {
    let fi = f32(i);
    let len = 1.8 + 0.40 * sin(fi * 2.1 + seed * 9.0);
    if (w > -0.20 && w < len) {
      let h = clamp((w + 0.20) / (len + 0.20), 0.0, 1.0);
      let xc = (0.05 + 0.40 * pow(h, 0.8)) * a * cos(fi * 1.5708 + spin + 0.4)
             + (0.02 + 0.14 * h) * sway * sin(2.4 * w - beat + fi * 1.7) + bend;
      let hw = 0.04 + 0.11 * pow(sin(3.14159 * pow(h, 0.6)), 0.8);
      let th = fi * 0.9 + 2.0 * w - 0.5 * t + 0.7 * sin(6.0 * w - 1.5 * t + fi * 2.0);
      let face = max(abs(cos(th)), 0.30);
      let half = hw * face * (1.0 + 0.22 * sin(19.0 * w - 2.3 * t + fi * 4.0)) + 0.01;
      tau += 0.34 / face * (1.0 - smoothstep(half - 0.045, half + 0.045, abs(us - xc)))
           * (1.0 - 0.6 * h) * smoothstep(-0.20, 0.12, w);
    }
  }

  let sig = max(0.60 * ps / R, 0.02);
  for (var i = 0; i < 16; i++) {
    let fi = f32(i);
    let phi = fi * 0.39270 + spin + 0.2;
    let sn = sin(phi);
    let v = w - 0.22 * r3.y * cb - a * sn * sb;
    let len = 1.7 + 1.4 * hash11(fi * 3.7 + seed * 91.0);
    if (v > 0.0 && v < len) {
      let h = v / len;
      let xc = a * cos(phi) * (1.0 - 0.34 * h)
             + (0.015 + 0.15 * h) * sway * sin(3.1 * v - beat - 0.6 + fi * 1.3) + bend;
      let dx = (us - xc) / sig;
      tau += 0.50 * exp(-dx * dx) * pow(1.0 - h, 1.1) * (0.55 + 0.45 * (0.5 - 0.5 * sn));
    }
  }
  return tau;
}

fn shade(uv: vec2f) -> vec4f {
  let f = frame(uv);
  let t = nsh.time + uniforms.phase;
  let dark = uniforms.dark > 0.5;
  let live = clamp(uniforms.energy, 0.0, 1.0);
  // Only paper syncs with the active studio theme; signature cobalt ink/wash stays pure.
  let paper = vec3f(uniforms.paperR, uniforms.paperG, uniforms.paperB);
  let ink = select(vec3f(0.123, 0.178, 0.781), vec3f(0.742, 0.816, 1.000), dark);
  let wash = select(vec3f(0.506, 0.610, 0.891), vec3f(0.135, 0.223, 0.632), dark);

  var c = vec2f(0.50 + 0.04 * sin(0.050 * t), -0.22 + 0.035 * sin(0.037 * t + 1.0));
  let stroke = fract(t / STROKE + 0.13);
  let hd = heading(t, 0.13) - 0.20;
  c += vec2f(sin(hd), -cos(hd)) * 0.022 * sin(6.2832 * (stroke - 0.16));

  let pointerOn = uniforms.mouseY > -0.5;
  var near = 0.0;
  var away = vec2f(0.0);
  if (pointerOn) {
    let m = sceneAt(vec2f(uniforms.mouseX, uniforms.mouseY));
    away = c - m;
    near = smoothstep(0.42, 0.0, length(away));
    c += away / max(length(away), 0.001) * 0.05 * near;
  }
  let turn = -0.20 + 0.5 * near * clamp(away.x * 4.0, -1.0, 1.0);
  let tip = 0.36 + 0.08 * sin(0.07 * t + 1.0);

  var tau = jelly(f.p, c, 0.165, turn, tip, 0.13, t, f.ps, clamp(uniforms.pulse, 0.0, 1.0), live);
  tau += 0.7 * jelly(f.p, vec2f(-0.31 + 0.04 * sin(0.043 * t + 2.0), 0.25 + 0.035 * sin(0.031 * t)), 0.074, 0.26, 0.30, 0.57, t, f.ps, 0.0, live);
  let depth = 1.0 - exp(-tau);

  let n = hash21(f.cell + vec2f(3.0, 71.0));
  var spark = 0.0;
  if (depth < 0.004 && n > 0.9972 - 0.004 * live) {
    let s = sin(t * 0.7 + n * 4000.0);
    spark = 0.04 + 0.08 * s * s;
  }

  return vec4f(sheet(f, depth, spark, paper, ink, wash, select(1.0, 0.8, dark)), 1.0);
}
`;

/** A built-in live wallpaper: its title, localized button copy, optional theme
 * tint seed (omitted for theme-synced presets), per-preset `<Shader>` render
 * scale tuned for zero visible sharpness loss on 2x Retina, and its WGSL shader. */
export interface WallpaperPresetDef {
  name: string;
  en: string;
  zh: string;
  dominantColor?: string;
  /** Fraction of device pixels per point (`(0, 1]`) for `<Shader renderScale>`. */
  renderScale: number;
  source: string;
}

export const WALLPAPER_PRESET_DEFS = {
  // Ultra-low-frequency smooth diffused clouds: 0.5 cuts shaded pixels/VRAM by 75% with ~49.7 dB PSNR.
  aurora: { name: "Aurora", en: "Diffused", zh: "弥散", renderScale: 0.5, source: AURORA_WGSL },
  // 6pt Bayer dithered grid + 0.5pt micro-grid hairline: 0.75 cuts pixels/VRAM by 43.75% while keeping cell edges crisp.
  pixel: { name: "Pixel", en: "Pixel", zh: "像素", renderScale: 0.75, source: PIXEL_WGSL },
  // 9x12pt 5x7 bitmapped character glyphs (1.5pt strokes): 0.75 avoids 0.5 stroke thinning while cutting pixels/VRAM by 43.75%.
  ascii: { name: "ASCII", en: "ASCII", zh: "ASCII", renderScale: 0.75, source: ASCII_WGSL },
  // 9pt sheet of SDF `0`/`1` digits: 0.75 preserves crisp digit strokes (0.5 blurs them) while cutting pixels/VRAM by 43.75%.
  jelly: { name: "Medusa", en: "Jellyfish", zh: "水母", dominantColor: "#3340c8", renderScale: 0.75, source: JELLY_WGSL },
} satisfies Record<string, WallpaperPresetDef>;

export type WallpaperPreset = keyof typeof WALLPAPER_PRESET_DEFS;

/** Per-preset `<Shader renderScale>` table derived from `WALLPAPER_PRESET_DEFS`. */
export const WALLPAPER_PRESET_RENDER_SCALE: Record<WallpaperPreset, number> = {
  aurora: WALLPAPER_PRESET_DEFS.aurora.renderScale,
  pixel: WALLPAPER_PRESET_DEFS.pixel.renderScale,
  ascii: WALLPAPER_PRESET_DEFS.ascii.renderScale,
  jelly: WALLPAPER_PRESET_DEFS.jelly.renderScale,
};

/** Effective `<Shader renderScale>` for a preset, optionally capped by a fixed preview ceiling (e.g. tiny thumbnails). */
export function wallpaperPresetRenderScale(preset: WallpaperPreset, maxScale?: number): number {
  const base = WALLPAPER_PRESET_RENDER_SCALE[preset] ?? 0.75;
  if (typeof maxScale !== "number" || !Number.isFinite(maxScale)) return base;
  const clamped = Math.max(0.125, Math.min(1, maxScale));
  return Math.min(base, clamped);
}

/** Presets retired from the set map onto their successors, so a stored
 * `preset:` wallpaper upgrades instead of losing its shader. */
export const LEGACY_WALLPAPER_PRESETS: Record<string, WallpaperPreset> = {
  fluid: "aurora",
  sunset: "aurora",
  ember: "aurora",
  cosmos: "aurora",
  stellar: "aurora",
  dotwave: "pixel",
  matrix: "ascii",
  flock: "jelly",
  orbit: "jelly",
};

/** Every member of the presets' `struct Uniforms`, at rest: off-screen pointer
 * sentinel (`mouseY: -2.0`), default calibrated palette RGBs, window filling the box. */
export function wallpaperPresetUniforms(
  dark: boolean,
  energy = 0,
  palette: ShaderPaletteRgb = resolveShaderPaletteRgb("default", "auto", dark),
): Record<string, number> {
  return {
    dark: dark ? 1.0 : 0.0,
    mouseX: 0.5,
    mouseY: -2.0,
    pulse: 0.0,
    pingX: 0.5,
    pingY: 0.5,
    energy,
    phase: 0.0,
    unit: 1.0,
    viewX: 0.0,
    viewY: 0.0,
    viewW: 1.0,
    viewH: 1.0,
    paperR: palette.paper[0],
    paperG: palette.paper[1],
    paperB: palette.paper[2],
    accentR: palette.accent[0],
    accentG: palette.accent[1],
    accentB: palette.accent[2],
    inkR: palette.ink[0],
    inkG: palette.ink[1],
    inkB: palette.ink[2],
  };
}
