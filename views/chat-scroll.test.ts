import { expect, test } from "nsh/test";
import { restFigureOf } from "./chat-scroll";

test("desktop persona rest figure is the 36pt message capsule plus its dock margin", () => {
  expect(restFigureOf(true, 12)).toBe(57);
  expect(restFigureOf(true, 14)).toBe(57);
  expect(restFigureOf(true, 22)).toBe(66);
});

test("desktop coding and persona rest figures share the exact same 36pt three-island height", () => {
  expect(restFigureOf(false, 12)).toBe(57);
  expect(restFigureOf(false, 14)).toBe(57);
  expect(restFigureOf(false, 22)).toBe(66);
});
