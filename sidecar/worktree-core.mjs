// Git worktree operations shared by the CLI wrapper and the daemon's read-only RPC.
import fsp from "node:fs/promises";
import path from "node:path";
import { childEnv, execBinary, resolveBinary } from "./env-paths.mjs";
import { pipiWorktreeBaseCwd } from "./worktree-path.mjs";

const gitBin = () => resolveBinary("git") || "git";

async function realpath(cwd) {
  return fsp.realpath(cwd).catch(() => undefined);
}

function inside(base, cwd) {
  const rel = path.relative(base, cwd);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** The primary repository in the caller's own spelling when symlinks make git answer its physical path. */
async function projectPathInInputSpelling(cwd, primaryCwd) {
  const primaryReal = await realpath(primaryCwd);
  if (!primaryReal) return primaryCwd;
  const layoutBase = pipiWorktreeBaseCwd(cwd);
  if (layoutBase && (await realpath(layoutBase)) === primaryReal) return layoutBase;
  const cwdReal = await realpath(cwd);
  if (!cwdReal || !inside(primaryReal, cwdReal)) return primaryCwd;
  const rel = path.relative(primaryReal, cwdReal);
  let candidate = cwd.replace(/\/+$/, "");
  const depth = rel ? rel.split(path.sep).length : 0;
  for (let i = 0; i < depth; i++) candidate = path.dirname(candidate);
  return (await realpath(candidate)) === primaryReal ? candidate : primaryCwd;
}

async function git(cwd, args) {
  const { stdout, stderr, code } = await execBinary(gitBin(), args, { cwd, env: childEnv(), timeout: 20_000 });
  if (code !== 0) throw new Error(stderr.trim() || `git ${args[0]} exited with ${code}`);
  return stdout.trim();
}

export async function worktreeStatus(inputCwd) {
  const cwd = path.resolve(inputCwd || process.cwd());
  // All three reads are independent; outside a repository they simply fail
  // together. Starting them together keeps one git process, not three serial
  // probe generations, on the critical path.
  const [root, branchStatus, rawList] = await Promise.all([
    git(cwd, ["rev-parse", "--show-toplevel"]).catch(() => undefined),
    git(cwd, ["status", "--porcelain=v2", "--branch"]).catch(() => ""),
    git(cwd, ["worktree", "list", "--porcelain"]).catch(() => ""),
  ]);
  if (!root) return { isGitRepo: false };
  let branch = "HEAD";
  let headCommit = "";
  const dirtyLines = [];
  for (const line of branchStatus.split("\n")) {
    if (line.startsWith("# branch.oid ")) headCommit = line.slice(13, 20).trim();
    else if (line.startsWith("# branch.head ")) branch = line.slice(14).trim() || "HEAD";
    else if (line && !line.startsWith("#")) dirtyLines.push(line);
  }
  const porcelain = dirtyLines.join("\n");
  const worktrees = [];
  let current = {};
  for (const line of rawList.split("\n")) {
    if (!line.trim()) {
      if (current.path) worktrees.push(current);
      current = {};
      continue;
    }
    if (line.startsWith("worktree ")) current.path = line.slice(9).trim();
    else if (line.startsWith("HEAD ")) current.headCommit = line.slice(5, 13).trim();
    else if (line.startsWith("branch ")) current.branch = line.slice(7).replace(/^refs\/heads\//, "").trim();
  }
  if (current.path) worktrees.push(current);
  return { isGitRepo: true, root, branch, headCommit, dirty: porcelain.length > 0, worktrees };
}

export async function createWorktree(inputCwd, inputLabel = "agent") {
  const cwd = path.resolve(inputCwd || process.cwd());
  const label = inputLabel.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/\.{2,}/g, "-").replace(/^[-.]+|[-.]+$/g, "") || "agent";
  const root = await git(cwd, ["rev-parse", "--show-toplevel"]);
  // In a linked worktree `--show-toplevel` is that checkout, while
  // `--git-common-dir` points back at the primary repository's `.git`.
  // The project a task belongs to is always that primary repository.
  const commonDir = await git(root, ["rev-parse", "--git-common-dir"]).catch(() => ".git");
  const commonPath = path.isAbsolute(commonDir) ? commonDir : path.resolve(root, commonDir);
  const primaryCwd = path.basename(commonPath) === ".git" ? path.dirname(commonPath) : root;
  const baseCwd = await projectPathInInputSpelling(cwd, primaryCwd);
  const baseBranch = await git(root, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "HEAD");
  const stamp = Date.now().toString(36).slice(-5);
  const branch = `pipi/${label}-${stamp}`;
  const repoName = path.basename(baseCwd);
  const baseDir = path.join(path.dirname(baseCwd), ".pipi-worktrees", repoName);
  await fsp.mkdir(baseDir, { recursive: true });
  const wtPath = path.join(baseDir, `${label}-${stamp}`);
  await git(root, ["worktree", "add", "-b", branch, wtPath, "HEAD"]);
  const headCommit = await git(wtPath, ["rev-parse", "--short", "HEAD"]).catch(() => "");
  return { path: wtPath, branch, baseCwd, baseBranch, headCommit, dirty: false };
}

export async function diffWorktree(inputPath) {
  const wtPath = path.resolve(inputPath || process.cwd());
  // The two reads are independent: one git generation, not two serial ones.
  const [stat, diffStat] = await Promise.all([
    git(wtPath, ["status", "--short"]).catch(() => ""),
    git(wtPath, ["diff", "--stat", "HEAD"]).catch(() => ""),
  ]);
  return { dirty: stat.length > 0, statusShort: stat, diffStat: diffStat || stat };
}

/**
 * Whether `cwd` sits inside a work tree, without spawning Node or git: walk up
 * for a `.git` marker (a directory in a primary checkout, a `gitdir:` file in a
 * linked worktree).  A bare repository has no work tree to branch a session in,
 * which is also what `rev-parse --show-toplevel` answered.
 */
export async function isGitRepository(inputCwd) {
  let dir = path.resolve(inputCwd || process.cwd());
  // A path that does not exist is not a work tree, even when one of its
  // ancestors is: `start_session` must not branch a checkout in a typo.
  if (!(await fsp.stat(dir).catch(() => undefined))) return false;
  for (let depth = 0; depth < 256; depth++) {
    const stat = await fsp.stat(path.join(dir, ".git")).catch(() => undefined);
    if (stat) return true;
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
  return false;
}

const WORKTREE_DIFF_TTL_MS = 2_000;
const worktreeDiffCache = new Map(); // path -> {key, at, value}

/** Drops a cached diff (a turn ended or a checkout was removed). */
export function evictWorktreeDiffCache(inputPath) {
  if (!inputPath) return;
  worktreeDiffCache.delete(path.resolve(inputPath));
}

/**
 * The git state a diff depends on: the index's mtime plus HEAD, the ref's tip
 * where refs actually live, and packed-refs.  In a linked worktree the `.git`
 * file points at `<common>/worktrees/<name>`; HEAD is local there but the refs
 * it names and `packed-refs` are shared through `commondir`.  Reading the ref
 * beside the worktree-local HEAD instead would never see `reset --soft` or
 * `commit --amend`, leaving a stale “clean” answer in the TTL cache.
 */
async function worktreeProbeKey(wtPath) {
  let gitDir = path.join(wtPath, ".git");
  let stat = await fsp.stat(gitDir).catch(() => undefined);
  if (stat?.isFile()) {
    const pointer = await fsp.readFile(gitDir, "utf8").catch(() => "");
    const match = /^gitdir:\s*(.+)$/m.exec(pointer);
    if (match) gitDir = path.resolve(wtPath, match[1].trim());
    stat = await fsp.stat(gitDir).catch(() => undefined);
  }
  let commonDir = gitDir;
  const commonPointer = await fsp.readFile(path.join(gitDir, "commondir"), "utf8").catch(() => "");
  if (commonPointer.trim()) commonDir = path.resolve(gitDir, commonPointer.trim());
  const index = await fsp.stat(path.join(gitDir, "index")).catch(() => undefined);
  const head = await fsp.readFile(path.join(gitDir, "HEAD"), "utf8").catch(() => "");
  const ref = /^ref:\s*(\S+)/.exec(head);
  const tip = ref ? await fsp.readFile(path.join(commonDir, ref[1]), "utf8").catch(() => "") : "";
  const packed = await fsp.stat(path.join(commonDir, "packed-refs")).catch(() => undefined);
  return `${index?.mtimeMs ?? 0}\0${head}\0${tip}\0${packed?.mtimeMs ?? 0}\0${packed?.size ?? 0}`;
}

/**
 * `diffWorktree` behind the repeat-attach cache: keyed by path + git index
 * mtime + HEAD, bounded by a short TTL so an unstaged edit still shows up.
 */
export async function cachedDiffWorktree(inputPath) {
  const wtPath = path.resolve(inputPath || process.cwd());
  const lookupKey = await worktreeProbeKey(wtPath).catch(() => "");
  const hit = worktreeDiffCache.get(wtPath);
  if (hit && hit.key === lookupKey && Date.now() - hit.at < WORKTREE_DIFF_TTL_MS) return hit.value;
  const value = await diffWorktree(wtPath).catch(() => undefined);
  // `git status` may refresh the index itself; store the key the answer was
  // computed against, or the very next probe would needlessly miss.
  const key = await worktreeProbeKey(wtPath).catch(() => lookupKey);
  worktreeDiffCache.set(wtPath, { key, at: Date.now(), value });
  if (worktreeDiffCache.size > 64) worktreeDiffCache.delete(worktreeDiffCache.keys().next().value);
  return value;
}

export async function removeWorktree(inputCwd, worktreePath) {
  if (!worktreePath) throw new Error("Missing worktree path");
  const cwd = path.resolve(inputCwd || process.cwd());
  const root = await git(cwd, ["rev-parse", "--show-toplevel"]);
  await git(root, ["worktree", "remove", "--force", worktreePath]);
  evictWorktreeDiffCache(worktreePath);
  return { removed: true, path: worktreePath };
}
