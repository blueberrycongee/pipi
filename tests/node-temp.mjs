// Test-only temp trees for `node --test` suites.
//
// Every `mkdtemp` created through here is removed when the suite finishes, so
// a failing assertion, a thrown error, or a skipped final cleanup hook cannot
// leave a tree in `$TMPDIR`. Removal runs after the file's tests and their
// `t.after` hooks, stops any daemon still rooted in the tree, then deletes
// until the path stays gone: a daemon boot spends about a second unpacking an
// external agent's self-extracting cache (`$HOME/Library/Caches/copilot` is
// ~328 MB) and that child can outlive both the test and its daemon.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after } from "node:test";

const created = new Set();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** `fs.mkdtempSync` under `os.tmpdir()`, with suite-end removal guaranteed. */
export function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  created.add(dir);
  return dir;
}

/** The pids of daemons whose `daemon.json` lives at the tree's root or one level in. */
function daemonPids(root) {
  const pids = new Set();
  const files = [path.join(root, "daemon.json")];
  let names = [];
  try {
    names = fs.readdirSync(root, { withFileTypes: true });
  } catch {}
  for (const name of names) {
    if (name.isDirectory()) files.push(path.join(root, name.name, "daemon.json"));
  }
  for (const file of files) {
    try {
      const instance = JSON.parse(fs.readFileSync(file, "utf8"));
      if (Number.isInteger(instance.pid) && instance.pid > 0 && instance.pid !== process.pid) pids.add(instance.pid);
    } catch {}
  }
  return pids;
}

/** Removes `dir`, retrying while a late writer recreates it. */
export async function removeTempDir(dir) {
  const pids = daemonPids(dir);
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {}
  }
  const stopBy = Date.now() + 3_000;
  while (pids.size && Date.now() < stopBy) {
    for (const pid of pids) {
      try {
        process.kill(pid, 0);
      } catch {
        pids.delete(pid);
      }
    }
    if (pids.size) await sleep(50);
  }

  // Delete once; when a writer recreates the tree, back off instead of
  // deleting under it (that only prolongs its self-extraction), then try
  // again until the path stays gone.
  let absent = 0;
  let backoff = 0;
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
    } catch {}
    await sleep(200);
    if (!fs.existsSync(dir)) {
      absent += 1;
      if (absent >= 3) return;
      continue;
    }
    absent = 0;
    backoff = backoff ? Math.min(backoff * 2, 5_000) : 1_500;
    await sleep(backoff);
  }
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch {}
}

after(async () => {
  const dirs = [...created].reverse();
  created.clear();
  for (const dir of dirs) await removeTempDir(dir);
});
