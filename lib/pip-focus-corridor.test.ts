import { expect, test } from "nsh/test";
import { computePipFocusCorridor, PIP_FOCUS_MIN_CORRIDOR_HEIGHT } from "./pip-focus-corridor";

const base = {
  paneWidth: 800,
  paneHeight: 800,
  rawX: 100,
  rawY: 220,
  rawWidth: 320,
  rawHeight: 80,
  naturalHeight: 80,
  topChromeBottom: 51,
  desktop: true,
} as const;

test("reply mode uses the desktop persona-header corridor and live composer clearance", () => {
  const geometry = computePipFocusCorridor({ ...base, mode: "reply", composerFootHeight: 112 });
  expect(geometry.corridorTop).toBe(104);
  expect(geometry.corridorBottom).toBe(800 - 112 - 20);
  expect(geometry.corridorHeight).toBe(564);
});

test("reply mode on mobile starts sixteen points below the top bar", () => {
  const geometry = computePipFocusCorridor({ ...base, mode: "reply", desktop: false, topChromeBottom: 96, composerFootHeight: 70 });
  expect(geometry.corridorTop).toBe(112);
  expect(geometry.corridorBottom).toBe(710);
});

test("long-press mode reserves the floating tapback capsule on desktop", () => {
  const geometry = computePipFocusCorridor({ ...base, mode: "longPress", bottomSafeArea: 0 });
  expect(geometry.corridorTop).toBe(51 + 12 + 40 + 10);
  expect(geometry.corridorBottom).toBe(772);
});

test("long-press mode on mobile measures the capsule from the safe-area top", () => {
  const geometry = computePipFocusCorridor({ ...base, mode: "longPress", desktop: false, safeAreaTop: 47, topChromeBottom: 103, bottomSafeArea: 34 });
  expect(geometry.corridorTop).toBe(47 + 12 + 40 + 10);
  expect(geometry.corridorBottom).toBe(800 - 34 - 28);
});

test("an optional bottom menu replaces the long-press footer reservation with menu clearance", () => {
  const geometry = computePipFocusCorridor({ ...base, mode: "longPress", bottomSafeArea: 20, menuHeight: 116 });
  expect(geometry.corridorBottom).toBe(800 - 20 - 16 - 116 - 10);
});

test("the corridor never shrinks below the minimum usable height", () => {
  const geometry = computePipFocusCorridor({ ...base, mode: "reply", paneHeight: 180, composerFootHeight: 100 });
  expect(geometry.corridorBottom).toBe(60);
  expect(geometry.corridorHeight).toBe(PIP_FOCUS_MIN_CORRIDOR_HEIGHT);
  expect(Number.isFinite(geometry.targetY)).toBe(true);
});

test("a bubble already inside the corridor does not move", () => {
  const geometry = computePipFocusCorridor({ ...base, mode: "reply", composerFootHeight: 100, rawY: 220, naturalHeight: 90 });
  expect(geometry.overflowing).toBe(false);
  expect(geometry.targetY).toBe(220);
  expect(geometry.deltaY).toBe(0);
  expect(geometry.targetHeight).toBe(90);
  expect(geometry.initialScrollY).toBe(0);
});

test("a fitting bubble clamps upward and downward with the minimum possible movement", () => {
  const up = computePipFocusCorridor({ ...base, mode: "reply", composerFootHeight: 100, rawY: 80, naturalHeight: 90 });
  expect(up.targetY).toBe(up.corridorTop);
  expect(up.deltaY).toBe(up.corridorTop - 80);

  const down = computePipFocusCorridor({ ...base, mode: "reply", composerFootHeight: 100, rawY: 700, naturalHeight: 90 });
  expect(down.targetY).toBe(down.corridorBottom - 90);
  expect(down.deltaY).toBe(down.targetY - 700);
});

test("lift scale is adaptive: ordinary bubbles lift more, tall fitting bubbles less", () => {
  const small = computePipFocusCorridor({ ...base, mode: "reply", composerFootHeight: 100, naturalHeight: 100 });
  expect(small.liftScale).toBe(1.025);

  const corridorHeight = small.corridorHeight;
  const boundary = computePipFocusCorridor({ ...base, mode: "reply", composerFootHeight: 100, naturalHeight: corridorHeight * 0.65 });
  expect(boundary.liftScale).toBe(1.025);

  const tall = computePipFocusCorridor({ ...base, mode: "reply", composerFootHeight: 100, naturalHeight: corridorHeight * 0.65 + 0.5 });
  expect(tall.liftScale).toBe(1.01);
});

test("an overflowing bubble locks to the corridor top and height without scaling", () => {
  const geometry = computePipFocusCorridor({ ...base, mode: "reply", composerFootHeight: 100, rawY: 500, naturalHeight: 900 });
  expect(geometry.overflowing).toBe(true);
  expect(geometry.targetY).toBe(geometry.corridorTop);
  expect(geometry.targetHeight).toBe(geometry.corridorHeight);
  expect(geometry.liftScale).toBe(1);
});

test("the initial inner scroll anchor preserves top, middle, and bottom reading positions", () => {
  const input = { ...base, mode: "reply" as const, composerFootHeight: 100, naturalHeight: 900 };
  const first = computePipFocusCorridor(input);
  const top = computePipFocusCorridor({ ...input, rawY: first.corridorTop + 20 });
  expect(top.initialScrollY).toBe(0);

  const middle = computePipFocusCorridor({ ...input, rawY: first.corridorTop - 137 });
  expect(middle.initialScrollY).toBe(137);

  const bottom = computePipFocusCorridor({ ...input, rawY: -1000 });
  expect(bottom.initialScrollY).toBe(900 - bottom.corridorHeight);
});

test("the tapback capsule aligns to the bubble edge and clamps inside the pane", () => {
  const left = computePipFocusCorridor({ ...base, mode: "longPress", side: "left", rawX: 96, rawWidth: 300, tapbackWidth: 220 });
  expect(left.tapbackX).toBe(96);
  expect(left.tapbackTop).toBe(left.targetY - 10 - 40);

  const right = computePipFocusCorridor({ ...base, mode: "longPress", side: "right", rawX: 420, rawWidth: 300, tapbackWidth: 220 });
  expect(right.tapbackX).toBe(500);

  const clampedLeft = computePipFocusCorridor({ ...base, mode: "longPress", side: "left", rawX: 2, tapbackWidth: 220 });
  expect(clampedLeft.tapbackX).toBe(12);
  const clampedRight = computePipFocusCorridor({ ...base, mode: "longPress", side: "right", rawX: 760, rawWidth: 100, tapbackWidth: 220 });
  expect(clampedRight.tapbackX).toBe(800 - 12 - 220);
});
