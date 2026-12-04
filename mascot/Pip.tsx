import { Canvas, cleanup, createAnimatedValue, createMotion, effect, reduceMotion, signal, token, View } from "nsh";
import type { AnimatedValue, CanvasRenderingContext2D, Motion, MotionName, MotionSpec } from "nsh";
import { pipCoat } from "../store/prefs";
import { appForeground, BREATH_MS, LayerActive } from "../ui/motion";
import { SurfaceActiveContext } from "../views/PipAdornments";
import { BOUNDS, GRID, LINE_PAINT, pip, silhouette, tailPivot, type CoatId, type Mood, type Paint, type Path, type Shape } from "./geometry";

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
  | { type: "start"; mood: Mood; plan: PipMotionPlan };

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
      // A ghost does not walk: it bobs, and the tail keeps time — two bobs
      // to the working labels' shared breath, so every alive cue keeps one clock.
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

/**
 * Pip, drawn from `geometry.ts` on a canvas `size` points wide (its height
 * follows the art: 50/64 of the width).
 *
 * The drawing is recorded once per mood; everything that moves is an animated
 * value the platform reads while it draws, so active moods bob, wag and breathe
 * on the UI thread with none of the app's code running per frame. Idle Pip is
 * intentionally motionless: a foreground but inactive window must not keep the
 * compositor awake. `still` also draws active moods at rest, for marks that
 * should not move (a title bar, a list row). `coat` defaults to the one chosen
 * in Settings.
 */
export function Pip(props: { size: number; mood?: Mood; coat?: CoatId; still?: boolean; class?: string }) {
  // How open the eyes are (1 open, 0 shut) and the tail's angle about its root, in radians.
  const lids = createAnimatedValue(1);
  const tail = createAnimatedValue(0);
  const body = createMotion();
  const mood = () => props.mood ?? "idle";
  const probe = { lids, tail, body };
  pipMotionObserver?.({ type: "probe", probe });
  let blinkTimer: ReturnType<typeof setTimeout> | undefined;

  // A canvas that lands inside a busy batch can lose its whole-picture
  // paint; the platform then repaints only the animated band (the blink,
  // the wag) and Pip shows as one cropped strip. Re-sending the drawing
  // shortly after mount marks the full layer again.
  const repaint = signal(0);
  const repaintTimers = [300, 900].map((ms, i) => setTimeout(() => repaint.set(i + 1), ms));
  cleanup(() => repaintTimers.forEach(clearTimeout));

  const blinkOnce = () => {
    blinkTimer = undefined;
    void lids.keyframes([1, 0.08, 1], { duration: 170, easing: "easeInOut" });
  };
  const blinkLoop = () => {
    blinkTimer = undefined;
    void lids.keyframes([1, 0.08, 1], { duration: 170, easing: "easeInOut" });
    blinkTimer = setTimeout(blinkLoop, 2600 + Math.random() * 3200);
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
  effect(() => {
    const now = mood();
    const size = props.size;
    const foreground = appForeground();
    const active = layerActive() && surfaceActive();
    rest();
    if (props.still || reduceMotion() || !foreground || !active) return;
    const plan = pipMotionPlan(now, size);
    pipMotionObserver?.({ type: "start", mood: now, plan });
    if (plan.blink === "once") blinkTimer = setTimeout(blinkOnce, 1200 + Math.random() * 2000);
    else if (plan.blink === "loop") blinkTimer = setTimeout(blinkLoop, 2000);
    if (plan.wag) {
      const { angle, duration, iterations } = plan.wag;
      tail.keyframes([0, -angle, 0, angle * 0.6, 0], { duration, easing: "easeInOut", iterations, frameRate: 24 });
    }
    if (plan.body) body.play(plan.body);
  });
  cleanup(rest);

  const paint = (p: Paint) => (p === LINE_PAINT ? token("pip-line") : p);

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

  const draw = (cx: CanvasRenderingContext2D, shape: Shape, silhouette: Path) => {
    if (shape.kind === "ellipse") {
      // An eye closes about its own middle: the lids scale its height.
      cx.beginPath();
      cx.ellipse(shape.cx, shape.cy, shape.rx, shape.lid ? lids.mul(shape.ry) : shape.ry, 0, 0, Math.PI * 2);
      cx.fillStyle = paint(shape.fill);
      cx.fill();
      return;
    }
    if (shape.clip) {
      // A coat marking: only inside the body.
      cx.save();
      trace(cx, silhouette.d);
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

  const height = (props.size * BOUNDS.h) / GRID;
  return (
    <View class={props.class} style={{ width: props.size, height }} accessibilityLabel="pipi" role="image">
      <Canvas
        style={{ width: props.size, height, transformOrigin: "bottom", transform: body.transform }}
        draw={(cx, { width }) => {
          repaint();
          const scale = width / GRID;
          cx.scale(scale, scale);
          cx.translate(0, -BOUNDS.y);
          const coat = props.coat ?? pipCoat();
          const body = silhouette(coat);
          const pivot = tailPivot(coat);
          for (const shape of pip(mood(), coat)) {
            if (shape.kind !== "path" || !shape.wag) {
              draw(cx, shape, body);
              continue;
            }
            // The tail swings about its root, behind the body.
            cx.save();
            cx.translate(pivot[0], pivot[1]);
            cx.rotate(tail);
            cx.translate(-pivot[0], -pivot[1]);
            draw(cx, shape, body);
            cx.restore();
          }
        }}
      />
    </View>
  );
}
