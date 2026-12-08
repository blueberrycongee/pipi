import { getLangMeta, tfFor, trFor, type Lang } from "./i18n";

/** Small formatters shared by the screens. Pure functions: no signals, no I/O. */

/** The last part of a path: a folder's own name. */
export function basename(path: string) {
  const trimmed = path.replace(/\/+$/, "");
  return trimmed.slice(trimmed.lastIndexOf("/") + 1) || "/";
}

/** A path with the home directory written `~`. */
export function tildePath(path: string, home: string) {
  if (home && home !== "/" && (path === home || path.startsWith(`${home}/`))) return `~${path.slice(home.length)}`;
  return path;
}

/**
 * Middle-shortens a long file path (`~/.nvm/versions/node/v24.13.0/bin/claude` →
 * `~/.nvm/…/v24.13.0/bin/claude`) so both its origin and its basename stay readable
 * on a single line without awkward mid-segment wrapping.
 */
export function compactPath(path: string, maxChars = 36) {
  if (path.length <= maxChars) return path;
  const parts = path.split("/").filter(Boolean);
  const leadingSlash = path.startsWith("/");
  if (parts.length <= 2) {
    const keepHead = Math.max(8, Math.floor((maxChars - 1) * 0.45));
    const keepTail = Math.max(8, maxChars - 1 - keepHead);
    return `${path.slice(0, keepHead)}…${path.slice(-keepTail)}`;
  }
  const prefix = leadingSlash ? `/${parts[0]}` : parts[0] === "~" && parts.length > 3 ? `~/${parts[1]}` : parts[0];
  let tail = parts[parts.length - 1];
  for (let i = parts.length - 2; i >= 1; i--) {
    const candidate = `${parts[i]}/${tail}`;
    if (prefix.length + 2 + candidate.length > maxChars) break;
    tail = candidate;
  }
  const joined = `${prefix}/…/${tail}`;
  if (joined.length <= maxChars) return joined;
  const budget = Math.max(10, maxChars - prefix.length - 2);
  return `${prefix}/…/${tail.slice(-budget)}`;
}

/** How long ago, briefly: "now", "5m", "3h", "2d", then a date. */
export function relativeTime(then: number, now = Date.now(), lang: Lang = "en") {
  const minutes = Math.floor((now - then) / 60_000);
  if (minutes < 1) return trFor(lang, "now", "刚刚");
  if (minutes < 60) return tfFor(lang, "{count}m", "{count}分钟", { count: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return tfFor(lang, "{count}h", "{count}小时", { count: hours });
  const days = Math.floor(hours / 24);
  if (days < 7) return tfFor(lang, "{count}d", "{count}天", { count: days });
  try {
    return new Date(then).toLocaleDateString(getLangMeta(lang).bcp47, { month: "short", day: "numeric" });
  } catch {
    return new Date(then).toLocaleDateString("en-US", { month: "short", day: "numeric" });
  }
}

/** Returns a valid positive finite epoch timestamp, or `undefined` for missing/legacy-zero timestamps. */
export function validTimestamp(at: unknown): number | undefined {
  return typeof at === "number" && Number.isFinite(at) && at > 0 ? at : undefined;
}

/** Whether two epoch-ms timestamps fall on the same local calendar day. */
export function isSameLocalDay(a: number, b: number): boolean {
  const da = new Date(a);
  const db = new Date(b);
  return da.getFullYear() === db.getFullYear() && da.getMonth() === db.getMonth() && da.getDate() === db.getDate();
}

/**
 * Apple Messages style centered conversation timestamp:
 * - Today (first or crossing day): "Today 13:50" / "今天 13:50"
 * - Subsequent divider on the same calendar day (`sameDayOmitDay`): "14:25"
 * - Yesterday: "Yesterday 22:14" / "昨天 22:14"
 * - Within last 7 days: "Sat 18:20" / "周六 18:20"
 * - Earlier in same year: "Dec 6, 18:20" / "12月6日 18:20"
 * - Prior year: "Dec 6, 2025, 18:20" / "2025年12月6日 18:20"
 */
export function conversationTime(ts: number, now = Date.now(), lang: Lang = "en", sameDayOmitDay = false): string {
  if (validTimestamp(ts) === undefined) return "";
  const date = new Date(ts);
  const clock = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  if (sameDayOmitDay) return clock;
  const nowDate = new Date(now);
  const startOfTs = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const startOfToday = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate()).getTime();
  const diffDays = Math.round((startOfToday - startOfTs) / 86_400_000);
  if (diffDays === 0) return `${trFor(lang, "Today", "今天")} ${clock}`;
  if (diffDays === 1) return `${trFor(lang, "Yesterday", "昨天")} ${clock}`;
  const bcp47 = getLangMeta(lang).bcp47;
  if (diffDays > 1 && diffDays < 7) {
    try {
      const weekday = new Intl.DateTimeFormat(bcp47, { weekday: "short" }).format(date);
      return `${weekday} ${clock}`;
    } catch {
      const weekday = new Intl.DateTimeFormat("en-US", { weekday: "short" }).format(date);
      return `${weekday} ${clock}`;
    }
  }
  const opts: Intl.DateTimeFormatOptions =
    date.getFullYear() === nowDate.getFullYear()
      ? { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }
      : { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" };
  try {
    return new Intl.DateTimeFormat(bcp47, opts).format(date);
  } catch {
    return new Intl.DateTimeFormat("en-US", opts).format(date);
  }
}

/** A moment by the clock: "14:05" today, the date before it on any other day. */
export function clockTime(then: number, now = Date.now(), lang: Lang = "en") {
  const at = new Date(then);
  const clock = `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
  if (new Date(now).setHours(0, 0, 0, 0) === new Date(then).setHours(0, 0, 0, 0)) return clock;
  try {
    return `${at.toLocaleDateString(getLangMeta(lang).bcp47, { month: "short", day: "numeric" })} ${clock}`;
  } catch {
    return `${at.toLocaleDateString("en-US", { month: "short", day: "numeric" })} ${clock}`;
  }
}

/** The day a time falls in, relative to today, for grouping a list. */
export function dayGroup(then: number, now = Date.now(), lang: Lang = "en"): string {
  const startOfToday = new Date(now).setHours(0, 0, 0, 0);
  if (then >= startOfToday) return trFor(lang, "Today", "今天");
  if (then >= startOfToday - 86_400_000) return trFor(lang, "Yesterday", "昨天");
  if (then >= startOfToday - 7 * 86_400_000) return trFor(lang, "Previous 7 days", "过去 7 天");
  return trFor(lang, "Older", "更早");
}

/** A duration for people: "320ms", "4.2s", "1m 12s". */
export function duration(ms: number) {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)}s`;
  return `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`;
}

/** 1234 → "1.2k", 1500000 → "1.5M", 13927800000 → "13.9B". */
export function compactNumber(n: number) {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n < 1000) return String(Math.round(n));
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0).replace(/\.0$/, "")}k`;
  if (n < 1_000_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  return `${(n / 1_000_000_000).toFixed(1).replace(/\.0$/, "")}B`;
}

/** Comma-grouped integer: 12345 → "12,345". */
export function formatInteger(n: number) {
  if (!Number.isFinite(n)) return "0";
  return Math.round(n)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** US dollars: "$0", "$0.0040", "$1.27", "$1,240.50". */
export function money(dollars: number) {
  if (!Number.isFinite(dollars) || dollars === 0) return "$0";
  if (dollars < 0.01) return `$${dollars.toFixed(4)}`;
  return `$${dollars.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ",")}`;
}

/** Bounds text for the screen: the first `maxLines` lines and `maxChars` characters, and how many lines were left out. */
export function clip(text: string, maxLines: number, maxChars = 24_000) {
  let shown = text.length > maxChars ? text.slice(0, maxChars) : text;
  const lines = shown.split("\n");
  const total = text.split("\n").length;
  if (lines.length > maxLines) shown = lines.slice(0, maxLines).join("\n");
  const kept = Math.min(lines.length, maxLines);
  return { text: shown.replace(/\s+$/, ""), hidden: Math.max(0, total - kept) };
}
