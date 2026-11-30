import { expect, test } from "nsh/test";
import { BURST_BASE_SILENCE_MS, BURST_HARD_CAP_MS, BURST_TYPING_PAUSE_MS, BurstCoalescer, type BurstFlushReason } from "./burst-coalesce";

function harness() {
  let now = 0;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const flushed: { session: string; items: string[]; reason: BurstFlushReason }[] = [];
  const coalescer = new BurstCoalescer<string>({
    flush: (session, items, reason) => flushed.push({ session, items: [...items], reason }),
    clock: {
      now: () => now,
      setTimeout: (fn, ms) => {
        const id = ++seq;
        timers.set(id, { at: now + ms, fn });
        return id;
      },
      clearTimeout: (id) => void timers.delete(id as number),
    },
  });
  const advance = (ms: number) => {
    const end = now + ms;
    for (;;) {
      const next = [...timers.entries()].map(([id, timer]) => ({ id, ...timer })).sort((a, b) => a.at - b.at)[0];
      if (!next || next.at > end) break;
      now = next.at;
      timers.delete(next.id);
      next.fn();
    }
    now = end;
  };
  return { coalescer, flushed, advance, at: (ms: number) => (now = ms) };
}

test("a single bubble flushes after the base silence window", () => {
  const h = harness();
  h.coalescer.add("a", "first");
  h.advance(BURST_BASE_SILENCE_MS - 1);
  expect(h.flushed).toEqual([]);
  h.advance(1);
  expect(h.flushed).toEqual([{ session: "a", items: ["first"], reason: "silence" }]);
});

test("additional bubbles join the batch and reset the silence window under the cap", () => {
  const h = harness();
  h.coalescer.add("a", "first");
  h.advance(1000);
  h.coalescer.add("a", "second");
  h.advance(1000);
  expect(h.flushed).toEqual([]);
  h.coalescer.add("a", "third");
  h.advance(BURST_BASE_SILENCE_MS);
  expect(h.flushed).toEqual([{ session: "a", items: ["first", "second", "third"], reason: "silence" }]);
});

test("typing holds past the base window and a typing pause flushes", () => {
  const h = harness();
  h.coalescer.add("a", "first");
  h.advance(700);
  h.coalescer.noteTyping("a", true);
  h.advance(BURST_BASE_SILENCE_MS);
  expect(h.flushed).toEqual([]);
  h.advance(BURST_TYPING_PAUSE_MS - 700);
  expect(h.flushed).toEqual([{ session: "a", items: ["first"], reason: "typing-pause" }]);
});

test("continuous typing never strands a batch past the hard cap", () => {
  const h = harness();
  h.coalescer.add("a", "first");
  for (let at = 500; at < BURST_HARD_CAP_MS; at += 500) {
    h.advance(500);
    h.coalescer.noteTyping("a", true);
  }
  expect(h.flushed).toEqual([]);
  h.advance(500);
  expect(h.flushed).toEqual([{ session: "a", items: ["first"], reason: "hard-cap" }]);
});

test("clearing the draft returns to the base settle, or flushes at once once it elapsed", () => {
  const h = harness();
  h.coalescer.add("a", "first");
  h.advance(500);
  h.coalescer.noteTyping("a", true);
  h.advance(300);
  h.coalescer.noteTyping("a", false);
  h.advance(399);
  expect(h.flushed).toEqual([]);
  h.advance(1);
  expect(h.flushed.length).toBe(1);

  const late = harness();
  late.coalescer.add("a", "first");
  late.advance(500);
  late.coalescer.noteTyping("a", true);
  late.advance(900);
  expect(late.flushed).toEqual([]);
  late.coalescer.noteTyping("a", false);
  late.advance(0);
  expect(late.flushed).toEqual([{ session: "a", items: ["first"], reason: "silence" }]);
});

test("explicit flush, cancellation, and per-session isolation", () => {
  const h = harness();
  h.coalescer.add("a", "one-a");
  h.coalescer.add("b", "one-b");
  expect(h.coalescer.flushSession("a")).toBe(true);
  expect(h.flushed).toEqual([{ session: "a", items: ["one-a"], reason: "explicit" }]);
  expect(h.coalescer.cancel("b")).toEqual(["one-b"]);
  h.advance(BURST_HARD_CAP_MS + 1);
  expect(h.flushed.length).toBe(1);
});
