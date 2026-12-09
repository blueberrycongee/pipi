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
const DEFAULT_PINNED_BYTES = 3072;
const DEFAULT_PINNED_LIMIT = 30;
const DEFAULT_SEARCH_LIMIT = 20;
const MEMORY_ID_BYTES = 12;
const SCHEMA_VERSION = 2;
const TRANSCRIPT_READ_BYTES = 128 * 1024;
const TRANSCRIPT_HEADER_BYTES = 4 * 1024;
const MESSAGE_LIKE_SCAN_LIMIT = 5000;
const DEFAULT_MAX_MESSAGES = 30_000;
const DEFAULT_MAX_AGE_DAYS = 90;
const PRUNE_WRITE_THRESHOLD = 200;
const SCAN_BATCH_ROWS = 200;
const DETACH_PARENT_MIN_CHARS = 4096;

const MEMORY_SCOPES = new Set(["global", "persona", "project"]);
const MEMORY_KINDS = new Set(["preference", "decision", "fact", "thread", "person"]);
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
  text TEXT NOT NULL,
  at INTEGER NOT NULL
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

function ensureIndexedSessionColumns(db) {
  const columnsStatement = db.prepare("PRAGMA table_info(indexed_sessions)");
  let columns;
  try {
    columns = new Set(columnsStatement.all().map((row) => row.name));
  } finally {
    closeStatement(columnsStatement);
  }
  for (const [column, ddl] of [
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
  if (!columns.has("sender_persona_id")) db.exec("ALTER TABLE indexed_messages ADD COLUMN sender_persona_id TEXT");
}

function initializeMemoryDb(db) {
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec("PRAGMA busy_timeout = 3000");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA cache_size = -4000");
  db.exec("PRAGMA mmap_size = 0");
  db.exec("PRAGMA temp_store = FILE");
  db.exec("PRAGMA journal_size_limit = 8388608");
  db.exec(SCHEMA_SQL);
  ensureIndexedSessionColumns(db);
  ensureIndexedMessageColumns(db);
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

/**
 * Runs one controlled read-only query and materializes a plain JSON-safe result
 * with row and total-serialized-byte ceilings. The validator is deliberately
 * conservative: SELECT/WITH/EXPLAIN and `PRAGMA table_info(...)` pass;
 * mutations, attaches, transactions and multi-statement input fail before
 * SQLite is ever asked to prepare them.
 */
export function queryMemorySql(db, sql, { maxRows = DEFAULT_SQL_ROWS, maxBytes = DEFAULT_SQL_BYTES, params } = {}) {
  validateReadOnlySql(sql);
  const rowLimit = clampPositiveInteger(maxRows, DEFAULT_SQL_ROWS, 10_000);
  const byteLimit = clampPositiveInteger(maxBytes, DEFAULT_SQL_BYTES, 1024 * 1024);
  const bindParams = cleanSqlParams(params);
  let statement;
  let iterator;
  const rows = [];
  let bytes = 2; // JSON array brackets.
  let truncated = false;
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

function inputValue(input, existing, camel, snake, fallback) {
  if (hasOwn(input, camel)) return input[camel];
  if (hasOwn(input, snake)) return input[snake];
  if (existing) return existing[snake];
  return fallback;
}

function memoryById(db, id) {
  return plain(prepareCached(db, "memoryById", "SELECT rowid, * FROM memories WHERE id = ?").get(id));
}

/**
 * Creates a memory, or updates the row with `input.id` when it already exists.
 * Omitted fields are preserved on update; pass `null` for `project` or
 * `sourceSessionId` to clear them.
 */
export function rememberMemory(db, input = {}) {
  const idInput = typeof input.id === "string" && input.id.trim() ? input.id.trim() : undefined;
  const id = idInput || `mem_${crypto.randomBytes(MEMORY_ID_BYTES).toString("hex")}`;
  const existing = idInput ? memoryById(db, id) : undefined;
  const scope = cleanEnum(inputValue(input, existing, "scope", "scope", "persona"), MEMORY_SCOPES, "scope");
  const kind = cleanEnum(inputValue(input, existing, "kind", "kind", "fact"), MEMORY_KINDS, "kind");
  const personaFallback = scope === "global" ? "global" : "default";
  const personaId = cleanOptionalText(inputValue(input, existing, "personaId", "persona_id", personaFallback)) || personaFallback;
  const title = cleanRequiredText(inputValue(input, existing, "title", "title", undefined), "memory title");
  const content = cleanRequiredText(inputValue(input, existing, "content", "content", undefined), "memory content");
  const project = cleanOptionalText(inputValue(input, existing, "project", "project", null));
  const sourceSessionId = cleanOptionalText(inputValue(input, existing, "sourceSessionId", "source_session_id", null));
  const tags = cleanTags(inputValue(input, existing, "tags", "tags", ""));
  const pinnedRaw = inputValue(input, existing, "pinned", "pinned", 0);
  const pinned = pinnedRaw === true || Number(pinnedRaw) === 1 ? 1 : 0;
  const now = nowMs();
  if (existing) {
    prepareCached(
      db,
      "updateMemory",
      `UPDATE memories
       SET persona_id = ?, scope = ?, project = ?, kind = ?, title = ?, content = ?, tags = ?, pinned = ?,
           source_session_id = ?, updated_at = ?, archived_at = NULL
       WHERE id = ?`,
    ).run(personaId, scope, project, kind, title, content, tags, pinned, sourceSessionId, now, id);
  } else {
    prepareCached(
      db,
      "insertMemory",
      `INSERT INTO memories
       (id, persona_id, scope, project, kind, title, content, tags, pinned, source_session_id, created_at, updated_at, archived_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    ).run(id, personaId, scope, project, kind, title, content, tags, pinned, sourceSessionId, now, now);
  }
  const row = memoryById(db, id);
  delete row.rowid;
  return row;
}

/** Soft-archives a memory by default, or hard-deletes it with `{ hard: true }`. */
export function forgetMemory(db, id, { hard = false } = {}) {
  const clean = cleanRequiredText(typeof id === "string" ? id : "", "memory id");
  const existing = memoryById(db, clean);
  if (!existing) return { id: clean, hard: Boolean(hard), forgotten: false };
  if (hard) {
    prepareCached(db, "deleteMemory", "DELETE FROM memories WHERE id = ?").run(clean);
    return { id: clean, hard: true, forgotten: true };
  }
  if (!existing.archived_at) {
    prepareCached(db, "archiveMemory", "UPDATE memories SET archived_at = ?, updated_at = ? WHERE id = ?").run(nowMs(), nowMs(), clean);
  }
  return { id: clean, hard: false, forgotten: true, archivedAt: memoryById(db, clean)?.archived_at ?? undefined };
}

function optionalMemoryEnum(value, allowed, name) {
  if (value === undefined || value === null || !String(value).trim()) return undefined;
  return cleanEnum(value, allowed, name);
}

function memoryListVisibility(personaId) {
  const pid = cleanOptionalText(personaId) || "default";
  return {
    sql: "(m.scope = 'global' OR m.persona_id = 'global' OR m.persona_id = ?)",
    params: [pid],
  };
}

/**
 * Lists structured memories visible to one Super Agent, plus the small set of
 * aggregate counts the memory UI needs. Visibility matches search and pinned
 * injection exactly: global rows, rows written by the shared global persona,
 * and rows owned by this persona. `total` honors the caller's filters; `stats`
 * deliberately describe the persona-visible memory range as a whole, while the
 * index counters always show the database-wide indexing footprint.
 */
export function listMemories(db, {
  personaId = "default",
  query,
  kind,
  scope,
  pinnedOnly = false,
  includeArchived = false,
  limit = 100,
  offset = 0,
} = {}) {
  const rowLimit = limit === undefined || limit === null ? 100 : clampPositiveInteger(limit, 100, 500);
  const rowOffset = offset === undefined || offset === null ? 0 : clampNonnegativeInteger(offset, 0, 100_000_000);
  const kindFilter = optionalMemoryEnum(kind, MEMORY_KINDS, "kind");
  const scopeFilter = optionalMemoryEnum(scope, MEMORY_SCOPES, "scope");
  const visibility = memoryListVisibility(personaId);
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
  if (!includeArchived) where.push("m.archived_at IS NULL");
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
       COALESCE(SUM(CASE WHEN m.archived_at IS NULL THEN 1 ELSE 0 END), 0) AS activeMemories,
       COALESCE(SUM(CASE WHEN m.pinned = 1 AND m.archived_at IS NULL THEN 1 ELSE 0 END), 0) AS pinnedMemories,
       COALESCE(SUM(CASE WHEN m.archived_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS archivedMemories
     FROM memories m
     WHERE ${visibility.sql}`,
  ).get(...visibility.params);
  const indexedSessions = Number(prepareCached(db, "countIndexedSessionsForMemoryList", "SELECT COUNT(*) AS count FROM indexed_sessions").get()?.count) || 0;
  const indexedMessages = Number(prepareCached(db, "countIndexedMessagesForMemoryList", "SELECT COUNT(*) AS count FROM indexed_messages").get()?.count) || 0;
  return {
    memories: rows,
    total,
    stats: {
      activeMemories: Number(statsRow?.activeMemories) || 0,
      pinnedMemories: Number(statsRow?.pinnedMemories) || 0,
      archivedMemories: Number(statsRow?.archivedMemories) || 0,
      indexedSessions,
      indexedMessages,
    },
  };
}

/**
 * The compact pinned-memory set a fresh persona opening may inject. Project
 * memories are included only when `options.project` names that project, so one
 * repository's pinned decisions never leak into an unrelated opening.
 */
export function listPinnedMemories(db, personaId, { maxBytes = DEFAULT_PINNED_BYTES, limit = DEFAULT_PINNED_LIMIT, project } = {}) {
  const pid = cleanOptionalText(personaId) || "default";
  const rowLimit = clampPositiveInteger(limit, DEFAULT_PINNED_LIMIT, 500);
  const byteLimit = clampPositiveInteger(maxBytes, DEFAULT_PINNED_BYTES, 1024 * 1024);
  const params = [pid, pid];
  let projectSql = "AND 0";
  if (project !== undefined && project !== null && String(project).trim()) {
    projectSql = "AND project = ?";
    params.push(String(project).trim());
  }
  const pinnedSql = `SELECT * FROM memories
       WHERE pinned = 1 AND archived_at IS NULL
         AND (
           scope = 'global'
           OR (scope = 'persona' AND (persona_id = 'global' OR persona_id = ?))
           OR (scope = 'project' AND (persona_id = 'global' OR persona_id = ?) ${projectSql})
         )
       ORDER BY updated_at DESC
       LIMIT ?`;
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

function queryTerms(query) {
  const seen = new Set();
  const terms = [];
  for (const match of String(query ?? "").matchAll(/[\p{L}\p{N}_]+/gu)) {
    const raw = match[0].slice(0, 96);
    const key = raw.toLowerCase();
    if (!raw || seen.has(key)) continue;
    seen.add(key);
    terms.push(raw);
  }
  return terms.slice(0, 24);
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

function memoryWhere({ personaId, project }) {
  const where = ["m.archived_at IS NULL"];
  const params = [];
  if (personaId) {
    where.push("(m.scope = 'global' OR m.persona_id = 'global' OR m.persona_id = ?)");
    params.push(String(personaId));
  }
  if (project) {
    where.push("m.project = ?");
    params.push(String(project));
  }
  return { sql: where.join(" AND "), params };
}

function messageWhere({ personaId, project }) {
  const where = ["1 = 1"];
  const params = [];
  if (personaId) {
    where.push("(s.persona_id = ? OR im.sender = ? OR im.group_id IS NOT NULL)");
    params.push(String(personaId), String(personaId));
  }
  if (project) {
    where.push("s.cwd = ?");
    params.push(String(project));
  }
  return { sql: where.join(" AND "), params };
}

function memoryFtsCandidates(db, terms, mode, filters, limit) {
  if (!terms.length) return new Map();
  const where = memoryWhere(filters);
  const sql = `SELECT m.rowid AS memory_rowid, m.*, bm25(memories_fts, 0.0, 8.0, 3.0, 2.0) AS rank,
              snippet(memories_fts, 2, '', '', '…', 24) AS fts_snippet
       FROM memories_fts
       JOIN memories m ON m.rowid = memories_fts.rowid
       WHERE memories_fts MATCH ? AND ${where.sql}
       ORDER BY rank ASC, m.updated_at DESC
       LIMIT ?`;
  const rows = prepareCached(db, sql)
    .all(ftsQuery(terms, mode), ...where.params, limit)
    .map(plain);
  return new Map(rows.map((row) => [row.id, row]));
}

function memoryLikeCandidates(db, terms, mode, filters, limit) {
  if (!terms.length) return new Map();
  const where = memoryWhere(filters);
  const params = [];
  const condition = likeCondition(["m.title", "m.content", "m.tags"], terms, mode, params);
  const sql = `SELECT m.rowid AS memory_rowid, m.*, 0.0 AS rank, NULL AS fts_snippet
       FROM memories m
       WHERE ${where.sql} AND (${condition})
       ORDER BY m.updated_at DESC
       LIMIT ?`;
  const rows = prepareCached(db, sql)
    .all(...where.params, ...params, limit)
    .map(plain);
  return new Map(rows.map((row) => [row.id, row]));
}

function messageFtsCandidates(db, terms, mode, filters, limit) {
  if (!terms.length) return new Map();
  const where = messageWhere(filters);
  const sql = `SELECT im.rowid AS message_rowid, im.*, s.title AS session_title, s.persona_id, s.agent_id, s.cwd,
              bm25(messages_fts, 0.0, 0.0, 0.0, 1.0) AS rank,
              snippet(messages_fts, 3, '', '', '…', 28) AS fts_snippet
       FROM messages_fts
       JOIN indexed_messages im ON im.rowid = messages_fts.rowid
       LEFT JOIN indexed_sessions s ON s.session_id = im.session_id
       WHERE messages_fts MATCH ? AND ${where.sql}
       ORDER BY rank ASC, im.at DESC
       LIMIT ?`;
  const rows = prepareCached(db, sql)
    .all(ftsQuery(terms, mode), ...where.params, limit)
    .map(plain);
  return new Map(rows.map((row) => [row.id, row]));
}

function messageLikeCandidates(db, terms, mode, filters, limit) {
  if (!terms.length) return new Map();
  const where = messageWhere(filters);
  const params = [];
  const condition = likeCondition(["im.text"], terms, mode, params);
  const sql = `SELECT im.indexed_rowid AS message_rowid, im.*, s.title AS session_title, s.persona_id, s.agent_id, s.cwd,
              0.0 AS rank, NULL AS fts_snippet
       FROM (
         SELECT rowid AS indexed_rowid, * FROM indexed_messages
         ORDER BY at DESC
         LIMIT ${MESSAGE_LIKE_SCAN_LIMIT}
       ) im
       LEFT JOIN indexed_sessions s ON s.session_id = im.session_id
       WHERE ${where.sql} AND (${condition})
       ORDER BY im.at DESC
       LIMIT ?`;
  const rows = prepareCached(db, sql)
    .all(...where.params, ...params, limit)
    .map(plain);
  return new Map(rows.map((row) => [row.id, row]));
}

function combineCandidateGroups(groups, mode) {
  if (!groups.length) return new Map();
  if (mode === "or") {
    const out = new Map();
    for (const group of groups) {
      for (const [id, row] of group) {
        const prior = out.get(id);
        out.set(id, prior ? { ...row, rank: Math.min(Number(prior.rank) || 0, Number(row.rank) || 0), fts_snippet: prior.fts_snippet || row.fts_snippet } : row);
      }
    }
    return out;
  }
  let keys = [...groups[0].keys()];
  for (const group of groups.slice(1)) keys = keys.filter((key) => group.has(key));
  const out = new Map();
  for (const key of keys) {
    let merged;
    for (const group of groups) {
      const row = group.get(key);
      if (!row) continue;
      if (!merged) merged = { ...row };
      else {
        merged.rank = (Number(merged.rank) || 0) + (Number(row.rank) || 0);
        merged.fts_snippet ||= row.fts_snippet;
      }
    }
    if (merged) out.set(key, merged);
  }
  return out;
}

function lexicalRank(row, terms, titleField, bodyField) {
  let rank = Number(row.rank) || 0;
  const title = String(row[titleField] ?? "").toLowerCase();
  const body = String(row[bodyField] ?? "").toLowerCase();
  for (const term of terms) {
    const needle = term.toLowerCase();
    if (title.includes(needle)) rank -= 0.02;
    if (body.includes(needle)) rank -= 0.004;
  }
  return rank;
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

function memoryHit(row, terms) {
  const snippet = String(row.fts_snippet || "").replace(/\s+/g, " ").trim() || makeSnippet(row.content || row.title, terms);
  return {
    source: "memory",
    id: row.id,
    persona_id: row.persona_id,
    scope: row.scope,
    project: row.project,
    kind: row.kind,
    title: row.title,
    tags: row.tags,
    pinned: row.pinned,
    at: row.updated_at,
    session_id: null,
    session_title: null,
    snippet,
    rank: lexicalRank(row, terms, "title", "content"),
  };
}

function messageHit(row, terms) {
  const snippet = String(row.fts_snippet || "").replace(/\s+/g, " ").trim() || makeSnippet(row.text, terms);
  return {
    source: "message",
    id: row.id,
    session_id: row.session_id,
    group_id: row.group_id,
    role: row.role,
    sender: row.sender,
    persona_id: row.persona_id ?? null,
    project: row.cwd ?? null,
    at: row.at,
    session_title: row.session_title ?? (row.group_id ? `Group ${row.group_id}` : null),
    snippet,
    rank: lexicalRank(row, terms, "sender", "text"),
  };
}

/**
 * Searches structured memories and indexed messages in one ranked result list.
 * Terms are extracted rather than interpolated into FTS syntax, so punctuation
 * and code symbols can never become a MATCH injection. Latin/code terms use
 * FTS5; CJK terms additionally use escaped substring matching because
 * unicode61 indexes contiguous Han text as one token. An empty AND result is
 * retried as a safe OR degradation.
 */
export function searchMemory(db, query, { personaId, project, limit = DEFAULT_SEARCH_LIMIT, includeMessages = true } = {}) {
  const terms = queryTerms(query);
  const rowLimit = clampPositiveInteger(limit, DEFAULT_SEARCH_LIMIT, 200);
  if (!terms.length) return { query: String(query ?? ""), results: [], rowCount: 0, mode: "and" };
  const latinTerms = terms.filter((term) => !isCjkTerm(term));
  const cjkTerms = terms.filter(isCjkTerm);
  const filters = { personaId, project };
  const withMessages = includeMessages !== false;
  const candidateLimit = Math.min(500, Math.max(50, rowLimit * 5));
  const run = (mode) => {
    const memoryGroups = [];
    const messageGroups = [];
    if (latinTerms.length) {
      memoryGroups.push(memoryFtsCandidates(db, latinTerms, mode, filters, candidateLimit));
      if (withMessages) messageGroups.push(messageFtsCandidates(db, latinTerms, mode, filters, candidateLimit));
    }
    if (cjkTerms.length) {
      memoryGroups.push(memoryLikeCandidates(db, cjkTerms, mode, filters, candidateLimit));
      if (withMessages) messageGroups.push(messageLikeCandidates(db, cjkTerms, mode, filters, candidateLimit));
    }
    const memoryCombined = combineCandidateGroups(memoryGroups, mode);
    const messageCombined = combineCandidateGroups(messageGroups, mode);
    return [...memoryCombined.values()].map((row) => memoryHit(row, terms)).concat(
      [...messageCombined.values()].map((row) => messageHit(row, terms)),
    );
  };
  let mode = "and";
  let results = run(mode);
  if (!results.length && terms.length > 1) {
    mode = "or";
    results = run(mode);
  }
  results.sort((a, b) => (a.rank - b.rank) || (b.at - a.at));
  results = results.slice(0, rowLimit);
  return { query: String(query ?? ""), results, rowCount: results.length, mode };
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
const GROUP_WRAPPER = /^<pipi-group\b[^>]*>([\s\S]*?)<\/pipi-group>\s*/;
const PIPI_MESSAGE_WRAPPER = /<pipi-message\b[^>]*>([\s\S]*?)<\/pipi-message>/g;
const PIPI_EVENT_WRAPPER = /<pipi-event\b[^>]*>([\s\S]*?)<\/pipi-event>/g;
const PIPI_MESSAGE_OPEN = /^\s*<pipi-message\b[^>]*>\s*/;
const PIPI_MESSAGE_CLOSE = /\s*<\/pipi-message>\s*$/;
const PIPI_EVENT_OPEN = /^\s*<pipi-event\b[^>]*>\s*/;
const PIPI_EVENT_CLOSE = /\s*<\/pipi-event>\s*$/;
const PIPI_MESSAGE_TRUNCATED = /^\s*<pipi-message\b[^>]*$/;
const PIPI_EVENT_TRUNCATED = /^\s*<pipi-event\b[^>]*$/;

function groupEnvelopeBody(body) {
  const labelled = /(?:^|\n)(?:User message|Handoff message):\n([\s\S]*)$/.exec(body);
  return labelled ? labelled[1] : body;
}

function stripProtocolShells(text) {
  let out = String(text ?? "");
  for (let round = 0; round < 4; round++) {
    const before = out;
    out = out.replace(PERSONA_WRAPPER, "");
    out = out.replace(GROUP_WRAPPER, (_tag, body) => `${groupEnvelopeBody(body).trim()}\n`);
    out = out.replace(PIPI_MESSAGE_WRAPPER, (_tag, body) => body.trim());
    out = out.replace(PIPI_EVENT_WRAPPER, (_tag, body) => body.trim());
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

function transcriptRowFromRecord(record, sessionId, lineNumber, agentId, fallbackAt) {
  if (record?.type !== "message" || !record.message || typeof record.message !== "object") return null;
  const message = record.message;
  if (!MESSAGE_ROLES.has(message.role)) return null;
  const text = cleanIndexedText(contentText(message.content));
  if (!text) return null;
  return {
    id: lineMessageId(sessionId, lineNumber),
    session_id: sessionId,
    group_id: null,
    role: message.role,
    sender: cleanOptionalText(message.sender ?? message.senderName ?? message.senderPersonaId ?? (message.role === "assistant" ? agentId : undefined)),
    sender_persona_id: cleanOptionalText(message.senderPersonaId),
    text,
    at: timestampMs(record, message, fallbackAt),
  };
}

function upsertSessionMetadata(db, { sessionId, title, personaId, agentId, cwd, filePath, stat }) {
  prepareCached(
    db,
    "upsertSessionMetadata",
    `INSERT INTO indexed_sessions
     (session_id, title, persona_id, agent_id, cwd, file_path, file_mtime, file_size, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(session_id) DO UPDATE SET
       title = excluded.title,
       persona_id = excluded.persona_id,
       agent_id = excluded.agent_id,
       cwd = excluded.cwd,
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
    cleanOptionalText(filePath),
    stat?.mtimeMs ?? 0,
    stat?.size ?? 0,
    nowMs(),
  );
}

function upsertSessionIndexState(db, { sessionId, title, personaId, agentId, cwd, filePath, stat, indexedOffset, indexedLines, headerHash }) {
  prepareCached(
    db,
    "upsertSessionIndexState",
    `INSERT INTO indexed_sessions
     (session_id, title, persona_id, agent_id, cwd, file_path, file_mtime, file_size, indexed_offset, indexed_lines, header_hash, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(session_id) DO UPDATE SET
       title = excluded.title,
       persona_id = excluded.persona_id,
       agent_id = excluded.agent_id,
       cwd = excluded.cwd,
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
  return left.role === right.role && left.sender === right.sender && (left.sender_persona_id ?? null) === (right.sender_persona_id ?? null) && left.text === right.text && Number(left.at) === Number(right.at);
}

function upsertIndexedMessage(db, row) {
  prepareCached(
    db,
    "upsertIndexedMessage",
    `INSERT INTO indexed_messages (id, session_id, group_id, role, sender, sender_persona_id, text, at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       session_id = excluded.session_id,
       group_id = excluded.group_id,
       role = excluded.role,
       sender = excluded.sender,
       sender_persona_id = excluded.sender_persona_id,
       text = excluded.text,
       at = excluded.at`,
  ).run(row.id, row.session_id, row.group_id, row.role, row.sender, row.sender_persona_id ?? null, row.text, row.at);
}

async function scanFullTranscript(db, { sessionId, title, personaId, agentId, cwd, filePath, stat, headerHash }) {
  const table = `memory_scan_${crypto.randomBytes(8).toString("hex")}`;
  db.exec(
    `CREATE TEMP TABLE ${table} (
       seq INTEGER PRIMARY KEY,
       id TEXT NOT NULL UNIQUE,
       role TEXT NOT NULL,
       sender TEXT,
       sender_persona_id TEXT,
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
    insertScan = db.prepare(`INSERT INTO ${table} (seq, id, role, sender, sender_persona_id, text, at) VALUES (?, ?, ?, ?, ?, ?, ?)`);
    const batch = [];
    const flush = () => {
      if (!batch.length) return;
      transact(db, () => {
        for (const row of batch) insertScan.run(row.lineNumber, row.id, row.role, row.sender, row.sender_persona_id ?? null, row.text, row.at);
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
        const row = transcriptRowFromRecord(record, sessionId, lineNumber, agentId, stat.mtimeMs);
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
      const existingById = prepareCached(db, "indexedMessageById", "SELECT id, role, sender, sender_persona_id, text, at FROM indexed_messages WHERE id = ?");
      const scanRows = db.prepare(`SELECT id, role, sender, sender_persona_id, text, at FROM ${table} ORDER BY seq`);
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

async function scanIncrementalTranscript(db, { sessionId, title, personaId, agentId, cwd, filePath, stat, headerHash, prior }) {
  let transcriptTitle = cleanOptionalText(title) ?? cleanOptionalText(prior.title);
  let prefiltered = 0;
  let scannedLines = 0;
  const operations = [];
  const counts = { inserted: 0, updated: 0, deleted: 0 };
  const flush = () => {
    if (!operations.length) return;
    transact(db, () => {
      const existingById = prepareCached(db, "indexedMessageById", "SELECT id, role, sender, sender_persona_id, text, at FROM indexed_messages WHERE id = ?");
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
      const row = transcriptRowFromRecord(record, sessionId, lineNumber, agentId, stat.mtimeMs);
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
export async function indexSessionTranscript(db, { sessionId, title, personaId, agentId, cwd, filePath } = {}) {
  const sid = cleanRequiredText(typeof sessionId === "string" ? sessionId : "", "sessionId");
  const file = cleanRequiredText(typeof filePath === "string" ? filePath : "", "filePath");
  let stat;
  try {
    stat = await fs.promises.stat(file);
  } catch {
    return { sessionId: sid, filePath: file, missing: true, skipped: false, messages: 0, inserted: 0, updated: 0, deleted: 0 };
  }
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
      (prior.cwd ?? null) !== cleanOptionalText(cwd);
    if (metadataChanged) upsertSessionMetadata(db, { sessionId: sid, title, personaId, agentId, cwd, filePath: file, stat });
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
    ? await scanIncrementalTranscript(db, { sessionId: sid, title, personaId, agentId, cwd, filePath: file, stat, headerHash, prior })
    : await scanFullTranscript(db, { sessionId: sid, title, personaId, agentId, cwd, filePath: file, stat, headerHash });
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
export function indexGroupMessage(db, { groupId, message } = {}) {
  const gid = cleanRequiredText(typeof groupId === "string" ? groupId : "", "groupId");
  if (!message || typeof message !== "object") throw new Error("message is required");
  if (!MESSAGE_ROLES.has(message.role)) throw new Error("group message role must be user or assistant");
  const text = cleanIndexedText(typeof message.text === "string" ? message.text : contentText(message.content));
  if (!text) return { indexed: false, reason: "empty", groupId: gid };
  const key = typeof message.id === "string" && message.id.trim() ? message.id.trim() : sha256(`${message.at ?? ""}\0${message.senderPersonaId ?? ""}\0${text}`);
  const id = `g_${sha256(`${gid}\0${key}`).slice(0, 24)}`;
  const at = typeof message.at === "number" && Number.isFinite(message.at) ? Math.round(message.at) : nowMs();
  const sender = cleanOptionalText(message.senderName ?? message.senderPersonaId ?? message.sender);
  const row = { id, session_id: `group:${gid}`, group_id: gid, role: message.role, sender, sender_persona_id: cleanOptionalText(message.senderPersonaId), text, at };
  const existing = plain(prepareCached(db, "indexedMessageById", "SELECT id, role, sender, sender_persona_id, text, at FROM indexed_messages WHERE id = ?").get(id));
  if (!existing || !sameIndexedMessage(existing, row)) {
    upsertIndexedMessage(db, row);
    noteIndexedWrites(db, 1);
  }
  return { indexed: true, id, groupId: gid, bytes: Buffer.byteLength(text, "utf8") };
}

// ── Agent-readable schema card ──────────────────────────────────────────────

/** Concise schema and the three highest-frequency read-only SQL recipes. */
export function describeMemorySchema() {
  return {
    ddl: [
      "memories(id TEXT PK, persona_id, scope global|persona|project, project, kind preference|decision|fact|thread|person, title, content, tags, pinned 0|1, source_session_id, created_at, updated_at, archived_at)",
      "memories_fts(id UNINDEXED, title, content, tags) FTS5 external content over memories, unicode61 remove_diacritics 1",
      "indexed_sessions(session_id TEXT PK, title, persona_id, agent_id, cwd, file_path, file_mtime, file_size, indexed_offset, indexed_lines, header_hash, updated_at)",
      "indexed_messages(id TEXT PK, session_id, group_id, role user|assistant, sender, sender_persona_id, text <= 8KB, at)",
      "messages_fts(id UNINDEXED, session_id UNINDEXED, group_id UNINDEXED, text) FTS5 external content over indexed_messages",
    ].join("\n"),
    examples: [
      `SELECT m.id, m.title, m.kind, m.updated_at, snippet(memories_fts, 2, '', '', '…', 20) AS snippet
       FROM memories_fts JOIN memories m ON m.rowid = memories_fts.rowid
       WHERE memories_fts MATCH 'sqlite' AND m.archived_at IS NULL
       ORDER BY bm25(memories_fts) LIMIT 10`,
      `SELECT im.role, im.sender, im.at, snippet(messages_fts, 3, '', '', '…', 24) AS snippet, s.title AS session_title
       FROM messages_fts
       JOIN indexed_messages im ON im.rowid = messages_fts.rowid
       LEFT JOIN indexed_sessions s ON s.session_id = im.session_id
       WHERE messages_fts MATCH 'DatabaseSync'
       ORDER BY bm25(messages_fts) LIMIT 10`,
      `SELECT id, title, kind, project, updated_at FROM memories
       WHERE pinned = 1 AND archived_at IS NULL
       ORDER BY updated_at DESC LIMIT 30`,
    ],
    notes: [
      "queryMemorySql accepts one read-only SELECT/WITH/EXPLAIN or PRAGMA table_info statement and enforces row/byte caps.",
      "memories.archived_at NULL means active; prefer rememberMemory/forgetMemory over hand-written mutations.",
    ],
  };
}
