// pipi's delegated-task worktrees live beside the repositories they branch from:
//
//   <projects>/<repo>                           — the real project
//   <projects>/.pipi-worktrees/<repo>/<task>    — a temporary task checkout
//
// The layout match is pure string arithmetic and separator-agnostic: a path may
// be spelled with `/`, `\`, or a mixture on Windows. Matching never rewrites the
// input; reconstruction uses the separator the path itself used after the marker.
const WORKTREE_SEGMENT = /(^|[\\/])\.pipi-worktrees([\\/]|$)/;

function worktreeMarker(cwd) {
  if (typeof cwd !== "string" || !cwd) return undefined;
  const clean = cwd.replace(/[\\/]+$/, "");
  const match = WORKTREE_SEGMENT.exec(clean);
  if (!match) return undefined;
  return {
    clean,
    root: clean.slice(0, match.index),
    rest: clean.slice(match.index + match[0].length),
    separator: match[2] || (clean.includes("\\") ? "\\" : "/"),
  };
}

/** Whether `cwd` is inside pipi's temporary-worktree area. */
export function isPipiWorktreePath(cwd) {
  return Boolean(worktreeMarker(cwd));
}

/** The real repository a pipi worktree path branched from, when its layout says so. */
export function pipiWorktreeBaseCwd(cwd) {
  const marker = worktreeMarker(cwd);
  if (!marker || !marker.root) return undefined;
  const rest = marker.rest.split(/[\\/]+/).filter(Boolean);
  if (rest.length < 2) return undefined;
  return `${marker.root}${marker.separator}${rest[0]}`;
}

/**
 * The only path allowed into the user-facing project list: a pipi worktree
 * becomes its owning repository; a malformed entry inside the worktree area is
 * dropped rather than shown as a project of its own.
 */
export function pipiProjectListPath(cwd) {
  if (typeof cwd !== "string" || !cwd) return undefined;
  return pipiWorktreeBaseCwd(cwd) ?? (isPipiWorktreePath(cwd) ? undefined : cwd);
}
