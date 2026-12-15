import { expect, test } from "nsh/test";
import { ASSISTANT_VISIBLE_ROW_KINDS, createTailAnchorCounter, restFigureOf } from "./chat-scroll";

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

interface StubRow {
  id: string;
  kind: string;
}

const makeCounter = () => createTailAnchorCounter<StubRow>((row) => ASSISTANT_VISIBLE_ROW_KINDS.has(row.kind));

test("tail-anchor counter ignores same-ID streaming updates, prepended history, and non-assistant rows", () => {
  const counter = makeCounter();
  const base: StubRow[] = [
    { id: "u1", kind: "user" },
    { id: "a1", kind: "text" },
    { id: "u2", kind: "user" },
    { id: "a2", kind: "text" },
  ];

  // Following at bottom seeds anchor and seenIds with zero unseen messages.
  expect(counter.sync(base, false)).toBe(0);

  // Scrolled up with no new rows still reads 0.
  expect(counter.sync(base, true)).toBe(0);

  // Prepending earlier history at the head never inflates the unseen count.
  const withPrepended: StubRow[] = [
    { id: "u0", kind: "user" },
    { id: "a0", kind: "text" },
    ...base,
  ];
  expect(counter.sync(withPrepended, true)).toBe(0);

  // Non-assistant rows (user, thinking, tool) appended at tail do not increment.
  const withProcess: StubRow[] = [
    ...withPrepended,
    { id: "u3", kind: "user" },
    { id: "th3", kind: "thinking" },
    { id: "t3", kind: "tool" },
  ];
  expect(counter.sync(withProcess, true)).toBe(0);

  // A new assistant text row increments count to 1.
  const withReply1: StubRow[] = [...withProcess, { id: "a3", kind: "text" }];
  expect(counter.sync(withReply1, true)).toBe(1);

  // Streaming chunks on the same row ID keep count at 1.
  expect(counter.sync([...withProcess, { id: "a3", kind: "text" }], true)).toBe(1);

  // Additional distinct assistant visible rows increment accurately.
  const withMediaAndDelivery: StubRow[] = [
    ...withReply1,
    { id: "m4", kind: "media" },
    { id: "d5", kind: "delivery" },
  ];
  expect(counter.sync(withMediaAndDelivery, true)).toBe(3);

  // Another prepend while scrolled away with unseen messages preserves count = 3.
  expect(counter.sync([{ id: "a-old", kind: "text" }, ...withMediaAndDelivery], true)).toBe(3);

  // Whole-list reload (anchor no longer present) realigns anchor without inflating count.
  const reloaded: StubRow[] = [
    { id: "r1", kind: "text" },
    { id: "r2", kind: "text" },
  ];
  expect(counter.sync(reloaded, true)).toBe(3);

  // Returning to bottom resets count to 0 cleanly.
  expect(counter.sync(reloaded, false)).toBe(0);
  expect(counter.count()).toBe(0);
});
