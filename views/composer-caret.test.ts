import { expect, test } from "nsh/test";
import { COMPOSER_CARET_WIDTH, composerCaretLeft } from "./Composer";

test("an IME full-line caret rect still renders as a hairline at the line end", () => {
  const left = composerCaretLeft({ origin: { x: 12, y: 8 }, size: { width: 320, height: 18 } }, 360);
  expect(COMPOSER_CARET_WIDTH).toBeLessThanOrEqual(2);
  expect(left).toBe(332);
  expect(left).toBeGreaterThan(300);
});

test("the caret position clamps inside the visible input width", () => {
  const left = composerCaretLeft({ origin: { x: 12, y: 8 }, size: { width: 320, height: 18 } }, 300);
  expect(left).toBe(300 - COMPOSER_CARET_WIDTH);
});
