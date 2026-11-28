import os from "node:os";
import path from "node:path";

const windowsAbsolute = (input) => /^[A-Za-z]:[\\/]/.test(input) || input.startsWith("\\\\");

/**
 * Normalizes a user/agent-supplied local path without requiring the input to
 * use the host's separators. Handles `file://` URLs (including Windows drive
 * URLs) and `~` in both POSIX and Windows spelling. Relative paths resolve
 * against `baseCwd` (or `cwd`); Windows-looking inputs use win32 path rules so
 * the conversion is testable and stable regardless of the host OS.
 */
export function normalizeLocalPathInput(raw, baseCwd, { home = os.homedir(), cwd = process.cwd() } = {}) {
  let input = String(raw || "").trim().split("#")[0];
  if (!input) return undefined;
  if (/^file:\/\//i.test(input)) {
    try {
      input = decodeURIComponent(input.slice("file://".length).replace(/^localhost(?=[/\\])/i, ""));
      if (/^\/[A-Za-z]:[/\\]/.test(input)) input = input.slice(1);
    } catch {}
  } else if (input === "~" || input.startsWith("~/") || input.startsWith("~\\")) {
    if (input === "~") input = home;
    else if (input.startsWith("~\\") || windowsAbsolute(home)) input = path.win32.join(home, input.slice(2));
    else input = path.join(home, input.slice(2));
  }
  if (windowsAbsolute(input)) return path.win32.normalize(input);
  const base = baseCwd || cwd;
  if (windowsAbsolute(base)) return path.win32.resolve(base, input);
  return path.isAbsolute(input) ? path.normalize(input) : path.resolve(base, input);
}
