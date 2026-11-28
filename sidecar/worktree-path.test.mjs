import assert from "node:assert/strict";
import test from "node:test";
import { isPipiWorktreePath, pipiProjectListPath, pipiWorktreeBaseCwd } from "./worktree-path.mjs";

test("pipi worktree layout matching accepts POSIX and Windows separators without rewriting spelling", () => {
  const posix = "/code/.pipi-worktrees/pipi/task-x";
  assert.equal(isPipiWorktreePath(posix), true);
  assert.equal(pipiWorktreeBaseCwd(posix), "/code/pipi");
  assert.equal(pipiProjectListPath(posix), "/code/pipi");

  const windows = "C:\\code\\.pipi-worktrees\\pipi\\task-x";
  assert.equal(isPipiWorktreePath(windows), true);
  assert.equal(pipiWorktreeBaseCwd(windows), "C:\\code\\pipi");
  assert.equal(pipiProjectListPath(windows), "C:\\code\\pipi");

  const mixed = "C:/code/.pipi-worktrees/pipi/task-x";
  assert.equal(pipiWorktreeBaseCwd(mixed), "C:/code/pipi");
  assert.equal(pipiProjectListPath("/code/project"), "/code/project");
  assert.equal(pipiProjectListPath("/code/.pipi-worktrees/pipi"), undefined);
});
