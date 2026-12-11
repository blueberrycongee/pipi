// The attachment facts cache (W2.3): a `session_read` page walks every image of
// every message it shows, and paging back re-walks them. The cache keys one
// file's facts on `(path, size, mtimeMs)`, so an unchanged picture is not read
// and hashed twice — and an edited picture is never served stale, because the
// key itself moves.
//
//   node --test sidecar/attachment-cache.test.mjs
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createFileFactsCache, DEFAULT_MEDIA_CACHE_MAX_BYTES, materializeMediaCache, materializeMediaCacheBuffer, mediaExtensionForMime, pruneMediaCache } from "./media-cache.mjs";

const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");

test("a second lookup of the same unchanged file is served from the cache, not the disk", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-attachment-cache-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const file = path.join(tmp, "diagram.png");
  const bytes = Buffer.from("a-very-real-png-payload");
  fs.writeFileSync(file, bytes);

  let reads = 0;
  let stats = 0;
  const cache = createFileFactsCache({
    max: 8,
    statFile: async (target) => {
      stats++;
      return fs.promises.stat(target);
    },
    hashFile: async (target) => {
      reads++;
      return sha256(await fs.promises.readFile(target));
    },
  });

  const first = await cache.lookup(file, { hash: true });
  assert.deepEqual(
    { exists: first.exists, isFile: first.isFile, size: first.size, sha256: first.sha256 },
    { exists: true, isFile: true, size: bytes.length, sha256: sha256(bytes) },
    "the first lookup describes the file",
  );
  const readsAfterFirst = reads;
  const statsAfterFirst = stats;

  const second = await cache.lookup(file, { hash: true });
  assert.deepEqual(second, first, "the same facts are answered again");
  assert.equal(reads, readsAfterFirst, "the picture's bytes were not read again");
  assert.equal(stats, statsAfterFirst + 1, "freshness still costs one stat, and only one");
  assert.equal(cache.stats().hits, 1, "the second lookup was a hit");
  assert.equal(cache.stats().misses, 1);
});

test("a changed size or mtime invalidates the cached facts", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-attachment-invalidate-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const file = path.join(tmp, "shot.png");
  fs.writeFileSync(file, Buffer.from("first-version"));
  const cache = createFileFactsCache({ max: 8 });

  const before = await cache.lookup(file, { hash: true });
  assert.equal(before.sha256, sha256(Buffer.from("first-version")));

  // Same length, new bytes, a bumped mtime: the size cannot save us, the clock does.
  const stat = fs.statSync(file);
  fs.writeFileSync(file, Buffer.from("other-version"));
  fs.utimesSync(file, stat.atime, new Date(stat.mtimeMs + 5_000));
  const afterMtime = await cache.lookup(file, { hash: true });
  assert.equal(afterMtime.sha256, sha256(Buffer.from("other-version")), "an mtime bump re-hashes the file");

  // A grown file is a new key even without a clock bump.
  fs.appendFileSync(file, Buffer.from("-more"));
  const afterSize = await cache.lookup(file, { hash: true });
  assert.equal(afterSize.size, Buffer.byteLength("other-version-more"));
  assert.equal(afterSize.sha256, sha256(Buffer.from("other-version-more")), "a size change re-hashes the file");
  assert.equal(cache.stats().hits, 0, "no stale entry was ever served");
});

test("a hash is only computed for a caller that asks, and a missing file reports itself", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-attachment-shapes-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const file = path.join(tmp, "report.pdf");
  fs.writeFileSync(file, Buffer.from("%PDF-1.7"));
  let reads = 0;
  const cache = createFileFactsCache({
    max: 8,
    hashFile: async (target) => {
      reads++;
      return sha256(await fs.promises.readFile(target));
    },
  });

  const plain = await cache.lookup(file, { hash: false });
  assert.equal(plain.sha256, undefined, "a file that is not an image is not hashed");
  assert.equal(reads, 0);
  assert.equal(plain.size, Buffer.byteLength("%PDF-1.7"));

  const hashed = await cache.lookup(file, { hash: true });
  assert.equal(hashed.sha256, sha256(Buffer.from("%PDF-1.7")), "asking later still hashes the same entry");
  assert.equal(reads, 1);

  const missing = await cache.lookup(path.join(tmp, "gone.png"), { hash: true });
  assert.deepEqual(missing, { exists: false, isFile: false }, "a missing file answers exists: false");
  assert.equal(reads, 1, "a missing file is never read");

  const dir = await cache.lookup(tmp, { hash: true });
  assert.deepEqual(dir, { exists: false, isFile: false }, "a directory is not a file attachment");
});

test("an unreadable file is remembered as hashless for those exact bytes", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-attachment-locked-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const file = path.join(tmp, "locked.png");
  fs.writeFileSync(file, Buffer.from("locked-bytes"));
  let attempts = 0;
  const cache = createFileFactsCache({
    max: 8,
    hashFile: async () => {
      attempts++;
      throw new Error("EACCES");
    },
  });

  const first = await cache.lookup(file, { hash: true });
  assert.equal(first.exists, true);
  assert.equal(first.sha256, undefined, "a read that fails does not invent a hash");
  await cache.lookup(file, { hash: true });
  assert.equal(attempts, 1, "the failure is not retried for the same bytes");
});

test("the cache is bounded: the oldest entries are evicted, never an unbounded map", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-attachment-lru-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const cache = createFileFactsCache({ max: 3 });
  for (let at = 0; at < 5; at++) {
    const file = path.join(tmp, `image-${at}.png`);
    fs.writeFileSync(file, Buffer.from(`bytes-${at}`));
    await cache.lookup(file, { hash: true });
  }
  const stats = cache.stats();
  assert.equal(stats.size, 3, "the map never grows past its bound");
  assert.equal(stats.evictions, 2, "the oldest two entries were dropped");
  assert.equal(stats.max, 3);
  // A hit refreshes recency: touching image-4 then adding one more evicts image-2.
  await cache.lookup(path.join(tmp, "image-4.png"), { hash: true });
  const file = path.join(tmp, "image-5.png");
  fs.writeFileSync(file, Buffer.from("bytes-5"));
  await cache.lookup(file, { hash: true });
  const misses = cache.stats().misses;
  await cache.lookup(path.join(tmp, "image-4.png"), { hash: true });
  assert.equal(cache.stats().misses, misses, "the recently used entry survived the eviction round");
  cache.clear();
  assert.equal(cache.stats().size, 0);
});

test("concurrent lookups of one uncached file share a single read", async (t) => {
  // One `session_read` page walks the same image from several messages at once;
  // a cache that only remembers *finished* hashes would read it once per message.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-attachment-concurrent-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const file = path.join(tmp, "page.png");
  const bytes = Buffer.from("concurrent-bytes");
  fs.writeFileSync(file, bytes);
  let reads = 0;
  const cache = createFileFactsCache({
    max: 8,
    hashFile: async (target) => {
      reads++;
      await new Promise((resolve) => setTimeout(resolve, 30));
      return sha256(await fs.promises.readFile(target));
    },
  });

  const answers = await Promise.all(Array.from({ length: 6 }, () => cache.lookup(file, { hash: true })));
  assert.equal(reads, 1, "six simultaneous asks share one read");
  for (const answer of answers) assert.equal(answer.sha256, sha256(bytes));
});

test("a transient read failure is retried once its window passes, never remembered forever", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-attachment-retry-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const file = path.join(tmp, "locked.png");
  fs.writeFileSync(file, Buffer.from("locked-bytes"));
  let clock = 0;
  let attempts = 0;
  let locked = true;
  const cache = createFileFactsCache({
    max: 8,
    hashRetryMs: 1_000,
    now: () => clock,
    hashFile: async (target) => {
      attempts++;
      if (locked) throw new Error("EBUSY");
      return sha256(await fs.promises.readFile(target));
    },
  });

  const first = await cache.lookup(file, { hash: true });
  assert.equal(first.sha256, undefined, "a read that fails does not invent a hash");
  await cache.lookup(file, { hash: true });
  assert.equal(attempts, 1, "the same page does not re-read a file it just failed on");

  // The lock clears; a later page must not be stuck with the old failure.
  clock = 5_000;
  locked = false;
  const third = await cache.lookup(file, { hash: true });
  assert.equal(attempts, 2, "the failure is not cached for the file's lifetime");
  assert.equal(third.sha256, sha256(Buffer.from("locked-bytes")), "the cleared file is hashed");
});

test("a symlink retargeted onto a same-size, same-mtime file is re-hashed", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-attachment-retarget-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const one = path.join(tmp, "one.png");
  const two = path.join(tmp, "two.png");
  fs.writeFileSync(one, Buffer.from("version-one!"));
  fs.writeFileSync(two, Buffer.from("version-two!"));
  const stamp = new Date(1_700_000_000_000);
  fs.utimesSync(one, stamp, stamp);
  fs.utimesSync(two, stamp, stamp);
  const link = path.join(tmp, "current.png");
  fs.symlinkSync(one, link);
  const cache = createFileFactsCache({ max: 8 });

  const before = await cache.lookup(link, { hash: true });
  assert.equal(before.sha256, sha256(Buffer.from("version-one!")));

  // Same path, same size, same mtime — a different file behind it.
  fs.unlinkSync(link);
  fs.symlinkSync(two, link);
  fs.utimesSync(two, stamp, stamp);
  const after = await cache.lookup(link, { hash: true });
  assert.equal(after.sha256, sha256(Buffer.from("version-two!")), "a retargeted link is never served the old file's hash");
  assert.equal(cache.stats().size, 1, "one entry per path, not one per version");
});

test("rewriting one path keeps one entry, and a deleted file keeps none", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-attachment-paths-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const file = path.join(tmp, "shot.png");
  const cache = createFileFactsCache({ max: 8 });
  for (let version = 0; version < 5; version++) {
    fs.writeFileSync(file, Buffer.from(`version-${version}`));
    await cache.lookup(file, { hash: true });
  }
  assert.equal(cache.stats().size, 1, "five versions of one picture are one entry");
  fs.rmSync(file);
  const missing = await cache.lookup(file, { hash: true });
  assert.deepEqual(missing, { exists: false, isFile: false });
  assert.equal(cache.stats().size, 0, "a path that is gone holds no slot");
});


test("media cache keeps base64 compatibility and writes byte buffers under real media extensions", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-media-cache-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const bytes = Buffer.from("%PDF-1.7 test bytes");

  const fromBase64 = await materializeMediaCache(tmp, bytes.toString("base64"), "application/pdf");
  assert.equal(path.extname(fromBase64.path), ".pdf");
  assert.deepEqual(fs.readFileSync(fromBase64.path), bytes);

  const fromBuffer = await materializeMediaCacheBuffer(tmp, Buffer.from("a silk voice note"), "application/octet-stream", "../Voice Note.SILK");
  assert.equal(path.extname(fromBuffer.path), ".silk");
  assert.deepEqual(fs.readFileSync(fromBuffer.path), Buffer.from("a silk voice note"));

  assert.equal(mediaExtensionForMime("video/mp4"), "mp4");
  assert.equal(mediaExtensionForMime("audio/mpeg"), "mp3");
  assert.equal(mediaExtensionForMime("text/csv"), "csv");
  assert.equal(mediaExtensionForMime("application/zip"), "zip");
});

function writeSizedFile(dir, name, size, ageMs, now) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, Buffer.alloc(size, 0x61));
  const when = new Date(now - ageMs);
  fs.utimesSync(file, when, when);
  return file;
}

test("media cache pruning is a no-op while total bytes are under the configured cap", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-media-prune-under-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const now = Date.UTC(2026, 0, 31);
  const files = [
    writeSizedFile(tmp, "a.png", 300, 40 * 24 * 60 * 60_000, now),
    writeSizedFile(tmp, "b.png", 400, 41 * 24 * 60 * 60_000, now),
  ];
  const result = await pruneMediaCache(tmp, { maxBytes: 1000, now });
  assert.equal(result.deletedFiles, 0);
  assert.equal(result.totalBytes, 700);
  assert.equal(result.totalBytes, 700);
  for (const file of files) assert.equal(fs.existsSync(file), true);
  assert.equal(DEFAULT_MEDIA_CACHE_MAX_BYTES, 512 * 1024 * 1024);
});

test("media cache pruning evicts oldest unprotected files first until the cap is met", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-media-prune-lru-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const now = Date.UTC(2026, 0, 31);
  const day = 24 * 60 * 60_000;
  const oldest = writeSizedFile(tmp, "oldest.png", 500, 90 * day, now);
  const middle = writeSizedFile(tmp, "middle.png", 500, 60 * day, now);
  const newest = writeSizedFile(tmp, "newest.png", 600, 31 * day, now);

  const result = await pruneMediaCache(tmp, { maxBytes: 1000, now });
  assert.equal(result.deletedFiles, 2);
  assert.equal(fs.existsSync(oldest), false);
  assert.equal(fs.existsSync(middle), false);
  assert.equal(fs.existsSync(newest), true);
  assert.equal(result.totalBytes, 600);
});

test("media cache pruning protects files younger than thirty days below the red line", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-media-prune-young-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const now = Date.UTC(2026, 0, 31);
  const day = 24 * 60 * 60_000;
  const files = [
    writeSizedFile(tmp, "young-a.png", 700, day, now),
    writeSizedFile(tmp, "young-b.png", 700, 2 * day, now),
  ];
  const result = await pruneMediaCache(tmp, { maxBytes: 1000, now });
  assert.equal(result.totalBytes, 1400);
  assert.equal(result.deletedFiles, 0);
  assert.equal(result.protectedFiles, 2);
  for (const file of files) assert.equal(fs.existsSync(file), true);
});

test("media cache red line forces oldest-first eviction even for recent files", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-media-prune-redline-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const now = Date.UTC(2026, 0, 31);
  const day = 24 * 60 * 60_000;
  const oldest = writeSizedFile(tmp, "recent-oldest.png", 700, 3 * day, now);
  const middle = writeSizedFile(tmp, "recent-middle.png", 700, 2 * day, now);
  const newest = writeSizedFile(tmp, "recent-newest.png", 701, day, now);

  const result = await pruneMediaCache(tmp, { maxBytes: 1000, now });
  assert.ok(result.initialBytes > 2 * 1000);
  assert.equal(result.deletedFiles, 2);
  assert.equal(fs.existsSync(oldest), false);
  assert.equal(fs.existsSync(middle), false);
  assert.equal(fs.existsSync(newest), true);
  assert.equal(result.totalBytes, 701);
});

test("media cache pruning never deletes in-flight tmp files and honors the per-pass step limit", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-media-prune-tmp-step-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const now = Date.UTC(2026, 0, 31);
  const day = 24 * 60 * 60_000;
  const inFlight = writeSizedFile(tmp, `${"f".repeat(64)}.png.123.abcd.tmp`, 1500, 100 * day, now);
  const victims = [0, 1, 2, 3].map((index) => writeSizedFile(tmp, `victim-${index}.png`, 400, (100 - index) * day, now));

  const first = await pruneMediaCache(tmp, { maxBytes: 100, now, maxFiles: 2 });
  assert.equal(first.deletedFiles, 2);
  assert.equal(fs.existsSync(inFlight), true);
  assert.equal(fs.existsSync(victims[0]), false);
  assert.equal(fs.existsSync(victims[1]), false);
  assert.equal(fs.existsSync(victims[2]), true);
  assert.equal(fs.existsSync(victims[3]), true);
  assert.ok(first.totalBytes > 100, "the step limit may stop before the cap is reached");

  const second = await pruneMediaCache(tmp, { maxBytes: 100, now });
  assert.equal(fs.existsSync(inFlight), true);
  assert.equal(fs.existsSync(victims[2]), false);
  assert.equal(fs.existsSync(victims[3]), false);
  assert.equal(second.deletedFiles, 2);
});
