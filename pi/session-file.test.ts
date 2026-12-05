import fs from "fs/promises";
import os from "os";
import { expect, test } from "nsh/test";
import { parseSessionSnapshot, parseSessionTailSnapshot, piHistoryMessages, readSessionSnapshot } from "./session-file";

// A saved session file is the switch's first look at the destination: what it
// reads is what the chat shows while the engine is still starting. Pi's files
// are a `session` header plus an id/parentId tree of entries; an external
// engine's are a `pipi_external_session` header plus flat `message` records.
// Both split on LF only, and a writer mid-append leaves a torn last line the
// reader must skip, not choke on.

const PI_HEADER = { type: "session", version: 3, id: "s1", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/w" };

const user = (id: string, parentId: string | null, text: string, timestamp = "2026-01-01T00:00:01.000Z") =>
  JSON.stringify({ type: "message", id, parentId, timestamp, message: { role: "user", content: [{ type: "text", text }], timestamp: 1735689601000 } });

const assistant = (id: string, parentId: string | null, text: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type: "message", id, parentId, timestamp: "2026-01-01T00:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text }], timestamp: "2026-01-01T00:00:02.000Z", ...extra } });

test("a Pi session reads its messages along the active branch, with model and thinking from it", () => {
  const snap = parseSessionSnapshot(
    [
      JSON.stringify(PI_HEADER),
      JSON.stringify({ type: "model_change", id: "m1", parentId: null, timestamp: "2026-01-01T00:00:00.100Z", provider: "anthropic", modelId: "claude-sonnet-4.5" }),
      JSON.stringify({ type: "thinking_level_change", id: "t1", parentId: "m1", timestamp: "2026-01-01T00:00:00.200Z", thinkingLevel: "high" }),
      JSON.stringify({ type: "session_info", id: "i1", parentId: "t1", timestamp: "2026-01-01T00:00:00.300Z", name: "Refactor the reducer" }),
      JSON.stringify({ type: "message", id: "sys", parentId: "i1", timestamp: "2026-01-01T00:00:00.400Z", message: { role: "system", content: "prompt" } }),
      user("u1", "sys", "hello"),
      // A branch nobody followed, appended before the surviving path went on.
      user("u2", "sys", "a stale branch"),
      assistant("a1", "u1", "hi there"),
    ].join("\n"),
  )!;
  expect(snap.kind).toBe("pi");
  expect(snap.id).toBe("s1");
  expect(snap.agentId).toBe("pi");
  expect(snap.cwd).toBe("/w");
  expect(snap.name).toBe("Refactor the reducer");
  expect(snap.model).toEqual({ id: "claude-sonnet-4.5", provider: "anthropic" });
  expect(snap.thinkingLevel).toBe("high");
  expect(snap.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
  expect((snap.messages[0] as { content: { text: string }[] }).content[0].text).toBe("hello");
});

test("a Pi message stamped ISO reads as ms, and an entry's own model names it when nothing changed hands", () => {
  const snap = parseSessionSnapshot(
    [JSON.stringify(PI_HEADER), user("u1", null, "hi"), assistant("a1", "u1", "yo", { model: "m-x", provider: "p-y", thinkingLevel: "low" })].join("\n"),
  )!;
  expect((snap.messages[1] as { timestamp: number }).timestamp).toBe(Date.parse("2026-01-01T00:00:02.000Z"));
  expect(snap.model).toEqual({ id: "m-x", provider: "p-y" });
  expect(snap.thinkingLevel).toBe("low");
});

test("an external session reads its header and flat message records", () => {
  const snap = parseSessionSnapshot(
    [
      JSON.stringify({
        type: "pipi_external_session",
        id: "x1",
        agentId: "claude",
        driver: "claude",
        cwd: "/w",
        name: "Notes",
        model: { id: "claude-opus", provider: "anthropic" },
        thinkingLevel: "medium",
        context: { tokens: 1200, window: 200000 },
      }),
      JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "look" }], timestamp: "2026-01-01T00:00:01.000Z" } }),
      JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "done" }] } }),
    ].join("\n"),
  )!;
  expect(snap.kind).toBe("external");
  expect(snap.id).toBe("x1");
  expect(snap.agentId).toBe("claude");
  expect(snap.driver).toBe("claude");
  expect(snap.name).toBe("Notes");
  expect(snap.model?.id).toBe("claude-opus");
  expect(snap.thinkingLevel).toBe("medium");
  expect(snap.context).toEqual({ tokens: 1200, window: 200000 });
  expect(snap.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
  expect((snap.messages[0] as { timestamp: number }).timestamp).toBe(Date.parse("2026-01-01T00:00:01.000Z"));
});

test("a stale background flag on a saved tool call does not survive the read unless the daemon process is still warm", () => {
  const raw = [
    JSON.stringify({ type: "pipi_external_session", agentId: "claude" }),
    JSON.stringify({
      type: "message",
      message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bash", background: true, arguments: {} }] },
    }),
  ].join("\n");
  const cold = parseSessionSnapshot(raw)!;
  expect((cold.messages[0] as { content: { background?: boolean }[] }).content[0].background).toBeUndefined();

  const warm = parseSessionSnapshot(raw, { keepBackgroundTools: true })!;
  expect((warm.messages[0] as { content: { background?: boolean }[] }).content[0].background).toBe(true);
});

test("compaction and context edits change model context, never the saved conversation", () => {
  const snap = parseSessionSnapshot(
    [
      JSON.stringify(PI_HEADER),
      user("u0", null, "very old"),
      assistant("a0", "u0", "old reply", { model: "claude-old", provider: "anthropic" }),
      JSON.stringify({
        type: "compaction",
        id: "c1",
        parentId: "a0",
        timestamp: "2026-01-01T00:00:03.000Z",
        tokensBefore: 50000,
        firstKeptEntryId: "c1",
        summary: "Earlier summary that a later compaction supersedes",
      }),
      user("u1", "c1", "before second compaction"),
      JSON.stringify({
        type: "compaction",
        id: "c2",
        parentId: "u1",
        timestamp: "2026-01-01T00:00:04.000Z",
        tokensBefore: 120000,
        firstKeptEntryId: "u1",
        summary: "Latest compaction summary",
      }),
      assistant("a1", "c2", "raw verbose output", { model: "claude-sonnet-4-5", provider: "anthropic" }),
      JSON.stringify({
        type: "context_edit",
        id: "ce1",
        parentId: "a1",
        timestamp: "2026-01-01T00:00:05.000Z",
        targetId: "a1",
        replacement: { content: [{ type: "text", text: "[trimmed tool output]" }] },
      }),
      JSON.stringify({
        type: "branch_summary",
        id: "bs_empty",
        parentId: "ce1",
        timestamp: "2026-01-01T00:00:06.000Z",
        summary: "   ",
      }),
      JSON.stringify({
        type: "message",
        id: "hm1",
        parentId: "bs_empty",
        timestamp: "2026-01-01T00:00:07.000Z",
        message: { role: "hookMessage", customType: "note", display: true, content: "Hook note", timestamp: 1735689607000 },
      }),
      assistant("a2", "hm1", "final answer", { model: "claude-opus-4-6", provider: "anthropic", thinkingLevel: "high" }),
    ].join("\n"),
  )!;

  expect(snap.model).toEqual({ id: "claude-opus-4-6", provider: "anthropic" });
  expect(snap.thinkingLevel).toBe("high");
  expect(snap.messages.map((m) => m.role)).toEqual(["user", "assistant", "compactionSummary", "user", "compactionSummary", "assistant", "custom", "assistant"]);
  expect(snap.messages[0]).toMatchObject({ content: [{ text: "very old" }] });
  expect(snap.messages[4]).toMatchObject({ summary: "Latest compaction summary" });
  expect(snap.messages[5]).toMatchObject({ content: [{ text: "raw verbose output" }] });
});

test("RPC history follows the engine's leaf, not the last appended branch", () => {
  const entries = [
    JSON.parse(user("u", null, "original question")),
    { type: "compaction", id: "c", parentId: "u", firstKeptEntryId: "c", summary: "summary" },
    JSON.parse(assistant("a", "c", "continued")),
    JSON.parse(user("other", "u", "different branch")),
  ];
  expect(piHistoryMessages(entries, "a").map(m => m.role)).toEqual(["user", "compactionSummary", "assistant"]);
  expect(piHistoryMessages(entries, null)).toEqual([]);
});

test("CRLF endings parse, U+2028 inside a string is not a break, and a torn tail is skipped", () => {
  const good = [JSON.stringify(PI_HEADER), user("u1", null, "one\u2028two"), assistant("a1", "u1", "fine")];
  const raw = `${good.join("\r\n")}\r\n{"type":"message","id":"cut","paren`;
  const snap = parseSessionSnapshot(raw)!;
  expect(snap.messages).toHaveLength(2);
  expect((snap.messages[0] as { content: { text: string }[] }).content[0].text).toBe("one\u2028two");
});

test("anything unrecognized or empty reads as nothing", () => {
  expect(parseSessionSnapshot("")).toBeUndefined();
  expect(parseSessionSnapshot('{"type":"other"}\n{"type":"message"}')).toBeUndefined();
  expect(parseSessionSnapshot("not json\nstill not")).toBeUndefined();
});

test("readSessionSnapshot overlays .pipi-edits.jsonl and scrubs silent edits when persona is true, without touching non-persona reads", async () => {
  const dir = `${os.homedir().replace(/[\\/]+$/, "")}/.pipi-session-file-edits-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
  await fs.mkdir(dir, { recursive: true });
  try {
    const extPath = `${dir}/ext.pipi-agent.jsonl`;
    const u1 = { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 100 };
    const a1 = { role: "assistant", content: [{ type: "text", text: "Draft answer." }], stopReason: "stop", timestamp: 101 };
    const u2 = {
      role: "user",
      content: [{ type: "text", text: '<pipi-message from="s_child" title="Worker" agent="Pi" status="idle">\nDone\n</pipi-message>' }],
      timestamp: 200,
    };
    const a2 = { role: "assistant", content: [{ type: "text", text: "<no-reply/>" }], stopReason: "stop", timestamp: 201 };
    await fs.writeFile(
      extPath,
      [
        JSON.stringify({ type: "pipi_external_session", agentId: "claude", driver: "claude", cwd: dir }),
        ...([u1, a1, u2, a2].map((message) => JSON.stringify({ type: "message", message }))),
      ].join("\n") + "\n",
    );
    await fs.writeFile(
      `${extPath}.pipi-edits.jsonl`,
      JSON.stringify({
        type: "message_edit",
        key: JSON.stringify([101, "Draft answer."]),
        original: "Draft answer.",
        originalAt: 101,
        content: "Edited answer.",
        at: 201,
        turnAt: 200,
        userAt: 200,
      }) + "\n",
    );

    const ordinary = await readSessionSnapshot(extPath);
    expect(ordinary).toBeDefined();
    expect((ordinary!.messages[1] as { content: { text: string }[]; versions?: unknown[] }).content[0].text).toBe("Draft answer.");
    expect((ordinary!.messages[1] as { versions?: unknown[] }).versions).toBeUndefined();
    expect((ordinary!.messages[3] as { content: { text: string }[] }).content[0].text).toBe("<no-reply/>");

    const personaSnap = await readSessionSnapshot(extPath, { persona: true });
    expect(personaSnap).toBeDefined();
    const edited = personaSnap!.messages[1] as { content: { text: string }[]; versions?: { content: string; at: number }[] };
    expect(edited.content[0].text).toBe("Edited answer.");
    expect(edited.versions?.length).toBe(2);
    expect((personaSnap!.messages[3] as { silentEdit?: boolean; content: { text: string }[] }).silentEdit).toBe(true);
    expect((personaSnap!.messages[3] as { content: { text: string }[] }).content[0].text).toBe("");

    // Pi JSONL file also overlays edits when persona is true.
    const piPath = `${dir}/pi.jsonl`;
    await fs.writeFile(
      piPath,
      [
        JSON.stringify(PI_HEADER),
        JSON.stringify({ type: "message", id: "u1", parentId: null, timestamp: 100, message: u1 }),
        JSON.stringify({ type: "message", id: "a1", parentId: "u1", timestamp: 101, message: a1 }),
      ].join("\n") + "\n",
    );
    await fs.writeFile(
      `${piPath}.pipi-edits.jsonl`,
      JSON.stringify({
        type: "message_edit",
        key: JSON.stringify([101, "Draft answer."]),
        original: "Draft answer.",
        originalAt: 101,
        content: "Pi Edited answer.",
        at: 105,
      }) + "\n",
    );
    const piPersona = await readSessionSnapshot(piPath, { persona: true });
    expect((piPersona!.messages[1] as { content: { text: string }[]; versions?: unknown[] }).content[0].text).toBe("Pi Edited answer.");
    expect((piPersona!.messages[1] as { versions?: unknown[] }).versions?.length).toBe(2);
  } finally {
    await fs.unlink(`${dir}/ext.pipi-agent.jsonl`).catch(() => undefined);
    await fs.unlink(`${dir}/ext.pipi-agent.jsonl.pipi-edits.jsonl`).catch(() => undefined);
    await fs.unlink(`${dir}/pi.jsonl`).catch(() => undefined);
    await fs.unlink(`${dir}/pi.jsonl.pipi-edits.jsonl`).catch(() => undefined);
    await fs.rmdir(dir).catch(() => undefined);
  }
});

test("parseSessionTailSnapshot handles single-pass JSON parsing and multi-byte UTF-8 offsets accurately", () => {
  const header = JSON.stringify({ type: "pipi_external_session", id: "utf8-tail", agentId: "claude", driver: "claude", cwd: "/w" });
  const lines = [
    JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "第一轮对话 🚀" }], timestamp: 100 } }),
    JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "回复一 ✨" }], timestamp: 101 } }),
    JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "第二轮对话 🎉" }], timestamp: 200 } }),
    JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "回复二 ✅" }], timestamp: 201 } }),
  ];
  const encoder = new TextEncoder();
  const headEndBytes = encoder.encode(`${header}\n`).length;
  const tailText = `${lines.join("\n")}\n`;
  const totalBytes = headEndBytes + encoder.encode(tailText).length;
  const snap = parseSessionTailSnapshot(
    { headLine: header, tailText, tailOffsetBytes: headEndBytes, totalBytes, headEndBytes, lineStartBytes: headEndBytes },
    { minTurns: 1 },
  )!;
  expect(snap.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
  expect((snap.messages[0] as { content: { text: string }[] }).content[0].text).toBe("第二轮对话 🎉");
  expect(snap.truncatedHead).toBe(true);
  const expectedOffset = headEndBytes + encoder.encode(`${lines[0]}\n${lines[1]}\n`).length;
  expect(snap.headOffsetBytes).toBe(expectedOffset);
});
