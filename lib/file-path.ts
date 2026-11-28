/** Small file-path helpers that treat both `/` and `\` as separators while keeping the path's own spelling. */

/** Drops trailing separators without losing a root (`/`, `C:\`, `\\`). */
export function trimTrailingPathSeparators(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  if (!trimmed) {
    if (path.startsWith("\\\\")) return "\\\\";
    return path[0] === "/" || path[0] === "\\" ? path[0] : "";
  }
  if (/^[A-Za-z]:$/.test(trimmed) && /^[A-Za-z]:[\\/]/.test(path)) return `${trimmed}${path[2]}`;
  return trimmed;
}

/** The last path component, whether the path was written with `/`, `\`, or both. */
export function fileNameOfPath(path: string): string {
  const trimmed = trimTrailingPathSeparators(path);
  const slash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return trimmed.slice(slash + 1) || trimmed;
}

/** The path's parent in its own spelling; `""` when it has no separator (as a bare file name does). */
export function parentPathOf(path: string): string {
  const trimmed = trimTrailingPathSeparators(path);
  const slash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (slash < 0) return "";
  if (slash === 0) return trimmed.startsWith("\\\\") ? "\\\\" : trimmed[0];
  if (slash === 2 && /^[A-Za-z]:[\\/]/.test(trimmed)) return trimmed.slice(0, 3);
  return trimmed.slice(0, slash);
}

/** Joins one file name onto a directory, following the directory's own separator style (`/` whenever it has none). */
export function joinPath(dir: string, name: string): string {
  const clean = trimTrailingPathSeparators(dir);
  if (!clean) return name;
  if (clean.endsWith("/") || clean.endsWith("\\")) return `${clean}${name}`;
  const slash = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  const separator = clean[slash] === "\\" ? "\\" : "/";
  return `${clean}${separator}${name}`;
}

/** Whether `path` sits strictly inside `dir`, with `/` and `\` equivalent and the boundary required. */
export function isPathInside(path: string, dir: string): boolean {
  let base = trimTrailingPathSeparators(dir).replace(/\\/g, "/");
  let target = path.replace(/\\/g, "/");
  if (!base) return false;
  if (/^[A-Za-z]:[\\/]/.test(dir) || dir.startsWith("\\\\")) {
    base = base.toLowerCase();
    target = target.toLowerCase();
  }
  const prefix = base.endsWith("/") ? base : `${base}/`;
  return target.startsWith(prefix);
}
