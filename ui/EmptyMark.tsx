import { Canvas, colorScheme, Path2D, token } from "nsh";
import type { CanvasRenderingContext2D } from "nsh";

export type EmptyMarkKind = "memory" | "automation" | "search" | "archive";

const GRID = 48;
const TAU = Math.PI * 2;
const MEMORY_OUTLINE =
  "M14 7.5h13l8.5 8.5v23.5a2.5 2.5 0 0 1-2.5 2.5H14a2.5 2.5 0 0 1-2.5-2.5V10a2.5 2.5 0 0 1 2.5-2.5zM27 7.5v8.5h8.5";
const ARCHIVE_OUTLINE =
  "M9.5 11.5h29v7.5h-29zM12.5 19v16.5a2.5 2.5 0 0 0 2.5 2.5h18a2.5 2.5 0 0 0 2.5-2.5V19M20 25.5h8";

const ACCENT = {
  memory: "pi-yellow",
  automation: "pi-blue",
  search: "pi-coral",
} as const;

const paths = new Map<string, Path2D>();
const path = (d: string) => {
  let made = paths.get(d);
  if (!made) {
    made = new Path2D(d);
    paths.set(d, made);
  }
  return made;
};

function strokeCircle(cx: CanvasRenderingContext2D, x: number, y: number, radius: number) {
  cx.beginPath();
  cx.arc(x, y, radius, 0, TAU);
  cx.stroke();
}

function fillDot(cx: CanvasRenderingContext2D, x: number, y: number, radius: number, color: (typeof ACCENT)[keyof typeof ACCENT]) {
  cx.fillStyle = token(color);
  cx.beginPath();
  cx.arc(x, y, radius, 0, TAU);
  cx.fill();
}

/**
 * The mascot-independent empty-state marks: large single-weight ink geometry,
 * one quiet risograph accent at most, and no clock, copy, or image asset.
 */
export function EmptyMark(props: { kind: EmptyMarkKind; size?: number; class?: string; testID?: string }) {
  const size = () => props.size ?? GRID;
  return (
    <Canvas
      testID={props.testID}
      class={props.class}
      style={{ width: size(), height: size() }}
      accessibilityElementsHidden
      draw={(cx, { width }) => {
        colorScheme();
        cx.scale(width / GRID, width / GRID);
        cx.strokeStyle = token("pip-line");
        cx.lineWidth = 1.5;
        cx.lineCap = "round";
        cx.lineJoin = "round";

        switch (props.kind) {
          case "memory":
            cx.stroke(path(MEMORY_OUTLINE));
            fillDot(cx, 19, 28, 2.4, ACCENT.memory);
            break;
          case "automation":
            strokeCircle(cx, 24, 24, 14.5);
            cx.beginPath();
            cx.moveTo(24, 24);
            cx.lineTo(30.5, 17.5);
            cx.stroke();
            fillDot(cx, 24, 24, 2.35, ACCENT.automation);
            break;
          case "search":
            strokeCircle(cx, 21, 21, 10.5);
            cx.beginPath();
            cx.moveTo(28.5, 28.5);
            cx.lineTo(35.5, 35.5);
            cx.stroke();
            fillDot(cx, 21, 21, 2.15, ACCENT.search);
            break;
          case "archive":
            cx.stroke(path(ARCHIVE_OUTLINE));
            break;
        }
      }}
    />
  );
}
