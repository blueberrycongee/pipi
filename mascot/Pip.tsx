import { Canvas, cleanup, colorScheme, computed, createAnimatedValue, createMotion, effect, reduceMotion, signal, token, untracked, View } from "nsh";
import type { AnimatedValue, CanvasRenderingContext2D, Motion, MotionName, MotionSpec } from "nsh";
import { acquireListeningHost, systemMusicPlaying } from "../store/music";
import { pipCoat, pipListeningCompanion } from "../store/prefs";
import { appForeground, BREATH_MS, EASING, LayerActive } from "../ui/motion";
import { SurfaceActiveContext } from "../views/PipAdornments";
import { avatarFrame, BOUNDS, HEADPHONE_PAD, HEADPHONE_RIM, HEADPHONE_SHELL, headphonePaint, headphonePalette, headphones, LINE_PAINT, pip, silhouette, tailPivot, type CoatId, type Ellipse, type Mood, type Paint, type Path, type Shape } from "./geometry";

export type { CoatId, Mood } from "./geometry";

export type PipBlinkPlan = "none" | "once" | "loop";
export interface PipMotionPlan {
  blink: PipBlinkPlan;
  body?: MotionName | MotionSpec;
  wag?: { angle: number; duration: number; iterations: number | "infinite" };
}

export interface PipMotionProbe {
  lids: AnimatedValue;
  tail: AnimatedValue;
  body: Motion;
}

export type PipMotionEvent =
  | { type: "probe"; probe: PipMotionProbe }
  | { type: "rest" }
  | { type: "start"; mood: Mood; plan: PipMotionPlan; listening?: boolean };

let pipMotionObserver: ((event: PipMotionEvent) => void) | null = null;
export function _setPipMotionObserver(observer: ((event: PipMotionEvent) => void) | null) {
  pipMotionObserver = observer;
}

export function pipMotionPlan(mood: Mood, size: number): PipMotionPlan {
  switch (mood) {
    case "idle":
      return { blink: "none" };
    case "think":
      return {
        blink: "loop",
        body: { duration: 2200, iterations: "infinite", easing: "easeInOut", frameRate: 24, keyframes: { translateY: [0, -size * 0.045, 0], rotate: [0, -2.5, 0] } },
      };
    case "work":
      // Two bobs to the working labels' shared breath.
      return {
        blink: "none",
        body: { duration: BREATH_MS / 2, iterations: "infinite", easing: "easeInOut", frameRate: 20, keyframes: { translateY: [0, -size * 0.05, 0] } },
        wag: { angle: 0.35, duration: BREATH_MS / 2, iterations: "infinite" },
      };
    case "write":
      return {
        blink: "none",
        body: { duration: 300, iterations: "infinite", easing: "easeInOut", frameRate: 24, keyframes: { translateY: [0, -size * 0.015, 0] } },
        wag: { angle: 0.18, duration: 300, iterations: "infinite" },
      };
    case "happy":
      return {
        blink: "none",
        body: {
          duration: 620,
          keyframes: [
            { translateY: 0, scaleY: 1, scaleX: 1 },
            { offset: 0.18, translateY: 0, scaleY: 0.86, scaleX: 1.06, easing: "easeOut" },
            { offset: 0.5, translateY: -size * 0.2, scaleY: 1.06, scaleX: 0.97, easing: "easeIn" },
            { offset: 0.82, translateY: 0, scaleY: 0.92, scaleX: 1.04, easing: "easeOut" },
            { translateY: 0, scaleY: 1, scaleX: 1 },
          ],
        },
        wag: { angle: 0.4, duration: 310, iterations: 2 },
      };
    case "error":
      return { blink: "none", body: "headShake" };
    case "sleep":
      return {
        blink: "none",
        body: { duration: 4200, iterations: 1, easing: "easeInOut", keyframes: { scaleY: [1, 1.045, 1] } },
      };
  }
}

/** The smallest Pip that ever wears headphones: below it they are a smudge. */
export const LISTENING_MIN_SIZE = 44;
/** One bar of the listening nod: two beats at ~88 BPM. */
export const LISTEN_BAR_MS = 2720;
/** One drift of the note beside the ear. */
export const NOTE_CYCLE_MS = 3400;

/** An eighth note on a 12-unit grid: a tilted head, its stem and one soft flag. */
export function drawEighthNote(cx: CanvasRenderingContext2D, width: number, ink: string) {
  const k = width / 12;
  cx.scale(k, k);
  cx.beginPath();
  cx.ellipse(4.2, 9.2, 2.4, 1.7, -0.45, 0, Math.PI * 2);
  cx.fillStyle = ink;
  cx.fill();
  cx.beginPath();
  cx.moveTo(6.2, 8.8);
  cx.lineTo(6.2, 1.6);
  cx.bezierCurveTo(7.4, 3.4, 10, 3.8, 9.6, 6.6);
  cx.strokeStyle = ink;
  cx.lineWidth = 1.3;
  cx.lineCap = "round";
  cx.lineJoin = "round";
  cx.stroke();
}

/** Idle Pip listening along: a soft down-beat nod with a small lean, the backdrop keeping time at a third of work's swing. */
export function pipListeningMotionPlan(size: number): PipMotionPlan {
  const dip = size * 0.018;
  const lift = -size * 0.006;
  return {
    blink: "loop",
    body: {
      duration: LISTEN_BAR_MS,
      iterations: "infinite",
      frameRate: 24,
      keyframes: [
        { offset: 0, translateY: 0, rotate: 0, scaleY: 1, scaleX: 1, easing: "easeInOut" },
        { offset: 0.16, translateY: dip, rotate: -1.4, scaleY: 0.982, scaleX: 1.012, easing: "easeOut" },
        { offset: 0.36, translateY: lift, rotate: -0.6, scaleY: 1.006, scaleX: 0.996, easing: "easeInOut" },
        { offset: 0.5, translateY: 0, rotate: 0, scaleY: 1, scaleX: 1, easing: "easeInOut" },
        { offset: 0.66, translateY: dip, rotate: 1.4, scaleY: 0.982, scaleX: 1.012, easing: "easeOut" },
        { offset: 0.86, translateY: lift, rotate: 0.6, scaleY: 1.006, scaleX: 0.996, easing: "easeInOut" },
        { offset: 1, translateY: 0, rotate: 0, scaleY: 1, scaleX: 1 },
      ],
    },
    wag: { angle: 0.11, duration: LISTEN_BAR_MS, iterations: "infinite" },
  };
}

/** Traces path commands `d` onto `cx` (shared by the live and the still pose). */
const trace = (cx: CanvasRenderingContext2D, d: Extract<Shape, { kind: "path" }>["d"]) => {
  cx.beginPath();
  for (const c of d) {
    if (c[0] === "M") cx.moveTo(c[1], c[2]);
    else if (c[0] === "L") cx.lineTo(c[1], c[2]);
    else if (c[0] === "Q") cx.quadraticCurveTo(c[1], c[2], c[3], c[4]);
    else if (c[0] === "C") cx.bezierCurveTo(c[1], c[2], c[3], c[4], c[5], c[6]);
    else cx.closePath();
  }
};

/** Draws a single static shape (zero `AnimatedValue` reads, so the layer caches on the GPU). */
const drawShape = (cx: CanvasRenderingContext2D, shape: Shape, body: Path, paint: (p: Paint) => string) => {
  if (shape.kind === "ellipse") {
    cx.beginPath();
    cx.ellipse(shape.cx, shape.cy, shape.rx, shape.ry, 0, 0, Math.PI * 2);
    cx.fillStyle = paint(shape.fill);
    cx.fill();
    return;
  }
  if (shape.clip) {
    // A coat marking: only inside the body.
    cx.save();
    trace(cx, body.d);
    cx.clip();
  }
  trace(cx, shape.d);
  if (shape.fill) {
    cx.fillStyle = paint(shape.fill);
    cx.fill();
  }
  if (shape.stroke) {
    cx.strokeStyle = paint(shape.stroke);
    cx.lineWidth = shape.width ?? 2;
    cx.lineCap = "round";
    cx.lineJoin = "round";
    cx.stroke();
  }
  if (shape.clip) cx.restore();
};

/** Partitions `pip(mood, coat)` shapes into static GPU-composited layers: rotating backdrop, portrait, and blinking eye lids. */
function partitionPipShapes(shapes: readonly Shape[]): { wag: Path[]; body: Shape[]; lids: Ellipse[] } {
  const wag: Path[] = [];
  const body: Shape[] = [];
  const lids: Ellipse[] = [];
  for (const shape of shapes) {
    if (shape.kind === "path" && shape.wag) wag.push(shape);
    else if (shape.kind === "ellipse" && shape.lid) lids.push(shape);
    else body.push(shape);
  }
  return { wag, body, lids };
}

/** Test-only hook to substitute `pip(mood, coat)` shapes (e.g. a tailless coat). */
let pipShapesOverride: ((mood: Mood, coat: CoatId) => Shape[]) | null = null;
export function _setPipShapesForTest(override: ((mood: Mood, coat: CoatId) => Shape[]) | null) {
  pipShapesOverride = override;
}

/** Test-only: exposes compiled draw functions to assert zero AnimatedValue reads inside any Canvas draw callback. */
export function _pipStaticDrawAuditForTest() {
  return {
    liveSource: PipLive.toString(),
    stillSource: PipStill.toString(),
    drawShapeSource: drawShape.toString(),
    drawEighthNoteSource: drawEighthNote.toString(),
  };
}

const resolvePipShapes = (mood: Mood, coat: CoatId): Shape[] =>
  pipShapesOverride ? pipShapesOverride(mood, coat) : pip(mood, coat);

/**
 * Pip, drawn from `geometry.ts` on a canvas `size` points wide (its height
 * follows the art: 50/64 of the width).
 *
 * Each layer's drawing is recorded once per mood/coat with zero animated values
 * inside `draw()`, so CoreGraphics never re-rasterizes vector paths per frame.
 * Every motion (body bob/nod, backdrop swing, eye blink, headphone drop/fade, note
 * drift) runs strictly as GPU `CALayer` transforms and opacity. Idle Pip is
 * intentionally motionless: a foreground but inactive window must not keep the
 * compositor awake. `still` also draws active moods at rest, for marks that
 * should not move (a title bar, a list row). `coat` defaults to the one chosen
 * in Settings.
 *
 * `listening` (opt-in, for the large idle stages only, never under
 * `LISTENING_MIN_SIZE`): while the Mac plays music (`store/music.ts`) idle Pip
 * puts on headphones, nods along and a faint note drifts by its ear. Any real
 * mood takes over at once and the headphones come off.
 */
interface PipProps {
  size: number;
  mood?: Mood;
  coat?: CoatId;
  still?: boolean;
  listening?: boolean;
  class?: string;
  /** Fill a square avatar slot. Stickers keep their existing wider canvas. */
  avatar?: boolean;
}

export function Pip(props: PipProps) {
  // A still Pip is the settled frame of the live one, so it skips the whole
  // motion rig: no animated values, no effects, no blink or repaint timers.
  return (
    <If
      when={props.still ?? false}
      else={<PipLive avatar={props.avatar} size={props.size} mood={props.mood} coat={props.coat} listening={props.listening} class={props.class} />}
    >
      <PipStill avatar={props.avatar} size={props.size} mood={props.mood} coat={props.coat} class={props.class} />
    </If>
  );
}

/** A Pip that can move: static cached `<Canvas>` layers driven purely by GPU transforms and opacity. */
function PipLive(props: PipProps) {
  // How open the eyes are (1 open, 0 shut) and the backdrop's angle, in radians.
  const lids = createAnimatedValue(1);
  const tail = createAnimatedValue(0);
  const tailDeg = tail.mul(180 / Math.PI);
  const body = createMotion();
  const mood = () => props.mood ?? "idle";
  const coat = () => props.coat ?? pipCoat();
  const frame = () => (props.avatar ? avatarFrame(coat()) : BOUNDS);
  const scale = () => props.size / frame().w;
  const height = () => (props.size * frame().h) / frame().w;
  const probe = { lids, tail, body };
  pipMotionObserver?.({ type: "probe", probe });
  let blinkTimer: ReturnType<typeof setTimeout> | undefined;

  const layers = computed(() => partitionPipShapes(resolvePipShapes(mood(), coat())));
  const hasWag = computed(() => layers().wag.length > 0);
  const hasLids = computed(() => layers().lids.length > 0);
  const tailOrigin = computed((): [number, number] => {
    const [px, py] = tailPivot(coat());
    const f = frame();
    const s = scale();
    return [(px - f.x) * s, (py - f.y) * s];
  });
  const lidOrigin = computed((): [number, number] => {
    const cy = layers().lids[0]?.cy ?? 30.5;
    const f = frame();
    const s = scale();
    return [props.size / 2, (cy - f.y) * s];
  });

  // A canvas that lands inside a busy batch can lose its whole-picture
  // paint; re-sending the static drawings shortly after mount marks the full
  // layers again (fires twice total, never per frame).
  const repaint = signal(0);
  const repaintTimers = [300, 900].map((ms, i) => setTimeout(() => repaint.set(i + 1), ms));
  cleanup(() => repaintTimers.forEach(clearTimeout));

  const blinkOnce = () => {
    blinkTimer = undefined;
    void lids.keyframes([1, 0.08, 1], { duration: 170, easing: "easeInOut" });
  };
  let blinkGap = 2600;
  const blinkLoop = () => {
    blinkTimer = undefined;
    void lids.keyframes([1, 0.08, 1], { duration: 170, easing: "easeInOut" });
    blinkTimer = setTimeout(blinkLoop, blinkGap + Math.random() * 3200);
  };

  const rest = () => {
    clearTimeout(blinkTimer);
    blinkTimer = undefined;
    void lids.stop();
    void tail.stop();
    body.stop();
    lids.set(1);
    tail.set(0);
    body.reset();
    pipMotionObserver?.({ type: "rest" });
  };

  const layerActive = LayerActive();
  const surfaceActive = SurfaceActiveContext().active;

  // Listening: anything that silences Pip, then any real mood, comes first.
  const silenced = () => props.still || reduceMotion() || !appForeground() || !layerActive() || !surfaceActive();
  const canListen = computed(
    () => Boolean(props.listening) && props.size >= LISTENING_MIN_SIZE && mood() === "idle" && !silenced() && pipListeningCompanion(),
  );
  const listening = computed(() => canListen() && systemMusicPlaying());
  // Only a Pip that could wear the headphones asks for the poll.
  effect(() => {
    if (canListen()) return acquireListeningHost();
  });

  effect(() => {
    const now = mood();
    const size = props.size;
    const foreground = appForeground();
    const active = layerActive() && surfaceActive();
    const along = listening();
    const wag = hasWag();
    const canBlink = hasLids();
    rest();
    if (props.still || reduceMotion() || !foreground || !active) return;
    const plan = along ? pipListeningMotionPlan(size) : pipMotionPlan(now, size);
    pipMotionObserver?.({ type: "start", mood: now, plan, ...(along ? { listening: true } : {}) });
    blinkGap = along ? 4400 : 2600;
    if (canBlink) {
      if (plan.blink === "once") blinkTimer = setTimeout(blinkOnce, 1200 + Math.random() * 2000);
      else if (plan.blink === "loop") blinkTimer = setTimeout(blinkLoop, along ? 3000 : 2000);
    }
    if (plan.wag && wag) {
      const { angle, duration, iterations } = plan.wag;
      tail.keyframes([0, -angle, 0, angle * 0.6, 0], { duration, easing: "easeInOut", iterations, frameRate: 24 });
    }
    if (plan.body) body.play(plan.body);
  });
  cleanup(rest);

  // The headphones (their own static canvases behind/in front of the body,
  // faded and lowered on the GPU by `phones`) and the note beside the ear:
  // mounted only while worn, so a Pip at rest keeps minimal layers.
  const phones = createAnimatedValue(0);
  const phonesDrop = phones.interpolate({ inputRange: [0, 1], outputRange: [-1.8, 0] });
  const phonesDropPx = computed(() => phonesDrop.mul(scale()));
  const noteGate = createAnimatedValue(0);
  const notePhase = createAnimatedValue(0);
  const phonesMounted = signal(false);
  let phonesTimer: ReturnType<typeof setTimeout> | undefined;
  const takeOff = () => {
    clearTimeout(phonesTimer);
    phonesTimer = undefined;
    void phones.stop();
    void noteGate.stop();
    void notePhase.stop();
    phones.set(0);
    noteGate.set(0);
    notePhase.set(0);
    phonesMounted.set(false);
  };
  effect(() => {
    const on = listening();
    const hard = silenced() || !props.listening || props.size < LISTENING_MIN_SIZE;
    const working = mood() !== "idle";
    untracked(() => {
      clearTimeout(phonesTimer);
      phonesTimer = undefined;
      if (on) {
        if (!phonesMounted()) {
          notePhase.set(0);
          void notePhase.keyframes([0, 1], { duration: NOTE_CYCLE_MS, easing: "linear", iterations: "infinite", frameRate: 20 });
        }
        phonesMounted.set(true);
        void phones.timing(1, { duration: 260, easing: EASING.signature });
        void noteGate.timing(1, { duration: 240, delay: 100, easing: EASING.entrance });
        return;
      }
      if (!phonesMounted()) return;
      if (hard) return takeOff();
      // A real mood takes them off briskly; music that stopped, gently.
      void phones.timing(0, { duration: working ? 140 : 180, easing: EASING.exit });
      void noteGate.timing(0, { duration: working ? 120 : 160, easing: EASING.exit });
      phonesTimer = setTimeout(takeOff, working ? 150 : 190);
    });
  });
  cleanup(takeOff);
  const noteSize = Math.round(Math.max(9, Math.min(14, props.size * 0.145)));
  const noteRise = -props.size * 0.13;
  const noteStyle = {
    position: "absolute" as const,
    left: props.size * 0.77,
    top: -props.size * 0.04,
    width: noteSize,
    height: noteSize,
    opacity: notePhase.interpolate({ inputRange: [0, 0.22, 0.62, 0.84, 1], outputRange: [0, 0.86, 0.7, 0, 0] }).mul(noteGate),
    transform: [
      { translateX: notePhase.interpolate({ inputRange: [0, 0.32, 0.65, 0.84, 1], outputRange: [0, 2.4, -1.2, 1.4, 1.4] }) },
      { translateY: notePhase.interpolate({ inputRange: [0, 0.84, 1], outputRange: [2, noteRise, noteRise] }) },
      { scale: notePhase.interpolate({ inputRange: [0, 0.25, 0.84, 1], outputRange: [0.78, 1, 0.92, 0.92] }) },
      { rotate: notePhase.interpolate({ inputRange: [0, 0.45, 0.84, 1], outputRange: ["-6deg", "5deg", "-3deg", "-3deg"] }) },
    ],
  };

  // The headphones' colors follow the coat and the appearance (`headphonePalette`), never the outline's.
  const phonesPalette = () => headphonePalette(coat(), colorScheme() === "dark" ? "dark" : "light");
  // The palette resolves only for the headphones' own parts — drawn only while
  // worn; every other paint is a coat color and passes through untouched.
  const paint = (p: Paint) => {
    if (p === LINE_PAINT) return token("pip-line");
    if (p !== HEADPHONE_SHELL && p !== HEADPHONE_RIM && p !== HEADPHONE_PAD) return p;
    return headphonePaint(p, phonesPalette()) ?? p;
  };

  const drawLayer = (cx: CanvasRenderingContext2D, width: number, items: readonly Shape[]) => {
    repaint();
    const f = frame();
    const s = width / f.w;
    cx.scale(s, s);
    cx.translate(-f.x, -f.y);
    const bodyPath = silhouette(coat());
    for (const shape of items) drawShape(cx, shape, bodyPath, paint);
  };

  return (
    <View class={props.class} style={{ width: props.size, height: height() }} accessibilityLabel="pipi" role="image">
      <View style={{ width: props.size, height: height(), transformOrigin: "bottom", transform: body.transform }}>
        <If when={hasWag()}>
          <Canvas
            testID="pip-tail"
            style={{
              position: "absolute",
              left: 0,
              top: 0,
              width: props.size,
              height: height(),
              transformOrigin: tailOrigin(),
              transform: [{ rotate: tailDeg }],
            }}
            draw={(cx, { width }) => drawLayer(cx, width, layers().wag)}
          />
        </If>
        <If when={phonesMounted()}>
          <Canvas
            testID="pip-phones-back"
            style={{
              position: "absolute",
              left: 0,
              top: 0,
              width: props.size,
              height: height(),
              opacity: phones,
              transform: [{ translateY: phonesDropPx() }],
            }}
            draw={(cx, { width }) => drawLayer(cx, width, headphones(coat()).back)}
          />
        </If>
        <Canvas
          testID="pip-body"
          style={{ position: "absolute", left: 0, top: 0, width: props.size, height: height() }}
          draw={(cx, { width }) => drawLayer(cx, width, layers().body)}
        />
        <If when={hasLids()}>
          <Canvas
            testID="pip-lids"
            style={{
              position: "absolute",
              left: 0,
              top: 0,
              width: props.size,
              height: height(),
              transformOrigin: lidOrigin(),
              transform: [{ scaleY: lids }],
            }}
            draw={(cx, { width }) => drawLayer(cx, width, layers().lids)}
          />
        </If>
        <If when={phonesMounted()}>
          <Canvas
            testID="pip-phones-front"
            style={{
              position: "absolute",
              left: 0,
              top: 0,
              width: props.size,
              height: height(),
              opacity: phones,
              transform: [{ translateY: phonesDropPx() }],
            }}
            draw={(cx, { width }) => drawLayer(cx, width, headphones(coat()).front)}
          />
        </If>
      </View>
      <If when={phonesMounted()}>
        <Canvas
          class="pointer-events-none"
          testID="pip-note"
          style={noteStyle}
          draw={(cx, { width }) => {
            drawEighthNote(cx, width, phonesPalette().note);
          }}
        />
      </If>
    </View>
  );
}

/**
 * A `still` Pip: the settled frame of the live pose — eyes open, backdrop at rest,
 * no headphones — drawn with none of the motion rig (no animated values, no
 * effects, no blink timers). It listens to nothing: `still` silences Pip, so
 * the headphones and the note can never be worn here.
 */
function PipStill(props: PipProps) {
  // A canvas that lands inside a busy batch can lose its whole-picture paint;
  // re-sending the drawing shortly after mount marks the full layer again.
  const repaint = signal(0);
  const repaintTimers = [300, 900].map((ms, i) => setTimeout(() => repaint.set(i + 1), ms));
  cleanup(() => repaintTimers.forEach(clearTimeout));
  // Going away, a still Pip reports at rest, as the live one's `cleanup(rest)` does.
  cleanup(() => pipMotionObserver?.({ type: "rest" }));

  // No paint is ever a headphone part here, so no palette is ever resolved.
  const paint = (p: Paint) => (p === LINE_PAINT ? token("pip-line") : p);
  const coat = () => props.coat ?? pipCoat();
  const frame = () => (props.avatar ? avatarFrame(coat()) : BOUNDS);
  const height = () => (props.size * frame().h) / frame().w;

  return (
    <View class={props.class} style={{ width: props.size, height: height() }} accessibilityLabel="pipi" role="image">
      <Canvas
        style={{ width: props.size, height: height(), transformOrigin: "bottom" }}
        draw={(cx, { width }) => {
          repaint();
          const activeCoat = coat();
          const f = props.avatar ? avatarFrame(activeCoat) : BOUNDS;
          const s = width / f.w;
          cx.scale(s, s);
          cx.translate(-f.x, -f.y);
          const body = silhouette(activeCoat);
          for (const shape of resolvePipShapes(props.mood ?? "idle", activeCoat)) drawShape(cx, shape, body, paint);
        }}
      />
    </View>
  );
}
