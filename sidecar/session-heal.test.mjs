import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { analyzeCorruptedReconcileRuns, healExternalSessionFile, isCanonicalTurnBoundary, tailMessagesByTurns } from "./session-heal.mjs";

const text = (role, value, timestamp) => ({ role, timestamp, content: [{ type: "text", text: value }] });
const replay = (value, timestamp) => ({ ...text("assistant", value, timestamp), stopReason: "stop", turnStart: true, usage: { input: 0, output: 0, totalTokens: 0 } });
const result = (toolCallId, timestamp) => ({ role: "toolResult", toolCallId, timestamp, content: [] });

test("repositioning a backdated reply cannot split a parallel tool wave at either interior boundary", () => {
  const calls = { role: "assistant", timestamp: 100, content: ["A", "B"].map((id) => ({ type: "toolCall", id })) };
  const wave = [calls, result("B", 200), result("A", 120_000)];
  const original = [text("user", "run", 10), ...wave, text("user", "latest", 400_000)];
  for (const times of [[150], [250], [150, 250]]) {
    const moved = times.map((at) => replay(`ancient ${at}`, at));
    const polluted = [...original, ...moved];
    const analysis = analyzeCorruptedReconcileRuns(polluted);
    assert.deepEqual(analysis.messages.slice(1, 4), wave);
    assert.deepEqual(analysis.messages.slice(4, -1).map((m) => m.content), moved.map((m) => m.content));
    assert.equal(analysis.repositioned, moved.length);
    assert.equal(isCanonicalTurnBoundary(polluted, polluted.length - 1), false);
    assert.deepEqual(tailMessagesByTurns(analysis.messages, 1).messages, original.slice(-1));
    assert.equal(analyzeCorruptedReconcileRuns(analysis.messages).messages, analysis.messages);
  }
});

test("backups precede the atomic Agy rewrite; clean reloads and other engines are byte-identical", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pipi-heal-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "session.pipi-agent.jsonl");
  const run = [
    text("user", "first", 100), text("assistant", "old answer", 110), text("user", "继续", 800_000),
    replay("old answer", 110), replay("unique answer", 130), replay("unique answer", 130),
  ];
  for (const agentId of ["codex", "antigravity"]) {
    const original = [JSON.stringify({ type: "pipi_external_session", agentId }), ...run.map((message) => JSON.stringify({ type: "message", message })), ""].join("\n");
    await fs.writeFile(file, original);
    const healed = await healExternalSessionFile(file);
    if (agentId === "codex") {
      assert.equal(healed.wrote, false);
      assert.equal(await fs.readFile(file, "utf8"), original);
      continue;
    }
    assert.equal(await fs.readFile(healed.backupPath, "utf8"), original);
    assert.equal(healed.removedDuplicates, 2);
    assert.equal(healed.repositioned, 1);
    const body = await fs.readFile(file, "utf8");
    const messages = body.trimEnd().split("\n").slice(1).map((line) => JSON.parse(line).message);
    assert.deepEqual(messages.map((m) => m.content[0].text), ["first", "old answer", "unique answer", "继续"]);
    assert.deepEqual(messages.filter((m) => m.role === "user"), run.filter((m) => m.role === "user"));
    assert.equal((await healExternalSessionFile(file)).wrote, false);
    assert.equal(await fs.readFile(file, "utf8"), body);
    assert.equal((await fs.readdir(dir)).length, 2);
  }
});

test("a backdated duplicate of a non-first thinking/text pair inside a multi-block assistant turn is removed, not repositioned", () => {
  const earlier = {
    role: "assistant",
    timestamp: 500,
    stopReason: "stop",
    content: [
      { type: "thinking", thinking: "first plan" },
      { type: "text", text: "first report" },
      { type: "thinking", thinking: "middle plan" },
      { type: "text", text: "middle report" },
      { type: "thinking", thinking: "final plan" },
      { type: "text", text: "final report" },
    ],
  };
  const duplicate = {
    role: "assistant",
    timestamp: 520,
    stopReason: "stop",
    turnStart: true,
    usage: { input: 0, output: 0, totalTokens: 0 },
    content: [
      { type: "thinking", thinking: "middle plan" },
      { type: "text", text: "middle report" },
    ],
  };
  const unique = {
    role: "assistant",
    timestamp: 530,
    stopReason: "stop",
    turnStart: true,
    usage: { input: 0, output: 0, totalTokens: 0 },
    content: [
      { type: "thinking", thinking: "missing plan" },
      { type: "text", text: "genuinely missing report" },
    ],
  };
  const prefix = [text("user", "inspect", 100), earlier, text("user", "continue", 800_000)];
  const deduped = analyzeCorruptedReconcileRuns([...prefix, duplicate]);
  assert.equal(deduped.removedDuplicates, 1);
  assert.equal(deduped.repositioned, 0);
  assert.deepEqual(deduped.messages, prefix);

  const preserved = analyzeCorruptedReconcileRuns([...prefix, duplicate, unique]);
  assert.equal(preserved.removedDuplicates, 1);
  assert.equal(preserved.repositioned, 1);
  assert.ok(preserved.messages.some((message) => message.content?.some?.((block) => block?.type === "text" && block.text === "genuinely missing report")));
  assert.equal(preserved.messages.filter((message) => message !== earlier && message.content?.some?.((block) => block?.type === "thinking" && block.thinking === "middle plan")).length, 0);
});
