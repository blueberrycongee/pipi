// Runtime architecture invariants — the half of INV-05…INV-20 that only a
// mounted app (or a real value) can judge. The static half lives in
// `scripts/check-agent-invariants.mjs`; each case here is the behaviour that
// static check protects, asserted directly so a rule can never pass by
// matching a line of prose.
//
//   nsh test tests/arch-invariants.test.ts
import { expect, test } from "nsh/test";
import { BUILTIN_AGENTS } from "../agents/catalog";
import { SETTINGS_SECTIONS } from "../lib/settings-sections";
import { createLineSplitter } from "../pi/jsonl";
import { Transcript } from "../pi/transcript";
import { activeToasts, dismissToast, toast } from "../store/app";
import { deckPaneStyle, FLOATING_LAYER_TIMING } from "../ui/Reveal";

test("INV-05 · a deck pane hides with display:none, and an active one carries no display", () => {
  // INV-05: `display: "flex"` on an active pane is the silent way nsh's default
  // vertical column turns into a row; the active pane must omit `display`.
  expect(deckPaneStyle(true)).toBeUndefined();
  expect(deckPaneStyle(false)).toEqual({ display: "none" });
  expect((deckPaneStyle(false) as Record<string, unknown>).display).toBe("none");
});

test("INV-11 · FloatingLayer's clocks are bounded, so a sheet never leaves nsh non-idle", () => {
  expect(FLOATING_LAYER_TIMING.openMs).toBeLessThanOrEqual(220);
  expect(FLOATING_LAYER_TIMING.closeMs).toBeLessThanOrEqual(220);
  expect(FLOATING_LAYER_TIMING.openMs).toBeGreaterThan(0);
  expect(FLOATING_LAYER_TIMING.closeMs).toBeGreaterThan(0);
  expect(Number.isInteger(FLOATING_LAYER_TIMING.openMs)).toBe(true);
  expect(Number.isInteger(FLOATING_LAYER_TIMING.closeMs)).toBe(true);
});

test("INV-12 · Settings carries general sections only — no Automations page, no engine page", () => {
  const ids = SETTINGS_SECTIONS.map((section) => section.id);
  expect(ids).toEqual(["general", "agents", "sessions", "memory", "archive", "usage", "shortcuts", "about"]);
  expect(ids.some((id) => /automation|trigger|event/.test(id))).toBe(false);
  const engines = new Set(BUILTIN_AGENTS.map((agent) => agent.id));
  expect(ids.filter((id) => engines.has(id))).toEqual([]);
  // Every section says something, in both languages the app writes in.
  for (const section of SETTINGS_SECTIONS) expect(section.label().length).toBeGreaterThan(0);
});

test("INV-13 · JSONL framing splits on LF only, keeping U+2028/U+2029 inside a record", () => {
  const lines: string[] = [];
  const splitter = createLineSplitter((line) => lines.push(line));
  // Both characters are valid inside a JSON string and must never end a record.
  splitter.push('{"text":"a\u2028b\u2029c"}\n{"text":"next"}\n');
  expect(lines).toHaveLength(2);
  expect(lines[0]).toBe('{"text":"a\u2028b\u2029c"}');
  expect(JSON.parse(lines[0]).text).toBe("a\u2028b\u2029c");
  expect(lines[1]).toBe('{"text":"next"}');
  // A record split across chunks still arrives whole, and a bare CRLF is one boundary.
  splitter.push('{"more"');
  splitter.push(':1}\r\n');
  expect(lines[2]).toBe('{"more":1}');
});

test("INV-17 · a toast is one folded line, never longer than 120 characters", () => {
  // INV-17: whitespace collapses to a single line.
  toast("info", "first\n\tsecond   third");
  const folded = activeToasts().at(-1);
  expect(folded?.text).toBe("first second third");
  dismissToast(folded!.id);

  // 120 characters at most, with the ellipsis inside the cap.
  toast("error", `E${"x".repeat(400)}`);
  const capped = activeToasts().at(-1);
  expect(capped!.text.length).toBe(120);
  expect(capped!.text.endsWith("…")).toBe(true);
  dismissToast(capped!.id);
});

test("INV-17 · the same message again is the same toast, its clock started over", () => {
  toast("info", "same message");
  const first = activeToasts().at(-1)!;
  const count = activeToasts().length;
  toast("info", "same  message");
  expect(activeToasts().length).toBe(count);
  const again = activeToasts().at(-1)!;
  expect(again.id).toBe(first.id);
  expect(again.text).toBe("same message");
  dismissToast(again.id);
  expect(activeToasts().some((entry) => entry.id === first.id)).toBe(false);
});

test("INV-20 · reloading the same conversation keeps its rows' ids (Transcript.adopt)", () => {
  const messages = [
    { role: "user", content: "one", timestamp: 1 },
    { role: "user", content: "two", timestamp: 10 },
  ] as never;
  const first = new Transcript();
  first.load(messages);
  const ids = first.rows().map((row) => row.id);
  expect(ids.length).toBe(2);

  // A warm reload builds fresh rows; adopting the ones on screen must pair them
  // back up, or every fold the reader made is lost on the switch.
  const reloaded = new Transcript();
  reloaded.load(messages);
  expect(reloaded.rows().map((row) => row.id)).not.toEqual(ids);
  reloaded.adopt(first.rows());
  expect(reloaded.rows().map((row) => row.id)).toEqual(ids);
});
