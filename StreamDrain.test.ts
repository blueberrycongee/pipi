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
import type { AssistantMessage, ToolResultMessage } from "./pi/protocol";
import { type Row, Transcript } from "./pi/transcript";
import { DisplayProjector, displayRowsChangeIndex, stableDisplayRows, type DisplayRow } from "./pi/turns";
import { chatRowsExpansion } from "./views/Chat";
import { clearProseState } from "./views/Prose";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const textRow = (id: string, text: string, streaming: boolean) => ({ kind: "text", id, text, streaming }) as unknown as DisplayRow;

test("paging older Codex calls into a running turn keeps every question and routes the live result", () => {
  const tool = { toolCallId: "item_0", toolName: "read" };
  const call = { type: "toolCall" as const, id: tool.toolCallId, name: tool.toolName, arguments: { path: "status.txt" } };
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const assistant: AssistantMessage = { role: "assistant", provider: "openai", model: "codex", usage, content: [call], stopReason: "toolUse", timestamp: 2 };
  const user = (content: string) => ({ role: "user" as const, content, timestamp: 1 });
  const result = (text: string): ToolResultMessage => ({ role: "toolResult", ...tool, content: [{ type: "text", text }], isError: false, timestamp: 3 });
  const page = (text: string) => [user(text), assistant, result(text)];
  const t = new Transcript();
  const projector = new DisplayProjector();
  const stable = stableDisplayRows();
  const expand = chatRowsExpansion();
  const questions = () => {
    const rows = stable(projector.project(t.snapshotRows(), true, {}, undefined, undefined, { reuseArrays: true }));
    return expand(rows, rows.at(-1)?.id, false).flatMap((row) => row.kind === "user" ? [row.text] : []);
  };
  t.load([user("current"), { ...assistant, content: [{ ...call, background: true }], stopReason: "pending" }]);
  expect(questions()).toEqual(["current"]);
  const live = t.rows().at(-1);
  t.prependHistory(page("older"), true);
  expect(questions()).toEqual(["older", "current"]);
  const first = new Transcript();
  first.load(page("first"));
  t.prependRows(first.rows());
  expect(t.rows().at(-1)).toBe(live);
  const all = ["first", "older", "current"];
  expect(questions()).toEqual(all);
  t.apply({ type: "tool_execution_end", ...tool, result: result("fresh"), isError: false });
  expect(questions()).toEqual(all);
  t.apply({ type: "message_end", message: result("fresh") });
  expect(questions()).toEqual(all);
  const tools = t.rows().filter((row) => row.kind === "tool");
  expect(new Set(tools.map((row) => row.id)).size).toBe(3);
  expect(tools.at(-1)?.id).toBe(tool.toolCallId);
  expect(tools.map((row) => [row.callId, row.output])).toEqual([["item_0", "first"], ["item_0", "older"], ["item_0", "fresh"]]);
});

test("a working projector's tail hint cannot borrow another surface's materialized prefix", () => {
  const wallpaper = new DisplayProjector();
  const pip = new DisplayProjector();
  const stable = stableDisplayRows();
  const expand = chatRowsExpansion();
  const render = (projector: DisplayProjector, rows: Row[]) => {
    const projected = projector.project(rows, true, {}, undefined, { persona: true }, { reuseArrays: true });
    return expand(stable(projected), projected.at(-1)?.id, true);
  };
  const prompt = (id: string): Row => ({ kind: "user", id, text: id, images: 0 });
  const own = prompt("Wallpaper prompt");
  const prefix = [own, textRow("intro", "Wallpaper answer", false) as Row, prompt("follow-up")];
  const reply: Row = { kind: "text", id: "reply", text: "first", streaming: false, final: true };
  render(wallpaper, [...prefix, reply]);
  const parked = render(pip, [prompt("Pip prompt"), textRow("pip-reply", "Pip answer", false) as Row, prompt("Pip follow-up"), { ...reply, id: "pip-tail" }]);
  const landed = render(wallpaper, [...prefix, { ...reply, text: "second" } as Row]);
  expect(landed[0].id).toBe(own.id);
  expect(parked[0].id).toBe("Pip prompt");
});

test("equal local versions on different transcript snapshots do not confirm cached rows", () => {
  const projector = new DisplayProjector();
  const project = (text: string) => projector.project([textRow("r", text, false) as Row], false, {}, undefined, { persona: true }, { version: 1 });
  project("old answer");
  expect(project("authoritative answer").some((row) => row.kind === "text" && row.text === "authoritative answer")).toBe(true);
});

test("a tail rewrite hint from a different input cannot preserve the previous conversation's prefix", () => {
  const expand = chatRowsExpansion();
  const a = stableDisplayRows();
  const b = stableDisplayRows();
  const prompt = (id: string): DisplayRow => ({ kind: "user", id, text: id, images: 0 });
  const aRows = [prompt("first A"), prompt("second A")];
  const bRows = [prompt("first B"), prompt("second B")];
  expand(a(aRows), undefined, true);
  expand(b(bRows), undefined, true);
  const changed = a([...aRows, prompt("third A")]);
  expect(displayRowsChangeIndex(changed)).toBeGreaterThan(0);
  expect(expand(changed, undefined, true).map((row) => row.id)).toEqual(["first A", "second A", "third A"]);
});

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
