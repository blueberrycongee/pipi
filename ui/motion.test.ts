import { expect, test } from "nsh/test";
import { Animated } from "nsh";
import {
  DURATION,
  isRowSeen,
  markRowsSeen,
  popupBlur,
  popupStyle,
  SMS_ENTRANCE_SPRING,
  useRowEntrance,
  useSmsBubbleEntrance,
} from "./motion";
import { COMPOSER_SURFACE } from "./styles";

/** The entrance spring, sampled off the curve the native driver runs and read as
 * the bubble's own scale: born at `bornScale`, landing at 1.
 * `side` picks which of the two iMessage entrances (the sent throw, the received
 * reply) — they are deliberately not the same spring. */
function entranceScale(side: "sent" | "received", fps = 60): { scales: number[]; peak: number; settleMs: number } {
  const { stiffness, damping, mass } = SMS_ENTRANCE_SPRING[side];
  const born = SMS_ENTRANCE_SPRING.bornScale[side];
  const scales = Animated.sampleSpring({ stiffness, damping, mass, from: 0, toValue: 1 }, fps).map(
    (v) => born + (1 - born) * v,
  );
  let settleMs = 0;
  scales.forEach((scale, i) => {
    if (Math.abs(scale - 1) > 0.005) settleMs = (i / fps) * 1000;
  });
  return { scales, peak: Math.max(...scales), settleMs };
}

test("a sent bubble is born at 70% and overshoots to ~104% as it lands", () => {
  expect(SMS_ENTRANCE_SPRING.bornScale.sent).toBe(0.7);
  const { peak, settleMs } = entranceScale("sent");
  // The reference figure is measured off the screen, so hold the peak, not the ratio.
  expect(peak).toBeGreaterThan(1.02);
  expect(peak).toBeLessThan(1.06);
  expect(Math.round(peak * 100) / 100).toBe(1.04);
  // "All of it inside 400ms."
  expect(settleMs).toBeLessThan(400);
});

test("the sent bubble is the bouncier of the two, and both rest inside 400ms", () => {
  const sent = entranceScale("sent");
  const received = entranceScale("received");
  expect(received.peak).toBeGreaterThan(0.99);
  expect(received.peak).toBeLessThan(1.01);
  expect(sent.peak - 1).toBeGreaterThan(received.peak - 1);
  expect(received.settleMs).toBeLessThan(sent.settleMs);
  expect(received.settleMs).toBeLessThan(400);
  expect(SMS_ENTRANCE_SPRING.bornScale.received).toBeLessThan(1);
});

test("an entrance springs size and place only — never width, which would re-wrap the words", () => {
  markRowsSeen([]);
  const style = useSmsBubbleEntrance(
    () => "bubble",
    () => "right",
  ) as Record<string, unknown>;
  const moves = (style.transform as Record<string, unknown>[]).map((entry) => Object.keys(entry)[0]);
  expect(moves.sort()).toEqual(["scale", "translateX", "translateY"]);
  for (const forbidden of ["width", "height", "maxWidth", "minWidth", "padding", "fontSize"]) {
    expect(forbidden in style).toBe(false);
  }
  // The bubble grows out of the corner it was thrown from, so that corner stays put.
  expect(style.transformOrigin).toBe("right bottom");
});

test("delegated SMS rows are claimed only by their bubble, not the outer row", () => {
  markRowsSeen([]);
  for (const [id, side] of [["user-live", "right"], ["reply#b0", "left"], ["reply#b1", "left"]] as const) {
    useRowEntrance(() => id, undefined, () => "delegate");
    expect(isRowSeen(id)).toBe(false);
    useSmsBubbleEntrance(() => id, () => side);
    expect(isRowSeen(id)).toBe(true);
  }
});

test("ordinary skipped rows still seed seen IDs and delegation preserves history seeds", () => {
  markRowsSeen(["history"]);
  useRowEntrance(() => "coding-prose", undefined, () => true);
  expect(isRowSeen("coding-prose")).toBe(true);
  useRowEntrance(() => "history", undefined, () => "delegate");
  expect(isRowSeen("history")).toBe(true);
});

test("composer focus stays within the 220ms state-transition budget", () => {
  expect(COMPOSER_SURFACE.split(" ")).toContain("duration-220");
  expect(COMPOSER_SURFACE.split(" ")).toContain("motion-reduce:transition-none");
});

test("popup entry uses the shared 120ms duration for every anchor", () => {
  for (const placement of ["top", "bottom", "left", "right"] as const) {
    for (const align of ["start", "center", "end"] as const) {
      expect(popupStyle(placement, align).transitionDuration).toBe(DURATION.instant);
      expect(popupStyle(placement, align).transitionDuration).toBe(120);
    }
  }
  expect(popupStyle().transitionDuration).toBe(120);
});

test("popup blur stays Apple-only so non-Apple backdrops never unmount", () => {
  expect(popupBlur("macos")).toBe("blur(2px)");
  expect(popupBlur("ios")).toBe("blur(2px)");
  expect(popupBlur("windows")).toBeUndefined();
  expect(popupBlur("linux")).toBeUndefined();
  expect(popupBlur("web")).toBeUndefined();
});
