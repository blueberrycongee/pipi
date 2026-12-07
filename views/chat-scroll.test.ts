import { expect, test } from "nsh/test";
import { restFigureOf } from "./chat-scroll";

test("desktop persona rest figure is the 36pt message capsule plus its dock margin", () => {
  expect(restFigureOf(true, 12)).toBe(57);
  expect(restFigureOf(true, 14)).toBe(57);
  expect(restFigureOf(true, 22)).toBe(66);
});

test("desktop coding rest figure keeps its toolbar figure", () => {
  expect(restFigureOf(false, 14)).toBe(125);
});
