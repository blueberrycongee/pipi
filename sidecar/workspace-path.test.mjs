// The shared temp/scratch classifier (`sidecar/workspace-path.mjs`): what may
// become a top-level Workspace and what is only a run's scratch space.
//
//   node --test sidecar/workspace-path.test.mjs
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { isEphemeralWorkspacePath, normalizeWorkspaceDir, workspaceListPath } from "./workspace-path.mjs";

test("POSIX temp roots and their macOS /private aliases are ephemeral, and so is everything under them", () => {
  for (const dir of ["/tmp", "/tmp/pipi-ws/w04", "/private/tmp/x", "/var/tmp/scratch", "/private/var/tmp/y", "/var/folders/a/b/T/c", "/private/var/folders/a/b/T/c", "/dev/shm/build"]) {
    assert.equal(isEphemeralWorkspacePath(dir), true, dir);
  }
  // A folder merely starting with the same letters is a real path, not a subpath.
  for (const dir of ["/tmpwork/project", "/var/tmpy", "/Users/pip/code/pipi", "/home/pip"]) {
    assert.equal(isEphemeralWorkspacePath(dir), false, dir);
  }
});

test("Windows temp spellings match case-insensitively with either separator", () => {
  for (const dir of ["C:\\Windows\\Temp", "c:/windows/TEMP/work", "C:\\Users\\Pip\\AppData\\Local\\Temp\\w04", "d:/Users/x/AppData/Local/Temp/y"]) {
    assert.equal(isEphemeralWorkspacePath(dir), true, dir);
  }
  assert.equal(isEphemeralWorkspacePath("C:\\Users\\Pip\\code\\pipi"), false);
  assert.equal(isEphemeralWorkspacePath("C:\\Users\\Pip\\AppData\\Local\\Roaming"), false);
});

test("dynamic temp roots are caller-supplied, and filesystem roots never count", () => {
  const tempRoots = ["/custom/tmp", "C:\\Temp", "/"];
  assert.equal(isEphemeralWorkspacePath("/custom/tmp/run", { tempRoots }), true);
  assert.equal(isEphemeralWorkspacePath("C:/Temp/run", { tempRoots }), true);
  assert.equal(isEphemeralWorkspacePath("/tmp/x", { tempRoots: [] }), true, "the static roots always apply");
  assert.equal(isEphemeralWorkspacePath("/Users/pip/code", { tempRoots: ["/"] }), false, "a filesystem root never swallows everything");
});

test("a pipi task checkout folds onto its repository: a real repo passes, a temp repo is scratch", () => {
  assert.equal(isEphemeralWorkspacePath("/Users/pip/code/.pipi-worktrees/pipi/pip-task"), false);
  assert.equal(isEphemeralWorkspacePath("/Users/pip/code/.pipi-worktrees/pipi/pip-task", { tempRoots: [os.tmpdir()] }), false);
  assert.equal(isEphemeralWorkspacePath("/tmp/pipi-ws/.pipi-worktrees/repo/task"), true, "the base repository sits under a temp root");
  assert.equal(isEphemeralWorkspacePath("/Users/pip/code/.pipi-worktrees/malformed"), true, "a malformed checkout names no repository");
});

test("mixed separators and trailing slashes never slip past", () => {
  assert.equal(isEphemeralWorkspacePath("/tmp\\pipi-ws\\w04"), true);
  assert.equal(isEphemeralWorkspacePath("/tmp/pipi-ws/w04///"), true);
  assert.equal(isEphemeralWorkspacePath("C:\\Windows/Temp\\run/"), true);
  assert.equal(isEphemeralWorkspacePath("/Users\\pip/code/pipi"), false);
  assert.equal(normalizeWorkspaceDir("/tmp//a/"), "/tmp/a");
  assert.equal(normalizeWorkspaceDir("C:\\Users\\Pip\\Code"), "c:/users/pip/code");
});

test("a sandboxed harness home inside a temp root keeps its own children project-shaped", () => {
  const sandbox = path.join(os.tmpdir(), "pipi-daemon-workspaces-test", "home");
  assert.equal(isEphemeralWorkspacePath(sandbox, { tempRoots: [os.tmpdir()], homeDir: sandbox }), false);
  assert.equal(isEphemeralWorkspacePath(path.join(sandbox, "open-project"), { tempRoots: [os.tmpdir()], homeDir: sandbox }), false);
  // A temp sibling outside that home stays scratch: the guard only protects HOME itself.
  assert.equal(isEphemeralWorkspacePath(path.join(os.tmpdir(), "pipi-ws", "w04"), { tempRoots: [os.tmpdir()], homeDir: sandbox }), true);
});

test("workspaceListPath drops temp and malformed paths and folds real checkouts", () => {
  assert.equal(workspaceListPath("/Users/pip/code/pipi"), "/Users/pip/code/pipi");
  assert.equal(workspaceListPath("/Users/pip/code/.pipi-worktrees/pipi/t1"), "/Users/pip/code/pipi");
  assert.equal(workspaceListPath("/tmp/pipi-ws/w04"), undefined);
  assert.equal(workspaceListPath("/Users/pip/code/.pipi-worktrees/malformed"), undefined);
  assert.equal(workspaceListPath(""), undefined);
  assert.equal(workspaceListPath(undefined), undefined);
});

test("a drive-root TEMP/TMP never classifies every project on that drive as ephemeral", () => {
  const project = "C:\\Users\\pip\\code\\app";
  for (const root of ["c:\\", "C:\\", "c:", "C:"])
    assert.equal(isEphemeralWorkspacePath(project, { tempRoots: [root] }), false, `TEMP=${root}`);
  // The real per-user temp spelling still works after the guard.
  assert.equal(isEphemeralWorkspacePath("C:\\Users\\pip\\AppData\\Local\\Temp\\w04", { tempRoots: ["C:\\"] }), true);
  assert.equal(isEphemeralWorkspacePath(project, { tempRoots: ["C:\\Temp"] }), false);
});

test("UNC paths keep their leading double slash through normalization", () => {
  assert.equal(normalizeWorkspaceDir("\\\\server\\share\\repo"), "//server/share/repo");
  assert.equal(normalizeWorkspaceDir("//Server//Share\\repo//"), "//server/share/repo");
  assert.equal(isEphemeralWorkspacePath("\\\\server\\share\\Temp\\w04", { tempRoots: ["\\\\server\\share\\Temp"] }), true);
  assert.equal(isEphemeralWorkspacePath("\\\\server\\share\\repo", { tempRoots: ["\\\\server\\share\\Temp"] }), false);
});
