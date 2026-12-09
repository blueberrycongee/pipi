// Test-only temp trees for `node --test` suites.
//
// Every `mkdtemp` created through here is removed when the suite finishes, so
// a failing assertion, a thrown error, or a skipped final cleanup hook cannot
// leave a tree in `$TMPDIR`. Removal runs after the file's tests and their
// `t.after` hooks, stops any daemon still rooted in the tree, then deletes
// until the path stays gone: a daemon boot spends about a second unpacking an
// external agent's self-extracting cache (`$HOME/Library/Caches/copilot` is
// ~328 MB) and that child can outlive both the test and its daemon.
import { execFileSync } from "node:child_process";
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

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function descendantPids(rootPid) {
  if (process.platform === "win32") return [];
  let rows = "";
  try {
    rows = execFileSync("ps", ["-eo", "pid=,ppid="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return [];
  }
  const children = new Map();
  for (const line of rows.split("\n")) {
    const [pidText, ppidText] = line.trim().split(/\s+/);
    const pid = Number(pidText);
    const ppid = Number(ppidText);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
    if (!children.has(ppid)) children.set(ppid, []);
    children.get(ppid).push(pid);
  }
  const out = [];
  const queue = [...(children.get(rootPid) ?? [])];
  const seen = new Set([rootPid]);
  while (queue.length) {
    const pid = queue.shift();
    if (seen.has(pid)) continue;
    seen.add(pid);
    out.push(pid);
    queue.push(...(children.get(pid) ?? []));
  }
  return out;
}

function signalIfAlive(pid, signal) {
  if (!processAlive(pid)) return;
  try {
    process.kill(pid, signal);
  } catch {}
}
export async function stopChildProcess(child, graceMs = 1_000) {
  if (!child || !Number.isInteger(child.pid)) return;
  const pid = child.pid;
  const done = () => child.exitCode !== null || child.signalCode !== null;
  const descendants = new Set(descendantPids(pid));
  if (!done()) {
    const exited = new Promise((resolve) => child.once("exit", () => resolve(true)));
    signalIfAlive(pid, "SIGTERM");
    const deadline = Date.now() + graceMs;
    while (!done() && Date.now() < deadline) {
      for (const childPid of descendantPids(pid)) descendants.add(childPid);
      await Promise.race([exited, sleep(50)]);
    }
  }

  const lingering = () => [...descendants].filter((childPid) => processAlive(childPid));
  if (!done()) signalIfAlive(pid, "SIGKILL");
  for (const childPid of descendantPids(pid)) descendants.add(childPid);
  for (const childPid of lingering()) signalIfAlive(childPid, "SIGKILL");
  const killBy = Date.now() + 1_000;
  while (Date.now() < killBy) {
    const alive = lingering();
    if (!alive.length && (done() || !processAlive(pid))) return;
    for (const childPid of alive) signalIfAlive(childPid, "SIGKILL");
    if (!done()) signalIfAlive(pid, "SIGKILL");
    await sleep(50);
  }
}


/** Removes `dir`, retrying while a late writer recreates it. */
export async function removeTempDir(dir) {
  const pids = daemonPids(dir);
  const tree = new Map();
  for (const pid of pids) tree.set(pid, new Set(descendantPids(pid)));
  for (const pid of pids) signalIfAlive(pid, "SIGTERM");
  const stopBy = Date.now() + 3_000;
  while (pids.size && Date.now() < stopBy) {
    for (const pid of pids) {
      if (!processAlive(pid)) pids.delete(pid);
      else for (const child of descendantPids(pid)) tree.get(pid)?.add(child);
    }
    if (pids.size) await sleep(50);
  }

  const force = new Set();
  for (const [pid, descendants] of tree) {
    if (processAlive(pid)) {
      force.add(pid);
      for (const child of descendantPids(pid)) descendants.add(child);
    }
    for (const child of descendants) if (processAlive(child)) force.add(child);
  }
  for (const pid of force) signalIfAlive(pid, "SIGKILL");
  const killBy = Date.now() + 1_500;
  while (force.size && Date.now() < killBy) {
    for (const pid of force) if (!processAlive(pid)) force.delete(pid);
    if (force.size) await sleep(50);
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
      if (absent >= 3) {
        created.delete(dir);
        return;
      }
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
