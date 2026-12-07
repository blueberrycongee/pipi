import { expect, test } from "nsh/test";
import { estimateUserBubbleMetrics } from "./user-lines";

// The SMS bubble estimate shares the throw animation's pre-layout target:
// compact 20px text lines plus the 7pt capsule padding above and below.
//
//   nsh test lib/user-lines.test.ts

test("estimated SMS bubble metrics use the 20px line grid and 14pt vertical padding", () => {
  const one = estimateUserBubbleMetrics("short", 518);
  expect(one.lines).toBe(1);
  expect(one.height).toBe(34);

  const three = estimateUserBubbleMetrics("one\ntwo\nthree", 518);
  expect(three.lines).toBe(3);
  expect(three.height).toBe(74);
});

test("estimated SMS bubble metrics accept the scaled bubble line height explicitly", () => {
  const scaled = estimateUserBubbleMetrics("one\ntwo", 518, 1.2857142857142858, false, 26);
  expect(scaled.height).toBe(2 * 26 + 14);
});
