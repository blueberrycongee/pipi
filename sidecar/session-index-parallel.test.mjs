// The scan pipeline's two accelerators must not change one field of the answer.
// These cases run the real modules:
//
//   * a cold burst of 16+ files / 1 MB scans on the `worker_threads` pool —
//     the worker re-enters `session-index.mjs`, so the same pure scan functions
//     fold the same bytes; full-usage and list-only entries must stay
//     field-for-field identical to a single-threaded `scanSessionFile` /
//     `scanSessionListFile`;
//   * a warm listing, and a tiny cold batch of 1–15 files, stay in-process;
//   * a dead worker (fault-injected) falls back without an error escaping;
//   * the pool never keeps a short-lived process alive, and `closeScanWorkerPool`
//     ends it on demand.
//
//   node --test sidecar/session-index-parallel.test.mjs
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { externalSessionsDir } from "./env-paths.mjs";
import { listSessionsForCwds, piSessionsDir } from "./list-sessions-core.mjs";
import {
  closeScanWorkerPool,
  indexEntries,
  indexPath,
  indexEntry,
  loadIndex,
  saveIndex,
  scanSessionFile,
  scanSessionListFile,
  scanWorkerDiagnostics,
} from "./session-index.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MODULE_URL = pathToFileURL(path.join(HERE, "session-index.mjs")).href;

const tempDir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const pad = (text, bytes) => text.repeat(Math.max(1, Math.ceil(bytes / Math.max(1, text.length)))).slice(0, bytes);

const piHeader = (id, timestamp = "2025-01-01T00:00:00.000Z") => ({ type: "session", version: 3, id, timestamp, cwd: "/tmp/w3b" });
const user = (text, at = 1) => ({ type: "message", timestamp: new Date(at).toISOString(), message: { role: "user", content: text, timestamp: at } });
const assistant = (text, at = 2, extra = {}) => ({
  type: "message",
  timestamp: new Date(at).toISOString(),
  message: {
    role: "assistant",
    content: [{ type: "text", text }],
    stopReason: "stop",
    timestamp: at,
    provider: "anthropic",
    model: "claude-test",
    usage: { input: 11, output: 7, cacheRead: 2, cacheWrite: 1, totalTokens: 21, cost: { total: 0.0125 } },
    ...extra,
  },
});
const toolResult = (text, at = 3) => ({
  type: "message",
  timestamp: new Date(at).toISOString(),
  message: { role: "toolResult", content: [{ type: "text", text }], timestamp: at, usage: { input: 3, output: 0, totalTokens: 3, cost: { total: 0.001 } } },
});

/**
 * 64 mixed fixtures (> 1 MB total, so the burst qualifies for the pool): Pi and
 * external sessions, CRLF, U+2028/U+2029, missing trailing LF, CJK, corrupt and
 * torn records, huge tool results, a header-only file, a non-session `.jsonl`,
 * and one unreadable file.
 */
function buildCorpus(dir) {
  const files = [];
  const add = (name, rows, { trailing = true, crlf = false, mode } = {}) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, rows.map((row) => (typeof row === "string" ? row : JSON.stringify(row))).join(crlf ? "\r\n" : "\n") + (trailing ? (crlf ? "\r\n" : "\n") : ""));
    if (mode !== undefined) fs.chmodSync(file, mode);
    files.push(file);
    return file;
  };
  const bigTool = pad("tool output line with path /tmp/a and unicode 日本語 ", 256 * 1024);
  for (let at = 0; at < 64; at++) {
    const variant = at % 8;
    if (variant === 0) {
      add(`pi-${at}.jsonl`, [
        piHeader(`pi-${at}`),
        user(`task ${at}: read the files`),
        assistant(`working on ${at}`, 2, { content: [{ type: "text", text: `working on ${at}` }, { type: "toolCall", name: "read", arguments: { path: "a" } }] }),
        toolResult(`${bigTool} ${at}`, 3),
        { type: "session_info", name: `Renamed session ${at}` },
        assistant(`final answer ${at}`, 4),
      ]);
    } else if (variant === 1) {
      add(
        `crlf-${at}.jsonl`,
        [piHeader(`crlf-${at}`), user(`windows words ${at}\r\nsecond line`), assistant(`reply ${at}`), { type: "usage", timestamp: "2025-01-01T00:00:05.000Z", usage: { input: 4, output: 2, totalTokens: 6, cost: { total: 0.003 } }, provider: "anthropic", model: "claude-test" }],
        { crlf: true },
      );
    } else if (variant === 2) {
      add(
        `unicode-${at}.jsonl`,
        [piHeader(`unicode-${at}`), user(`line one \u2028 line two \u2029 still one record ${at}`), assistant(`答え ${at} — 日本語のテキストと絵文字 🚀\nsecond line`)],
        { trailing: false },
      );
    } else if (variant === 3) {
      add(`corrupt-${at}.jsonl`, [
        piHeader(`corrupt-${at}`),
        user(`kept prompt ${at}`),
        '{"type":"message","broken":',
        assistant(`kept answer ${at}`),
        '{"type":"message","timestamp":"2025-01-01T00:00:09.000Z"',
      ]);
    } else if (variant === 4) {
      add(`external-${at}.pipi-agent.jsonl`, [
        {
          type: "pipi_external_session",
          version: at % 16 === 4 ? 1 : 2,
          id: `external-${at}`,
          agentId: at % 16 === 4 ? "claude" : "codex",
          created: 1000 + at,
          modified: 2000 + at,
          firstMessage: `external task ${at}`,
          name: at % 16 === 4 ? undefined : `External ${at}`,
        },
        { type: "message", message: { role: "user", timestamp: 3000 + at, content: `external prompt ${at}` } },
        {
          type: "message",
          message: {
            role: "assistant",
            timestamp: 4000 + at,
            content: [{ type: "text", text: `external answer ${at}` }],
            usage: {
              input: 100 + at,
              output: 50 + at,
              totalTokens: 150 + at,
              cost: { total: 0.25 + at },
              models: [
                { model: "gpt-test", input: 60 + at, output: 20 + at, totalTokens: 80 + at, cost: 0.1 },
                { model: "gpt-mini", input: 40, output: 30, totalTokens: 70, cost: 0.05 },
              ],
              unpriced: 3,
            },
          },
        },
        { type: "usage", timestamp: 5000 + at, usage: { input: 5, output: 5, totalTokens: 10, cost: { total: 0.01 } }, provider: "codex", model: "gpt-test" },
        { type: "compaction", timestamp: 6000 + at, usage: { input: 1, output: 1, totalTokens: 2, cost: { total: 0.002 } }, provider: "codex", model: "gpt-test" },
        { type: "branch_summary", timestamp: 7000 + at, usage: { input: 2, output: 2, totalTokens: 4, cost: { total: 0.004 } }, provider: "codex", model: "gpt-test" },
      ]);
    } else if (variant === 5) {
      add(`header-only-${at}.jsonl`, [piHeader(`header-only-${at}`)]);
    } else if (variant === 6) {
      add(`other-${at}.jsonl`, [{ hello: "world" }, user(`not a session ${at}`)]);
    } else {
      const file = add(`unreadable-${at}.jsonl`, [piHeader(`unreadable-${at}`), user(`cannot read ${at}`), assistant(`hidden ${at}`)]);
      fs.chmodSync(file, 0o000);
    }
  }
  return files;
}

const statAll = (files) => files.map((file) => fs.statSync(file));
const fullScanAll = async (files) => {
  const stats = statAll(files);
  const out = [];
  for (let at = 0; at < files.length; at++) out.push(await scanSessionFile(files[at], stats[at]));
  return out;
};
const lightScanAll = async (files) => {
  const stats = statAll(files);
  const out = [];
  for (let at = 0; at < files.length; at++) out.push(await scanSessionListFile(files[at], stats[at]));
  return out;
};

test("a worker-pool cold scan is field-exact with the single-threaded full fold", async (t) => {
  await closeScanWorkerPool();
  const dir = tempDir("pipi-scan-parallel-full-");
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const files = buildCorpus(dir);
  const expected = await fullScanAll(files);
  const before = scanWorkerDiagnostics();
  const index = { files: {}, dirty: false };
  const scanned = await indexEntries(index, files);
  const after = scanWorkerDiagnostics();
  assert.ok(after.jobs - before.jobs >= 1, "the burst was dispatched to the worker pool");
  assert.ok(after.chunks - before.chunks >= 1, "the burst was chunked across workers");
  assert.ok(after.created - before.created >= 2, "the pool built its workers");
  assert.equal(scanned.length, files.length);
  assert.deepEqual(scanned, expected, "worker entries differ from a single-threaded full scan");
  assert.deepEqual(
    files.filter((file) => index.files[file]).map((file) => index.files[file]),
    expected.filter(Boolean),
    "the index holds exactly the scan results",
  );
  assert.equal(index.dirty, true);
});

test("a worker-pool cold list scan is field-exact with the single-threaded light scan", async (t) => {
  await closeScanWorkerPool();
  const dir = tempDir("pipi-scan-parallel-light-");
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const files = buildCorpus(dir);
  const expected = await lightScanAll(files);
  const before = scanWorkerDiagnostics();
  const index = { files: {}, dirty: false };
  const scanned = await indexEntries(index, files, { light: true });
  const after = scanWorkerDiagnostics();
  assert.ok(after.chunks - before.chunks >= 1, "the light burst was dispatched to the worker pool");
  assert.deepEqual(scanned, expected, "worker entries differ from a single-threaded light scan");
  assert.ok(Object.values(index.files).every((entry) => entry.scan === "light"), "list-only scans stay light");
});

test("warm scans and tiny cold batches never build or feed a worker pool", async (t) => {
  await closeScanWorkerPool();
  const dir = tempDir("pipi-scan-parallel-warm-");
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const files = buildCorpus(dir);
  const index = { files: {}, dirty: false };
  await indexEntries(index, files, { light: true });
  await closeScanWorkerPool();

  // Warm: every file is a (size, mtimeMs) hit, so not even a stat miss.
  const warmBefore = scanWorkerDiagnostics();
  const warm = await indexEntries(index, files, { light: true });
  assert.deepEqual(warm, await lightScanAll(files));
  const warmAfter = scanWorkerDiagnostics();
  assert.equal(warmAfter.jobs, warmBefore.jobs);
  assert.equal(warmAfter.chunks, warmBefore.chunks);
  assert.equal(warmAfter.created, warmBefore.created);
  assert.equal(warmAfter.alive, 0);

  // Tiny cold batch: 15 files is below the burst threshold even at 1.5 MB.
  const tinyDir = tempDir("pipi-scan-parallel-tiny-");
  t.after(() => fs.rmSync(tinyDir, { recursive: true, force: true }));
  const tiny = [];
  for (let at = 0; at < 15; at++) {
    const file = path.join(tinyDir, `tiny-${at}.jsonl`);
    fs.writeFileSync(file, [piHeader(`tiny-${at}`), user(`tiny ${at}`), toolResult(pad("tiny tool result ", 100 * 1024)), assistant(`tiny answer ${at}`)].map((row) => JSON.stringify(row)).join("\n") + "\n");
    tiny.push(file);
  }
  const tinyBefore = scanWorkerDiagnostics();
  const tinyIndex = { files: {}, dirty: false };
  const tinyScanned = await indexEntries(tinyIndex, tiny);
  const tinyAfter = scanWorkerDiagnostics();
  assert.deepEqual(tinyScanned, await fullScanAll(tiny));
  assert.equal(tinyAfter.jobs, tinyBefore.jobs, "a 15-file batch must stay in-process");
  assert.equal(tinyAfter.chunks, tinyBefore.chunks);
  assert.equal(tinyAfter.created, tinyBefore.created);
});

test("an appended session still takes the append fast path inside the pool", async (t) => {
  await closeScanWorkerPool();
  const dir = tempDir("pipi-scan-parallel-append-");
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const files = buildCorpus(dir);
  const index = { files: {}, dirty: false };
  const first = await indexEntries(index, files);
  assert.deepEqual(first, await fullScanAll(files));

  // Grow every readable file by one assistant turn, then re-index: the burst is
  // 16+ files again (and > 1 MB), each plan carrying its cached prior for the
  // append fast path.
  for (const file of files) {
    if (file.includes("unreadable")) continue;
    fs.appendFileSync(file, `${JSON.stringify(assistant(`appended answer in ${path.basename(file)}`, 9))}\n`);
    const stat = fs.statSync(file);
    fs.utimesSync(file, stat.atime, new Date(stat.mtimeMs + 50));
  }
  const before = scanWorkerDiagnostics();
  const appended = await indexEntries(index, files);
  const after = scanWorkerDiagnostics();
  assert.ok(after.chunks - before.chunks >= 1, "the append burst was dispatched to the worker pool");
  assert.deepEqual(appended, await fullScanAll(files), "worker append scans must match a full scan");
});

test("a failing worker pool falls back to in-process scanning with identical output", async (t) => {
  await closeScanWorkerPool();
  const dir = tempDir("pipi-scan-parallel-fault-");
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    delete process.env.PIPI_SESSION_INDEX_WORKER_FAULT;
  });
  const files = buildCorpus(dir);
  const expected = await fullScanAll(files);
  process.env.PIPI_SESSION_INDEX_WORKER_FAULT = "1";
  const before = scanWorkerDiagnostics();
  const index = { files: {}, dirty: false };
  const scanned = await indexEntries(index, files);
  const after = scanWorkerDiagnostics();
  assert.ok(after.created - before.created >= 2, "the pool tried to start workers");
  assert.ok(after.fallbacks - before.fallbacks >= 1, "the failed pool reported a fallback");
  assert.deepEqual(scanned, expected, "the fallback scan must be field-exact");
  assert.equal(scanWorkerDiagnostics().alive, 0, "a failed pool leaves no worker alive");
});

test("a short-lived process exits by itself with an idle worker pool open", async (t) => {
  await closeScanWorkerPool();
  const dir = tempDir("pipi-scan-parallel-exit-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const files = buildCorpus(dir).filter((file) => !file.includes("unreadable"));
  const script = `
    const mod = await import(${JSON.stringify(MODULE_URL)});
    const files = JSON.parse(process.env.PIPI_SCAN_FILES);
    const index = { files: {}, dirty: false };
    const scanned = await mod.indexEntries(index, files);
    process.stdout.write(JSON.stringify({ count: scanned.length, diag: mod.scanWorkerDiagnostics() }));
  `;
  const out = await new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      ["--input-type=module", "-e", script],
      { env: { ...process.env, PIPI_SCAN_FILES: JSON.stringify(files) }, timeout: 30_000 },
      (error, stdout, stderr) => {
        if (error) return reject(new Error(`the child did not exit cleanly: ${error.message}\n${stderr}`));
        resolve(stdout);
      },
    );
  });
  const report = JSON.parse(out);
  assert.equal(report.count, files.length);
  assert.ok(report.diag.chunks >= 1, "the child really used the worker pool");
});

test("closeScanWorkerPool ends idle workers and the next burst rebuilds them", async (t) => {
  await closeScanWorkerPool();
  const dir = tempDir("pipi-scan-parallel-close-");
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const files = buildCorpus(dir);
  const index = { files: {}, dirty: false };
  const first = await indexEntries(index, files);
  assert.ok(scanWorkerDiagnostics().alive >= 2, "the pool is up after the burst");
  await closeScanWorkerPool();
  assert.equal(scanWorkerDiagnostics().alive, 0, "close terminates every worker");
  const again = await indexEntries({ files: {}, dirty: false }, files);
  assert.deepEqual(again, first, "a rebuilt pool produces the same entries");
  await closeScanWorkerPool();
});

test("the compaction prune drops deleted paths with bounded concurrency and keeps 0o600", async (t) => {
  await closeScanWorkerPool();
  const home = tempDir("pipi-scan-parallel-prune-");
  const previous = process.env.PI_CODING_AGENT_DIR;
  const previousHome = process.env.PIPI_HOME;
  process.env.PI_CODING_AGENT_DIR = home;
  process.env.PIPI_HOME = path.join(home, "pipi");
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    if (previousHome === undefined) delete process.env.PIPI_HOME;
    else process.env.PIPI_HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const files = [];
  for (let at = 0; at < 40; at++) {
    const file = path.join(home, `prune-${at}.jsonl`);
    fs.writeFileSync(file, [piHeader(`prune-${at}`), user(`prune ${at}`), assistant(`answer ${at}`)].map((row) => JSON.stringify(row)).join("\n") + "\n");
    files.push(file);
  }
  const index = { files: {}, dirty: false };
  await indexEntries(index, files);
  for (const file of files.slice(0, 20)) fs.rmSync(file);
  index.deltaLines = 600; // force the compaction branch after the delta append
  index.deltaBytes = 1;
  await saveIndex(index);
  const reloaded = await loadIndex();
  for (const file of files.slice(0, 20)) assert.equal(reloaded.files[file], undefined, `deleted ${path.basename(file)} was pruned`);
  for (const file of files.slice(20)) assert.ok(reloaded.files[file], `live ${path.basename(file)} survived the prune`);
  if (process.platform !== "win32") assert.equal(fs.statSync(indexPath()).mode & 0o777, 0o600);
});

test("a multi-cwd listing is one batch with a deterministic tie order", async (t) => {
  await closeScanWorkerPool();
  const root = tempDir("pipi-scan-parallel-multi-");
  const previous = process.env.PI_CODING_AGENT_SESSION_DIR;
  const previousHome = process.env.PIPI_HOME;
  process.env.PI_CODING_AGENT_SESSION_DIR = path.join(root, "sessions");
  process.env.PIPI_HOME = path.join(root, "pipi");
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
    else process.env.PI_CODING_AGENT_SESSION_DIR = previous;
    if (previousHome === undefined) delete process.env.PIPI_HOME;
    else process.env.PIPI_HOME = previousHome;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const first = "/tmp/w3b-cwd-first";
  const second = "/tmp/w3b-cwd-second";
  const rows = (id) => [piHeader(id), user(`same time ${id}`, 5), assistant(`same answer ${id}`, 5)];
  for (const name of ["b", "a", "c"]) {
    const dir = piSessionsDir(first);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${name}.jsonl`), rows(name).map((row) => JSON.stringify(row)).join("\n") + "\n");
  }
  const extDir = externalSessionsDir(second);
  fs.mkdirSync(extDir, { recursive: true });
  fs.writeFileSync(
    path.join(extDir, "only.pipi-agent.jsonl"),
    [
      { type: "pipi_external_session", version: 2, id: "only", agentId: "codex", created: 5, modified: 5, firstMessage: "same time external" },
      { type: "message", message: { role: "user", timestamp: 5, content: "same time external" } },
    ]
      .map((row) => JSON.stringify(row))
      .join("\n") + "\n",
  );
  const index = { files: {}, dirty: false };
  const cold = await listSessionsForCwds([first, second], index);
  assert.deepEqual(Object.keys(cold), [first, second]);
  assert.deepEqual(
    cold[first].map((item) => path.basename(item.path)),
    ["a.jsonl", "b.jsonl", "c.jsonl"],
    "equal `modified` values keep the sorted file order",
  );
  assert.equal(cold[second].length, 1);
  const warm = await listSessionsForCwds([first, second], index);
  assert.deepEqual(warm, cold, "a warm listing reproduces the same order and values");
  await closeScanWorkerPool();
});

test("single-file indexEntry stays on the in-process path", async (t) => {
  await closeScanWorkerPool();
  const dir = tempDir("pipi-scan-parallel-single-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "single.jsonl");
  fs.writeFileSync(file, [piHeader("single"), user("single task"), assistant("single answer")].map((row) => JSON.stringify(row)).join("\n") + "\n");
  const before = scanWorkerDiagnostics();
  const index = { files: {}, dirty: false };
  const entry = await indexEntry(index, file);
  const after = scanWorkerDiagnostics();
  assert.deepEqual(entry, await scanSessionFile(file, fs.statSync(file)));
  assert.equal(after.created, before.created);
  assert.equal(after.chunks, before.chunks);
});

test("a new scan burst cancels an armed idle timer instead of killing active workers mid-scan", async (t) => {
  await closeScanWorkerPool();
  const dir = tempDir("pipi-scan-parallel-idle-");
  const previousIdle = process.env.PIPI_SESSION_INDEX_WORKER_IDLE_MS;
  process.env.PIPI_SESSION_INDEX_WORKER_IDLE_MS = "140";
  t.after(async () => {
    if (previousIdle === undefined) delete process.env.PIPI_SESSION_INDEX_WORKER_IDLE_MS;
    else process.env.PIPI_SESSION_INDEX_WORKER_IDLE_MS = previousIdle;
    await closeScanWorkerPool();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const files = buildCorpus(dir);
  const expected = await fullScanAll(files);

  // Burst #1 creates the pool and arms the 140ms idle timer upon completion.
  const first = await indexEntries({ files: {}, dirty: false }, files);
  assert.deepEqual(first, expected);
  const afterFirst = scanWorkerDiagnostics();
  assert.ok(afterFirst.alive >= 2, "the pool is up after burst #1");

  // Wait 90ms (just shy of 140ms), then drive consecutive bursts spanning past
  // the original 140ms deadline: the idle timer must be cancelled and re-armed,
  // never terminating workers mid-burst or forcing an in-process fallback.
  await new Promise((resolve) => setTimeout(resolve, 90));
  const burst2 = await indexEntries({ files: {}, dirty: false }, files);
  assert.deepEqual(burst2, expected);
  await new Promise((resolve) => setTimeout(resolve, 90));
  const burst3 = await indexEntries({ files: {}, dirty: false }, files);
  assert.deepEqual(burst3, expected);

  const afterBursts = scanWorkerDiagnostics();
  assert.equal(afterBursts.fallbacks, afterFirst.fallbacks, "no idle-timer kill / fallback during active bursts");
  assert.equal(afterBursts.created, afterFirst.created, "the same workers served all three bursts");
  assert.ok(afterBursts.alive >= 2, "workers remain alive immediately after burst #3");

  // Once truly idle past 140ms, the idle timer still reaps the pool cleanly.
  await new Promise((resolve) => setTimeout(resolve, 260));
  assert.equal(scanWorkerDiagnostics().alive, 0, "idle workers still terminate after true idleness");
});

test("concurrent indexEntries bursts share the worker pool without head-of-line stalling", async (t) => {
  await closeScanWorkerPool();
  const dirA = tempDir("pipi-scan-parallel-conc-a-");
  const dirB = tempDir("pipi-scan-parallel-conc-b-");
  t.after(async () => {
    await closeScanWorkerPool();
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  });

  // Batch A fits in 1 worker chunk (16 files, >1 MB); Batch B has 48 files (>1 MB, 3 chunks).
  const filesA = [];
  const bigChunk = pad("concurrent batch A tool output payload ", 80 * 1024);
  for (let at = 0; at < 16; at++) {
    const file = path.join(dirA, `conc-a-${at}.jsonl`);
    fs.writeFileSync(
      file,
      [piHeader(`conc-a-${at}`), user(`task A ${at}`), toolResult(`${bigChunk} ${at}`, 2), assistant(`answer A ${at}`, 3)]
        .map((row) => JSON.stringify(row))
        .join("\n") + "\n",
    );
    filesA.push(file);
  }
  const filesB = buildCorpus(dirB).slice(0, 48);
  const [expectedA, expectedB] = await Promise.all([fullScanAll(filesA), fullScanAll(filesB)]);
  const before = scanWorkerDiagnostics();

  const [scannedA, scannedB] = await Promise.all([
    indexEntries({ files: {}, dirty: false }, filesA),
    indexEntries({ files: {}, dirty: false }, filesB),
  ]);

  const after = scanWorkerDiagnostics();
  assert.deepEqual(scannedA, expectedA);
  assert.deepEqual(scannedB, expectedB);
  assert.equal(after.fallbacks, before.fallbacks);
  assert.equal(after.jobs - before.jobs, 2);
});
