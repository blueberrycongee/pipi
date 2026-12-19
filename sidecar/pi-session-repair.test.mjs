import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { tempDir } from "../tests/node-temp.mjs";
import {
  classifyPiSessionError,
  hasAttachmentPlan,
  humanizePiSessionError,
  repairPiSessionEntries,
  repairPiSessionFile,
  prunePiSessionRepairBackups,
  sanitizeWireImages,
  validatePromptPayload,
} from "./pi-session-repair.mjs";

const ts = "2026-01-01T00:00:00.000Z";
const header = { type: "session", version: 3, id: "sess-test", timestamp: ts, cwd: "/tmp/project" };

function messageEntry(id, parentId, message) {
  return { type: "message", id, parentId, timestamp: ts, message };
}
function user(textOrContent, timestamp = 1) {
  return { role: "user", content: textOrContent, timestamp };
}
function assistant(textOrContent, extra = {}) {
  return {
    role: "assistant",
    content: typeof textOrContent === "string" ? [{ type: "text", text: textOrContent }] : textOrContent,
    provider: "mock",
    model: "mock-1",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop",
    timestamp: 2,
    ...extra,
  };
}
function system() {
  return { role: "system", content: "system", timestamp: 0 };
}
function repairBackups(file) {
  const dir = path.dirname(file);
  const prefix = `${path.basename(file)}.repair-`;
  return fs.readdirSync(dir).filter((name) => name.startsWith(prefix) && name.endsWith(".bak")).map((name) => path.join(dir, name)).sort();
}
function readJsonl(file) {
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
}
function writeJsonl(file, entries) {
  fs.writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
}
function byId(entries) {
  return new Map(entries.filter((entry) => entry.id).map((entry) => [entry.id, entry]));
}
function assertTreeLinks(entries) {
  const ids = byId(entries);
  for (const entry of entries) {
    if (entry.type === "session") continue;
    if (entry.parentId == null) continue;
    assert.ok(ids.has(entry.parentId), `${entry.id} has a surviving parent ${entry.parentId}`);
  }
}
function activePath(entries) {
  const ids = byId(entries);
  let cur = entries.at(-1);
  const out = [];
  const seen = new Set();
  while (cur && cur.type !== "session") {
    assert.ok(!seen.has(cur.id), "active path must not cycle");
    seen.add(cur.id);
    out.unshift(cur);
    cur = cur.parentId ? ids.get(cur.parentId) : undefined;
  }
  return out;
}

test("L1 prompt contract rejects empty payloads and counts only real attachments/images", () => {
  assert.equal(validatePromptPayload({ text: "" }).ok, false);
  assert.equal(validatePromptPayload({ text: "   \n\t" }).ok, false);
  assert.equal(validatePromptPayload({ text: undefined, attachments: { images: [], files: [] } }).ok, false);
  assert.equal(validatePromptPayload({ text: "", attachments: { images: [{}], files: [{}] } }).ok, false);
  assert.equal(validatePromptPayload({ text: "", attachments: { files: [{ path: "README.md" }] } }).ok, true);
  assert.equal(hasAttachmentPlan([{ path: " x " }]), true);
  const img = { type: "image", data: "aGVsbG8=", mimeType: "image/png" };
  assert.equal(validatePromptPayload({ text: "", images: [img] }).ok, true);
  assert.deepEqual(sanitizeWireImages([img, { type: "image", data: "not base64!", mimeType: "image/png" }]), [img]);
});

test("error classification is surgical: structural 400 only, never auth/quota/rate-limit/5xx", () => {
  assert.equal(classifyPiSessionError('400 {"type":"error","error":{"type":"invalid_request_error","message":"messages.1.content: missing text in content"}}').kind, "structural");
  assert.equal(classifyPiSessionError("400 tool_use without tool_result").reason, "orphan_tool_call");
  assert.equal(classifyPiSessionError("400 could not process image: invalid base64 image data").reason, "malformed_image");
  assert.equal(classifyPiSessionError("400 invalid_encrypted_content in thinking block").kind, "irreversible");
  for (const raw of [
    "401 invalid api key",
    "403 forbidden",
    "429 rate limit exceeded",
    "500 internal server error",
    "529 overloaded",
    '400 {"type":"error","error":{"type":"rate_limit_error","message":"Missing text in content"}}',
    '400 {"type":"error","error":{"type":"invalid_request_error","message":"Missing text in content","status":429}}',
  ]) {
    assert.equal(classifyPiSessionError(raw).kind, "other", raw);
  }
  assert.match(humanizePiSessionError("400 invalid_encrypted_content") || "", /encrypted reasoning/);
  assert.equal(humanizePiSessionError("401 invalid api key"), undefined);
});

test("removes an empty user message, preserves every healthy turn, reconnects parentId, and writes one backup", (t) => {
  const tmp = tempDir("pi-repair-empty-user-");
  const file = path.join(tmp, "session.jsonl");
  const entries = [
    header,
    messageEntry("sys", null, system()),
    messageEntry("u1", "sys", user("first healthy question")),
    messageEntry("a1", "u1", assistant("first healthy answer")),
    messageEntry("bad", "a1", user([{ type: "text", text: "" }], 3)),
    messageEntry("u2", "bad", user("please retry this")),
    messageEntry("err", "u2", assistant([], { stopReason: "error", errorMessage: "400 Missing text in content", timestamp: 4 })),
  ];
  writeJsonl(file, entries);
  const raw = fs.readFileSync(file, "utf8");
  const result = repairPiSessionFile(file, { stripTrailingUserForReplay: { text: "please retry this" }, now: 1000 });
  assert.equal(result.repaired, true);
  assert.ok(result.removedEntryIds.includes("bad"));
  assert.ok(result.removedEntryIds.includes("err"));
  assert.equal(result.strippedTrailingUser, true);
  const backups = repairBackups(file);
  assert.equal(backups.length, 1);
  assert.equal(fs.readFileSync(backups[0], "utf8"), raw);

  const repaired = readJsonl(file);
  assertTreeLinks(repaired);
  const ids = byId(repaired);
  assert.ok(!ids.has("bad"), "the poisoned user node is gone");
  assert.ok(!ids.has("u2"), "the failed prompt is stripped exactly once for replay");
  assert.ok(!ids.has("err"), "the failed error leaf is gone");
  assert.deepEqual(ids.get("u1").message.content, "first healthy question");
  assert.deepEqual(ids.get("a1").message.content[0].text, "first healthy answer");
  assert.equal(repaired.at(-1).id, "a1", "the surviving active leaf is the file leaf Pi reloads");
  const pathIds = activePath(repaired).map((entry) => entry.id);
  assert.deepEqual(pathIds, ["sys", "u1", "a1"]);
});

test("cleans empty text blocks instead of deleting a partly valid user or assistant message", () => {
  const entries = [
    header,
    messageEntry("sys", null, system()),
    messageEntry("u1", "sys", user([{ type: "text", text: "" }, { type: "text", text: "keep me" }])),
    messageEntry("a1", "u1", assistant([{ type: "text", text: "" }, { type: "text", text: "answer" }])),
  ];
  const result = repairPiSessionEntries(entries);
  assert.equal(result.repaired, true);
  const ids = byId(result.entries);
  assert.deepEqual(ids.get("u1").message.content, [{ type: "text", text: "keep me" }]);
  assert.deepEqual(ids.get("a1").message.content, [{ type: "text", text: "answer" }]);
  assert.deepEqual(result.cleanedEntryIds.sort(), ["a1", "u1"]);
  assert.equal(result.removedEntryIds.length, 0);
});

test("synthesizes a missing toolResult and re-chains the next turn without dropping history", () => {
  const entries = [
    header,
    messageEntry("sys", null, system()),
    messageEntry("u1", "sys", user("run a tool")),
    messageEntry("a1", "u1", assistant([{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "ls" } }], { stopReason: "toolUse" })),
    messageEntry("u2", "a1", user("what happened?")),
  ];
  const result = repairPiSessionEntries(entries, { now: 1234 });
  assert.equal(result.repaired, true);
  assert.equal(result.insertedEntryIds.length, 1);
  const ids = byId(result.entries);
  const synthetic = ids.get(result.insertedEntryIds[0]);
  assert.equal(synthetic.message.role, "toolResult");
  assert.equal(synthetic.message.toolCallId, "call-1");
  assert.equal(synthetic.message.isError, true);
  assert.match(synthetic.message.content[0].text, /interrupted/);
  assert.equal(synthetic.parentId, "a1");
  assert.equal(ids.get("u2").parentId, synthetic.id);
  assertTreeLinks(result.entries);
});

test("removes an orphaned toolResult and malformed image blocks only from the poisoned message", () => {
  const entries = [
    header,
    messageEntry("sys", null, system()),
    messageEntry("u1", "sys", user([{ type: "text", text: "look" }, { type: "image", data: "%%%", mimeType: "image/png" }])),
    messageEntry("tr", "u1", { role: "toolResult", toolCallId: "missing", toolName: "bash", content: [{ type: "text", text: "orphan" }], isError: false, timestamp: 2 }),
  ];
  const result = repairPiSessionEntries(entries);
  assert.equal(result.repaired, true);
  assert.ok(result.removedEntryIds.includes("tr"));
  const ids = byId(result.entries);
  assert.deepEqual(ids.get("u1").message.content, [{ type: "text", text: "look" }]);
  assertTreeLinks(result.entries);
});

test("repairs only the active branch and leaves healthy alternate-branch entries byte-equivalent", () => {
  const alternate = messageEntry("alt-user", "a1", user("alternate branch stays here"));
  const entries = [
    header,
    messageEntry("sys", null, system()),
    messageEntry("u1", "sys", user("main question")),
    messageEntry("a1", "u1", assistant("main answer")),
    alternate,
    messageEntry("bad", "a1", user("")),
    messageEntry("u2", "bad", user("current branch")),
  ];
  const result = repairPiSessionEntries(entries, { now: 99 });
  assert.equal(result.repaired, true);
  const ids = byId(result.entries);
  assert.deepEqual(ids.get("alt-user"), alternate, "the untouched alternate branch entry is not rewritten");
  assert.equal(ids.get("alt-user").parentId, "a1");
  assertTreeLinks(result.entries);
  assert.ok(activePath(result.entries).some((entry) => entry.id === "u2"), "the active branch remains the current branch");
});

test("updates compaction firstKeptEntryId when its boundary entry is the poisoned node", () => {
  const entries = [
    header,
    messageEntry("sys", null, system()),
    messageEntry("bad", "sys", user("")),
    messageEntry("u1", "bad", user("kept after compaction")),
    { type: "compaction", id: "compact", parentId: "u1", timestamp: ts, summary: "summary", firstKeptEntryId: "bad", tokensBefore: 10 },
    messageEntry("u2", "compact", user("after compaction")),
  ];
  const result = repairPiSessionEntries(entries);
  assert.equal(result.repaired, true);
  const compact = byId(result.entries).get("compact");
  assert.equal(compact.firstKeptEntryId, "u1");
  assertTreeLinks(result.entries);
});

test("does not rewrite a healthy file, does not create a backup, and preserves bytes", () => {
  const tmp = tempDir("pi-repair-healthy-");
  const file = path.join(tmp, "session.jsonl");
  const entries = [
    header,
    messageEntry("sys", null, system()),
    messageEntry("u1", "sys", user("healthy")),
    messageEntry("a1", "u1", assistant("healthy answer")),
  ];
  writeJsonl(file, entries);
  const raw = fs.readFileSync(file, "utf8");
  const result = repairPiSessionFile(file, { now: 1 });
  assert.equal(result.repaired, false);
  assert.equal(result.reason, "no_poison_found");
  assert.equal(fs.readFileSync(file, "utf8"), raw);
  assert.deepEqual(repairBackups(file), []);
});

test("repair is deterministic about the trailing prompt: no match means the user turn is kept", () => {
  const entries = [
    header,
    messageEntry("sys", null, system()),
    messageEntry("bad", "sys", user("")),
    messageEntry("u2", "bad", user("actual prompt")),
    messageEntry("err", "u2", assistant([], { stopReason: "error", errorMessage: "400 Missing text in content" })),
  ];
  const result = repairPiSessionEntries(entries, { stripTrailingUserForReplay: { text: "different prompt" } });
  assert.equal(result.repaired, true);
  assert.equal(result.strippedTrailingUser, false);
  assert.ok(byId(result.entries).has("u2"));
});

test("five consecutive repairs keep only the newest three timestamped backups", async (t) => {
  const tmp = tempDir("pi-repair-retention-");
  const file = path.join(tmp, "session.jsonl");
  const writeBroken = (attempt) => writeJsonl(file, [
    header,
    messageEntry("sys", null, system()),
    messageEntry("bad", "sys", user("")),
    messageEntry(`u-${attempt}`, "bad", user(`attempt ${attempt}`)),
    messageEntry(`err-${attempt}`, `u-${attempt}`, assistant([], { stopReason: "error", errorMessage: "400 Missing text in content" })),
  ]);

  for (let attempt = 0; attempt < 5; attempt++) {
    writeBroken(attempt);
    const result = repairPiSessionFile(file, { now: 1000 + attempt });
    assert.equal(result.repaired, true);
    await new Promise((resolve) => setTimeout(resolve, 8));
  }

  for (let index = 0; index < 50 && repairBackups(file).length > 3; index++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const backups = repairBackups(file);
  assert.equal(backups.length, 3);
  const kept = backups.map((backup) => fs.readFileSync(backup, "utf8")).join("\n");
  assert.equal(kept.includes("attempt 0"), false);
  assert.equal(kept.includes("attempt 1"), false);
  for (const attempt of [2, 3, 4]) assert.equal(kept.includes(`attempt ${attempt}`), true);
});

test("manual backup pruning recognizes the legacy overwrite backup and never throws for a missing session", async () => {
  const tmp = tempDir("pi-repair-prune-");
  const file = path.join(tmp, "missing.jsonl");
  await assert.doesNotReject(() => prunePiSessionRepairBackups(file, { keep: 3 }));

  const legacy = `${file}.repair-bak`;
  fs.writeFileSync(legacy, "old");
  const personal = `${file}.repair-before-upgrade.bak`;
  fs.writeFileSync(personal, "keep");
  const stamped = [0, 1, 2].map((index) => `${file}.repair-20260101T00000${index}000Z-000001-aaaa.bak`);
  stamped.forEach((backup, index) => {
    fs.writeFileSync(backup, `backup ${index}`);
    const when = new Date(Date.UTC(2026, 0, 1, 0, 0, index + 1));
    fs.utimesSync(backup, when, when);
  });
  const old = new Date(Date.UTC(2025, 11, 31));
  fs.utimesSync(legacy, old, old);
  fs.utimesSync(personal, old, old);

  const result = await prunePiSessionRepairBackups(file, { keep: 3 });
  assert.equal(result.deleted, 1);
  assert.equal(fs.existsSync(legacy), false);
  assert.equal(fs.readFileSync(personal, "utf8"), "keep");
  assert.equal(result.kept, 3);
});
