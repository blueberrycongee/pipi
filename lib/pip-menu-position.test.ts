import { expect, test } from "nsh/test";
import { choosePipMenuPlacement, PIP_MENU_ENVELOPE, PIP_MENU_GAP, PIP_MENU_MARGIN } from "./pip-menu-position";

const pane = { x: 300, y: 0, width: 500, height: 800 };
const size = PIP_MENU_ENVELOPE;

test("a short incoming bubble seats its menu on the right when there is honest room", () => {
  const bubble = { x: 330, y: 160, width: 80, height: 40 };
  expect(choosePipMenuPlacement({ bubble, pane, side: "left" })).toBe("right");
});

test("a short outgoing bubble seats its menu on the left when there is honest room", () => {
  const bubble = { x: 690, y: 160, width: 80, height: 40 };
  expect(choosePipMenuPlacement({ bubble, pane, side: "right" })).toBe("left");
});

test("a crowded primary side flips across the bubble only when the other side fits inside the pane", () => {
  const bubble = { x: 620, y: 160, width: 150, height: 80 };
  expect(choosePipMenuPlacement({ bubble, pane, side: "left" })).toBe("left");
});

test("a wide bubble whose sides are both crowded goes above while there is room", () => {
  const bubble = { x: 330, y: 380, width: 440, height: 90 };
  expect(choosePipMenuPlacement({ bubble, pane, side: "left" })).toBe("top");
});

test("a bubble near the top goes below when the sides are crowded", () => {
  const bubble = { x: 330, y: 60, width: 440, height: 90 };
  expect(choosePipMenuPlacement({ bubble, pane, side: "left" })).toBe("bottom");
});

test("the pane edge margin counts: exactly touching it is not a side seat", () => {
  const width = size.width + PIP_MENU_GAP + PIP_MENU_MARGIN - 1;
  const bubble = { x: pane.x + pane.width - width, y: 360, width, height: 80 };
  expect(choosePipMenuPlacement({ bubble, pane, side: "left" })).not.toBe("right");
});

test("when neither vertical side fully fits, the larger room wins", () => {
  const high = { x: 330, y: 60, width: 440, height: 650 };
  expect(choosePipMenuPlacement({ bubble: high, pane, side: "left" })).toBe("bottom");
  const low = { x: 330, y: 500, width: 440, height: 260 };
  expect(choosePipMenuPlacement({ bubble: low, pane, side: "left" })).toBe("top");
});
