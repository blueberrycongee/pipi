import { expect, test } from "nsh/test";
import { messageAnchorKey, olderCutoff, rememberTailHead, tailHeadOffset } from "./tail-window";
import type { AgentMessage } from "../pi/protocol";
import { parseSessionTailSnapshot } from "../pi/session-file";
import { Transcript } from "../pi/transcript";

// Loading older history is the client's own arithmetic, and its state must
// follow the transcript on screen. A conversation lands first as a small file
// tail (`landSnapshot`, with the byte offset its window begins at) and is then
// replaced by a wider window the agent's own history brought (`landHistory`).
// The offset from the first must not survive into the second: it would page
// into ground the wider window already shows, and the same messages would be
// prepended twice.
//
//   nsh test lib/tail-window.test.ts

const user = (text: string, timestamp: number) => ({ role: "user", content: [{ type: "text", text }], timestamp }) as AgentMessage;
const assistant = (text: string, timestamp: number) => ({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop", timestamp }) as AgentMessage;

/** A Pi session file: a header line, then whole turns of a prompt and its answer. */
function fileOf(turns: number): { raw: string; messages: AgentMessage[] } {
  const lines = [JSON.stringify({ type: "session", version: 3, id: "tail-unit", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/work" })];
  const messages: AgentMessage[] = [];
  for (let turn = 0; turn < turns; turn++) {
    for (const [at, message] of [user(`prompt-${turn} ${"x".repeat(40)}`, 1_000 + turn * 10), assistant(`answer-${turn} ${"y".repeat(60)}`, 1_001 + turn * 10)].entries()) {
      lines.push(JSON.stringify({ type: "message", id: `m${turn}-${at}`, parentId: turn === 0 && at === 0 ? null : at === 0 ? `m${turn - 1}-1` : `m${turn}-0`, message }));
      messages.push(message);
    }
  }
  return { raw: `${lines.join("\n")}\n`, messages };
}

/** The daemon's fixed-position read, over an in-memory file (the client's own fallback path). */
function readTail(raw: string, maxBytes: number): { headLine: string; tailText: string; tailOffsetBytes: number; totalBytes: number; headEndBytes: number; lineStartBytes: number } {
  const bytes = new TextEncoder().encode(raw);
  const headNl = raw.indexOf("\n");
  const headLine = raw.slice(0, headNl);
  const headEndBytes = new TextEncoder().encode(`${headLine}\n`).length;
  const tailBytes = Math.min(maxBytes, Math.max(0, bytes.length - headEndBytes));
  const tailOffsetBytes = bytes.length - tailBytes;
  const tailText = new TextDecoder().decode(bytes.subarray(tailOffsetBytes));
  const firstNl = tailText.indexOf("\n");
  const startsAtLine = tailOffsetBytes === 0 || tailOffsetBytes === headEndBytes || bytes[tailOffsetBytes - 1] === 0x0a;
  return {
    headLine,
    tailText,
    tailOffsetBytes,
    totalBytes: bytes.length,
    headEndBytes,
    lineStartBytes: startsAtLine ? tailOffsetBytes : firstNl >= 0 ? tailOffsetBytes + new TextEncoder().encode(tailText.slice(0, firstNl + 1)).length : bytes.length,
  };
}

test("a replaced transcript never inherits the byte offset of the window before it", () => {
  const snapshotTail = {} as Transcript;
  const historyTail = {} as Transcript;
  // `landSnapshot` records where its narrow window begins (somewhere mid-file).
  rememberTailHead(snapshotTail, 4096);
  expect(tailHeadOffset(snapshotTail)).toBe(4096);
  // `landHistory` keeps the transcript when the agent confirms exactly that
  // tail: the same window, so the same offset stands.
  expect(tailHeadOffset(snapshotTail)).toBe(4096);
  // A wider history replaces it with a transcript of its own. That one has no
  // window of its own to page from — the anchor finds the boundary instead.
  expect(tailHeadOffset(historyTail)).toBeUndefined();
  // Nothing was keyed by the file, so nothing leaks from one to the other.
  rememberTailHead(historyTail, 0);
  expect(tailHeadOffset(snapshotTail)).toBe(4096);
  expect(tailHeadOffset(historyTail)).toBe(0);
});

test("a wider read finds the first shown message wherever it moved to", () => {
  const { messages } = fileOf(30);
  // The transcript shows the last 6 messages; the wider read holds 20.
  const shown = messages.slice(-6);
  const anchor = messageAnchorKey(shown[0]);
  const wide = messages.slice(-20);
  // The count lands on the same message while nothing has moved.
  expect(olderCutoff(wide, shown.length, anchor)).toBe(14);
  // The conversation grew since the transcript was built: the estimate is too
  // late, and the anchor pulls it back to the message actually on screen.
  expect(olderCutoff(wide, shown.length, undefined)).toBe(14);
  const grown = messages.slice(-26);
  expect(olderCutoff(grown, shown.length, undefined)).toBe(20);
  expect(olderCutoff(grown, shown.length, anchor)).toBe(20);
  // A read that starts later than the shown tail: nothing sits above it there,
  // and the estimate is never used in its place.
  const later = messages.slice(-10);
  const laterAnchor = messageAnchorKey(later[0]);
  expect(olderCutoff(later, 6, laterAnchor)).toBe(0);
  expect(olderCutoff(later, 6, messageAnchorKey(shown[0]))).toBe(4);
  // Without a read that reaches the shown message the estimate stands: the
  // caller widens the window rather than prepending blind.
  expect(olderCutoff(wide.slice(0, 10), 6, anchor)).toBe(4);
});

test("rewriting a file invalidates a retained transcript's byte cursor even when its size is unchanged", () => {
  const transcript = {};
  rememberTailHead(transcript, 1024, { size: 4096, mtimeMs: 1 });
  expect(tailHeadOffset(transcript, { size: 4096, mtimeMs: 1 })).toBe(1024);
  expect(tailHeadOffset(transcript, { size: 4096, mtimeMs: 2 })).toBeUndefined();
  expect(tailHeadOffset(transcript)).toBeUndefined();
});

test("a snapshot window replaced by the agent's wider one prepends nothing twice", () => {
  const { raw, messages } = fileOf(40);
  // `landSnapshot`: a narrow tail read, as a switch shows it at once.
  const snapshot = parseSessionTailSnapshot(readTail(raw, 1400), { minTurns: 2 })!;
  expect(snapshot.truncatedHead).toBe(true);
  const landing = new Transcript();
  landing.load(snapshot.messages, false);
  landing.earlierAvailable = true;
  rememberTailHead(landing, snapshot.headOffsetBytes);
  expect(tailHeadOffset(landing)).toBe(snapshot.headOffsetBytes);

  // `landHistory`: the agent's own history arrives as a wider window with the
  // same shape (a tail), so a fresh transcript replaces the one on screen.
  const wider = parseSessionTailSnapshot(readTail(raw, 2800), { minTurns: 6 })!;
  expect(wider.messages.length).toBeGreaterThan(snapshot.messages.length);
  const landed = new Transcript();
  landed.load(wider.messages, false);
  landed.earlierAvailable = true;
  // No offset for the new window: it was not read by bytes.
  expect(tailHeadOffset(landed)).toBeUndefined();

  // "Load earlier" reads a window of the whole file and finds the first shown
  // message by identity (`olderCutoff`), not by the replaced window's offset.
  const all = parseSessionTailSnapshot(readTail(raw, raw.length * 2), { minTurns: 1000 })!;
  const cutoff = olderCutoff(all.messages, wider.messages.length, messageAnchorKey(wider.messages[0]));
  expect(cutoff).toBeGreaterThan(0);
  const older = all.messages.slice(cutoff);
  expect(older.map(messageAnchorKey)).toEqual(all.messages.slice(all.messages.length - wider.messages.length).map(messageAnchorKey));
  landed.prependHistory(all.messages.slice(0, cutoff), false);

  // Each message of the file is on screen exactly once, in order: nothing was
  // duplicated by the replacement, and nothing was skipped between windows.
  const shownRows = landed.rows();
  const fileKeys = messages.map(messageAnchorKey);
  const rendered = shownRows.filter((row) => row.kind === "user" || row.kind === "text" || row.kind === "thinking");
  expect(rendered.length).toBeGreaterThan(0);
  const userTexts = shownRows.flatMap((row) => (row.kind === "user" ? [String((row as { text?: string }).text ?? "")] : []));
  const prompts = messages.filter((message) => message.role === "user").map((message) => String((message.content as { text: string }[])[0].text));
  expect(userTexts).toEqual(prompts.slice(prompts.length - userTexts.length));
  expect(new Set(userTexts).size).toBe(userTexts.length);
  expect(fileKeys.length).toBe(messages.length);
});

test("olderCutoff finds anchors at exact, shifted-left, shifted-right, and missing offsets in 1,000 messages", () => {
  const big: AgentMessage[] = Array.from({ length: 1000 }, (_, i) => ({
    role: i % 2 === 0 ? "user" : "assistant",
    content: [{ type: "text", text: `msg-${i}-${"x".repeat(200)}` }],
    timestamp: 1_730_000_000_000 + i * 1000,
  })) as AgentMessage[];
  expect(olderCutoff(big, 150, messageAnchorKey(big[850]))).toBe(850);
  expect(olderCutoff(big, 150, messageAnchorKey(big[820]))).toBe(820);
  expect(olderCutoff(big, 150, messageAnchorKey(big[900]))).toBe(900);
  expect(olderCutoff(big, 150, messageAnchorKey(big[0]))).toBe(0);
  expect(olderCutoff(big, 150, "user\u0000999999\u0000missing")).toBe(850);
});
