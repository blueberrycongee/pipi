import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  checkpointMemoryDb,
  classifyMessageSourceKind,
  compactMemories,
  describeMemorySchema,
  detachString,
  excludeMemorySource,
  forgetMemory,
  getMemoryHistory,
  importLegacyMemoryMd,
  indexGroupMessage,
  indexSessionTranscript,
  isConservativeDuplicate,
  listMemories,
  listPinnedMemories,
  memoryDbPath,
  normalizeConservativeText,
  normalizeProjectKey,
  openMemoryDb,
  pruneIndexedMessages,
  pruneOrphanSessionIndexes,
  queryMemorySql,
  rememberMemory,
  searchMemory,
  selectProjectRelayMemories,
} from "./memory-db.mjs";

const requireCore = createRequire(import.meta.url);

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

function captureExcludedSourceStatements(db, run) {
  const captured = [];
  const proxy = new Proxy(db, {
    get(target, property) {
      if (property === "prepare") {
        return (sql) => {
          const statement = target.prepare(sql);
          if (!sql.includes("excluded_sources")) return statement;
          return new Proxy(statement, {
            get(statementTarget, statementProperty) {
              if (statementProperty === "all" || statementProperty === "get") {
                return (...args) => {
                  captured.push({ sql, args });
                  return statementTarget[statementProperty](...args);
                };
              }
              const value = statementTarget[statementProperty];
              return typeof value === "function" ? value.bind(statementTarget) : value;
            },
          });
        };
      }
      const value = target[property];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  run(proxy);
  return captured;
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
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 3);
  assert.deepEqual(checkpointMemoryDb(db), { checkpointed: true });

  const memoryColumns = new Set(db.prepare("PRAGMA table_info(memories)").all().map((row) => row.name));
  for (const column of ["source_kind", "source_message_id", "source_group_id", "supersedes_id", "superseded_at", "superseded_by"]) {
    assert.ok(memoryColumns.has(column), `memories.${column} missing`);
  }
  const sessionColumns = new Set(db.prepare("PRAGMA table_info(indexed_sessions)").all().map((row) => row.name));
  for (const column of ["project", "indexed_offset", "indexed_lines", "header_hash"]) assert.ok(sessionColumns.has(column), `${column} missing`);
  const messageColumns = new Set(db.prepare("PRAGMA table_info(indexed_messages)").all().map((row) => row.name));
  for (const column of ["source_kind", "recipient_persona_id", "visible_persona_ids", "text_hash"]) {
    assert.ok(messageColumns.has(column), `indexed_messages.${column} missing`);
  }

  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'trigger')").all().map((row) => row.name));
  for (const name of [
    "memories",
    "memories_fts",
    "indexed_sessions",
    "indexed_messages",
    "excluded_sources",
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
    content: "user   likes jasmine tea\n",
    personaId: "pip",
    tags: ["drink"],
  });
  assert.equal(merged.id, original.id);
  assert.equal(merged.memory.id, original.id);
  assert.equal(merged.deduped, true);
  assert.equal(merged.replacedId, original.id);
  assert.equal(merged.pinned, 1, "exact conservative dedupe merge never clears an existing pin");
  assert.equal(merged.tags, "tea drink");
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM memories WHERE persona_id = 'pip' AND title LIKE '%preference%'").get().count, 1);

  const sameTitleDifferentCondition = rememberMemory(db, {
    title: "Tea preference",
    content: "User likes jasmine tea after meals",
    personaId: "pip",
    tags: ["evening"],
  });
  assert.notEqual(sameTitleDifferentCondition.id, original.id, "same title with different content must not overwrite");
  assert.equal(sameTitleDifferentCondition.deduped, undefined);
  assert.equal(sameTitleDifferentCondition.pinned, 0, "distinct entry must not inherit pin");
  assert.equal(sameTitleDifferentCondition.possibleRelated?.[0]?.id, original.id);
  assert.equal(sameTitleDifferentCondition.possibleRelated?.[0]?.reason, "same_title");

  rememberMemory(db, { id: "similar-base", title: "alpha beta gamma", content: "one two three four", personaId: "pip", dedupe: false });
  const hinted = rememberMemory(db, { title: "alpha beta delta", content: "one two three five", personaId: "pip" });
  assert.notEqual(hinted.id, "similar-base");
  assert.equal(hinted.deduped, undefined);
  assert.equal(hinted.possibleRelated?.[0]?.id, "similar-base");
  assert.equal(hinted.similar?.[0]?.id, "similar-base");
  assert.ok(hinted.similar[0].score >= 0.55);
  const forced = rememberMemory(db, { title: "Tea preference", content: "User likes jasmine tea", personaId: "pip", dedupe: false });
  assert.notEqual(forced.id, original.id);
  assert.equal(forced.deduped, undefined);
});

test("compactMemories soft-archives duplicate active rows, keeps newest representatives, and never touches pinned rows", (t) => {
  const { db } = openTestDb(t);
  const base = { personaId: "pip", scope: "project", project: "/repo/pipi" };
  rememberMemory(db, { id: "dup-old", title: "Release milestone", content: "shared release body", ...base, dedupe: false });
  rememberMemory(db, { id: "dup-new", title: "  release   milestone ", content: "shared   release body", ...base, dedupe: false });
  rememberMemory(db, { id: "same-title-distinct", title: "Release milestone", content: "shared release body with the newest details", ...base, dedupe: false });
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
  const rows = Object.fromEntries(db.prepare("SELECT id, archived_at, pinned, updated_at FROM memories").all().map((row) => [row.id, row]));
  assert.equal(rows["dup-new"].archived_at, null);
  assert.equal(rows["same-title-distinct"].archived_at, null, "same-title row with different content is never archived by compact");
  assert.equal(rows["dup-pinned"].archived_at, null, "pinned duplicates are immune");
  assert.notEqual(rows["dup-old"].archived_at, null, "older exact duplicate is only soft-archived");
  assert.equal(rows["dup-old"].updated_at, 100, "compact archiving preserves original fact effective timestamp");
  assert.notEqual(rows["dup-unpinned"].archived_at, null, "unpinned duplicate of a pinned row is archived");
  assert.equal(rows["other-persona-dup-a"].archived_at, null, "persona-scoped compact does not touch another persona");
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM memories").get().count, 7, "compact never hard-deletes");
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
    [
      "archived_at",
      "content",
      "created_at",
      "id",
      "kind",
      "persona_id",
      "pinned",
      "project",
      "scope",
      "source_group_id",
      "source_kind",
      "source_message_id",
      "source_session_id",
      "superseded_at",
      "superseded_by",
      "supersedes_id",
      "tags",
      "title",
      "updated_at",
    ].sort(),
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

test("same-title different-condition memories never overwrite, never inherit pin, return possibleRelated, and survive compact", (t) => {
  const { db } = openTestDb(t);
  const prod = rememberMemory(db, {
    title: "发布流程",
    content: "正式版必须手动确认",
    personaId: "pip",
    scope: "project",
    project: "/repo/pipi",
    kind: "decision",
    pinned: true,
  });
  const beta = rememberMemory(db, {
    title: "发布流程",
    content: "测试版每晚自动发布",
    personaId: "pip",
    scope: "project",
    project: "/repo/pipi",
    kind: "preference",
    pinned: false,
  });

  assert.notEqual(beta.id, prod.id, "same title with distinct conditions keeps two independent IDs");
  assert.equal(beta.deduped, undefined);
  assert.equal(beta.pinned, 0, "second entry never inherits the first entry's pin");
  assert.equal(beta.kind, "preference");
  assert.equal(beta.possibleRelated?.[0]?.id, prod.id);
  assert.equal(beta.possibleRelated?.[0]?.reason, "same_title");

  const prodReloaded = db.prepare("SELECT * FROM memories WHERE id = ?").get(prod.id);
  assert.equal(prodReloaded.content, "正式版必须手动确认", "original content is untouched");
  assert.equal(prodReloaded.kind, "decision", "original kind is untouched");
  assert.equal(prodReloaded.pinned, 1, "original pin is untouched");

  const compacted = compactMemories(db, { personaId: "pip" });
  assert.equal(compacted.archivedCount, 0, "compact shares conservative dedupe and retains both entries");
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM memories WHERE archived_at IS NULL").get().count, 2);

  // Conservative normalization preserves code tokens, paths, numbers, and negation words.
  assert.equal(normalizeConservativeText("Use /Users/App/V2 with FooBar and MAX=3"), "use /Users/App/V2 with FooBar and MAX=3");
  assert.equal(isConservativeDuplicate(
    { persona_id: "pip", scope: "persona", project: null, kind: "decision", title: "Deploy", content: "Do not deploy automatically" },
    { persona_id: "pip", scope: "persona", project: null, kind: "decision", title: "Deploy", content: "Do deploy automatically" },
  ), false);
  assert.equal(isConservativeDuplicate(
    { persona_id: "pip", scope: "persona", project: null, kind: "decision", title: "Retries", content: "Set MAX_RETRIES=3" },
    { persona_id: "pip", scope: "persona", project: null, kind: "decision", title: "Retries", content: "Set MAX_RETRIES=5" },
  ), false);
  assert.equal(isConservativeDuplicate(
    { persona_id: "pip", scope: "persona", project: null, kind: "decision", title: "Path", content: "Write to /Users/App" },
    { persona_id: "pip", scope: "persona", project: null, kind: "decision", title: "Path", content: "Write to /users/app" },
  ), false);
  assert.equal(isConservativeDuplicate(
    { persona_id: "pip", scope: "persona", project: null, kind: "decision", title: "Rule", content: "Keep FooBar" },
    { persona_id: "pip", scope: "persona", project: null, kind: "preference", title: "Rule", content: "Keep FooBar" },
  ), false, "different kind never merges");
});

test("explicit supersession transactionally retires old versions, preserves history, and pin/restore do not refresh updated_at", (t) => {
  const { db } = openTestDb(t);
  const oldTime = 1_700_000_000_000;
  const prodV1 = rememberMemory(db, {
    title: "发布流程",
    content: "正式版必须手动确认",
    personaId: "pip",
    scope: "project",
    project: "/repo/pipi",
    kind: "decision",
    pinned: true,
    sourceKind: "user",
  });
  db.prepare("UPDATE memories SET created_at = ?, updated_at = ? WHERE id = ?").run(oldTime, oldTime, prodV1.id);

  // Management operations (pin toggle, soft-archive, restore) must NOT bump updated_at.
  const unpinned = rememberMemory(db, { id: prodV1.id, pinned: false });
  assert.equal(unpinned.pinned, 0);
  assert.equal(unpinned.updated_at, oldTime, "unpinning must not refresh fact effective time");
  const repinned = rememberMemory(db, { id: prodV1.id, pinned: true });
  assert.equal(repinned.pinned, 1);
  assert.equal(repinned.updated_at, oldTime, "pinning must not refresh fact effective time");
  forgetMemory(db, prodV1.id, { excludeSource: false });
  assert.equal(db.prepare("SELECT updated_at FROM memories WHERE id = ?").get(prodV1.id).updated_at, oldTime, "soft-archiving preserves effective time");
  const restored = rememberMemory(db, { id: prodV1.id });
  assert.equal(restored.archived_at, null);
  assert.equal(restored.updated_at, oldTime, "restoring from archive must not refresh fact effective time");

  // Explicit supersession replaces v1 with v2 atomically.
  const prodV2 = rememberMemory(db, {
    supersedesId: prodV1.id,
    title: "发布流程",
    content: "以后正式版也自动发布",
    kind: "decision",
    sourceKind: "user",
  });
  assert.equal(prodV2.supersededId, prodV1.id);
  assert.equal(prodV2.supersedes_id, prodV1.id);
  assert.equal(prodV2.project, "/repo/pipi", "superseding inherits omitted project key");
  assert.equal(prodV2.pinned, 1, "superseding preserves omitted pin state from superseded decision");

  const v1After = db.prepare("SELECT * FROM memories WHERE id = ?").get(prodV1.id);
  assert.notEqual(v1After.archived_at, null);
  assert.notEqual(v1After.superseded_at, null);
  assert.equal(v1After.superseded_by, prodV2.id);
  assert.equal(v1After.updated_at, oldTime, "superseded row keeps its original effective timestamp");

  // Default search, list, and pinned injection only return the active v2 decision.
  const defaultSearch = searchMemory(db, "发布流程 正式版", { personaId: "pip", project: "/repo/pipi", includeMessages: false });
  assert.deepEqual(defaultSearch.results.map((hit) => hit.id), [prodV2.id]);
  const defaultList = listMemories(db, { personaId: "pip", project: "/repo/pipi" });
  assert.deepEqual(defaultList.memories.map((row) => row.id), [prodV2.id]);
  const pinnedNow = listPinnedMemories(db, "pip", { project: "/repo/pipi" });
  assert.deepEqual(pinnedNow.memories.map((row) => row.id), [prodV2.id]);

  // History can be traced cleanly on demand.
  const history = getMemoryHistory(db, prodV2.id);
  assert.equal(history.found, true);
  assert.equal(history.currentId, prodV2.id);
  assert.deepEqual(history.versions.map((v) => v.id), [prodV1.id, prodV2.id]);
  const historicalSearch = searchMemory(db, "手动确认", { personaId: "pip", project: "/repo/pipi", includeMessages: false, includeSuperseded: true });
  assert.ok(historicalSearch.results.some((hit) => hit.id === prodV1.id));
  const historicalList = listMemories(db, { personaId: "pip", supersedesId: prodV1.id });
  assert.deepEqual(historicalList.memories.map((row) => row.id).sort(), [prodV1.id, prodV2.id].sort());

  // Re-superseding an already superseded id or self-superseding is rejected cleanly.
  assert.throws(() => rememberMemory(db, { supersedesId: prodV1.id, title: "dup", content: "fork" }), /already superseded/);
  assert.throws(() => rememberMemory(db, { id: prodV2.id, supersedesId: prodV2.id, title: "self", content: "self" }), /cannot supersede itself/);
});

test("evidence source_kind is classified before stripping protocol shells and <pipi-memory-context> is stripped from indexing", async (t) => {
  const { home, db } = openTestDb(t);
  assert.equal(classifyMessageSourceKind("直接用户要求", "user"), "user");
  assert.equal(classifyMessageSourceKind('<pipi-persona name="Pip" dir="/p">id</pipi-persona>\n\n用户原话', "user"), "user");
  assert.equal(classifyMessageSourceKind('<pipi-message from="s_child1" title="Build" agent="Codex" status="idle">子任务回报</pipi-message>', "user"), "subagent");
  assert.equal(classifyMessageSourceKind('<pipi-event trigger="nightly" source="schedule">CI 报警</pipi-event>', "user"), "automation");
  assert.equal(classifyMessageSourceKind("助手总结", "assistant"), "assistant");

  const file = path.join(home, "sources.jsonl");
  writeLines(file, [
    { type: "message", message: { role: "user", content: '<pipi-persona name="Pip" dir="/p">persona</pipi-persona>\n\n请保留第一列订单号', timestamp: 1 } },
    { type: "message", message: { role: "assistant", content: "好的，已记录导出规则", timestamp: 2 } },
    { type: "message", message: { role: "user", content: '<pipi-message from="s_worker" title="CSV" agent="Codex" status="idle">\n<pipi-memory-context project="/repo/app">\nBackground injected sentinel-loop-token\n</pipi-memory-context>\n\n子任务测试全部通过\n</pipi-message>', timestamp: 3 } },
    { type: "message", message: { role: "user", content: '<pipi-event trigger="ci" source="webhook">夜间构建告警事件</pipi-event>', timestamp: 4 } },
  ]);
  await indexSessionTranscript(db, { sessionId: "s-src", personaId: "pip", agentId: "pi", cwd: "/repo/app", filePath: file });
  const rows = db.prepare("SELECT role, source_kind, text FROM indexed_messages WHERE session_id = 's-src' ORDER BY at").all();
  assert.deepEqual(rows.map((r) => [r.role, r.source_kind, r.text]), [
    ["user", "user", "请保留第一列订单号"],
    ["assistant", "assistant", "好的，已记录导出规则"],
    ["user", "subagent", "子任务测试全部通过"],
    ["user", "automation", "夜间构建告警事件"],
  ]);
  assert.equal(searchMemory(db, "sentinel-loop-token", { personaId: "pip" }).results.length, 0, "<pipi-memory-context> must never be indexed");
  const subagentHit = searchMemory(db, "子任务测试全部通过", { personaId: "pip" }).results.find((hit) => hit.source === "message");
  assert.equal(subagentHit?.source_kind, "subagent");
  const autoHit = searchMemory(db, "夜间构建告警事件", { personaId: "pip" }).results.find((hit) => hit.source === "message");
  assert.equal(autoHit?.source_kind, "automation");
});

test("project context search includes matching global rules, projectOnly stays strict, and worktree paths fold to primary repo", async (t) => {
  const { home, db } = openTestDb(t);
  const projectA = "/repo/alpha";
  const projectB = "/repo/beta";
  const worktreeA = "/repo/.pipi-worktrees/alpha/task-42";

  assert.equal(normalizeProjectKey(worktreeA), projectA);
  const ruleA = rememberMemory(db, {
    title: "Alpha 构建规则",
    content: "Alpha 构建前必须执行 lint",
    personaId: "pip",
    scope: "project",
    project: worktreeA,
    kind: "decision",
  });
  assert.equal(ruleA.project, projectA, "writing from a pipi worktree folds to the primary repo");
  const ruleB = rememberMemory(db, {
    title: "Beta 构建规则",
    content: "Beta 构建使用 bazel",
    personaId: "pip",
    scope: "project",
    project: projectB,
    kind: "decision",
  });
  const globalRule = rememberMemory(db, {
    title: "全局构建规则",
    content: "所有仓库构建前禁止跳过单测",
    scope: "global",
    kind: "decision",
  });

  // Assembling context for Project A includes Project A + matching Global rules, never Project B.
  const ctxA = searchMemory(db, "构建", { personaId: "pip", project: projectA, includeMessages: false });
  assert.deepEqual(ctxA.results.map((hit) => hit.id).sort(), [globalRule.id, ruleA.id].sort());
  assert.equal(ctxA.results.some((hit) => hit.id === ruleB.id), false);

  // Strict single-project query excludes Global and Project B.
  const onlyA = searchMemory(db, "构建", { personaId: "pip", project: projectA, projectOnly: true, includeMessages: false });
  assert.deepEqual(onlyA.results.map((hit) => hit.id), [ruleA.id]);
  const noGlobalA = searchMemory(db, "构建", { personaId: "pip", project: projectA, includeGlobal: false, includeMessages: false });
  assert.deepEqual(noGlobalA.results.map((hit) => hit.id), [ruleA.id]);

  // Searching via worktree path also resolves to Project A.
  const viaWorktree = searchMemory(db, "构建", { personaId: "pip", project: worktreeA, projectOnly: true, includeMessages: false });
  assert.deepEqual(viaWorktree.results.map((hit) => hit.id), [ruleA.id]);

  // listMemories honors the same project vs projectOnly layering.
  assert.deepEqual(listMemories(db, { personaId: "pip", project: projectA }).memories.map((row) => row.id).sort(), [globalRule.id, ruleA.id].sort());
  assert.deepEqual(listMemories(db, { personaId: "pip", project: projectA, projectOnly: true }).memories.map((row) => row.id), [ruleA.id]);

  // Transcript indexed under a worktree cwd is searchable by primary repository project filter.
  const wtFile = path.join(home, "wt-session.jsonl");
  writeLines(wtFile, [
    { type: "message", message: { role: "user", content: "worktree-primary-merge-anchor", timestamp: 10 } },
  ]);
  await indexSessionTranscript(db, { sessionId: "s-wt", personaId: "pip", cwd: worktreeA, filePath: wtFile });
  const wtHit = searchMemory(db, "worktree-primary-merge-anchor", { personaId: "pip", project: projectA });
  assert.ok(wtHit.results.some((hit) => hit.source === "message" && hit.session_id === "s-wt" && hit.project === projectA));
});

test("group visibility isolation, persona-scoped SQL, and forget/exclude-source survive full index rebuilds", async (t) => {
  const { home, db } = openTestDb(t);
  const groupMsg = {
    id: "gm-pnpm-1",
    role: "user",
    senderName: "Alice",
    text: "群里确定后端统一使用 pnpm 禁止 yarn",
    at: 100,
  };
  const indexedGroup = indexGroupMessage(db, {
    groupId: "g-backend",
    message: groupMsg,
    memberPersonaIds: ["pip", "researcher"],
  });
  assert.equal(indexedGroup.indexed, true);
  assert.equal(indexedGroup.sourceKind, "user");

  // Members can search the group message; a non-member persona cannot.
  assert.equal(searchMemory(db, "pnpm yarn", { personaId: "pip" }).results.some((hit) => hit.id === indexedGroup.id), true);
  assert.equal(searchMemory(db, "pnpm yarn", { personaId: "researcher" }).results.some((hit) => hit.id === indexedGroup.id), true);
  assert.equal(searchMemory(db, "pnpm yarn", { personaId: "outsider" }).results.length, 0, "non-member persona must not see another group's messages");

  // Persona-scoped SQL hides other personas' private memories and non-member group messages.
  rememberMemory(db, { id: "pip-secret", title: "Pip secret", content: "private-token-alpha", personaId: "pip" });
  const scopedPip = queryMemorySql(db, "SELECT id FROM memories WHERE id = 'pip-secret'", { scope: { personaId: "pip", allowedGroupIds: ["g-backend"] } });
  assert.equal(scopedPip.rowCount, 1);
  const scopedOutsider = queryMemorySql(db, "SELECT id FROM memories WHERE id = 'pip-secret'", { scope: { personaId: "outsider", allowedGroupIds: [] } });
  assert.equal(scopedOutsider.rowCount, 0);
  const scopedOutsiderGroup = queryMemorySql(db, "SELECT id FROM indexed_messages WHERE group_id = 'g-backend'", { scope: { personaId: "outsider", allowedGroupIds: [] } });
  assert.equal(scopedOutsiderGroup.rowCount, 0);
  assert.throws(() => queryMemorySql(db, "SELECT * FROM main.memories", { scope: { personaId: "outsider" } }), /schema-qualified/);
  assert.throws(() => queryMemorySql(db, "SELECT * FROM memories_fts", { scope: { personaId: "outsider" } }), /must join memories on rowid/);
  assert.throws(() => queryMemorySql(db, "SELECT * FROM memories_fts_content", { scope: { personaId: "outsider" } }), /FTS shadow tables/);

  // Forget closes BOTH the structured memory AND its linked group message — even after re-indexing!
  const groupMem = rememberMemory(db, {
    title: "包管理器偏好",
    content: "群里确定后端统一使用 pnpm 禁止 yarn",
    personaId: "pip",
    sourceGroupId: "g-backend",
    sourceMessageId: indexedGroup.id,
  });
  const forgotGroup = forgetMemory(db, groupMem.id);
  assert.equal(forgotGroup.forgotten, true);
  assert.ok(forgotGroup.excludedSources >= 1);
  assert.equal(searchMemory(db, "pnpm yarn", { personaId: "pip" }).results.length, 0, "forgetting excludes both memory and linked group quote");

  // Full group message re-index must NOT resurface the forgotten source.
  db.prepare("DELETE FROM indexed_messages WHERE id = ?").run(indexedGroup.id);
  indexGroupMessage(db, { groupId: "g-backend", message: groupMsg, memberPersonaIds: ["pip", "researcher"] });
  assert.equal(searchMemory(db, "pnpm yarn", { personaId: "pip" }).results.length, 0, "excluded group source stays hidden after re-indexing");

  // Restoring the soft-archived memory cleanly reverses the exclusion.
  rememberMemory(db, { id: groupMem.id });
  assert.ok(searchMemory(db, "pnpm yarn", { personaId: "pip" }).results.some((hit) => hit.id === groupMem.id));

  // Session transcript exclusion also survives a full transcript rewrite/re-index.
  const file = path.join(home, "forget-rebuild.jsonl");
  writeLines(file, [
    { type: "message", message: { role: "user", content: "临时偏好：本周禁用缓存层 cacheforgetalpha", timestamp: 1 } },
    { type: "message", message: { role: "user", content: "正常保留的其他对话内容 keepretainbeta", timestamp: 2 } },
  ], 1_700_000_100);
  await indexSessionTranscript(db, { sessionId: "s-forget", personaId: "pip", cwd: "/repo/app", filePath: file });
  const sessionMem = rememberMemory(db, {
    title: "禁用缓存",
    content: "临时偏好：本周禁用缓存层 cacheforgetalpha",
    personaId: "pip",
    sourceSessionId: "s-forget",
  });
  forgetMemory(db, sessionMem.id);
  assert.equal(searchMemory(db, "cacheforgetalpha", { personaId: "pip" }).results.length, 0);
  assert.equal(searchMemory(db, "keepretainbeta", { personaId: "pip" }).results.length, 1, "unrelated session turns stay searchable");
  // Force full transcript rescan (rewrite header + different line position).
  writeLines(file, [
    { type: "session", id: "s-forget-rebuilt" },
    { type: "message", message: { role: "user", content: "临时偏好：本周禁用缓存层 cacheforgetalpha", timestamp: 1 } },
    { type: "message", message: { role: "user", content: "正常保留的其他对话内容 keepretainbeta", timestamp: 2 } },
  ], 1_700_000_200);
  await indexSessionTranscript(db, { sessionId: "s-forget", personaId: "pip", cwd: "/repo/app", filePath: file });
  assert.equal(searchMemory(db, "cacheforgetalpha", { personaId: "pip" }).results.length, 0, "excluded transcript quote stays hidden even after full rewrite rebuild");
  assert.equal(searchMemory(db, "keepretainbeta", { personaId: "pip" }).results.length, 1);

  // Explicit excludeMemorySource also works directly.
  excludeMemorySource(db, { personaId: "pip", sourceSessionId: "s-forget", text: "正常保留的其他对话内容 keepretainbeta" });
  assert.equal(searchMemory(db, "keepretainbeta", { personaId: "pip" }).results.length, 0);
});

test("split excluded-source predicates preserve persona, hash, session, group, and null/empty boundaries", (t) => {
  const { db } = openTestDb(t);
  const insertSession = db.prepare("INSERT INTO indexed_sessions (session_id, persona_id, cwd) VALUES (?, 'pip', '/repo/boundary')");
  insertSession.run("s-a");
  insertSession.run("s-b");
  const insertMessage = db.prepare(
    `INSERT INTO indexed_messages
     (id, session_id, group_id, role, sender, sender_persona_id, source_kind, recipient_persona_id, visible_persona_ids, text_hash, text, at)
     VALUES (?, ?, ?, 'user', 'boundary-user', 'pip', 'user', NULL, NULL, ?, ?, ?)`,
  );
  const messages = [
    ["m-id", "s-a", null, "h-id", "boundarysourcealpha"],
    ["m-cross", "s-a", null, "h-cross", "boundarycrossalpha"],
    ["m-global", "s-a", null, "h-globalid", "boundaryglobalalpha"],
    ["m-wild-a", "s-a", null, "h-wild", "boundarywildalpha alpha"],
    ["m-wild-b", "s-b", null, "h-wild", "boundarywildalpha beta"],
    ["m-session-a", "s-a", null, "h-session", "boundarysessionalpha alpha"],
    ["m-session-b", "s-b", null, "h-session", "boundarysessionalpha beta"],
    ["m-empty", "s-a", "", "h-empty", "boundaryemptyalpha empty"],
    ["m-empty-null", "s-a", null, "h-empty", "boundaryemptyalpha null"],
    ["m-empty-g1", "s-a", "g1", "h-empty", "boundaryemptyalpha g1"],
    ["m-g1", "s-a", "g1", "h-group", "boundarygroupalpha g1"],
    ["m-g2", "s-a", "g2", "h-group", "boundarygroupalpha g2"],
    ["m-group-null", "s-a", null, "h-group", "boundarygroupalpha null"],
    ["m-null-hash", "s-a", null, null, "boundarynullhashalpha"],
    ["m-global-hash", "s-a", null, "h-globalhash", "boundaryglobalhashalpha"],
    ["m-unrestricted", "s-a", null, "h-free", "boundaryfreealpha"],
    ["m-both", "s-b", "g2", "h-other", "boundarybothalpha id"],
    ["m-both-hash-ok", "s-a", "g1", "h-both", "boundarybothalpha ok"],
    ["m-both-hash-wrong", "s-b", "g2", "h-both", "boundarybothalpha wrong"],
  ];
  messages.forEach(([id, sessionId, groupId, textHash, text], index) => insertMessage.run(id, sessionId, groupId, textHash, text, index + 1));
  const insertExclusion = db.prepare(
    `INSERT INTO excluded_sources
     (id, persona_id, memory_id, source_message_id, source_session_id, source_group_id, text_hash, created_at)
     VALUES (?, ?, NULL, ?, ?, ?, ?, 1)`,
  );
  for (const row of [
    ["ex-id", "pip", "m-id", "wrong-session", "wrong-group", null],
    ["ex-cross", "researcher", "m-cross", null, null, null],
    ["ex-global", "global", "m-global", null, null, null],
    ["ex-wild", "pip", null, null, null, "h-wild"],
    ["ex-session", "pip", null, "s-a", null, "h-session"],
    ["ex-empty", "pip", null, null, "", "h-empty"],
    ["ex-group", "pip", null, null, "g1", "h-group"],
    ["ex-null-hash", "pip", null, null, null, null],
    ["ex-global-hash", "global", null, null, null, "h-globalhash"],
    ["ex-both", "pip", "m-both", "s-a", "g1", "h-both"],
  ]) {
    insertExclusion.run(...row);
  }

  const legacyPersonaPredicate = `NOT EXISTS (
    SELECT 1 FROM excluded_sources es
    WHERE (es.persona_id = 'global' OR es.persona_id = ?)
      AND (
        (es.source_message_id IS NOT NULL AND es.source_message_id = im.id)
        OR (es.text_hash IS NOT NULL AND im.text_hash IS NOT NULL AND es.text_hash = im.text_hash
            AND (es.source_session_id IS NULL OR es.source_session_id = im.session_id)
            AND (es.source_group_id IS NULL OR es.source_group_id = im.group_id))
      )
  )`;
  const splitPersonaPredicate = `NOT EXISTS (
    SELECT 1 FROM excluded_sources es
    WHERE (es.persona_id = 'global' OR es.persona_id = ?)
      AND (es.source_message_id IS NOT NULL AND es.source_message_id = im.id)
  ) AND NOT EXISTS (
    SELECT 1 FROM excluded_sources es
    WHERE (es.persona_id = 'global' OR es.persona_id = ?)
      AND (es.text_hash IS NOT NULL AND im.text_hash IS NOT NULL AND es.text_hash = im.text_hash
          AND (es.source_session_id IS NULL OR es.source_session_id = im.session_id)
          AND (es.source_group_id IS NULL OR es.source_group_id = im.group_id))
  )`;
  const legacyOpenPredicate = legacyPersonaPredicate.replace("WHERE (es.persona_id = 'global' OR es.persona_id = ?)\n      AND", "WHERE");
  const splitOpenPredicate = splitPersonaPredicate
    .replace("WHERE (es.persona_id = 'global' OR es.persona_id = ?)\n      AND", "WHERE")
    .replace("WHERE (es.persona_id = 'global' OR es.persona_id = ?)\n      AND", "WHERE");
  const visibleIds = (predicate, params = []) => db.prepare(`SELECT im.id FROM indexed_messages im WHERE ${predicate} ORDER BY im.id`).all(...params).map((row) => row.id);
  for (const personaId of ["pip", "researcher", "global"]) {
    assert.deepEqual(visibleIds(splitPersonaPredicate, [personaId, personaId]), visibleIds(legacyPersonaPredicate, [personaId]), `split predicates differ for ${personaId}`);
  }
  assert.deepEqual(visibleIds(splitOpenPredicate), visibleIds(legacyOpenPredicate), "split predicates differ without a persona filter");

  const expectedPipVisible = [
    "m-both-hash-wrong",
    "m-cross",
    "m-empty-g1",
    "m-empty-null",
    "m-g2",
    "m-group-null",
    "m-null-hash",
    "m-session-b",
    "m-unrestricted",
  ].sort();
  const scoped = queryMemorySql(db, "SELECT id FROM indexed_messages ORDER BY id", { scope: { personaId: "pip" } });
  assert.deepEqual(scoped.rows.map((row) => row.id), expectedPipVisible);
  const scopedExclusions = queryMemorySql(db, "SELECT DISTINCT persona_id FROM excluded_sources ORDER BY persona_id", { scope: { personaId: "pip" } });
  assert.deepEqual(scopedExclusions.rows.map((row) => row.persona_id), ["global", "pip"], "the temp excluded_sources view keeps exact persona visibility");

  const searchIds = (query, options = {}) => searchMemory(db, query, options).results.filter((hit) => hit.source === "message").map((hit) => hit.id).sort();
  assert.deepEqual(searchIds("boundaryemptyalpha", { personaId: "pip" }), ["m-empty-g1", "m-empty-null"].sort());
  assert.deepEqual(searchIds("boundarysessionalpha", { personaId: "pip" }), ["m-session-b"]);
  assert.deepEqual(searchIds("boundarygroupalpha", { personaId: "pip" }), ["m-g2", "m-group-null"].sort());
  assert.deepEqual(searchIds("boundarycrossalpha", { personaId: "pip" }), ["m-cross"], "another persona's exclusion must not hide pip's result");
  assert.deepEqual(searchIds("boundarycrossalpha"), [], "the legacy unscoped predicate intentionally applies every persona's exclusions");
  assert.deepEqual(searchIds("boundarysourcealpha", { personaId: "pip", includeExcluded: true }), ["m-id"]);
});

test("selectProjectRelayMemories preserves memory/source exclusion persona boundaries", (t) => {
  const { db } = openTestDb(t);
  const project = "/repo/relay-exclusions";
  const memory = rememberMemory(db, {
    title: "导出兼容性",
    content: "调整 CSV 列顺序时第一列必须保留订单号。",
    personaId: "pip",
    scope: "project",
    project,
    kind: "decision",
    sourceMessageId: "relay-source",
  });
  const options = { personaId: "pip", project, taskText: "调整 CSV 列顺序" };
  const selectedIds = () => selectProjectRelayMemories(db, options).memories.map((row) => row.id);
  assert.deepEqual(selectedIds(), [memory.id]);
  const insert = db.prepare("INSERT INTO excluded_sources (id, persona_id, memory_id, source_message_id, created_at) VALUES (?, ?, ?, ?, 1)");
  const reset = () => db.prepare("DELETE FROM excluded_sources").run();

  insert.run("ex-relay-memory", "pip", memory.id, null);
  assert.deepEqual(selectedIds(), [], "memory_id exclusion hides the relay memory");
  reset();
  insert.run("ex-relay-source", "pip", null, "relay-source");
  assert.deepEqual(selectedIds(), [], "source_message_id exclusion hides the relay memory");
  reset();
  insert.run("ex-relay-cross", "researcher", null, "relay-source");
  assert.deepEqual(selectedIds(), [memory.id], "another persona's exclusion never hides pip's relay memory");
  reset();
  insert.run("ex-relay-global", "global", null, "relay-source");
  assert.deepEqual(selectedIds(), [], "global exclusion hides the relay memory");
  reset();
  insert.run("ex-relay-both-memory", "pip", memory.id, "other-source");
  assert.deepEqual(selectedIds(), [], "a combined row still excludes through memory_id when its source id differs");
  reset();
  insert.run("ex-relay-both-source", "pip", "other-memory", "relay-source");
  assert.deepEqual(selectedIds(), [], "a combined row still excludes through source_message_id when its memory id differs");
  reset();
  insert.run("ex-relay-both-miss", "pip", "other-memory", "other-source");
  assert.deepEqual(selectedIds(), [memory.id], "a combined row with neither key matching never excludes");
});

test("split excluded-source subqueries use selective indexes and benchmark 500 forgotten rows", (t) => {
  const { db } = openTestDb(t);
  db.prepare("INSERT INTO indexed_sessions (session_id, persona_id, cwd) VALUES ('s-bench', 'pip', '/repo/bench')").run();
  db.prepare("INSERT INTO indexed_sessions (session_id, persona_id, cwd) VALUES ('s-plan', 'pip', '/repo/bench')").run();
  const insertMessage = db.prepare("INSERT INTO indexed_messages (id, session_id, role, text, text_hash, at) VALUES (?, ?, 'user', ?, ?, ?)");
  const insertExclusion = db.prepare(
    `INSERT INTO excluded_sources
     (id, persona_id, memory_id, source_message_id, source_session_id, source_group_id, text_hash, created_at)
     VALUES (?, 'pip', NULL, ?, NULL, NULL, ?, 1)`,
  );
  db.exec("BEGIN IMMEDIATE");
  try {
    for (let index = 0; index < 500; index++) {
      insertMessage.run(`m-bench-${index}`, "s-bench", `benchterm row ${index}`, `h-bench-${index}`, index + 1);
      if (index % 2 === 0) insertExclusion.run(`ex-bench-${index}`, `missing-source-${index}`, null);
      else insertExclusion.run(`ex-bench-${index}`, null, `missing-hash-${index}`);
    }
    insertMessage.run("m-plan-probe", "s-plan", "planprobe", "h-plan-probe", 501);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM excluded_sources").get().count, 500);

  const searchCaptures = captureExcludedSourceStatements(db, (proxy) => {
    assert.equal(searchMemory(proxy, "planprobe", { personaId: "pip" }).results.some((hit) => hit.id === "m-plan-probe"), true);
  });
  assert.equal(searchCaptures.length, 1);
  const searchPlan = db.prepare(`EXPLAIN QUERY PLAN ${searchCaptures[0].sql}`).all(...searchCaptures[0].args).map((row) => row.detail);
  assert.ok(searchPlan.includes("SEARCH es USING COVERING INDEX excluded_sources_persona_idx (persona_id=? AND source_message_id=?)"), searchPlan.join("\n"));
  assert.ok(searchPlan.includes("SEARCH es USING INDEX excluded_sources_text_hash_idx (text_hash=?)"), searchPlan.join("\n"));
  assert.equal(searchPlan.some((detail) => detail.startsWith("SCAN es")), false, searchPlan.join("\n"));

  const scopedPlan = queryMemorySql(db, "EXPLAIN QUERY PLAN SELECT id FROM indexed_messages", { scope: { personaId: "pip" } }).rows.map((row) => row.detail);
  assert.ok(scopedPlan.includes("SEARCH es USING COVERING INDEX excluded_sources_persona_idx (persona_id=? AND source_message_id=?)"), scopedPlan.join("\n"));
  assert.ok(scopedPlan.includes("SEARCH es USING INDEX excluded_sources_text_hash_idx (text_hash=?)"), scopedPlan.join("\n"));
  assert.equal(scopedPlan.some((detail) => detail.startsWith("SCAN es")), false, scopedPlan.join("\n"));

  rememberMemory(db, {
    id: "relay-plan-memory",
    title: "导出兼容性",
    content: "调整 CSV 列顺序时第一列必须保留订单号。",
    personaId: "pip",
    scope: "project",
    project: "/repo/bench",
    kind: "decision",
    sourceMessageId: "relay-source",
  });
  const relayCaptures = captureExcludedSourceStatements(db, (proxy) => {
    selectProjectRelayMemories(proxy, { personaId: "pip", project: "/repo/bench", taskText: "调整 CSV 列顺序" });
  });
  assert.equal(relayCaptures.length, 1);
  const relayPlan = db.prepare(`EXPLAIN QUERY PLAN ${relayCaptures[0].sql}`).all(...relayCaptures[0].args).map((row) => row.detail);
  assert.ok(relayPlan.includes("SEARCH es USING INDEX excluded_sources_memory_idx (memory_id=?)"), relayPlan.join("\n"));
  assert.ok(relayPlan.includes("SEARCH es USING COVERING INDEX excluded_sources_persona_idx (persona_id=? AND source_message_id=?)"), relayPlan.join("\n"));
  assert.equal(relayPlan.some((detail) => detail.startsWith("SCAN es")), false, relayPlan.join("\n"));

  const filter = "im.session_id = 's-bench'";
  const legacySql = `SELECT COUNT(*) AS count FROM indexed_messages im WHERE ${filter} AND NOT EXISTS (
    SELECT 1 FROM excluded_sources es
    WHERE (es.persona_id = 'global' OR es.persona_id = ?)
      AND (
        (es.source_message_id IS NOT NULL AND es.source_message_id = im.id)
        OR (es.text_hash IS NOT NULL AND im.text_hash IS NOT NULL AND es.text_hash = im.text_hash
            AND (es.source_session_id IS NULL OR es.source_session_id = im.session_id)
            AND (es.source_group_id IS NULL OR es.source_group_id = im.group_id))
      )
  )`;
  const currentSql = `SELECT COUNT(*) AS count FROM indexed_messages im WHERE ${filter} AND NOT EXISTS (
    SELECT 1 FROM excluded_sources es
    WHERE (es.persona_id = 'global' OR es.persona_id = ?)
      AND (es.source_message_id IS NOT NULL AND es.source_message_id = im.id)
  ) AND NOT EXISTS (
    SELECT 1 FROM excluded_sources es
    WHERE (es.persona_id = 'global' OR es.persona_id = ?)
      AND (es.text_hash IS NOT NULL AND im.text_hash IS NOT NULL AND es.text_hash = im.text_hash
          AND (es.source_session_id IS NULL OR es.source_session_id = im.session_id)
          AND (es.source_group_id IS NULL OR es.source_group_id = im.group_id))
  )`;
  const measure = (sql) => {
    const params = Array((sql.match(/\?/g) || []).length).fill("pip");
    const statement = db.prepare(sql);
    try {
      assert.equal(statement.get(...params).count, 500);
      for (let index = 0; index < 2; index++) statement.get(...params);
      const samples = [];
      for (let index = 0; index < 12; index++) {
        const started = performance.now();
        statement.get(...params);
        samples.push(performance.now() - started);
      }
      samples.sort((left, right) => left - right);
      return { p50: samples[Math.floor(samples.length * 0.5)], p95: samples[Math.floor(samples.length * 0.95)] };
    } finally {
      statement.close?.();
    }
  };
  const legacy = measure(legacySql);
  const current = measure(currentSql);
  const speedup = legacy.p50 / Math.max(current.p50, 0.000001);
  console.log(`[excluded-sources-bench] exclusions=500 messages=500 legacy p50=${legacy.p50.toFixed(3)}ms p95=${legacy.p95.toFixed(3)}ms current p50=${current.p50.toFixed(3)}ms p95=${current.p95.toFixed(3)}ms speedup=${speedup.toFixed(1)}x`);
  assert.ok(Number.isFinite(speedup) && speedup > 1, "the indexed split predicates should outperform the legacy OR predicate");
});

test("selectProjectRelayMemories packs whole relevant decisions within budget, skips oversized items, and omits unrelated tasks", (t) => {
  const { db } = openTestDb(t);
  const project = "/repo/exporter";
  const csvDecision = rememberMemory(db, {
    title: "导出兼容性",
    content: "用户确认过旧导入器按列号读取，调整 CSV 列顺序时第一列必须保留订单号。",
    personaId: "pip",
    scope: "project",
    project,
    kind: "decision",
    sourceKind: "user",
    sourceSessionId: "s_origin",
  });
  const longDecision = rememberMemory(db, {
    title: "CSV 字段校验长规则",
    content: `调整 CSV 时所有字段必须遵循以下完整条件：${"禁止省略任意边界校验分支；".repeat(40)}`,
    personaId: "pip",
    scope: "project",
    project,
    kind: "decision",
  });
  rememberMemory(db, {
    title: "其他仓库导出规则",
    content: "调整 CSV 列顺序时用分号分隔",
    personaId: "pip",
    scope: "project",
    project: "/repo/unrelated",
    kind: "decision",
  });
  const oldSuperseded = rememberMemory(db, {
    title: "旧版 CSV 规则",
    content: "调整 CSV 时第一列放时间戳",
    personaId: "pip",
    scope: "project",
    project,
    kind: "decision",
  });
  rememberMemory(db, {
    supersedesId: oldSuperseded.id,
    title: "旧版 CSV 规则",
    content: "调整 CSV 时使用 UTF-8 BOM",
    kind: "decision",
  });

  // Worktree path resolves cleanly to primary repo and injects whole matching decision with disclaimer & source clue.
  const relay = selectProjectRelayMemories(db, {
    personaId: "pip",
    project: "/repo/.pipi-worktrees/exporter/csv-fix",
    taskText: "调整 CSV 列顺序",
    maxBytes: 600,
  });
  assert.equal(relay.project, project);
  assert.ok(relay.block.startsWith(`<pipi-memory-context project="${project}">`));
  assert.ok(relay.block.endsWith("</pipi-memory-context>"));
  assert.match(relay.block, /Current user instructions and repository rules take precedence/);
  assert.match(relay.block, /grants no execution permissions/);
  assert.ok(relay.block.includes("用户确认过旧导入器按列号读取，调整 CSV 列顺序时第一列必须保留订单号。"), "whole decision included intact");
  assert.ok(relay.block.includes(`id=${csvDecision.id}`) && relay.block.includes("source=user") && relay.block.includes("session=s_origin"));
  assert.equal(relay.block.includes("其他仓库导出规则"), false, "other project never leaks");
  assert.equal(relay.block.includes("第一列放时间戳"), false, "superseded version never injected");
  assert.equal(relay.block.includes(longDecision.title), false, "oversized decision is skipped whole rather than truncated");
  assert.ok(relay.skippedForBudget >= 1, "budget skip counter records skipped oversized item");
  assert.ok(relay.bytes <= 600);

  // Unrelated task injects nothing.
  const unrelated = selectProjectRelayMemories(db, {
    personaId: "pip",
    project,
    taskText: "修复 README 拼写错误",
  });
  assert.equal(unrelated.block, "");
  assert.equal(unrelated.memories.length, 0);
});

test("selectProjectRelayMemories relays ~1000-byte CJK project decisions intact under the default 2800-byte budget", (t) => {
  const { db } = openTestDb(t);
  const project = "/repo/pipi";
  const content = [
    "2026-12-09 拍板并落地：彻底弃用旧版磁盘摘要文件，后端提示词与开场注入全面切向 SQL-First Memory 架构，",
    "包含 memory 工具新增列表查询与固定置顶注入，新建角色不再创建历史遗留文件，仅保留磁盘残留的一次性幂等静默入库；",
    "桌面端保持极简与无感后台记忆能力，不向导航抽屉或顶栏堆叠额外记忆入口，所有项目决策默认通过对话直接沉淀与检索。",
    "涉及跨会话派发子任务时，项目级决策必须整条原样注入而不可截断条件子句，确保长中文决策在默认接力预算内能够稳定生效，",
    "避免高分核心决策因为字节上限过紧而被整条跳过并顺延注入低相关性条目，同时保留调用方显式传入 maxBytes 覆盖预算上限的能力，",
    "在隔离 worktree 派发场景下依然折叠归并回主仓库维度，并严格遵守 persona 与 excluded_sources 边界，",
    "确保历史项目决策仅作为背景约束注入且不越权授予任何新的执行权限。",
  ].join("");
  const contentBytes = Buffer.byteLength(content, "utf8");
  assert.ok(contentBytes >= 950 && contentBytes <= 1200, `test fixture should be a ~1000-byte CJK decision, got ${contentBytes}`);
  const decision = rememberMemory(db, {
    title: "无感后台记忆架构与接力预算定调",
    content,
    personaId: "pip",
    scope: "project",
    project,
    kind: "decision",
    sourceKind: "user",
    sourceSessionId: "s_arch",
  });

  const relayed = selectProjectRelayMemories(db, {
    personaId: "pip",
    project,
    taskText: "排查记忆架构接力预算策略",
  });
  assert.deepEqual(relayed.memories.map((row) => row.id), [decision.id]);
  assert.equal(relayed.skippedForBudget, 0);
  assert.ok(relayed.block.includes(content), "whole ~1000-byte CJK decision should relay without truncation");
  assert.ok(relayed.bytes > 1200 && relayed.bytes <= 2800, `expected default relay bytes in (1200, 2800], got ${relayed.bytes}`);

  const capped = selectProjectRelayMemories(db, {
    personaId: "pip",
    project,
    taskText: "排查记忆架构接力预算策略",
    maxBytes: 1200,
  });
  assert.equal(capped.block, "");
  assert.equal(capped.memories.length, 0);
  assert.equal(capped.skippedForBudget, 1, "explicit maxBytes override still skips oversized items");
});

test("selectProjectRelayMemories filters project basename, extension noise, and single-body-hit false positives in long tasks", (t) => {
  const { db } = openTestDb(t);
  const project = "/repo/pipi";
  const basenameNoise = rememberMemory(db, {
    title: "工作区约定",
    content: "在 pipi 仓库中请保持 md 文档与 mjs 脚本整洁，间距统一使用 px 单位，遵循通用规则。",
    personaId: "pip",
    scope: "project",
    project,
    kind: "decision",
  });
  const singleBodyHit = rememberMemory(db, {
    title: "构建发布检查清单",
    content: "每次打包发版前须复验签名证书与安装脚本中的规则配置，避免遗漏上线步骤。",
    personaId: "pip",
    scope: "project",
    project,
    kind: "decision",
  });
  const titleHitDecision = rememberMemory(db, {
    title: "导出表格排版规范",
    content: "所有导出视图统一固定表头与千分位格式。",
    personaId: "pip",
    scope: "project",
    project,
    kind: "decision",
  });
  const twoTermDecision = rememberMemory(db, {
    title: "异步队列限流",
    content: "后台批处理任务遇到数据库锁冲突时必须采用指数退避重试，禁止无限自旋。",
    personaId: "pip",
    scope: "project",
    project,
    kind: "decision",
  });
  const uiDecision = rememberMemory(db, {
    title: "桌面 UI 交互规范",
    content: "禁止在侧边抽屉之上堆叠模态弹窗。",
    personaId: "pip",
    scope: "project",
    project,
    kind: "decision",
  });

  // Only project basename and file-extension/CSS-unit noise yields no relay block.
  const onlyNoise = selectProjectRelayMemories(db, {
    personaId: "pip",
    project,
    taskText: "check pipi md mjs px json yaml rem ms",
  });
  assert.equal(onlyNoise.block, "");
  assert.equal(onlyNoise.memories.length, 0);

  // CJK project basename alone also returns empty safely rather than relaying the whole project.
  const cjkProject = "/repo/星河";
  rememberMemory(db, {
    title: "星河仓库说明",
    content: "星河默认启用严格模式。",
    personaId: "pip",
    scope: "project",
    project: cjkProject,
    kind: "decision",
  });
  const onlyCjkBasename = selectProjectRelayMemories(db, {
    personaId: "pip",
    project: cjkProject,
    taskText: "星河",
  });
  assert.equal(onlyCjkBasename.block, "");
  assert.equal(onlyCjkBasename.memories.length, 0);

  // Long task: single body hit on generic word ("规则") + filtered basename/extension tokens are rejected,
  // while title-hit and two-term body-hit decisions still relay cleanly.
  const longTask = selectProjectRelayMemories(db, {
    personaId: "pip",
    project,
    taskText: "优化 pipi 的 sidecar/worker.mjs，核对 px 规则并排查数据库写入异常时的退避策略，同时核对导出流程与 README.md",
  });
  const longTaskIds = longTask.memories.map((row) => row.id);
  assert.ok(longTaskIds.includes(titleHitDecision.id), "title hit in long task should relay");
  assert.ok(longTaskIds.includes(twoTermDecision.id), "two-term body hit in long task should relay");
  assert.equal(longTaskIds.includes(basenameNoise.id), false, "basename + extension + single generic body word must not relay");
  assert.equal(longTaskIds.includes(singleBodyHit.id), false, "single generic body hit without title hit must not relay");

  // High-semantic short tokens like "ui" remain active.
  const uiRelay = selectProjectRelayMemories(db, {
    personaId: "pip",
    project,
    taskText: "修改 pipi 的 UI 抽屉布局",
  });
  assert.deepEqual(uiRelay.memories.map((row) => row.id), [uiDecision.id]);
});

test("openMemoryDb smoothly migrates a legacy v2 SQLite database to v3 without losing data", (t) => {
  const home = tmpHome(t);
  const file = memoryDbPath(home);
  const { DatabaseSync } = requireCore("node:sqlite");
  const legacy = new DatabaseSync(file);
  legacy.exec(`
    CREATE TABLE memories (
      id TEXT PRIMARY KEY,
      persona_id TEXT NOT NULL DEFAULT 'default',
      scope TEXT NOT NULL DEFAULT 'persona',
      project TEXT,
      kind TEXT NOT NULL DEFAULT 'fact',
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      tags TEXT DEFAULT '',
      pinned INTEGER NOT NULL DEFAULT 0,
      source_session_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      archived_at INTEGER
    );
    CREATE VIRTUAL TABLE memories_fts USING fts5(id UNINDEXED, title, content, tags, content=memories, content_rowid=rowid, tokenize='unicode61 remove_diacritics 1');
    CREATE TABLE indexed_sessions (
      session_id TEXT PRIMARY KEY,
      title TEXT,
      persona_id TEXT,
      agent_id TEXT,
      cwd TEXT,
      file_path TEXT,
      file_mtime REAL DEFAULT 0,
      file_size INTEGER DEFAULT 0,
      indexed_offset INTEGER NOT NULL DEFAULT 0,
      indexed_lines INTEGER NOT NULL DEFAULT 0,
      header_hash TEXT NOT NULL DEFAULT '',
      updated_at INTEGER
    );
    CREATE TABLE indexed_messages (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      group_id TEXT,
      role TEXT NOT NULL,
      sender TEXT,
      sender_persona_id TEXT,
      text TEXT NOT NULL,
      at INTEGER NOT NULL
    );
    CREATE VIRTUAL TABLE messages_fts USING fts5(id UNINDEXED, session_id UNINDEXED, group_id UNINDEXED, text, content=indexed_messages, content_rowid=rowid, tokenize='unicode61 remove_diacritics 1');
    INSERT INTO memories (id, persona_id, scope, project, kind, title, content, tags, pinned, created_at, updated_at)
      VALUES ('legacy-v2', 'pip', 'project', '/repo/pipi', 'decision', 'Legacy v2 rule', 'Keep SQLite zero-dep', 'sqlite', 1, 100, 200);
    INSERT INTO memories_fts(rowid, id, title, content, tags)
      SELECT rowid, id, title, content, tags FROM memories;
    INSERT INTO indexed_sessions (session_id, title, persona_id, cwd, updated_at)
      VALUES ('s-v2', 'Legacy session', 'pip', '/repo/.pipi-worktrees/pipi/task-1', 150);
    INSERT INTO indexed_messages (id, session_id, role, text, at)
      VALUES ('m-v2', 's-v2', 'user', 'legacy message body', 150);
    INSERT INTO messages_fts(rowid, id, session_id, group_id, text)
      SELECT rowid, id, session_id, group_id, text FROM indexed_messages;
    PRAGMA user_version = 2;
  `);
  legacy.close();

  const migrated = openMemoryDb(home);
  t.after(() => {
    try {
      migrated.close();
    } catch {}
  });
  assert.equal(migrated.prepare("PRAGMA user_version").get().user_version, 3);
  const mem = migrated.prepare("SELECT * FROM memories WHERE id = 'legacy-v2'").get();
  assert.equal(mem.content, "Keep SQLite zero-dep");
  assert.equal(mem.source_kind, "user");
  assert.equal(mem.supersedes_id, null);
  const sess = migrated.prepare("SELECT project FROM indexed_sessions WHERE session_id = 's-v2'").get();
  assert.equal(sess.project, "/repo/pipi", "legacy worktree session project is backfilled");
  const msg = migrated.prepare("SELECT source_kind, text_hash FROM indexed_messages WHERE id = 'm-v2'").get();
  assert.equal(msg.source_kind, "user");
  assert.ok(typeof msg.text_hash === "string" && msg.text_hash.length === 64, "legacy message text_hash is backfilled");

  // Supersession and exclusion work smoothly on migrated rows.
  const v3 = rememberMemory(migrated, { supersedesId: "legacy-v2", content: "Keep SQLite zero-dep and versioned" });
  assert.equal(v3.supersedes_id, "legacy-v2");
  assert.equal(getMemoryHistory(migrated, v3.id).versions.length, 2);
});
