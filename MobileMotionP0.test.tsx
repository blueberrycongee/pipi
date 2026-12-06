import { expect, test } from "nsh/test";
import { keyboardNetOcclusion, mobileComposerHomeInset, mobileRestFigureOf } from "./views/chat-scroll";

test("the phone composer's home-indicator inset is outside the keyboard track", () => {
  expect(mobileComposerHomeInset(34, 0)).toBe(26);
  expect(mobileComposerHomeInset(34, 336)).toBe(0);
  expect(mobileComposerHomeInset(0, 0)).toBe(4);
});

test("keyboard displacement is net of the composer's collapsed home inset", () => {
  expect(keyboardNetOcclusion(336, 336, 26)).toBe(310);
  expect(keyboardNetOcclusion(0, 0, 26)).toBe(0);
  expect(keyboardNetOcclusion(20, 20, 26)).toBe(0);
});

test("the mobile resting composer figure matches its fixed-padding border box", () => {
  expect(mobileRestFigureOf(false, 14)).toBe(115);
  expect(mobileRestFigureOf(true, 14)).toBe(65);
  expect(mobileRestFigureOf(false, 14, true)).toBe(60);
  expect(mobileRestFigureOf(true, 22, true)).toBe(60);
});
