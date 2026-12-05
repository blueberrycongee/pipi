export interface WorkspacePathOptions {
  /** Extra temp roots this platform spells (the daemon's `os.tmpdir()`, the UI's `TMPDIR`/`TEMP`/`TMP`). */
  tempRoots?: readonly (string | undefined)[];
  /** A sandboxed test harness's home: when it lives inside a temp root, its own children stay project-shaped. */
  homeDir?: string;
}
export function normalizeWorkspaceDir(cwd: string | undefined): string;
export function isEphemeralWorkspacePath(cwd: string | undefined, options?: WorkspacePathOptions): boolean;
export function workspaceListPath(cwd: string | undefined, options?: WorkspacePathOptions): string | undefined;
