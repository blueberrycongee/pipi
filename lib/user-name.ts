import { env } from "./env";

const GENERIC_NAMES = new Set(["root", "administrator", "admin", "user", "default", "system", "unknown", "owner", "guest"]);

function basenameOf(path: string): string {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? "";
}

function stripWindowsDomain(name: string): string {
  // `DOMAIN\andy` is an account name; `C:\Users\Andy` is a path and never arrives here.
  const match = name.match(/^[^\\/]{1,64}\\([^\\/]+)$/);
  return match?.[1] ?? name;
}

function capitalizeWord(word: string): string {
  return word ? word.charAt(0).toUpperCase() + word.slice(1) : word;
}

function friendlyCase(name: string): string {
  const collapsed = name.replace(/\s+/g, " ").trim();
  if (!collapsed) return "";
  if (/^[a-z0-9._-]+$/.test(collapsed)) {
    return collapsed
      .split(/[._-]+/)
      .filter(Boolean)
      .map(capitalizeWord)
      .join(" ");
  }
  if (/^[a-z][a-z ]*$/.test(collapsed)) {
    return collapsed.split(" ").map(capitalizeWord).join(" ");
  }
  return collapsed;
}

function cleanName(raw: string | undefined, pathLike = false): string | undefined {
  if (!raw) return undefined;
  let name = raw.trim().replace(/^["']+|["']+$/g, "");
  if (!name) return undefined;
  name = pathLike ? basenameOf(name) : stripWindowsDomain(name);
  name = name.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (!name || name.length > 64) return undefined;
  if (GENERIC_NAMES.has(name.toLowerCase())) return undefined;
  const friendly = friendlyCase(name);
  return friendly && !GENERIC_NAMES.has(friendly.toLowerCase()) ? friendly : undefined;
}

/**
 * The account name the shell can greet with, resolved synchronously from the
 * environment. Platform account enumeration would block first paint; omitting
 * the name is better than ever saying "Welcome, undefined".
 */
/** The pure resolution rules, injectable so tests can model each platform's environment. */
export function resolveUserDisplayName(read: (key: string) => string | undefined): string | undefined {
  for (const key of ["USER", "USERNAME", "LOGNAME"] as const) {
    const name = cleanName(read(key));
    if (name) return name;
  }
  for (const key of ["USERPROFILE", "HOME"] as const) {
    const name = cleanName(read(key), true);
    if (name) return name;
  }
  return undefined;
}

export function userDisplayName(): string | undefined {
  return resolveUserDisplayName(env);
}
