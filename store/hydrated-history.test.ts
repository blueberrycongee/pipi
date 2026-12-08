import { expect, test } from "nsh/test";
import type { AgentMessage } from "../pi/protocol";
import { Transcript } from "../pi/transcript";
import { historyWindowState, isPersonaCwdPath, isPersonaSessionPath, preserveHydratedHistory, setHistoryWindow, shouldKeepWorkingBaseline } from "./app";
import { rememberTailHead, tailHeadOffset } from "../lib/tail-window";

const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const user = (turn: number): AgentMessage => ({ role: "user", content: [{ type: "text", text: `question ${turn}` }], timestamp: turn * 10 }) as unknown as AgentMessage;
const assistant = (turn: number): AgentMessage => ({
  role: "assistant",
  content: [{ type: "text", text: `answer ${turn}` }],
  provider: "anthropic",
  model: "claude-sonnet-4-5",
  usage,
  stopReason: "stop",
  timestamp: turn * 10 + 1,
}) as unknown as AgentMessage;
const conversation = (turns: number, start = 0): AgentMessage[] => {
  const messages: AgentMessage[] = [];
  for (let turn = start; turn < start + turns; turn++) messages.push(user(turn), assistant(turn));
  return messages;
};
const texts = (rows: readonly { kind: string; text?: string }[]) => rows.filter((row) => row.kind === "user" || row.kind === "text").map((row) => row.text);

for (const working of [false, true]) {
  test(`a hydrated ${working ? "working" : "idle"} transcript keeps its earlier turns when a narrower tail lands with a new turn`, () => {
    const hydratedMessages = conversation(28);
    const before = new Transcript(() => "en");
    before.load(hydratedMessages, false);
    before.earlierAvailable = true;
    const beforeRows = before.rows();
    const oldestVisible = beforeRows.find((row) => row.kind === "user" && row.text === "question 0");

    // The canonical tail begins at turn 16 (12 older turns), and one turn arrived while away.
    const incoming = [...conversation(12, 16), ...conversation(1, 28)];
    const fresh = new Transcript(() => "en");
    fresh.load(incoming, working);
    fresh.earlierAvailable = true;
    const overlap = preserveHydratedHistory(before, fresh);

    expect(overlap.preserved).toBe(true);
    expect(fresh.rows().length).toBe(beforeRows.length + 2);
    expect(texts(fresh.rows()).filter((text) => text === "question 0")).toHaveLength(1);
    expect(texts(fresh.rows()).filter((text) => text === "answer 28")).toHaveLength(1);
    expect(fresh.rows().some((row) => row === oldestVisible)).toBe(true);
    expect(fresh.earlierAvailable).toBe(true);
    expect(texts(fresh.rows())).toEqual(texts(beforeRows).concat(["question 28", "answer 28"]));
  });
}

test("an unchanged canonical tail inside a hydrated transcript preserves every row without duplication", () => {
  const before = new Transcript(() => "en");
  before.load(conversation(28), false);
  before.earlierAvailable = true;
  const beforeRows = before.rows();
  const fresh = new Transcript(() => "en");
  fresh.load(conversation(12, 16), false);
  fresh.earlierAvailable = true;
  const overlap = preserveHydratedHistory(before, fresh);
  expect(overlap.preserved).toBe(true);
  expect(fresh.rows().length).toBe(beforeRows.length);
  expect(texts(fresh.rows())).toEqual(texts(beforeRows));
});

test("the working baseline is kept only when it strictly extends past the disk catch-up", () => {
  const before = new Transcript(() => "en");
  before.load(conversation(29), false); // turns 0..28, with turn 28 live-only
  before.earlierAvailable = true;
  const stale = new Transcript(() => "en");
  stale.load(conversation(12, 16), false); // disk still ends at turn 27
  stale.earlierAvailable = true;
  const staleOverlap = preserveHydratedHistory(before, stale);
  expect(staleOverlap.preserved).toBe(true);
  expect(shouldKeepWorkingBaseline(before, stale, staleOverlap, true, true)).toBe(true);

  const caughtUp = new Transcript(() => "en");
  caughtUp.load([...conversation(12, 16), ...conversation(1, 28)], false);
  caughtUp.earlierAvailable = true;
  const caughtUpOverlap = preserveHydratedHistory(before, caughtUp);
  expect(caughtUpOverlap.preserved).toBe(true);
  expect(shouldKeepWorkingBaseline(before, caughtUp, caughtUpOverlap, true, true)).toBe(false);
});

test("hydrated landing preserves the tail window counters, anchor, and file-revision byte cursor", () => {
  const hydratedMessages = conversation(28);
  const before = new Transcript(() => "en");
  before.load(hydratedMessages, false);
  before.earlierAvailable = true;
  setHistoryWindow(before, hydratedMessages, true);
  const revision = { size: 123_456, mtimeMs: 789 };
  rememberTailHead(before, 4_096, revision);
  const expectedWindow = historyWindowState(before);
  expect(expectedWindow.represented).toBeGreaterThan(0);
  expect(expectedWindow.anchor).toBeTruthy();

  const fresh = new Transcript(() => "en");
  fresh.load(conversation(12, 16), false);
  fresh.earlierAvailable = true;
  const overlap = preserveHydratedHistory(before, fresh);
  expect(overlap.preserved).toBe(true);
  expect(historyWindowState(fresh)).toEqual(expectedWindow);
  expect(tailHeadOffset(fresh, revision)).toBe(4_096);
  expect(tailHeadOffset(fresh, { size: revision.size + 1, mtimeMs: revision.mtimeMs })).toBeUndefined();
});

test("a non-truncated fresh history does not resurrect rows already deleted from the hydrated prefix", () => {
  const before = new Transcript(() => "en");
  before.load(conversation(28), false);
  before.earlierAvailable = true;
  const fresh = new Transcript(() => "en");
  fresh.load(conversation(12, 16), false);
  // `earlierAvailable === false` is authoritative full history: preserving the
  // hydrated prefix here would re-prepend rows a heal/edit operation deleted.
  const rowsBefore = fresh.rows().length;
  const overlap = preserveHydratedHistory(before, fresh);
  expect(overlap.preserved).toBe(false);
  expect(fresh.rows().length).toBe(rowsBefore);
});

test("persona session files and daemon cwd roots include default and custom personas", () => {
  expect(isPersonaSessionPath("/home/u/.pi/agent/pipi-external-sessions/persona-abc/chat.pipi-agent.jsonl")).toBe(true);
  expect(isPersonaSessionPath("/home/u/.pi/agent/pipi-external-sessions/my-repo-abc/chat.pipi-agent.jsonl")).toBe(false);
  expect(isPersonaCwdPath("/Applications/pipi/daemon/persona")).toBe(true);
  expect(isPersonaCwdPath("/Applications/pipi/daemon/personas/writer")).toBe(true);
  expect(isPersonaCwdPath("/repo/project")).toBe(false);
});
