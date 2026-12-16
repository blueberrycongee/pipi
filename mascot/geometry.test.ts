import { expect, test } from "nsh/test";
import {
  avatarFrame,
  BOUNDS,
  CLASSIC_FRAME,
  COAT_IDS,
  COATS,
  CUP,
  GRID,
  HEADPHONE_PAD,
  HEADPHONE_RIM,
  HEADPHONE_SHELL,
  headphonePalette,
  headphones,
  LINE_COLORS,
  LINE_PAINT,
  PORTRAIT,
  silhouette,
  tailPivot,
  pip,
  type CoatId,
  type Path,
} from "./geometry";

// The listening companion's headphones on every coat: inside the canvas even
// at the entrance's lift, clear of whiskers, never part of the brand art, and
// colored so they read on every coat against either background.
//
//   nsh test mascot/geometry.test.ts

/** The entrance lowers the headphones from this far above their place. */
const ENTRANCE_LIFT = 1.8;

/** A path's bounds with its stroke: a Bézier lies inside its control points' hull. */
function bounds(paths: Path[]) {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const path of paths) {
    const half = (path.width ?? 0) / 2;
    for (const cmd of path.d) {
      for (let i = 1; i + 1 < cmd.length; i += 2) {
        const x = cmd[i] as number, y = cmd[i + 1] as number;
        minX = Math.min(minX, x - half);
        maxX = Math.max(maxX, x + half);
        minY = Math.min(minY, y - half);
        maxY = Math.max(maxY, y + half);
      }
    }
  }
  return { minX, maxX, minY, maxY };
}

const shells = (coat: CoatId) => headphones(coat).front.filter((path) => path.fill === HEADPHONE_SHELL);
const pads = (coat: CoatId) => headphones(coat).front.filter((path) => path.fill === HEADPHONE_PAD);

test("all 15 coats wear headphones inside the canvas, even at the entrance's lift", () => {
  expect(COAT_IDS.length).toBe(15);
  for (const coat of COAT_IDS) {
    const { back, front } = headphones(coat);
    const all = bounds([...back, ...front]);
    expect(all.minX).toBeGreaterThan(BOUNDS.x + 4);
    expect(all.maxX).toBeLessThan(GRID - 8);
    expect(all.minY - ENTRANCE_LIFT).toBeGreaterThanOrEqual(BOUNDS.y);
    expect(all.maxY).toBeLessThan(BOUNDS.y + BOUNDS.h);
    // The band is a rimmed line; each cup is a rimmed shell with a cushion inside it.
    expect(back.map((path) => path.stroke)).toEqual([HEADPHONE_RIM, HEADPHONE_SHELL]);
    expect(back.every((path) => path.fill === undefined)).toBe(true);
    expect(back[0].width!).toBeGreaterThan(back[1].width!);
    expect(shells(coat).length).toBe(2);
    expect(pads(coat).length).toBe(2);
    // Nothing on the headphones wears the outline's color.
    for (const path of [...back, ...front]) {
      expect(path.fill).not.toBe(LINE_PAINT);
      expect(path.stroke).not.toBe(LINE_PAINT);
    }
    for (const cup of shells(coat)) expect(cup.stroke).toBe(HEADPHONE_RIM);
  }
});

test("each cushion sits inside its cup, on the side toward the head", () => {
  for (const coat of COAT_IDS) {
    const [rightCup, leftCup] = shells(coat).map((cup) => bounds([{ ...cup, width: 0 }]));
    const [rightPad, leftPad] = pads(coat).map((pad) => bounds([pad]));
    for (const [cup, pad] of [[rightCup, rightPad], [leftCup, leftPad]]) {
      expect(pad.minX).toBeGreaterThan(cup.minX);
      expect(pad.maxX).toBeLessThan(cup.maxX);
      expect(pad.minY).toBeGreaterThan(cup.minY);
      expect(pad.maxY).toBeLessThan(cup.maxY);
    }
    // The head is toward the axis (x = 30): the right cushion leans left, the left one right.
    expect((rightPad.minX + rightPad.maxX) / 2).toBeLessThan((rightCup.minX + rightCup.maxX) / 2);
    expect((leftPad.minX + leftPad.maxX) / 2).toBeGreaterThan((leftCup.minX + leftCup.maxX) / 2);
  }
});

test("the cups mirror each other about the body's axis and sit level", () => {
  for (const coat of COAT_IDS) {
    const [right, left] = shells(coat).map((cup) => bounds([cup]));
    expect(Math.abs(right.minY - left.minY)).toBeLessThan(1e-9);
    expect(Math.abs((right.minX + right.maxX) / 2 + (left.minX + left.maxX) / 2 - 60)).toBeLessThan(1e-9);
  }
});

test("a cat's cups end above its whiskers; a drop-eared dog's sit outside its ears' inner edge", () => {
  for (const coat of COAT_IDS) {
    const c = COATS[coat];
    const cups = bounds(shells(coat));
    if (c.species === "cat") {
      // The whiskers' highest point is 28.8 with a 2-unit stroke.
      expect(cups.maxY).toBeLessThan(28.8 - 1);
    }
    if (c.build.ears === "drop") {
      const cupCenter = cups.maxX - 30 - CUP.rx - CUP.rim / 2;
      expect(cupCenter).toBeGreaterThan(c.build.h + 3);
    }
  }
});

test("the brand art (pip) carries no headphones", () => {
  const parts = new Set([HEADPHONE_SHELL, HEADPHONE_PAD, HEADPHONE_RIM]);
  for (const coat of COAT_IDS) {
    for (const shape of pip("idle", coat)) {
      if (shape.kind === "path") {
        expect(parts.has(shape.fill ?? "")).toBe(false);
        expect(parts.has(shape.stroke ?? "")).toBe(false);
      }
    }
  }
});

// ── Contrast ────────────────────────────────────────────────────────────────

/** WCAG relative luminance of a `#RRGGBB` color. */
function luminance(hex: string): number {
  const channel = (i: number) => {
    const c = parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(0) + 0.7152 * channel(1) + 0.0722 * channel(2);
}
const contrast = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

/** The app's background in each appearance (theme.json `background`, as sRGB). */
const BACKGROUND = { light: "#FFFFFF", dark: "#16171B" } as const;

/**
 * The fur each coat's cups sit on, read off its markings at the temples: a
 * patch that reaches them counts as well as the base (drop-eared dogs: their
 * ears, which the cups overlap).
 */
const HEAD: Record<CoatId, string[]> = {
  ghost: ["#FFFFFF"],
  cow: ["#26262E"],
  calico: ["#26262E", "#F0A04B"],
  ginger: ["#F5B062"],
  black: ["#26262E"],
  blue: ["#A3ACBE"],
  siamese: ["#5A4232", "#F4E8D6"],
  shiba: ["#E19A4F"],
  husky: ["#6B7686"],
  border: ["#26262E"],
  shepherd: ["#26262E", "#C89456"],
  golden: ["#D09A4E"],
  rottweiler: ["#26262E"],
  dalmatian: ["#26262E", "#FFFFFF"],
  classic: ["#FFFFFF"],
};

test("on every coat and in both appearances the headphones stand off the fur, the background and their own cushions", () => {
  expect(Object.keys(HEAD).sort()).toEqual([...COAT_IDS].sort());
  for (const scheme of ["light", "dark"] as const) {
    for (const coat of COAT_IDS) {
      const palette = headphonePalette(coat, scheme);
      // A cup reads by its shell or its rim, whichever is further from the fur under it.
      for (const fur of HEAD[coat]) {
        expect(Math.max(contrast(palette.shell, fur), contrast(palette.rim, fur))).toBeGreaterThanOrEqual(2.5);
      }
      // The band and the note float over the background.
      expect(Math.max(contrast(palette.shell, BACKGROUND[scheme]), contrast(palette.rim, BACKGROUND[scheme]))).toBeGreaterThanOrEqual(3);
      expect(contrast(palette.note, BACKGROUND[scheme])).toBeGreaterThanOrEqual(2.5);
      // The cushion shows against its shell, and the rim against the shell too.
      expect(contrast(palette.pad, palette.shell)).toBeGreaterThanOrEqual(1.8);
      expect(contrast(palette.rim, palette.shell)).toBeGreaterThanOrEqual(2.5);
    }
  }
});

test("the blue-grey coats wear a warm colorway, not the indigo they would melt into", () => {
  const hue = (hex: string) => {
    const [r, g, b] = [0, 1, 2].map((i) => parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16));
    return r > b ? "warm" : "cool";
  };
  for (const scheme of ["light", "dark"] as const) {
    expect(hue(headphonePalette("blue", scheme).shell)).toBe("warm");
    expect(hue(headphonePalette("husky", scheme).shell)).toBe("warm");
    expect(hue(headphonePalette("ghost", scheme).shell)).toBe("cool");
    // A dark head gets a brighter shell than a light one.
    expect(luminance(headphonePalette("black", scheme).shell)).toBeGreaterThan(luminance(headphonePalette("ghost", scheme).shell));
  }
});

test("each saved Bot has a distinct portrait, with classic line-art cat fitting unclipped inside its square avatar frame", () => {
  const designs = new Set<string>();
  for (const id of COAT_IDS) {
    const frame = silhouette(id);
    const [cx, cy] = tailPivot(id);
    const pose = pip("idle", id);
    if (id === "classic") {
      expect(avatarFrame(id)).toEqual(CLASSIC_FRAME);
      expect(frame.stroke).toBe(LINE_PAINT);
      expect(Math.abs(cx - 51.4)).toBeLessThan(1e-9);
      expect(Math.abs(cy - 40.5)).toBeLessThan(1e-9);
      expect(pose[0].kind).toBe("path");
      expect((pose[0] as Path).wag).toBe(true);
      const allPaths = pose.filter((s): s is Path => s.kind === "path");
      const box = bounds(allPaths);
      expect(box.minX).toBeGreaterThanOrEqual(CLASSIC_FRAME.x);
      expect(box.maxX).toBeLessThanOrEqual(CLASSIC_FRAME.x + CLASSIC_FRAME.w);
      expect(box.minY).toBeGreaterThanOrEqual(CLASSIC_FRAME.y);
      expect(box.maxY).toBeLessThanOrEqual(CLASSIC_FRAME.y + CLASSIC_FRAME.h);
      // Classic outline adapts via LINE_COLORS across light & dark backgrounds, and ink eyes stand off white fur.
      expect(contrast(LINE_COLORS.light, BACKGROUND.light)).toBeGreaterThanOrEqual(12);
      expect(contrast(LINE_COLORS.dark, BACKGROUND.dark)).toBeGreaterThanOrEqual(12);
      const eyeEl = pose.find((s) => s.kind === "ellipse");
      expect(eyeEl && eyeEl.kind === "ellipse" ? contrast(eyeEl.fill, "#FFFFFF") : 0).toBeGreaterThanOrEqual(12);
    } else {
      expect(avatarFrame(id)).toEqual(PORTRAIT);
      expect(bounds([frame])).toEqual({
        minX: PORTRAIT.x, maxX: PORTRAIT.x + PORTRAIT.w,
        minY: PORTRAIT.y, maxY: PORTRAIT.y + PORTRAIT.h,
      });
      expect(cx).toBe(PORTRAIT.x + PORTRAIT.w / 2);
      expect(cy).toBe(PORTRAIT.y + PORTRAIT.h / 2);
      expect(pose[0]).toBe(frame);
      expect(frame.wag).toBe(true);
      expect(pose.some((s) => s.kind === "path" && s.wag && s.clip)).toBe(true);
    }
    designs.add(JSON.stringify(pose));
  }
  expect(designs.size).toBe(COAT_IDS.length);
});
