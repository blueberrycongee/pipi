// Worktree probes run in process now.  They must answer exactly what the CLI
// answers, in a plain directory, a primary checkout, and a linked worktree —
// and the daemon's repeat-attach cache must follow the git index, not a clock.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { cachedDiffWorktree, diffWorktree, evictWorktreeDiffCache, isGitRepository, removeWorktree } from "./worktree-core.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKTREE = path.join(__dirname, "worktree.mjs");

const git = (args, cwd) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const cliDiff = (repo) => JSON.parse(execFileSync(process.execPath, [WORKTREE, "diff", repo], { encoding: "utf8" }));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function initRepo(root) {
  fs.mkdirSync(root, { recursive: true });
  git(["init"], root);
  fs.writeFileSync(path.join(root, "README.md"), "test\n");
  git(["add", "README.md"], root);
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "initial"], { cwd: root, encoding: "utf8" });
  return root;
}

test("in-process diff equals the CLI on a clean, dirty, and untracked tree", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-worktree-cache-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repo = initRepo(path.join(tmp, "repo"));

  assert.deepEqual(await diffWorktree(repo), cliDiff(repo));
  assert.equal((await diffWorktree(repo)).dirty, false);

  fs.writeFileSync(path.join(repo, "README.md"), "test\nchanged\n");
  fs.writeFileSync(path.join(repo, "new.txt"), "untracked\n");
  const inProcess = await diffWorktree(repo);
  assert.deepEqual(inProcess, cliDiff(repo));
  assert.equal(inProcess.dirty, true);
  assert.match(inProcess.statusShort, /new\.txt/);
  assert.match(inProcess.diffStat, /README\.md/);
});

test("not a repository is a quiet empty diff, like the CLI", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-worktree-cache-plain-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  assert.deepEqual(await diffWorktree(tmp), { dirty: false, statusShort: "", diffStat: "" });
  assert.deepEqual(await diffWorktree(tmp), cliDiff(tmp));
  assert.equal(await isGitRepository(tmp), false);
});

test("a linked worktree is a repository, and its diff matches the CLI", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-worktree-cache-linked-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repo = initRepo(path.join(tmp, "repo"));
  const linked = path.join(tmp, "linked");
  git(["worktree", "add", "-b", "task", linked, "HEAD"], repo);

  assert.equal(fs.statSync(path.join(linked, ".git")).isFile(), true, "a linked worktree has a .git file");
  assert.equal(await isGitRepository(linked), true);
  assert.equal(await isGitRepository(repo), true);
  assert.equal(await isGitRepository(path.join(repo, ".git")), true, "the .git directory itself still answers inside-work-tree");
  assert.deepEqual(await diffWorktree(linked), cliDiff(linked));

  fs.writeFileSync(path.join(linked, "README.md"), "changed in the linked checkout\n");
  assert.deepEqual(await diffWorktree(linked), cliDiff(linked));
  assert.equal((await diffWorktree(linked)).dirty, true);
});

test("isGitRepository agrees with git rev-parse for a repository subdirectory", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-worktree-cache-sub-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repo = initRepo(path.join(tmp, "repo"));
  const nested = path.join(repo, "a", "b");
  fs.mkdirSync(nested, { recursive: true });
  assert.equal(await isGitRepository(nested), git(["rev-parse", "--is-inside-work-tree"], nested) === "true");
  assert.equal(await isGitRepository(nested), true);
  // A typo inside a real repository is still not a work tree to branch from.
  assert.equal(await isGitRepository(path.join(repo, "does-not-exist")), false);
  assert.equal(await isGitRepository(path.join(nested, "missing", "deeper")), false);
});

test("the repeated-attach cache reuses an answer until the git index moves", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-worktree-cache-ttl-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repo = initRepo(path.join(tmp, "repo"));

  const first = await cachedDiffWorktree(repo);
  assert.equal(first.dirty, false);

  // A second probe on the same index state is a cache hit, not another git
  // generation (the status refresh that may touch the index is folded into the
  // stored key).
  const cached = await cachedDiffWorktree(repo);
  assert.equal(cached, first, "the same cached object is served while the key holds");

  // Staging updates `.git/index`, so the next probe re-runs git immediately.
  await sleep(20);
  fs.writeFileSync(path.join(repo, "scratch.txt"), "not staged\n");
  git(["add", "scratch.txt"], repo);
  const refreshed = await cachedDiffWorktree(repo);
  assert.notEqual(refreshed, first, "a moved index invalidates the cache");
  assert.equal(refreshed.dirty, true);
  assert.match(refreshed.statusShort, /scratch\.txt/);
  assert.deepEqual(refreshed, cliDiff(repo));
});

test("a linked worktree sees a ref-only move (reset --soft) instead of a cached clean answer", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-worktree-cache-ref-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repo = initRepo(path.join(tmp, "repo"));
  fs.writeFileSync(path.join(repo, "second.txt"), "second\n");
  git(["add", "second.txt"], repo);
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "second"], { cwd: repo, encoding: "utf8" });
  const linked = path.join(tmp, "linked");
  git(["worktree", "add", "-b", "task", linked, "HEAD"], repo);

  const clean = await cachedDiffWorktree(linked);
  assert.equal(clean.dirty, false);
  // `reset --soft` moves refs/heads/task only: HEAD's `ref:` line and the index
  // stay untouched. A linked worktree keeps that ref in the common git dir.
  git(["reset", "--soft", "HEAD~1"], linked);
  const afterReset = await cachedDiffWorktree(linked);
  assert.equal(afterReset.dirty, true, "a ref-only change must invalidate the diff cache");
  assert.match(afterReset.statusShort, /second\.txt/);
  assert.deepEqual(afterReset, cliDiff(linked));
});

test("evicting the cache after a turn makes an unstaged edit visible at once", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-worktree-cache-evict-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repo = initRepo(path.join(tmp, "repo"));
  const first = await cachedDiffWorktree(repo);
  assert.equal(first.dirty, false);

  fs.writeFileSync(path.join(repo, "README.md"), "edited immediately after the turn\n");
  assert.equal(await cachedDiffWorktree(repo), first, "the short TTL still serves the old answer before eviction");
  evictWorktreeDiffCache(repo);
  const refreshed = await cachedDiffWorktree(repo);
  assert.notEqual(refreshed, first);
  assert.equal(refreshed.dirty, true);
  assert.match(refreshed.statusShort, /README\.md/);
});

test("removing a worktree drops its cached diff", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-worktree-cache-remove-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repo = initRepo(path.join(tmp, "repo"));
  const linked = path.join(tmp, "linked");
  git(["worktree", "add", "-b", "task", linked, "HEAD"], repo);
  const cached = await cachedDiffWorktree(linked);
  assert.equal(cached.dirty, false);
  await removeWorktree(repo, linked);
  assert.equal(fs.existsSync(linked), false);
  assert.equal(await isGitRepository(linked), false);
});
