import { expect, test } from "nsh/test";
import {
  avatarFrame,
  BOUNDS,
  CLASSIC_COAT_IDS,
  CLASSIC_FRAME,
  COAT_IDS,
  COATS,
  coatStyleOf,
  coatsForStyle,
  CUP,
  GRID,
  HEADPHONE_PAD,
  HEADPHONE_RIM,
  HEADPHONE_SHELL,
  headphonePalette,
  headphones,
  isClassicCoat,
  LINE_COLORS,
  LINE_PAINT,
  MODERN_COAT_IDS,
  PORTRAIT,
  silhouette,
  tailPivot,
  pip,
  type CoatId,
  type Ellipse,
  type Path,
} from "./geometry";

// The listening companion's headphones and mascot geometry on every coat (14
// modern + 14 classic line-art = 28): inside the canvas even at the entrance's
// lift, clear of whiskers, never part of the brand art, and colored so they
// read on every coat against either background.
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

test("modern and classic coat sets expose 14 + 14 = 28 coats with accurate style helpers", () => {
  expect(MODERN_COAT_IDS.length).toBe(14);
  expect(CLASSIC_COAT_IDS.length).toBe(14);
  expect(COAT_IDS.length).toBe(28);
  expect(coatsForStyle("modern")).toEqual(MODERN_COAT_IDS);
  expect(coatsForStyle("classic")).toEqual(CLASSIC_COAT_IDS);
  expect(CLASSIC_COAT_IDS[0]).toBe("classic");
  for (const id of MODERN_COAT_IDS) {
    expect(coatStyleOf(id)).toBe("modern");
    expect(isClassicCoat(id)).toBe(false);
  }
  for (const id of CLASSIC_COAT_IDS) {
    expect(coatStyleOf(id)).toBe("classic");
    expect(isClassicCoat(id)).toBe(true);
  }
});

test("all 28 coats wear headphones inside the canvas, even at the entrance's lift", () => {
  expect(COAT_IDS.length).toBe(28);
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
  "classic-cow": ["#26262E"],
  "classic-calico": ["#26262E", "#F0A04B"],
  "classic-ginger": ["#F5B062"],
  "classic-black": ["#26262E"],
  "classic-blue": ["#A3ACBE"],
  "classic-siamese": ["#5A4232", "#F4E8D6"],
  "classic-shiba": ["#E19A4F"],
  "classic-husky": ["#6B7686"],
  "classic-border": ["#26262E"],
  "classic-shepherd": ["#26262E", "#C89456"],
  "classic-golden": ["#D09A4E"],
  "classic-rottweiler": ["#26262E"],
  "classic-dalmatian": ["#26262E", "#FFFFFF"],
};

/** The fur immediately behind each classic coat's eyes (face mask / blaze / base). */
const CLASSIC_EYE_FUR: Record<(typeof CLASSIC_COAT_IDS)[number], string> = {
  classic: "#FFFFFF",
  "classic-cow": "#FFFFFF",
  "classic-calico": "#FFFFFF",
  "classic-ginger": "#F5B062",
  "classic-black": "#26262E",
  "classic-blue": "#A3ACBE",
  "classic-siamese": "#5A4232",
  "classic-shiba": "#E19A4F",
  "classic-husky": "#F5F7F9",
  "classic-border": "#26262E",
  "classic-shepherd": "#C89456",
  "classic-golden": "#E5B168",
  "classic-rottweiler": "#26262E",
  "classic-dalmatian": "#FFFFFF",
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
    expect(hue(headphonePalette("classic-blue", scheme).shell)).toBe("warm");
    expect(hue(headphonePalette("classic-husky", scheme).shell)).toBe("warm");
    expect(hue(headphonePalette("ghost", scheme).shell)).toBe("cool");
    expect(hue(headphonePalette("classic", scheme).shell)).toBe("cool");
    // A dark head gets a brighter shell than a light one.
    expect(luminance(headphonePalette("black", scheme).shell)).toBeGreaterThan(luminance(headphonePalette("ghost", scheme).shell));
    expect(luminance(headphonePalette("classic-black", scheme).shell)).toBeGreaterThan(luminance(headphonePalette("classic", scheme).shell));
  }
});

test("all 28 coats have distinct portraits, exact tail pivots, unclipped frames, and strong contrast", () => {
  const designs = new Set<string>();
  for (const id of COAT_IDS) {
    const frame = silhouette(id);
    const [cx, cy] = tailPivot(id);
    const pose = pip("idle", id);
    if (isClassicCoat(id)) {
      const c = COATS[id];
      expect(avatarFrame(id)).toEqual(CLASSIC_FRAME);
      expect(frame.stroke).toBe(LINE_PAINT);
      expect(Math.abs(cx - (30 + c.build.m + 0.4))).toBeLessThan(1e-9);
      expect(Math.abs(cy - 40.5)).toBeLessThan(1e-9);
      expect(pose[0].kind).toBe("path");
      expect((pose[0] as Path).wag).toBe(true);
      // Every unclipped path (tail, body outline, drop ears, whiskers, mouth) fits strictly inside 64×64.
      const unclippedPaths = pose.filter((s): s is Path => s.kind === "path" && !s.clip);
      const box = bounds(unclippedPaths);
      expect(box.minX).toBeGreaterThanOrEqual(CLASSIC_FRAME.x);
      expect(box.maxX).toBeLessThanOrEqual(CLASSIC_FRAME.x + CLASSIC_FRAME.w);
      expect(box.minY).toBeGreaterThanOrEqual(CLASSIC_FRAME.y);
      expect(box.maxY).toBeLessThanOrEqual(CLASSIC_FRAME.y + CLASSIC_FRAME.h);
      // Every ellipse (eyes, nose) fits strictly inside 64×64.
      const ellipses = pose.filter((s): s is Ellipse => s.kind === "ellipse");
      expect(ellipses.length).toBeGreaterThanOrEqual(2);
      for (const el of ellipses) {
        expect(el.cx - el.rx).toBeGreaterThanOrEqual(CLASSIC_FRAME.x);
        expect(el.cx + el.rx).toBeLessThanOrEqual(CLASSIC_FRAME.x + CLASSIC_FRAME.w);
        expect(el.cy - el.ry).toBeGreaterThanOrEqual(CLASSIC_FRAME.y);
        expect(el.cy + el.ry).toBeLessThanOrEqual(CLASSIC_FRAME.y + CLASSIC_FRAME.h);
      }
      // Classic outline adapts via LINE_COLORS across light & dark backgrounds.
      expect(contrast(LINE_COLORS.light, BACKGROUND.light)).toBeGreaterThanOrEqual(12);
      expect(contrast(LINE_COLORS.dark, BACKGROUND.dark)).toBeGreaterThanOrEqual(12);
      // At least one eye layer (iris or pupil) meets WCAG AA contrast (>= 4.5) against the fur immediately behind it.
      const lidEyes = ellipses.filter((el) => el.lid);
      expect(lidEyes.length).toBeGreaterThanOrEqual(2);
      const maxEyeContrast = Math.max(...lidEyes.map((el) => contrast(el.fill, CLASSIC_EYE_FUR[id])));
      expect(maxEyeContrast).toBeGreaterThanOrEqual(4.5);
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

test("classic Siamese preserves tall ears, kinked tail, seal points, and squinting blue eyes with hunt dilation", () => {
  const siamese = COATS["classic-siamese"];
  expect(siamese.style).toBe("classic");
  expect(siamese.species).toBe("cat");
  expect(siamese.build).toEqual({ ears: "tall", h: 15, m: 18.5, w: 22.5 });
  expect(siamese.tail).toBe("kink");
  expect(siamese.base).toBe("#F4E8D6");

  // Exact per-breed tail pivot (m = 18.5 -> 30 + 18.5 + 0.4 = 48.9), distinct from ghost's m = 21 (51.4).
  const [px, py] = tailPivot("classic-siamese");
  expect(Math.abs(px - 48.9)).toBeLessThan(1e-9);
  expect(Math.abs(py - 40.5)).toBeLessThan(1e-9);

  const idle = pip("idle", "classic-siamese");
  const tailPath = idle[0] as Path;
  expect(tailPath.wag).toBe(true);
  // Kinked tail ends with two sharp linear bend segments.
  expect(tailPath.d.filter((cmd) => cmd[0] === "L").length).toBe(2);

  // Seal-point markings (#5A4232): two ear patches, face mask oval, and hem socks.
  const sealMarks = idle.filter((s): s is Path => s.kind === "path" && s.clip === true && s.fill === "#5A4232");
  expect(sealMarks.length).toBe(4);

  // Blue irises (#8CC4FF) with ink pupils (#16161D) squinted inward by dx = 0.9 at idle.
  const idleEyes = idle.filter((s): s is Ellipse => s.kind === "ellipse" && s.lid === true);
  expect(idleEyes.length).toBe(4);
  const [leftIris, leftPupil, rightIris, rightPupil] = idleEyes;
  expect(leftIris.fill).toBe("#8CC4FF");
  expect(rightIris.fill).toBe("#8CC4FF");
  expect(leftPupil.fill).toBe("#16161D");
  expect(rightPupil.fill).toBe("#16161D");
  expect(Math.abs((leftPupil.cx - leftIris.cx) - 0.9)).toBeLessThan(1e-9);
  expect(Math.abs((rightIris.cx - rightPupil.cx) - 0.9)).toBeLessThan(1e-9);

  // At work, cat `hunt` dilates pupils and centers them (squint clears).
  const workEyes = pip("work", "classic-siamese").filter((s): s is Ellipse => s.kind === "ellipse" && s.lid === true);
  const [wLeftIris, wLeftPupil, wRightIris, wRightPupil] = workEyes;
  expect(wLeftPupil.rx).toBeGreaterThan(leftPupil.rx * 1.5);
  expect(Math.abs(wLeftPupil.cx - wLeftIris.cx)).toBeLessThan(1e-9);
  expect(Math.abs(wRightPupil.cx - wRightIris.cx)).toBeLessThan(1e-9);
});
