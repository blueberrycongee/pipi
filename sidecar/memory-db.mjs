// SQL-first memory for pipi's daemon: one owner-only SQLite database, two FTS5
// indexes, and a deliberately small API. The module is self-contained on
// purpose — `node:sqlite` plus core filesystem/path/crypto only — so the daemon
// can adopt it without a single npm dependency or a background indexing loop.
//
// The index is incremental at the byte boundary: unchanged transcripts cost one
// SQLite row read and no transcript I/O; same-header appends stream only their
// new tail bytes, while truncations and rewritten headers are reconciled by
// stable line ids so rewrites stay correct instead of merely append-fast.
// Messages are stripped of pipi's protocol envelopes and inline image bytes
// before indexing, and every indexed body is capped at 8 KB.
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const MESSAGE_TEXT_BYTES = 8 * 1024;
const DEFAULT_SQL_ROWS = 200;
const DEFAULT_SQL_BYTES = 32 * 1024;
const DEFAULT_PINNED_BYTES = 4096;
const DEFAULT_PINNED_LIMIT = 30;
const DEFAULT_SEARCH_LIMIT = 20;
const DEFAULT_RELAY_ITEMS = 3;
const DEFAULT_RELAY_BYTES = 2800;
const MEMORY_ID_BYTES = 12;
const SCHEMA_VERSION = 3;
const TRANSCRIPT_READ_BYTES = 128 * 1024;
const TRANSCRIPT_HEADER_BYTES = 4 * 1024;
const MESSAGE_LIKE_SCAN_LIMIT = 5000;
const DEFAULT_MAX_MESSAGES = 30_000;
const DEFAULT_MAX_AGE_DAYS = 90;
const PRUNE_WRITE_THRESHOLD = 200;
const SCAN_BATCH_ROWS = 200;
const DETACH_PARENT_MIN_CHARS = 4096;
export const DEFAULT_ORPHAN_SESSION_INDEX_BATCH_SIZE = 100;
export const DEFAULT_ORPHAN_SESSION_INDEX_MAX_SESSIONS = 1_000;

const MEMORY_SCOPES = new Set(["global", "persona", "project"]);
const MEMORY_KINDS = new Set(["preference", "decision", "fact", "thread", "person"]);
const MEMORY_SOURCE_KINDS = new Set(["user", "assistant", "subagent", "automation"]);
const MESSAGE_ROLES = new Set(["user", "assistant"]);

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS memories (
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
  source_kind TEXT NOT NULL DEFAULT 'user',
  source_message_id TEXT,
  source_group_id TEXT,
  supersedes_id TEXT,
  superseded_at INTEGER,
  superseded_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  archived_at INTEGER
);

CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
  id UNINDEXED, title, content, tags,
  content=memories, content_rowid=rowid,
  tokenize='unicode61 remove_diacritics 1'
);

CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts(rowid, id, title, content, tags)
  VALUES (new.rowid, new.id, new.title, new.content, new.tags);
END;
CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, id, title, content, tags)
  VALUES ('delete', old.rowid, old.id, old.title, old.content, old.tags);
END;
CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, id, title, content, tags)
  VALUES ('delete', old.rowid, old.id, old.title, old.content, old.tags);
  INSERT INTO memories_fts(rowid, id, title, content, tags)
  VALUES (new.rowid, new.id, new.title, new.content, new.tags);
END;

CREATE TABLE IF NOT EXISTS indexed_sessions (
  session_id TEXT PRIMARY KEY,
  title TEXT,
  persona_id TEXT,
  agent_id TEXT,
  cwd TEXT,
  project TEXT,
  file_path TEXT,
  file_mtime REAL DEFAULT 0,
  file_size INTEGER DEFAULT 0,
  indexed_offset INTEGER NOT NULL DEFAULT 0,
  indexed_lines INTEGER NOT NULL DEFAULT 0,
  header_hash TEXT NOT NULL DEFAULT '',
  updated_at INTEGER
);

CREATE TABLE IF NOT EXISTS indexed_messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  group_id TEXT,
  role TEXT NOT NULL,
  sender TEXT,
  sender_persona_id TEXT,
  source_kind TEXT NOT NULL DEFAULT 'user',
  recipient_persona_id TEXT,
  visible_persona_ids TEXT,
  text_hash TEXT,
  text TEXT NOT NULL,
  at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS excluded_sources (
  id TEXT PRIMARY KEY,
  persona_id TEXT NOT NULL DEFAULT 'default',
  memory_id TEXT,
  source_message_id TEXT,
  source_session_id TEXT,
  source_group_id TEXT,
  text_hash TEXT,
  created_at INTEGER NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  id UNINDEXED, session_id UNINDEXED, group_id UNINDEXED, text,
  content=indexed_messages, content_rowid=rowid,
  tokenize='unicode61 remove_diacritics 1'
);

CREATE TRIGGER IF NOT EXISTS indexed_messages_ai AFTER INSERT ON indexed_messages BEGIN
  INSERT INTO messages_fts(rowid, id, session_id, group_id, text)
  VALUES (new.rowid, new.id, new.session_id, new.group_id, new.text);
END;
CREATE TRIGGER IF NOT EXISTS indexed_messages_ad AFTER DELETE ON indexed_messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, id, session_id, group_id, text)
  VALUES ('delete', old.rowid, old.id, old.session_id, old.group_id, old.text);
END;
CREATE TRIGGER IF NOT EXISTS indexed_messages_au AFTER UPDATE ON indexed_messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, id, session_id, group_id, text)
  VALUES ('delete', old.rowid, old.id, old.session_id, old.group_id, old.text);
  INSERT INTO messages_fts(rowid, id, session_id, group_id, text)
  VALUES (new.rowid, new.id, new.session_id, new.group_id, new.text);
END;

CREATE INDEX IF NOT EXISTS memories_pinned_idx
  ON memories(persona_id, pinned, updated_at) WHERE archived_at IS NULL;
CREATE INDEX IF NOT EXISTS memories_scope_project_idx
  ON memories(scope, project, updated_at) WHERE archived_at IS NULL;
CREATE INDEX IF NOT EXISTS memories_updated_idx
  ON memories(updated_at) WHERE archived_at IS NULL;
CREATE INDEX IF NOT EXISTS indexed_messages_session_at_idx
  ON indexed_messages(session_id, at);
CREATE INDEX IF NOT EXISTS indexed_messages_group_at_idx
  ON indexed_messages(group_id, at);
CREATE INDEX IF NOT EXISTS indexed_messages_at_idx
  ON indexed_messages(at);
`;

/** The memory database path for one daemon home. */
export function memoryDbPath(daemonHome) {
  return path.join(String(daemonHome || ""), "memory.sqlite");
}

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object ?? {}, key);
const plain = (row) => (row ? Object.fromEntries(Object.entries(row)) : row);
const sha256 = (text) => crypto.createHash("sha256").update(String(text)).digest("hex");
const sha256Buffer = (buffer) => crypto.createHash("sha256").update(buffer).digest("hex");
const nowMs = () => Date.now();

const requireCore = createRequire(import.meta.url);
let DatabaseSyncConstructor;

function loadDatabaseSync() {
  if (!DatabaseSyncConstructor) DatabaseSyncConstructor = requireCore("node:sqlite").DatabaseSync;
  return DatabaseSyncConstructor;
}

const statementCaches = new WeakMap();

function prepareCached(db, key, sql = key) {
  let cache = statementCaches.get(db);
  if (!cache) {
    cache = Object.create(null);
    statementCaches.set(db, cache);
  }
  let statement = cache[key];
  if (!statement) {
    statement = db.prepare(sql);
    cache[key] = statement;
  }
  return statement;
}

function closeStatement(statement) {
  if (typeof statement?.close !== "function") return;
  try {
    statement.close();
  } catch {}
}

/** Materializes a non-empty string into an independent flat V8 SeqString. */
export function detachString(str) {
  if (typeof str !== "string" || !str) return str;
  return Buffer.from(str, "utf8").toString("utf8");
}

function detachSlice(str, start = 0, end = undefined, minParentChars = DETACH_PARENT_MIN_CHARS) {
  if (typeof str !== "string" || !str) return "";
  const sliced = end === undefined ? str.slice(start) : str.slice(start, end);
  if (!sliced) return "";
  return str.length >= minParentChars && sliced.length < str.length ? detachString(sliced) : sliced;
}

function chmodOwnerOnly(file) {
  try {
    fs.chmodSync(file, 0o600);
  } catch {}
}

function secureMemoryFiles(file) {
  chmodOwnerOnly(file);
  chmodOwnerOnly(`${file}-wal`);
  chmodOwnerOnly(`${file}-shm`);
}

function ensureDbFile(file) {
  const fd = fs.openSync(file, "a", 0o600);
  fs.closeSync(fd);
  chmodOwnerOnly(file);
}

function corruptionish(error) {
  const text = `${error?.code || ""} ${error?.message || error || ""}`;
  return /SQLITE_CORRUPT|SQLITE_NOTADB|not a database|malformed|corrupt/i.test(text);
}

function corruptionBackupPath(file, stamp) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const candidate = `${file}.corrupt-${stamp}${attempt ? `-${attempt}` : ""}`;
    if (!fs.existsSync(candidate)) return candidate;
  }
  return `${file}.corrupt-${stamp}-${crypto.randomUUID()}`;
}

function quarantineCorruptDb(file) {
  const stamp = Date.now();
  const moved = [];
  const target = corruptionBackupPath(file, stamp);
  for (const [suffix, destination] of [
    ["", target],
    ["-wal", `${target}-wal`],
    ["-shm", `${target}-shm`],
  ]) {
    const source = `${file}${suffix}`;
    try {
      fs.renameSync(source, destination);
      chmodOwnerOnly(destination);
      moved.push(destination);
    } catch {}
  }
  return moved[0];
}

function ensureMemoryColumns(db) {
  const columnsStatement = db.prepare("PRAGMA table_info(memories)");
  let columns;
  try {
    columns = new Set(columnsStatement.all().map((row) => row.name));
  } finally {
    closeStatement(columnsStatement);
  }
  for (const [column, ddl] of [
    ["source_kind", "ALTER TABLE memories ADD COLUMN source_kind TEXT NOT NULL DEFAULT 'user'"],
    ["source_message_id", "ALTER TABLE memories ADD COLUMN source_message_id TEXT"],
    ["source_group_id", "ALTER TABLE memories ADD COLUMN source_group_id TEXT"],
    ["supersedes_id", "ALTER TABLE memories ADD COLUMN supersedes_id TEXT"],
    ["superseded_at", "ALTER TABLE memories ADD COLUMN superseded_at INTEGER"],
    ["superseded_by", "ALTER TABLE memories ADD COLUMN superseded_by TEXT"],
  ]) {
    if (!columns.has(column)) db.exec(ddl);
  }
}

function ensureIndexedSessionColumns(db) {
  const columnsStatement = db.prepare("PRAGMA table_info(indexed_sessions)");
  let columns;
  try {
    columns = new Set(columnsStatement.all().map((row) => row.name));
  } finally {
    closeStatement(columnsStatement);
  }
  for (const [column, ddl] of [
    ["project", "ALTER TABLE indexed_sessions ADD COLUMN project TEXT"],
    ["indexed_offset", "ALTER TABLE indexed_sessions ADD COLUMN indexed_offset INTEGER NOT NULL DEFAULT 0"],
    ["indexed_lines", "ALTER TABLE indexed_sessions ADD COLUMN indexed_lines INTEGER NOT NULL DEFAULT 0"],
    ["header_hash", "ALTER TABLE indexed_sessions ADD COLUMN header_hash TEXT NOT NULL DEFAULT ''"],
  ]) {
    if (!columns.has(column)) db.exec(ddl);
  }
}

function ensureIndexedMessageColumns(db) {
  const columnsStatement = db.prepare("PRAGMA table_info(indexed_messages)");
  let columns;
  try {
    columns = new Set(columnsStatement.all().map((row) => row.name));
  } finally {
    closeStatement(columnsStatement);
  }
  for (const [column, ddl] of [
    ["sender_persona_id", "ALTER TABLE indexed_messages ADD COLUMN sender_persona_id TEXT"],
    ["source_kind", "ALTER TABLE indexed_messages ADD COLUMN source_kind TEXT NOT NULL DEFAULT 'user'"],
    ["recipient_persona_id", "ALTER TABLE indexed_messages ADD COLUMN recipient_persona_id TEXT"],
    ["visible_persona_ids", "ALTER TABLE indexed_messages ADD COLUMN visible_persona_ids TEXT"],
    ["text_hash", "ALTER TABLE indexed_messages ADD COLUMN text_hash TEXT"],
  ]) {
    if (!columns.has(column)) db.exec(ddl);
  }
}

function ensureMigrationIndexes(db) {
  db.exec(`
    CREATE INDEX IF NOT EXISTS memories_supersedes_idx
      ON memories(supersedes_id) WHERE supersedes_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS memories_superseded_idx
      ON memories(superseded_at) WHERE superseded_at IS NOT NULL;
    CREATE INDEX IF NOT EXISTS indexed_sessions_project_idx
      ON indexed_sessions(project);
    CREATE INDEX IF NOT EXISTS indexed_messages_text_hash_idx
      ON indexed_messages(text_hash);
    CREATE INDEX IF NOT EXISTS excluded_sources_persona_idx
      ON excluded_sources(persona_id, source_message_id, source_session_id, source_group_id);
    CREATE INDEX IF NOT EXISTS excluded_sources_memory_idx
      ON excluded_sources(memory_id);
    CREATE INDEX IF NOT EXISTS excluded_sources_text_hash_idx
      ON excluded_sources(text_hash);
  `);
}

function backfillV3Migration(db) {
  const missingProjects = db.prepare("SELECT session_id, cwd FROM indexed_sessions WHERE project IS NULL AND cwd IS NOT NULL");
  const missingHashes = db.prepare("SELECT id, text FROM indexed_messages WHERE text_hash IS NULL");
  let projectRows;
  let hashRows;
  try {
    projectRows = missingProjects.all();
    hashRows = missingHashes.all();
  } finally {
    closeStatement(missingProjects);
    closeStatement(missingHashes);
  }
  if (!projectRows.length && !hashRows.length) return;
  transact(db, () => {
    if (projectRows.length) {
      const updateProject = db.prepare("UPDATE indexed_sessions SET project = ? WHERE session_id = ?");
      try {
        for (const row of projectRows) {
          const project = normalizeProjectKey(row.cwd);
          if (project) updateProject.run(project, row.session_id);
        }
      } finally {
        closeStatement(updateProject);
      }
    }
    if (hashRows.length) {
      const updateHash = db.prepare("UPDATE indexed_messages SET text_hash = ? WHERE id = ?");
      try {
        for (const row of hashRows) {
          updateHash.run(messageTextHash(row.text), row.id);
        }
      } finally {
        closeStatement(updateHash);
      }
    }
  });
}

function initializeMemoryDb(db) {
  const priorVersion = Number(db.prepare("PRAGMA user_version").get()?.user_version) || 0;
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec("PRAGMA busy_timeout = 3000");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA cache_size = -4000");
  db.exec("PRAGMA mmap_size = 0");
  db.exec("PRAGMA temp_store = FILE");
  db.exec("PRAGMA journal_size_limit = 8388608");
  db.exec(SCHEMA_SQL);
  ensureMemoryColumns(db);
  ensureIndexedSessionColumns(db);
  ensureIndexedMessageColumns(db);
  ensureMigrationIndexes(db);
  if (priorVersion > 0 && priorVersion < SCHEMA_VERSION) backfillV3Migration(db);
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
}

/**
 * Opens (creating when needed) `<daemonHome>/memory.sqlite` as an owner-only
 * WAL database. A corrupt file is quarantined beside the database as
 * `memory.sqlite.corrupt-<timestamp>` and rebuilt cleanly once, so memory can
 * degrade to an empty index but never prevent the daemon from starting.
 */
export function openMemoryDb(daemonHome) {
  const home = String(daemonHome || "").trim();
  if (!home) throw new Error("openMemoryDb needs a daemon home directory");
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const file = memoryDbPath(home);
  for (let attempt = 0; attempt < 2; attempt++) {
    ensureDbFile(file);
    let db;
    try {
      const DatabaseSync = loadDatabaseSync();
      db = new DatabaseSync(file);
      initializeMemoryDb(db);
      secureMemoryFiles(file);
      return db;
    } catch (error) {
      try {
        db?.close();
      } catch {}
      if (!corruptionish(error) || attempt === 1) throw error;
      quarantineCorruptDb(file);
    }
  }
  throw new Error("memory.sqlite could not be opened");
}

/** Idle-time maintenance: fold the WAL back into the main file and release SQLite cache memory. */
export function checkpointMemoryDb(db) {
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.exec("PRAGMA shrink_memory");
  return { checkpointed: true };
}

/** Closes prepared statements first, then the database handle; repeated close errors stay caller-visible. */
export function closeMemoryDb(db) {
  const cache = statementCaches.get(db);
  if (cache) {
    for (const statement of Object.values(cache)) closeStatement(statement);
    statementCaches.delete(db);
  }
  db.close();
  return { closed: true };
}

// ── Controlled read-only SQL ────────────────────────────────────────────────

function blankSqlStringsAndComments(sql) {
  const out = String(sql).split("");
  const blank = (index) => {
    if (out[index] !== "\n") out[index] = " ";
  };
  let i = 0;
  while (i < out.length) {
    if (out[i] === "-" && out[i + 1] === "-") {
      while (i < out.length && out[i] !== "\n") blank(i++);
      continue;
    }
    if (out[i] === "/" && out[i + 1] === "*") {
      blank(i++);
      blank(i++);
      while (i < out.length) {
        if (out[i] === "*" && out[i + 1] === "/") {
          blank(i++);
          blank(i++);
          break;
        }
        blank(i++);
      }
      continue;
    }
    const quote = out[i];
    if (quote === "'" || quote === '"' || quote === "`") {
      // Preserve the delimiters so PRAGMA table_info('memories') still has a
      // visible quoted argument, while every character inside — including a
      // semicolon or a write keyword — is structurally blank.
      i++;
      while (i < out.length) {
        if (out[i] === quote) {
          if (out[i + 1] === quote) {
            blank(i++);
            blank(i++);
            continue;
          }
          i++;
          break;
        }
        blank(i++);
      }
      continue;
    }
    if (quote === "[") {
      i++;
      while (i < out.length) {
        if (out[i] === "]") {
          i++;
          break;
        }
        blank(i++);
      }
      continue;
    }
    i++;
  }
  return out.join("");
}

function sqlError(reason) {
  return new Error(`memory SQL rejected: ${reason}`);
}

function tokenizeMaskedSql(masked) {
  const tokens = [];
  let i = 0;
  while (i < masked.length) {
    const char = masked[i];
    if (/\s/.test(char)) {
      i++;
      continue;
    }
    if (char === "(" || char === ")" || char === "," || char === ";") {
      tokens.push({ type: char, value: char });
      i++;
      continue;
    }
    if (/[\p{L}_$]/u.test(char)) {
      let end = i + 1;
      while (end < masked.length && /[\p{L}\p{N}_$]/u.test(masked[end])) end++;
      tokens.push({ type: "word", value: masked.slice(i, end).toLowerCase() });
      i = end;
      continue;
    }
    i++;
  }
  return tokens;
}

function rejectCartesianShapes(body) {
  const tokens = tokenizeMaskedSql(body);
  const clauseEnds = new Set(["where", "group", "having", "window", "order", "limit", "offset", "union", "intersect", "except"]);
  const activeFroms = [];
  const pendingJoins = [];
  let depth = 0;
  const closeScopesAtDepth = (atDepth) => {
    if (pendingJoins.some((join) => join.depth === atDepth)) {
      throw sqlError("JOIN without ON/USING is a cartesian product; use JOIN ... ON ...");
    }
    for (let index = activeFroms.length - 1; index >= 0; index--) {
      if (activeFroms[index].depth === atDepth) activeFroms.splice(index, 1);
    }
  };
  for (const token of tokens) {
    if (token.type === "(") {
      depth++;
      continue;
    }
    if (token.type === ")") {
      closeScopesAtDepth(depth);
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (token.type === ",") {
      if (activeFroms.some((from) => from.depth === depth)) {
        throw sqlError("comma-separated cartesian joins are not allowed; use JOIN ... ON ...");
      }
      continue;
    }
    if (token.type !== "word") continue;
    if (clauseEnds.has(token.value)) closeScopesAtDepth(depth);
    if (token.value === "from") activeFroms.push({ depth });
    else if (token.value === "join") pendingJoins.push({ depth });
    else if (token.value === "on" || token.value === "using") {
      for (let index = pendingJoins.length - 1; index >= 0; index--) {
        if (pendingJoins[index].depth === depth) pendingJoins.splice(index, 1);
      }
    }
  }
  if (pendingJoins.length) throw sqlError("JOIN without ON/USING is a cartesian product; use JOIN ... ON ...");
}

function rejectUnsafeQueryShapes(body) {
  if (/\brecursive\b/i.test(body)) {
    throw sqlError("WITH RECURSIVE is not allowed because a runaway recursive query can monopolize the daemon thread");
  }
  if (/\bcross\s+join\b/i.test(body)) {
    throw sqlError("CROSS JOIN is not allowed because cartesian products can monopolize the daemon thread");
  }
  rejectCartesianShapes(body);
}

function validateReadOnlySql(sql) {
  if (typeof sql !== "string" || !sql.trim()) throw sqlError("a non-empty SQL string is required");
  const masked = blankSqlStringsAndComments(sql);
  const semicolons = [];
  for (let i = 0; i < masked.length; i++) if (masked[i] === ";") semicolons.push(i);
  if (semicolons.length > 1 || (semicolons.length === 1 && masked.slice(semicolons[0] + 1).trim())) {
    throw sqlError("only one statement is allowed; remove additional semicolon-separated statements");
  }
  const body = masked.slice(0, semicolons[0] ?? masked.length).trim();
  const keyword = /^([a-z]+)/i.exec(body)?.[1]?.toLowerCase();
  if (!keyword) throw sqlError("the statement is empty");
  if (keyword === "pragma") {
    if (!/^pragma\s+table_info\s*\(\s*(?:"[^"]*"|'[^']*'|`[^`]*`|\[[^\]]*\]|[A-Za-z_][\w$]*)\s*\)$/i.test(body)) {
      throw sqlError("only PRAGMA table_info(<table>) is allowed");
    }
    return body;
  }
  if (!["select", "with", "explain"].includes(keyword)) {
    throw sqlError("only SELECT, WITH, EXPLAIN, or PRAGMA table_info queries are allowed");
  }
  const writes = /\b(?:insert|update|delete|drop|alter|attach|detach|create|vacuum|reindex|analyze|begin|commit|rollback|savepoint|release)\b|\breplace\s+into\b/i;
  if (writes.test(body)) throw sqlError("write or schema-changing SQL is not allowed");
  rejectUnsafeQueryShapes(body);
  return body;
}

function jsonSafe(value) {
  if (typeof value === "bigint") {
    const number = Number(value);
    return BigInt(number) === value ? number : String(value);
  }
  if (value instanceof Uint8Array) return { encoding: "base64", data: Buffer.from(value).toString("base64") };
  if (Array.isArray(value)) return value.map(jsonSafe);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, jsonSafe(item)]));
  }
  return value;
}

function clampPositiveInteger(value, fallback, maximum = 100_000) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(1, Math.min(maximum, Math.floor(number)));
}

function clampNonnegativeInteger(value, fallback, maximum = 100_000_000) {
  if (value === null) return null;
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(0, Math.min(maximum, Math.floor(number)));
}

function clampNonnegativeNumber(value, fallback, maximum = 100_000) {
  if (value === null) return null;
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(0, Math.min(maximum, number));
}

/**
 * Executes exactly one read-only SQL statement with hard row and JSON-byte
 * ceilings. The validator is deliberately conservative: SELECT/WITH/EXPLAIN
 * and `PRAGMA table_info(...)` pass; mutations, attaches, transactions and
 * multi-statement input fail before SQLite is ever asked to prepare them.
 */
function cleanSqlParams(params) {
  if (params === undefined) return [];
  if (!Array.isArray(params)) throw sqlError("params must be an array of SQLite bind values");
  if (params.length > 100) throw sqlError("at most 100 bind parameters are allowed");
  return params.map((value, index) => {
    if (value === null) return null;
    if (typeof value === "string") {
      if (Buffer.byteLength(value, "utf8") > 16 * 1024) throw sqlError(`bind parameter ${index + 1} exceeds 16 KB`);
      return value;
    }
    if (typeof value === "number") {
      if (!Number.isFinite(value)) throw sqlError(`bind parameter ${index + 1} must be finite`);
      return value;
    }
    if (typeof value === "boolean") return value ? 1 : 0;
    if (typeof value === "bigint") return value;
    throw sqlError(`bind parameter ${index + 1} must be null, a string, a finite number, or a boolean`);
  });
}

function sqlStringLiteral(value) {
  return `'${String(value ?? "").replaceAll("'", "''")}'`;
}

function validateScopedReadOnlySql(body) {
  if (/^pragma\b/i.test(body)) return;
  if (/\b(?:main|temp)\s*\./i.test(body)) {
    throw sqlError("schema-qualified table references are not allowed in persona-scoped SQL");
  }
  if (/\b(?:memories_fts|messages_fts)_(?:content|data|idx|docsize|config)\b/i.test(body)) {
    throw sqlError("FTS shadow tables are not allowed in persona-scoped SQL");
  }
  if (/\bmemories_fts\b/i.test(body) && (!/\bmemories\b/i.test(body) || !/\browid\b/i.test(body))) {
    throw sqlError("persona-scoped SQL querying memories_fts must join memories on rowid");
  }
  if (/\bmessages_fts\b/i.test(body) && (!/\bindexed_messages\b/i.test(body) || !/\browid\b/i.test(body))) {
    throw sqlError("persona-scoped SQL querying messages_fts must join indexed_messages on rowid");
  }
}

function messageExcludedSourceClauses({ table = "excluded_sources", personaPredicate = null } = {}) {
  const prefix = personaPredicate ? `${personaPredicate}\n          AND ` : "";
  return [
    `NOT EXISTS (
        SELECT 1 FROM ${table} es
        WHERE ${prefix}(es.source_message_id IS NOT NULL AND es.source_message_id = im.id)
      )`,
    `NOT EXISTS (
        SELECT 1 FROM ${table} es
        WHERE ${prefix}(es.text_hash IS NOT NULL AND im.text_hash IS NOT NULL AND es.text_hash = im.text_hash
            AND (es.source_session_id IS NULL OR es.source_session_id = im.session_id)
            AND (es.source_group_id IS NULL OR es.source_group_id = im.group_id))
      )`,
  ];
}

function createScopedSqlViews(db, scope) {
  const personaId = cleanOptionalText(scope?.personaId) || "default";
  const pidLit = sqlStringLiteral(personaId);
  let groupClause;
  if (Array.isArray(scope?.allowedGroupIds)) {
    const groups = [...new Set(scope.allowedGroupIds.map((id) => cleanOptionalText(id)).filter(Boolean))];
    groupClause = groups.length
      ? `(im.group_id IS NOT NULL AND im.group_id IN (${groups.map(sqlStringLiteral).join(", ")}) AND (im.recipient_persona_id IS NULL OR im.recipient_persona_id = ${pidLit} OR im.sender_persona_id = ${pidLit}))`
      : "0 = 1";
  } else {
    const marker = sqlStringLiteral(`|${personaId}|`);
    groupClause = `(im.group_id IS NOT NULL AND (im.sender_persona_id = ${pidLit} OR im.recipient_persona_id = ${pidLit} OR instr(COALESCE(im.visible_persona_ids, ''), ${marker}) > 0))`;
  }
  const excludedClauses = messageExcludedSourceClauses({
    table: "main.excluded_sources",
    personaPredicate: `(es.persona_id = 'global' OR es.persona_id = ${pidLit})`,
  }).join("\n      AND ");
  db.exec(`
    DROP VIEW IF EXISTS temp.indexed_messages;
    DROP VIEW IF EXISTS temp.excluded_sources;
    DROP VIEW IF EXISTS temp.indexed_sessions;
    DROP VIEW IF EXISTS temp.memories;
    CREATE TEMP VIEW memories AS
      SELECT rowid AS rowid, id, persona_id, scope, project, kind, title, content, tags, pinned,
             source_session_id, source_kind, source_message_id, source_group_id,
             supersedes_id, superseded_at, superseded_by, created_at, updated_at, archived_at
      FROM main.memories
      WHERE scope = 'global' OR persona_id = 'global' OR persona_id = ${pidLit};
    CREATE TEMP VIEW indexed_sessions AS
      SELECT rowid AS rowid, session_id, title, persona_id, agent_id, cwd, project, file_path,
             file_mtime, file_size, indexed_offset, indexed_lines, header_hash, updated_at
      FROM main.indexed_sessions
      WHERE persona_id = ${pidLit};
    CREATE TEMP VIEW excluded_sources AS
      SELECT rowid AS rowid, id, persona_id, memory_id, source_message_id, source_session_id,
             source_group_id, text_hash, created_at
      FROM main.excluded_sources
      WHERE persona_id = 'global' OR persona_id = ${pidLit};
    CREATE TEMP VIEW indexed_messages AS
      SELECT im.rowid AS rowid, im.id, im.session_id, im.group_id, im.role, im.sender,
             im.sender_persona_id, im.source_kind, im.recipient_persona_id, im.visible_persona_ids,
             im.text_hash, im.text, im.at
      FROM main.indexed_messages im
      LEFT JOIN main.indexed_sessions s ON s.session_id = im.session_id
      WHERE (
        (im.group_id IS NULL AND (s.persona_id = ${pidLit} OR im.sender_persona_id = ${pidLit} OR (im.sender_persona_id IS NULL AND im.sender = ${pidLit})))
        OR ${groupClause}
      )
      AND ${excludedClauses};
  `);
}

function dropScopedSqlViews(db) {
  try {
    db.exec(`
      DROP VIEW IF EXISTS temp.indexed_messages;
      DROP VIEW IF EXISTS temp.excluded_sources;
      DROP VIEW IF EXISTS temp.indexed_sessions;
      DROP VIEW IF EXISTS temp.memories;
    `);
  } catch {}
}

/**
 * Runs one controlled read-only query and materializes a plain JSON-safe result
 * with row and total-serialized-byte ceilings. The validator is deliberately
 * conservative: SELECT/WITH/EXPLAIN and `PRAGMA table_info(...)` pass;
 * mutations, attaches, transactions and multi-statement input fail before
 * SQLite is ever asked to prepare them. When `scope` is supplied, temporary
 * shadowing views enforce persona, group, and excluded-source isolation.
 */
export function queryMemorySql(db, sql, { maxRows = DEFAULT_SQL_ROWS, maxBytes = DEFAULT_SQL_BYTES, params, scope } = {}) {
  const body = validateReadOnlySql(sql);
  const useScope = Boolean(scope && typeof scope === "object" && cleanOptionalText(scope.personaId));
  if (useScope) validateScopedReadOnlySql(body);
  const rowLimit = clampPositiveInteger(maxRows, DEFAULT_SQL_ROWS, 10_000);
  const byteLimit = clampPositiveInteger(maxBytes, DEFAULT_SQL_BYTES, 1024 * 1024);
  const bindParams = cleanSqlParams(params);
  let statement;
  let iterator;
  const rows = [];
  let bytes = 2; // JSON array brackets.
  let truncated = false;
  const scopedViewsActive = useScope && !/^pragma\b/i.test(body);
  if (scopedViewsActive) createScopedSqlViews(db, scope);
  db.exec("PRAGMA query_only = ON");
  try {
    statement = db.prepare(sql);
    iterator = statement.iterate(...bindParams);
    while (true) {
      const next = iterator.next();
      if (next.done) break;
      if (rows.length >= rowLimit) {
        truncated = true;
        break;
      }
      const row = jsonSafe(next.value);
      const serialized = JSON.stringify(row);
      const added = Buffer.byteLength(serialized, "utf8") + (rows.length ? 1 : 0);
      if (bytes + added > byteLimit) {
        truncated = true;
        break;
      }
      rows.push(row);
      bytes += added;
    }
    if (truncated) {
      try {
        iterator.return?.();
      } catch {}
    }
  } finally {
    closeStatement(statement);
    try {
      db.exec("PRAGMA query_only = OFF");
    } catch {}
    if (scopedViewsActive) dropScopedSqlViews(db);
  }
  return { rows, rowCount: rows.length, bytes, truncated };
}

// ── Structured memories ─────────────────────────────────────────────────────

function cleanEnum(value, allowed, name) {
  const clean = String(value ?? "").trim();
  if (!allowed.has(clean)) throw new Error(`${name} must be one of: ${[...allowed].join(", ")}`);
  return clean;
}

function cleanRequiredText(value, name) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${name} is required`);
  return value.trim();
}

function cleanOptionalText(value) {
  if (value === undefined || value === null) return null;
  const clean = String(value).trim();
  return clean || null;
}

function cleanTags(value) {
  const parts = Array.isArray(value) ? value : typeof value === "string" ? value.split(/\s+/) : [];
  const out = [];
  const seen = new Set();
  for (const part of parts) {
    const clean = String(part ?? "").trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out.join(" ");
}

const WORKTREE_SEGMENT = /(^|[\\/])\.pipi-worktrees([\\/]|$)/;

function canonicalWorktreeBase(cwd) {
  if (typeof cwd !== "string" || !cwd) return undefined;
  const clean = cwd.replace(/[\\/]+$/, "");
  const match = WORKTREE_SEGMENT.exec(clean);
  if (!match) return undefined;
  const root = clean.slice(0, match.index);
  const rest = clean.slice(match.index + match[0].length).split(/[\\/]+/).filter(Boolean);
  if (!root || rest.length < 2) return undefined;
  const separator = match[2] || (clean.includes("\\") ? "\\" : "/");
  return `${root}${separator}${rest[0]}`;
}

function normalizeRawLocalPath(clean) {
  let normalized;
  try {
    normalized = path.isAbsolute(clean) ? path.normalize(clean) : path.resolve(clean);
  } catch {
    normalized = clean;
  }
  if (normalized.length > 1) normalized = normalized.replace(/[\/]+$/, "") || normalized;
  return normalized || null;
}

/** Normalizes project memory keys as local paths: empty values become null,
 * relative keys resolve against the process cwd, pipi task worktrees fold back
 * to their primary repository, and trailing separators never split one project
 * into two memory buckets. */
export function normalizeProjectKey(value) {
  const clean = cleanOptionalText(value);
  if (!clean) return null;
  const mapped = canonicalWorktreeBase(clean) ?? clean;
  return normalizeRawLocalPath(mapped);
}

function projectLookupValues(project) {
  const raw = cleanOptionalText(project);
  if (!raw) return [];
  const rawNormalized = normalizeRawLocalPath(raw);
  const canonical = normalizeProjectKey(raw);
  return [...new Set([raw, rawNormalized, canonical].filter(Boolean))];
}

function sameProjectKey(left, right) {
  return normalizeProjectKey(left) === normalizeProjectKey(right);
}

function inputValue(input, existing, camel, snake, fallback) {
  if (hasOwn(input, camel)) return input[camel];
  if (hasOwn(input, snake)) return input[snake];
  if (existing) return existing[snake];
  return fallback;
}

function memoryById(db, id) {
  return plain(prepareCached(db, "memoryById", "SELECT rowid, * FROM memories WHERE id = ?").get(id));
}

/** Reads one memory row by id without mutating anything. */
export function getMemoryById(db, id) {
  const clean = cleanOptionalText(id);
  if (!clean) return undefined;
  const row = memoryById(db, clean);
  if (!row) return undefined;
  delete row.rowid;
  return row;
}

function preparedMemory(db, input = {}, fallbackRow = undefined) {
  const idInput = typeof input.id === "string" && input.id.trim() ? input.id.trim() : undefined;
  const id = idInput || `mem_${crypto.randomBytes(MEMORY_ID_BYTES).toString("hex")}`;
  const existing = idInput ? memoryById(db, id) : undefined;
  const base = existing ?? fallbackRow;
  const scope = cleanEnum(inputValue(input, base, "scope", "scope", "persona"), MEMORY_SCOPES, "scope");
  const kind = cleanEnum(inputValue(input, base, "kind", "kind", "fact"), MEMORY_KINDS, "kind");
  const personaFallback = scope === "global" ? "global" : "default";
  const personaId = cleanOptionalText(inputValue(input, base, "personaId", "persona_id", personaFallback)) || personaFallback;
  const title = cleanRequiredText(inputValue(input, base, "title", "title", undefined), "memory title");
  const content = cleanRequiredText(inputValue(input, base, "content", "content", undefined), "memory content");
  const project = normalizeProjectKey(inputValue(input, base, "project", "project", null));
  const sourceSessionId = cleanOptionalText(inputValue(input, existing, "sourceSessionId", "source_session_id", null));
  const sourceKind = cleanEnum(inputValue(input, existing, "sourceKind", "source_kind", "user"), MEMORY_SOURCE_KINDS, "sourceKind");
  const sourceMessageId = cleanOptionalText(inputValue(input, existing, "sourceMessageId", "source_message_id", null));
  const sourceGroupId = cleanOptionalText(inputValue(input, existing, "sourceGroupId", "source_group_id", null));
  const supersedesId = cleanOptionalText(inputValue(input, existing, "supersedesId", "supersedes_id", null));
  const tags = cleanTags(inputValue(input, existing, "tags", "tags", ""));
  const pinnedRaw = inputValue(input, base, "pinned", "pinned", 0);
  const pinned = pinnedRaw === true || Number(pinnedRaw) === 1 ? 1 : 0;
  return {
    idInput,
    id,
    existing,
    fields: {
      personaId,
      scope,
      project,
      kind,
      title,
      content,
      tags,
      pinned,
      sourceSessionId,
      sourceKind,
      sourceMessageId,
      sourceGroupId,
      supersedesId,
    },
  };
}

function memoryFactChanged(existing, fields) {
  if (!existing) return true;
  return (
    fields.title !== existing.title ||
    fields.content !== existing.content ||
    fields.kind !== existing.kind ||
    fields.scope !== existing.scope ||
    !sameProjectKey(fields.project, existing.project) ||
    fields.tags !== (existing.tags ?? "") ||
    fields.sourceKind !== (existing.source_kind ?? "user") ||
    (fields.sourceSessionId ?? null) !== (existing.source_session_id ?? null) ||
    (fields.sourceMessageId ?? null) !== (existing.source_message_id ?? null) ||
    (fields.sourceGroupId ?? null) !== (existing.source_group_id ?? null) ||
    (fields.supersedesId ?? null) !== (existing.supersedes_id ?? null)
  );
}

function writePreparedMemory(db, prepared, { now = nowMs() } = {}) {
  const { id, existing, fields } = prepared;
  if (existing) {
    const factChanged = memoryFactChanged(existing, fields);
    const nextUpdatedAt = factChanged ? now : Number(existing.updated_at);
    prepareCached(
      db,
      "updateMemory",
      `UPDATE memories
       SET persona_id = ?, scope = ?, project = ?, kind = ?, title = ?, content = ?, tags = ?, pinned = ?,
           source_session_id = ?, source_kind = ?, source_message_id = ?, source_group_id = ?, supersedes_id = ?,
           updated_at = ?, archived_at = NULL
       WHERE id = ?`,
    ).run(
      fields.personaId,
      fields.scope,
      fields.project,
      fields.kind,
      fields.title,
      fields.content,
      fields.tags,
      fields.pinned,
      fields.sourceSessionId,
      fields.sourceKind,
      fields.sourceMessageId,
      fields.sourceGroupId,
      fields.supersedesId,
      nextUpdatedAt,
      id,
    );
    if (existing.archived_at !== null) {
      prepareCached(db, "deleteExcludedSourcesForMemory", "DELETE FROM excluded_sources WHERE memory_id = ?").run(id);
    }
  } else {
    prepareCached(
      db,
      "insertMemory",
      `INSERT INTO memories
       (id, persona_id, scope, project, kind, title, content, tags, pinned, source_session_id, source_kind, source_message_id, source_group_id, supersedes_id, superseded_at, superseded_by, created_at, updated_at, archived_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, NULL)`,
    ).run(
      id,
      fields.personaId,
      fields.scope,
      fields.project,
      fields.kind,
      fields.title,
      fields.content,
      fields.tags,
      fields.pinned,
      fields.sourceSessionId,
      fields.sourceKind,
      fields.sourceMessageId,
      fields.sourceGroupId,
      fields.supersedesId,
      now,
      now,
    );
  }
  const row = memoryById(db, id);
  delete row.rowid;
  return row;
}

/**
 * Conservative canonicalization for exact duplicate detection and source-text
 * fingerprinting. Collapses whitespace and folds standalone Titlecase prose
 * words while keeping code identifiers, camelCase/ALL_CAPS tokens, file paths,
 * numbers, punctuation, and negation words completely intact.
 */
export function normalizeConservativeText(text) {
  const collapsed = String(text ?? "").normalize("NFC").replace(/\r\n?/g, "\n").replace(/\s+/g, " ").trim();
  if (!collapsed) return "";
  return collapsed
    .split(" ")
    .map((token) => (/^[A-Z][a-z]+[,;!?]?$/.test(token) ? token.toLowerCase() : token))
    .join(" ");
}

function messageTextHash(text) {
  const canonical = normalizeConservativeText(text);
  return canonical ? sha256(canonical) : null;
}

/** Shared conservative dedupe predicate used by both `rememberMemory` and `compactMemories`. */
export function isConservativeDuplicate(left, right) {
  if (!left || !right) return false;
  const leftPersona = String(left.persona_id ?? left.personaId ?? "");
  const rightPersona = String(right.persona_id ?? right.personaId ?? "");
  if (leftPersona !== rightPersona) return false;
  if (String(left.scope ?? "") !== String(right.scope ?? "")) return false;
  if (!sameProjectKey(left.project, right.project)) return false;
  if (String(left.kind ?? "") !== String(right.kind ?? "")) return false;
  const leftTitle = normalizeConservativeText(left.title);
  const rightTitle = normalizeConservativeText(right.title);
  if (!leftTitle || leftTitle !== rightTitle) return false;
  const leftContent = normalizeConservativeText(left.content);
  const rightContent = normalizeConservativeText(right.content);
  return Boolean(leftContent) && leftContent === rightContent;
}

function similarityUnits(text) {
  const units = new Set();
  const source = String(text ?? "").slice(0, 8192);
  for (const match of source.matchAll(/[\p{L}\p{N}_]+/gu)) {
    for (const part of splitMixedToken(match[0])) {
      const lower = part.text.toLowerCase();
      if (!part.cjk) {
        units.add(`w:${lower}`);
        continue;
      }
      const chars = [...lower];
      if (chars.length <= 2) {
        units.add(`c:${lower}`);
        continue;
      }
      for (let index = 0; index < chars.length - 1; index++) units.add(`c:${chars[index]}${chars[index + 1]}`);
    }
  }
  return units;
}

function jaccardSimilarity(left, right) {
  if (!left.size || !right.size) return 0;
  let intersection = 0;
  for (const item of left) if (right.has(item)) intersection++;
  return intersection / (left.size + right.size - intersection);
}

function memorySimilarity(row, fields) {
  const titleScore = jaccardSimilarity(similarityUnits(row.title), similarityUnits(fields.title));
  const rowBody = `${row.content ?? ""}\n${row.tags ?? ""}`;
  const inputBody = `${fields.content ?? ""}\n${fields.tags ?? ""}`;
  const bodyScore = jaccardSimilarity(similarityUnits(rowBody), similarityUnits(inputBody));
  const combinedScore = jaccardSimilarity(similarityUnits(`${row.title ?? ""}\n${rowBody}`), similarityUnits(`${fields.title ?? ""}\n${inputBody}`));
  return Math.max(titleScore, bodyScore, combinedScore);
}

function mergeTagStrings(existing, incoming) {
  return cleanTags(`${existing ?? ""} ${incoming ?? ""}`);
}

function activeMemoriesForDedupe(db, fields) {
  const rows = prepareCached(
    db,
    "activeMemoriesForDedupe",
    `SELECT rowid, * FROM memories
     WHERE persona_id = ? AND scope = ? AND archived_at IS NULL AND superseded_at IS NULL
     ORDER BY updated_at DESC
     LIMIT 500`,
  )
    .all(fields.personaId, fields.scope)
    .map(plain);
  return rows.filter((row) => sameProjectKey(row.project, fields.project));
}

function findDuplicateMemory(db, fields) {
  let duplicate;
  const possibleRelated = [];
  const inputTitle = normalizeConservativeText(fields.title);
  for (const row of activeMemoriesForDedupe(db, fields)) {
    if (isConservativeDuplicate(row, fields)) {
      if (!duplicate) duplicate = row;
      continue;
    }
    const sameTitle = Boolean(inputTitle) && normalizeConservativeText(row.title) === inputTitle;
    const score = memorySimilarity(row, fields);
    if (sameTitle || score >= 0.55) {
      possibleRelated.push({
        id: row.id,
        title: row.title,
        kind: row.kind,
        score: Math.round((sameTitle ? Math.max(score, 0.75) : score) * 1000) / 1000,
        reason: sameTitle ? "same_title" : "similar",
      });
    }
  }
  possibleRelated.sort((a, b) => (a.reason === "same_title" ? 0 : 1) - (b.reason === "same_title" ? 0 : 1) || b.score - a.score);
  return { duplicate, possibleRelated: possibleRelated.slice(0, 5) };
}

/** Backwards-compatible row-shaped write result. The non-enumerable `memory`
 * property gives callers the explicit v2 envelope without duplicating the row
 * in JSON or breaking existing callers that read `result.id` directly. */
function memoryWriteResult(row, meta = {}) {
  const result = { ...row, ...meta };
  Object.defineProperty(result, "memory", { value: { ...row }, enumerable: false, configurable: true, writable: true });
  return result;
}

/**
 * Creates a memory, explicitly supersedes an older version, or updates the row
 * with `input.id` when it already exists. Omitted fields are preserved on
 * update; pass `null` for `project` or `sourceSessionId` to clear them.
 * Management operations (pin toggles and archive restores without substantive
 * fact edits) preserve the existing `updated_at` timestamp.
 *
 * Without an explicit id or `supersedesId`, active rows in the same
 * `(persona_id, scope, project, kind)` bucket receive a conservative duplicate
 * check: only exact conservatively-normalized title + content matches merge in
 * place. Same-title rows with different conditions/content are never merged,
 * never inherit `pinned`, and are returned as `possibleRelated` hints.
 */
export function rememberMemory(db, input = {}) {
  const explicitSupersedes = cleanOptionalText(input.supersedesId ?? input.supersedes_id);
  if (explicitSupersedes) {
    const idInput = typeof input.id === "string" && input.id.trim() ? input.id.trim() : undefined;
    if (idInput && idInput === explicitSupersedes) throw new Error("a memory cannot supersede itself");
    return transact(db, () => {
      const target = memoryById(db, explicitSupersedes);
      if (!target) throw new Error(`supersedesId "${explicitSupersedes}" not found`);
      if (target.superseded_by) {
        throw new Error(`memory "${explicitSupersedes}" was already superseded by "${target.superseded_by}"`);
      }
      const prepared = preparedMemory(db, { ...input, supersedesId: explicitSupersedes }, target);
      if (prepared.existing) throw new Error(`cannot overwrite existing memory "${prepared.id}" while superseding "${explicitSupersedes}"`);
      const stamp = nowMs();
      const row = writePreparedMemory(db, prepared, { now: stamp });
      prepareCached(
        db,
        "markMemorySuperseded",
        `UPDATE memories
         SET archived_at = COALESCE(archived_at, ?), superseded_at = ?, superseded_by = ?
         WHERE id = ?`,
      ).run(stamp, stamp, row.id, target.id);
      return memoryWriteResult(row, { supersededId: target.id });
    });
  }

  const prepared = preparedMemory(db, input);
  if (!prepared.idInput && !prepared.existing && input.dedupe !== false) {
    const { duplicate, possibleRelated } = findDuplicateMemory(db, prepared.fields);
    if (duplicate) {
      const merged = preparedMemory(db, {
        ...input,
        id: duplicate.id,
        title: duplicate.title,
        content: duplicate.content,
        kind: duplicate.kind,
        scope: duplicate.scope,
        project: duplicate.project,
        sourceKind: duplicate.source_kind,
        sourceSessionId: duplicate.source_session_id ?? prepared.fields.sourceSessionId,
        sourceMessageId: duplicate.source_message_id ?? prepared.fields.sourceMessageId,
        sourceGroupId: duplicate.source_group_id ?? prepared.fields.sourceGroupId,
        tags: mergeTagStrings(duplicate.tags, prepared.fields.tags),
        pinned: duplicate.pinned === 1 || prepared.fields.pinned === 1 ? 1 : 0,
      });
      const row = writePreparedMemory(db, merged);
      return memoryWriteResult(row, { deduped: true, replacedId: duplicate.id });
    }
    const row = writePreparedMemory(db, prepared);
    return memoryWriteResult(row, possibleRelated.length ? { possibleRelated, similar: possibleRelated } : {});
  }
  return memoryWriteResult(writePreparedMemory(db, prepared));
}

/** Walks the explicit supersession chain containing `id`, ordered oldest to newest. */
export function getMemoryHistory(db, id) {
  const clean = cleanRequiredText(typeof id === "string" ? id : "", "memory id");
  const anchor = memoryById(db, clean);
  if (!anchor) return { id: clean, found: false, versions: [] };
  const visited = new Set();
  let cursor = anchor;
  while (cursor?.supersedes_id && !visited.has(cursor.supersedes_id)) {
    visited.add(cursor.id);
    const prev = memoryById(db, cursor.supersedes_id);
    if (!prev) break;
    cursor = prev;
  }
  const versions = [];
  visited.clear();
  while (cursor && !visited.has(cursor.id)) {
    visited.add(cursor.id);
    const copy = { ...cursor };
    delete copy.rowid;
    versions.push(copy);
    if (!cursor.superseded_by) break;
    cursor = memoryById(db, cursor.superseded_by);
  }
  return { id: clean, found: true, currentId: versions[versions.length - 1]?.id ?? clean, versions };
}

/**
 * Soft-archives exact conservative duplicates among active, non-superseded
 * memories without ever touching pinned rows or hard-deleting anything. Uses
 * the exact same `isConservativeDuplicate` rule as `rememberMemory`, so
 * same-title entries with distinct conditions or content are never merged or
 * archived. Preserves `updated_at` on archived rows.
 */
export function compactMemories(db, { personaId, scope, project } = {}) {
  const pid = cleanOptionalText(personaId);
  const scopeFilter = optionalMemoryEnum(scope, MEMORY_SCOPES, "scope");
  const projectFilter = project === undefined || project === null ? undefined : normalizeProjectKey(project);
  const where = ["archived_at IS NULL", "superseded_at IS NULL"];
  const params = [];
  if (pid) {
    where.push("persona_id = ?");
    params.push(pid);
  }
  if (scopeFilter) {
    where.push("scope = ?");
    params.push(scopeFilter);
  }
  const rows = prepareCached(
    db,
    `SELECT rowid, * FROM memories
     WHERE ${where.join(" AND ")}
     ORDER BY updated_at DESC, rowid DESC`,
  )
    .all(...params)
    .map(plain)
    .filter((row) => projectFilter === undefined || sameProjectKey(row.project, projectFilter));

  const buckets = new Map();
  for (const row of rows) {
    const key = `${row.persona_id}\0${row.scope}\0${normalizeProjectKey(row.project) ?? ""}\0${row.kind}`;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(row);
  }

  const archiveIds = [];
  let keptCount = 0;
  for (const bucket of buckets.values()) {
    const clusters = [];
    for (const row of bucket) {
      let cluster = clusters.find((candidate) => candidate.rows.some((existing) => isConservativeDuplicate(existing, row)));
      if (!cluster) {
        cluster = { rows: [] };
        clusters.push(cluster);
      }
      cluster.rows.push(row);
    }
    for (const cluster of clusters) {
      if (cluster.rows.length < 2) continue;
      const pinnedRows = cluster.rows.filter((row) => Number(row.pinned) === 1);
      const keepers = pinnedRows.length
        ? pinnedRows
        : [[...cluster.rows].sort((a, b) =>
            (Number(b.updated_at) || 0) - (Number(a.updated_at) || 0) ||
            String(b.content ?? "").length - String(a.content ?? "").length ||
            (Number(b.rowid) || 0) - (Number(a.rowid) || 0)
          )[0]];
      const keeperIds = new Set(keepers.map((row) => row.id));
      keptCount += keepers.length;
      for (const row of cluster.rows) if (!keeperIds.has(row.id) && Number(row.pinned) !== 1) archiveIds.push(row.id);
    }
  }

  if (archiveIds.length) {
    const stamp = nowMs();
    transact(db, () => {
      const archive = db.prepare("UPDATE memories SET archived_at = ? WHERE id = ? AND pinned = 0 AND archived_at IS NULL");
      try {
        for (const id of archiveIds) archive.run(stamp, id);
      } finally {
        closeStatement(archive);
      }
    });
  }
  return { archivedCount: archiveIds.length, archivedIds: archiveIds, keptCount };
}

function groupMessageIndexedId(groupId, rawMessageId) {
  const gid = cleanOptionalText(groupId);
  const key = cleanOptionalText(rawMessageId);
  if (!gid || !key) return null;
  if (key.startsWith("g_") && key.length === 26) return key;
  return `g_${sha256(`${gid}\0${key}`).slice(0, 24)}`;
}

function insertExcludedSourceRow(db, { personaId, memoryId = null, sourceMessageId = null, sourceSessionId = null, sourceGroupId = null, textHash = null, createdAt = nowMs() }) {
  const pid = cleanOptionalText(personaId) || "default";
  const msgId = cleanOptionalText(sourceMessageId);
  const sid = cleanOptionalText(sourceSessionId);
  const gid = cleanOptionalText(sourceGroupId);
  const hash = cleanOptionalText(textHash);
  if (!msgId && !hash) return false;
  const id = `ex_${sha256(`${pid}\0${memoryId ?? ""}\0${msgId ?? ""}\0${sid ?? ""}\0${gid ?? ""}\0${hash ?? ""}`).slice(0, 24)}`;
  prepareCached(
    db,
    "insertExcludedSource",
    `INSERT OR IGNORE INTO excluded_sources
     (id, persona_id, memory_id, source_message_id, source_session_id, source_group_id, text_hash, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, pid, cleanOptionalText(memoryId), msgId, sid, gid, hash, createdAt);
  return true;
}

/** Explicitly excludes a message/source from automatic recall and default search, surviving index rebuilds. */
export function excludeMemorySource(db, { personaId = "default", memoryId = null, sourceMessageId = null, sourceSessionId = null, sourceGroupId = null, text = null } = {}) {
  const pid = cleanOptionalText(personaId) || "default";
  const stamp = nowMs();
  let count = 0;
  transact(db, () => {
    const resolvedMsgId = sourceGroupId && sourceMessageId
      ? groupMessageIndexedId(sourceGroupId, sourceMessageId)
      : cleanOptionalText(sourceMessageId);
    let resolvedHash = text ? messageTextHash(text) : null;
    let resolvedSessionId = cleanOptionalText(sourceSessionId);
    let resolvedGroupId = cleanOptionalText(sourceGroupId);
    if (resolvedMsgId) {
      const msg = plain(prepareCached(db, "indexedMessageForExclude", "SELECT id, session_id, group_id, text, text_hash FROM indexed_messages WHERE id = ?").get(resolvedMsgId));
      if (msg) {
        resolvedHash = resolvedHash || msg.text_hash || messageTextHash(msg.text);
        resolvedSessionId = resolvedSessionId || msg.session_id;
        resolvedGroupId = resolvedGroupId || msg.group_id;
      }
      if (insertExcludedSourceRow(db, { personaId: pid, memoryId, sourceMessageId: resolvedMsgId, sourceSessionId: resolvedSessionId, sourceGroupId: resolvedGroupId, textHash: null, createdAt: stamp })) {
        count++;
      }
    }
    if (resolvedHash) {
      if (insertExcludedSourceRow(db, { personaId: pid, memoryId, sourceMessageId: null, sourceSessionId: resolvedSessionId, sourceGroupId: resolvedGroupId, textHash: resolvedHash, createdAt: stamp })) {
        count++;
      }
    }
  });
  return { excludedCount: count };
}

function textMatchesForgottenMemory(messageText, memoryContent) {
  const msgNorm = normalizeConservativeText(messageText);
  const memNorm = normalizeConservativeText(memoryContent);
  if (!msgNorm || !memNorm) return false;
  if (msgNorm === memNorm) return true;
  const shortest = Math.min(msgNorm.length, memNorm.length);
  if (shortest >= 10 && (msgNorm.includes(memNorm) || memNorm.includes(msgNorm))) return true;
  if (shortest >= 10 && jaccardSimilarity(similarityUnits(msgNorm), similarityUnits(memNorm)) >= 0.72) return true;
  return false;
}

function recordForgottenMemoryExclusions(db, existing, options = {}, stamp = nowMs()) {
  let excludedCount = 0;
  const pid = cleanOptionalText(existing.persona_id) || "default";
  const gid = cleanOptionalText(options.sourceGroupId ?? options.source_group_id ?? existing.source_group_id);
  const sid = cleanOptionalText(options.sourceSessionId ?? options.source_session_id ?? existing.source_session_id);
  const rawMsgId = cleanOptionalText(options.sourceMessageId ?? options.source_message_id ?? existing.source_message_id);
  const msgIds = new Set();
  if (rawMsgId) {
    msgIds.add(rawMsgId);
    const groupIdxId = gid ? groupMessageIndexedId(gid, rawMsgId) : null;
    if (groupIdxId) msgIds.add(groupIdxId);
  }
  const addMatchRow = (row) => {
    const hash = row.text_hash || messageTextHash(row.text);
    if (insertExcludedSourceRow(db, { personaId: pid, memoryId: existing.id, sourceMessageId: row.id, sourceSessionId: row.session_id, sourceGroupId: row.group_id, textHash: null, createdAt: stamp })) {
      excludedCount++;
    }
    if (hash && insertExcludedSourceRow(db, { personaId: pid, memoryId: existing.id, sourceMessageId: null, sourceSessionId: null, sourceGroupId: null, textHash: hash, createdAt: stamp })) {
      excludedCount++;
    }
  };
  for (const msgId of msgIds) {
    const row = plain(prepareCached(db, "indexedMessageForExclude", "SELECT id, session_id, group_id, text, text_hash FROM indexed_messages WHERE id = ?").get(msgId));
    if (row) {
      addMatchRow(row);
    } else if (insertExcludedSourceRow(db, { personaId: pid, memoryId: existing.id, sourceMessageId: msgId, sourceSessionId: sid, sourceGroupId: gid, textHash: null, createdAt: stamp })) {
      excludedCount++;
    }
  }
  if (!msgIds.size) {
    const byId = new Map();
    const collect = (rows) => {
      for (const row of rows) if (row?.id && !byId.has(row.id)) byId.set(row.id, row);
    };
    if (gid) {
      collect(
        prepareCached(
          db,
          "excludeCandidatesByGroup",
          "SELECT id, session_id, group_id, text, text_hash FROM indexed_messages WHERE group_id = ? ORDER BY at DESC LIMIT 400",
        ).all(gid).map(plain),
      );
    }
    if (sid) {
      collect(
        prepareCached(
          db,
          "excludeCandidatesBySession",
          "SELECT id, session_id, group_id, text, text_hash FROM indexed_messages WHERE session_id = ? ORDER BY at DESC LIMIT 400",
        ).all(sid).map(plain),
      );
    }
    const marker = `|${pid}|`;
    collect(
      prepareCached(
        db,
        "excludeCandidatesByPersona",
        `SELECT im.id, im.session_id, im.group_id, im.text, im.text_hash
         FROM indexed_messages im
         LEFT JOIN indexed_sessions s ON s.session_id = im.session_id
         WHERE (im.group_id IS NULL AND (s.persona_id = ? OR im.sender_persona_id = ?))
            OR (im.group_id IS NOT NULL AND (im.sender_persona_id = ? OR im.recipient_persona_id = ? OR instr(COALESCE(im.visible_persona_ids, ''), ?) > 0))
         ORDER BY im.at DESC
         LIMIT 400`,
      ).all(pid, pid, pid, pid, marker).map(plain),
    );
    for (const candidate of byId.values()) {
      if (textMatchesForgottenMemory(candidate.text, existing.content)) addMatchRow(candidate);
    }
    const contentNorm = normalizeConservativeText(existing.content);
    if (contentNorm.length >= 10) {
      const contentHash = sha256(contentNorm);
      if (insertExcludedSourceRow(db, { personaId: pid, memoryId: existing.id, sourceMessageId: null, sourceSessionId: null, sourceGroupId: null, textHash: contentHash, createdAt: stamp })) {
        excludedCount++;
      }
    }
  }
  return excludedCount;
}

/**
 * Soft-archives a memory by default, or hard-deletes it with `{ hard: true }`.
 * Unless `excludeSource: false`, linked source messages are recorded in
 * `excluded_sources` so automatic recall and default search stay closed even
 * after transcript/group re-indexing; restoring a soft-archived memory lifts
 * its source exclusions cleanly. Preserves `updated_at` on soft archive.
 */
export function forgetMemory(db, id, { hard = false, excludeSource = true, sourceMessageId, sourceSessionId, sourceGroupId } = {}) {
  const clean = cleanRequiredText(typeof id === "string" ? id : "", "memory id");
  const existing = memoryById(db, clean);
  if (!existing) return { id: clean, hard: Boolean(hard), forgotten: false, excludedSources: 0 };
  const stamp = nowMs();
  let excludedSources = 0;
  transact(db, () => {
    if (excludeSource !== false) {
      excludedSources = recordForgottenMemoryExclusions(db, existing, { sourceMessageId, sourceSessionId, sourceGroupId }, stamp);
    }
    if (hard) {
      prepareCached(db, "deleteMemory", "DELETE FROM memories WHERE id = ?").run(clean);
    } else if (!existing.archived_at) {
      prepareCached(db, "archiveMemory", "UPDATE memories SET archived_at = ? WHERE id = ?").run(stamp, clean);
    }
  });
  if (hard) {
    return { id: clean, hard: true, forgotten: true, excludedSources, personaId: existing.persona_id };
  }
  return {
    id: clean,
    hard: false,
    forgotten: true,
    excludedSources,
    archivedAt: memoryById(db, clean)?.archived_at ?? undefined,
    personaId: existing.persona_id,
  };
}

function optionalMemoryEnum(value, allowed, name) {
  if (value === undefined || value === null || !String(value).trim()) return undefined;
  return cleanEnum(value, allowed, name);
}

function memoryListVisibility(personaId, allPersonas = false) {
  if (allPersonas) return { sql: "1 = 1", params: [] };
  const pid = cleanOptionalText(personaId) || "default";
  return {
    sql: "(m.scope = 'global' OR m.persona_id = 'global' OR m.persona_id = ?)",
    params: [pid],
  };
}

/**
 * Lists structured memories visible to one Super Agent — or across every Super
 * Agent when the desktop control plane asks with `allPersonas: true` — plus
 * aggregate counts. Visibility for a single persona matches search and pinned
 * injection exactly: global rows, rows written by the shared global persona,
 * and rows owned by this persona. `total` honors the caller's filters; `stats`
 * deliberately describe the visible memory range as a whole, while the index
 * counters always show the database-wide indexing footprint.
 */
export function listMemories(db, {
  personaId = "default",
  allPersonas = false,
  query,
  kind,
  scope,
  project,
  projectOnly = false,
  includeGlobal,
  pinnedOnly = false,
  includeArchived = false,
  includeSuperseded = false,
  supersedesId,
  limit = 100,
  offset = 0,
} = {}) {
  const rowLimit = limit === undefined || limit === null ? 100 : clampPositiveInteger(limit, 100, 500);
  const rowOffset = offset === undefined || offset === null ? 0 : clampNonnegativeInteger(offset, 0, 100_000_000);
  const kindFilter = optionalMemoryEnum(kind, MEMORY_KINDS, "kind");
  const scopeFilter = optionalMemoryEnum(scope, MEMORY_SCOPES, "scope");
  const visibility = memoryListVisibility(personaId, allPersonas === true);
  const where = [visibility.sql];
  const params = [...visibility.params];
  if (scopeFilter) {
    where.push("m.scope = ?");
    params.push(scopeFilter);
  }
  if (kindFilter) {
    where.push("m.kind = ?");
    params.push(kindFilter);
  }
  const projectValues = projectLookupValues(project);
  if (projectValues.length) {
    const strictProject = projectOnly === true || includeGlobal === false;
    const placeholders = projectValues.map(() => "?").join(", ");
    if (strictProject) {
      where.push(`m.project IN (${placeholders})`);
      params.push(...projectValues);
    } else {
      where.push(`(m.project IN (${placeholders}) OR (m.scope = 'global' AND m.project IS NULL) OR (m.persona_id = 'global' AND m.project IS NULL))`);
      params.push(...projectValues);
    }
  }
  const supersedesFilter = cleanOptionalText(supersedesId);
  if (supersedesFilter) {
    where.push("(m.id = ? OR m.supersedes_id = ? OR m.superseded_by = ?)");
    params.push(supersedesFilter, supersedesFilter, supersedesFilter);
  } else if (!includeArchived && !includeSuperseded) {
    where.push("m.archived_at IS NULL AND m.superseded_at IS NULL");
  } else if (!includeArchived && includeSuperseded) {
    where.push("(m.archived_at IS NULL OR m.superseded_at IS NOT NULL)");
  }
  if (pinnedOnly) where.push("m.pinned = 1");
  const terms = queryTerms(query);
  if (terms.length) {
    const queryParams = [];
    where.push(`(${likeCondition(["m.title", "m.content", "m.tags"], terms, "and", queryParams)})`);
    params.push(...queryParams);
  }
  const whereSql = where.join(" AND ");
  const rows = prepareCached(
    db,
    `SELECT m.* FROM memories m
     WHERE ${whereSql}
     ORDER BY m.pinned DESC, m.updated_at DESC, m.rowid DESC
     LIMIT ? OFFSET ?`,
  )
    .all(...params, rowLimit, rowOffset)
    .map(plain);
  const total = Number(
    prepareCached(db, `SELECT COUNT(*) AS count FROM memories m WHERE ${whereSql}`).get(...params)?.count,
  ) || 0;

  const statsRow = prepareCached(
    db,
    `SELECT
       COALESCE(SUM(CASE WHEN m.archived_at IS NULL AND m.superseded_at IS NULL THEN 1 ELSE 0 END), 0) AS activeMemories,
       COALESCE(SUM(CASE WHEN m.pinned = 1 AND m.archived_at IS NULL AND m.superseded_at IS NULL THEN 1 ELSE 0 END), 0) AS pinnedMemories,
       COALESCE(SUM(CASE WHEN m.archived_at IS NOT NULL OR m.superseded_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS archivedMemories
     FROM memories m
     WHERE ${visibility.sql}`,
  ).get(...visibility.params);
  const indexedSessions = Number(prepareCached(db, "countIndexedSessionsForMemoryList", "SELECT COUNT(*) AS count FROM indexed_sessions").get()?.count) || 0;
  const indexedMessages = Number(prepareCached(db, "countIndexedMessagesForMemoryList", "SELECT COUNT(*) AS count FROM indexed_messages").get()?.count) || 0;
  const pinnedInjection = allPersonas === true ? { bytes: 0 } : listPinnedMemories(db, personaId, { maxBytes: DEFAULT_PINNED_BYTES });
  return {
    memories: rows,
    total,
    stats: {
      activeMemories: Number(statsRow?.activeMemories) || 0,
      pinnedMemories: Number(statsRow?.pinnedMemories) || 0,
      archivedMemories: Number(statsRow?.archivedMemories) || 0,
      pinnedBytes: pinnedInjection.bytes,
      pinnedBudgetBytes: DEFAULT_PINNED_BYTES,
      indexedSessions,
      indexedMessages,
    },
  };
}

/**
 * The compact pinned-memory set a fresh persona opening may inject. Project
 * memories explicitly pinned by this persona are eligible even when the opening
 * has no single project filter; when `options.project` is supplied, raw,
 * normalized, and worktree-collapsed path spellings all match. Pass
 * `projectOnly: true` to restrict strictly to that project's pins. Rows owned
 * by other personas and superseded rows stay closed.
 */
export function listPinnedMemories(db, personaId, { maxBytes = DEFAULT_PINNED_BYTES, limit = DEFAULT_PINNED_LIMIT, project, projectOnly = false } = {}) {
  const pid = cleanOptionalText(personaId) || "default";
  const rowLimit = clampPositiveInteger(limit, DEFAULT_PINNED_LIMIT, 500);
  const byteLimit = clampPositiveInteger(maxBytes, DEFAULT_PINNED_BYTES, 1024 * 1024);
  const projectValues = projectLookupValues(project);
  let pinnedSql;
  let params;
  if (projectOnly === true && projectValues.length) {
    const placeholders = projectValues.map(() => "?").join(", ");
    pinnedSql = `SELECT * FROM memories
       WHERE pinned = 1 AND archived_at IS NULL AND superseded_at IS NULL
         AND scope = 'project' AND (persona_id = 'global' OR persona_id = ?) AND project IN (${placeholders})
       ORDER BY updated_at DESC
       LIMIT ?`;
    params = [pid, ...projectValues];
  } else {
    params = [pid, pid];
    let projectSql = "";
    if (projectValues.length) {
      projectSql = `AND project IN (${projectValues.map(() => "?").join(", ")})`;
      params.push(...projectValues);
    }
    pinnedSql = `SELECT * FROM memories
       WHERE pinned = 1 AND archived_at IS NULL AND superseded_at IS NULL
         AND (
           scope = 'global'
           OR (scope = 'persona' AND (persona_id = 'global' OR persona_id = ?))
           OR (scope = 'project' AND (persona_id = 'global' OR persona_id = ?) ${projectSql})
         )
       ORDER BY updated_at DESC
       LIMIT ?`;
  }
  const rows = prepareCached(db, pinnedSql)
    .all(...params, rowLimit + 1)
    .map(plain);
  const memories = [];
  const lines = [];
  let bytes = 0;
  let truncated = false;
  for (const row of rows) {
    if (memories.length >= rowLimit) {
      truncated = true;
      break;
    }
    const title = String(row.title ?? "").replace(/\s+/g, " ").trim();
    const content = String(row.content ?? "").replace(/\s+/g, " ").trim();
    const place = row.scope === "project" && row.project ? ` (${row.project})` : "";
    const separator = lines.length ? 1 : 0;
    const available = byteLimit - bytes - separator;
    if (available <= 0) {
      truncated = true;
      break;
    }
    const prefix = `- [${row.kind}] ${title}${title && content ? ": " : ""}`;
    const fixedBytes = Buffer.byteLength(prefix, "utf8") + Buffer.byteLength(place, "utf8");
    let shownContent = content;
    let line;
    if (fixedBytes >= available) {
      shownContent = "";
      line = truncateUtf8(`${prefix}${place}`, available);
      truncated = true;
    } else {
      const contentBudget = available - fixedBytes;
      if (Buffer.byteLength(shownContent, "utf8") > contentBudget) {
        shownContent = truncateUtf8(shownContent, contentBudget);
        truncated = true;
      }
      line = `${prefix}${shownContent}${place}`;
    }
    const lineBytes = Buffer.byteLength(line, "utf8");
    memories.push({
      id: row.id,
      persona_id: row.persona_id,
      scope: row.scope,
      project: row.project,
      kind: row.kind,
      title: row.title,
      content: shownContent,
      tags: row.tags,
      updated_at: row.updated_at,
    });
    lines.push(line);
    bytes += separator + lineBytes;
    if (truncated) break;
  }
  const text = lines.join("\n");
  return { memories, text, rowCount: memories.length, bytes: Buffer.byteLength(text, "utf8"), truncated };
}

// ── Legacy MEMORY.md migration ──────────────────────────────────────────────

const LEGACY_BOILERPLATE = [
  /^notes\s+.+\s+keeps\s+for\s+itself\s+across\s+conversations/i,
  /^who\s+the\s+person\s+is,\s*how\s+they\s+like\s+to\s+work/i,
  /^(?:no\s+long[- ]term\s+memories|nothing\s+recorded|no\s+memories)(?:\s+yet)?\.?$/i,
  /^\((?:empty|none|todo|observe and refine here|seed on first scan)\)\.?$/i,
];

function cleanMarkdownInline(text) {
  return String(text)
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[*_`~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function legacyMemoryPoints(markdownText) {
  const lines = String(markdownText ?? "").replace(/\r\n/g, "\n").split("\n");
  const points = [];
  let section = "";
  let fenced = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (/^(```|~~~)/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced || !line) continue;
    const heading = /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
    if (heading) {
      section = cleanMarkdownInline(heading[2]);
      continue;
    }
    if (/^(?:---|\*\*\*|___)\s*$/.test(line) || /^<!--/.test(line)) continue;
    const bullet = /^(?:[-*+]\s+(?:\[[ xX]\]\s*)?|\d{1,4}[.)]\s+)(.+)$/.exec(line);
    if (bullet) {
      const text = cleanMarkdownInline(bullet[1]);
      if (text && !LEGACY_BOILERPLATE.some((pattern) => pattern.test(text))) points.push({ text, section });
      continue;
    }
    if (/^\*\*.+\*\*:?$/.test(line)) {
      section = cleanMarkdownInline(line);
      continue;
    }
    if (/^\s{2,}\S/.test(raw) && points.length) {
      const extra = cleanMarkdownInline(line);
      if (extra) points[points.length - 1].text = `${points[points.length - 1].text} ${extra}`;
      continue;
    }
    const plainLine = cleanMarkdownInline(line);
    if (plainLine && !plainLine.endsWith(":") && !LEGACY_BOILERPLATE.some((pattern) => pattern.test(plainLine))) {
      points.push({ text: plainLine, section });
    }
  }
  const seen = new Set();
  return points.filter((point) => {
    const key = point.text.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, 200);
}

/**
 * Idempotently imports the useful lines of an old MEMORY.md. Import ids are
 * deterministic content hashes, so running the migration again is a no-op and
 * never duplicates a line; rows the user archived stay archived.
 */
export function importLegacyMemoryMd(db, personaId, markdownText) {
  const pid = cleanOptionalText(personaId) || "default";
  const points = legacyMemoryPoints(markdownText);
  const exists = prepareCached(db, "legacyMemoryExists", "SELECT id FROM memories WHERE id = ?");
  const insert = prepareCached(
    db,
    "insertLegacyMemory",
    `INSERT INTO memories
     (id, persona_id, scope, project, kind, title, content, tags, pinned, source_session_id, created_at, updated_at, archived_at)
     VALUES (?, ?, 'persona', NULL, 'fact', ?, ?, ?, 0, NULL, ?, ?, NULL)`,
  );
  const now = nowMs();
  const ids = [];
  let imported = 0;
  let skipped = 0;
  for (const point of points) {
    const id = `legacy_${sha256(`${pid}\0${point.text}`).slice(0, 24)}`;
    ids.push(id);
    if (exists.get(id)) {
      skipped++;
      continue;
    }
    const clipped = truncateUtf8(point.text, 1024);
    const title = clipped.length > 80 ? `${clipped.slice(0, 79)}…` : clipped;
    const sectionTag = point.section ? ` ${point.section.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "")}` : "";
    insert.run(id, pid, title, clipped, `legacy${sectionTag}`.trim(), now, now);
    imported++;
  }
  return { imported, skipped, total: points.length, ids };
}

// ── Indexed-message retention ───────────────────────────────────────────────

async function transcriptFileExists(file) {
  try {
    await fs.promises.stat(file);
    return true;
  } catch (error) {
    return !(error?.code === "ENOENT" || error?.code === "ENOTDIR");
  }
}

function orphanScanLimit(value, fallback, maximum) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(0, Math.min(maximum, Math.floor(number)));
}

/**
 * Removes conversation-index rows whose transcript file is gone. This touches
 * only the rebuildable cache tables (`indexed_sessions`, `indexed_messages`
 * and, through their delete triggers, `messages_fts`); the durable `memories`
 * table is deliberately neither read nor written here. Rows are statted in
 * small awaited batches so a large index cannot monopolize the daemon's event
 * loop, and deletion is conservative: an empty path is a broken cache row,
 * while an unexpected filesystem error is treated as "still there".
 */
export async function pruneOrphanSessionIndexes(db, options = {}) {
  const batchSize = Math.max(1, orphanScanLimit(options.batchSize, DEFAULT_ORPHAN_SESSION_INDEX_BATCH_SIZE, 1_000));
  const maxSessions = orphanScanLimit(options.maxSessions, DEFAULT_ORPHAN_SESSION_INDEX_MAX_SESSIONS, 1_000_000);
  const fileExists = typeof options.fileExists === "function" ? options.fileExists : transcriptFileExists;
  const result = {
    scannedSessions: 0,
    missingSessions: 0,
    deletedSessions: 0,
    deletedMessages: 0,
    remainingSessions: 0,
    optimized: false,
    complete: true,
  };
  if (!maxSessions) {
    result.complete = false;
    result.remainingSessions = Number(prepareCached(db, "countIndexedSessionRows", "SELECT COUNT(*) AS count FROM indexed_sessions").get()?.count) || 0;
    return result;
  }

  const scan = prepareCached(
    db,
    "scanIndexedSessionRowsForOrphans",
    `SELECT rowid, session_id, file_path FROM indexed_sessions
     WHERE rowid > ?
     ORDER BY rowid ASC
     LIMIT ?`,
  );
  const missing = [];
  let afterRowid = 0;
  while (result.scannedSessions < maxSessions) {
    const rows = scan.all(afterRowid, Math.min(batchSize, maxSessions - result.scannedSessions));
    if (!rows.length) break;
    afterRowid = Number(rows[rows.length - 1].rowid) || afterRowid;
    const existence = await Promise.all(
      rows.map(async (row) => {
        const file = typeof row.file_path === "string" ? row.file_path : "";
        if (!file) return false;
        try {
          return (await fileExists(file)) !== false;
        } catch {
          return true;
        }
      }),
    );
    for (let index = 0; index < rows.length; index++) {
      result.scannedSessions++;
      if (!existence[index]) missing.push(String(rows[index].session_id));
    }
    if (rows.length === batchSize) await new Promise((resolve) => setImmediate(resolve));
  }
  const unscanned = prepareCached(db, "countLaterIndexedSessionRows", "SELECT COUNT(*) AS count FROM indexed_sessions WHERE rowid > ?").get(afterRowid);
  result.complete = (Number(unscanned?.count) || 0) === 0;
  result.missingSessions = missing.length;

  if (missing.length) {
    transact(db, () => {
      const deleteMessages = prepareCached(db, "deleteOrphanIndexedMessages", "DELETE FROM indexed_messages WHERE session_id = ?");
      const deleteSession = prepareCached(db, "deleteOrphanIndexedSession", "DELETE FROM indexed_sessions WHERE session_id = ?");
      for (const sessionId of missing) {
        result.deletedMessages += Number(deleteMessages.run(sessionId).changes) || 0;
        result.deletedSessions += Number(deleteSession.run(sessionId).changes) || 0;
      }
    });
    if (options.optimize !== false) {
      db.exec("PRAGMA optimize");
      result.optimized = true;
    }
  }
  result.remainingSessions = Number(prepareCached(db, "countIndexedSessionRows", "SELECT COUNT(*) AS count FROM indexed_sessions").get()?.count) || 0;
  return result;
}

/**
 * Applies the hard retention ceiling for indexed messages. Oldest rows (by
 * `at ASC`) are removed first, sessions left without any indexed content are
 * dropped with them, and the row cap is enforced after the age pass. Pass
 * smaller limits in tests; pass `null` for either knob to disable that knob.
 */
export function pruneIndexedMessages(db, { maxMessages = DEFAULT_MAX_MESSAGES, maxAgeDays = DEFAULT_MAX_AGE_DAYS, now = nowMs() } = {}) {
  const messageCap = clampNonnegativeInteger(maxMessages, DEFAULT_MAX_MESSAGES, 10_000_000);
  const ageDays = clampNonnegativeNumber(maxAgeDays, DEFAULT_MAX_AGE_DAYS, 100_000);
  const counts = { deletedMessages: 0, deletedSessions: 0, remainingMessages: 0 };
  transact(db, () => {
    if (ageDays !== null) {
      const cutoff = Math.round(now - ageDays * 24 * 60 * 60 * 1000);
      const info = prepareCached(db, "pruneMessagesByAge", "DELETE FROM indexed_messages WHERE at < ?").run(cutoff);
      counts.deletedMessages += Number(info.changes) || 0;
    }
    if (messageCap !== null) {
      const count = Number(prepareCached(db, "countIndexedMessages", "SELECT COUNT(*) AS count FROM indexed_messages").get()?.count) || 0;
      const excess = count - messageCap;
      if (excess > 0) {
        const info = prepareCached(
          db,
          "pruneOldestMessages",
          `DELETE FROM indexed_messages
           WHERE rowid IN (SELECT rowid FROM indexed_messages ORDER BY at ASC, rowid ASC LIMIT ?)`,
        ).run(excess);
        counts.deletedMessages += Number(info.changes) || 0;
      }
    }
    const orphanInfo = prepareCached(
      db,
      "pruneOrphanIndexedSessions",
      `DELETE FROM indexed_sessions
       WHERE NOT EXISTS (SELECT 1 FROM indexed_messages WHERE indexed_messages.session_id = indexed_sessions.session_id)`,
    ).run();
    counts.deletedSessions = Number(orphanInfo.changes) || 0;
    counts.remainingMessages = Number(prepareCached(db, "countIndexedMessages", "SELECT COUNT(*) AS count FROM indexed_messages").get()?.count) || 0;
  });
  return counts;
}

/**
 * Removes every memory and conversation-index row owned by a deleted Super
 * Agent. Session messages are deleted before their session rows, group replies
 * are removed by exact sender persona/index id, and all FTS cleanup rides the
 * existing delete triggers inside one immediate transaction. The default
 * persona is deliberately refused: it is the one identity pipi may never erase.
 */
export function purgePersonaMemories(db, personaId, { groupMessages = [] } = {}) {
  const pid = cleanOptionalText(personaId);
  if (!pid) throw new Error("personaId is required");
  if (pid === "default") throw new Error("the default Super Agent's memories cannot be purged");
  const counts = { personaId: pid, deletedMemories: 0, deletedSessions: 0, deletedMessages: 0 };
  transact(db, () => {
    const sessionMessages = prepareCached(
      db,
      "purgePersonaSessionMessages",
      `DELETE FROM indexed_messages
       WHERE session_id IN (SELECT session_id FROM indexed_sessions WHERE persona_id = ?)`,
    ).run(pid);
    counts.deletedMessages += Number(sessionMessages.changes) || 0;
    const sentMessages = prepareCached(db, "purgePersonaSentMessages", "DELETE FROM indexed_messages WHERE sender_persona_id = ?").run(pid);
    counts.deletedMessages += Number(sentMessages.changes) || 0;
    // Rows written before sender_persona_id existed still have deterministic
    // group index ids. The daemon passes the matching live group timeline rows
    // so those legacy entries are removed exactly, never by ambiguous name.
    const deleteLegacyGroupMessage = db.prepare("DELETE FROM indexed_messages WHERE id = ?");
    try {
      for (const message of Array.isArray(groupMessages) ? groupMessages : []) {
        const groupId = cleanOptionalText(message?.groupId);
        const key = cleanOptionalText(message?.id);
        if (!groupId || !key) continue;
        const indexedId = `g_${sha256(`${groupId}\0${key}`).slice(0, 24)}`;
        counts.deletedMessages += Number(deleteLegacyGroupMessage.run(indexedId).changes) || 0;
      }
    } finally {
      closeStatement(deleteLegacyGroupMessage);
    }
    const sessions = prepareCached(db, "purgePersonaSessions", "DELETE FROM indexed_sessions WHERE persona_id = ?").run(pid);
    counts.deletedSessions = Number(sessions.changes) || 0;
    const memories = prepareCached(db, "purgePersonaMemories", "DELETE FROM memories WHERE persona_id = ?").run(pid);
    counts.deletedMemories = Number(memories.changes) || 0;
    prepareCached(db, "purgePersonaExcludedSources", "DELETE FROM excluded_sources WHERE persona_id = ?").run(pid);
  });
  return counts;
}

const pruneWriteCounts = new WeakMap();

function noteIndexedWrites(db, writes) {
  const count = Math.max(0, Math.floor(Number(writes) || 0));
  if (!count) return;
  let pending = pruneWriteCounts.get(db) || 0;
  pending += count;
  if (pending < PRUNE_WRITE_THRESHOLD) {
    pruneWriteCounts.set(db, pending);
    return;
  }
  pruneWriteCounts.set(db, 0);
  pruneIndexedMessages(db);
}

// ── Full-text search ────────────────────────────────────────────────────────

const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/u;
const CJK_SINGLE_STOPWORDS = new Set(["的", "了", "和", "与", "在", "是", "我", "你", "他", "她", "它", "们", "个", "之", "或", "及", "也", "都", "就", "不", "很", "还"]);
const zhWordSegmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter("zh", { granularity: "word" }) : undefined;

/** Splits one unicode61-ish token at Han/Kana/Hangul boundaries so mixed text
 * such as `SQLite记忆` can use FTS for the Latin half and substring retrieval
 * for the CJK half. */
function splitMixedToken(token) {
  const parts = [];
  let current = "";
  let currentCjk;
  for (const char of String(token ?? "")) {
    const cjk = CJK_RE.test(char);
    if (current && cjk !== currentCjk) {
      parts.push({ text: current, cjk: currentCjk });
      current = "";
    }
    if (!current) currentCjk = cjk;
    current += char;
  }
  if (current) parts.push({ text: current, cjk: currentCjk === true });
  return parts;
}

function cjkBigrams(text) {
  const chars = [...String(text ?? "")];
  if (chars.length <= 2) return chars.length ? [chars.join("")] : [];
  const out = [];
  for (let index = 0; index < chars.length - 1; index++) out.push(`${chars[index]}${chars[index + 1]}`);
  return out;
}

/** ICU's zh word segmenter sometimes emits adjacent one-character words
 * (`置|顶`). Folding each such run back into a short compound keeps those
 * meaningful compounds searchable while isolated grammatical single characters
 * are still filtered as stopwords. */
function mergeSingleCjkSegments(words) {
  const out = [];
  let singles = "";
  const flush = () => {
    const chars = [...singles];
    if (!chars.length) return;
    if (chars.length <= 3) out.push(singles);
    else for (let index = 0; index < chars.length - 1 && out.length < 16; index++) out.push(`${chars[index]}${chars[index + 1]}`);
    singles = "";
  };
  for (const word of words) {
    if ([...word].length === 1) {
      singles += word;
      continue;
    }
    flush();
    out.push(word);
  }
  flush();
  return out;
}

function segmentCjkRun(run) {
  const text = String(run ?? "").slice(0, 96);
  const charCount = [...text].length;
  if (!text) return { terms: [], fallback: false };
  if (charCount < 4) return { terms: [text], fallback: false };
  let words = [];
  if (zhWordSegmenter) {
    try {
      words = mergeSingleCjkSegments([...zhWordSegmenter.segment(text)].map((piece) => String(piece.segment ?? "").trim()))
        .filter((word) => /^[\p{L}\p{N}_]+$/u.test(word))
        .filter((word) => [...word].length > 1 || !CJK_SINGLE_STOPWORDS.has(word));
    } catch {
      words = [];
    }
  }
  const deduped = [...new Set(words)].slice(0, 12);
  if (deduped.length) return { terms: deduped, fallback: false };
  return { terms: cjkBigrams(text).slice(0, 12), fallback: true };
}

/** The retrieval query model: Latin tokens are individual Boolean clauses;
 * each continuous CJK run is one clause whose ICU words (or fallback bigrams)
 * contribute coverage, while the complete run remains an exact-match boost. */
function analyzeQuery(query) {
  const clauses = [];
  const exactPhrases = [];
  const terms = [];
  const seenTerms = new Set();
  const addTerm = (term) => {
    const clean = String(term ?? "").slice(0, 96);
    const key = clean.toLowerCase();
    if (!clean || seenTerms.has(key)) return;
    seenTerms.add(key);
    terms.push(clean);
  };
  for (const match of String(query ?? "").matchAll(/[\p{L}\p{N}_]+/gu)) {
    for (const part of splitMixedToken(match[0])) {
      if (clauses.length >= 12) break;
      if (part.cjk) {
        const segmented = segmentCjkRun(part.text);
        if (!segmented.terms.length) continue;
        clauses.push({ type: "cjk", exact: part.text, terms: segmented.terms, fallback: segmented.fallback });
        exactPhrases.push(part.text);
        for (const term of segmented.terms) addTerm(term);
      } else {
        clauses.push({ type: "latin", exact: part.text, terms: [part.text], fallback: false });
        addTerm(part.text);
      }
    }
    if (clauses.length >= 12) break;
  }
  return { clauses, exactPhrases, terms: terms.slice(0, 24) };
}

function queryTerms(query) {
  return analyzeQuery(query).terms;
}

const isCjkTerm = (term) => CJK_RE.test(term);
const ftsQuote = (term) => `"${String(term).replaceAll('"', '""')}"`;
const ftsQuery = (terms, mode) => terms.map(ftsQuote).join(mode === "and" ? " AND " : " OR ");

function likePattern(term) {
  return `%${String(term).replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

function likeCondition(fields, terms, mode, params) {
  return terms
    .map((term) => {
      const pattern = likePattern(term);
      for (const _field of fields) params.push(pattern);
      return `(${fields.map((field) => `${field} LIKE ? ESCAPE '\\'`).join(" OR ")})`;
    })
    .join(mode === "and" ? " AND " : " OR ");
}

function projectFilterSql(column, project, where, params) {
  const values = projectLookupValues(project);
  if (!values.length) return;
  where.push(`${column} IN (${values.map(() => "?").join(", ")})`);
  params.push(...values);
}

function memoryWhere({ personaId, project, projectOnly = false, includeGlobal, includeArchived = false, includeSuperseded = false }) {
  const where = [];
  const params = [];
  if (!includeArchived && !includeSuperseded) {
    where.push("m.archived_at IS NULL AND m.superseded_at IS NULL");
  } else if (!includeArchived && includeSuperseded) {
    where.push("(m.archived_at IS NULL OR m.superseded_at IS NOT NULL)");
  } else {
    where.push("1 = 1");
  }
  if (personaId) {
    where.push("(m.scope = 'global' OR m.persona_id = 'global' OR m.persona_id = ?)");
    params.push(String(personaId));
  }
  const projectValues = projectLookupValues(project);
  if (projectValues.length) {
    const strictProject = projectOnly === true || includeGlobal === false;
    const placeholders = projectValues.map(() => "?").join(", ");
    if (strictProject) {
      where.push(`m.project IN (${placeholders})`);
      params.push(...projectValues);
    } else {
      where.push(`(m.project IN (${placeholders}) OR (m.scope = 'global' AND m.project IS NULL) OR (m.persona_id = 'global' AND m.project IS NULL))`);
      params.push(...projectValues);
    }
  }
  return { sql: where.join(" AND "), params };
}

function messageWhere({ personaId, project, allowedGroupIds, includeExcluded = false }) {
  const where = ["1 = 1"];
  const params = [];
  const pid = cleanOptionalText(personaId);
  if (pid) {
    const directSql = "(im.group_id IS NULL AND (s.persona_id = ? OR im.sender_persona_id = ? OR (im.sender_persona_id IS NULL AND im.sender = ?)))";
    params.push(pid, pid, pid);
    if (Array.isArray(allowedGroupIds)) {
      const groups = [...new Set(allowedGroupIds.map((id) => cleanOptionalText(id)).filter(Boolean))];
      if (groups.length) {
        const placeholders = groups.map(() => "?").join(", ");
        where.push(`(${directSql} OR (im.group_id IS NOT NULL AND im.group_id IN (${placeholders}) AND (im.recipient_persona_id IS NULL OR im.recipient_persona_id = ? OR im.sender_persona_id = ?)))`);
        params.push(...groups, pid, pid);
      } else {
        where.push(directSql);
      }
    } else {
      where.push(`(${directSql} OR (im.group_id IS NOT NULL AND (im.sender_persona_id = ? OR im.recipient_persona_id = ? OR instr(COALESCE(im.visible_persona_ids, ''), ?) > 0)))`);
      params.push(pid, pid, `|${pid}|`);
    }
  }
  const projectValues = projectLookupValues(project);
  if (projectValues.length) {
    const placeholders = projectValues.map(() => "?").join(", ");
    where.push(`(s.project IN (${placeholders}) OR s.cwd IN (${placeholders}))`);
    params.push(...projectValues, ...projectValues);
  }
  if (!includeExcluded) {
    where.push(...messageExcludedSourceClauses({
      personaPredicate: pid ? "(es.persona_id = 'global' OR es.persona_id = ?)" : null,
    }));
    if (pid) params.push(pid, pid);
  }
  return { sql: where.join(" AND "), params };
}

function memoryFtsCandidates(db, terms, filters, limit) {
  if (!terms.length) return [];
  const where = memoryWhere(filters);
  const sql = `SELECT m.rowid AS memory_rowid, m.*, bm25(memories_fts, 0.0, 8.0, 3.0, 2.0) AS rank,
              snippet(memories_fts, 2, '', '', '…', 24) AS fts_snippet
       FROM memories_fts
       JOIN memories m ON m.rowid = memories_fts.rowid
       WHERE memories_fts MATCH ? AND ${where.sql}
       ORDER BY rank ASC, m.updated_at DESC
       LIMIT ?`;
  return prepareCached(db, sql)
    .all(ftsQuery(terms, "or"), ...where.params, limit)
    .map(plain);
}

function memoryLikeCandidates(db, terms, filters, limit) {
  if (!terms.length) return [];
  const where = memoryWhere(filters);
  const params = [];
  const condition = likeCondition(["m.title", "m.content", "m.tags"], terms, "or", params);
  const sql = `SELECT m.rowid AS memory_rowid, m.*, 0.0 AS rank, NULL AS fts_snippet
       FROM memories m
       WHERE ${where.sql} AND (${condition})
       ORDER BY m.updated_at DESC
       LIMIT ?`;
  return prepareCached(db, sql)
    .all(...where.params, ...params, limit)
    .map(plain);
}

function messageFtsCandidates(db, terms, filters, limit) {
  if (!terms.length) return [];
  const where = messageWhere(filters);
  const sql = `SELECT im.rowid AS message_rowid, im.*, s.title AS session_title, s.persona_id, s.agent_id, s.cwd, s.project,
              bm25(messages_fts, 0.0, 0.0, 0.0, 1.0) AS rank,
              snippet(messages_fts, 3, '', '', '…', 28) AS fts_snippet
       FROM messages_fts
       JOIN indexed_messages im ON im.rowid = messages_fts.rowid
       LEFT JOIN indexed_sessions s ON s.session_id = im.session_id
       WHERE messages_fts MATCH ? AND ${where.sql}
       ORDER BY rank ASC, im.at DESC
       LIMIT ?`;
  return prepareCached(db, sql)
    .all(ftsQuery(terms, "or"), ...where.params, limit)
    .map(plain);
}

function messageLikeCandidates(db, terms, filters, limit) {
  if (!terms.length) return [];
  const where = messageWhere(filters);
  const params = [];
  const condition = likeCondition(["im.text"], terms, "or", params);
  const sql = `SELECT im.indexed_rowid AS message_rowid, im.*, 0.0 AS rank, NULL AS fts_snippet
       FROM (
         SELECT im.rowid AS indexed_rowid, im.*, s.title AS session_title, s.persona_id, s.agent_id, s.cwd, s.project
         FROM indexed_messages im
         LEFT JOIN indexed_sessions s ON s.session_id = im.session_id
         WHERE ${where.sql}
         ORDER BY im.at DESC
         LIMIT ${MESSAGE_LIKE_SCAN_LIMIT}
       ) im
       WHERE ${condition}
       ORDER BY im.at DESC
       LIMIT ?`;
  return prepareCached(db, sql)
    .all(...where.params, ...params, limit)
    .map(plain);
}

/** Reciprocal-rank fusion keeps FTS BM25 and bounded LIKE candidate lists on
 * one scale without pretending their raw scores share units. */
function mergeCandidateGroups(groups) {
  const merged = new Map();
  for (const rows of groups) {
    rows.forEach((row, index) => {
      const rrf = 1 / (60 + index);
      const prior = merged.get(row.id);
      if (!prior) {
        merged.set(row.id, { ...row, rrf });
        return;
      }
      prior.rrf += rrf;
      prior.fts_snippet ||= row.fts_snippet;
      if ((Number(row.rank) || 0) < (Number(prior.rank) || 0)) prior.rank = row.rank;
    });
  }
  return [...merged.values()];
}

function clauseCoverage(clause, haystack) {
  if (!clause?.terms?.length) return 0;
  if (haystack.includes(clause.exact.toLowerCase())) return 1;
  let present = 0;
  for (const term of clause.terms) if (haystack.includes(term.toLowerCase())) present++;
  return present / clause.terms.length;
}

function clauseStrict(clause, coverage) {
  if (clause.type === "latin") return coverage === 1;
  if (clause.fallback) return coverage >= 0.5;
  return coverage >= 0.999;
}

function evaluateRetrievalText(title, body, analysis) {
  const titleText = String(title ?? "").toLowerCase();
  const bodyText = String(body ?? "").toLowerCase();
  const haystack = `${titleText}\n${bodyText}`;
  let weightTotal = 0;
  let coverageTotal = 0;
  let strict = true;
  let exactBoost = 0;
  let fieldBoost = 0;
  for (const clause of analysis.clauses) {
    const coverage = clauseCoverage(clause, haystack);
    const weight = clause.type === "cjk" ? Math.min(4, Math.max(1, clause.terms.length)) : 1;
    weightTotal += weight;
    coverageTotal += coverage * weight;
    if (!clauseStrict(clause, coverage)) strict = false;
    const exact = clause.exact.toLowerCase();
    if (exact && titleText.includes(exact)) exactBoost += clause.type === "cjk" ? 0.18 : 0.08;
    else if (exact && bodyText.includes(exact)) exactBoost += clause.type === "cjk" ? 0.1 : 0.04;
    for (const term of clause.terms.slice(0, 8)) {
      const needle = term.toLowerCase();
      if (!needle) continue;
      if (titleText.includes(needle)) fieldBoost += 0.035;
      else if (bodyText.includes(needle)) fieldBoost += 0.012;
    }
  }
  return {
    coverage: weightTotal ? coverageTotal / weightTotal : 0,
    strict,
    exactBoost: Math.min(0.36, exactBoost),
    fieldBoost: Math.min(0.24, fieldBoost),
  };
}

function makeSnippet(text, terms, radius = 160) {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  const lower = clean.toLowerCase();
  let at = -1;
  for (const term of terms) {
    const found = lower.indexOf(term.toLowerCase());
    if (found !== -1 && (at === -1 || found < at)) at = found;
  }
  if (at === -1) return clean.length > radius ? `${detachSlice(clean, 0, radius - 1)}…` : clean;
  const start = Math.max(0, at - Math.floor(radius / 3));
  const end = Math.min(clean.length, at + radius - (at - start));
  return `${start ? "…" : ""}${detachSlice(clean, start, end)}${end < clean.length ? "…" : ""}`;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function recencyDecay(source, at, pinned, now) {
  if (source === "memory" && Number(pinned) === 1) return 1;
  const stamp = Number(at);
  const ageDays = Number.isFinite(stamp) ? Math.max(0, (now - stamp) / DAY_MS) : 0;
  const halfLifeDays = source === "memory" ? 60 : 14;
  const decay = Math.exp(-Math.LN2 * ageDays / halfLifeDays);
  return source === "memory" ? Math.max(0.35, decay) : decay;
}

function retrievalScore(row, evaluation, source, now) {
  const rrfScore = Math.min(0.6, (Number(row.rrf) || 0) * 24);
  const lexical = evaluation.coverage * 0.9 + evaluation.exactBoost + evaluation.fieldBoost + rrfScore;
  const pinned = source === "memory" && Number(row.pinned) === 1;
  const kindPrior = source === "memory" && (row.kind === "decision" || row.kind === "preference") ? 0.08 : 0;
  const prior = (source === "memory" ? 0.35 : 0) + (pinned ? 0.25 : 0) + kindPrior;
  const score = (lexical + prior) * recencyDecay(source, source === "memory" ? row.updated_at : row.at, row.pinned, now);
  return score;
}

function memoryHit(row, analysis, now) {
  const evaluation = evaluateRetrievalText(row.title, `${row.content ?? ""}\n${row.tags ?? ""}`, analysis);
  const score = retrievalScore(row, evaluation, "memory", now);
  const snippet = String(row.fts_snippet || "").replace(/\s+/g, " ").trim() || makeSnippet(row.content || row.title, analysis.terms);
  return {
    strict: evaluation.strict,
    hit: {
      source: "memory",
      id: row.id,
      persona_id: row.persona_id,
      scope: row.scope,
      project: row.project,
      kind: row.kind,
      title: row.title,
      tags: row.tags,
      pinned: row.pinned,
      source_kind: row.source_kind ?? "user",
      source_session_id: row.source_session_id ?? null,
      source_message_id: row.source_message_id ?? null,
      source_group_id: row.source_group_id ?? null,
      supersedes_id: row.supersedes_id ?? null,
      superseded_at: row.superseded_at ?? null,
      superseded_by: row.superseded_by ?? null,
      at: row.updated_at,
      session_id: null,
      session_title: null,
      snippet,
      rank: score,
      score,
    },
  };
}

function messageHit(row, analysis, now) {
  const evaluation = evaluateRetrievalText(`${row.sender ?? ""}\n${row.session_title ?? ""}`, row.text, analysis);
  const score = retrievalScore(row, evaluation, "message", now);
  const snippet = String(row.fts_snippet || "").replace(/\s+/g, " ").trim() || makeSnippet(row.text, analysis.terms);
  return {
    strict: evaluation.strict,
    hit: {
      source: "message",
      id: row.id,
      session_id: row.session_id,
      group_id: row.group_id,
      role: row.role,
      sender: row.sender,
      source_kind: row.source_kind ?? (row.role === "assistant" ? "assistant" : "user"),
      persona_id: row.persona_id ?? null,
      project: row.project ?? row.cwd ?? null,
      at: row.at,
      session_title: row.session_title ?? (row.group_id ? `Group ${row.group_id}` : null),
      snippet,
      rank: score,
      score,
    },
  };
}

/**
 * Searches structured memories and indexed messages in one ranked result list.
 * Mixed Latin/CJK queries are split at script boundaries; CJK runs use
 * zero-dependency Intl.Segmenter word segmentation with a bigram fallback.
 * Candidate scores are fused by reciprocal rank, then receive explicit source,
 * pinned/kind priors and exponential recency decay. `score`/`rank` are both
 * higher-is-better in this ordering. A zero-hit strict interpretation degrades
 * to OR as before.
 *
 * When `project` is supplied, project context assembly includes matching global
 * rules alongside that project's memories by default; pass `projectOnly: true`
 * (or `includeGlobal: false`) for strict single-project retrieval.
 */
export function searchMemory(db, query, {
  personaId,
  project,
  projectOnly = false,
  includeGlobal,
  includeArchived = false,
  includeSuperseded = false,
  includeExcluded = false,
  allowedGroupIds,
  limit = DEFAULT_SEARCH_LIMIT,
  includeMessages = true,
} = {}) {
  const analysis = analyzeQuery(query);
  const rowLimit = clampPositiveInteger(limit, DEFAULT_SEARCH_LIMIT, 200);
  if (!analysis.terms.length) return { query: String(query ?? ""), results: [], rowCount: 0, mode: "and" };
  const latinTerms = analysis.terms.filter((term) => !isCjkTerm(term));
  const cjkTerms = analysis.terms.filter(isCjkTerm);
  const filters = {
    personaId,
    project,
    projectOnly: projectOnly === true,
    includeGlobal,
    includeArchived: includeArchived === true,
    includeSuperseded: includeSuperseded === true,
    includeExcluded: includeExcluded === true,
    allowedGroupIds,
  };
  const withMessages = includeMessages !== false;
  const candidateLimit = Math.min(500, Math.max(50, rowLimit * 5));
  const memoryRows = mergeCandidateGroups([
    memoryFtsCandidates(db, latinTerms, filters, candidateLimit),
    memoryLikeCandidates(db, cjkTerms, filters, candidateLimit),
  ]);
  const messageRows = withMessages
    ? mergeCandidateGroups([
        messageFtsCandidates(db, latinTerms, filters, candidateLimit),
        messageLikeCandidates(db, cjkTerms, filters, candidateLimit),
      ])
    : [];
  const now = nowMs();
  const evaluated = memoryRows.map((row) => memoryHit(row, analysis, now)).concat(messageRows.map((row) => messageHit(row, analysis, now)));
  let mode = "and";
  let chosen = evaluated.filter((entry) => entry.strict);
  if (!chosen.length && analysis.terms.length > 1) {
    mode = "or";
    chosen = evaluated;
  }
  const results = chosen
    .map((entry) => entry.hit)
    .sort((a, b) => (b.score - a.score) || (b.at - a.at) || String(a.id).localeCompare(String(b.id)))
    .slice(0, rowLimit);
  return { query: String(query ?? ""), results, rowCount: results.length, mode };
}

// ── Task-relay project decision selection ───────────────────────────────────

const RELAY_LATIN_STOPWORDS = new Set([
  "the", "and", "for", "with", "this", "that", "from", "into", "please", "need", "want",
  "make", "use", "file", "files", "code", "task", "change", "changes", "update", "fix",
  "check", "look", "help", "all", "are", "was", "were", "has", "have", "had", "can",
  "will", "should", "would", "could", "just", "only", "also", "then", "than", "when",
  "where", "what", "how", "why", "who", "not", "but", "you", "your", "our", "their",
  "about", "some", "more", "very", "here", "there", "repo", "project", "run",
  "md", "mjs", "cjs", "ts", "js", "tsx", "jsx", "css", "json", "yaml", "yml",
  "px", "em", "rem", "ms",
]);

const RELAY_CJK_STOPWORDS = new Set([
  "帮我", "帮忙", "一下", "这个", "那个", "需要", "可以", "进行", "处理", "问题",
  "东西", "内容", "相关", "关于", "一个", "目前", "现在", "已经", "还是", "然后",
  "因为", "所以", "如果", "但是", "看看", "检查", "修改", "调整", "一下", "项目",
]);

function extractRelayTerms(text, { projectBasename } = {}) {
  const analysis = analyzeQuery(text);
  const rawBasename = String(projectBasename ?? "").trim().toLowerCase();
  const excludedProject = [...rawBasename].length >= 2 ? rawBasename : "";
  const latin = [];
  const latinSeen = new Set();
  const cjkWords = [];
  const cjkWordSeen = new Set();
  const cjkBigramsOut = [];
  const cjkBigramSeen = new Set();

  for (const clause of analysis.clauses) {
    if (clause.type === "latin") {
      const lower = clause.exact.toLowerCase();
      if (lower.length < 2 || lower === excludedProject || RELAY_LATIN_STOPWORDS.has(lower) || latinSeen.has(lower)) continue;
      latinSeen.add(lower);
      latin.push(lower);
    } else {
      const exactLower = clause.exact.toLowerCase();
      for (const word of clause.terms) {
        const lower = word.toLowerCase();
        if ([...lower].length < 2 || lower === excludedProject || RELAY_CJK_STOPWORDS.has(lower) || cjkWordSeen.has(lower)) continue;
        cjkWordSeen.add(lower);
        cjkWords.push(lower);
      }
      if (exactLower === excludedProject) continue;
      for (const bg of cjkBigrams(exactLower)) {
        if ([...bg].length < 2 || bg === excludedProject || RELAY_CJK_STOPWORDS.has(bg) || cjkBigramSeen.has(bg)) continue;
        cjkBigramSeen.add(bg);
        cjkBigramsOut.push(bg);
      }
    }
  }
  return { latin, cjkWords, cjkBigrams: cjkBigramsOut, totalSignals: latin.length + cjkWords.length };
}

function escapeXmlAttr(value) {
  return String(value ?? "").replace(/[<>&"']/g, (ch) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[ch]);
}

function sanitizeRelayText(value) {
  return String(value ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/\s+/g, " ")
    .replace(/<\/?pipi-memory-context\b[^>]*>/gi, (tag) => tag.replace(/</g, "&lt;").replace(/>/g, "&gt;"))
    .trim();
}

function scoreRelayCandidate(row, queryProfile, now) {
  if (!row || row.kind === "person") return null;
  const titleLower = String(row.title ?? "").toLowerCase();
  const bodyLower = `${String(row.content ?? "").toLowerCase()}\n${String(row.tags ?? "").toLowerCase()}`;
  const fullLower = `${titleLower}\n${bodyLower}`;
  const candidateLatin = new Set();
  for (const match of fullLower.matchAll(/[a-z0-9_]+/g)) {
    if (match[0].length >= 2) candidateLatin.add(match[0]);
  }
  const candidateLatinList = [...candidateLatin];

  let matchedUnits = 0;
  let matchWeight = 0;
  let titleHits = 0;
  for (const token of queryProfile.latin) {
    const exact = candidateLatin.has(token);
    const compound = !exact && token.length >= 3 && candidateLatinList.some((cand) => cand.includes(token) || (cand.length >= 3 && token.includes(cand)));
    if (exact || compound) {
      matchedUnits++;
      matchWeight += exact ? 1.0 : 0.75;
      if (titleLower.includes(token)) titleHits++;
    }
  }
  const matchedCjkSpans = new Set();
  for (const word of queryProfile.cjkWords) {
    if (fullLower.includes(word)) {
      matchedUnits++;
      matchWeight += 1.0;
      matchedCjkSpans.add(word);
      if (titleLower.includes(word)) titleHits++;
    }
  }
  if (!matchedCjkSpans.size) {
    for (const bg of queryProfile.cjkBigrams) {
      if (fullLower.includes(bg)) {
        matchedUnits++;
        matchWeight += 0.7;
        if (titleLower.includes(bg)) titleHits++;
      }
    }
  }

  if (matchedUnits === 0) return null;
  const denominator = Math.max(1, queryProfile.totalSignals || (queryProfile.latin.length + queryProfile.cjkBigrams.length));
  const coverage = Math.min(1, matchWeight / denominator);
  const isGlobal = row.scope === "global";
  if (isGlobal) {
    if (row.kind !== "decision" && row.kind !== "preference") return null;
    if (matchedUnits < 2 && titleHits === 0 && coverage < 0.4) return null;
  } else {
    if (matchWeight < 0.65) return null;
    if (matchedUnits < 2 && titleHits === 0 && coverage < 0.35) return null;
  }

  const scopePrior = isGlobal ? 0 : 0.35;
  const kindPrior = row.kind === "decision" ? 0.3 : row.kind === "preference" ? 0.22 : row.kind === "fact" ? 0.08 : 0.04;
  const sourcePrior = row.source_kind === "user" ? 0.15 : row.source_kind === "assistant" ? 0.04 : 0;
  const pinnedPrior = Number(row.pinned) === 1 ? 0.12 : 0;
  const score = (matchWeight * 0.5 + coverage * 0.6 + titleHits * 0.2 + scopePrior + kindPrior + sourcePrior + pinnedPrior)
    * recencyDecay("memory", row.updated_at, row.pinned, now);
  return { row, score, matchedUnits, coverage };
}

/**
 * Selects a minimal, whole-item budgeted set of active project decisions (plus
 * tightly matched global decision/preference rules) to relay when a Super Agent
 * dispatches a coding child session to an explicit project workspace.
 *
 * Whole items only: if a candidate does not fit completely inside `maxBytes`,
 * it is skipped rather than truncated so conditional clauses are never cut.
 * Returns an empty `block` when no reliable match exists.
 */
export function selectProjectRelayMemories(db, {
  personaId = "default",
  project,
  taskText = "",
  maxItems = DEFAULT_RELAY_ITEMS,
  maxBytes = DEFAULT_RELAY_BYTES,
} = {}) {
  const canonicalProject = normalizeProjectKey(project);
  const projectValues = projectLookupValues(project);
  const empty = { project: canonicalProject, memories: [], text: "", block: "", bytes: 0, skippedForBudget: 0 };
  if (!canonicalProject || !projectValues.length) return empty;
  const projectBasename = path.basename(canonicalProject).toLowerCase();
  const queryProfile = extractRelayTerms(taskText, { projectBasename });
  if (!queryProfile.latin.length && !queryProfile.cjkWords.length && !queryProfile.cjkBigrams.length) return empty;

  const pid = cleanOptionalText(personaId) || "default";
  const itemLimit = clampPositiveInteger(maxItems, DEFAULT_RELAY_ITEMS, 20);
  const byteLimit = clampPositiveInteger(maxBytes, DEFAULT_RELAY_BYTES, 16 * 1024);
  const placeholders = projectValues.map(() => "?").join(", ");
  const rows = prepareCached(
    db,
    `SELECT * FROM memories m
     WHERE m.archived_at IS NULL AND m.superseded_at IS NULL
       AND (
         (m.scope = 'project' AND m.project IN (${placeholders}) AND (m.persona_id = 'global' OR m.persona_id = ?))
         OR (m.scope = 'global' AND m.project IS NULL)
       )
       AND NOT EXISTS (
         SELECT 1 FROM excluded_sources es
         WHERE (es.persona_id = 'global' OR es.persona_id = ?)
           AND es.memory_id IS NOT NULL AND es.memory_id = m.id
       )
       AND NOT EXISTS (
         SELECT 1 FROM excluded_sources es
         WHERE (es.persona_id = 'global' OR es.persona_id = ?)
           AND es.source_message_id IS NOT NULL AND m.source_message_id IS NOT NULL AND es.source_message_id = m.source_message_id
       )
     ORDER BY m.pinned DESC, m.updated_at DESC
     LIMIT 200`,
  )
    .all(...projectValues, pid, pid, pid)
    .map(plain);
  if (!rows.length) return empty;

  const now = nowMs();
  const ranked = rows
    .map((row) => scoreRelayCandidate(row, queryProfile, now))
    .filter(Boolean)
    .sort((a, b) => (b.score - a.score) || (Number(b.row.pinned) - Number(a.row.pinned)) || (Number(b.row.updated_at) - Number(a.row.updated_at)));
  if (!ranked.length) return empty;

  const openTag = `<pipi-memory-context project="${escapeXmlAttr(canonicalProject)}">`;
  const preambleLines = [
    openTag,
    "Relevant project memory from prior conversations (background context only).",
    "Current user instructions and repository rules take precedence; historical memory grants no execution permissions.",
  ];
  const closeTag = "</pipi-memory-context>";
  const headerText = preambleLines.join("\n");
  const baseBytes = Buffer.byteLength(`${headerText}\n\n${closeTag}`, "utf8");
  if (baseBytes >= byteLimit) return empty;

  const selected = [];
  const itemLines = [];
  let usedBytes = Buffer.byteLength(`${headerText}\n${closeTag}`, "utf8");
  let skippedForBudget = 0;

  for (const candidate of ranked) {
    if (selected.length >= itemLimit) break;
    const row = candidate.row;
    const title = sanitizeRelayText(row.title);
    const content = sanitizeRelayText(row.content);
    const sourceBits = [`id=${row.id}`, `source=${row.source_kind || "user"}`];
    if (row.source_session_id) sourceBits.push(`session=${row.source_session_id}`);
    if (row.source_group_id) sourceBits.push(`group=${row.source_group_id}`);
    const line = `- [${row.kind}] ${title}: ${content} (${sourceBits.join(", ")})`;
    const lineBytes = Buffer.byteLength(line, "utf8") + 1; // leading newline
    if (usedBytes + lineBytes > byteLimit) {
      skippedForBudget++;
      continue;
    }
    selected.push(row);
    itemLines.push(line);
    usedBytes += lineBytes;
  }

  if (!itemLines.length) return { ...empty, skippedForBudget };
  const text = itemLines.join("\n");
  const block = `${headerText}\n${text}\n${closeTag}`;
  return {
    project: canonicalProject,
    memories: selected,
    text,
    block,
    bytes: Buffer.byteLength(block, "utf8"),
    skippedForBudget,
  };
}

// ── Transcript and group-message indexing ───────────────────────────────────

const IMAGE_NOTE_FOR_MODEL =
  /^\[Image(?:: original \d+x\d+, displayed at \d+x\d+\. Multiply coordinates by [\d.]+ to map to original image\.| converted from \S+ to \S+\.)\]$/;
const IMAGE_NOTE_OMITTED = /^\[Image omitted: [^\]]*\]$/;

function withoutImageNotes(text) {
  const at = text.lastIndexOf("\n\n");
  if (at < 0) return text;
  const notes = text.slice(at + 2).split("\n");
  if (!notes.every((line) => IMAGE_NOTE_FOR_MODEL.test(line) || IMAGE_NOTE_OMITTED.test(line))) return text;
  return detachSlice(text, 0, at);
}

const PERSONA_WRAPPER = /^<pipi-persona\b[^>]*>[\s\S]*?<\/pipi-persona>\s*/;
const CAPABILITIES_UPDATE_WRAPPER = /^<pipi-capabilities-update\b[^>]*>[\s\S]*?<\/pipi-capabilities-update>\s*/;
const MEMORY_CONTEXT_WRAPPER = /<pipi-memory-context\b[^>]*>[\s\S]*?<\/pipi-memory-context>\s*/g;
const MEMORY_CONTEXT_OPEN = /^\s*<pipi-memory-context\b[^>]*>\s*/;
const MEMORY_CONTEXT_CLOSE = /\s*<\/pipi-memory-context>\s*$/;
const MEMORY_CONTEXT_TRUNCATED = /^\s*<pipi-memory-context\b[^>]*$/;
const GROUP_WRAPPER = /^<pipi-group\b[^>]*>([\s\S]*?)<\/pipi-group>\s*/;
const PIPI_MESSAGE_WRAPPER = /<pipi-message\b[^>]*>([\s\S]*?)<\/pipi-message>/g;
const PIPI_EVENT_WRAPPER = /<pipi-event\b[^>]*>([\s\S]*?)<\/pipi-event>/g;
const PIPI_MESSAGE_OPEN = /^\s*<pipi-message\b[^>]*>\s*/;
const PIPI_MESSAGE_CLOSE = /\s*<\/pipi-message>\s*$/;
const PIPI_EVENT_OPEN = /^\s*<pipi-event\b[^>]*>\s*/;
const PIPI_EVENT_CLOSE = /\s*<\/pipi-event>\s*$/;
const PIPI_MESSAGE_TRUNCATED = /^\s*<pipi-message\b[^>]*$/;
const PIPI_EVENT_TRUNCATED = /^\s*<pipi-event\b[^>]*$/;

function xmlAttrValue(attrText, name) {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i");
  const match = re.exec(String(attrText ?? ""));
  return match ? (match[1] ?? match[2] ?? "").trim() : "";
}

/**
 * Classifies evidence provenance BEFORE stripping protocol shells so
 * `<pipi-event>` automation wakes and `<pipi-message>` subagent reports are
 * never misfiled as direct human instructions.
 */
export function classifyMessageSourceKind(rawText, role = "user", meta = {}) {
  const explicit = cleanOptionalText(meta?.sourceKind ?? meta?.source_kind);
  if (explicit && MEMORY_SOURCE_KINDS.has(explicit)) return explicit;
  let inspected = String(rawText ?? "");
  for (let round = 0; round < 3; round++) {
    const before = inspected;
    inspected = inspected
      .replace(PERSONA_WRAPPER, "")
      .replace(CAPABILITIES_UPDATE_WRAPPER, "")
      .replace(MEMORY_CONTEXT_WRAPPER, "")
      .trimStart();
    if (inspected === before) break;
  }
  if (/^\s*<pipi-event\b/i.test(inspected) || /<pipi-event\b[^>]*>/i.test(inspected)) {
    return "automation";
  }
  const msgTag = /^\s*<pipi-message\b([^>]*)>/i.exec(inspected) || /<pipi-message\b([^>]*)>/i.exec(inspected);
  if (msgTag) {
    const from = xmlAttrValue(msgTag[1], "from").toLowerCase();
    const agent = xmlAttrValue(msgTag[1], "agent").toLowerCase();
    const title = xmlAttrValue(msgTag[1], "title").toLowerCase();
    if (from === "user") return "user";
    if (from === "automation" || from === "trigger" || from === "webhook" || agent === "automation" || agent === "trigger" || agent === "webhook" || title === "automation") {
      return "automation";
    }
    return "subagent";
  }
  const groupTag = /^\s*<pipi-group\b[^>]*>([\s\S]*?)<\/pipi-group>/i.exec(inspected);
  if (groupTag) {
    if (role === "assistant") return "assistant";
    if (/(?:^|\n)Handoff message:\n/.test(groupTag[1])) return "subagent";
    return "user";
  }
  if (role === "assistant") return "assistant";
  return "user";
}

function groupEnvelopeBody(body) {
  const labelled = /(?:^|\n)(?:User message|Handoff message):\n([\s\S]*)$/.exec(body);
  return labelled ? labelled[1] : body;
}

function stripProtocolShells(text) {
  let out = String(text ?? "");
  for (let round = 0; round < 4; round++) {
    const before = out;
    out = out.replace(PERSONA_WRAPPER, "");
    out = out.replace(CAPABILITIES_UPDATE_WRAPPER, "");
    out = out.replace(MEMORY_CONTEXT_WRAPPER, "");
    out = out.replace(GROUP_WRAPPER, (_tag, body) => `${groupEnvelopeBody(body).trim()}\n`);
    out = out.replace(PIPI_MESSAGE_WRAPPER, (_tag, body) => body.trim());
    out = out.replace(PIPI_EVENT_WRAPPER, (_tag, body) => body.trim());
    out = out.replace(MEMORY_CONTEXT_OPEN, "").replace(MEMORY_CONTEXT_CLOSE, "");
    if (MEMORY_CONTEXT_TRUNCATED.test(out)) out = "";
    out = out.replace(PIPI_MESSAGE_OPEN, "").replace(PIPI_MESSAGE_CLOSE, "");
    if (PIPI_MESSAGE_TRUNCATED.test(out)) out = "";
    out = out.replace(PIPI_EVENT_OPEN, "").replace(PIPI_EVENT_CLOSE, "");
    if (PIPI_EVENT_TRUNCATED.test(out)) out = "";
    if (out === before) break;
  }
  return out;
}

function stripInlineImageBytes(text) {
  return String(text)
    .replace(/!\[[^\]]*\]\(\s*data:image\/[a-z0-9.+-]+;base64,[^)\s]+\s*\)/gi, "")
    .replace(/data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=]+/gi, "");
}

function contentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  const walk = (blocks) => {
    if (!Array.isArray(blocks)) return;
    for (const block of blocks) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
      else if ((block.type === "tool_result" || block.type === "toolResult" || block.type === "content") && Array.isArray(block.content)) walk(block.content);
    }
  };
  walk(content);
  return parts.join("\n");
}

function cleanIndexedText(input) {
  const withoutProtocol = stripProtocolShells(input);
  const withoutImages = stripInlineImageBytes(withoutImageNotes(withoutProtocol));
  return truncateUtf8(withoutImages.replace(/[ \t]+\n/g, "\n").trim(), MESSAGE_TEXT_BYTES);
}

function truncateUtf8(text, maxBytes) {
  const value = String(text ?? "");
  const limit = Math.max(0, Math.floor(Number(maxBytes) || 0));
  const buffer = Buffer.from(value, "utf8");
  if (buffer.length <= limit) return detachString(value);
  if (!limit) return "";
  let end = Math.min(limit, buffer.length);
  while (end > 0 && end < buffer.length && (buffer[end] & 0xc0) === 0x80) end--;
  return buffer.subarray(0, end).toString("utf8");
}

function timestampMs(record, message, fallback) {
  for (const value of [record?.timestamp, message?.timestamp]) {
    if (typeof value === "number" && Number.isFinite(value)) return Math.round(value);
    if (typeof value === "string") {
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return Math.round(fallback);
}

function lineMessageId(sessionId, lineNumber) {
  return `s_${sha256(sessionId).slice(0, 16)}_${String(lineNumber).padStart(12, "0")}`;
}

const ROLE_KEY_BYTES = Buffer.from('"role"', "utf8");
const ROLE_USER_BYTES = Buffer.from('"user"', "utf8");
const ROLE_ASSISTANT_BYTES = Buffer.from('"assistant"', "utf8");
const SESSION_INFO_BYTES = Buffer.from('"session_info"', "utf8");

function transcriptLineMayBeRelevant(line) {
  if (!line.length) return false;
  if (line.includes(SESSION_INFO_BYTES)) return true;
  if (!line.includes(ROLE_KEY_BYTES)) return false;
  return line.includes(ROLE_USER_BYTES) || line.includes(ROLE_ASSISTANT_BYTES);
}

function parseTranscriptLine(line) {
  if (!transcriptLineMayBeRelevant(line)) return { prefiltered: true, parsed: false, record: null };
  const source = line.toString("utf8");
  if (!source.trim()) return { prefiltered: false, parsed: false, record: null };
  try {
    return { prefiltered: false, parsed: true, record: JSON.parse(source) };
  } catch {
    return { prefiltered: false, parsed: false, record: null };
  }
}

function formatVisiblePersonaIds(ids) {
  if (!Array.isArray(ids)) return null;
  const clean = [...new Set(ids.map((id) => cleanOptionalText(id)).filter(Boolean))].sort();
  return clean.length ? `|${clean.join("|")}|` : null;
}

function transcriptRowFromRecord(record, sessionId, lineNumber, agentId, fallbackAt, sessionPersonaId = null) {
  if (record?.type !== "message" || !record.message || typeof record.message !== "object") return null;
  const message = record.message;
  if (!MESSAGE_ROLES.has(message.role)) return null;
  const rawText = contentText(message.content);
  const sourceKind = classifyMessageSourceKind(rawText, message.role, {
    sourceKind: message.sourceKind ?? message.source_kind,
    senderPersonaId: message.senderPersonaId,
  });
  const text = cleanIndexedText(rawText);
  if (!text) return null;
  return {
    id: lineMessageId(sessionId, lineNumber),
    session_id: sessionId,
    group_id: null,
    role: message.role,
    sender: cleanOptionalText(message.sender ?? message.senderName ?? message.senderPersonaId ?? (message.role === "assistant" ? agentId : undefined)),
    sender_persona_id: cleanOptionalText(message.senderPersonaId),
    source_kind: sourceKind,
    recipient_persona_id: cleanOptionalText(message.recipientPersonaId ?? sessionPersonaId),
    visible_persona_ids: null,
    text_hash: messageTextHash(text),
    text,
    at: timestampMs(record, message, fallbackAt),
  };
}

function resolveSessionProject(project, cwd) {
  const explicit = normalizeProjectKey(project);
  if (explicit) return explicit;
  return normalizeProjectKey(cwd);
}

function upsertSessionMetadata(db, { sessionId, title, personaId, agentId, cwd, project, filePath, stat }) {
  prepareCached(
    db,
    "upsertSessionMetadata",
    `INSERT INTO indexed_sessions
     (session_id, title, persona_id, agent_id, cwd, project, file_path, file_mtime, file_size, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(session_id) DO UPDATE SET
       title = excluded.title,
       persona_id = excluded.persona_id,
       agent_id = excluded.agent_id,
       cwd = excluded.cwd,
       project = excluded.project,
       file_path = excluded.file_path,
       file_mtime = excluded.file_mtime,
       file_size = excluded.file_size,
       updated_at = excluded.updated_at`,
  ).run(
    sessionId,
    cleanOptionalText(title),
    cleanOptionalText(personaId),
    cleanOptionalText(agentId),
    cleanOptionalText(cwd),
    resolveSessionProject(project, cwd),
    cleanOptionalText(filePath),
    stat?.mtimeMs ?? 0,
    stat?.size ?? 0,
    nowMs(),
  );
}

function upsertSessionIndexState(db, { sessionId, title, personaId, agentId, cwd, project, filePath, stat, indexedOffset, indexedLines, headerHash }) {
  prepareCached(
    db,
    "upsertSessionIndexState",
    `INSERT INTO indexed_sessions
     (session_id, title, persona_id, agent_id, cwd, project, file_path, file_mtime, file_size, indexed_offset, indexed_lines, header_hash, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(session_id) DO UPDATE SET
       title = excluded.title,
       persona_id = excluded.persona_id,
       agent_id = excluded.agent_id,
       cwd = excluded.cwd,
       project = excluded.project,
       file_path = excluded.file_path,
       file_mtime = excluded.file_mtime,
       file_size = excluded.file_size,
       indexed_offset = excluded.indexed_offset,
       indexed_lines = excluded.indexed_lines,
       header_hash = excluded.header_hash,
       updated_at = excluded.updated_at`,
  ).run(
    sessionId,
    cleanOptionalText(title),
    cleanOptionalText(personaId),
    cleanOptionalText(agentId),
    cleanOptionalText(cwd),
    resolveSessionProject(project, cwd),
    cleanOptionalText(filePath),
    stat?.mtimeMs ?? 0,
    stat?.size ?? 0,
    Math.max(0, Math.floor(Number(indexedOffset) || 0)),
    Math.max(0, Math.floor(Number(indexedLines) || 0)),
    String(headerHash || ""),
    nowMs(),
  );
}

function transact(db, work) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {}
    throw error;
  }
}

async function readTranscriptHeader(file, size) {
  if (!size) return Buffer.alloc(0);
  const length = Math.min(TRANSCRIPT_HEADER_BYTES, size);
  const buffer = Buffer.allocUnsafe(length);
  const handle = await fs.promises.open(file, "r");
  try {
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await handle.read(buffer, offset, length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    return buffer.subarray(0, offset);
  } finally {
    try {
      await handle.close();
    } catch {}
  }
}

/**
 * Streams newline-delimited bytes in bounded chunks. `offset` is the last
 * durable newline boundary: a trailing partial line is parsed for convenience
 * but deliberately not folded into the durable offset, so a later append can
 * re-read just that partial tail instead of the whole transcript.
 */
async function scanTranscriptLines(file, { start, end, firstLine, onLine }) {
  const handle = await fs.promises.open(file, "r");
  try {
    let position = Math.max(0, Math.floor(Number(start) || 0));
    const limit = Math.max(position, Math.floor(Number(end) || 0));
    let lineNumber = Math.max(0, Math.floor(Number(firstLine) || 0));
    let durableOffset = position;
    let pending = [];
    let pendingBytes = 0;
    let bytesReadTotal = 0;
    while (position < limit) {
      const length = Math.min(TRANSCRIPT_READ_BYTES, limit - position);
      const chunk = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(chunk, 0, length, position);
      if (!bytesRead) break;
      const used = chunk.subarray(0, bytesRead);
      let pieceStart = 0;
      let newline = used.indexOf(0x0a, pieceStart);
      while (newline !== -1) {
        let line;
        if (!pending.length) {
          line = used.subarray(pieceStart, newline);
        } else {
          if (newline > pieceStart) {
            const piece = Buffer.from(used.subarray(pieceStart, newline));
            pending.push(piece);
            pendingBytes += piece.length;
          }
          line = Buffer.concat(pending, pendingBytes);
        }
        await onLine(line, lineNumber, true);
        lineNumber++;
        durableOffset = position + newline + 1;
        pending = [];
        pendingBytes = 0;
        pieceStart = newline + 1;
        newline = used.indexOf(0x0a, pieceStart);
      }
      if (pieceStart < bytesRead) {
        const piece = Buffer.from(used.subarray(pieceStart, bytesRead));
        pending.push(piece);
        pendingBytes += piece.length;
      }
      position += bytesRead;
      bytesReadTotal += bytesRead;
    }
    if (pendingBytes) await onLine(Buffer.concat(pending, pendingBytes), lineNumber, false);
    return { offset: durableOffset, lines: lineNumber, bytesRead: bytesReadTotal, complete: position === limit };
  } finally {
    try {
      await handle.close();
    } catch {}
  }
}

function sameIndexedMessage(left, right) {
  return (
    left.role === right.role &&
    left.sender === right.sender &&
    (left.sender_persona_id ?? null) === (right.sender_persona_id ?? null) &&
    (left.source_kind ?? "user") === (right.source_kind ?? "user") &&
    (left.recipient_persona_id ?? null) === (right.recipient_persona_id ?? null) &&
    (left.visible_persona_ids ?? null) === (right.visible_persona_ids ?? null) &&
    (left.text_hash ?? null) === (right.text_hash ?? null) &&
    left.text === right.text &&
    Number(left.at) === Number(right.at)
  );
}

function upsertIndexedMessage(db, row) {
  prepareCached(
    db,
    "upsertIndexedMessage",
    `INSERT INTO indexed_messages
     (id, session_id, group_id, role, sender, sender_persona_id, source_kind, recipient_persona_id, visible_persona_ids, text_hash, text, at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       session_id = excluded.session_id,
       group_id = excluded.group_id,
       role = excluded.role,
       sender = excluded.sender,
       sender_persona_id = excluded.sender_persona_id,
       source_kind = excluded.source_kind,
       recipient_persona_id = excluded.recipient_persona_id,
       visible_persona_ids = excluded.visible_persona_ids,
       text_hash = excluded.text_hash,
       text = excluded.text,
       at = excluded.at`,
  ).run(
    row.id,
    row.session_id,
    row.group_id,
    row.role,
    row.sender,
    row.sender_persona_id ?? null,
    row.source_kind ?? (row.role === "assistant" ? "assistant" : "user"),
    row.recipient_persona_id ?? null,
    row.visible_persona_ids ?? null,
    row.text_hash ?? messageTextHash(row.text),
    row.text,
    row.at,
  );
}

async function scanFullTranscript(db, { sessionId, title, personaId, agentId, cwd, project, filePath, stat, headerHash }) {
  const table = `memory_scan_${crypto.randomBytes(8).toString("hex")}`;
  db.exec(
    `CREATE TEMP TABLE ${table} (
       seq INTEGER PRIMARY KEY,
       id TEXT NOT NULL UNIQUE,
       role TEXT NOT NULL,
       sender TEXT,
       sender_persona_id TEXT,
       source_kind TEXT NOT NULL DEFAULT 'user',
       recipient_persona_id TEXT,
       visible_persona_ids TEXT,
       text_hash TEXT,
       text TEXT NOT NULL,
       at INTEGER NOT NULL
     )`,
  );
  let transcriptTitle = cleanOptionalText(title);
  let prefiltered = 0;
  let scannedLines = 0;
  let scannedMessages = 0;
  let insertScan;
  try {
    insertScan = db.prepare(`INSERT INTO ${table} (seq, id, role, sender, sender_persona_id, source_kind, recipient_persona_id, visible_persona_ids, text_hash, text, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const batch = [];
    const flush = () => {
      if (!batch.length) return;
      transact(db, () => {
        for (const row of batch) {
          insertScan.run(
            row.lineNumber,
            row.id,
            row.role,
            row.sender,
            row.sender_persona_id ?? null,
            row.source_kind ?? "user",
            row.recipient_persona_id ?? null,
            row.visible_persona_ids ?? null,
            row.text_hash ?? null,
            row.text,
            row.at,
          );
        }
      });
      batch.length = 0;
    };
    const scan = await scanTranscriptLines(filePath, {
      start: 0,
      end: stat.size,
      firstLine: 0,
      onLine: (line, lineNumber) => {
        scannedLines++;
        const parsed = parseTranscriptLine(line);
        if (parsed.prefiltered) {
          prefiltered++;
          return;
        }
        const record = parsed.record;
        if (!transcriptTitle && record?.type === "session_info" && typeof record.name === "string" && record.name.trim()) transcriptTitle = record.name.trim();
        const row = transcriptRowFromRecord(record, sessionId, lineNumber, agentId, stat.mtimeMs, personaId);
        if (!row) return;
        row.lineNumber = lineNumber;
        batch.push(row);
        scannedMessages++;
        if (batch.length >= SCAN_BATCH_ROWS) flush();
      },
    });
    flush();
    if (!scan.complete) throw new Error("transcript changed while it was being scanned");

    const merged = transact(db, () => {
      const existingById = prepareCached(
        db,
        "indexedMessageById",
        "SELECT id, role, sender, sender_persona_id, source_kind, recipient_persona_id, visible_persona_ids, text_hash, text, at FROM indexed_messages WHERE id = ?",
      );
      const scanRows = db.prepare(`SELECT id, role, sender, sender_persona_id, source_kind, recipient_persona_id, visible_persona_ids, text_hash, text, at FROM ${table} ORDER BY seq`);
      const deleteStale = db.prepare(`DELETE FROM indexed_messages WHERE session_id = ? AND id NOT IN (SELECT id FROM ${table})`);
      try {
        let inserted = 0;
        let updated = 0;
        for (const row of scanRows.iterate()) {
          const old = plain(existingById.get(row.id));
          if (!old) inserted++;
          else if (!sameIndexedMessage(old, row)) updated++;
          else continue;
          upsertIndexedMessage(db, { ...row, session_id: sessionId, group_id: null });
        }
        const deleteInfo = deleteStale.run(sessionId);
        upsertSessionIndexState(db, {
          sessionId,
          title: transcriptTitle,
          personaId,
          agentId,
          cwd,
          project,
          filePath,
          stat,
          indexedOffset: scan.offset,
          indexedLines: scan.lines,
          headerHash,
        });
        return { inserted, updated, deleted: Number(deleteInfo.changes) || 0 };
      } finally {
        closeStatement(scanRows);
        closeStatement(deleteStale);
      }
    });
    return { ...merged, messages: scannedMessages, prefiltered, lines: scannedLines, scannedBytes: scan.bytesRead };
  } finally {
    closeStatement(insertScan);
    try {
      db.exec(`DROP TABLE IF EXISTS ${table}`);
    } catch {}
  }
}

async function scanIncrementalTranscript(db, { sessionId, title, personaId, agentId, cwd, project, filePath, stat, headerHash, prior }) {
  let transcriptTitle = cleanOptionalText(title) ?? cleanOptionalText(prior.title);
  let prefiltered = 0;
  let scannedLines = 0;
  const operations = [];
  const counts = { inserted: 0, updated: 0, deleted: 0 };
  const flush = () => {
    if (!operations.length) return;
    transact(db, () => {
      const existingById = prepareCached(
        db,
        "indexedMessageById",
        "SELECT id, role, sender, sender_persona_id, source_kind, recipient_persona_id, visible_persona_ids, text_hash, text, at FROM indexed_messages WHERE id = ?",
      );
      const remove = prepareCached(db, "deleteIndexedMessageById", "DELETE FROM indexed_messages WHERE id = ?");
      for (const operation of operations) {
        if (operation.deleteId) {
          const info = remove.run(operation.deleteId);
          counts.deleted += Number(info.changes) || 0;
          continue;
        }
        const row = operation.row;
        const old = plain(existingById.get(row.id));
        if (!old) counts.inserted++;
        else if (!sameIndexedMessage(old, row)) counts.updated++;
        else continue;
        upsertIndexedMessage(db, row);
      }
    });
    operations.length = 0;
  };
  const scan = await scanTranscriptLines(filePath, {
    start: Number(prior.indexed_offset) || 0,
    end: stat.size,
    firstLine: Number(prior.indexed_lines) || 0,
    onLine: (line, lineNumber, complete) => {
      scannedLines++;
      const parsed = parseTranscriptLine(line);
      if (parsed.prefiltered) prefiltered++;
      const record = parsed.record;
      if (!transcriptTitle && record?.type === "session_info" && typeof record.name === "string" && record.name.trim()) transcriptTitle = record.name.trim();
      const row = transcriptRowFromRecord(record, sessionId, lineNumber, agentId, stat.mtimeMs, personaId);
      if (row) operations.push({ row });
      else if (complete || parsed.parsed) operations.push({ deleteId: lineMessageId(sessionId, lineNumber) });
      if (operations.length >= SCAN_BATCH_ROWS) flush();
    },
  });
  flush();
  if (!scan.complete) throw new Error("transcript changed while it was being scanned");
  transact(db, () => {
    upsertSessionIndexState(db, {
      sessionId,
      title: transcriptTitle,
      personaId,
      agentId,
      cwd,
      project,
      filePath,
      stat,
      indexedOffset: scan.offset,
      indexedLines: scan.lines,
      headerHash,
    });
  });
  const messages = Number(
    prepareCached(db, "countSessionMessages", "SELECT COUNT(*) AS count FROM indexed_messages WHERE session_id = ?").get(sessionId)?.count,
  ) || 0;
  return { ...counts, messages, prefiltered, lines: scannedLines, scannedBytes: scan.bytesRead };
}

/**
 * Indexes one Pi/external session JSONL transcript. `(mtime, size)` equality
 * is the zero-I/O fast path. A same-header append reads only bytes after the
 * durable `indexed_offset`; truncation or a changed 4 KB header falls back to
 * a bounded streaming rescan and an exact temp-table reconciliation.
 */
export async function indexSessionTranscript(db, { sessionId, title, personaId, agentId, cwd, project, filePath } = {}) {
  const sid = cleanRequiredText(typeof sessionId === "string" ? sessionId : "", "sessionId");
  const file = cleanRequiredText(typeof filePath === "string" ? filePath : "", "filePath");
  let stat;
  try {
    stat = await fs.promises.stat(file);
  } catch {
    return { sessionId: sid, filePath: file, missing: true, skipped: false, messages: 0, inserted: 0, updated: 0, deleted: 0 };
  }
  const resolvedProject = resolveSessionProject(project, cwd);
  const prior = plain(prepareCached(db, "indexedSessionById", "SELECT * FROM indexed_sessions WHERE session_id = ?").get(sid));
  const unchanged =
    prior &&
    prior.file_path === file &&
    Number(prior.file_size) === stat.size &&
    Math.abs(Number(prior.file_mtime) - stat.mtimeMs) < 0.001;
  if (unchanged) {
    const metadataChanged =
      (prior.title ?? null) !== cleanOptionalText(title) ||
      (prior.persona_id ?? null) !== cleanOptionalText(personaId) ||
      (prior.agent_id ?? null) !== cleanOptionalText(agentId) ||
      (prior.cwd ?? null) !== cleanOptionalText(cwd) ||
      (prior.project ?? null) !== resolvedProject;
    if (metadataChanged) upsertSessionMetadata(db, { sessionId: sid, title, personaId, agentId, cwd, project: resolvedProject, filePath: file, stat });
    return { sessionId: sid, filePath: file, missing: false, skipped: true, messages: 0, inserted: 0, updated: 0, deleted: 0, bytes: stat.size, prefiltered: 0, lines: 0 };
  }

  const header = await readTranscriptHeader(file, stat.size);
  const headerHash = sha256Buffer(header);
  const indexedOffset = Math.max(0, Number(prior?.indexed_offset) || 0);
  const priorHeaderBytes = Math.min(TRANSCRIPT_HEADER_BYTES, Math.max(0, Number(prior?.file_size) || 0));
  const priorPrefix = header.subarray(0, Math.min(priorHeaderBytes, header.length));
  const headerUnchanged =
    Boolean(prior) && header.length >= priorHeaderBytes && sha256Buffer(priorPrefix) === String(prior?.header_hash || "");
  const appendOnly = Boolean(prior) && prior.file_path === file && stat.size >= indexedOffset && headerUnchanged;
  const scanned = appendOnly
    ? await scanIncrementalTranscript(db, { sessionId: sid, title, personaId, agentId, cwd, project: resolvedProject, filePath: file, stat, headerHash, prior })
    : await scanFullTranscript(db, { sessionId: sid, title, personaId, agentId, cwd, project: resolvedProject, filePath: file, stat, headerHash });
  noteIndexedWrites(db, scanned.inserted + scanned.updated + scanned.deleted);
  return {
    sessionId: sid,
    filePath: file,
    missing: false,
    skipped: false,
    messages: scanned.messages,
    inserted: scanned.inserted,
    updated: scanned.updated,
    deleted: scanned.deleted,
    bytes: stat.size,
    prefiltered: scanned.prefiltered,
    lines: scanned.lines,
    scannedBytes: scanned.scannedBytes,
    incremental: appendOnly,
  };
}

/** Indexes one group timeline message idempotently under its stable content id. */
export function indexGroupMessage(db, { groupId, message, memberPersonaIds, recipientPersonaId } = {}) {
  const gid = cleanRequiredText(typeof groupId === "string" ? groupId : "", "groupId");
  if (!message || typeof message !== "object") throw new Error("message is required");
  if (!MESSAGE_ROLES.has(message.role)) throw new Error("group message role must be user or assistant");
  const rawText = typeof message.text === "string" ? message.text : contentText(message.content);
  const sourceKind = classifyMessageSourceKind(rawText, message.role, {
    sourceKind: message.sourceKind ?? message.source_kind,
    senderPersonaId: message.senderPersonaId,
    isGroup: true,
  });
  const text = cleanIndexedText(rawText);
  if (!text) return { indexed: false, reason: "empty", groupId: gid };
  const key = typeof message.id === "string" && message.id.trim() ? message.id.trim() : sha256(`${message.at ?? ""}\0${message.senderPersonaId ?? ""}\0${text}`);
  const id = `g_${sha256(`${gid}\0${key}`).slice(0, 24)}`;
  const at = typeof message.at === "number" && Number.isFinite(message.at) ? Math.round(message.at) : nowMs();
  const sender = cleanOptionalText(message.senderName ?? message.senderPersonaId ?? message.sender);
  const senderPersonaId = cleanOptionalText(message.senderPersonaId);
  const recipient = cleanOptionalText(recipientPersonaId ?? message.recipientPersonaId ?? message.targetPersonaId);
  const rawMembers = Array.isArray(memberPersonaIds)
    ? memberPersonaIds
    : Array.isArray(message.visiblePersonaIds)
      ? message.visiblePersonaIds
      : Array.isArray(message.memberPersonaIds)
        ? message.memberPersonaIds
        : [];
  const visibleIds = formatVisiblePersonaIds([...rawMembers, senderPersonaId, recipient].filter(Boolean));
  const row = {
    id,
    session_id: `group:${gid}`,
    group_id: gid,
    role: message.role,
    sender,
    sender_persona_id: senderPersonaId,
    source_kind: sourceKind,
    recipient_persona_id: recipient,
    visible_persona_ids: visibleIds,
    text_hash: messageTextHash(text),
    text,
    at,
  };
  const existing = plain(
    prepareCached(
      db,
      "indexedMessageById",
      "SELECT id, role, sender, sender_persona_id, source_kind, recipient_persona_id, visible_persona_ids, text_hash, text, at FROM indexed_messages WHERE id = ?",
    ).get(id),
  );
  if (!existing || !sameIndexedMessage(existing, row)) {
    upsertIndexedMessage(db, row);
    noteIndexedWrites(db, 1);
  }
  return { indexed: true, id, groupId: gid, sourceKind, bytes: Buffer.byteLength(text, "utf8") };
}

// ── Agent-readable schema card ──────────────────────────────────────────────

/** Concise schema and the three highest-frequency read-only SQL recipes. */
export function describeMemorySchema() {
  return {
    ddl: [
      "memories(id TEXT PK, persona_id, scope global|persona|project, project, kind preference|decision|fact|thread|person, title, content, tags, pinned 0|1, source_session_id, source_kind user|assistant|subagent|automation, source_message_id, source_group_id, supersedes_id, superseded_at, superseded_by, created_at, updated_at, archived_at)",
      "memories_fts(id UNINDEXED, title, content, tags) FTS5 external content over memories, unicode61 remove_diacritics 1",
      "indexed_sessions(session_id TEXT PK, title, persona_id, agent_id, cwd, project, file_path, file_mtime, file_size, indexed_offset, indexed_lines, header_hash, updated_at)",
      "indexed_messages(id TEXT PK, session_id, group_id, role user|assistant, sender, sender_persona_id, source_kind user|assistant|subagent|automation, recipient_persona_id, visible_persona_ids, text_hash, text <= 8KB, at)",
      "excluded_sources(id TEXT PK, persona_id, memory_id, source_message_id, source_session_id, source_group_id, text_hash, created_at)",
      "messages_fts(id UNINDEXED, session_id UNINDEXED, group_id UNINDEXED, text) FTS5 external content over indexed_messages",
    ].join("\n"),
    examples: [
      `SELECT m.id, m.title, m.kind, m.source_kind, m.updated_at, snippet(memories_fts, 2, '', '', '…', 20) AS snippet
       FROM memories_fts JOIN memories m ON m.rowid = memories_fts.rowid
       WHERE memories_fts MATCH 'sqlite' AND m.archived_at IS NULL AND m.superseded_at IS NULL
       ORDER BY bm25(memories_fts) LIMIT 10`,
      `SELECT im.role, im.sender, im.source_kind, im.at, snippet(messages_fts, 3, '', '', '…', 24) AS snippet, s.title AS session_title
       FROM messages_fts
       JOIN indexed_messages im ON im.rowid = messages_fts.rowid
       LEFT JOIN indexed_sessions s ON s.session_id = im.session_id
       WHERE messages_fts MATCH 'DatabaseSync'
       ORDER BY bm25(messages_fts) LIMIT 10`,
      `SELECT id, title, kind, project, supersedes_id, updated_at FROM memories
       WHERE pinned = 1 AND archived_at IS NULL AND superseded_at IS NULL
       ORDER BY updated_at DESC LIMIT 30`,
    ],
    notes: [
      "queryMemorySql accepts one read-only SELECT/WITH/EXPLAIN or PRAGMA table_info statement and enforces row/byte caps.",
      "memories.archived_at IS NULL AND superseded_at IS NULL means current active version; trace history via supersedes_id/superseded_by.",
      "excluded_sources records forgotten/stopped sources that remain excluded from default search even after re-indexing.",
    ],
  };
}
