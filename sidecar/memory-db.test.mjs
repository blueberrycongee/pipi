import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  checkpointMemoryDb,
  compactMemories,
  describeMemorySchema,
  detachString,
  forgetMemory,
  importLegacyMemoryMd,
  indexGroupMessage,
  indexSessionTranscript,
  listMemories,
  listPinnedMemories,
  memoryDbPath,
  openMemoryDb,
  pruneIndexedMessages,
  pruneOrphanSessionIndexes,
  queryMemorySql,
  rememberMemory,
  searchMemory,
} from "./memory-db.mjs";

function tmpHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-memory-db-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

function openTestDb(t) {
  const home = tmpHome(t);
  const db = openMemoryDb(home);
  t.after(() => {
    try {
      db.close();
    } catch {}
  });
  return { home, db };
}

function writeLines(file, lines, mtimeSeconds = 1_700_000_000) {
  fs.writeFileSync(file, `${lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n")}\n`);
  const at = new Date(mtimeSeconds * 1000);
  fs.utimesSync(file, at, at);
}

function appendLines(file, lines, mtimeSeconds) {
  fs.appendFileSync(file, `${lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n")}\n`);
  const at = new Date(mtimeSeconds * 1000);
  fs.utimesSync(file, at, at);
}

test("openMemoryDb creates an owner-only WAL database with the memory schema and triggers", (t) => {
  const { home, db } = openTestDb(t);
  const file = memoryDbPath(home);
  assert.equal(fs.existsSync(file), true);
  if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(db.prepare("PRAGMA journal_mode").get().journal_mode, "wal");
  assert.equal(db.prepare("PRAGMA synchronous").get().synchronous, 1);
  assert.equal(db.prepare("PRAGMA foreign_keys").get().foreign_keys, 1);
  assert.equal(db.prepare("PRAGMA busy_timeout").get().timeout, 3000);
  assert.equal(db.prepare("PRAGMA cache_size").get().cache_size, -4000);
  assert.equal(db.prepare("PRAGMA mmap_size").get().mmap_size, 0);
  assert.equal(db.prepare("PRAGMA temp_store").get().temp_store, 1);
  assert.equal(db.prepare("PRAGMA journal_size_limit").get().journal_size_limit, 8388608);
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 2);
  assert.deepEqual(checkpointMemoryDb(db), { checkpointed: true });

  const sessionColumns = new Set(db.prepare("PRAGMA table_info(indexed_sessions)").all().map((row) => row.name));
  for (const column of ["indexed_offset", "indexed_lines", "header_hash"]) assert.ok(sessionColumns.has(column), `${column} missing`);

  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'trigger')").all().map((row) => row.name));
  for (const name of [
    "memories",
    "memories_fts",
    "indexed_sessions",
    "indexed_messages",
    "messages_fts",
    "memories_ai",
    "memories_ad",
    "memories_au",
    "indexed_messages_ai",
    "indexed_messages_ad",
    "indexed_messages_au",
  ]) {
    assert.ok(tables.has(name), `${name} missing`);
  }

  db.prepare("INSERT INTO memories (id, title, content, created_at, updated_at) VALUES ('fts', 'Token', 'unicode61 FTS5 trigger row', 1, 1)").run();
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM memories_fts WHERE memories_fts MATCH 'unicode61'").get().count, 1);
  db.prepare("UPDATE memories SET content = 'replacement text' WHERE id = 'fts'").run();
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM memories_fts WHERE memories_fts MATCH 'unicode61'").get().count, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM memories_fts WHERE memories_fts MATCH 'replacement'").get().count, 1);
  db.prepare("DELETE FROM memories WHERE id = 'fts'").run();
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM memories_fts WHERE memories_fts MATCH 'replacement'").get().count, 0);
});

test("rememberMemory creates and updates memories, forgetMemory soft-archives and hard-deletes", (t) => {
  const { db } = openTestDb(t);
  const created = rememberMemory(db, {
    title: "SQLite memory",
    content: "Use node:sqlite with FTS5 for memory.",
    scope: "project",
    project: "/repo/pipi",
    kind: "decision",
    personaId: "pip",
    tags: ["sqlite", "memory", "sqlite"],
    pinned: true,
  });
  assert.match(created.id, /^mem_/);
  assert.equal(created.persona_id, "pip");
  assert.equal(created.kind, "decision");
  assert.equal(created.tags, "sqlite memory");
  assert.equal(created.pinned, 1);

  const updated = rememberMemory(db, { id: created.id, content: "Updated decision: keep the memory layer zero-dependency." });
  assert.equal(updated.title, "SQLite memory", "omitted fields survive an update");
  assert.equal(updated.content, "Updated decision: keep the memory layer zero-dependency.");
  assert.equal(updated.created_at, created.created_at);
  assert.ok(updated.updated_at >= created.updated_at);
  assert.equal(searchMemory(db, "zero dependency").results.some((hit) => hit.id === created.id), true);

  assert.throws(() => rememberMemory(db, { title: "bad", content: "bad", scope: "workspace" }), /scope must be one of/);
  assert.throws(() => rememberMemory(db, { title: "bad", content: "bad", kind: "other" }), /kind must be one of/);

  const forgotten = forgetMemory(db, created.id);
  assert.equal(forgotten.forgotten, true);
  assert.equal(forgotten.hard, false);
  assert.equal(searchMemory(db, "zero dependency").results.length, 0, "archived rows are not active hits");
  assert.equal(db.prepare("SELECT archived_at FROM memories WHERE id = ?").get(created.id).archived_at !== null, true);

  const hard = forgetMemory(db, created.id, { hard: true });
  assert.equal(hard.forgotten, true);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM memories WHERE id = ?").get(created.id).count, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM memories_fts WHERE memories_fts MATCH 'zero'").get().count, 0);
});

test("searchMemory finds English, Chinese and code terms in memories and messages without FTS injection", async (t) => {
  const { home, db } = openTestDb(t);
  const memory = rememberMemory(db, {
    title: "DatabaseSync 决策",
    content: "我们选择 node:sqlite，中文记忆 substring 也必须能搜到；代码符号 crypto.randomUUID() 也要安全。",
    scope: "project",
    project: "/repo/pipi",
    personaId: "pip",
    kind: "decision",
  });
  rememberMemory(db, {
    title: "Other project",
    content: "node:sqlite elsewhere",
    scope: "project",
    project: "/repo/other",
    personaId: "other",
  });

  const file = path.join(home, "session.jsonl");
  writeLines(file, [
    { type: "session", id: "s-memory", timestamp: "2025-01-01T00:00:00.000Z" },
    { type: "session_info", name: "SQLite indexing session" },
    { type: "message", timestamp: "2025-01-01T00:00:01.000Z", message: { role: "user", content: [{ type: "text", text: "Please inspect DatabaseSync and 中文索引" }], timestamp: 1 } },
    { type: "message", timestamp: "2025-01-01T00:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: "node:sqlite is indexed safely" }], timestamp: 2 } },
  ]);
  await indexSessionTranscript(db, { sessionId: "s-memory", title: "SQLite indexing session", personaId: "pip", agentId: "pi", cwd: "/repo/pipi", filePath: file });

  for (const query of ["DatabaseSync", "中文记忆", "node sqlite", "crypto.randomUUID()"]) {
    const result = searchMemory(db, query, { project: "/repo/pipi" });
    assert.ok(result.results.length > 0, `${query} should hit`);
  }
  assert.doesNotThrow(() => searchMemory(db, "\"); DROP TABLE memories; --", { project: "/repo/pipi" }));
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM memories").get().count >= 1, true, "the punctuation-heavy query never became DDL");

  const mixed = searchMemory(db, "DatabaseSync", { project: "/repo/pipi", personaId: "pip" });
  assert.ok(mixed.results.some((hit) => hit.source === "memory" && hit.id === memory.id));
  const messageHit = mixed.results.find((hit) => hit.source === "message");
  assert.ok(messageHit, "message hits are merged with memory hits");
  assert.equal(messageHit.session_title, "SQLite indexing session");
  assert.equal(typeof messageHit.snippet, "string");
  assert.equal(typeof messageHit.rank, "number");
  assert.equal(typeof messageHit.at, "number");

  const filtered = searchMemory(db, "node sqlite", { project: "/repo/pipi" });
  assert.equal(filtered.results.some((hit) => hit.title === "Other project"), false);
  const degraded = searchMemory(db, "中文记忆 no-such-term");
  assert.equal(degraded.mode, "or");
  assert.ok(degraded.results.length > 0, "zero-hit AND degrades to a safe OR search");
});

test("listPinnedMemories returns compact injectable text within byte and row caps", (t) => {
  const { db } = openTestDb(t);
  rememberMemory(db, { id: "global-pin", title: "Global preference", content: "Answer briefly.", scope: "global", pinned: 1 });
  rememberMemory(db, { id: "persona-pin", title: "Persona fact", content: "The user likes SQLite.", personaId: "pip", pinned: 1 });
  rememberMemory(db, { id: "project-pin", title: "Project decision", content: "pipi uses node:sqlite.", personaId: "pip", scope: "project", project: "/repo/pipi", kind: "decision", pinned: 1 });
  rememberMemory(db, { id: "other-project", title: "Other decision", content: "same-owner other project", personaId: "pip", scope: "project", project: "/repo/other", pinned: 1 });
  rememberMemory(db, { id: "other-persona-project", title: "Other persona decision", content: "must not leak", personaId: "other", scope: "project", project: "/repo/pipi", pinned: 1 });
  rememberMemory(db, { id: "unpinned", title: "Unpinned", content: "not shown", personaId: "pip", pinned: 0 });

  const pinned = listPinnedMemories(db, "pip", { project: "/repo/pipi" });
  assert.deepEqual(pinned.memories.map((row) => row.id).sort(), ["global-pin", "persona-pin", "project-pin"]);
  assert.equal(pinned.truncated, false);
  assert.match(pinned.text, /\[fact\] Persona fact/);
  assert.match(pinned.text, /\[decision\] Project decision/);
  assert.doesNotMatch(pinned.text, /must not leak|not shown/);

  const opening = listPinnedMemories(db, "pip");
  assert.deepEqual(opening.memories.map((row) => row.id).sort(), ["global-pin", "other-project", "persona-pin", "project-pin"], "a projectless opening receives this persona's own explicitly pinned project memories");
  assert.equal(opening.memories.some((row) => row.id === "other-persona-project"), false, "another persona's project pin never leaks");
  assert.equal(listPinnedMemories(db, "other").memories.some((row) => row.id === "project-pin"), false, "another persona never receives pip's project pin");
  assert.deepEqual(listPinnedMemories(db, "pip", { project: "/repo/pipi/" }).memories.map((row) => row.id).sort(), pinned.memories.map((row) => row.id).sort(), "trailing slashes are equivalent in project filters");

  const capped = listPinnedMemories(db, "pip", { project: "/repo/pipi", maxBytes: 72, limit: 2 });
  assert.ok(capped.bytes <= 72);
  assert.ok(capped.rowCount <= 2);
  assert.equal(capped.truncated, true);
  assert.equal(Buffer.byteLength(capped.text, "utf8"), capped.bytes);
});

test("searchMemory recalls compound Chinese across title/body and applies pinned, kind, source and recency weights", async (t) => {
  const { home, db } = openTestDb(t);
  const now = Date.now();
  rememberMemory(db, {
    id: "compound-target",
    title: "记忆架构升级方案",
    content: "置顶预算、混合检索和结构化记忆由这里统一约束。",
    personaId: "pip",
    scope: "project",
    project: "/repo/pipi",
    kind: "decision",
    pinned: true,
    dedupe: false,
  });
  rememberMemory(db, {
    id: "compound-fresh-fact",
    title: "普通笔记",
    content: "置顶 记忆 架构 这些词散落在一条普通事实里。",
    personaId: "pip",
    kind: "fact",
    dedupe: false,
  });
  db.prepare("UPDATE memories SET updated_at = ? WHERE id = ?").run(now - 120 * 24 * 60 * 60 * 1000, "compound-target");
  db.prepare("UPDATE memories SET updated_at = ? WHERE id = ?").run(now, "compound-fresh-fact");

  const compound = searchMemory(db, "置顶记忆架构", { personaId: "pip", includeMessages: false });
  assert.equal(compound.mode, "and");
  assert.equal(compound.results[0]?.id, "compound-target", JSON.stringify(compound.results));
  assert.ok(compound.results.some((hit) => hit.id === "compound-fresh-fact"), "segmented compound terms can live in different fields");
  assert.ok(compound.results[0].score > compound.results[1]?.score, "scores sort high-to-low");
  assert.equal(compound.results[0].rank, compound.results[0].score);

  const mixed = rememberMemory(db, {
    id: "mixed-script",
    title: "SQLite记忆边界",
    content: "SQLite记忆 应该拆成 Latin 与中文两段检索。",
    personaId: "pip",
    dedupe: false,
  });
  assert.equal(searchMemory(db, "SQLite记忆", { personaId: "pip", includeMessages: false }).results[0]?.id, mixed.id);

  rememberMemory(db, { id: "fresh-same", title: "decay probe", content: "same decay anchor", personaId: "pip", dedupe: false });
  rememberMemory(db, { id: "old-same", title: "decay probe", content: "same decay anchor", personaId: "pip", dedupe: false });
  db.prepare("UPDATE memories SET updated_at = ? WHERE id = ?").run(now, "fresh-same");
  db.prepare("UPDATE memories SET updated_at = ? WHERE id = ?").run(now - 120 * 24 * 60 * 60 * 1000, "old-same");
  const decay = searchMemory(db, "decay anchor", { personaId: "pip", includeMessages: false }).results.filter((hit) => ["fresh-same", "old-same"].includes(hit.id));
  assert.deepEqual(decay.map((hit) => hit.id), ["fresh-same", "old-same"], "unpinned memories decay with age");

  const file = path.join(home, "weights.jsonl");
  writeLines(file, [
    { type: "message", message: { role: "user", content: "source-weight-anchor", timestamp: now - 1000 } },
    { type: "message", message: { role: "assistant", content: "source-weight-anchor", timestamp: now } },
  ]);
  await indexSessionTranscript(db, { sessionId: "weights", personaId: "pip", cwd: "/repo/pipi", filePath: file });
  rememberMemory(db, { id: "source-memory", title: "source-weight-anchor", content: "source-weight-anchor", personaId: "pip", dedupe: false });
  const weighted = searchMemory(db, "source-weight-anchor", { personaId: "pip" }).results;
  assert.equal(weighted[0]?.id, "source-memory", "a same-aged structured memory outranks raw message流水");
});

test("rememberMemory normalizes project keys, supports partial pin/restore updates, and lightweight dedupe", (t) => {
  const { db } = openTestDb(t);
  const created = rememberMemory(db, {
    title: "Project path",
    content: "Path normalization probe",
    scope: "project",
    project: "/repo/pipi/",
    personaId: "pip",
    kind: "decision",
    tags: ["path"],
  });
  assert.equal(created.project, "/repo/pipi");
  assert.equal(rememberMemory(db, { title: "Empty project", content: "empty", project: "   ", dedupe: false }).project, null);

  const pinOnly = rememberMemory(db, { id: created.id, pinned: true });
  assert.equal(pinOnly.title, "Project path");
  assert.equal(pinOnly.content, "Path normalization probe");
  assert.equal(pinOnly.kind, "decision");
  assert.equal(pinOnly.scope, "project");
  assert.equal(pinOnly.pinned, 1);
  const unpinOnly = rememberMemory(db, { id: created.id, pinned: false });
  assert.equal(unpinOnly.pinned, 0);
  forgetMemory(db, created.id);
  assert.notEqual(db.prepare("SELECT archived_at FROM memories WHERE id = ?").get(created.id).archived_at, null);
  const restored = rememberMemory(db, { id: created.id });
  assert.equal(restored.archived_at, null);
  assert.equal(restored.title, "Project path");
  assert.equal(restored.pinned, 0);

  const original = rememberMemory(db, {
    title: "Tea preference",
    content: "User likes jasmine tea",
    personaId: "pip",
    tags: ["tea"],
    pinned: true,
    dedupe: false,
  });
  const merged = rememberMemory(db, {
    title: "  tea   preference ",
    content: "User likes jasmine tea after meals",
    personaId: "pip",
    tags: ["drink"],
  });
  assert.equal(merged.id, original.id);
  assert.equal(merged.memory.id, original.id);
  assert.equal(merged.deduped, true);
  assert.equal(merged.replacedId, original.id);
  assert.equal(merged.pinned, 1, "dedupe merge never clears an existing pin");
  assert.equal(merged.tags, "tea drink");
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM memories WHERE persona_id = 'pip' AND title LIKE '%preference%'").get().count, 1);

  rememberMemory(db, { id: "similar-base", title: "alpha beta gamma", content: "one two three four", personaId: "pip", dedupe: false });
  const hinted = rememberMemory(db, { title: "alpha beta delta", content: "one two three five", personaId: "pip" });
  assert.notEqual(hinted.id, "similar-base");
  assert.equal(hinted.deduped, undefined);
  assert.equal(hinted.similar?.[0]?.id, "similar-base");
  assert.ok(hinted.similar[0].score >= 0.6 && hinted.similar[0].score < 0.85);
  const forced = rememberMemory(db, { title: "Tea preference", content: "User likes jasmine tea", personaId: "pip", dedupe: false });
  assert.notEqual(forced.id, original.id);
  assert.equal(forced.deduped, undefined);
});

test("compactMemories soft-archives duplicate active rows, keeps newest representatives, and never touches pinned rows", (t) => {
  const { db } = openTestDb(t);
  const base = { personaId: "pip", scope: "project", project: "/repo/pipi" };
  rememberMemory(db, { id: "dup-old", title: "Release milestone", content: "shared release body", ...base, dedupe: false });
  rememberMemory(db, { id: "dup-new", title: "Release milestone", content: "shared release body with the newest details", ...base, dedupe: false });
  rememberMemory(db, { id: "dup-pinned", title: "Pinned invariant", content: "pinned shared invariant", ...base, pinned: true, dedupe: false });
  rememberMemory(db, { id: "dup-unpinned", title: "Pinned invariant", content: "pinned shared invariant", ...base, dedupe: false });
  rememberMemory(db, { id: "other-persona-dup-a", title: "Release milestone", content: "shared release body", personaId: "other", scope: "project", project: "/repo/pipi", dedupe: false });
  rememberMemory(db, { id: "unique", title: "Unique", content: "different body", ...base, dedupe: false });
  db.prepare("UPDATE memories SET updated_at = 100 WHERE id = 'dup-old'").run();
  db.prepare("UPDATE memories SET updated_at = 200 WHERE id = 'dup-new'").run();

  const result = compactMemories(db, { personaId: "pip" });
  assert.deepEqual([...result.archivedIds].sort(), ["dup-old", "dup-unpinned"]);
  assert.equal(result.archivedCount, 2);
  assert.equal(result.keptCount, 2);
  const rows = Object.fromEntries(db.prepare("SELECT id, archived_at, pinned FROM memories").all().map((row) => [row.id, row]));
  assert.equal(rows["dup-new"].archived_at, null);
  assert.equal(rows["dup-pinned"].archived_at, null, "pinned duplicates are immune");
  assert.notEqual(rows["dup-old"].archived_at, null, "older duplicate is only soft-archived");
  assert.notEqual(rows["dup-unpinned"].archived_at, null, "unpinned duplicate of a pinned row is archived");
  assert.equal(rows["other-persona-dup-a"].archived_at, null, "persona-scoped compact does not touch another persona");
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM memories").get().count, 6, "compact never hard-deletes");
});

test("importLegacyMemoryMd imports useful MEMORY.md points once and skips boilerplate", (t) => {
  const { db } = openTestDb(t);
  const markdown = [
    "# Memory",
    "",
    "Notes Pip keeps for itself across conversations: who the person is, how they like to work, standing decisions, and threads still open.",
    "",
    "## Preferences",
    "- 用户喜欢极简回答",
    "- (empty)",
    "- Use `node:sqlite` for the memory layer",
    "",
    "## Decisions",
    "1. Keep the daemon free of npm dependencies",
    "```",
    "- not a memory bullet",
    "```",
  ].join("\n");
  const first = importLegacyMemoryMd(db, "pip", markdown);
  assert.equal(first.imported, 3);
  assert.equal(first.skipped, 0);
  const second = importLegacyMemoryMd(db, "pip", markdown);
  assert.equal(second.imported, 0);
  assert.equal(second.skipped, 3);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM memories WHERE persona_id = 'pip'").get().count, 3);
  const rows = db.prepare("SELECT title, tags, scope, kind FROM memories ORDER BY title").all();
  assert.equal(rows.some((row) => row.title.includes("not a memory bullet")), false);
  assert.equal(rows.every((row) => row.scope === "persona" && row.kind === "fact"), true);
  assert.ok(rows.some((row) => row.tags.includes("legacy")));

  forgetMemory(db, first.ids[0]);
  const afterArchive = importLegacyMemoryMd(db, "pip", markdown);
  assert.equal(afterArchive.imported, 0);
  assert.equal(afterArchive.skipped, 3);
  assert.notEqual(db.prepare("SELECT archived_at FROM memories WHERE id = ?").get(first.ids[0]).archived_at, null, "archived legacy rows stay archived");
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM memories WHERE persona_id = 'pip'").get().count, 3, "reimport never duplicates or resurrects");
});

test("listMemories filters, sorts, paginates, escapes LIKE terms, and reports persona-visible stats", (t) => {
  const { db } = openTestDb(t);
  rememberMemory(db, { id: "global-pin", title: "Global red line", content: "Always protect user data.", scope: "global", kind: "preference", tags: "core safety", pinned: true });
  rememberMemory(db, { id: "persona-shared", title: "Shared persona fact", content: "A fact shared by the global persona.", scope: "persona", personaId: "global", kind: "fact" });
  rememberMemory(db, { id: "persona-own", title: "中文偏好", content: "用户喜欢茉莉花茶；100%_literal must stay literal.", scope: "persona", personaId: "pip", kind: "preference", tags: "tea 中文", pinned: true });
  rememberMemory(db, { id: "project-own", title: "Project decision", content: "pipi uses node:sqlite.", scope: "project", project: "/repo/pipi", personaId: "pip", kind: "decision" });
  rememberMemory(db, { id: "wildcard-decoy", title: "Wildcard decoy", content: "100Xyliteral must not match an escaped wildcard query.", scope: "persona", personaId: "pip", kind: "fact" });
  rememberMemory(db, { id: "other-persona", title: "Other secret", content: "must not leak", scope: "persona", personaId: "other", kind: "fact" });
  rememberMemory(db, { id: "project-other-persona", title: "Other project secret", content: "must not leak across personas", scope: "project", project: "/repo/pipi", personaId: "other", kind: "decision" });
  rememberMemory(db, { id: "archived-own", title: "Old thread", content: "archived but visible in stats", scope: "persona", personaId: "pip", kind: "thread" });
  forgetMemory(db, "archived-own");
  for (const [id, stamp] of [
    ["global-pin", 100],
    ["project-own", 200],
    ["persona-shared", 300],
    ["persona-own", 400],
    ["archived-own", 500],
    ["wildcard-decoy", 600],
  ]) {
    db.prepare("UPDATE memories SET updated_at = ? WHERE id = ?").run(stamp, id);
  }
  db.prepare("INSERT INTO indexed_sessions (session_id) VALUES (?)").run("s-list-stats");
  db.prepare("INSERT INTO indexed_messages (id, session_id, role, text, at) VALUES (?, ?, ?, ?, ?)").run("m-list-stats", "s-list-stats", "user", "stats fixture", 1);

  const firstPage = listMemories(db, { personaId: "pip", limit: 2 });
  assert.equal(firstPage.total, 5);
  assert.deepEqual(firstPage.memories.map((row) => row.id), ["persona-own", "global-pin"], "pinned rows lead, newest first");
  assert.deepEqual(firstPage.stats, { activeMemories: 5, pinnedMemories: 2, archivedMemories: 1, pinnedBytes: 145, pinnedBudgetBytes: 4096, indexedSessions: 1, indexedMessages: 1 });
  assert.deepEqual(
    Object.keys(firstPage.memories[0]).sort(),
    ["archived_at", "content", "created_at", "id", "kind", "persona_id", "pinned", "project", "scope", "source_session_id", "tags", "title", "updated_at"].sort(),
    "list rows expose exactly the plain memory columns the UI needs",
  );

  const rest = listMemories(db, { personaId: "pip", limit: 10, offset: 2 });
  assert.deepEqual(rest.memories.map((row) => row.id), ["wildcard-decoy", "persona-shared", "project-own"], "unpinned rows sort by updated_at desc after pinned rows");
  assert.equal(rest.total, 5);
  assert.equal(listMemories(db, { personaId: "pip", offset: 10_000 }).memories.length, 0);
  assert.equal(listMemories(db, { personaId: "pip", limit: 0 }).memories.length, 1, "list limits clamp upward to one row");
  assert.equal(listMemories(db, { personaId: "pip", limit: 999 }).memories.length, 5, "list limits clamp downward to the 500-row ceiling");
  assert.deepEqual(listMemories(db, { personaId: "pip", limit: 2, offset: -4 }).memories.map((row) => row.id), firstPage.memories.map((row) => row.id), "negative offsets clamp to zero");

  const archived = listMemories(db, { personaId: "pip", includeArchived: true, limit: 20 });
  assert.equal(archived.total, 6);
  assert.ok(archived.memories.some((row) => row.id === "archived-own" && row.archived_at !== null));
  assert.equal(listMemories(db, { personaId: "pip" }).memories.some((row) => row.id === "archived-own"), false);

  const pinned = listMemories(db, { personaId: "pip", pinnedOnly: true });
  assert.deepEqual(pinned.memories.map((row) => row.id).sort(), ["global-pin", "persona-own"]);
  assert.equal(pinned.total, 2);
  assert.deepEqual(listMemories(db, { personaId: "pip", kind: "preference" }).memories.map((row) => row.id).sort(), ["global-pin", "persona-own"]);
  assert.deepEqual(listMemories(db, { personaId: "pip", scope: "project" }).memories.map((row) => row.id), ["project-own"]);
  assert.deepEqual(listMemories(db, { personaId: "pip", scope: "global" }).memories.map((row) => row.id), ["global-pin"]);

  assert.deepEqual(listMemories(db, { personaId: "pip", query: "茉莉花茶" }).memories.map((row) => row.id), ["persona-own"]);
  assert.deepEqual(listMemories(db, { personaId: "pip", query: "protect data" }).memories.map((row) => row.id), ["global-pin"]);
  assert.deepEqual(listMemories(db, { personaId: "pip", query: "tea" }).memories.map((row) => row.id), ["persona-own"], "tags participate in keyword filtering");
  const wildcard = listMemories(db, { personaId: "pip", query: "100%_literal" });
  assert.deepEqual(wildcard.memories.map((row) => row.id), ["persona-own"], "LIKE wildcards are literal in list queries");
  assert.equal(listMemories(db, { personaId: "pip", query: "茉莉花茶 no-such-term" }).total, 0, "multiple keywords are conjunctive");
  assert.deepEqual(listMemories(db, { personaId: "pip", query: "no such memory" }).stats, firstPage.stats, "stats describe the visible memory range rather than the query result");

  assert.equal(listMemories(db, { personaId: "other", query: "secret" }).total, 2, "the owning persona can list its own rows");
  assert.equal(listMemories(db, { personaId: "pip", query: "secret" }).total, 0, "other personas' rows never leak into pip's list");
  const all = listMemories(db, { allPersonas: true, limit: 50 });
  assert.ok(all.memories.some((row) => row.id === "persona-own"), "allPersonas lists pip's own rows");
  assert.ok(all.memories.some((row) => row.id === "global-pin"), "allPersonas lists global rows");
  assert.ok(all.memories.some((row) => row.persona_id === "other"), "allPersonas lists other personas' rows for global Settings → Memory");
  const forgotten = forgetMemory(db, "persona-own");
  assert.equal(forgotten.personaId, "pip", "forgetMemory reports the archived row's real owner personaId");
  assert.throws(() => listMemories(db, { personaId: "pip", kind: "other" }), /kind must be one of/);
  assert.throws(() => listMemories(db, { personaId: "pip", scope: "workspace" }), /scope must be one of/);
});

test("indexSessionTranscript skips unchanged files, incrementally indexes appends, strips envelopes and image bytes", async (t) => {
  const { home, db } = openTestDb(t);
  const file = path.join(home, "transcript.jsonl");
  const base64 = `data:image/png;base64,${Buffer.alloc(2048, 7).toString("base64")}`;
  const longText = `长尾${"字".repeat(7000)}`;
  writeLines(file, [
    { type: "session", id: "s-index", timestamp: "2025-01-01T00:00:00.000Z" },
    { type: "session_info", name: "Indexed session" },
    {
      type: "message",
      timestamp: "2025-01-01T00:00:01.000Z",
      message: {
        role: "user",
        content: [
          { type: "text", text: `<pipi-persona name="Pip">hidden persona context</pipi-persona><pipi-group id="g" name="G">\nMembers: A\n\nUser message:\nvisible group question\n</pipi-group>\n\n${base64}` },
          { type: "image", data: Buffer.alloc(4096, 8).toString("base64"), mimeType: "image/png" },
        ],
        timestamp: 1,
      },
    },
    { type: "message", timestamp: "2025-01-01T00:00:02.000Z", message: { role: "toolResult", content: [{ type: "text", text: "tool output is not a user/assistant message" }], timestamp: 2 } },
    "not-json",
    { type: "message", timestamp: "2025-01-01T00:00:03.000Z", message: { role: "assistant", content: [{ type: "text", text: `<pipi-message from="child">DatabaseSync answer</pipi-message>\n\n${longText}` }], timestamp: 3 } },
  ], 1_700_000_000);

  const first = await indexSessionTranscript(db, { sessionId: "s-index", personaId: "pip", agentId: "pi", cwd: "/repo/pipi", filePath: file });
  assert.equal(first.messages, 2);
  assert.equal(first.inserted, 2);
  assert.equal(first.deleted, 0);
  assert.equal(db.prepare("SELECT title FROM indexed_sessions WHERE session_id = 's-index'").get().title, "Indexed session");
  const rows = db.prepare("SELECT role, sender, text, at FROM indexed_messages WHERE session_id = 's-index' ORDER BY at").all();
  assert.equal(rows.length, 2);
  assert.equal(rows[0].text, "visible group question");
  assert.doesNotMatch(rows[0].text, /hidden persona|pipi-group|base64|data:image/);
  assert.equal(rows[0].sender, null);
  assert.equal(rows[1].sender, "pi");
  assert.match(rows[1].text, /^DatabaseSync answer/);
  assert.doesNotMatch(rows[1].text, /pipi-message/);
  assert.ok(Buffer.byteLength(rows[1].text, "utf8") <= 8 * 1024, "one indexed body is capped at 8 KB");
  assert.equal(rows[1].text.includes("�"), false, "UTF-8 truncation never halves a code point");

  const second = await indexSessionTranscript(db, { sessionId: "s-index", personaId: "pip", agentId: "pi", cwd: "/repo/pipi", filePath: file });
  assert.equal(second.skipped, true);
  assert.equal(second.inserted, 0);

  assert.ok(first.prefiltered >= 2, "tool/progress/non-JSON lines are rejected before JSON.parse");
  assert.equal(first.scannedBytes, fs.statSync(file).size);
  const sizeBeforeAppend = fs.statSync(file).size;
  appendLines(file, [
    { type: "message", timestamp: "2025-01-01T00:00:04.000Z", message: { role: "assistant", content: [{ type: "text", text: "incremental append arrived" }], timestamp: 4 } },
  ], 1_700_000_100);
  const appendedBytes = fs.statSync(file).size - sizeBeforeAppend;
  const third = await indexSessionTranscript(db, { sessionId: "s-index", personaId: "pip", agentId: "pi", cwd: "/repo/pipi", filePath: file });
  assert.equal(third.skipped, false);
  assert.equal(third.messages, 3);
  assert.equal(third.inserted, 1);
  assert.equal(third.updated, 0);
  assert.equal(third.incremental, true);
  assert.equal(third.lines, 1);
  assert.equal(third.scannedBytes, appendedBytes, "a same-header append streams only the tail delta");
  assert.equal(searchMemory(db, "incremental append").results.some((hit) => hit.source === "message"), true);

  // Idempotency: indexing the same bytes again costs no writes and creates no duplicates.
  const fourth = await indexSessionTranscript(db, { sessionId: "s-index", personaId: "pip", agentId: "pi", cwd: "/repo/pipi", filePath: file });
  assert.equal(fourth.skipped, true);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM indexed_messages WHERE session_id = 's-index'").get().count, 3);
});

test("indexSessionTranscript reconciles rewrites instead of leaving stale rows", async (t) => {
  const { home, db } = openTestDb(t);
  const file = path.join(home, "rewrite.jsonl");
  writeLines(file, [
    { type: "message", message: { role: "user", content: "first", timestamp: 1 } },
    { type: "message", message: { role: "assistant", content: "old answer", timestamp: 2 } },
  ], 1_700_000_000);
  await indexSessionTranscript(db, { sessionId: "rewrite", filePath: file });
  writeLines(file, [
    { type: "message", message: { role: "user", content: "first", timestamp: 1 } },
    { type: "message", message: { role: "assistant", content: "new answer", timestamp: 2 } },
  ], 1_700_000_100);
  const result = await indexSessionTranscript(db, { sessionId: "rewrite", filePath: file });
  assert.equal(result.updated, 1);
  assert.equal(db.prepare("SELECT text FROM indexed_messages WHERE session_id = 'rewrite' AND role = 'assistant'").get().text, "new answer");
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM indexed_messages WHERE session_id = 'rewrite'").get().count, 2);
});

test("indexSessionTranscript also treats sub-4KB growth as a prefix append", async (t) => {
  const { home, db } = openTestDb(t);
  const file = path.join(home, "small-append.jsonl");
  writeLines(file, [{ type: "message", message: { role: "user", content: "small baseline", timestamp: 1 } }], 1_700_000_000);
  const first = await indexSessionTranscript(db, { sessionId: "small-append", filePath: file });
  assert.equal(first.inserted, 1);
  const before = fs.statSync(file).size;
  appendLines(file, [{ type: "message", message: { role: "assistant", content: "small delta", timestamp: 2 } }], 1_700_000_100);
  const second = await indexSessionTranscript(db, { sessionId: "small-append", filePath: file });
  assert.equal(second.incremental, true);
  assert.equal(second.scannedBytes, fs.statSync(file).size - before);
  assert.equal(second.inserted, 1);
});

test("indexSessionTranscript streams only the tail delta for a large same-header append", async (t) => {
  const { home, db } = openTestDb(t);
  const file = path.join(home, "large.jsonl");
  const filler = { type: "message", message: { role: "toolResult", content: "x".repeat(220 * 1024), timestamp: 0 } };
  writeLines(file, [
    filler,
    { type: "message", message: { role: "user", content: "large transcript baseline", timestamp: 1 } },
  ], 1_700_000_000);
  const first = await indexSessionTranscript(db, { sessionId: "large", filePath: file });
  assert.equal(first.inserted, 1);
  assert.equal(first.scannedBytes, fs.statSync(file).size);
  assert.equal(first.prefiltered, 1);

  const before = fs.statSync(file).size;
  appendLines(file, [
    { type: "message", message: { role: "progress", content: "noise tail", timestamp: 2 } },
    { type: "message", message: { role: "assistant", content: "large transcript delta", timestamp: 3 } },
  ], 1_700_000_100);
  const deltaBytes = fs.statSync(file).size - before;
  const second = await indexSessionTranscript(db, { sessionId: "large", filePath: file });
  assert.equal(second.incremental, true);
  assert.equal(second.scannedBytes, deltaBytes);
  assert.ok(second.scannedBytes < 4096, `expected a bounded tail scan, got ${second.scannedBytes} bytes`);
  assert.equal(second.lines, 2);
  assert.equal(second.prefiltered, 1);
  assert.equal(second.inserted, 1);
  assert.equal(second.messages, 2);
});

test("indexSessionTranscript detects truncation even when the 4 KB header is unchanged", async (t) => {
  const { home, db } = openTestDb(t);
  const file = path.join(home, "truncate.jsonl");
  const filler = { type: "message", message: { role: "toolResult", content: "x".repeat(6000), timestamp: 0 } };
  const user = { type: "message", message: { role: "user", content: "survives truncation", timestamp: 1 } };
  const assistant = { type: "message", message: { role: "assistant", content: "stale tail answer", timestamp: 2 } };
  writeLines(file, [filler, user, assistant], 1_700_000_000);
  const first = await indexSessionTranscript(db, { sessionId: "truncate", filePath: file });
  assert.equal(first.messages, 2);

  writeLines(file, [filler, user], 1_700_000_100);
  const truncated = await indexSessionTranscript(db, { sessionId: "truncate", filePath: file });
  assert.equal(truncated.incremental, false);
  assert.equal(truncated.messages, 1);
  assert.equal(truncated.deleted, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM indexed_messages WHERE session_id = 'truncate'").get().count, 1);
  assert.equal(db.prepare("SELECT text FROM indexed_messages WHERE session_id = 'truncate'").get().text, "survives truncation");
  assert.equal(searchMemory(db, "stale tail").results.length, 0);
});

test("indexSessionTranscript re-reads only an incomplete trailing line until it completes", async (t) => {
  const { home, db } = openTestDb(t);
  const file = path.join(home, "partial.jsonl");
  const filler = `${JSON.stringify({ type: "message", message: { role: "toolResult", content: "x".repeat(6000), timestamp: 0 } })}\n`;
  const firstJson = JSON.stringify({ type: "message", message: { role: "user", content: "complete without newline", timestamp: 1 } });
  fs.writeFileSync(file, `${filler}${firstJson}`);
  const first = await indexSessionTranscript(db, { sessionId: "partial", filePath: file });
  assert.equal(first.inserted, 1);

  fs.appendFileSync(file, "\n");
  const newlineOnly = await indexSessionTranscript(db, { sessionId: "partial", filePath: file });
  assert.equal(newlineOnly.incremental, true);
  assert.equal(newlineOnly.inserted, 0);
  assert.equal(newlineOnly.updated, 0);
  assert.ok(newlineOnly.scannedBytes <= firstJson.length + 1);

  const nextJson = JSON.stringify({ type: "message", message: { role: "assistant", content: "completed tail", timestamp: 2 } });
  const split = Math.floor(nextJson.length / 2);
  fs.appendFileSync(file, nextJson.slice(0, split));
  const partial = await indexSessionTranscript(db, { sessionId: "partial", filePath: file });
  assert.equal(partial.inserted, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM indexed_messages WHERE session_id = 'partial'").get().count, 1);
  fs.appendFileSync(file, `${nextJson.slice(split)}\n`);
  const completed = await indexSessionTranscript(db, { sessionId: "partial", filePath: file });
  assert.equal(completed.inserted, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM indexed_messages WHERE session_id = 'partial'").get().count, 2);
});

test("indexGroupMessage indexes group messages idempotently and makes them searchable", (t) => {
  const { db } = openTestDb(t);
  const message = {
    id: "m-1",
    role: "assistant",
    senderPersonaId: "pip",
    senderName: "Pip",
    text: "<pipi-event>群聊里的 SQLite 结论</pipi-event>",
    at: 42,
  };
  const first = indexGroupMessage(db, { groupId: "g-room", message });
  assert.equal(first.indexed, true);
  const again = indexGroupMessage(db, { groupId: "g-room", message });
  assert.equal(again.id, first.id);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM indexed_messages WHERE group_id = 'g-room'").get().count, 1);
  const row = db.prepare("SELECT * FROM indexed_messages WHERE id = ?").get(first.id);
  assert.equal(row.session_id, "group:g-room");
  assert.equal(row.sender, "Pip");
  assert.equal(row.text, "群聊里的 SQLite 结论");
  const hit = searchMemory(db, "群聊 结论").results.find((item) => item.source === "message");
  assert.ok(hit);
  assert.equal(hit.group_id, "g-room");
  assert.equal(hit.session_title, "Group g-room");
  assert.throws(() => indexGroupMessage(db, { groupId: "g-room", message: { role: "toolResult", text: "bad" } }), /role must be/);
});

test("pruneIndexedMessages removes oldest rows first and drops orphaned sessions", (t) => {
  const { db } = openTestDb(t);
  const now = 1_800_000_000_000;
  const day = 24 * 60 * 60 * 1000;
  const insertSession = db.prepare("INSERT INTO indexed_sessions (session_id, title, updated_at) VALUES (?, ?, ?)");
  const insertMessage = db.prepare("INSERT INTO indexed_messages (id, session_id, role, text, at) VALUES (?, ?, 'user', ?, ?)");
  insertSession.run("old-session", "old", now - 40 * day);
  insertSession.run("new-session", "new", now);
  insertMessage.run("old-1", "old-session", "old one", now - 32 * day);
  insertMessage.run("old-2", "old-session", "old two", now - 31 * day);
  for (let index = 0; index < 4; index++) insertMessage.run(`new-${index}`, "new-session", `new ${index}`, now - index * 1000);

  const result = pruneIndexedMessages(db, { maxMessages: 3, maxAgeDays: 30, now });
  assert.deepEqual(result, { deletedMessages: 3, deletedSessions: 1, remainingMessages: 3 });
  const rows = db.prepare("SELECT id, at FROM indexed_messages ORDER BY at ASC").all();
  assert.deepEqual(rows.map((row) => row.id), ["new-2", "new-1", "new-0"]);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM indexed_sessions WHERE session_id = 'old-session'").get().count, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM indexed_sessions WHERE session_id = 'new-session'").get().count, 1);
});

test("indexing writes trigger throttled automatic retention", (t) => {
  const { db } = openTestDb(t);
  const oldAt = Date.now() - 100 * 24 * 60 * 60 * 1000;
  for (let index = 0; index < 199; index++) {
    indexGroupMessage(db, { groupId: "retention", message: { id: `old-${index}`, role: "user", text: `old ${index}`, at: oldAt - index } });
  }
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM indexed_messages").get().count, 199);
  indexGroupMessage(db, { groupId: "retention", message: { id: "old-199", role: "user", text: "old 199", at: oldAt - 199 } });
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM indexed_messages").get().count, 0, "the 200th write prunes default-expired messages");
});

test("CJK message fallback searches only the bounded recent-message window", (t) => {
  const { db } = openTestDb(t);
  const insert = db.prepare("INSERT INTO indexed_messages (id, session_id, role, text, at) VALUES (?, 'bulk', 'user', ?, ?)");
  db.exec("BEGIN IMMEDIATE");
  try {
    insert.run("cjk-old", "过期词 只在旧消息", 1);
    for (let index = 0; index < 5000; index++) insert.run(`cjk-filler-${index}`, `普通填充 ${index}`, 10 + index);
    insert.run("cjk-new", "过期词 在新消息", 20_000);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  const result = searchMemory(db, "过期词");
  assert.equal(result.results.some((hit) => hit.id === "cjk-old"), false, "the unbounded table scan would have found the old row");
  assert.equal(result.results.some((hit) => hit.id === "cjk-new"), true, "the bounded fallback still finds recent CJK text");
});

test("CJK message fallback gives each persona its own bounded recent-message window", (t) => {
  const { db } = openTestDb(t);
  const insertSession = db.prepare("INSERT INTO indexed_sessions (session_id, persona_id, cwd) VALUES (?, ?, ?)");
  insertSession.run("s-cjk-rare", "rare", "/repo/pipi");
  insertSession.run("s-cjk-frequent", "frequent", "/repo/pipi");
  const insert = db.prepare("INSERT INTO indexed_messages (id, session_id, role, text, at) VALUES (?, ?, 'user', ?, ?)");
  db.exec("BEGIN IMMEDIATE");
  try {
    insert.run("cjk-rare-old", "s-cjk-rare", "低频角色埋下的茉莉花茶线索", 1);
    for (let index = 0; index < 5001; index++) insert.run(`cjk-frequent-${index}`, "s-cjk-frequent", `高频噪声 ${index}`, 10 + index);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }

  const result = searchMemory(db, "茉莉花茶", { personaId: "rare" });
  const hit = result.results.find((row) => row.id === "cjk-rare-old");
  assert.ok(hit, "the frequent persona's 5,001 newer messages must not starve the rare persona's older CJK recall");
  assert.equal(hit.session_id, "s-cjk-rare");
  assert.equal(hit.persona_id, "rare");
});

test("queryMemorySql allows read-only SQL and rejects writes, attaches and multi-statements", (t) => {
  const { db } = openTestDb(t);
  rememberMemory(db, { id: "sql-1", title: "SQL memory", content: "select delete drop are just words here" });
  const select = queryMemorySql(db, "SELECT id, title FROM memories WHERE id = 'sql-1'");
  assert.equal(select.rows[0].title, "SQL memory");
  const joined = queryMemorySql(
    db,
    `WITH active AS (SELECT * FROM memories WHERE archived_at IS NULL)
     SELECT m.id, f.title FROM active m JOIN memories_fts f ON f.id = m.id WHERE m.id = 'sql-1'`,
  );
  assert.equal(joined.rows[0].id, "sql-1");
  assert.ok(queryMemorySql(db, "EXPLAIN SELECT * FROM memories").rows.length > 0);
  assert.ok(queryMemorySql(db, "EXPLAIN QUERY PLAN SELECT * FROM memories").rows.length > 0);
  assert.ok(queryMemorySql(db, "PRAGMA table_info(memories)").rowCount >= 10);
  assert.equal(queryMemorySql(db, "SELECT 'delete; drop' AS words").rows[0].words, "delete; drop");
  assert.equal(queryMemorySql(db, "SELECT replace(title, 'SQL', 'safe') AS title FROM memories").rows[0].title, "safe memory");

  for (const [sql, pattern] of [
    ["DROP TABLE memories", /only SELECT, WITH, EXPLAIN/],
    ["DELETE FROM memories", /only SELECT, WITH, EXPLAIN/],
    ["UPDATE memories SET title = 'x'", /only SELECT, WITH, EXPLAIN/],
    ["ATTACH DATABASE 'x' AS x", /only SELECT, WITH, EXPLAIN/],
    ["SELECT 1; SELECT 2", /only one statement/],
    ["WITH x AS (SELECT 1) DELETE FROM memories", /write or schema-changing/],
    ["WITH RECURSIVE x(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM x) SELECT * FROM x", /WITH RECURSIVE/],
    ["SELECT * FROM memories CROSS JOIN indexed_messages", /CROSS JOIN/],
    ["SELECT * FROM memories, indexed_messages", /comma-separated cartesian joins/],
    ["SELECT * FROM memories JOIN indexed_messages", /JOIN without ON\/USING/],
    ["SELECT * FROM (SELECT * FROM memories, indexed_messages) nested", /comma-separated cartesian joins/],
    ["PRAGMA journal_mode=WAL", /only PRAGMA table_info/],
  ]) {
    assert.throws(() => queryMemorySql(db, sql), pattern, sql);
  }
});

test("queryMemorySql enforces row and total JSON byte ceilings", (t) => {
  const { db } = openTestDb(t);
  for (let index = 0; index < 30; index++) {
    rememberMemory(db, { id: `bulk-${String(index).padStart(2, "0")}`, title: `bulk ${index}`, content: "x".repeat(80) });
  }
  const rows = queryMemorySql(db, "SELECT id FROM memories ORDER BY id");
  assert.equal(rows.rowCount, 30, "small result sets fit");
  const rowCapped = queryMemorySql(db, "SELECT id FROM memories ORDER BY id", { maxRows: 200 });
  assert.equal(rowCapped.truncated, false);
  const explicitRows = queryMemorySql(db, "SELECT id FROM memories ORDER BY id", { maxRows: 7 });
  assert.equal(explicitRows.rows.length, 7);
  assert.equal(explicitRows.rowCount, 7);
  assert.equal(explicitRows.truncated, true);

  const byteCapped = queryMemorySql(db, "SELECT id, content FROM memories ORDER BY id", { maxBytes: 32768 });
  assert.equal(byteCapped.truncated, false);
  const tight = queryMemorySql(db, "SELECT id, content FROM memories ORDER BY id", { maxBytes: 180 });
  assert.ok(tight.bytes <= 180);
  assert.ok(tight.rowCount < 30);
  assert.equal(tight.truncated, true);
  assert.equal(Buffer.byteLength(JSON.stringify(tight.rows), "utf8"), tight.bytes);
});

test("queryMemorySql leaves query_only isolation off after success and failure", (t) => {
  const { db } = openTestDb(t);
  queryMemorySql(db, "SELECT 1 AS one");
  assert.equal(db.prepare("PRAGMA query_only").get().query_only, 0);
  rememberMemory(db, { id: "after-read", title: "write", content: "writes still work after the read-only guard is restored" });
  assert.throws(() => queryMemorySql(db, "SELECT * FROM definitely_missing_table"), /no such table/);
  assert.equal(db.prepare("PRAGMA query_only").get().query_only, 0);
  rememberMemory(db, { id: "after-error", title: "write", content: "restore happens in finally" });
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM memories").get().count, 2);
});

test("detachString materializes an equal independent string", () => {
  const parent = `${"x".repeat(20_000)}tail`;
  const detached = detachString(parent.slice(12, 32));
  assert.equal(detached, "x".repeat(20));
  assert.equal(detachString(""), "");
  assert.equal(detachString(null), null);
});

test("a corrupt memory.sqlite is quarantined and rebuilt cleanly", (t) => {
  const home = tmpHome(t);
  const file = memoryDbPath(home);
  fs.writeFileSync(file, Buffer.from(`definitely not sqlite${Date.now()}`.repeat(200)), { mode: 0o600 });
  const db = openMemoryDb(home);
  t.after(() => {
    try {
      db.close();
    } catch {}
  });
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM memories").get().count, 0);
  const backups = fs.readdirSync(home).filter((name) => name.startsWith("memory.sqlite.corrupt-"));
  assert.equal(backups.length, 1);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(home, backups[0])).mode & 0o777, 0o600);
  }
  rememberMemory(db, { title: "after rebuild", content: "the database works" });
  assert.equal(searchMemory(db, "rebuild").results.length, 1);
});

test("describeMemorySchema exposes a concise DDL card whose examples are valid controlled SQL", (t) => {
  const { db } = openTestDb(t);
  rememberMemory(db, { title: "sqlite example", content: "DatabaseSync memory" });
  const schema = describeMemorySchema();
  assert.match(schema.ddl, /memories\(id TEXT PK/);
  assert.match(schema.ddl, /messages_fts/);
  assert.equal(schema.examples.length, 3);
  for (const sql of schema.examples) {
    assert.doesNotThrow(() => queryMemorySql(db, sql), sql);
  }
});

test("memory-db.mjs imports only Node core modules", () => {
  const source = fs.readFileSync(new URL("./memory-db.mjs", import.meta.url), "utf8");
  const imports = [...source.matchAll(/^import\s+.*?from\s+"([^"]+)";$/gm)].map((match) => match[1]);
  assert.ok(imports.length > 0);
  assert.equal(imports.every((specifier) => specifier.startsWith("node:")), true);
  assert.equal(imports.includes("node:sqlite"), false, "node:sqlite stays lazy so daemon cold-start pays nothing");
  assert.match(source, /requireCore\("node:sqlite"\)/);
  assert.doesNotMatch(source, /quick_check/, "startup never pays for an unconditional integrity scan");
  assert.match(source, /PRAGMA query_only = ON/);
  assert.match(source, /PRAGMA query_only = OFF/);
});

test("pruneOrphanSessionIndexes removes only fileless session indexes while memories and live sessions stay intact", async (t) => {
  const { home, db } = openTestDb(t);
  const liveFile = path.join(home, "live-session.jsonl");
  writeLines(liveFile, [{ type: "session", id: "live" }]);
  const missingFile = path.join(home, "deleted-session.jsonl");

  rememberMemory(db, {
    id: "memory-protected",
    title: "Protected memory",
    content: "This durable user memory must survive orphan index cleanup byte for byte.",
    scope: "project",
    project: "/repo/pipi",
    personaId: "pip",
    pinned: true,
  });
  const memoryRowsBefore = db.prepare("SELECT * FROM memories ORDER BY id").all();

  const insertSession = db.prepare("INSERT INTO indexed_sessions (session_id, title, persona_id, cwd, file_path, updated_at) VALUES (?, ?, 'pip', '/repo/pipi', ?, ?)");
  const insertMessage = db.prepare("INSERT INTO indexed_messages (id, session_id, role, text, at) VALUES (?, ?, 'user', ?, ?)");
  insertSession.run("orphan-session", "orphan", missingFile, 1);
  insertSession.run("live-session", "live", liveFile, 2);
  insertMessage.run("orphan-message", "orphan-session", "OrphanSweepToken", 1);
  insertMessage.run("live-message", "live-session", "LiveSweepToken", 2);

  const result = await pruneOrphanSessionIndexes(db);
  assert.equal(result.scannedSessions, 2);
  assert.equal(result.missingSessions, 1);
  assert.equal(result.deletedSessions, 1);
  assert.equal(result.deletedMessages, 1);
  assert.equal(result.remainingSessions, 1);
  assert.equal(result.complete, true);
  assert.equal(result.optimized, true);

  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM indexed_sessions WHERE session_id = 'orphan-session'").get().count, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM indexed_messages WHERE session_id = 'orphan-session'").get().count, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM messages_fts WHERE messages_fts MATCH ?").get("OrphanSweepToken").count, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM indexed_sessions WHERE session_id = 'live-session'").get().count, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM indexed_messages WHERE session_id = 'live-session'").get().count, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM messages_fts WHERE messages_fts MATCH ?").get("LiveSweepToken").count, 1);
  assert.deepEqual(db.prepare("SELECT * FROM memories ORDER BY id").all(), memoryRowsBefore, "durable memories are never touched");
});

test("pruneOrphanSessionIndexes scans in resumable batches and can skip PRAGMA optimize", async (t) => {
  const { db } = openTestDb(t);
  const insertSession = db.prepare("INSERT INTO indexed_sessions (session_id, file_path, updated_at) VALUES (?, ?, ?)");
  const insertMessage = db.prepare("INSERT INTO indexed_messages (id, session_id, role, text, at) VALUES (?, ?, 'user', ?, ?)");
  for (let index = 0; index < 3; index++) {
    insertSession.run(`missing-${index}`, `/definitely/missing/${index}.jsonl`, index);
    insertMessage.run(`missing-message-${index}`, `missing-${index}`, `MissingBatchToken${index}`, index);
  }

  const first = await pruneOrphanSessionIndexes(db, { maxSessions: 1, batchSize: 1, optimize: false });
  assert.equal(first.scannedSessions, 1);
  assert.equal(first.deletedSessions, 1);
  assert.equal(first.remainingSessions, 2);
  assert.equal(first.complete, false);
  assert.equal(first.optimized, false);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM indexed_sessions").get().count, 2);

  const rest = await pruneOrphanSessionIndexes(db, { batchSize: 1, optimize: false });
  assert.equal(rest.scannedSessions, 2);
  assert.equal(rest.deletedSessions, 2);
  assert.equal(rest.remainingSessions, 0);
  assert.equal(rest.complete, true);
  assert.equal(rest.optimized, false);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM indexed_sessions").get().count, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM indexed_messages").get().count, 0);
});

test("pruneOrphanSessionIndexes treats unreadable stat races conservatively instead of deleting live indexes", async (t) => {
  const { home, db } = openTestDb(t);
  const file = path.join(home, "live-race.jsonl");
  writeLines(file, [{ type: "session", id: "race" }]);
  db.prepare("INSERT INTO indexed_sessions (session_id, file_path) VALUES ('race', ?)").run(file);
  db.prepare("INSERT INTO indexed_messages (id, session_id, role, text, at) VALUES ('race-message', 'race', 'user', 'RaceToken', 1)").run();

  const result = await pruneOrphanSessionIndexes(db, {
    fileExists: async () => {
      const error = new Error("simulated transient stat failure");
      error.code = "EPERM";
      throw error;
    },
  });
  assert.equal(result.missingSessions, 0);
  assert.equal(result.deletedSessions, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM indexed_sessions WHERE session_id = 'race'").get().count, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM indexed_messages WHERE session_id = 'race'").get().count, 1);
});
