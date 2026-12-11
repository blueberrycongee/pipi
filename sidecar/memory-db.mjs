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
export const DEFAULT_ORPHAN_SESSION_INDEX_BATCH_SIZE = 100;
export const DEFAULT_ORPHAN_SESSION_INDEX_MAX_SESSIONS = 1_000;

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

/** Normalizes project memory keys as local paths: empty values become null,
 * relative keys resolve against the process cwd, and trailing separators never
 * split one project into two memory buckets. */
function normalizeProjectKey(value) {
  const clean = cleanOptionalText(value);
  if (!clean) return null;
  let normalized;
  try {
    normalized = path.isAbsolute(clean) ? path.normalize(clean) : path.resolve(clean);
  } catch {
    normalized = clean;
  }
  if (normalized.length > 1) normalized = normalized.replace(/[\/]+$/, "") || normalized;
  return normalized || null;
}

function projectLookupValues(project) {
  const raw = cleanOptionalText(project);
  if (!raw) return [];
  return [...new Set([raw, normalizeProjectKey(raw)].filter(Boolean))];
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

function preparedMemory(db, input = {}) {
  const idInput = typeof input.id === "string" && input.id.trim() ? input.id.trim() : undefined;
  const id = idInput || `mem_${crypto.randomBytes(MEMORY_ID_BYTES).toString("hex")}`;
  const existing = idInput ? memoryById(db, id) : undefined;
  const scope = cleanEnum(inputValue(input, existing, "scope", "scope", "persona"), MEMORY_SCOPES, "scope");
  const kind = cleanEnum(inputValue(input, existing, "kind", "kind", "fact"), MEMORY_KINDS, "kind");
  const personaFallback = scope === "global" ? "global" : "default";
  const personaId = cleanOptionalText(inputValue(input, existing, "personaId", "persona_id", personaFallback)) || personaFallback;
  const title = cleanRequiredText(inputValue(input, existing, "title", "title", undefined), "memory title");
  const content = cleanRequiredText(inputValue(input, existing, "content", "content", undefined), "memory content");
  const project = normalizeProjectKey(inputValue(input, existing, "project", "project", null));
  const sourceSessionId = cleanOptionalText(inputValue(input, existing, "sourceSessionId", "source_session_id", null));
  const tags = cleanTags(inputValue(input, existing, "tags", "tags", ""));
  const pinnedRaw = inputValue(input, existing, "pinned", "pinned", 0);
  const pinned = pinnedRaw === true || Number(pinnedRaw) === 1 ? 1 : 0;
  return {
    idInput,
    id,
    existing,
    fields: { personaId, scope, project, kind, title, content, tags, pinned, sourceSessionId },
  };
}

function writePreparedMemory(db, prepared) {
  const now = nowMs();
  const { id, existing, fields } = prepared;
  if (existing) {
    prepareCached(
      db,
      "updateMemory",
      `UPDATE memories
       SET persona_id = ?, scope = ?, project = ?, kind = ?, title = ?, content = ?, tags = ?, pinned = ?,
           source_session_id = ?, updated_at = ?, archived_at = NULL
       WHERE id = ?`,
    ).run(fields.personaId, fields.scope, fields.project, fields.kind, fields.title, fields.content, fields.tags, fields.pinned, fields.sourceSessionId, now, id);
  } else {
    prepareCached(
      db,
      "insertMemory",
      `INSERT INTO memories
       (id, persona_id, scope, project, kind, title, content, tags, pinned, source_session_id, created_at, updated_at, archived_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    ).run(id, fields.personaId, fields.scope, fields.project, fields.kind, fields.title, fields.content, fields.tags, fields.pinned, fields.sourceSessionId, now, now);
  }
  const row = memoryById(db, id);
  delete row.rowid;
  return row;
}

function normalizeDedupeText(text) {
  return String(text ?? "").toLowerCase().replace(/\s+/g, " ").trim();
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
     WHERE persona_id = ? AND scope = ? AND archived_at IS NULL
     ORDER BY updated_at DESC
     LIMIT 500`,
  )
    .all(fields.personaId, fields.scope)
    .map(plain);
  return rows.filter((row) => sameProjectKey(row.project, fields.project));
}

function findDuplicateMemory(db, fields) {
  let duplicate;
  let duplicateScore = 0;
  const similar = [];
  const inputTitle = normalizeDedupeText(fields.title);
  for (const row of activeMemoriesForDedupe(db, fields)) {
    const score = memorySimilarity(row, fields);
    const sameTitle = normalizeDedupeText(row.title) === inputTitle;
    if (sameTitle || score >= 0.85) {
      const rank = sameTitle ? 1 : score;
      if (!duplicate || rank > duplicateScore) {
        duplicate = row;
        duplicateScore = rank;
      }
    } else if (score >= 0.6) {
      similar.push({ id: row.id, title: row.title, score: Math.round(score * 1000) / 1000 });
    }
  }
  similar.sort((a, b) => b.score - a.score);
  return { duplicate, similar: similar.slice(0, 5) };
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
 * Creates a memory, or updates the row with `input.id` when it already exists.
 * Omitted fields are preserved on update; pass `null` for `project` or
 * `sourceSessionId` to clear them. Updates always clear `archived_at`, so an
 * id-only write is also the lightweight undo/restore path.
 *
 * Without an explicit id, active rows in the same `(persona_id, scope,
 * project)` bucket receive a sub-millisecond lexical duplicate check. Exact
 * normalized titles and similarities at or above 0.85 merge in place (pinned
 * is OR-preserved and tags are unioned); similarities from 0.60 to 0.85 are
 * returned as non-blocking `similar` hints. `dedupe: false` opts out.
 */
export function rememberMemory(db, input = {}) {
  const prepared = preparedMemory(db, input);
  if (!prepared.idInput && !prepared.existing && input.dedupe !== false) {
    const { duplicate, similar } = findDuplicateMemory(db, prepared.fields);
    if (duplicate) {
      const merged = preparedMemory(db, {
        ...input,
        id: duplicate.id,
        tags: mergeTagStrings(duplicate.tags, prepared.fields.tags),
        pinned: duplicate.pinned === 1 || prepared.fields.pinned === 1 ? 1 : 0,
      });
      const row = writePreparedMemory(db, merged);
      return memoryWriteResult(row, { deduped: true, replacedId: duplicate.id });
    }
    const row = writePreparedMemory(db, prepared);
    return memoryWriteResult(row, similar.length ? { similar } : {});
  }
  return memoryWriteResult(writePreparedMemory(db, prepared));
}

/**
 * Soft-archives near-duplicate active memories without ever touching pinned
 * rows or hard-deleting anything. Rows are clustered inside each
 * `(persona_id, scope, project)` bucket when their normalized titles share a
 * 64-character prefix and one body contains the other, or when their weighted
 * word/character Jaccard similarity is at least 0.80. The newest row wins;
 * length and row order break ties. Optional persona/scope/project filters keep
 * control-surface compactions scoped to the memory range the caller is viewing.
 */
export function compactMemories(db, { personaId, scope, project } = {}) {
  const pid = cleanOptionalText(personaId);
  const scopeFilter = optionalMemoryEnum(scope, MEMORY_SCOPES, "scope");
  const projectFilter = project === undefined || project === null ? undefined : normalizeProjectKey(project);
  const where = ["archived_at IS NULL"];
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
    const key = `${row.persona_id}\0${row.scope}\0${normalizeProjectKey(row.project) ?? ""}`;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(row);
  }

  const duplicatePair = (left, right) => {
    const leftTitle = normalizeDedupeText(left.title);
    const rightTitle = normalizeDedupeText(right.title);
    const titlePrefix = leftTitle && rightTitle && (
      leftTitle.slice(0, 64) === rightTitle.slice(0, 64) ||
      (leftTitle.length >= 12 && rightTitle.startsWith(leftTitle)) ||
      (rightTitle.length >= 12 && leftTitle.startsWith(rightTitle))
    );
    const leftBody = normalizeDedupeText(left.content);
    const rightBody = normalizeDedupeText(right.content);
    const shortest = Math.min(leftBody.length, rightBody.length);
    const contained = shortest > 0 && (leftBody.includes(rightBody) || rightBody.includes(leftBody));
    const score = memorySimilarity(left, {
      title: right.title,
      content: right.content,
      tags: right.tags,
    });
    return score >= 0.8 || (titlePrefix && contained);
  };

  const archiveIds = [];
  let keptCount = 0;
  for (const bucket of buckets.values()) {
    const clusters = [];
    for (const row of bucket) {
      let cluster = clusters.find((candidate) => candidate.rows.some((existing) => duplicatePair(existing, row)));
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
      const archive = db.prepare("UPDATE memories SET archived_at = ?, updated_at = ? WHERE id = ? AND pinned = 0 AND archived_at IS NULL");
      try {
        for (const id of archiveIds) archive.run(stamp, stamp, id);
      } finally {
        closeStatement(archive);
      }
    });
  }
  return { archivedCount: archiveIds.length, archivedIds: archiveIds, keptCount };
}

/** Soft-archives a memory by default, or hard-deletes it with `{ hard: true }`. */
export function forgetMemory(db, id, { hard = false } = {}) {
  const clean = cleanRequiredText(typeof id === "string" ? id : "", "memory id");
  const existing = memoryById(db, clean);
  if (!existing) return { id: clean, hard: Boolean(hard), forgotten: false };
  if (hard) {
    prepareCached(db, "deleteMemory", "DELETE FROM memories WHERE id = ?").run(clean);
    return { id: clean, hard: true, forgotten: true, personaId: existing.persona_id };
  }
  if (!existing.archived_at) {
    prepareCached(db, "archiveMemory", "UPDATE memories SET archived_at = ?, updated_at = ? WHERE id = ?").run(nowMs(), nowMs(), clean);
  }
  return { id: clean, hard: false, forgotten: true, archivedAt: memoryById(db, clean)?.archived_at ?? undefined, personaId: existing.persona_id };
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
  pinnedOnly = false,
  includeArchived = false,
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
 * has no single project filter; when `options.project` is supplied, raw and
 * normalized path spellings both match. Rows owned by other personas stay closed.
 */
export function listPinnedMemories(db, personaId, { maxBytes = DEFAULT_PINNED_BYTES, limit = DEFAULT_PINNED_LIMIT, project } = {}) {
  const pid = cleanOptionalText(personaId) || "default";
  const rowLimit = clampPositiveInteger(limit, DEFAULT_PINNED_LIMIT, 500);
  const byteLimit = clampPositiveInteger(maxBytes, DEFAULT_PINNED_BYTES, 1024 * 1024);
  const params = [pid, pid];
  let projectSql = "";
  const projectValues = projectLookupValues(project);
  if (projectValues.length) {
    projectSql = `AND project IN (${projectValues.map(() => "?").join(", ")})`;
    params.push(...projectValues);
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

function memoryWhere({ personaId, project }) {
  const where = ["m.archived_at IS NULL"];
  const params = [];
  if (personaId) {
    where.push("(m.scope = 'global' OR m.persona_id = 'global' OR m.persona_id = ?)");
    params.push(String(personaId));
  }
  projectFilterSql("m.project", project, where, params);
  return { sql: where.join(" AND "), params };
}

function messageWhere({ personaId, project }) {
  const where = ["1 = 1"];
  const params = [];
  if (personaId) {
    where.push("(s.persona_id = ? OR im.sender = ? OR im.group_id IS NOT NULL)");
    params.push(String(personaId), String(personaId));
  }
  projectFilterSql("s.cwd", project, where, params);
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
  const sql = `SELECT im.rowid AS message_rowid, im.*, s.title AS session_title, s.persona_id, s.agent_id, s.cwd,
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
         SELECT im.rowid AS indexed_rowid, im.*, s.title AS session_title, s.persona_id, s.agent_id, s.cwd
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
      persona_id: row.persona_id ?? null,
      project: row.cwd ?? null,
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
 * higher-is-better in this v2 ordering. A zero-hit strict interpretation
 * degrades to OR as before.
 */
export function searchMemory(db, query, { personaId, project, limit = DEFAULT_SEARCH_LIMIT, includeMessages = true } = {}) {
  const analysis = analyzeQuery(query);
  const rowLimit = clampPositiveInteger(limit, DEFAULT_SEARCH_LIMIT, 200);
  if (!analysis.terms.length) return { query: String(query ?? ""), results: [], rowCount: 0, mode: "and" };
  const latinTerms = analysis.terms.filter((term) => !isCjkTerm(term));
  const cjkTerms = analysis.terms.filter(isCjkTerm);
  const filters = { personaId, project };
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
    out = out.replace(CAPABILITIES_UPDATE_WRAPPER, "");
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
