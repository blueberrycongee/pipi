/**
 * Bot portraits shared by the native canvas and the Node asset renderer.
 * The app icon is separate artwork in scripts/logo.mjs.
 */

/** The side of the square grid Pip is drawn on. */
export const GRID = 64;

/**
 * A color: a hex value, or `"line"` — the outline, which is the one color that
 * follows the appearance (the `pip-line` theme token: ink on light, near-white
 * on dark) so Pip's edge always reads against the background.
 */
export type Paint = string;
export const LINE_PAINT = "line";

/** The outline's color in each appearance (theme.json `pip-line`), for renderers without tokens. */
export const LINE_COLORS = { light: "#16161D", dark: "#F1F2F6" } as const;

/** One path command, in SVG's absolute forms. */
export type Cmd =
  | ["M", number, number]
  | ["L", number, number]
  | ["Q", number, number, number, number]
  | ["C", number, number, number, number, number, number]
  | ["Z"];

/**
 * A path; filled with `fill`, then stroked with `stroke` at `width` (round
 * caps and joins). A `clip` path is a coat marking: drawn only inside the
 * body. A `wag` path is the rotating backdrop behind the portrait.
 */
export interface Path {
  kind: "path";
  d: Cmd[];
  fill?: Paint;
  stroke?: Paint;
  width?: number;
  clip?: boolean;
  wag?: boolean;
}

/** A filled ellipse (the eyes; the dog's nose). `lid` marks a part of an eye: its height scales with the blink. */
export interface Ellipse {
  kind: "ellipse";
  fill: Paint;
  cx: number;
  cy: number;
  rx: number;
  ry: number;
  lid?: boolean;
}

export type Shape = Path | Ellipse;

/** What Pip is doing; each mood has its own eyes, and `Pip.tsx` gives each its own motion. */
export type Mood = "idle" | "think" | "work" | "write" | "happy" | "error" | "sleep";

/** The portrait species. */
export type Species = "cat" | "dog";

/** Horizontal axis of the portrait, aligned with the headphone band. */
const AX = 30;
export const PORTRAIT = { x: AX - 25, y: 7, w: 50, h: 50 } as const;
/** Full 64×64 square frame used when the classic line-art cat renders inside a square avatar slot. */
export const CLASSIC_FRAME = { x: 0, y: 0, w: 64, h: 64 } as const;
const CLASSIC_LINE = 3.2;
type Point = [number, number];
type Curve = [number, number, number, number, number, number];

/** A shape mirrored about the body's axis. */
function mirror<S extends Shape>(shape: S): S {
  if (shape.kind === "ellipse") return { ...shape, cx: 2 * AX - shape.cx };
  return { ...shape, d: shape.d.map((c) => c.map((v, i) => (i % 2 === 1 ? 2 * AX - (v as number) : v)) as Cmd) };
}

/** A shape and its mirror image. */
const both = <S extends Shape>(shape: S): S[] => [shape, mirror(shape)];

export type Ears = "cat" | "tall" | "round" | "prick" | "big" | "tipped" | "drop";

export interface Build {
  ears: Ears;
  /** Half-width at the temples, for fitting headphones. */
  h: number;
}

const INK = "#16161D";

/**
 * An eye, as ellipses one inside the next, outermost first: one for an eye
 * that is all pupil, or an iris and its pupil (`dx` moves a layer toward the
 * axis: the Siamese's squint).
 */
export type Eye = { rx: number; ry: number; fill: Paint; dx?: number }[];

const line = (paint: Paint, width: number, ...points: Point[]): Path => ({
  kind: "path",
  stroke: paint,
  width,
  d: points.map(([x, y], i): Cmd => (i ? ["L", x, y] : ["M", x, y])),
});

/**
 * One eye of a mood around the center `[cx, cy]`; `side` is -1 for the left
 * eye and 1 for the right. `hunt`: at work the pupil opens wide, as a cat's
 * does on a hunt.
 */
export function eye(mood: Mood, [cx, cy]: readonly [number, number], layers: Eye, side: -1 | 1 = 1, hunt = false): Shape[] {
  const ink = layers[0].fill;
  switch (mood) {
    case "think":
      // Looking up and ahead.
      return [{ kind: "ellipse", fill: ink, cx: cx + 1.4, cy: cy - 1.6, rx: 1.8, ry: 1.9, lid: true }];
    case "write":
      // Looking down at the page.
      return [{ kind: "ellipse", fill: ink, cx, cy: cy + 1.4, rx: 1.9, ry: 2, lid: true }];
    case "happy":
      return [{ kind: "path", stroke: ink, width: 2.2, d: [["M", cx - 2.6, cy + 1], ["Q", cx, cy - 3.4, cx + 2.6, cy + 1]] }];
    case "error":
      return [line(ink, 2.2, [cx - 2, cy - 2], [cx + 2, cy + 2]), line(ink, 2.2, [cx + 2, cy - 2], [cx - 2, cy + 2])];
    case "sleep":
      return [line(ink, 2.2, [cx - 2.3, cy + 1], [cx + 2.3, cy + 1])];
    default:
      return layers.map((l, i): Ellipse => {
        // The whole eye rounds out, and a pupil inside an iris goes from a slit to an oval.
        const wide = mood === "work";
        const rx = !wide ? l.rx : l.rx * (hunt && i > 0 ? 1.9 : 1.18);
        const ry = wide && !i && layers.length === 1 ? l.ry * 0.94 : l.ry;
        return { kind: "ellipse", fill: l.fill, cx: cx - side * (wide ? 0 : (l.dx ?? 0)), cy, rx, ry, lid: true };
      });
  }
}

// The artwork uses the same 64-unit coordinates for the canvas and the export.
const WHITE = "#FFFFFF";
const SOOT = "#26262E";
const GINGER = "#F0A04B";
const RUST = "#D9792B";
const CREAM = "#F8F0DE";
const SEAL = "#5A4232";
const TAN = "#C98A4B";
const CORAL = "#F06C52";
const LEMON = "#E9E766";
const MINT = "#89C3BF";
const GOLD = "#F7C948";
const COBALT = "#3D5AF1";
const SKY = "#8CC4FF";
const ROSE = "#F4849F";
const JADE = "#21655F";

const cut = (fill: Paint, ...d: Cmd[]): Path => ({ kind: "path", fill, clip: true, d: [...d, ["Z"]] });
const polygon = (fill: Paint, ...pts: Point[]): Path =>
  cut(fill, ...pts.map(([x, y], i): Cmd => i ? ["L", x, y] : ["M", x, y]));
const spot = (fill: Paint, x: number, y: number, r: number): Path =>
  ({ ...capsule(x, y, r, r, fill), clip: true });

export interface Coat {
  name: { en: string; zh: string };
  species: Species;
  style?: "memphis" | "classic";
  build: Build;
  base: Paint;
  ground: Paint;
  accent: Paint;
  motif: "spark" | "dots" | "zigzag" | "disc";
  markings: Path[];
  iris?: Paint;
  ear?: Paint;
  tongue?: boolean;
}

const CAT: Build = { ears: "cat", h: 16.5 };
const DOG: Build = { ears: "prick", h: 17 };
const DROP: Build = { ears: "drop", h: 16 };

// Order is persisted indirectly by the stable fallback for unassigned Bots.
export const COATS = {
  ghost: {
    name: { en: "Ghost", zh: "小白" }, species: "cat", build: CAT,
    base: WHITE, ground: CORAL, accent: COBALT, motif: "zigzag",
    markings: [polygon(ROSE, [14, 21], [15, 27], [19, 25])],
  },
  cow: {
    name: { en: "Cow cat", zh: "奶牛猫" }, species: "cat", build: CAT,
    base: SOOT, ground: MINT, accent: CORAL, motif: "spark", iris: LEMON,
    markings: [cut(WHITE, ["M", 25, 60], ["Q", 35, 42, 30, 36], ["L", 29, 28], ["L", 37, 38], ["Q", 32, 46, 44, 60])],
  },
  calico: {
    name: { en: "Calico", zh: "三花" }, species: "cat", build: CAT,
    base: WHITE, ground: GOLD, accent: JADE, motif: "dots",
    markings: [
      cut(GINGER, ["M", 13, 17], ["L", 28, 25], ["L", 18, 32], ["Q", 12.5, 26, 13, 17]),
      polygon(SOOT, [35, 21], [43, 12], [46, 25], [40, 24]),
      polygon(GINGER, [34, 46], [49, 56], [36, 58]),
    ],
  },
  ginger: {
    name: { en: "Ginger", zh: "橘猫" }, species: "cat", build: { ears: "round", h: 18 },
    base: "#F5B062", ground: SKY, accent: COBALT, motif: "disc",
    markings: [
      polygon(RUST, [24, 20], [30, 19], [35, 18], [34, 24], [32, 21], [30, 25], [28, 22], [26, 25]),
      polygon(CREAM, [22, 36], [30, 30], [40, 36], [32, 42]),
    ],
  },
  black: {
    name: { en: "Black cat", zh: "黑猫" }, species: "cat", build: { ears: "tall", h: 15 },
    base: SOOT, ground: ROSE, accent: LEMON, motif: "zigzag", iris: LEMON, markings: [],
  },
  blue: {
    name: { en: "British blue", zh: "蓝猫" }, species: "cat", build: { ears: "round", h: 18 },
    base: "#A3ACBE", ground: JADE, accent: GOLD, motif: "spark", iris: GINGER,
    markings: [polygon(SOOT, [15, 19], [22, 23], [16, 26])],
  },
  siamese: {
    name: { en: "Siamese", zh: "暹罗" }, species: "cat", build: { ears: "tall", h: 15 },
    base: "#F4E8D6", ground: COBALT, accent: ROSE, motif: "dots", iris: SKY,
    markings: [
      polygon(SEAL, [14, 16], [24, 22.4], [16, 27]),
      polygon(SEAL, [35, 21], [41, 10], [45, 24]),
      cut(SEAL, ["M", 17, 26], ["L", 31, 24], ["L", 45, 24], ["Q", 41, 36, 32, 37], ["Q", 23, 37, 17, 26]),
    ],
  },
  shiba: {
    name: { en: "Shiba", zh: "柴犬" }, species: "dog", build: DOG,
    base: "#E19A4F", ground: MINT, accent: COBALT, motif: "disc",
    markings: [spot(CREAM, 22, 21, 1.8), spot(CREAM, 36, 21, 1.8)],
  },
  husky: {
    name: { en: "Husky", zh: "哈士奇" }, species: "dog", build: DOG,
    base: "#6B7686", ground: GOLD, accent: COBALT, motif: "zigzag", tongue: true,
    markings: [polygon(WHITE, [14, 23], [23, 22], [29, 27], [36, 21], [45, 23], [39, 33], [23, 38], [17, 32])],
  },
  border: {
    name: { en: "Collie", zh: "边牧" }, species: "dog", build: { ears: "tipped", h: 16 },
    base: SOOT, ground: SKY, accent: CORAL, motif: "spark", iris: GOLD,
    markings: [polygon(WHITE, [24, 18], [31, 17], [31, 25], [36, 34], [21, 35], [27, 26])],
  },
  shepherd: {
    name: { en: "Shepherd", zh: "德牧" }, species: "dog", build: { ears: "big", h: 16 },
    base: "#C89456", ground: ROSE, accent: JADE, motif: "dots",
    markings: [polygon(SOOT, [14, 12], [24, 19], [16, 22]), polygon(SOOT, [34, 18], [43, 10], [44, 23])],
  },
  golden: {
    name: { en: "Golden", zh: "金毛" }, species: "dog", build: DROP,
    base: "#E5B168", ground: COBALT, accent: LEMON, motif: "spark", ear: "#D09A4E", tongue: true,
    markings: [],
  },
  rottweiler: {
    name: { en: "Rottweiler", zh: "罗威纳" }, species: "dog", build: DROP,
    base: SOOT, ground: CORAL, accent: MINT, motif: "disc", ear: INK, iris: GOLD,
    markings: [spot(TAN, 22, 22, 2), spot(TAN, 36, 22, 2)],
  },
  dalmatian: {
    name: { en: "Dalmatian", zh: "斑点狗" }, species: "dog", build: DROP,
    base: WHITE, ground: LEMON, accent: COBALT, motif: "zigzag", ear: SOOT,
    markings: [spot(SOOT, 29, 20, 3.3), spot(SOOT, 40, 33, 2.5), spot(SOOT, 36, 51, 3.4)],
  },
  classic: {
    name: { en: "Classic cat", zh: "经典小猫" }, species: "cat", style: "classic", build: CAT,
    base: WHITE, ground: WHITE, accent: INK, motif: "zigzag",
    markings: [],
  },
} satisfies Record<string, Coat>;

export type CoatId = keyof typeof COATS;
export const COAT_IDS = Object.keys(COATS) as CoatId[];
export const isCoat = (id: unknown): id is CoatId => typeof id === "string" && id in COATS;

/** Square viewport used when rendering a coat inside a 1:1 avatar slot. */
export const avatarFrame = (coat: CoatId = "ghost") =>
  (COATS[coat] as Coat).style === "classic" ? CLASSIC_FRAME : PORTRAIT;

/** Original pre-redesign line-art ghost cat sheet (`81908c58^`), kept for the optional `classic` look. */
function classicSheet(): Path {
  const h = 16.5;
  const m = 21;
  const w = 25;
  const top = 13.9;
  const lobe = (w - 4.6) / 2;
  const half: Curve[] = [
    [2.6, 13.9, 4.2, 14.1, 5.6, 14.7],
    [7.6, 11.6, h - 6.4, 8.7, h - 4.1, 9.4],
    [h - 1.5, 10.3, h - 0.4, 16, h, 22],
    [h + 2.6, 24.8, m - 0.6, 30, m, 35.5],
    [m + 0.6, 41, w - 1, 44, w, 46.6],
    [w + 1, 49.4, w - 1.4, 52, w - 4.6, 51.2],
    [w - 9, 50.2, lobe + 5, 54.2, lobe, 54.2],
    [lobe - 5, 54.2, 4.6, 50.4, 0, 50.4],
  ];
  const d: Cmd[] = [["M", AX, top], ...half.map((c): Cmd => ["C", AX + c[0], c[1], AX + c[2], c[3], AX + c[4], c[5]])];
  const ends: Point[] = [[0, top], ...half.map((c): Point => [c[4], c[5]])];
  for (let i = half.length - 1; i >= 0; i--) {
    const [ax, ay, bx, by] = half[i];
    d.push(["C", AX - bx, by, AX - ax, ay, AX - ends[i][0], ends[i][1]]);
  }
  d.push(["Z"]);
  return { kind: "path", stroke: LINE_PAINT, width: CLASSIC_LINE, d };
}

function classicTail(): Path {
  const o = AX + 21;
  const b = AX + 25;
  return {
    kind: "path",
    stroke: LINE_PAINT,
    width: CLASSIC_LINE,
    wag: true,
    d: [
      ["M", o + 0.3, 37],
      ["C", o + 2.5, 33.4, o + 8.7, 33.6, o + 8.5, 38.6],
      ["C", o + 8.3, 42.2, b + 2.6, 44.4, b + 0.4, 46],
    ],
  };
}

function classicWhiskers(): Path[] {
  return both({
    kind: "path",
    stroke: INK,
    width: 2,
    d: [
      ["M", AX + 12.6, 29.4],
      ["L", AX + 16.2, 28.8],
      ["M", AX + 12.6, 31.8],
      ["L", AX + 15.9, 33],
    ],
  });
}

function classicCat(mood: Mood): Shape[] {
  const body = silhouette("classic");
  const slit: Eye = [{ rx: 2.9, ry: 4.5, fill: INK }];
  return [
    classicTail(),
    { ...body, fill: WHITE, stroke: undefined },
    body,
    ...eye(mood, [AX - 5.8, 30.5], slit, -1, true),
    ...eye(mood, [AX + 5.8, 30.5], slit, 1, true),
    ...classicWhiskers(),
  ];
}

// The circular field and its Memphis motif rotate together on the former tail
// layer. The rim is concentric with the pivot, so only the motif appears to move.
const fields = new Map<CoatId, Path>();
export function silhouette(coat: CoatId = "ghost"): Path {
  let field = fields.get(coat);
  if (!field) {
    field = (COATS[coat] as Coat).style === "classic"
      ? classicSheet()
      : { ...capsule(AX, 32, 25, 25, COATS[coat].ground), wag: true };
    fields.set(coat, field);
  }
  return field;
}

export const tailPivot = (coat: CoatId = "ghost"): readonly [number, number] =>
  (COATS[coat] as Coat).style === "classic" ? [AX + 21 + 0.4, 40.5] : [AX, 32];

function backdrop(c: Coat): Path[] {
  const color = c.ground === LEMON || c.ground === GOLD ? SOOT : WHITE;
  let marks: Path[];
  switch (c.motif) {
    case "spark":
      marks = [polygon(color, [14, 37], [15, 42], [19, 43], [15, 44], [14, 48], [13, 44], [9, 43], [13, 42])];
      break;
    case "zigzag":
      marks = [line(c.accent, 2, [8, 39], [12, 36], [15, 40], [19, 37], [22, 41])];
      break;
    case "dots":
      marks = [spot(color, 11, 37, 1.5), spot(color, 16, 37, 1.5), spot(color, 14, 42, 1.5), spot(color, 19, 42, 1.5)];
      break;
    case "disc":
      marks = [spot(LEMON, 48, 44, 9)];
      break;
  }
  return marks.map((s) => ({ ...s, wag: true, clip: true }));
}

function collar(c: Coat): Path[] {
  if (c.motif === "dots" || c.motif === "disc") {
    return [polygon(c.accent, [20, 43], [41, 40], [42, 44], [28, 52])];
  }
  return [
    polygon(c.accent, [21, 40], [32, 44], [43, 38], [43, 48], [32, 45], [22, 50]),
    spot(c.accent, 32, 44.5, 2),
  ];
}

function catPortrait(c: Coat, mood: Mood): Shape[] {
  const wide = c.build.ears === "round";
  const tall = c.build.ears === "tall";
  const head = wide
    ? cut(c.base, ["M", 13, 17], ["L", 24, 20], ["L", 35, 18], ["L", 46, 14], ["Q", 54, 37, 31, 40], ["Q", 9, 39, 13, 17])
    : cut(c.base, ["M", tall ? 14 : 13, tall ? 16 : 17], ["L", 28, 25], ["L", 35, 21], ["L", tall ? 41 : 43, tall ? 10 : 12],
        ["Q", 55, 31, 33, 38], ["Q", 11, 39, tall ? 14 : 13, tall ? 16 : 17]);
  const parts: Shape[] = [
    cut(c.base, ["M", wide ? 14 : 19, 59], ["Q", 31, 40, 27, 35], ["L", 35, 34], ["Q", 32, 44, 51, 59]),
    head, ...c.markings, ...collar(c),
    polygon(wide ? INK : CORAL, [27, 31], [34, 30], [31, 34]),
    line(INK, 1.1, [21, 33], [9, 34]),
    line(INK, 1.1, [40, 31], [51, 28.8]),
    line(INK, 1.1, [41, 33], [52, 33]),
  ];
  const open = mood === "idle" || mood === "work";
  const iris = c.iris ?? MINT;
  if (open && !wide) {
    parts.push(
      cut(iris, ["M", 16, 25], ["Q", 23, 21, 28, 30], ["Q", 20, 33, 16, 25]),
      cut(iris, ["M", 32, 29], ["Q", 36, 21, 44, 24], ["Q", 41, 32, 32, 29]),
    );
  }
  const eyes: Eye = [];
  if (open && wide) eyes.push({ fill: iris, rx: 5, ry: 5 });
  eyes.push({
    fill: !open && (c.base === SOOT || tall) ? iris : INK,
    rx: wide ? 1.9 : 1.5, ry: wide ? 3.6 : 3, dx: tall ? 0.7 : 0,
  });
  const apart = wide ? 8.5 : 7.5;
  parts.push(...eye(mood, [AX - apart, 27], eyes, -1, true), ...eye(mood, [AX + apart, 27], eyes, 1, true));
  return parts;
}

function dogPortrait(id: CoatId, c: Coat, mood: Mood): Shape[] {
  const { ears } = c.build;
  const parts: Shape[] = [cut(c.base, ["M", 16, 59], ["Q", 29, 45, 25, 34], ["L", 37, 33], ["Q", 35, 42, 52, 59])];
  if (ears === "drop" || ears === "tipped") {
    parts.push(cut(c.base, ["M", 14, 31], ["Q", 17, 14, 31, 17], ["Q", 47, 15, 46, 32], ["Q", 40, 42, 23, 40]));
    if (ears === "tipped") {
      parts.push(...both(polygon(SOOT, [21, 17], [9, 25], [16, 24], [19, 30], [25, 18])));
    } else {
      const ear = c.ear ?? SOOT;
      parts.push(
        cut(ear, ["M", 21, 19], ["Q", 10, 19, 9, 38], ["L", 16, 35]),
        id === "golden"
          ? cut(ear, ["M", 38, 18], ["C", 48, 14, 58, 40, 45, 40], ["Q", 38, 39, 38, 18])
          : polygon(ear, [38, 18], [47, 22], [51, 35], [44, 41], [38, 29]),
      );
    }
  } else {
    const big = ears === "big";
    parts.push(cut(c.base, ["M", 13, big ? 11 : 15], ["L", 25, 19], ["L", 34, 18], ["L", 43, big ? 10 : 13],
      ["L", 47, 31], ["Q", 43, 42, 23, 41], ["L", 14, 33]));
  }
  const muzzle = id === "rottweiler" ? TAN : id === "shepherd" ? SEAL : CREAM;
  parts.push(
    ...c.markings,
    cut(muzzle, ["M", 13, 33], ["L", 26, 30.5], ["L", 39, 35], ["Q", 32, 45, 18, 39]),
    polygon(INK, [13, 31], [23, 31], [19, 36]),
    ...collar(c),
  );
  if (c.tongue && mood !== "error" && mood !== "sleep") {
    parts.push(polygon(CORAL, [23, 37], [30, 36], [28, 42], [24, 43]));
  }
  if (mood !== "error") {
    parts.push({ kind: "path", stroke: INK, width: 1.5, d: [["M", 20, 36], ["Q", 25, 39, 31, 35]] });
  }
  for (const side of [-1, 1] as const) {
    const iris = id === "husky" ? (side < 0 ? SKY : TAN) : c.iris;
    const layers: Eye = [{ fill: c.base === SOOT ? CREAM : INK, rx: 2.25, ry: 2.65 }];
    if (iris && (mood === "idle" || mood === "work")) {
      layers[0] = { fill: iris, rx: 3.7, ry: 3.7 };
      layers.push({ fill: INK, rx: 1.9, ry: 2.4 });
    }
    parts.push(...eye(mood, [29 + side * 6.5, 26.5], layers, side));
  }
  return parts;
}

const PIPS = new Map<string, Shape[]>();

/** Ordered like the live canvas layers. Each pose is shared by every avatar using it. */
export function pip(mood: Mood = "idle", coat: CoatId = "ghost"): Shape[] {
  const key = `${mood}:${coat}`;
  let shapes = PIPS.get(key);
  if (!shapes) {
    const c: Coat = COATS[coat];
    if (c.style === "classic") {
      shapes = classicCat(mood);
    } else {
      const portrait = c.species === "cat" ? catPortrait(c, mood) : dogPortrait(coat, c, mood);
      shapes = [silhouette(coat), ...backdrop(c), ...portrait];
    }
    PIPS.set(key, shapes);
  }
  return shapes;
}

// ── Headphones ──────────────────────────────────────────────────────────────
//
// The headphones are an object Pip puts on, not more of Pip: they never take
// the outline's color. Each part names a role, which `headphonePalette` turns
// into a color for the coat and the appearance, so they read on every coat
// against either background.

/** The shell: the headband and the cups' outer housing. */
export const HEADPHONE_SHELL = "headphone-shell";
/** The cushion on each cup's inner side, against the head. */
export const HEADPHONE_PAD = "headphone-pad";
/** The deep edge round the shell: what sets it off a light coat or background. */
export const HEADPHONE_RIM = "headphone-rim";

/** The appearance a palette is for. */
export type Scheme = "light" | "dark";

/** One set of headphone colors: the shell, its rim, the cushion, and the note that drifts by the ear. */
export interface HeadphonePalette {
  shell: string;
  rim: string;
  pad: string;
  note: string;
}

/**
 * Which colorway a coat wears: the brand's indigo by default; a brighter
 * indigo where the cups sit on a dark head (soot, seal), so the shell stands
 * off the fur; and coral on the blue-grey coats, which indigo would melt into.
 */
const HEADPHONE_TONE: Partial<Record<CoatId, "brand" | "night" | "warm">> = {
  blue: "warm",
  husky: "warm",
  cow: "night",
  calico: "night",
  black: "night",
  siamese: "night",
  border: "night",
  shepherd: "night",
  rottweiler: "night",
  dalmatian: "night",
};

const HEADPHONE_COLORS: Record<Scheme, Record<"brand" | "night" | "warm", Omit<HeadphonePalette, "note">>> = {
  light: {
    brand: { shell: "#3D5AF1", rim: "#0F1A5C", pad: "#DDE4FF" },
    night: { shell: "#6A84FF", rim: "#121C66", pad: "#E9EDFF" },
    warm: { shell: "#F06C52", rim: "#4A140B", pad: "#FFE4DC" },
  },
  dark: {
    brand: { shell: "#7690FF", rim: "#121C66", pad: "#E4E9FF" },
    night: { shell: "#91A6FF", rim: "#121C66", pad: "#EEF1FF" },
    warm: { shell: "#FF8C74", rim: "#4A140B", pad: "#FFE9E2" },
  },
};

const PHONE_PALETTES = new Map<string, HeadphonePalette>();

/** The headphones' colors for a coat in an appearance; the note takes the shell's. */
export function headphonePalette(coat: CoatId, scheme: Scheme): HeadphonePalette {
  const key = `${coat}:${scheme}`;
  let palette = PHONE_PALETTES.get(key);
  if (!palette) {
    const colors = HEADPHONE_COLORS[scheme][HEADPHONE_TONE[coat] ?? "brand"];
    PHONE_PALETTES.set(key, (palette = { ...colors, note: colors.shell }));
  }
  return palette;
}

/** A headphone part's color, or `undefined` for a paint that is not one. */
export function headphonePaint(paint: Paint, palette: HeadphonePalette): string | undefined {
  if (paint === HEADPHONE_SHELL) return palette.shell;
  if (paint === HEADPHONE_RIM) return palette.rim;
  if (paint === HEADPHONE_PAD) return palette.pad;
  return undefined;
}

/** A rounded vertical capsule centered at `(cx, cy)` with half-sizes `(rx, ry)`. */
function capsule(cx: number, cy: number, rx: number, ry: number, fill: Paint, stroke?: Paint, width?: number): Path {
  const r = Math.min(rx, ry);
  const k = r * 0.5523;
  const top = cy - ry;
  const bot = cy + ry;
  const straight = ry - r;
  return {
    kind: "path",
    fill,
    ...(stroke ? { stroke, width } : {}),
    d: [
      ["M", cx - rx, cy - straight],
      ["C", cx - rx, cy - straight - k, cx - k, top, cx, top],
      ["C", cx + k, top, cx + rx, cy - straight - k, cx + rx, cy - straight],
      ["L", cx + rx, cy + straight],
      ["C", cx + rx, cy + straight + k, cx + k, bot, cx, bot],
      ["C", cx - k, bot, cx - rx, cy + straight + k, cx - rx, cy + straight],
      ["Z"],
    ],
  };
}

/** The cups' outer housing, half-width and half-height. */
export const CUP = { rx: 2.5, ry: 4.4, rim: 1.3 } as const;

const PHONES = new Map<CoatId, { back: Path[]; front: Path[] }>();

/**
 * The listening companion's headphones, fitted to a coat's head: `back` is
 * the headband (its rim, then its shell), drawn behind the portrait so upright
 * ears stand in front of it (and over a drop-eared dog's dome); `front` is
 * each cup's housing with its cushion on the head side, drawn over the body
 * and the hanging ears — at the temples, clear of the cat's whiskers. Apart
 * from `pip()`, so the exported poses stay unadorned. Memoized by coat; treat the
 * result as read-only.
 */
export function headphones(coat: CoatId = "ghost"): { back: Path[]; front: Path[] } {
  let fitted = PHONES.get(coat);
  if (fitted) return fitted;
  const { ears, h } = COATS[coat].build;
  const drop = ears === "drop";
  const cupDx = drop ? h + 4.4 : h + 2;
  // A cat's cups end above the whiskers at y = 28.8.
  const cupY = drop ? 24.4 : 22.4;
  // As high as the entrance's lift leaves room for: the band clears the crown with air to spare.
  const apexY = 10.5;
  const startY = cupY - 2.4;
  // Two symmetric cubic halves meeting level at `(AX, apexY)`.
  const arc: Cmd[] = [
    ["M", AX - cupDx, startY],
    ["C", AX - cupDx * 0.96, apexY + 1.2, AX - cupDx * 0.48, apexY, AX, apexY],
    ["C", AX + cupDx * 0.48, apexY, AX + cupDx * 0.96, apexY + 1.2, AX + cupDx, startY],
  ];
  const back: Path[] = [
    { kind: "path", stroke: HEADPHONE_RIM, width: 3.2, d: arc },
    { kind: "path", stroke: HEADPHONE_SHELL, width: 2, d: arc },
  ];
  const cx = AX + cupDx;
  const front = [
    ...both(capsule(cx, cupY, CUP.rx, CUP.ry, HEADPHONE_SHELL, HEADPHONE_RIM, CUP.rim)),
    ...both(capsule(cx - 1.25, cupY, 0.95, CUP.ry - 1.3, HEADPHONE_PAD)),
  ];
  PHONES.set(coat, (fitted = { back, front }));
  return fitted;
}

/** Pip's bounds on the grid, outline included: the full width, y 7–57. */
export const BOUNDS = { x: 0, y: 7, w: 64, h: 50 } as const;

/** A path as SVG path data. */
export const svgPath = (d: Cmd[]) => d.map(([op, ...n]) => op + n.map((v) => +(+v).toFixed(2)).join(" ")).join("");
