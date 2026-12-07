import { expect, test } from "nsh/test";
import { edgeFadeMask, transcriptMask } from "./scroll-mask";

test("no hidden content means no mask", () => {
  expect(edgeFadeMask(120, 0, 0)).toBeUndefined();
  expect(edgeFadeMask(120, -4, -8)).toBeUndefined();
  expect(edgeFadeMask(0, 20, 20)).toBeUndefined();
});

test("content below fades the foot while the head stays whole", () => {
  const mask = edgeFadeMask(120, 0, 120)!;
  expect(mask.startsWith("linear-gradient(to bottom, #000000ff 0px")).toBe(true);
  expect(mask.endsWith("#00000000 120px)")).toBe(true);
});

test("content in both directions fades both ends, proportionally at first", () => {
  const mask = edgeFadeMask(120, 6, 6)!;
  expect(mask.startsWith("linear-gradient(to bottom, #00000080 0px")).toBe(true);
  expect(mask.endsWith("#00000080 120px)")).toBe(true);
});

test("reaching an end lifts that end's fade", () => {
  const top = edgeFadeMask(120, 12, 30)!;
  expect(top.startsWith("linear-gradient(to bottom, #00000000 0px")).toBe(true);
  const bottom = edgeFadeMask(120, 30, 0)!;
  expect(bottom.endsWith("#000000ff 120px)")).toBe(true);
});

test("the fade never takes more than a third of a short viewport", () => {
  const mask = edgeFadeMask(36, 12, 12)!;
  expect(mask).toContain("#000000ff 12px");
  expect(mask).toContain("#000000ff 24px");
});

test("custom gain and depth tune the fade without changing the defaults", () => {
  const tuned = edgeFadeMask(120, 7, 7, { depth: 18, gain: 14 })!;
  expect(tuned.startsWith("linear-gradient(to bottom, #00000080 0px")).toBe(true);
  expect(tuned).toContain("#000000ff 18px");
  expect(tuned).toContain("#000000ff 102px");

  // Hidden amounts below half the custom gain still leave some ink at the edge;
  // the stock 12pt gain would already have reached half alpha at 6pt.
  const stock = edgeFadeMask(120, 6, 0)!;
  const custom = edgeFadeMask(120, 6, 0, { depth: 18, gain: 14 })!;
  expect(stock.startsWith("linear-gradient(to bottom, #00000080 0px")).toBe(true);
  expect(custom.startsWith("linear-gradient(to bottom, #00000092 0px")).toBe(true);
});


test("desktop transcriptMask ramps top veil from 0px to veil height and feeds glass at the foot", () => {
  const coding = transcriptMask(780, 56, 56, true, 0, true);
  expect(coding.startsWith("linear-gradient(to bottom, #00000000 0px")).toBe(true);
  expect(coding).toContain("#000000ff 56px");
  // Foot: alpha 1 at height - (edge + 6) = 718, alpha 0.4 (#66) at height - (edge - 14) = 738, alpha 0 at height - 6 = 774.
  expect(coding).toContain("#000000ff 718px");
  expect(coding).toContain("#00000066 738px");
  expect(coding.endsWith("#00000000 774px)")).toBe(true);

  const persona = transcriptMask(780, 84, 48, true, 0, true);
  expect(persona.startsWith("linear-gradient(to bottom, #00000000 0px")).toBe(true);
  expect(persona).toContain("#000000ff 84px");

  // Mobile branch preserves the phone safe-area fade.
  const mobile = transcriptMask(844, 100, 60, true, 12, false);
  expect(mobile.startsWith("linear-gradient(to bottom, #00000000 102px")).toBe(true);
  expect(mobile).toContain("#000000ff 136px");
});
