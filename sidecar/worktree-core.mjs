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
  const stat = await git(wtPath, ["status", "--short"]).catch(() => "");
  const diffStat = await git(wtPath, ["diff", "--stat", "HEAD"]).catch(() => "");
  return { dirty: stat.length > 0, statusShort: stat, diffStat: diffStat || stat };
}

export async function removeWorktree(inputCwd, worktreePath) {
  if (!worktreePath) throw new Error("Missing worktree path");
  const cwd = path.resolve(inputCwd || process.cwd());
  const root = await git(cwd, ["rev-parse", "--show-toplevel"]);
  await git(root, ["worktree", "remove", "--force", worktreePath]);
  return { removed: true, path: worktreePath };
}
