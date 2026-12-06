// The frontend face of the shared workspace classifier (`sidecar/workspace-path.mjs`).
// Temp roots reach it through `lib/env.ts`’s `env()`, never the global process object (INV-02).
import { env } from "./env";
import {
  isEphemeralWorkspacePath as sharedIsEphemeralWorkspacePath,
  normalizeWorkspaceDir as sharedNormalizeWorkspaceDir,
  workspaceListPath as sharedWorkspaceListPath,
} from "../sidecar/workspace-path.mjs";

/** This process's own temp spellings, read the one sanctioned way. */
function tempRoots(): string[] {
  return [env("TMPDIR"), env("TEMP"), env("TMP")].filter((root): root is string => !!root);
}

let workspaceHomeProvider: (() => string | undefined) | undefined;

/** Registers the active backend's home directory (including a connected remote host's home) for the sandboxed-home guard. */
export function setWorkspaceHomeProvider(provider: (() => string | undefined) | undefined) {
  workspaceHomeProvider = provider;
}

function currentHomeDir(): string | undefined {
  return workspaceHomeProvider?.() || env("HOME") || env("USERPROFILE");
}

/** Whether `cwd` is scratch space rather than a real project. */
export function isEphemeralWorkspacePath(cwd: string | undefined): boolean {
  return sharedIsEphemeralWorkspacePath(cwd, { tempRoots: tempRoots(), homeDir: currentHomeDir() });
}

/** One spelling for path comparisons (separator-agnostic, Windows lower-cased). */
export function normalizeWorkspaceDir(cwd: string | undefined): string {
  return sharedNormalizeWorkspaceDir(cwd);
}

/** The path a workspace list may carry, or `undefined` when the folder is not one. */
export function workspaceListPath(cwd: string | undefined): string | undefined {
  return sharedWorkspaceListPath(cwd, { tempRoots: tempRoots(), homeDir: currentHomeDir() });
}
