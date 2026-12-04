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
import fsp from "node:fs/promises";
import path from "node:path";

/** The cache directory a pipi home owns. */
export function mediaCacheDirFor(home) {
  return path.join(home, "media-cache");
}

/** The file extension a cached copy of `mimeType` wears. */
export function mediaExtensionForMime(mimeType) {
  const mime = String(mimeType || "").toLowerCase();
  if (mime === "image/jpeg") return "jpg";
  if (mime === "image/png") return "png";
  if (mime === "image/webp") return "webp";
  if (mime === "image/gif") return "gif";
  return "bin";
}

/**
 * Writes base64 media into the cache and answers `{ path, bytes, sha256 }`.
 * The same bytes always land on the same file, so a re-sent or re-read picture
 * costs no second copy; a concurrent writer that won the race is reused.
 */
export async function materializeMediaCache(dir, data, mimeType) {
  const raw = String(data || "");
  const base64 = raw.startsWith("data:") ? raw.slice(raw.indexOf(",") + 1) : raw;
  const bytes = Buffer.from(base64, "base64");
  if (!bytes.length) throw new Error("attachment image is empty");
  const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  await fsp.chmod(dir, 0o700).catch(() => undefined);
  const file = path.join(dir, `${sha256}.${mediaExtensionForMime(mimeType)}`);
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
