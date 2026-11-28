// The separator-agnostic layout matcher lives in the sidecar so the daemon,
// the worktree helper, and the UI all read a worktree path the same way.
import {
  isPipiWorktreePath as sharedIsPipiWorktreePath,
  pipiProjectListPath,
  pipiWorktreeBaseCwd as sharedPipiWorktreeBaseCwd,
} from "../sidecar/worktree-path.mjs";

/** Whether `cwd` is inside pipi's temporary-worktree area. */
export function isPipiWorktreePath(cwd: string | undefined): boolean {
  return sharedIsPipiWorktreePath(cwd);
}

/** The real repository a pipi worktree path branched from, when its layout says so. */
export function pipiWorktreeBaseCwd(cwd: string | undefined): string | undefined {
  return sharedPipiWorktreeBaseCwd(cwd);
}

/**
 * The only path allowed into the user-facing project list: a pipi worktree
 * becomes its owning repository; a malformed entry inside the worktree area is
 * dropped rather than shown as a project of its own.
 */
export function projectListPath(cwd: string | undefined): string | undefined {
  return pipiProjectListPath(cwd);
}
