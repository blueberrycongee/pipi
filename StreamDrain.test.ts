// Regression guards for `chatRowsExpansion` (views/Chat.tsx):
// - P0-1: a bursty streaming delta (>8 chars) must keep advancing to its full
//   text on pacer drain ticks even though the zero-copy pipeline hands the
//   expansion the exact same rows array with no change hint (previously the
//   `rows === lastInput` early return froze the reply mid-sentence).
// - P1-11: with `reuseArrays` the previous input array is mutated in place, so
//   the held-actions seat must be tracked by id, never by reading a slot of the
//   mutated `lastInput`.
//
//   nsh test StreamDrain.test.ts
import { computed } from "nsh";
import { expect, test } from "nsh/test";
import { clearPacers } from "./lib/stream-pacer";
import type { DisplayRow } from "./pi/turns";
import { chatRowsExpansion } from "./views/Chat";
import { clearProseState } from "./views/Prose";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const textRow = (id: string, text: string, streaming: boolean) => ({ kind: "text", id, text, streaming }) as unknown as DisplayRow;

/** The visible plain text across the expanded prose rows' blocks. */
function visibleText(rows: readonly { kind: string; block?: unknown }[]): string {
  let out = "";
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (node && typeof node === "object") {
      const n = node as { text?: string; code?: string; content?: unknown };
      if (typeof n.text === "string") {
        out += n.text;
        return;
      }
      if (typeof n.code === "string") {
        out += n.code;
        return;
      }
      if (n.content !== undefined) walk(n.content);
    }
  };
  for (const row of rows) {
    if (row.kind === "prose" && row.block) walk((row.block as { content?: unknown }).content);
  }
  return out;
}

test("a bursty streaming delta drains to its full text through the same rows array", async () => {
  clearProseState();
  clearPacers();
  const REPLY = "The quick brown fox jumps over the lazy dog near the quiet riverbank today.";
  const expand = chatRowsExpansion();
  // One >8-char burst, then silence: the transcript publishes no new array
  // while the pacer reveals the text across its 16ms drain ticks.
  const rows: DisplayRow[] = [textRow("r-stream", REPLY, true)];
  const out = computed(() => expand(rows, undefined, false));

  const first = visibleText(out());
  expect(first.length).toBeGreaterThan(0);
  expect(first.length).toBeLessThan(REPLY.length);

  const started = Date.now();
  let shown = first;
  while (shown !== REPLY && Date.now() - started < 3000) {
    await wait(20);
    shown = visibleText(out());
    // The reveal only ever grows — a drain tick never re-hides text.
    expect(shown.length).toBeGreaterThanOrEqual(first.length);
    expect(REPLY.startsWith(shown)).toBe(true);
  }
  expect(shown).toBe(REPLY);
  clearProseState();
  clearPacers();
});

test("a tail row withdrawn in place under a moved seat re-expands instead of stranding", () => {
  clearProseState();
  clearPacers();
  const expand = chatRowsExpansion();
  const t1 = textRow("t1", "first answer.", false);
  const t2 = textRow("t2", "second answer.", false);
  const t3 = textRow("t3", "third answer.", false);
  const rows = [t1, t2] as DisplayRow[];

  const frameA = expand(rows, "t2", true);
  expect(visibleText(frameA)).toBe("first answer.second answer.");

  // The zero-copy producer rewrites its published array in place: the seat row
  // is withdrawn and a different tail row takes its slot, so the slot the seat
  // used to occupy no longer says which row sat there — only the id does.
  rows[1] = t3;
  const frameB = expand(rows, "t3", true);
  expect(visibleText(frameB)).toBe("first answer.third answer.");

  // A shrink past the old seat never strands the prefix out of bounds either.
  rows.length = 1;
  const frameC = expand(rows, "t1", true);
  expect(visibleText(frameC)).toBe("first answer.");
  clearProseState();
  clearPacers();
});
