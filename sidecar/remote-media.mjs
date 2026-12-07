// Read-only file access a paired device may ask of this computer.
//
// The phone renders what an agent produced — a Markdown note or an image whose
// path is meaningful on the computer, not on the phone. This module is the
// narrow door for those bytes: canonicalize first, stay inside folders the
// computer itself declared (workspaces, live session folders, pipi's persona
// and attachment/cache folders, and pipi's own scratch directory), and never
// cross into credential material. It is deliberately independent of the large
// remote-host daemon so its boundary can be tested as a unit.
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const REMOTE_MEDIA_TEXT_MAX_BYTES = 2 * 1024 * 1024;
export const REMOTE_MEDIA_BINARY_MAX_BYTES = 12 * 1024 * 1024;

function mediaError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

const MIME_BY_EXT = new Map(Object.entries({
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  ico: "image/x-icon",
  tiff: "image/tiff",
  tif: "image/tiff",
  heic: "image/heic",
  heif: "image/heif",
  avif: "image/avif",
  svg: "image/svg+xml",
  mp4: "video/mp4",
  mov: "video/quicktime",
  m4v: "video/x-m4v",
  webm: "video/webm",
  mkv: "video/x-matroska",
  avi: "video/x-msvideo",
  ogv: "video/ogg",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  aac: "audio/aac",
  ogg: "audio/ogg",
  flac: "audio/flac",
  opus: "audio/opus",
  caf: "audio/x-caf",
  aiff: "audio/aiff",
  pdf: "application/pdf",
  md: "text/markdown",
  markdown: "text/markdown",
  mdown: "text/markdown",
  txt: "text/plain",
  text: "text/plain",
  log: "text/plain",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  json: "application/json",
  jsonl: "application/jsonl",
  yaml: "application/yaml",
  yml: "application/yaml",
  xml: "application/xml",
  html: "text/html",
  htm: "text/html",
  css: "text/css",
  js: "text/javascript",
  mjs: "text/javascript",
  cjs: "text/javascript",
  ts: "text/typescript",
  tsx: "text/typescript",
  jsx: "text/javascript",
  zip: "application/zip",
  dmg: "application/x-apple-diskimage",
  gz: "application/gzip",
  tar: "application/x-tar",
}));

const TEXTUAL_MIME = new Set([
  "application/json",
  "application/jsonl",
  "application/xml",
  "application/yaml",
  "application/x-yaml",
  "application/javascript",
  "application/typescript",
  "image/svg+xml",
]);

function extensionOf(file) {
  const base = path.basename(file).toLowerCase();
  const dot = base.lastIndexOf(".");
  return dot > 0 && dot < base.length - 1 ? base.slice(dot + 1) : "";
}

export function remoteMediaMimeType(file) {
  return MIME_BY_EXT.get(extensionOf(file)) ?? "application/octet-stream";
}

export function remoteMediaIsMarkdown(file) {
  return ["md", "markdown", "mdown"].includes(extensionOf(file));
}

function isTextual(file, mimeType) {
  const mime = String(mimeType || "").split(";")[0].trim().toLowerCase();
  if (mime.startsWith("text/") || TEXTUAL_MIME.has(mime)) return true;
  return [
    "md", "markdown", "mdown", "txt", "text", "log", "csv", "tsv", "json", "jsonl", "yaml", "yml", "xml", "html", "htm", "css",
    "js", "mjs", "cjs", "ts", "tsx", "jsx", "py", "go", "rs", "java", "kt", "swift", "c", "h", "cc", "cpp", "hpp", "cs", "rb", "php", "sh", "svg",
  ].includes(extensionOf(file));
}

const CASE_FOLDED_FILESYSTEM = process.platform === "darwin" || process.platform === "win32";
const comparePath = (value) => (CASE_FOLDED_FILESYSTEM ? value.toLowerCase() : value);

/** `target` inside `root` (or the same path), after both have been normalized/canonicalized. */
function inside(root, target) {
  const relative = path.relative(comparePath(root), comparePath(target));
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/**
 * Canonical path for an existing file, or for a not-yet-existing file inside
 * its nearest existing parent. Canonizing the parent is what keeps a symlinked
 * folder from quietly escaping the allowed roots before the file appears.
 */
function canonicalTarget(file) {
  const resolved = path.resolve(file);
  try {
    return { path: fs.realpathSync.native(resolved), exists: true };
  } catch {}
  const missing = [];
  let current = resolved;
  while (true) {
    const parent = path.dirname(current);
    if (parent === current) break;
    missing.unshift(path.basename(current));
    current = parent;
    try {
      const realParent = fs.realpathSync.native(current);
      return { path: path.join(realParent, ...missing), exists: false };
    } catch {}
  }
  return { path: resolved, exists: false };
}

const PRIVATE_KEY_NAMES = new Set([
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  "netrc",
  "_netrc",
  ".netrc",
  ".git-credentials",
  ".npmrc",
  ".pypirc",
  ".claude.json",
  "credentials",
  "credentials.json",
  "credential",
  "credential.json",
  "secrets",
  "secrets.json",
  "secret",
  "secret.json",
  "tokens",
  "tokens.json",
  "token",
  "token.json",
  "auth.json",
  "auth.lastgood.json",
  "host.json",
  "peers.json",
  "mesh-cloud.json",
  "host-control.json",
  "host-config.json",
  "daemon.json",
  "triggers.json",
  "oauth.json",
  "oauth_creds.json",
  "google_accounts.json",
]);

const PRIVATE_KEY_EXTENSIONS = new Set([".pem", ".key", ".p12", ".pfx", ".kdbx", ".asc"]);

function credentialNamed(file) {
  const base = path.basename(file).toLowerCase();
  if (base === ".env" || base.startsWith(".env.")) return true;
  if (PRIVATE_KEY_NAMES.has(base)) return true;
  if (base.endsWith(".keychain") || base.endsWith(".keychain-db")) return true;
  return PRIVATE_KEY_EXTENSIONS.has(path.extname(base));
}

/**
 * One computer's remote media boundary. `roots` is consulted on every call so
 * workspaces and daemon session folders are current rather than captured at
 * host startup; the module itself adds pipi's persona/attachment/cache roots
 * and pipi's own scratch folder, never the shared temporary namespace.
 */
export function createRemoteMediaService({ dataDir, home = os.homedir(), roots } = {}) {
  if (typeof dataDir !== "string" || !dataDir) throw new Error("remote media needs the app's data directory");
  const baseDataDir = path.resolve(dataDir);
  const baseHome = path.resolve(home);
  const extraRoots = typeof roots === "function" ? roots : () => [];

  const devicePart = (context = {}) => {
    if (typeof context.deviceId !== "string" || !context.deviceId) return "";
    return context.deviceId.replace(/[^A-Za-z0-9_-]+/g, "_").slice(0, 96);
  };

  const ownRoots = (context = {}) => {
    const roots = [
      path.join(baseDataDir, "daemon", "persona"),
      path.join(baseDataDir, "daemon", "personas"),
      path.join(baseDataDir, "daemon-dev", "persona"),
      path.join(baseDataDir, "daemon-dev", "personas"),
      path.join(baseDataDir, "cache"),
      path.join(baseDataDir, "attachments"),
      path.join(baseDataDir, "docs"),
      path.join(os.tmpdir(), "pipi-media"),
    ];
    const device = devicePart(context);
    if (device) roots.push(path.join(baseDataDir, "remote", "uploads", device));
    return roots;
  };

  const sharedTempRoots = () => {
    const seen = new Set();
    const roots = [];
    for (const value of ["/tmp", os.tmpdir()]) {
      const canonical = canonicalTarget(value).path;
      const key = comparePath(canonical);
      if (seen.has(key)) continue;
      seen.add(key);
      roots.push(canonical);
    }
    return roots;
  };

  const scratchRoot = () => canonicalTarget(path.join(os.tmpdir(), "pipi-media")).path;

  async function allowedRoots(context = {}) {
    const extra = await extraRoots();
    const tempRoots = sharedTempRoots().map((root) => comparePath(root));
    const seen = new Set();
    const out = [];
    for (const value of [...ownRoots(context), ...(Array.isArray(extra) ? extra : [])]) {
      if (typeof value !== "string" || !value.trim()) continue;
      const canonical = canonicalTarget(value).path;
      const key = comparePath(canonical);
      // Even an explicitly configured workspace may not be the shared temp
      // namespace itself; only pipi's own scratch subtree below it is shared.
      if (tempRoots.includes(key)) continue;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(canonical);
    }
    return out;
  }

  function sensitiveRoots(context = {}) {
    const simple = [
      path.join(baseHome, ".ssh"),
      path.join(baseHome, ".aws"),
      path.join(baseHome, ".gnupg"),
      path.join(baseHome, ".kube"),
      path.join(baseHome, ".azure"),
      path.join(baseHome, ".docker"),
      path.join(baseHome, ".claude"),
      path.join(baseHome, ".claude.json"),
      path.join(baseHome, ".codex"),
      path.join(baseHome, ".gemini"),
      path.join(baseHome, ".config", "gh"),
      path.resolve(process.env.PI_CODING_AGENT_DIR || path.join(baseHome, ".pi", "agent")),
      path.join(baseHome, "Library", "Keychains"),
      path.join(path.sep, "Library", "Keychains"),
      path.join(path.sep, "System", "Library", "Keychains"),
    ].map((root) => ({ root: canonicalTarget(root).path, exceptions: [] }));

    const personaExceptions = [
      path.join(baseDataDir, "daemon", "persona"),
      path.join(baseDataDir, "daemon", "personas"),
    ].map((root) => canonicalTarget(root).path);
    const devPersonaExceptions = [
      path.join(baseDataDir, "daemon-dev", "persona"),
      path.join(baseDataDir, "daemon-dev", "personas"),
    ].map((root) => canonicalTarget(root).path);
    const uploadExceptions = [];
    const device = devicePart(context);
    if (device) uploadExceptions.push(canonicalTarget(path.join(baseDataDir, "remote", "uploads", device)).path);
    return [
      ...simple,
      { root: canonicalTarget(path.join(baseDataDir, "remote")).path, exceptions: uploadExceptions },
      { root: canonicalTarget(path.join(baseDataDir, "daemon")).path, exceptions: personaExceptions },
      { root: canonicalTarget(path.join(baseDataDir, "daemon-dev")).path, exceptions: devPersonaExceptions },
    ];
  }

  function sensitiveHit(target, context = {}) {
    return sensitiveRoots(context).some(({ root, exceptions }) => inside(root, target) && !exceptions.some((exception) => inside(exception, target)));
  }

  function insideStrict(root, target) {
    const relative = path.relative(comparePath(root), comparePath(target));
    return Boolean(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  }

  function tempShielded(target, allowed) {
    if (inside(scratchRoot(), target)) return false;
    for (const tempRoot of sharedTempRoots()) {
      if (!inside(tempRoot, target)) continue;
      // A project may legitimately live in a subdirectory of the temp volume.
      // That descendant may be shared; the temp namespace around it may not,
      // even when a broader workspace such as `/` technically contains it.
      const explicitDescendant = allowed.some((root) => insideStrict(tempRoot, root) && inside(root, target));
      if (!explicitDescendant) return true;
    }
    return false;
  }

  function assertBoundary(target, allowed, context = {}) {
    if (credentialNamed(target)) throw mediaError("forbidden", "Credential and key files are never shared with a device");
    if (sensitiveHit(target, context)) throw mediaError("forbidden", "Credential and key folders are never shared with a device");
    if (tempShielded(target, allowed)) throw mediaError("forbidden", "The shared temporary namespace is never shared with a device");
    if (!allowed.some((root) => inside(root, target))) throw mediaError("forbidden", "That path is outside the folders this computer shares");
  }

  async function checkedTarget(value, context = {}) {
    if (typeof value !== "string" || !value.trim()) throw mediaError("invalid", "A file path is needed");
    if (!path.isAbsolute(value)) throw mediaError("invalid", "The file path must be absolute");
    const allowed = await allowedRoots(context);
    const target = canonicalTarget(value).path;
    assertBoundary(target, allowed, context);
    return target;
  }

  function openFailure(error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return mediaError("not_found", "That file does not exist on the computer");
    if (error?.code === "ELOOP") return mediaError("forbidden", "Links are not followed when files are opened for a device");
    return error;
  }

  function sameInode(one, two) {
    if (one.dev !== two.dev) return false;
    if (one.ino && two.ino) return one.ino === two.ino;
    return true;
  }

  async function openCheckedFile(value, context = {}) {
    const target = await checkedTarget(value, context);
    const before = await fsp.lstat(target).catch((error) => {
      throw openFailure(error);
    });
    if (before.isSymbolicLink()) throw mediaError("forbidden", "Links are not followed when files are opened for a device");
    if (!before.isFile()) throw mediaError("not_found", "That file does not exist on the computer");
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
    let handle;
    try {
      handle = await fsp.open(target, flags);
    } catch (error) {
      throw openFailure(error);
    }
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || !sameInode(before, stat)) throw mediaError("forbidden", "That file changed while it was being opened");
      const after = await fsp.lstat(target).catch((error) => {
        throw openFailure(error);
      });
      if (after.isSymbolicLink() || !after.isFile() || !sameInode(after, stat)) throw mediaError("forbidden", "That file changed while it was being opened");
      if (canonicalTarget(target).path !== target) throw mediaError("forbidden", "That file changed while it was being opened");
      return { handle, path: target, stat };
    } catch (error) {
      await handle.close().catch(() => undefined);
      throw error;
    }
  }

  async function statFile(args = {}, context = {}) {
    let opened;
    try {
      opened = await openCheckedFile(args.path, context);
    } catch (error) {
      if (error?.code === "not_found") return { exists: false };
      throw error;
    }
    try {
      const { stat, path: target } = opened;
      const mimeType = remoteMediaMimeType(target);
      return {
        exists: true,
        size: stat.size,
        mimeType,
        mtimeMs: stat.mtimeMs,
        isMarkdown: remoteMediaIsMarkdown(target),
      };
    } finally {
      await opened.handle.close().catch(() => undefined);
    }
  }

  const READ_CHUNK_MIN_BYTES = 4 * 1024;
  const READ_CHUNK_MAX_BYTES = 256 * 1024;

  async function readBoundedChunks(handle, limit, initialSize, makeTooLarge) {
    const chunkSize = Math.min(READ_CHUNK_MAX_BYTES, Math.max(READ_CHUNK_MIN_BYTES, Math.min(limit + 1, initialSize + 1)));
    const chunks = [];
    let total = 0;
    while (total <= limit) {
      const length = Math.min(chunkSize, limit + 1 - total);
      const chunk = Buffer.alloc(length);
      let bytesInChunk = 0;
      while (bytesInChunk < length) {
        const { bytesRead } = await handle.read(chunk, bytesInChunk, length - bytesInChunk, null);
        if (!bytesRead) break;
        bytesInChunk += bytesRead;
      }
      if (!bytesInChunk) break;
      total += bytesInChunk;
      if (total > limit) throw makeTooLarge();
      chunks.push(bytesInChunk === length ? chunk : chunk.subarray(0, bytesInChunk));
    }
    if (!chunks.length) return Buffer.alloc(0);
    return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
  }

  async function readFile(args = {}, context = {}) {
    const encoding = args.encoding === "base64" ? "base64" : args.encoding === "utf8" ? "utf8" : "";
    if (!encoding) throw mediaError("invalid", 'The encoding must be "utf8" or "base64"');
    const opened = await openCheckedFile(args.path, context);
    try {
      const { path: target, stat } = opened;
      const mimeType = remoteMediaMimeType(target);
      const textual = isTextual(target, mimeType);
      const limit = textual ? REMOTE_MEDIA_TEXT_MAX_BYTES : REMOTE_MEDIA_BINARY_MAX_BYTES;
      if (stat.size > limit) {
        throw mediaError("too_large", `${textual ? "Text" : "Media"} files over ${Math.floor(limit / 1024 / 1024)} MiB cannot be opened on a phone`);
      }
      const bytes = await readBoundedChunks(opened.handle, limit, stat.size, () =>
        mediaError("too_large", `${textual ? "Text" : "Media"} files over ${Math.floor(limit / 1024 / 1024)} MiB cannot be opened on a phone`),
      );
      return {
        ok: true,
        encoding,
        data: encoding === "utf8" ? bytes.toString("utf8") : bytes.toString("base64"),
        mimeType,
        size: bytes.length,
        mtimeMs: stat.mtimeMs,
      };
    } finally {
      await opened.handle.close().catch(() => undefined);
    }
  }

  return { stat: statFile, read: readFile, allowedRoots };
}
