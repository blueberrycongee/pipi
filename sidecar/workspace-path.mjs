// Which folders may be a top-level Workspace (`工作区`), and which are only
// scratch space a run happened to use.
//
// A temp tree, an OS per-user temp directory, or a pipi task checkout branched
// from one is working memory: a session may run there, but the folder never
// earns a slot in the person's curated project list. Classification is pure
// string arithmetic, separator-agnostic, and shared by the daemon (MCP
// `workspaces_list`, registry sweeps) and the UI (prefs, sidebar) so both sides
// answer the same way.
import { pipiProjectListPath } from "./worktree-path.mjs";

/** Temp roots every POSIX-ish platform spells the same way (`/private/*` covers macOS's symlink aliases). */
const POSIX_TEMP_ROOTS = [
  "/tmp",
  "/private/tmp",
  "/var/tmp",
  "/private/var/tmp",
  "/var/folders",
  "/private/var/folders",
  "/dev/shm",
];

/** Windows' two well-known temp spellings, matched case-insensitively. */
const WINDOWS_TEMP_ROOTS = [
  /^[a-z]:\/windows\/temp(?:\/|$)/,
  /^[a-z]:\/users\/[^/]+\/appdata\/local\/temp(?:\/|$)/,
];

const isWindowsPath = (dir) => /^[a-z]:\//i.test(dir) || /^\/\/[^/]+\/[^/]+/.test(dir);

/**
 * One spelling for comparisons: `/` separators, no doubled or trailing
 * slashes, and lower-case on Windows drive/UNC paths. Never rewrites the
 * caller's string — matching only.
 */
export function normalizeWorkspaceDir(cwd) {
  if (typeof cwd !== "string" || !cwd.trim()) return "";
  let dir = cwd.trim().replace(/\\/g, "/");
  // A UNC path's leading `//` is the server marker, not a doubled separator:
  // collapsing it turns `\\server\share\repo` into `/server/share/repo`, which
  // `isWindowsPath` then reads as a POSIX path with no drive.
  if (dir.startsWith("//")) dir = `//${dir.slice(2).replace(/\/{2,}/g, "/")}`;
  else dir = dir.replace(/\/{2,}/g, "/");
  // A drive root keeps its only separator (`c:/`); every deeper spelling drops
  // the trailing one.
  if (dir.length > 1 && dir.endsWith("/") && !/^[a-z]:\/$/i.test(dir)) dir = dir.slice(0, -1);
  return isWindowsPath(dir) ? dir.toLowerCase() : dir;
}

/** Whether `dir` is `root` itself or lives inside it (both already normalized). */
function isUnder(dir, root) {
  if (!dir || !root) return false;
  if (dir === root) return true;
  return dir.startsWith(root.endsWith("/") ? root : `${root}/`);
}

/** A temp root worth matching: not blank, not a filesystem root. */
function usableTempRoot(root) {
  const dir = normalizeWorkspaceDir(root);
  if (!dir || dir === "/") return undefined;
  // `TEMP=c:\` / `TMP=c:` name a whole drive, not a scratch folder: matching it
  // would classify every project on that drive as ephemeral.
  if (/^[a-z]:\/?$/i.test(dir)) return undefined;
  return dir;
}

/**
 * Whether `cwd` is scratch space rather than a real project.
 *
 * `options.tempRoots` lets each caller add its platform's own spelling
 * (`os.tmpdir()` on the daemon, `TMPDIR`/`TEMP`/`TMP` in the UI).
 * `options.homeDir` guards sandboxed automated tests whose `HOME` itself sits
 * inside a temp tree: children of that home are fixtures, not scratch, so they
 * stay project-shaped. A real user account's home is never inside a temp root.
 */
export function isEphemeralWorkspacePath(cwd, options = {}) {
  if (typeof cwd !== "string" || !cwd.trim()) return false;
  // A malformed `.pipi-worktrees` entry names no owning repository: it is a
  // leftover of a task checkout, never a project of its own.
  const base = pipiProjectListPath(cwd);
  if (base === undefined || !base) return true;
  const dir = normalizeWorkspaceDir(base);
  if (!dir) return false;

  const tempRoots = [];
  for (const root of [...POSIX_TEMP_ROOTS, ...(Array.isArray(options.tempRoots) ? options.tempRoots : [])]) {
    const normalized = usableTempRoot(root);
    if (normalized && !tempRoots.includes(normalized)) tempRoots.push(normalized);
  }

  const matched = WINDOWS_TEMP_ROOTS.some((pattern) => pattern.test(dir)) || tempRoots.some((root) => isUnder(dir, root));
  if (!matched) return false;

  const homeDir = typeof options.homeDir === "string" ? normalizeWorkspaceDir(options.homeDir) : "";
  if (homeDir && isUnder(dir, homeDir)) {
    // Only a home that itself lives under a temp root can hit this (a sandboxed
    // test harness); its own children are fixtures the run needs to see.
    const homeInsideTemp = tempRoots.some((root) => root !== homeDir && isUnder(homeDir, root));
    if (homeInsideTemp) return false;
  }
  return true;
}

/**
 * The path a workspace list may carry: a task checkout folded onto its owning
 * repository, and nothing ephemeral. `undefined` means "not a workspace".
 */
export function workspaceListPath(cwd, options = {}) {
  if (typeof cwd !== "string" || !cwd.trim()) return undefined;
  const base = pipiProjectListPath(cwd);
  if (!base) return undefined;
  return isEphemeralWorkspacePath(base, options) ? undefined : base;
}
