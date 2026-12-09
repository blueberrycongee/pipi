import { expect, test } from "nsh/test";
import { closedTabStackWithTab, tabIndexForShortcut, type OpenTab } from "./tabs";

// Focused Wave 1 keyboard-loop primitives: browser-style tab positions and the
// bounded, deduplicating closed-tab stack.
//
//   nsh test store/tabs-wave1.test.ts

test("⌘1–⌘8 are ordinal tab positions and ⌘9 is always the last tab", () => {
  expect(tabIndexForShortcut(0, 3)).toBe(0);
  expect(tabIndexForShortcut(7, 12)).toBe(7);
  expect(tabIndexForShortcut(8, 3)).toBe(2);
  expect(tabIndexForShortcut(8, 12)).toBe(11);
  expect(tabIndexForShortcut(8, 0)).toBe(undefined);
  expect(tabIndexForShortcut(5, 3)).toBe(undefined);
});

test("the closed-tab stack dedupes identities and is bounded at ten", () => {
  const tab = (n: number): OpenTab => ({ kind: "doc", ref: `/tmp/note-${n}.md` });
  let stack: OpenTab[] = [];
  for (let n = 0; n < 12; n++) stack = closedTabStackWithTab(stack, tab(n));
  expect(stack.length).toBe(10);
  expect(stack[0].ref).toBe("/tmp/note-11.md");
  expect(stack.some((held) => held.ref === "/tmp/note-0.md")).toBe(false);

  stack = closedTabStackWithTab(stack, { kind: "doc", ref: "/tmp/note-5.md", file: "ignored" });
  expect(stack.length).toBe(10);
  expect(stack[0].ref).toBe("/tmp/note-5.md");
  expect(stack.filter((held) => held.ref === "/tmp/note-5.md").length).toBe(1);
});
