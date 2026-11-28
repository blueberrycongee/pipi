import { expect, test } from "nsh/test";
import { PIP_LONG_PRESS_CANCEL_SLOP, reducePipLongPress } from "./pip-long-press";

const start = { x: 100, y: 100 };
const arm = () => reducePipLongPress({ phase: "idle" }, { type: "down", token: 1, at: start }).state;

test("an armed press fires once on its own timeout", () => {
  const fired = reducePipLongPress(arm(), { type: "timeout", token: 1 });
  expect(fired.fire).toEqual(start);
  expect(fired.state).toEqual({ phase: "fired", token: 1 });
  expect(reducePipLongPress(fired.state, { type: "timeout", token: 1 }).fire).toBeUndefined();
});

test("movement exactly at the slop remains a press but movement past it cancels", () => {
  const exact = reducePipLongPress(arm(), { type: "move", at: { x: start.x + 3, y: start.y + 4 } });
  expect(exact.state.phase).toBe("armed");
  expect(reducePipLongPress(exact.state, { type: "timeout", token: 1 }).fire).toEqual(start);

  const past = reducePipLongPress(arm(), { type: "move", at: { x: start.x + PIP_LONG_PRESS_CANCEL_SLOP + 0.1, y: start.y } });
  expect(past.state).toEqual({ phase: "idle" });
  expect(reducePipLongPress(past.state, { type: "timeout", token: 1 }).fire).toBeUndefined();
});

test("release and cancellation before the timeout prevent firing", () => {
  for (const event of [{ type: "up" } as const]) {
    const ended = reducePipLongPress(arm(), event);
    expect(ended.state).toEqual({ phase: "idle" });
    expect(reducePipLongPress(ended.state, { type: "timeout", token: 1 }).fire).toBeUndefined();
  }
});

test("a newer press owns the timeout: a stale timer never fires", () => {
  const first = arm();
  const second = reducePipLongPress(first, { type: "down", token: 2, at: { x: 120, y: 120 } }).state;
  expect(reducePipLongPress(second, { type: "timeout", token: 1 }).fire).toBeUndefined();
  expect(reducePipLongPress(second, { type: "timeout", token: 2 }).fire).toEqual({ x: 120, y: 120 });
});

test("movement after a fired press cannot fire it again", () => {
  const fired = reducePipLongPress(arm(), { type: "timeout", token: 1 }).state;
  const moved = reducePipLongPress(fired, { type: "move", at: { x: 200, y: 200 } });
  expect(moved.fire).toBeUndefined();
  expect(reducePipLongPress(moved.state, { type: "up" }).state).toEqual({ phase: "idle" });
});
