// Small reactive cache for files whose paths live on the paired computer.
//
// A transcript repeats the same image or Markdown card in previews, rows and
// the lightbox; this module keeps one in-flight RPC per path, shares the
// settled entry through signals, and bounds memory by payload bytes. Errors
// are entries too — briefly — so a probe that races the computer does not turn
// into a hammering loop.
import { signal, type Signal } from "nsh";
import { classifyMediaKind, inlineMediaSrc, isMarkdownPath } from "../lib/media";
import { backend } from "../store/backend";

export type RemoteMediaEncoding = "utf8" | "base64";

export interface RemoteMediaEntry {
  path: string;
  encoding: RemoteMediaEncoding;
  status: "loading" | "ready" | "error";
  data?: string;
  src?: string;
  mimeType?: string;
  size?: number;
  mtimeMs?: number;
  error?: string;
  finishedAt?: number;
}

interface CacheCell {
  key: string;
  path: string;
  encoding: RemoteMediaEncoding;
  state: Signal<RemoteMediaEntry>;
  promise?: Promise<RemoteMediaEntry>;
  bytes: number;
}

const MAX_CACHE_BYTES = 48 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 96;
const ERROR_RETRY_MS = 4_000;
const cells = new Map<string, CacheCell>();
let cachedBytes = 0;
const backendIds = new WeakMap<object, number>();
let backendSeq = 0;

/** Paths are only meaningful within one computer connection; the same POSIX path on another host is another file. */
function backendScope() {
  const current = backend() as object;
  let id = backendIds.get(current);
  if (!id) {
    id = ++backendSeq;
    backendIds.set(current, id);
  }
  return id;
}

const keyFor = (path: string, encoding: RemoteMediaEncoding) => `${backendScope()}:${encoding}:${path}`;

function touch(cell: CacheCell) {
  if (cells.get(cell.key) !== cell) return;
  cells.delete(cell.key);
  cells.set(cell.key, cell);
}

function payloadBytes(data: string | undefined, encoding: RemoteMediaEncoding) {
  if (!data) return 0;
  return encoding === "base64" ? Math.ceil((data.length * 3) / 4) : data.length * 2;
}

function trim() {
  while ((cachedBytes > MAX_CACHE_BYTES || cells.size > MAX_CACHE_ENTRIES) && cells.size > 0) {
    const oldest = cells.keys().next().value;
    if (!oldest) break;
    const cell = cells.get(oldest);
    if (cell) cachedBytes -= cell.bytes;
    cells.delete(oldest);
  }
}

function replaceData(cell: CacheCell, entry: RemoteMediaEntry) {
  cachedBytes -= cell.bytes;
  cell.bytes = entry.status === "ready" ? payloadBytes(entry.data, cell.encoding) : 0;
  cachedBytes += cell.bytes;
  cell.state.set(entry);
  trim();
}

function ensureCell(path: string, encoding: RemoteMediaEncoding): CacheCell {
  const key = keyFor(path, encoding);
  const existing = cells.get(key);
  if (existing) {
    touch(existing);
    return existing;
  }
  const initial: RemoteMediaEntry = { path, encoding, status: "loading" };
  const cell: CacheCell = { key, path, encoding, state: signal(initial), bytes: 0 };
  cells.set(key, cell);
  trim();
  return cell;
}

/** The encoding a host path needs for its preview/content payload. */
export function remoteMediaEncodingForPath(path: string): RemoteMediaEncoding {
  return classifyMediaKind(path) === "image" ? "base64" : "utf8";
}

/**
 * Starts (or joins) the one RPC for this file and settles with its cache entry.
 * The host itself answers the same bytes to concurrent callers; here they share
 * one promise and one payload copy.
 */
export function resolveRemoteMedia(path: string, encoding: RemoteMediaEncoding = remoteMediaEncodingForPath(path)): Promise<RemoteMediaEntry> {
  const cell = ensureCell(path, encoding);
  const settled = cell.state();
  if (settled.status !== "loading") return Promise.resolve(settled);
  if (cell.promise) return cell.promise;
  const remote = backend().readRemoteFile;
  if (!remote) {
    const missing: RemoteMediaEntry = { path, encoding, status: "error", error: "This device is not connected to the computer that owns the file" };
    replaceData(cell, missing);
    return Promise.resolve(missing);
  }
  cell.promise = remote(path, encoding)
    .then((result) => {
      const entry: RemoteMediaEntry = {
        path,
        encoding,
        status: "ready",
        data: result.data,
        src: encoding === "base64" ? inlineMediaSrc(result.data, result.mimeType, cell) : undefined,
        mimeType: result.mimeType,
        size: result.size,
        mtimeMs: result.mtimeMs,
        finishedAt: Date.now(),
      };
      replaceData(cell, entry);
      return entry;
    })
    .catch((reason) => {
      const entry: RemoteMediaEntry = {
        path,
        encoding,
        status: "error",
        error: reason instanceof Error ? reason.message : String(reason),
        finishedAt: Date.now(),
      };
      replaceData(cell, entry);
      return entry;
    });
  return cell.promise;
}

/** Reactive cache entry for a render path; calling it starts the load when needed. */
export function remoteMediaEntry(path: string | undefined, encoding?: RemoteMediaEncoding): RemoteMediaEntry | undefined {
  if (!path) return undefined;
  const useEncoding = encoding ?? remoteMediaEncodingForPath(path);
  const cell = ensureCell(path, useEncoding);
  const current = cell.state();
  if (current.status === "error" && Date.now() - (current.finishedAt ?? 0) > ERROR_RETRY_MS) {
    cell.promise = undefined;
    cell.state.set({ path, encoding: useEncoding, status: "loading" });
  }
  if (!cell.promise && cell.state().status === "loading") void resolveRemoteMedia(path, useEncoding);
  return cell.state();
}

/** Reactive cache entry for a Markdown/text document body. */
export function remoteTextEntry(path: string | undefined): RemoteMediaEntry | undefined {
  return path && isMarkdownOrTextPath(path) ? remoteMediaEntry(path, "utf8") : undefined;
}

/** Whether a card should open the mobile document reader rather than the host OS. */
export function isMarkdownOrTextPath(path: string): boolean {
  if (isMarkdownPath(path)) return true;
  return ["txt", "text", "log", "csv", "tsv", "json", "jsonl", "yaml", "yml", "xml"].includes(path.split(/[\\/]/).pop()?.toLowerCase().split(".").pop() ?? "");
}

/** Test hook: forget every cached entry without touching the host connection. */
export function clearRemoteMediaCache() {
  cells.clear();
  cachedBytes = 0;
}
