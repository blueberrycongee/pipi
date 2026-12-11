// pipi's content-addressed media cache (`<pipi home>/media-cache`).
//
// One file per picture, named by the sha256 of its bytes, written `0o600` and
// reused forever after: a row that shows an image can draw it from a local
// file instead of carrying its base64 in memory. The daemon materializes
// attachment images here, and the external bridge does the same before it lets
// go of an image block's inline bytes — a block that leaves memory keeps
// `cachePath`, so the history a session switch reads still has a picture to
// draw rather than an empty image block (`imageBlocksOf` in `pi/transcript.ts`
// keeps a block by its data or by its path).
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

export const DEFAULT_MEDIA_CACHE_MAX_BYTES = 512 * 1024 * 1024;
export const DEFAULT_MEDIA_CACHE_PROTECT_MS = 30 * 24 * 60 * 60 * 1000;
export const DEFAULT_MEDIA_CACHE_PRUNE_MAX_FILES = 256;

function sha256FileStream(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(file, { highWaterMark: 64 * 1024 });
    stream.on("data", (chunk) => hash.update(chunk));
    stream.once("error", reject);
    stream.once("end", () => resolve(hash.digest("hex")));
  });
}

/** The cache directory a pipi home owns. */
export function mediaCacheDirFor(home) {
  return path.join(home, "media-cache");
}

/**
 * A bounded LRU of the facts an attachment page needs about one local file:
 * whether it is there, how big it is, and its sha256. The stat is always fresh
 * (an edited file must never be mistaken for the old one); the read-and-hash it
 * saves is the expensive half — a `session_read` page walks every image of
 * every message it shows, and paging back re-reads the same unchanged bytes.
 *
 * One entry per path, validated against the whole identity of the file it
 * describes — `size`, `mtimeMs`, `ctimeMs` and `ino` — so a write invalidates it
 * by construction rather than by a timer, a file overwritten in place within a
 * coarse mtime tick is re-hashed, a symlink retargeted onto a same-size,
 * same-mtime file is caught by its different inode, and an edited file never
 * leaves its obsolete entry behind as a second slot.
 *
 * `lookup(file, { hash })` answers `{ exists, isFile, size, mtimeMs, sha256 }`;
 * `sha256` is present only when it was asked for and the file could be read.
 * Concurrent lookups of one uncached file share a single read, and a failed read
 * is remembered only for `hashRetryMs`: a locked file is not hammered within one
 * page, and is hashed again once the lock clears.
 * `stats` counts hits/misses/evictions so a test can prove a second page of the
 * same files is served from memory instead of the disk. `statFile`/`hashFile`/
 * `now` are injectable so a caller can count the disk work the cache removes.
 */
export function createFileFactsCache({ max = 256, hashFile, statFile, now = Date.now, hashRetryMs = 2_000 } = {}) {
  const limit = Math.max(1, Number(max) || 256);
  const retryMs = Math.max(0, Number(hashRetryMs) || 0);
  const entries = new Map();
  const statOf = statFile ?? ((file) => fsp.stat(file));
  const hashOf = hashFile ?? sha256FileStream;
  const counters = { hits: 0, misses: 0, evictions: 0 };

  /** Whether a cached entry still describes the file the stat just saw. */
  const sameFile = (facts, stat) =>
    facts.size === stat.size && facts.mtimeMs === stat.mtimeMs && facts.ctimeMs === stat.ctimeMs && facts.ino === stat.ino;

  /** The file's sha256, one read per path per version, shared by every concurrent asker. */
  function digestOf(file, facts) {
    if (typeof facts.sha256 === "string") return Promise.resolve(facts.sha256);
    if (facts.pending) return facts.pending;
    // A failed read stays "no hash" for a short window only: the same locked
    // file is not re-read for every message of one page, and a lock that clears
    // is retried by the next page instead of being remembered forever.
    if (facts.failedAt !== undefined && now() - facts.failedAt < retryMs) return Promise.resolve(undefined);
    facts.pending = hashOf(file).then(
      (sha256) => {
        facts.sha256 = typeof sha256 === "string" ? sha256 : null;
        facts.failedAt = undefined;
        return typeof sha256 === "string" ? sha256 : undefined;
      },
      () => {
        facts.sha256 = undefined;
        facts.failedAt = now();
        return undefined;
      },
    );
    facts.pending = facts.pending.finally(() => {
      facts.pending = undefined;
    });
    return facts.pending;
  }

  async function lookup(file, { hash = false } = {}) {
    let stat;
    try {
      stat = await statOf(file);
    } catch {}
    if (!stat?.isFile()) {
      // A path that stopped being a file keeps no facts: nothing is waiting for them.
      const known = entries.get(file);
      if (known && !known.pending) entries.delete(file);
      return { exists: false, isFile: false };
    }
    let facts = entries.get(file);
    if (facts && sameFile(facts, stat)) {
      counters.hits++;
      // Re-insert so the Map's own order is the LRU order.
      entries.delete(file);
      entries.set(file, facts);
    } else {
      counters.misses++;
      facts = { size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, ino: stat.ino, sha256: undefined, failedAt: undefined, pending: undefined };
      entries.delete(file);
      entries.set(file, facts);
      while (entries.size > limit) {
        const oldest = entries.keys().next().value;
        entries.delete(oldest);
        counters.evictions++;
      }
    }
    const sha256 = hash ? await digestOf(file, facts) : undefined;
    return { exists: true, isFile: true, size: facts.size, mtimeMs: facts.mtimeMs, ...(typeof sha256 === "string" ? { sha256 } : {}) };
  }

  return {
    lookup,
    stats() {
      return { ...counters, size: entries.size, max: limit };
    },
    clear() {
      entries.clear();
      counters.hits = 0;
      counters.misses = 0;
      counters.evictions = 0;
    },
  };
}

/** The file extension a cached copy of `mimeType` wears. */
export function mediaExtensionForMime(mimeType) {
  const mime = String(mimeType || "").toLowerCase();
  if (mime === "image/jpeg") return "jpg";
  if (mime === "image/png") return "png";
  if (mime === "image/webp") return "webp";
  if (mime === "image/gif") return "gif";
  if (mime === "video/mp4") return "mp4";
  if (mime === "video/quicktime") return "mov";
  if (mime === "audio/silk") return "silk";
  if (mime === "audio/mpeg" || mime === "audio/mp3") return "mp3";
  if (mime === "audio/wav" || mime === "audio/x-wav" || mime === "audio/wave") return "wav";
  if (mime === "audio/x-m4a" || mime === "audio/mp4") return "m4a";
  if (mime === "audio/ogg" || mime === "application/ogg") return "ogg";
  if (mime === "audio/flac" || mime === "audio/x-flac") return "flac";
  if (mime === "application/pdf") return "pdf";
  if (mime === "text/plain") return "txt";
  if (mime === "text/markdown") return "md";
  if (mime === "text/csv") return "csv";
  if (mime === "application/json") return "json";
  if (mime === "application/zip") return "zip";
  return "bin";
}

/** A filename suffix is only a cache-label hint: never a path, never case-sensitive, never long. */
function safeOriginalExtension(fileName) {
  const ext = path.extname(String(fileName || "")).slice(1).toLowerCase();
  return /^[a-z0-9]{1,12}$/.test(ext) ? ext : "";
}

/**
 * Writes media bytes into the cache and answers `{ path, bytes, sha256 }`.
 * The same bytes always land on the same file, so a re-sent or re-read picture
 * costs no second copy; a concurrent writer that won the race is reused.
 */
export async function materializeMediaCacheBuffer(dir, bytes, mimeType, fileName) {
  if (!Buffer.isBuffer(bytes)) bytes = Buffer.from(bytes ?? []);
  if (!bytes.length) throw new Error("attachment image is empty");
  const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  await fsp.chmod(dir, 0o700).catch(() => undefined);
  let extension = mediaExtensionForMime(mimeType);
  if (extension === "bin") {
    const original = safeOriginalExtension(fileName);
    if (original) extension = original;
  }
  const file = path.join(dir, `${sha256}.${extension}`);
  try {
    const st = await fsp.stat(file);
    if (st.isFile() && st.size === bytes.length) return { path: file, bytes: bytes.length, sha256 };
  } catch {}
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  await fsp.writeFile(tmp, bytes, { mode: 0o600 });
  await fsp.chmod(tmp, 0o600).catch(() => undefined);
  try {
    await fsp.rename(tmp, file);
  } catch {
    // A concurrent reader may have materialized the same content first.
    await fsp.unlink(tmp).catch(() => undefined);
    try {
      const st = await fsp.stat(file);
      if (st.isFile() && st.size === bytes.length) return { path: file, bytes: bytes.length, sha256 };
    } catch {}
    throw new Error(`could not materialize media cache file: ${file}`);
  }
  await fsp.chmod(file, 0o600).catch(() => undefined);
  return { path: file, bytes: bytes.length, sha256 };
}

/**
 * Writes base64 media into the cache and answers `{ path, bytes, sha256 }`.
 * Kept as the original string-based API for attachment images; callers that
 * already hold bytes use `materializeMediaCacheBuffer` instead of copying them
 * through base64 first.
 */
export async function materializeMediaCache(dir, data, mimeType) {
  const raw = String(data || "");
  const base64 = raw.startsWith("data:") ? raw.slice(raw.indexOf(",") + 1) : raw;
  return materializeMediaCacheBuffer(dir, Buffer.from(base64, "base64"), mimeType);
}

/**
 * Synchronous counterpart of `materializeMediaCacheBuffer` for hot-path snapshot
 * byte-budget trimming inside `handleChildRecord`. Only invoked when a response
 * already exceeds the byte budget and carries inline base64 media.
 */
export function materializeMediaCacheBufferSync(dir, bytes, mimeType, fileName) {
  if (!Buffer.isBuffer(bytes)) bytes = Buffer.from(bytes ?? []);
  if (!bytes.length) throw new Error("attachment image is empty");
  const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch {}
  let extension = mediaExtensionForMime(mimeType);
  if (extension === "bin") {
    const original = safeOriginalExtension(fileName);
    if (original) extension = original;
  }
  const file = path.join(dir, `${sha256}.${extension}`);
  try {
    const st = fs.statSync(file);
    if (st.isFile() && st.size === bytes.length) return { path: file, bytes: bytes.length, sha256 };
  } catch {}
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, bytes, { mode: 0o600 });
  try { fs.chmodSync(tmp, 0o600); } catch {}
  try {
    fs.renameSync(tmp, file);
  } catch {
    try { fs.unlinkSync(tmp); } catch {}
    try {
      const st = fs.statSync(file);
      if (st.isFile() && st.size === bytes.length) return { path: file, bytes: bytes.length, sha256 };
    } catch {}
    throw new Error(`could not materialize media cache file: ${file}`);
  }
  try { fs.chmodSync(file, 0o600); } catch {}
  return { path: file, bytes: bytes.length, sha256 };
}

export function materializeMediaCacheSync(dir, data, mimeType) {
  const raw = String(data || "");
  const base64 = raw.startsWith("data:") ? raw.slice(raw.indexOf(",") + 1) : raw;
  return materializeMediaCacheBufferSync(dir, Buffer.from(base64, "base64"), mimeType);
}

function nonnegativeOption(value, fallback) {
  if (value === undefined) return fallback;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : fallback;
}

function cacheEntrySort(left, right) {
  return left.lastUsedMs - right.lastUsedMs || left.mtimeMs - right.mtimeMs || left.file.localeCompare(right.file);
}

/**
 * Bounded idle-time eviction for the flat content-addressed cache. Files whose
 * modification or access time is inside `protectMs` are normally left alone —
 * an image an open history can still draw is worth more than a byte budget —
 * but once the directory passes `2 * maxBytes` even those entries compete by
 * oldest use. Entries ending in `.tmp` are materialization in-flight writes and
 * are counted but never unlinked. All filesystem work is awaited in small
 * steps, making the sweep safe to run behind the daemon's idle timer.
 */
export async function pruneMediaCache(dir, options = {}) {
  const maxBytes = nonnegativeOption(options.maxBytes, DEFAULT_MEDIA_CACHE_MAX_BYTES);
  const protectMs = nonnegativeOption(options.protectMs, DEFAULT_MEDIA_CACHE_PROTECT_MS);
  const maxFiles = Math.floor(nonnegativeOption(options.maxFiles, DEFAULT_MEDIA_CACHE_PRUNE_MAX_FILES));
  const clock = typeof options.now === "function" ? options.now : () => options.now;
  const nowValue = Number(clock() ?? Date.now());
  const now = Number.isFinite(nowValue) ? nowValue : Date.now();
  const result = {
    scannedFiles: 0,
    initialBytes: 0,
    totalBytes: 0,
    deletedFiles: 0,
    deletedBytes: 0,
    protectedFiles: 0,
    protectedBytes: 0,
    skippedTmpFiles: 0,
    errors: 0,
    reachedCap: true,
  };
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return result;
  }
  const files = [];
  for (const entry of entries) {
    const file = path.join(dir, entry.name);
    let stat;
    try {
      stat = await fsp.lstat(file);
    } catch {
      result.errors++;
      continue;
    }
    if (!stat.isFile()) continue;
    const lastUsedMs = Math.max(stat.mtimeMs, stat.atimeMs);
    const tmp = entry.name.endsWith(".tmp");
    const protectedByAge = now - lastUsedMs < protectMs;
    const item = { file, size: stat.size, mtimeMs: stat.mtimeMs, lastUsedMs, tmp, protectedByAge };
    files.push(item);
    result.scannedFiles++;
    result.initialBytes += stat.size;
    if (tmp) result.skippedTmpFiles++;
    if (protectedByAge) {
      result.protectedFiles++;
      result.protectedBytes += stat.size;
    }
  }
  result.totalBytes = result.initialBytes;
  if (result.totalBytes <= maxBytes) return result;

  const forceEvictProtected = result.totalBytes > maxBytes * 2;
  const candidates = files
    .filter((entry) => !entry.tmp && (forceEvictProtected || !entry.protectedByAge))
    .sort(cacheEntrySort);
  for (const entry of candidates) {
    if (result.totalBytes <= maxBytes) break;
    if (result.deletedFiles >= maxFiles) break;
    try {
      await fsp.unlink(entry.file);
      result.deletedFiles++;
      result.deletedBytes += entry.size;
    } catch (error) {
      if (error?.code !== "ENOENT") {
        result.errors++;
        continue;
      }
    }
    result.totalBytes = Math.max(0, result.totalBytes - entry.size);
  }
  result.reachedCap = result.totalBytes <= maxBytes;
  return result;
}
