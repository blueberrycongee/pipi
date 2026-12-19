// pipi's event bus and trigger engine (`sidecar/triggers.mjs`):
//
//   const engine = createTriggerEngine({ home, deliver });
//   engine.load();
//   engine.create({ name, source: { type: "topic", topic: "mail.*" }, target: { type: "persona" }, prompt });
//   await engine.emitTopic({ topic: "mail.new", text: "Invoice from ACME" });
//
// Everything between an event and an agent's turn happens here without a model:
// authenticate → dedup → filter → debounce/coalesce → cooldown and hourly limit
// → global pause. Only an event that passes all of it reaches `deliver`, wrapped
// in a `<pipi-event>` envelope. Watching is the same pipeline fed by a poll: an
// `http` or `command` source keeps a baseline and says something only when what
// it watches really changed, a new feed item appeared, or a condition came true. The engine owns `<home>/triggers.json` and the
// bounded `<home>/events.jsonl` ledger (both owner-only); the daemon owns the
// sessions, so the clock, timers, watcher, command runner and `deliver` are
// injected.
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import nodeHttp from "node:http";
import nodeHttps from "node:https";
import nodeTls from "node:tls";
import zlib from "node:zlib";
import { detachSlice, detachString } from "./env-paths.mjs";

export const TRIGGERS_VERSION = 1;
export const LEDGER_LIMIT = 500;
export const WEBHOOK_BODY_LIMIT = 256 * 1024;
export const WEBHOOK_TOLERANCE_MS = 5 * 60 * 1000;
export const SOURCE_TYPES = ["http", "fs", "webhook", "topic", "command", "schedule", "session"];
export const TARGET_TYPES = ["persona", "session", "spawn"];
export const DEFAULT_PERSONA_ID = "default";
export const SESSION_EVENTS = ["idle", "failed", "blocked"];
export const COMMAND_MODES = ["on-change", "on-non-empty", "on-exit-nonzero"];
export const RUNTIME_MODES = ["approval-required", "auto-accept-edits", "full-access"];
export const DEFAULT_SPAWN_MODE = "auto-accept-edits";
export const MIN_COMMAND_INTERVAL_SECONDS = 15;
export const COMMAND_TIMEOUT_MS = 30_000;
export const DEFAULT_SETTLE_MS = 800;
export const ERROR_STREAK_LIMIT = 5;
export const MIN_SCHEDULE_INTERVAL_MINUTES = 5;
export const MAX_SCHEDULE_INTERVAL_MINUTES = 10_080;
export const ONE_SHOT_SCHEDULE_GRACE_MS = 24 * 3600 * 1000;
export const RATE_LIMIT_BACKOFF_MS = 3600 * 1000;
export const MISSED_POLICIES = ["skip", "fire-once"];
export const HTTP_EXTRACTS = ["text", "json", "rss", "regex"];
export const HTTP_CONDITIONS = ["changed", "new-items", "contains", "regex", "lt", "lte", "gt", "gte", "eq"];
export const HTTP_METHODS = ["GET", "POST"];
export const DEFAULT_HTTP_INTERVAL_SECONDS = 300;
export const HTTP_TIMEOUT_MS = 20_000;
export const HTTP_BODY_LIMIT = 2 * 1024 * 1024;
export const REDACTED = "•••";
export const TEST_MODES = ["baseline", "dry-run", "fire"];
const RETRYABLE_INGEST_OUTCOMES = new Set(["skipped_busy", "rate_limited", "error", "paused"]);

const DEFAULT_GUARD = { dedupWindowMs: 60_000, debounceMs: 0, cooldownMs: 0, maxPerHour: 30 };
const FS_DEFAULT_DEBOUNCE_MS = 1500;
const MAX_BATCH = 50;
const MAX_FILES = 16;
const PAYLOAD_BUDGET = 8000;
const SUMMARY_BUDGET = 160;
const COMMAND_OUTPUT_LIMIT = 256 * 1024;
const SCHEDULE_HOP_MS = 30 * 60 * 1000;
const SCHEDULE_LATE_GRACE_MS = 90_000;
const MISSED_SCAN_LIMIT = 10_000;
const FS_RETRY_MS = 30_000;
const TOPIC_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;
const TOPIC_PATTERN = /^(?:\*|[A-Za-z0-9][A-Za-z0-9._:-]{0,119}(?:\.\*)?)$/;
const IGNORED_SEGMENTS = new Set([".git", "node_modules"]);
const IGNORED_NAMES = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);
const IGNORED_SUFFIXES = [".crdownload", ".part", ".tmp", ".download", ".swp", "~"];
const SNAPSHOT_BUDGET = 32 * 1024;
const SEEN_IDS_LIMIT = 500;
const FEED_ITEMS_LIMIT = 200;
const DIFF_LINES = 40;
const VALUE_BUDGET = 500;
const NUMERIC_CONDITIONS = new Set(["lt", "lte", "gt", "gte"]);
const CONDITION_WORDS = { contains: "contains", regex: "matches", lt: "<", lte: "≤", gt: ">", gte: "≥", eq: "=" };

const clip = (text, at) => (text.length > at ? `${detachString(text.slice(0, at))}…` : text);
const oneLine = (text) => String(text ?? "").replace(/\s+/g, " ").trim();
const xml = (text) => String(text).replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[c]);
const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const randomId = (prefix, bytes) => `${prefix}${crypto.randomBytes(bytes).toString("hex")}`;

// ── Webhook authentication ───────────────────────────────────────────────────

export const newWebhookSecret = () => `whsec_${crypto.randomBytes(32).toString("base64")}`;

const secretKey = (secret) => (secret.startsWith("whsec_") ? Buffer.from(secret.slice(6), "base64") : Buffer.from(secret, "utf8"));

/** The `v1,<base64>` Standard Webhooks signature of `"{id}.{timestamp}.{body}"`. */
export function signStandardWebhook(secret, id, timestamp, body) {
  const raw = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ""), "utf8");
  const mac = crypto.createHmac("sha256", secretKey(secret));
  mac.update(Buffer.from(`${id}.${timestamp}.`, "utf8"));
  mac.update(raw);
  return `v1,${mac.digest("base64")}`;
}

const safeEqual = (a, b) => a.length === b.length && crypto.timingSafeEqual(a, b);

/**
 * Authenticates one webhook request: Standard Webhooks headers when any are
 * present (a half-signed request is never downgraded to Bearer), otherwise
 * `Authorization: Bearer <secret>`. Every comparison is constant-time.
 */
export function verifyWebhook({ secret, headers = {}, rawBody = "", now = Date.now() }) {
  if (typeof secret !== "string" || !secret) return { ok: false, status: 401, error: "this trigger has no secret" };
  const h = {};
  for (const [key, value] of Object.entries(headers)) h[key.toLowerCase()] = Array.isArray(value) ? value.join(" ") : String(value ?? "");
  const id = h["webhook-id"];
  const timestamp = h["webhook-timestamp"];
  const signature = h["webhook-signature"];
  if (id || timestamp || signature) {
    if (!id || !timestamp || !signature) return { ok: false, status: 400, error: "incomplete Standard Webhooks headers" };
    if (!/^\d{1,12}$/.test(timestamp)) return { ok: false, status: 400, error: "invalid webhook-timestamp" };
    if (Math.abs(now - Number(timestamp) * 1000) > WEBHOOK_TOLERANCE_MS) {
      return { ok: false, status: 401, error: "webhook-timestamp is outside the replay window" };
    }
    const expected = Buffer.from(signStandardWebhook(secret, id, timestamp, rawBody).slice(3), "base64");
    for (const part of signature.split(/\s+/)) {
      const comma = part.indexOf(",");
      if (comma < 0 || part.slice(0, comma) !== "v1") continue;
      if (safeEqual(Buffer.from(part.slice(comma + 1), "base64"), expected)) return { ok: true, mode: "standard", id };
    }
    return { ok: false, status: 401, error: "signature mismatch" };
  }
  const bearer = /^Bearer\s+(\S+)$/i.exec(h.authorization ?? "");
  if (!bearer) return { ok: false, status: 401, error: "missing credentials" };
  const digest = (text) => crypto.createHash("sha256").update(text, "utf8").digest();
  if (safeEqual(digest(bearer[1]), digest(secret))) return { ok: true, mode: "bearer" };
  return { ok: false, status: 401, error: "bad bearer token" };
}

// ── Cron (5 fields, local time) ──────────────────────────────────────────────

const CRON_FIELDS = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day of month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12, names: ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"] },
  { name: "day of week", min: 0, max: 7, names: ["sun", "mon", "tue", "wed", "thu", "fri", "sat"], zeroNames: true },
];

function cronValue(text, field) {
  const lower = text.toLowerCase();
  if (field.names) {
    const at = field.names.indexOf(lower);
    if (at >= 0) return field.zeroNames ? at : at + field.min;
  }
  if (!/^\d+$/.test(text)) throw new Error(`cron ${field.name}: "${text}" is not a number`);
  const value = Number(text);
  if (value < field.min || value > field.max) throw new Error(`cron ${field.name}: ${value} is outside ${field.min}-${field.max}`);
  return value;
}

function cronField(text, field) {
  const set = new Set();
  for (const part of text.split(",")) {
    if (!part) throw new Error(`cron ${field.name}: empty list item`);
    const [range, stepText] = part.split("/");
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1) throw new Error(`cron ${field.name}: bad step "${stepText}"`);
    let from;
    let to;
    if (range === "*") {
      from = field.min;
      to = field.zeroNames ? 6 : field.max;
    } else if (range.includes("-")) {
      const [a, b] = range.split("-");
      from = cronValue(a, field);
      to = cronValue(b, field);
      if (to < from) throw new Error(`cron ${field.name}: range "${range}" runs backwards`);
    } else {
      from = cronValue(range, field);
      to = stepText === undefined ? from : field.zeroNames ? 6 : field.max;
    }
    for (let value = from; value <= to; value += step) set.add(field.zeroNames && value === 7 ? 0 : value);
  }
  return set;
}

/** Parses `min hour dom month dow`; throws a message naming the bad field. */
export function parseCron(expression) {
  const parts = String(expression ?? "").trim().split(/\s+/);
  if (parts.length !== 5) throw new Error("a cron expression has 5 fields: minute hour day-of-month month day-of-week");
  const [minute, hour, dom, month, dow] = parts.map((part, at) => cronField(part, CRON_FIELDS[at]));
  return { minute, hour, dom, month, dow, domAny: parts[2] === "*", dowAny: parts[4] === "*" };
}

const cronDayMatches = (cron, date) => {
  const dom = cron.dom.has(date.getDate());
  const dow = cron.dow.has(date.getDay());
  // Standard cron: when both day fields are restricted either one matching is enough.
  if (!cron.domAny && !cron.dowAny) return dom || dow;
  return dom && dow;
};

/** The first minute after `after` (ms) the expression matches, in local time; undefined when none within 5 years. */
export function nextCronTime(cron, after) {
  let cursor = Math.floor(after / 60_000) * 60_000 + 60_000;
  const limit = after + 5 * 366 * 24 * 3600 * 1000;
  const forwardLocal = (at, mutate, fallbackMs) => {
    const next = new Date(at);
    mutate(next);
    return next.getTime() > at ? next.getTime() : at + fallbackMs;
  };
  while (cursor <= limit) {
    const date = new Date(cursor);
    if (!cron.month.has(date.getMonth() + 1)) {
      cursor = forwardLocal(cursor, (next) => {
        next.setMonth(next.getMonth() + 1, 1);
        next.setHours(0, 0, 0, 0);
      }, 3600 * 1000);
    } else if (!cronDayMatches(cron, date)) {
      cursor = forwardLocal(cursor, (next) => {
        next.setDate(next.getDate() + 1);
        next.setHours(0, 0, 0, 0);
      }, 3600 * 1000);
    } else if (!cron.hour.has(date.getHours())) {
      cursor = forwardLocal(cursor, (next) => {
        next.setHours(next.getHours() + 1, 0, 0, 0);
      }, 3600 * 1000);
    } else if (!cron.minute.has(date.getMinutes())) {
      cursor += 60_000;
    } else if (cursor > after) {
      return cursor;
    } else {
      cursor += 60_000;
    }
  }
  return undefined;
}

// ── Schedule shape ───────────────────────────────────────────────────────────

/** A recurring wake (`cron` or `everyMinutes`) rather than a one-shot reminder (`at`). */
export const recurringSchedule = (source) => source?.type === "schedule" && Boolean(source.cron || source.everyMinutes);

/** The missed-wake policy a trigger runs under, whether or not it was written down explicitly. */
export function effectiveMissedPolicy(trigger) {
  return trigger.missedPolicy ?? (recurringSchedule(trigger.source) ? "skip" : "fire-once");
}

/** Whether a wake is skipped while its target is already working or blocked. */
export function effectiveSkipIfBusy(trigger) {
  return trigger.skipIfBusy ?? recurringSchedule(trigger.source) === true;
}

/** A compact English description of a schedule, for probes and agent-facing answers. */
export function describeSchedule(source) {
  if (source?.type !== "schedule") return "not a schedule";
  if (source.everyMinutes) {
    const minutes = source.everyMinutes;
    if (minutes % 1440 === 0) return `every ${minutes / 1440} day${minutes === 1440 ? "" : "s"}`;
    if (minutes % 60 === 0) return `every ${minutes / 60} hour${minutes === 60 ? "" : "s"}`;
    return `every ${minutes} minutes`;
  }
  if (source.cron) return `cron "${source.cron}" (local time)`;
  return `once at ${source.at}`;
}

// ── Matching ─────────────────────────────────────────────────────────────────

/** `mail.new` matches itself; `mail.*` matches everything under `mail.`; `*` matches all. */
export function topicMatches(pattern, topic) {
  if (pattern === "*") return true;
  if (pattern.endsWith(".*")) return topic.startsWith(pattern.slice(0, -1));
  return pattern === topic;
}

/** A small glob: `*` within a segment, `**` across them, `?`, and `{a,b}`. */
export function globToRegExp(glob) {
  let out = "";
  let depth = 0;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") {
          i++;
          out += "(?:.*/)?";
        } else out += ".*";
      } else out += "[^/]*";
    } else if (c === "?") out += "[^/]";
    else if (c === "{") {
      depth++;
      out += "(?:";
    } else if (c === "}" && depth > 0) {
      depth--;
      out += ")";
    } else if (c === "," && depth > 0) out += "|";
    else out += c.replace(/[.+^$()|[\]\\{}]/g, "\\$&");
  }
  if (depth) throw new Error(`unbalanced "{" in glob "${glob}"`);
  return new RegExp(`^${out}$`, "i");
}

const toPosix = (file) => file.split(path.sep).join("/");

/** A pattern without a slash is matched against the file's name, otherwise against its path. */
export function globMatches(patterns, file) {
  const list = (Array.isArray(patterns) ? patterns : [patterns]).filter((item) => typeof item === "string" && item);
  if (!list.length) return true;
  const posix = toPosix(file);
  const name = posix.slice(posix.lastIndexOf("/") + 1);
  return list.some((pattern) => {
    const re = globToRegExp(pattern);
    return pattern.includes("/") ? re.test(posix) || re.test(posix.replace(/^\/+/, "")) : re.test(name);
  });
}

/** Files no watcher should react to: VCS and dependency trees, OS droppings, partial downloads. */
export function ignoredPath(relative) {
  const segments = toPosix(relative).split("/").filter(Boolean);
  if (!segments.length) return true;
  if (segments.some((segment) => IGNORED_SEGMENTS.has(segment))) return true;
  const name = segments[segments.length - 1];
  if (IGNORED_NAMES.has(name)) return true;
  const lower = name.toLowerCase();
  return IGNORED_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

const payloadText = (payload) => {
  if (payload === undefined || payload === null) return "";
  if (typeof payload === "string") return payload;
  try {
    return JSON.stringify(payload, null, 2);
  } catch {
    return String(payload);
  }
};

const dig = (value, dotted) => {
  let at = value;
  for (const key of dotted.split(".")) {
    if (at === null || at === undefined) return undefined;
    at = at[key];
  }
  return at;
};

const stableJson = (value) => {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (isObject(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
};

/** Why `event` does not pass `filter`, or undefined when it does. No model, no network. */
export function filterMiss(filter, event) {
  if (!isObject(filter)) return undefined;
  const hay = [event.summary, event.text, payloadText(event.payload)].filter(Boolean).join("\n").slice(0, 65536);
  if (filter.contains !== undefined) {
    const needles = (Array.isArray(filter.contains) ? filter.contains : [filter.contains]).filter((item) => typeof item === "string" && item);
    const lower = hay.toLowerCase();
    if (needles.length && !needles.some((needle) => lower.includes(needle.toLowerCase()))) return `does not contain ${needles.map((n) => `"${n}"`).join(" or ")}`;
  }
  if (typeof filter.regex === "string" && filter.regex) {
    if (!new RegExp(filter.regex, "i").test(hay)) return `does not match /${filter.regex}/`;
  }
  if (isObject(filter.jsonEquals)) {
    for (const [key, want] of Object.entries(filter.jsonEquals)) {
      if (stableJson(dig(event.payload, key)) !== stableJson(want)) return `payload.${key} is not ${JSON.stringify(want)}`;
    }
  }
  if (filter.path !== undefined) {
    const files = event.files ?? [];
    if (!files.some((file) => globMatches(filter.path, file))) return "no file matches the path filter";
  }
  return undefined;
}

// ── Watching: what a response says, and whether that is news ─────────────────

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

const decodeEntities = (value) =>
  String(value).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name) => {
    if (name[0] !== "#") return ENTITIES[name.toLowerCase()] ?? whole;
    const code = name[1].toLowerCase() === "x" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
    return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });

/** A page as its words: no scripts, styles or head, one line per block. */
export function htmlToText(html) {
  return decodeEntities(
    String(html ?? "")
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<(script|style|noscript|template|svg|head)\b[\s\S]*?<\/\1\s*>/gi, " ")
      .replace(/<\/?(?:p|div|br|li|tr|h[1-6]|section|article|header|footer|main|nav|ul|ol|table|blockquote|pre|dd|dt)\b[^>]*>/gi, "\n")
      .replace(/<[^>]+>/g, " "),
  )
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
}

/** `data.items[0].price`, `$.data["unit price"]`, `[-1].tag`; the whole document when empty. */
export function jsonPathGet(value, pathText) {
  const dotted = String(pathText ?? "").trim().replace(/^\$\.?/, "");
  let at = value;
  for (const match of dotted.matchAll(/\[(-?\d+)\]|\[["']([^"']*)["']\]|([^.[\]]+)/g)) {
    if (at === null || at === undefined) return undefined;
    if (match[1] !== undefined) at = Array.isArray(at) ? at.at(Number(match[1])) : at[match[1]];
    else at = at[match[2] ?? match[3]];
  }
  return at;
}

const feedText = (value) => oneLine(decodeEntities(String(value).replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/<[^>]+>/g, " ")));

/** The items of an RSS or Atom feed — `id` (guid, id, link or title), `title`, `link` — with no XML library. */
export function parseFeed(body) {
  const items = [];
  const seen = new Set();
  for (const match of String(body ?? "").matchAll(/<(item|entry)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi)) {
    if (items.length >= FEED_ITEMS_LIMIT) break;
    const inner = match[2];
    const tag = (name) => {
      const found = new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}\\s*>`, "i").exec(inner);
      return found ? feedText(found[1]) : "";
    };
    let link = tag("link");
    if (!link) {
      const links = [...inner.matchAll(/<link\b([^>]*)>/gi)].map((found) => found[1]);
      const picked = links.find((attrs) => /rel=["']alternate["']/i.test(attrs)) ?? links.find((attrs) => !/\brel=/i.test(attrs)) ?? links[0];
      link = picked ? decodeEntities(/href=["']([^"']*)["']/i.exec(picked)?.[1] ?? "") : "";
    }
    const title = tag("title");
    const id = tag("guid") || tag("id") || link || title;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    items.push({ id, ...(title ? { title: clip(title, 200) } : {}), ...(link ? { link } : {}) });
  }
  return items;
}

/** The first number in a value: `$1,299.00` is 1299, `v2.4` is 2.4. NaN when it holds none. */
export function numberOf(value) {
  if (typeof value === "number") return value;
  const found = /-?\d[\d,]*(?:\.\d+)?(?:e[+-]?\d+)?/i.exec(String(value ?? ""));
  return found ? Number(found[0].replace(/,/g, "")) : NaN;
}

/** Whether `value` satisfies a threshold or text condition. */
export function conditionMet(condition, value, want) {
  const have = String(value ?? "");
  switch (condition) {
    case "contains":
      return have.toLowerCase().includes(String(want ?? "").toLowerCase());
    case "regex":
      return new RegExp(String(want ?? ""), "i").test(have);
    case "eq": {
      const a = numberOf(have);
      const b = numberOf(want);
      const numeric = /^\s*[^\dA-Za-z]*-?\d[\d,.]*\s*\S{0,4}\s*$/;
      if (Number.isFinite(a) && Number.isFinite(b) && numeric.test(have) && numeric.test(String(want))) return a === b;
      return have.trim() === String(want ?? "").trim();
    }
    case "lt":
    case "lte":
    case "gt":
    case "gte": {
      const a = numberOf(have);
      const b = numberOf(want);
      if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
      return condition === "lt" ? a < b : condition === "lte" ? a <= b : condition === "gt" ? a > b : a >= b;
    }
  }
  return false;
}

/** What to watch in a response: its words, a JSON value, a feed's items, or a pattern's match. */
export function extractWatched(source, response) {
  const body = String(response.body ?? "");
  switch (source.extract) {
    case "json": {
      let doc;
      try {
        doc = JSON.parse(body);
      } catch {
        throw new Error("the response is not JSON");
      }
      const value = jsonPathGet(doc, source.jsonPath);
      if (value === undefined) throw new Error(`the response has nothing at ${source.jsonPath}`);
      return { value: typeof value === "string" ? value : value !== null && typeof value === "object" ? JSON.stringify(value, null, 2) : String(value) };
    }
    case "rss": {
      const items = parseFeed(body);
      return { value: items.map((item) => item.id).join("\n"), items };
    }
    case "regex": {
      const found = new RegExp(source.pattern, "i").exec(body);
      return { value: found ? oneLine(found[1] ?? found[0]) : "" };
    }
    default:
      return { value: /html/i.test(response.contentType ?? "") || /^\s*<(?:!doctype|html)\b/i.test(body) ? htmlToText(body) : normalizeOutput(body) };
  }
}

/** Lines one text has that the other does not — the whole of what a page diff tells an agent. */
export function lineDiff(before, after) {
  const was = new Set(String(before ?? "").split("\n"));
  const is = new Set(String(after ?? "").split("\n"));
  const added = [...is].filter((line) => line.trim() && !was.has(line));
  const removed = [...was].filter((line) => line.trim() && !is.has(line));
  return { added, removed };
}

/**
 * One reading against the baseline. The first reading is only a baseline —
 * unless a threshold already holds and `fireOnFirstMatch` asks for it; after
 * that a change, a new item, or a condition coming true is news exactly once.
 */
export function judgeWatch(source, prior, current) {
  const hash = sha256(current.value);
  const first = !prior || prior.hash === undefined;
  const next = { hash, value: clip(current.value, SNAPSHOT_BUDGET) };
  const url = source.url;
  if (source.condition === "new-items") {
    const items = current.items ?? [];
    const seen = new Set(prior?.seenIds ?? []);
    const fresh = first ? [] : items.filter((item) => !seen.has(item.id));
    next.seenIds = [...new Set([...items.map((item) => item.id), ...(prior?.seenIds ?? [])])].slice(0, SEEN_IDS_LIMIT);
    if (!fresh.length) return { next };
    const titles = fresh.map((item) => item.title || item.link || item.id);
    return {
      next,
      event: {
        topic: "http.new-items",
        summary: `${fresh.length} new: ${titles.slice(0, 3).join("; ")}${fresh.length > 3 ? "…" : ""}`,
        payload: { url, condition: "new-items", newItems: fresh.slice(0, 20), ...(fresh.length > 20 ? { more: fresh.length - 20 } : {}) },
        dedupKey: `http:${sha256(fresh.map((item) => item.id).join("\n"))}`,
      },
    };
  }
  const previousValue = prior?.value;
  const values = { ...(previousValue !== undefined ? { previousValue: clip(previousValue, VALUE_BUDGET) } : {}), currentValue: clip(current.value, VALUE_BUDGET) };
  if (source.condition === "changed") {
    if (first || prior.hash === hash) return { next };
    const multiline = current.value.includes("\n") || String(previousValue ?? "").includes("\n");
    if (!multiline) {
      return {
        next,
        event: { topic: "http.changed", summary: `Changed: ${clip(oneLine(previousValue), 60) || "(empty)"} → ${clip(oneLine(current.value), 60) || "(empty)"}`, payload: { url, condition: "changed", ...values }, dedupKey: `http:${hash}` },
      };
    }
    const { added, removed } = lineDiff(previousValue, current.value);
    const lines = (list) => list.slice(0, DIFF_LINES).map((line) => clip(line, 300));
    return {
      next,
      event: {
        topic: "http.changed",
        summary: `Changed: +${added.length} −${removed.length} lines${added[0] ? ` · ${clip(oneLine(added[0]), 80)}` : ""}`,
        payload: {
          url,
          condition: "changed",
          added: lines(added),
          removed: lines(removed),
          ...(added.length > DIFF_LINES || removed.length > DIFF_LINES ? { truncated: true } : {}),
        },
        dedupKey: `http:${hash}`,
      },
    };
  }
  const matched = conditionMet(source.condition, current.value, source.value);
  next.matched = matched;
  const news = matched && (first ? source.fireOnFirstMatch === true : !prior.matched || (NUMERIC_CONDITIONS.has(source.condition) && prior.hash !== hash));
  if (!news) return { next };
  const shown = clip(oneLine(current.value), 80);
  return {
    next,
    event: {
      topic: "http.matched",
      summary: source.condition === "contains" || source.condition === "regex" ? `Now ${CONDITION_WORDS[source.condition]} ${JSON.stringify(String(source.value))}` : `${shown} ${CONDITION_WORDS[source.condition]} ${source.value}${previousValue !== undefined && !previousValue.includes("\n") ? ` (was ${clip(oneLine(previousValue), 40)})` : ""}`,
      payload: { url, condition: source.condition, value: source.value, ...values },
      dedupKey: `http:${source.condition}:${hash}`,
    },
  };
}

const NOOP_INVISIBLE = /[\u200b-\u200d\u2060\ufeff]/g;

/** `<pipi-noop/>` alone: an agent woken by an event saying there is nothing to tell the person. */
export const isNoopReply = (reply) => /^`*\s*<pipi-noop\s*\/?>\s*`*$/i.test(String(reply ?? "").replace(NOOP_INVISIBLE, "").trim());

// ── Envelope ─────────────────────────────────────────────────────────────────

/**
 * What an event carries is untrusted: it must not be able to close its own
 * envelope or open another protocol block (`<pipi-message from="user">`).
 */
export const sanitizeEventText = (text) => String(text ?? "").replace(/<(\/?)(pipi-|USER_REQUEST|ADDITIONAL_METADATA)/gi, "&lt;$1$2");

function defaultBody(event) {
  const parts = [];
  if (event.summary) parts.push(event.summary);
  if (event.text && event.text !== event.summary) parts.push(clip(event.text, PAYLOAD_BUDGET));
  const payload = payloadText(event.payload);
  if (payload && payload !== event.text) parts.push(`Payload:\n${clip(payload, PAYLOAD_BUDGET)}`);
  if (event.files?.length) parts.push(`Files:\n${event.files.map((file) => `- ${file}`).join("\n")}`);
  return parts.join("\n\n");
}

/** Fills `{{event.*}}` / `{{trigger.name}}`; a template that names no event field gets the event appended. */
export function renderPrompt(template, trigger, event) {
  const tpl = String(template ?? "").trim();
  if (!tpl) return defaultBody(event);
  let usedEvent = false;
  const body = tpl.replace(/\{\{\s*(event|trigger)\.([A-Za-z0-9_.]+)\s*\}\}/g, (_match, scope, key) => {
    if (scope === "trigger") return key === "name" ? trigger.name : key === "id" ? trigger.id : "";
    usedEvent = true;
    if (key === "summary") return event.summary ?? "";
    if (key === "topic") return event.topic ?? "";
    if (key === "source") return event.source ?? "";
    if (key === "id") return event.id ?? "";
    if (key === "text") return clip(event.text ?? "", PAYLOAD_BUDGET);
    if (key === "at") return new Date(event.at).toISOString();
    if (key === "count") return String(event.count ?? 1);
    if (key === "files") return (event.files ?? []).join("\n");
    if (key === "payload") return clip(payloadText(event.payload), PAYLOAD_BUDGET);
    if (key.startsWith("payload.")) return clip(payloadText(dig(event.payload, key.slice(8))), PAYLOAD_BUDGET);
    return "";
  });
  const rest = defaultBody(event);
  return usedEvent || !rest ? body : `${body}\n\n${rest}`;
}

/** The `<pipi-event>` block an agent reads: attributes escaped, body unable to break out. */
export function renderEnvelope(trigger, event) {
  const summary = clip(oneLine(event.summary), SUMMARY_BUDGET);
  const attrs = [
    `id="${xml(event.id)}"`,
    `trigger="${xml(trigger.id)}"`,
    `name="${xml(trigger.name)}"`,
    `source="${xml(event.source)}"`,
    event.topic ? `topic="${xml(event.topic)}"` : "",
    `at="${event.at}"`,
    summary ? `summary="${xml(summary)}"` : "",
    event.count > 1 ? `count="${event.count}"` : "",
    event.missed ? 'missed="true"' : "",
    event.test ? 'test="true"' : "",
  ].filter(Boolean);
  return `<pipi-event ${attrs.join(" ")}>\n${sanitizeEventText(renderPrompt(trigger.prompt, trigger, event))}\n</pipi-event>`;
}

// ── Trigger validation ───────────────────────────────────────────────────────

const expandHome = (file) => (file === "~" ? os.homedir() : file.startsWith("~/") || file.startsWith("~\\") ? path.join(os.homedir(), file.slice(2)) : file);

const text = (value, what, max = 400) => {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${what} is required`);
  if (value.length > max) throw new Error(`${what} is too long`);
  return value.trim();
};

const optionalText = (value, what, max = 400) => (value === undefined || value === null || value === "" ? undefined : text(value, what, max));

const wholeNumber = (value, what, min, max, fallback) => {
  if (value === undefined || value === null || value === "") return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) throw new Error(`${what} must be a number`);
  return Math.min(max, Math.max(min, Math.round(n)));
};

const stringList = (value, what) => {
  if (value === undefined || value === null || value === "") return undefined;
  const list = (Array.isArray(value) ? value : String(value).split(",")).map((item) => String(item).trim()).filter(Boolean);
  if (list.length > 32) throw new Error(`${what} has too many entries`);
  return list.length ? list : undefined;
};

function normalizeSource(input, previous, { minScheduleIntervalMinutes = MIN_SCHEDULE_INTERVAL_MINUTES } = {}) {
  if (!isObject(input)) throw new Error("source is required");
  const type = input.type;
  if (!SOURCE_TYPES.includes(type)) throw new Error(`source.type must be one of ${SOURCE_TYPES.join(", ")}`);
  switch (type) {
    case "http": {
      const url = text(input.url, "source.url", 2000);
      let parsed;
      try {
        parsed = new URL(url);
      } catch {
        throw new Error("source.url is not a valid URL");
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("source.url must be http or https");
      const method = String(input.method ?? "GET").toUpperCase();
      if (!HTTP_METHODS.includes(method)) throw new Error(`source.method must be one of ${HTTP_METHODS.join(", ")}`);
      const extractInput = isObject(input.extract) ? input.extract : { type: input.extract };
      const extract = extractInput.type ?? "text";
      if (!HTTP_EXTRACTS.includes(extract)) throw new Error(`source.extract must be one of ${HTTP_EXTRACTS.join(", ")}`);
      const conditionInput = isObject(input.condition) ? input.condition : { type: input.condition };
      const condition = conditionInput.type ?? (extract === "rss" ? "new-items" : "changed");
      if (!HTTP_CONDITIONS.includes(condition)) throw new Error(`source.condition must be one of ${HTTP_CONDITIONS.join(", ")}`);
      if (condition === "new-items" && extract !== "rss") throw new Error('the "new-items" condition needs extract: "rss"');
      const jsonPath = extract === "json" ? optionalText(extractInput.jsonPath ?? extractInput.path ?? input.jsonPath, "source.jsonPath", 400) : undefined;
      const pattern = extract === "regex" ? text(extractInput.pattern ?? extractInput.regex ?? input.pattern, "source.pattern", 500) : undefined;
      if (pattern) {
        try {
          new RegExp(pattern, "i");
        } catch (error) {
          throw new Error(`source.pattern is not a valid pattern: ${error.message}`);
        }
      }
      let value;
      if (condition !== "changed" && condition !== "new-items") {
        const raw = conditionInput.value ?? input.value;
        if (raw === undefined || raw === null || String(raw).trim() === "") throw new Error(`the "${condition}" condition needs source.value`);
        value = NUMERIC_CONDITIONS.has(condition) ? Number(raw) : String(raw).slice(0, 500);
        if (NUMERIC_CONDITIONS.has(condition) && !Number.isFinite(value)) throw new Error(`the "${condition}" condition needs a number in source.value`);
        if (condition === "regex") {
          try {
            new RegExp(value, "i");
          } catch (error) {
            throw new Error(`source.value is not a valid pattern: ${error.message}`);
          }
        }
      }
      let headers;
      if (input.headers !== undefined && input.headers !== null) {
        if (!isObject(input.headers)) throw new Error("source.headers maps header names to values");
        const entries = Object.entries(input.headers);
        if (entries.length > 20) throw new Error("source.headers has too many entries");
        headers = {};
        for (const [name, raw] of entries) {
          const key = String(name).trim().toLowerCase();
          if (!/^[a-z0-9!#$%&'*+.^_`|~-]+$/.test(key)) throw new Error(`source.headers: "${name}" is not a header name`);
          // A listing shows header values redacted; one sent back that way keeps what it had.
          const kept = raw === REDACTED ? (previous?.type === "http" ? previous.headers?.[key] : undefined) : String(raw ?? "");
          if (kept === undefined || /[\r\n]/.test(kept) || kept.length > 4000) continue;
          headers[key] = kept;
        }
        if (!Object.keys(headers).length) headers = undefined;
      }
      const body = method === "POST" ? optionalText(input.body, "source.body", 8000) : undefined;
      return {
        type,
        url: parsed.toString(),
        method,
        ...(headers ? { headers } : {}),
        ...(body ? { body } : {}),
        intervalSeconds: wholeNumber(input.intervalSeconds, "source.intervalSeconds", MIN_COMMAND_INTERVAL_SECONDS, 86_400, DEFAULT_HTTP_INTERVAL_SECONDS),
        extract,
        ...(jsonPath ? { jsonPath } : {}),
        ...(pattern ? { pattern } : {}),
        condition,
        ...(value !== undefined ? { value } : {}),
        ...(input.fireOnFirstMatch === true ? { fireOnFirstMatch: true } : {}),
      };
    }
    case "fs": {
      const watched = path.resolve(expandHome(text(input.path, "source.path", 1024)));
      const glob = stringList(input.glob, "source.glob");
      for (const pattern of glob ?? []) globToRegExp(pattern);
      const extensions = stringList(input.extensions, "source.extensions")?.map((ext) => (ext.startsWith(".") ? ext : `.${ext}`).toLowerCase());
      const events = stringList(input.events, "source.events");
      if (events?.some((kind) => kind !== "add" && kind !== "change")) throw new Error('source.events may hold "add" and "change"');
      return {
        type,
        path: watched,
        ...(input.recursive === true ? { recursive: true } : {}),
        ...(glob ? { glob } : {}),
        ...(extensions ? { extensions } : {}),
        ...(events ? { events } : {}),
        settleMs: wholeNumber(input.settleMs, "source.settleMs", 50, 60_000, DEFAULT_SETTLE_MS),
        ...(input.attachFiles === true ? { attachFiles: true } : {}),
      };
    }
    case "webhook": {
      const kept = previous?.type === "webhook" && input.rotateSecret !== true ? previous.secret : undefined;
      return { type, secret: kept ?? newWebhookSecret() };
    }
    case "topic": {
      const topic = text(input.topic, "source.topic", 122);
      if (!TOPIC_PATTERN.test(topic)) throw new Error('source.topic is a dotted name, optionally ending in ".*" (mail.new, mail.*)');
      return { type, topic };
    }
    case "command": {
      const mode = input.mode ?? "on-change";
      if (!COMMAND_MODES.includes(mode)) throw new Error(`source.mode must be one of ${COMMAND_MODES.join(", ")}`);
      const cwd = optionalText(input.cwd, "source.cwd", 1024);
      if (input.allowNonZero !== undefined && typeof input.allowNonZero !== "boolean") throw new Error("source.allowNonZero must be a boolean");
      return {
        type,
        command: text(input.command, "source.command", 4000),
        ...(cwd ? { cwd: path.resolve(expandHome(cwd)) } : {}),
        intervalSeconds: wholeNumber(input.intervalSeconds, "source.intervalSeconds", MIN_COMMAND_INTERVAL_SECONDS, 86_400, 60),
        mode,
        ...(input.includeStderr === true ? { includeStderr: true } : {}),
        ...(input.allowNonZero === true ? { allowNonZero: true } : {}),
      };
    }
    case "schedule": {
      const cron = optionalText(input.cron, "source.cron", 120);
      const at = optionalText(input.at, "source.at", 64);
      const every = input.everyMinutes === undefined || input.everyMinutes === null || input.everyMinutes === "" ? undefined : Number(input.everyMinutes);
      const kinds = [cron !== undefined, every !== undefined, at !== undefined].filter(Boolean).length;
      if (kinds !== 1) throw new Error("a schedule needs either source.cron, source.everyMinutes or source.at (exactly one)");
      if (cron) {
        parseCron(cron);
        return { type, cron: cron.split(/\s+/).join(" ") };
      }
      if (every !== undefined) {
        if (!Number.isInteger(every) || every < minScheduleIntervalMinutes || every > MAX_SCHEDULE_INTERVAL_MINUTES) {
          throw new Error(`source.everyMinutes must be an integer from ${minScheduleIntervalMinutes} to ${MAX_SCHEDULE_INTERVAL_MINUTES} minutes`);
        }
        return { type, everyMinutes: every };
      }
      const when = Date.parse(at);
      if (!Number.isFinite(when)) throw new Error("source.at must be an ISO date and time");
      return { type, at: new Date(when).toISOString() };
    }
    case "session": {
      const events = stringList(input.events, "source.events") ?? ["idle"];
      const names = events.map((kind) => kind.replace(/^session\./, ""));
      if (names.some((kind) => !SESSION_EVENTS.includes(kind))) throw new Error(`source.events may hold ${SESSION_EVENTS.join(", ")}`);
      const cwd = optionalText(input.cwd, "source.cwd", 1024);
      return {
        type,
        events: [...new Set(names)],
        ...(optionalText(input.agentId, "source.agentId", 120) ? { agentId: input.agentId.trim() } : {}),
        ...(cwd ? { cwd: path.resolve(expandHome(cwd)) } : {}),
        ...(optionalText(input.personaId, "source.personaId", 120) ? { personaId: input.personaId.trim() } : {}),
        ...(optionalText(input.parentId, "source.parentId", 120) ? { parentId: input.parentId.trim() } : {}),
      };
    }
  }
  throw new Error("unknown source");
}

function normalizeTarget(input) {
  if (!isObject(input)) throw new Error("target is required");
  if (!TARGET_TYPES.includes(input.type)) throw new Error(`target.type must be one of ${TARGET_TYPES.join(", ")}`);
  switch (input.type) {
    case "persona": {
      const personaId = optionalText(input.personaId, "target.personaId", 120);
      const agent = optionalText(input.agent, "target.agent", 120);
      const runtimeMode = optionalText(input.runtimeMode, "target.runtimeMode", 40);
      if (runtimeMode && !RUNTIME_MODES.includes(runtimeMode)) throw new Error(`target.runtimeMode must be one of ${RUNTIME_MODES.join(", ")}`);
      return { type: "persona", ...(personaId ? { personaId } : {}), ...(agent ? { agent } : {}), ...(runtimeMode ? { runtimeMode } : {}) };
    }
    case "session":
      return { type: "session", sessionId: text(input.sessionId ?? input.session, "target.sessionId", 120) };
    case "spawn": {
      const runtimeMode = input.runtimeMode ?? DEFAULT_SPAWN_MODE;
      if (!RUNTIME_MODES.includes(runtimeMode)) throw new Error(`target.runtimeMode must be one of ${RUNTIME_MODES.join(", ")}`);
      const title = optionalText(input.title, "target.title", 120);
      const model = optionalText(input.model, "target.model", 200);
      const thinking = optionalText(input.thinking, "target.thinking", 60);
      return {
        type: "spawn",
        agent: text(input.agent, "target.agent", 120),
        cwd: path.resolve(expandHome(text(input.cwd, "target.cwd", 1024))),
        ...(title ? { title } : {}),
        ...(input.worktree === true ? { worktree: true } : {}),
        ...(model ? { model } : {}),
        ...(thinking ? { thinking } : {}),
        runtimeMode,
      };
    }
  }
  throw new Error("unknown target");
}

/** A persona target that names nobody: omitted, null, or only whitespace. */
const unnamedPersonaId = (value) => value === undefined || value === null || (typeof value === "string" && !value.trim());

/** What an agent gets for an unnamed persona target it cannot inherit. */
export const PERSONA_TARGET_REQUIRED = "target.personaId is required when target.type is 'persona' and the caller is not a Super Agent";

/**
 * Fills in who `{ type: "persona" }` wakes on a create/update input. To a Super
 * Agent caller it means "me"; every other agent caller must name one, because
 * silently falling back to `default` would hand its watch to Pip. Only the
 * person's own control channel has no caller, and there the default Super Agent
 * is exactly what the app shows — so it is recorded, never left implicit.
 * Persisted triggers are never re-normalized on load; older ones keep their
 * shape and resolve as they always did.
 */
export function resolvePersonaTarget(target, { caller, previousTarget } = {}) {
  if (!isObject(target) || target.type !== "persona" || !unnamedPersonaId(target.personaId)) return target;
  if (caller?.persona === true) return { ...target, personaId: caller.personaId || DEFAULT_PERSONA_ID };
  if (caller) throw new Error(PERSONA_TARGET_REQUIRED);
  const kept = previousTarget?.type === "persona" && !unnamedPersonaId(previousTarget.personaId) ? previousTarget.personaId : DEFAULT_PERSONA_ID;
  return { ...target, personaId: kept };
}

function normalizeFilter(input) {
  if (input === undefined || input === null) return undefined;
  if (!isObject(input)) throw new Error("filter must be an object");
  const out = {};
  const contains = stringList(input.contains, "filter.contains");
  if (contains) out.contains = contains;
  const regex = optionalText(input.regex, "filter.regex", 500);
  if (regex) {
    try {
      new RegExp(regex, "i");
    } catch (error) {
      throw new Error(`filter.regex is not a valid pattern: ${error.message}`);
    }
    out.regex = regex;
  }
  if (input.jsonEquals !== undefined && input.jsonEquals !== null) {
    if (!isObject(input.jsonEquals)) throw new Error("filter.jsonEquals maps payload paths to values");
    if (Object.keys(input.jsonEquals).length) out.jsonEquals = input.jsonEquals;
  }
  const globs = stringList(input.path, "filter.path");
  if (globs) {
    for (const pattern of globs) globToRegExp(pattern);
    out.path = globs;
  }
  return Object.keys(out).length ? out : undefined;
}

function normalizeGuard(input, sourceType, previous) {
  const base = previous ?? { ...DEFAULT_GUARD, ...(sourceType === "fs" ? { debounceMs: FS_DEFAULT_DEBOUNCE_MS } : {}) };
  const from = isObject(input) ? input : {};
  return {
    dedupWindowMs: wholeNumber(from.dedupWindowMs, "dedupWindowMs", 0, 24 * 3600 * 1000, base.dedupWindowMs),
    debounceMs: wholeNumber(from.debounceMs, "debounceMs", 0, 3600 * 1000, base.debounceMs),
    cooldownMs: wholeNumber(from.cooldownMs, "cooldownMs", 0, 24 * 3600 * 1000, base.cooldownMs),
    maxPerHour: wholeNumber(from.maxPerHour, "maxPerHour", 1, 600, base.maxPerHour),
  };
}

const GUARD_KEYS = ["dedupWindowMs", "debounceMs", "cooldownMs", "maxPerHour"];

/** Guard fields are accepted at the top level too — what an agent writing a tool call reaches for. */
const guardInput = (input) => {
  const out = { ...(isObject(input.guard) ? input.guard : {}) };
  for (const key of GUARD_KEYS) if (input[key] !== undefined) out[key] = input[key];
  return out;
};

/**
 * A trigger as stored, from what a person or an agent asked for. With `previous`
 * the input is a patch: fields left out keep their value, a webhook keeps its
 * secret, and the runtime state stays unless the source itself changed.
 */
export function normalizeTrigger(input, previous, at = Date.now(), scheduleLimits = {}) {
  if (!isObject(input)) throw new Error("a trigger is an object");
  let sourceInput =
    input.source === undefined
      ? previous?.source
      : previous && isObject(input.source) && (input.source.type ?? previous.source.type) === previous.source.type
        ? { ...previous.source, ...input.source }
        : input.source;
  // cron, everyMinutes and at are mutually exclusive: naming one in a schedule patch retires the others.
  if (previous?.source.type === "schedule" && isObject(input.source) && (input.source.type ?? "schedule") === "schedule" && isObject(sourceInput)) {
    const keys = ["cron", "everyMinutes", "at"];
    const named = keys.filter((key) => input.source[key] !== undefined && input.source[key] !== null && input.source[key] !== "");
    if (named.length) {
      sourceInput = { ...sourceInput };
      for (const key of keys) if (!named.includes(key)) delete sourceInput[key];
    }
  }
  const source = normalizeSource(sourceInput, previous?.source, scheduleLimits);
  const targetInput =
    input.target === undefined
      ? previous?.target
      : previous && isObject(input.target) && (input.target.type ?? previous.target.type) === previous.target.type
        ? { ...previous.target, ...input.target }
        : input.target;
  const target = normalizeTarget(targetInput);
  const filter = input.filter === undefined ? previous?.filter : normalizeFilter(input.filter);
  const guard = normalizeGuard(guardInput(input), source.type, previous?.source.type === source.type ? previous.guard : undefined);
  const prompt = input.prompt === undefined ? (previous?.prompt ?? "") : String(input.prompt ?? "");
  if (prompt.length > 20_000) throw new Error("prompt is too long");
  const missedPolicy = input.missedPolicy === undefined ? previous?.missedPolicy : input.missedPolicy;
  if (missedPolicy !== undefined && !MISSED_POLICIES.includes(missedPolicy)) throw new Error(`missedPolicy must be one of ${MISSED_POLICIES.join(", ")}`);
  const skipIfBusy = input.skipIfBusy === undefined ? previous?.skipIfBusy : input.skipIfBusy;
  if (skipIfBusy !== undefined && typeof skipIfBusy !== "boolean") throw new Error("skipIfBusy must be a boolean");
  const sourceChanged = !previous || stableJson({ ...previous.source, secret: undefined }) !== stableJson({ ...source, secret: undefined });
  const once = source.type === "schedule" && source.at ? true : input.once === undefined ? previous?.once === true : input.once === true;
  const trigger = {
    id: previous?.id ?? randomId("trg_", 5),
    name: input.name === undefined && previous ? previous.name : clip(text(input.name, "name", 200), 80),
    enabled: input.enabled === undefined ? (previous?.enabled ?? true) : input.enabled === true,
    source,
    ...(filter ? { filter } : {}),
    guard,
    target,
    prompt,
    ...(once ? { once: true } : {}),
    ...(missedPolicy ? { missedPolicy } : {}),
    ...(skipIfBusy !== undefined ? { skipIfBusy } : {}),
    createdAt: previous?.createdAt ?? at,
    updatedAt: at,
    createdBy: previous?.createdBy ?? (typeof input.createdBy === "string" ? input.createdBy : "user"),
    ceiling: lowerMode(previous?.ceiling, RUNTIME_MODES.includes(input.ceiling) ? input.ceiling : undefined) ?? "full-access",
    state: sourceChanged || input.resetState === true ? { fireCount: previous?.state?.fireCount ?? 0, lastFiredAt: previous?.state?.lastFiredAt } : { ...previous.state },
  };
  const spentSchedule = source.type === "schedule" && source.at && trigger.state.completedAt && !sourceChanged;
  // Re-enabling by hand clears a breaker trip and re-arms a finished watch; a fired one-shot time needs a new time.
  if (trigger.enabled && previous && !previous.enabled) {
    trigger.state.errorStreak = 0;
    delete trigger.state.disabledReason;
    if (!spentSchedule) delete trigger.state.completedAt;
  }
  if (spentSchedule) trigger.enabled = false;
  return trigger;
}

/** The more conservative of two runtime modes: a trigger's ceiling is set once and only ever comes down. */
function lowerMode(a, b) {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return RUNTIME_MODES.indexOf(b) < RUNTIME_MODES.indexOf(a) ? b : a;
}

const secretHint = (secret) => `${secret.slice(0, 10)}…${secret.slice(-4)}`;

// ── Proxied HTTP transport ──────────────────────────────────────────────────
// Node's own proxy-aware fetch is opt-in at process startup (`NODE_USE_ENV_PROXY`),
// while a daemon usually starts from a GUI shell. This small transport covers the
// common HTTP/HTTPS proxy case itself; SOCKS entries are ignored rather than half-used.

const envValue = (env, name) => env?.[name] ?? env?.[name.toUpperCase()];
const stripIpv6Brackets = (host) => host.replace(/^\[(.*)\]$/, "$1");
const hostForAuthority = (host) => (host.includes(":") ? `[${host}]` : host);

function ipv4InCidr(host, cidr) {
  const [base, bitsText] = cidr.split("/");
  const bits = Number(bitsText);
  if (!Number.isInteger(bits) || bits < 0 || bits > 32) return false;
  const parse = (value) => {
    const parts = value.split(".").map(Number);
    return parts.length === 4 && parts.every((part) => Number.isInteger(part) && part >= 0 && part <= 255)
      ? parts.reduce((acc, part) => ((acc << 8) | part) >>> 0, 0)
      : undefined;
  };
  const ip = parse(host);
  const network = parse(base);
  if (ip === undefined || network === undefined) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (ip & mask) === (network & mask);
}

function bypassesProxy(target, noProxy) {
  if (!noProxy) return false;
  const host = stripIpv6Brackets(target.hostname).toLowerCase();
  const port = target.port || (target.protocol === "https:" ? "443" : "80");
  for (const piece of String(noProxy).split(/[\s,]+/)) {
    let entry = piece.trim().toLowerCase();
    if (!entry) continue;
    if (entry === "*") return true;
    let entryPort;
    const portMatch = /^(.*):(\d+)$/.exec(entry);
    if (portMatch && !entry.startsWith("[")) {
      entry = portMatch[1];
      entryPort = portMatch[2];
    } else if (/^\[(.+)\]:(\d+)$/.test(entry)) {
      const match = /^\[(.+)\]:(\d+)$/.exec(entry);
      entry = match[1];
      entryPort = match[2];
    }
    if (entryPort && entryPort !== port) continue;
    entry = entry.replace(/^\*\./, ".").replace(/^\[/, "").replace(/\]$/, "");
    if (entry.includes("/") && ipv4InCidr(host, entry)) return true;
    if (entry.startsWith(".")) {
      const suffix = entry.slice(1);
      if (host === suffix || host.endsWith(entry)) return true;
    } else if (host === entry || host.endsWith(`.${entry}`)) return true;
  }
  return false;
}

function proxyForUrl(target, env) {
  if (bypassesProxy(target, envValue(env, "no_proxy"))) return undefined;
  const httpProxy = envValue(env, "http_proxy");
  const raw =
    target.protocol === "https:"
      ? envValue(env, "https_proxy") || httpProxy || envValue(env, "all_proxy")
      : httpProxy || envValue(env, "all_proxy");
  if (!raw) return undefined;
  try {
    const proxy = new URL(raw);
    return proxy.protocol === "http:" || proxy.protocol === "https:" ? proxy : undefined;
  } catch {
    return undefined;
  }
}

const flattenHeaders = (headers) => {
  const out = {};
  if (!headers) return out;
  if (Array.isArray(headers)) {
    for (const [name, value] of headers) out[String(name).toLowerCase()] = String(value);
  } else if (typeof headers.forEach === "function") {
    headers.forEach((value, name) => (out[String(name).toLowerCase()] = String(value)));
  } else {
    for (const [name, value] of Object.entries(headers)) out[String(name).toLowerCase()] = String(value);
  }
  return out;
};

const decodeBody = (buffer, encoding) => {
  try {
    if (encoding === "gzip" || encoding === "x-gzip") return zlib.gunzipSync(buffer);
    if (encoding === "br") return zlib.brotliDecompressSync(buffer);
    if (encoding === "deflate") return zlib.inflateSync(buffer);
  } catch {}
  return buffer;
};

const bufferedResponse = (status, headers, body) => {
  const decoded = decodeBody(body, String(headers["content-encoding"] ?? "").toLowerCase());
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headers[String(name).toLowerCase()] ?? null },
    body: { cancel: async () => {} },
    bytes: decoded,
    arrayBuffer: async () => decoded.buffer.slice(decoded.byteOffset, decoded.byteOffset + decoded.byteLength),
    text: async () => decoded.toString("utf8"),
  };
};

function sendSimpleRequest(request, body, signal, redirectsLeft, follow) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => signal?.removeEventListener?.("abort", onAbort);
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(value);
    };
    const onAbort = () => {
      const error = new Error("the request was aborted");
      error.name = "AbortError";
      request.destroy(error);
      finish(reject, error);
    };
    if (signal?.aborted) return onAbort();
    signal?.addEventListener?.("abort", onAbort, { once: true });
    request.once("error", (error) => finish(reject, error));
    request.once("response", (response) => {
      const status = response.statusCode ?? 0;
      const location = response.headers.location;
      if (location && redirectsLeft > 0 && [301, 302, 303, 307, 308].includes(status)) {
        response.resume();
        try {
          finish(resolve, follow(new URL(location, request._pipiUrl), redirectsLeft - 1));
        } catch (error) {
          finish(reject, error);
        }
        return;
      }
      const chunks = [];
      let size = 0;
      let overflowed = false;
      response.on("data", (chunk) => {
        if (size < HTTP_BODY_LIMIT + 65_536) {
          chunks.push(chunk);
          size += chunk.length;
        }
        if (!overflowed && size >= HTTP_BODY_LIMIT + 65_536) {
          overflowed = true;
          response.destroy();
          finish(resolve, bufferedResponse(status, response.headers, Buffer.concat(chunks).subarray(0, HTTP_BODY_LIMIT + 65_536)));
        }
      });
      response.once("end", () => finish(resolve, bufferedResponse(status, response.headers, Buffer.concat(chunks))));
      response.once("error", (error) => finish(reject, error));
    });
    request.end(body);
  });
}


async function readFileBounded(file, limit) {
  let handle;
  try {
    handle = await fsp.open(file, "r");
    const stat = await handle.stat();
    const size = Math.max(0, Math.min(limit, Number(stat.size) || 0));
    if (!size) return Buffer.alloc(0);
    const buffer = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await handle.read(buffer, offset, size - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    return buffer.subarray(0, offset);
  } catch {
    return Buffer.alloc(0);
  } finally {
    await handle?.close?.().catch(() => undefined);
  }
}

function requestBodyBuffer(body) {
  if (body === undefined || body === null) return undefined;
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  return Buffer.from(String(body), "utf8");
}

function curlProxiedRequest(target, init, proxy, maxBodyBytes = HTTP_BODY_LIMIT) {
  return new Promise((resolve, reject) => {
    const id = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const bodyFile = path.join(os.tmpdir(), `pipi-curl-${id}.body`);
    const headerFile = path.join(os.tmpdir(), `pipi-curl-${id}.headers`);
    const reqBodyBuffer = requestBodyBuffer(init.body);
    const reqBodyFile = reqBodyBuffer === undefined ? undefined : path.join(os.tmpdir(), `pipi-curl-${id}.req`);
    const args = ["-sS", "--compressed", "-L", "--max-redirs", "5", "--proxy", proxy.href, "-D", headerFile, "-o", bodyFile, "-w", "%{http_code}", "-X", String(init.method ?? "GET").toUpperCase()];
    for (const [name, value] of Object.entries(flattenHeaders(init.headers))) args.push("-H", `${name}: ${value}`);
    if (reqBodyFile) args.push("--data-binary", `@${reqBodyFile}`);
    args.push(target.href);
    let child;
    let settled = false;
    const abortError = () => Object.assign(new Error("the request was aborted"), { name: "AbortError" });
    const onAbort = () => child?.kill("SIGKILL");
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      init.signal?.removeEventListener?.("abort", onAbort);
      if (reqBodyFile) fs.rmSync(reqBodyFile, { force: true });
      fn(value);
    };
    const start = () => {
      if (settled) return;
      if (init.signal?.aborted) {
        settle(reject, abortError());
        return;
      }
      try {
        child = spawn("curl", args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      } catch (error) {
        settle(reject, error);
        return;
      }
      let statusText = "", errText = "";
      child.stdout.on("data", c => statusText += c);
      child.stderr.on("data", c => errText += c);
      child.once("error", (error) => settle(reject, error));
      child.once("close", async (code) => {
        try {
          if (init.signal?.aborted) throw abortError();
          if (code !== 0) throw new Error(errText.trim() || `curl exited ${code}`);
          const rawHeaders = await fsp.readFile(headerFile, "utf8").catch(() => "");
          const last = rawHeaders.trim().split(/\r?\n\r?\n/).filter(Boolean).at(-1) ?? "";
          const headers = {};
          for (const line of last.split(/\r?\n/).slice(1)) {
            const at = line.indexOf(":"); if (at > 0) headers[line.slice(0, at).trim().toLowerCase()] = line.slice(at + 1).trim();
          }
          const body = await readFileBounded(bodyFile, maxBodyBytes);
          settle(resolve, bufferedResponse(Number(statusText) || 0, headers, body));
        } catch (error) { settle(reject, error); }
        finally { fs.rmSync(bodyFile, { force: true }); fs.rmSync(headerFile, { force: true }); }
      });
    };
    const writeRequestBody = async () => {
      await fsp.writeFile(reqBodyFile, reqBodyBuffer, { mode: 0o600, flag: "wx" });
      await fsp.chmod(reqBodyFile, 0o600);
    };
    if (init.signal?.aborted) {
      settle(reject, abortError());
      return;
    }
    init.signal?.addEventListener?.("abort", onAbort, { once: true });
    if (reqBodyBuffer !== undefined) writeRequestBody().then(start, (error) => settle(reject, error));
    else start();
  });
}

function proxiedRequestOnce(target, init, proxy, redirectsLeft, follow, maxBodyBytes = HTTP_BODY_LIMIT) {
  return curlProxiedRequest(target, init, proxy, maxBodyBytes);
  const method = String(init.method ?? "GET").toUpperCase();
  const body = init.body === undefined ? undefined : String(init.body);
  const headers = flattenHeaders(init.headers);
  const signal = init.signal;
  const proxyHost = stripIpv6Brackets(proxy.hostname);
  const proxyPort = proxy.port || (proxy.protocol === "https:" ? 443 : 80);
  const auth = proxy.username || proxy.password ? { "proxy-authorization": `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64")}` } : {};
  const proxyModule = proxy.protocol === "https:" ? nodeHttps : nodeHttp;

  if (target.protocol === "http:") {
    const request = proxyModule.request({
      protocol: proxy.protocol,
      hostname: proxyHost,
      port: proxyPort,
      method,
      path: target.href,
      agent: false,
      headers: { host: target.host, ...headers, ...auth },
    });
    request._pipiUrl = target;
    return sendSimpleRequest(request, body, signal, redirectsLeft, follow);
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let tunnelSocket;
    let innerRequest;
    const cleanup = () => signal?.removeEventListener?.("abort", onAbort);
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(value);
    };
    const onAbort = () => {
      const error = new Error("the request was aborted");
      error.name = "AbortError";
      connectRequest.destroy(error);
      tunnelSocket?.destroy();
      innerRequest?.destroy(error);
      finish(reject, error);
    };
    if (signal?.aborted) return onAbort();
    signal?.addEventListener?.("abort", onAbort, { once: true });
    const targetPort = target.port || 443;
    const authority = `${hostForAuthority(stripIpv6Brackets(target.hostname))}:${targetPort}`;
    const connectRequest = proxyModule.request({
      protocol: proxy.protocol,
      hostname: proxyHost,
      port: proxyPort,
      method: "CONNECT",
      path: authority,
      agent: false,
      headers: { host: authority, ...auth },
    });
    connectRequest.once("error", (error) => finish(reject, error));
    connectRequest.once("connect", (connectResponse, socket) => {
      tunnelSocket = socket;
      if ((connectResponse.statusCode ?? 0) !== 200) {
        socket.destroy();
        finish(reject, new Error(`the proxy answered CONNECT with HTTP ${connectResponse.statusCode ?? 0}`));
        return;
      }
      const secure = nodeTls.connect({ socket, servername: stripIpv6Brackets(target.hostname) });
      tunnelSocket = secure;
      secure.once("error", (error) => finish(reject, error));
      secure.once("secureConnect", () => {
        innerRequest = nodeHttps.request({
          protocol: "https:",
          hostname: stripIpv6Brackets(target.hostname),
          port: targetPort,
          method,
          path: `${target.pathname}${target.search}`,
          agent: false,
          createConnection: () => secure,
          headers: { host: target.host, ...headers },
        });
        innerRequest._pipiUrl = target;
        sendSimpleRequest(innerRequest, body, signal, redirectsLeft, follow).then(
          (response) => finish(resolve, response),
          (error) => finish(reject, error),
        );
      });
    });
    connectRequest.end();
  });
}

export function proxiedFetch(env, { maxBodyBytes = HTTP_BODY_LIMIT } = {}) {
  const followOnce = (target, init, redirectsLeft) => {
    const proxy = proxyForUrl(target, env);
    if (!proxy) return globalThis.fetch(target, init);
    return proxiedRequestOnce(target, init, proxy, redirectsLeft, (nextTarget, left) => {
      const statusRedirect = [301, 302, 303].includes(init._pipiStatus) ? init : init;
      void statusRedirect;
      return followOnce(nextTarget, init, left);
    }, maxBodyBytes);
  };
  return (input, init = {}) => followOnce(new URL(input), { ...init }, 5);
}

// ── Command runner ───────────────────────────────────────────────────────────


function defaultRunCommand(command, { cwd, timeoutMs, env, signal }) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let done = false;
    let timedOut = false;
    let aborted = false;
    let child;
    let timer;
    let killFallback;
    const output = (code, error) => ({
      stdout: stdout.length > COMMAND_OUTPUT_LIMIT ? detachString(stdout.slice(0, COMMAND_OUTPUT_LIMIT)) : stdout,
      stderr: stderr.length > COMMAND_OUTPUT_LIMIT ? detachString(stderr.slice(0, COMMAND_OUTPUT_LIMIT)) : stderr,
      code: code ?? -1,
      timedOut,
      ...(error ? { error } : {}),
      ...(aborted ? { aborted: true } : {}),
    });
    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(killFallback);
      signal?.removeEventListener?.("abort", onAbort);
    };
    const finish = (result) => {
      if (done) return;
      done = true;
      cleanup();
      resolve(result);
    };
    const armKillFallback = () => {
      clearTimeout(killFallback);
      killFallback = setTimeout(() => finish(output(-1, aborted ? "the command was aborted" : undefined)), 1500);
      killFallback.unref?.();
    };
    const killTree = () => {
      if (!child?.pid) {
        armKillFallback();
        return;
      }
      try {
        if (process.platform === "win32") {
          const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
          killer.once("error", () => {});
          try {
            child.kill("SIGKILL");
          } catch {}
        } else {
          process.kill(-child.pid, "SIGKILL");
        }
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {}
      }
      armKillFallback();
    };
    function onAbort() {
      aborted = true;
      killTree();
    }
    if (signal?.aborted) {
      aborted = true;
      finish({ stdout: "", stderr: "", code: -1, timedOut: false, aborted: true, error: "the command was aborted" });
      return;
    }
    try {
      child = spawn(command, {
        shell: true,
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        detached: process.platform !== "win32",
      });
    } catch (error) {
      finish({ stdout: "", stderr: "", code: -1, timedOut: false, error: error.message });
      return;
    }
    timer = setTimeout(() => {
      timedOut = true;
      killTree();
    }, timeoutMs);
    timer.unref?.();
    signal?.addEventListener?.("abort", onAbort, { once: true });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      if (stdout.length < COMMAND_OUTPUT_LIMIT) stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.length < COMMAND_OUTPUT_LIMIT) stderr += chunk;
    });
    child.on("error", (error) => finish({ stdout: "", stderr: "", code: -1, timedOut, error: error.message, ...(aborted ? { aborted: true } : {}) }));
    child.on("close", (code) => finish(output(code, aborted ? "the command was aborted" : undefined)));
  });
}

const normalizeOutput = (stdout) =>
  String(stdout ?? "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/, ""))
    .join("\n")
    .trim();

const sha256 = (value) => crypto.createHash("sha256").update(value, "utf8").digest("hex");

// ── Engine ───────────────────────────────────────────────────────────────────

const realTimers = {
  setTimeout: (fn, ms) => {
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return timer;
  },
  clearTimeout: (timer) => clearTimeout(timer),
};

export function createTriggerEngine(options) {
  const home = options.home;
  const stateFile = path.join(home, "triggers.json");
  const ledgerFile = path.join(home, "events.jsonl");
  const now = options.now ?? Date.now;
  const timers = options.timers ?? realTimers;
  const watch = options.watch ?? ((dir, watchOptions, listener) => fs.watch(dir, watchOptions, listener));
  const runCommand = options.runCommand ?? defaultRunCommand;
  const commandEnv = options.commandEnv ?? (() => process.env);
  const deliver = options.deliver;
  const onChange = options.onChange ?? (() => {});
  const minInterval = options.minIntervalSeconds ?? MIN_COMMAND_INTERVAL_SECONDS;
  const fetchImpl = options.fetch ?? ((...args) => proxiedFetch(commandEnv())(...args));
  const scheduleLimits = { minScheduleIntervalMinutes: options.minScheduleIntervalMinutes ?? MIN_SCHEDULE_INTERVAL_MINUTES };
  const isTargetBusy = options.isTargetBusy;

  let state = { version: TRIGGERS_VERSION, pausedAll: false, triggers: [] };
  let ledger = [];
  let ledgerLines = 0;
  let stopped = false;
  const runtime = new Map();
  const inflight = new Set();

  const track = (promise) => {
    const guarded = Promise.resolve(promise).catch(() => {});
    inflight.add(guarded);
    void guarded.then(() => inflight.delete(guarded));
    return guarded;
  };

  // ── Persistence ────────────────────────────────────────────────────────────

  function writeOwnerOnly(file, content) {
    fs.mkdirSync(home, { recursive: true });
    const tmp = `${file}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, content, { mode: 0o600 });
    try {
      fs.chmodSync(tmp, 0o600);
    } catch {}
    fs.renameSync(tmp, file);
  }

  function save() {
    try {
      writeOwnerOnly(stateFile, `${JSON.stringify(state, null, 2)}\n`);
    } catch {}
  }

  function rewriteLedger() {
    try {
      writeOwnerOnly(ledgerFile, ledger.length ? `${ledger.map((entry) => JSON.stringify(entry)).join("\n")}\n` : "");
      ledgerLines = ledger.length;
    } catch {}
  }

  function appendLedger(entry) {
    ledger.push(entry);
    if (ledger.length > LEDGER_LIMIT) ledger = ledger.slice(-LEDGER_LIMIT);
    ledgerLines++;
    if (ledgerLines > LEDGER_LIMIT * 2) {
      rewriteLedger();
      return;
    }
    try {
      fs.mkdirSync(home, { recursive: true });
      fs.appendFileSync(ledgerFile, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
      if (ledgerLines === 1) fs.chmodSync(ledgerFile, 0o600);
    } catch {}
  }

  function load() {
    try {
      const data = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      if (isObject(data) && Array.isArray(data.triggers)) {
        state = {
          version: TRIGGERS_VERSION,
          pausedAll: data.pausedAll === true,
          ...(Number.isInteger(data.webhookPort) ? { webhookPort: data.webhookPort } : {}),
          triggers: data.triggers.filter((item) => isObject(item) && typeof item.id === "string" && isObject(item.source) && isObject(item.target)).map((item) => ({
            ...item,
            guard: { ...DEFAULT_GUARD, ...(isObject(item.guard) ? item.guard : {}) },
            state: isObject(item.state) ? item.state : { fireCount: 0 },
          })),
        };
      }
    } catch {}
    try {
      const lines = fs.readFileSync(ledgerFile, "utf8").split("\n").filter((line) => line.trim());
      const parsed = [];
      for (const line of lines) {
        try {
          const entry = JSON.parse(line);
          if (isObject(entry) && typeof entry.id === "string") parsed.push(entry);
        } catch {}
      }
      ledger = parsed.slice(-LEDGER_LIMIT);
      ledgerLines = lines.length;
      if (lines.length > LEDGER_LIMIT) rewriteLedger();
    } catch {}
    try {
      fs.chmodSync(stateFile, 0o600);
    } catch {}
    try {
      fs.chmodSync(ledgerFile, 0o600);
    } catch {}
    restartAll();
  }

  // ── Views ──────────────────────────────────────────────────────────────────

  const find = (ref) => state.triggers.find((item) => item.id === ref) ?? state.triggers.find((item) => item.name === ref);

  function view(trigger, { secrets = false } = {}) {
    const last = [...ledger].reverse().find((entry) => entry.triggerId === trigger.id);
    const { state: runtimeState, source, ...rest } = trigger;
    const shownSource =
      source.type === "webhook"
        ? { type: "webhook", secretHint: secretHint(source.secret), ...(secrets ? { secret: source.secret } : {}) }
        : source.type === "http" && source.headers && !secrets
          ? { ...source, headers: Object.fromEntries(Object.keys(source.headers).map((name) => [name, REDACTED])) }
          : source;
    const hooks = source.type === "webhook" ? options.webhookUrls?.(trigger) : undefined;
    const watched = runtimeState?.http ?? runtimeState?.command;
    const checkedAt = runtime.get(trigger.id)?.checkedAt ?? watched?.checkedAt;
    const watch =
      source.type === "http" || source.type === "command"
        ? {
            ...(checkedAt ? { checkedAt } : {}),
            ...(watched?.value !== undefined ? { value: clip(oneLine(source.condition === "new-items" ? `${watched.seenIds?.length ?? 0} items` : watched.value), 120) } : {}),
            ...(typeof watched?.matched === "boolean" ? { matched: watched.matched } : {}),
          }
        : undefined;
    return {
      ...rest,
      source: shownSource,
      ...(hooks ? { webhook: hooks } : {}),
      ...(watch ? { watch } : {}),
      ...(runtimeState?.completedAt ? { completedAt: runtimeState.completedAt } : {}),
      lastFiredAt: runtimeState?.lastFiredAt,
      fireCount: runtimeState?.fireCount ?? 0,
      ...(last ? { lastEvent: { at: last.at, outcome: last.outcome, reason: last.reason, summary: last.summary, targetSessionId: last.targetSessionId, ...(last.noop ? { noop: true } : {}) } } : {}),
      ...(runtimeState?.sourceError ? { sourceError: runtimeState.sourceError } : {}),
      ...(runtimeState?.disabledReason ? { disabledReason: runtimeState.disabledReason } : {}),
      skipIfBusy: effectiveSkipIfBusy(trigger),
      ...(source.type === "schedule" ? { missedPolicy: effectiveMissedPolicy(trigger) } : {}),
      ...(runtimeState?.backoffUntil ? { backoffUntil: runtimeState.backoffUntil } : {}),
      ...(runtimeState?.expiredAt ? { expiredAt: runtimeState.expiredAt } : {}),
      ...(source.type === "schedule" && trigger.enabled ? { nextAt: nextScheduleTime(trigger) } : {}),
    };
  }

  const snapshot = (viewOptions) => ({
    pausedAll: state.pausedAll,
    ...(state.webhookPort ? { webhookPort: state.webhookPort } : {}),
    triggers: state.triggers.map((trigger) => view(trigger, viewOptions)),
  });

  function recentEvents({ triggerId, limit = 20 } = {}) {
    const ref = triggerId ? find(triggerId)?.id ?? triggerId : undefined;
    const rows = ref ? ledger.filter((entry) => entry.triggerId === ref) : ledger;
    return rows.slice(-Math.min(LEDGER_LIMIT, Math.max(1, Math.round(Number(limit) || 20)))).reverse();
  }

  const active = () => !state.pausedAll && state.triggers.some((trigger) => trigger.enabled);

  // ── Sources ────────────────────────────────────────────────────────────────

  function runtimeFor(trigger) {
    let rt = runtime.get(trigger.id);
    if (!rt) {
      rt = { dedup: new Map(), fires: [], closers: [], files: new Map(), seen: new Set(), batch: undefined };
      runtime.set(trigger.id, rt);
    }
    return rt;
  }

  function stopSource(id, { forget = false } = {}) {
    const rt = runtime.get(id);
    if (!rt) return;
    for (const close of rt.closers.splice(0)) {
      try {
        close();
      } catch {}
    }
    for (const timer of rt.files.values()) timers.clearTimeout(timer);
    rt.files.clear();
    if (rt.batch) {
      timers.clearTimeout(rt.batch.timer);
      rt.batch = undefined;
    }
    if (forget) runtime.delete(id);
  }

  function startSource(trigger) {
    stopSource(trigger.id);
    if (stopped || state.pausedAll || !trigger.enabled || !state.triggers.includes(trigger)) return;
    const rt = runtimeFor(trigger);
    if (trigger.source.type === "fs") startFs(trigger, rt);
    else if (trigger.source.type === "http") startPolling(trigger, rt, (closed, signal) => pollHttp(trigger, rt, closed, signal), trigger.source.intervalSeconds ?? DEFAULT_HTTP_INTERVAL_SECONDS, options.httpFirstDelayMs);
    else if (trigger.source.type === "command") startPolling(trigger, rt, (closed, signal) => pollCommand(trigger, rt, closed, signal), trigger.source.intervalSeconds ?? 60, options.commandFirstDelayMs);
    else if (trigger.source.type === "schedule") startSchedule(trigger, rt);
  }

  function restartAll() {
    for (const id of [...runtime.keys()]) stopSource(id, { forget: !state.triggers.some((trigger) => trigger.id === id) });
    for (const trigger of state.triggers) startSource(trigger);
  }

  function setSourceError(trigger, message) {
    if ((trigger.state.sourceError ?? undefined) === (message ?? undefined)) return;
    if (message) trigger.state.sourceError = message;
    else delete trigger.state.sourceError;
    save();
    onChange();
  }

  function startFs(trigger, rt) {
    const source = trigger.source;
    let closed = false;
    rt.closers.push(() => {
      closed = true;
    });
    let root = source.path;
    let only;
    const retry = (message) => {
      if (closed || !state.triggers.includes(trigger)) return;
      setSourceError(trigger, message);
      const timer = timers.setTimeout(() => {
        if (!closed && state.triggers.includes(trigger)) startSource(trigger);
      }, FS_RETRY_MS);
      rt.closers.push(() => timers.clearTimeout(timer));
    };
    let stat;
    try {
      stat = fs.statSync(root);
    } catch {
      retry("the watched path does not exist");
      return;
    }
    if (stat.isFile()) {
      only = path.basename(root);
      root = path.dirname(root);
    }
    const startedAt = now();
    const onEvent = (_kind, filename) => {
      if (closed || !state.triggers.includes(trigger)) return;
      if (!filename) return;
      const relative = String(filename);
      if (only ? relative !== only : ignoredPath(relative)) return;
      if (!only) {
        if (source.extensions && !source.extensions.includes(path.extname(relative).toLowerCase())) return;
        if (source.glob && !globMatches(source.glob, relative)) return;
      }
      const pending = rt.files.get(relative);
      if (pending) timers.clearTimeout(pending);
      rt.files.set(
        relative,
        timers.setTimeout(() => {
          rt.files.delete(relative);
          track(fileSettled(relative));
        }, source.settleMs ?? DEFAULT_SETTLE_MS),
      );
    };
    const fileSettled = async (relative) => {
      const full = path.join(root, relative);
      const info = await fsp.stat(full).catch(() => undefined);
      if (closed || !state.triggers.includes(trigger)) return;
      if (!info?.isFile()) return;
      const kind = rt.seen.has(relative) || info.birthtimeMs < startedAt - 2000 ? "change" : "add";
      rt.seen.add(relative);
      if (source.events && !source.events.includes(kind)) return;
      const name = path.basename(full);
      await ingest(trigger, {
        topic: `fs.${kind}`,
        summary: `${kind === "add" ? "New file" : "File changed"}: ${name}`,
        payload: { path: full, name, kind, size: info.size, modifiedAt: Math.round(info.mtimeMs) },
        files: [full],
        attach: source.attachFiles ? [full] : [],
        dedupKey: `${full}:${info.size}:${Math.round(info.mtimeMs)}`,
      });
    };
    let watcher;
    try {
      watcher = watch(root, { recursive: !only && source.recursive === true }, onEvent);
    } catch (error) {
      retry(`could not watch the path: ${error.message}`);
      return;
    }
    watcher?.on?.("error", () => {
      if (closed || !state.triggers.includes(trigger)) return;
      try {
        watcher?.close?.();
      } catch {}
      retry("the watcher stopped");
    });
    rt.closers.push(() => watcher?.close?.());
    setSourceError(trigger, undefined);
  }

  /** A source that is asked rather than heard: one reading now, then one per interval, never two at once. */
  function startPolling(trigger, rt, poll, intervalSeconds, firstDelayMs) {
    let timer;
    let closed = false;
    const abort = new AbortController();
    const interval = Math.max(minInterval, intervalSeconds) * 1000;
    const arm = (delay) => {
      if (closed) return;
      timer = timers.setTimeout(
        () =>
          track(
            poll(() => closed, abort.signal)
              .catch(() => {})
              .finally(() => {
                if (closed) return;
                rt.checkedAt = now();
                onChange();
                arm(interval);
              }),
          ),
        delay,
      );
    };
    rt.closers.push(() => {
      closed = true;
      timers.clearTimeout(timer);
      abort.abort();
    });
    arm(firstDelayMs ?? 1000);
  }

  /** A reading that failed is said once in the ledger, and stays on the trigger until one succeeds. */
  function sourceFailed(trigger, rt, topic, reason) {
    if (!rt.failed) record(trigger, makeEvent(trigger, { topic, summary: reason }), "error", reason);
    rt.failed = true;
    setSourceError(trigger, reason);
  }

  function sourceRecovered(trigger, rt) {
    rt.failed = false;
    setSourceError(trigger, undefined);
  }

  async function readCommand(trigger, { signal } = {}) {
    const source = trigger.source;
    const result = await runCommand(source.command, { cwd: source.cwd, timeoutMs: options.commandTimeoutMs ?? COMMAND_TIMEOUT_MS, env: commandEnv(), ...(signal ? { signal } : {}) });
    if (result.error || result.timedOut) throw new Error(result.timedOut ? "the command timed out" : `the command could not run: ${result.error}`);
    const stdout = normalizeOutput(result.stdout);
    const stderr = normalizeOutput(result.stderr);
    if (source.mode !== "on-exit-nonzero" && result.code !== 0 && source.allowNonZero !== true) {
      const detail = oneLine(stderr) || oneLine(stdout);
      throw new Error(`command exited ${result.code}${detail ? `: ${clip(detail, 160)}` : ""}`);
    }
    const output = source.includeStderr ? [stdout, stderr].filter(Boolean).join("\n") : stdout;
    return { output, stdout, stderr, hash: sha256(output), code: result.code };
  }

  async function pollCommand(trigger, rt, closed = () => false, signal) {
    const source = trigger.source;
    let reading;
    try {
      reading = await readCommand(trigger, { signal });
    } catch (error) {
      if (!closed()) sourceFailed(trigger, rt, "command.error", error.message);
      return;
    }
    if (closed()) return;
    sourceRecovered(trigger, rt);
    const { output, stdout, stderr, hash, code } = reading;
    const previous = trigger.state.command;
    const baselineChanged = !previous || previous.hash !== hash || previous.code !== code;
    const commitBaseline = () => {
      if (!baselineChanged) return;
      trigger.state.command = { hash, code, value: clip(output, SNAPSHOT_BUDGET) };
      save();
    };
    let topic;
    if (source.mode === "on-non-empty") topic = output && previous?.hash !== hash ? "command.output" : undefined;
    else if (source.mode === "on-exit-nonzero") topic = code !== 0 && !(previous && previous.code !== 0) ? "command.failed" : undefined;
    else topic = previous && previous.hash !== hash ? "command.changed" : undefined;
    if (!topic) {
      commitBaseline();
      return;
    }
    const firstLine = output.split("\n").find((line) => line.trim());
    const stderrLine = stderr.split("\n").find((line) => line.trim());
    const outcome = await ingest(trigger, {
      topic,
      summary: topic === "command.failed" ? `Command exited ${code}${firstLine ? `: ${firstLine}` : ""}${stderrLine ? ` (stderr: ${clip(stderrLine, 100)})` : ""}` : firstLine || "Command output changed (now empty)",
      text: output,
      payload: { command: source.command, exitCode: code, stdout: clip(stdout, PAYLOAD_BUDGET), ...(stderr ? { stderr: clip(stderr, PAYLOAD_BUDGET) } : {}) },
    });
    if (!RETRYABLE_INGEST_OUTCOMES.has(outcome?.outcome)) commitBaseline();
  }

  async function readCapped(response) {
    const reader = response.body?.getReader?.();
    if (!reader) return detachSlice(String(await response.text()), 0, HTTP_BODY_LIMIT);
    const chunks = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(Buffer.from(value));
      size += value.length;
      if (size >= HTTP_BODY_LIMIT) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
    return Buffer.concat(chunks).subarray(0, HTTP_BODY_LIMIT).toString("utf8");
  }

  /** One request. With a validator from the last one the server may answer 304, and nothing is read at all. */
  async function readHttp(trigger, { conditional = true, signal } = {}) {
    const source = trigger.source;
    const prior = trigger.state.http;
    const headers = { "user-agent": "pipi-watch/1", accept: "*/*", ...(source.headers ?? {}) };
    if (conditional && prior?.etag) headers["if-none-match"] = prior.etag;
    if (conditional && prior?.lastModified) headers["if-modified-since"] = prior.lastModified;
    const controller = new AbortController();
    const abortFromSource = () => controller.abort();
    if (signal?.aborted) controller.abort();
    else signal?.addEventListener?.("abort", abortFromSource, { once: true });
    const timer = setTimeout(() => controller.abort(), options.httpTimeoutMs ?? HTTP_TIMEOUT_MS);
    try {
      const response = await fetchImpl(source.url, { method: source.method ?? "GET", headers, ...(source.body ? { body: source.body } : {}), redirect: "follow", signal: controller.signal });
      if (response.status === 304) {
        await response.body?.cancel?.().catch(() => {});
        return { notModified: true, status: 304 };
      }
      if (!response.ok) {
        await response.body?.cancel?.().catch(() => {});
        throw new Error(`the server answered HTTP ${response.status}`);
      }
      const body = await readCapped(response);
      const current = extractWatched(source, { body, contentType: response.headers.get("content-type") ?? "" });
      return { status: response.status, current, etag: response.headers.get("etag") ?? undefined, lastModified: response.headers.get("last-modified") ?? undefined };
    } catch (error) {
      const timeoutMs = options.httpTimeoutMs ?? HTTP_TIMEOUT_MS;
      if (controller.signal.aborted) throw new Error(`the request timed out after ${timeoutMs}ms`);
      if (error instanceof Error && /^the /.test(error.message)) throw error;
      const causes = [];
      const visit = (cause, depth = 0) => {
        if (!cause || depth > 3) return;
        const code = typeof cause.code === "string" ? cause.code : undefined;
        const message = typeof cause.message === "string" && cause.message ? cause.message : undefined;
        if (code || message) causes.push([code, message].filter(Boolean).join(": "));
        for (const nested of cause.errors ?? []) visit(nested, depth + 1);
        visit(cause.cause, depth + 1);
      };
      visit(error?.cause);
      const detail = [...new Set(causes)].filter(Boolean).join("; ");
      throw new Error(`the request failed: ${error?.message ?? error}${detail ? ` (${detail})` : ""}`);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", abortFromSource);
    }
  }

  /** Keeps a reading as the new baseline; answers whether anything about it had to be written. */
  function keepBaseline(trigger, reading, next) {
    const prior = trigger.state.http;
    const kept = { ...next, status: reading.status, ...(reading.etag ? { etag: reading.etag } : {}), ...(reading.lastModified ? { lastModified: reading.lastModified } : {}) };
    if (prior && stableJson(prior) === stableJson(kept)) return false;
    trigger.state.http = kept;
    save();
    return true;
  }

  async function pollHttp(trigger, rt, closed = () => false, signal) {
    let reading;
    try {
      reading = await readHttp(trigger, { signal });
    } catch (error) {
      if (!closed()) sourceFailed(trigger, rt, "http.error", error.message);
      return;
    }
    if (closed()) return;
    sourceRecovered(trigger, rt);
    if (reading.notModified) return;
    const verdict = judgeWatch(trigger.source, trigger.state.http, reading.current);
    if (!verdict.event) {
      keepBaseline(trigger, reading, verdict.next);
      return;
    }
    const outcome = await ingest(trigger, verdict.event);
    if (!RETRYABLE_INGEST_OUTCOMES.has(outcome?.outcome)) keepBaseline(trigger, reading, verdict.next);
  }

  /**
   * A live look at what a trigger watches, without firing it: proves the URL,
   * command or folder can be read and takes what it reads as the baseline.
   */
  async function probe(ref) {
    const trigger = find(ref);
    if (!trigger) throw new Error("no such trigger");
    const source = trigger.source;
    const rt = runtimeFor(trigger);
    const base = { mode: "baseline", triggerId: trigger.id, name: trigger.name, source: source.type };
    const failed = (topic, error) => {
      const reason = error instanceof Error ? error.message : String(error);
      setSourceError(trigger, reason);
      rt.failed = true;
      return { ...base, ok: false, error: reason };
    };
    switch (source.type) {
      case "http": {
        let reading;
        try {
          reading = await readHttp(trigger, { conditional: false });
        } catch (error) {
          return failed("http.error", error);
        }
        sourceRecovered(trigger, rt);
        const prior = trigger.state.http;
        const verdict = judgeWatch(source, prior, reading.current);
        // A probe never fires, so it must not swallow news either: the old baseline stands when there is some.
        if (!verdict.event) keepBaseline(trigger, reading, verdict.next);
        rt.checkedAt = now();
        onChange();
        const items = reading.current.items;
        const threshold = source.condition !== "changed" && source.condition !== "new-items";
        return {
          ...base,
          ok: true,
          url: source.url,
          status: reading.status,
          extract: source.extract,
          condition: source.condition,
          ...(source.value !== undefined ? { value: source.value } : {}),
          ...(items ? { items: items.length, latest: items.slice(0, 3).map((item) => item.title || item.link || item.id) } : { currentValue: clip(reading.current.value, VALUE_BUDGET) }),
          ...(threshold ? { conditionMet: verdict.next.matched === true } : {}),
          ...(verdict.event ? { pendingChange: verdict.event.summary } : {}),
          conditionalRequests: Boolean(reading.etag || reading.lastModified),
          intervalSeconds: source.intervalSeconds,
        };
      }
      case "command": {
        let reading;
        try {
          reading = await readCommand(trigger);
        } catch (error) {
          return failed("command.error", error);
        }
        sourceRecovered(trigger, rt);
        if (!trigger.state.command) {
          trigger.state.command = { hash: reading.hash, code: reading.code, value: clip(reading.output, SNAPSHOT_BUDGET) };
          save();
        }
        rt.checkedAt = now();
        onChange();
        return { ...base, ok: true, exitCode: reading.code, currentValue: clip(reading.output, VALUE_BUDGET), watchMode: source.mode, intervalSeconds: source.intervalSeconds, ...(reading.stderr ? { stderr: clip(reading.stderr, VALUE_BUDGET) } : {}), ...(!reading.stdout && reading.stderr && !source.includeStderr ? { warning: "stdout is empty while stderr produced output — set includeStderr: true or append 2>&1", hint: "set includeStderr: true or append 2>&1" } : {}) };
      }
      case "fs": {
        let stat;
        try {
          stat = await fsp.stat(source.path);
        } catch {
          return failed("fs.error", "the watched path does not exist");
        }
        let matching;
        if (stat.isDirectory()) {
          const names = await fsp.readdir(source.path).catch(() => []);
          matching = names.filter((name) => !ignoredPath(name) && (!source.extensions || source.extensions.includes(path.extname(name).toLowerCase())) && (!source.glob || globMatches(source.glob, name))).length;
        }
        return { ...base, ok: true, path: source.path, kind: stat.isDirectory() ? "folder" : "file", ...(matching !== undefined ? { matchingFilesNow: matching } : {}) };
      }
      case "webhook":
        return { ...base, ok: true, ...(options.webhookUrls?.(trigger) ?? {}) };
      case "schedule": {
        const due = nextScheduleTime(trigger);
        return {
          ...base,
          ok: due !== undefined,
          schedule: describeSchedule(source),
          missedPolicy: effectiveMissedPolicy(trigger),
          skipIfBusy: effectiveSkipIfBusy(trigger),
          ...(due !== undefined ? { nextAt: new Date(due).toISOString(), nextAtMs: due } : { error: "this schedule has no time left to run" }),
        };
      }
      case "topic":
        return { ...base, ok: true, topic: source.topic };
      default:
        return { ...base, ok: true, events: source.events };
    }
  }

  const timeValue = (value) => (Number.isFinite(value) ? value : undefined);

  /** The next occurrence strictly after `after`, keeping an `everyMinutes` cadence anchored across restarts. */
  function nextRecurringAfter(trigger, after, anchor) {
    const source = trigger.source;
    if (source.cron) {
      try {
        return nextCronTime(parseCron(source.cron), after);
      } catch {
        return undefined;
      }
    }
    const minutes = Number(source.everyMinutes);
    if (!Number.isInteger(minutes) || minutes < 1) return undefined;
    const interval = minutes * 60_000;
    const base = timeValue(anchor);
    if (base === undefined) return after + interval;
    if (base > after) return base;
    return base + (Math.floor((after - base) / interval) + 1) * interval;
  }

  const scheduleAnchor = (trigger) => timeValue(trigger.state.nextScheduledAt) ?? timeValue(trigger.state.lastScheduledFor);
  const nextRecurringTime = (trigger, after = now()) => nextRecurringAfter(trigger, after, scheduleAnchor(trigger));

  /** The next fire a snapshot may promise: strictly in the future for recurring schedules, within grace for a one-shot. */
  function nextScheduleTime(trigger) {
    const source = trigger.source;
    if (source.at) {
      if (trigger.state.completedAt || trigger.state.expiredAt) return undefined;
      const due = Date.parse(source.at);
      if (!Number.isFinite(due) || now() - due > ONE_SHOT_SCHEDULE_GRACE_MS) return undefined;
      return due;
    }
    return nextRecurringTime(trigger);
  }

  function noteNextScheduled(trigger, due) {
    if (due === undefined) {
      if (trigger.state.nextScheduledAt === undefined) return;
      delete trigger.state.nextScheduledAt;
    } else {
      if (trigger.state.nextScheduledAt === due) return;
      trigger.state.nextScheduledAt = due;
    }
    save();
  }

  /** Every occurrence from the first missed one through `at` (exact for everyMinutes, capped only for pathological cron gaps). */
  function missedOccurrences(trigger, firstDue, at) {
    const source = trigger.source;
    if (source.everyMinutes) {
      const interval = source.everyMinutes * 60_000;
      const count = Math.max(1, Math.floor((at - firstDue) / interval) + 1);
      return { count, last: firstDue + (count - 1) * interval, truncated: false };
    }
    let count = 0;
    let last;
    let cursor = firstDue;
    while (cursor !== undefined && cursor <= at && count < MISSED_SCAN_LIMIT) {
      count++;
      last = cursor;
      cursor = nextRecurringAfter(trigger, cursor, cursor);
    }
    return { count, last: last ?? firstDue, truncated: cursor !== undefined && cursor <= at };
  }

  /** The default for a recurring wake: say that sleep or a restart was missed, once, and never replay a pile of stale turns. */
  function skipMissedWakes(trigger, firstDue) {
    const at = now();
    const missed = missedOccurrences(trigger, firstDue, at);
    const next = nextRecurringAfter(trigger, at, missed.last);
    trigger.state.lastScheduledFor = missed.last;
    noteNextScheduled(trigger, next);
    save();
    const countText = `${missed.count}${missed.truncated ? "+" : ""}`;
    record(
      trigger,
      makeEvent(trigger, {
        topic: "schedule.missed",
        summary: `Missed ${countText} scheduled wake${missed.count === 1 && !missed.truncated ? "" : "s"}; skipping to the next one`,
        payload: {
          scheduledFor: new Date(firstDue).toISOString(),
          lastMissedFor: new Date(missed.last).toISOString(),
          missed: true,
          missedCount: missed.count,
          ...(missed.truncated ? { truncated: true } : {}),
          ...(trigger.source.cron ? { cron: trigger.source.cron } : {}),
          ...(trigger.source.everyMinutes ? { everyMinutes: trigger.source.everyMinutes } : {}),
        },
        missed: true,
      }),
      "skipped_missed",
      `pipi was asleep or restarted for ${countText} scheduled wake${missed.count === 1 && !missed.truncated ? "" : "s"}`,
    );
    return next;
  }

  /** A one-shot whose grace period is over is expired, not a surprise reminder weeks later. */
  function expireOneShot(trigger, due) {
    if (trigger.state.expiredAt) return;
    const at = now();
    trigger.enabled = false;
    trigger.state.completedAt = at;
    trigger.state.expiredAt = at;
    trigger.state.lastScheduledFor = due;
    delete trigger.state.nextScheduledAt;
    trigger.state.disabledReason = "one-shot reminder expired before it could fire";
    save();
    record(
      trigger,
      makeEvent(trigger, {
        topic: "schedule.expired",
        summary: `One-shot reminder expired (was due ${new Date(due).toISOString()})`,
        payload: { scheduledFor: new Date(due).toISOString(), expired: true },
      }),
      "expired",
      "the scheduled time passed more than 24 hours ago",
    );
    stopSource(trigger.id);
  }

  /** Moves a recurring schedule past the occurrence being handled, before any delivery is attempted. */
  function advanceRecurring(trigger, due) {
    const anchor = timeValue(trigger.state.nextScheduledAt) ?? due;
    trigger.state.lastScheduledFor = due;
    noteNextScheduled(trigger, nextRecurringAfter(trigger, now(), anchor));
    save();
    onChange();
  }

  /** A one-shot explicitly asked to skip misses is spent quietly once its moment is well past. */
  function skipOneShot(trigger, due) {
    const at = now();
    trigger.enabled = false;
    trigger.state.completedAt = at;
    trigger.state.lastScheduledFor = due;
    delete trigger.state.nextScheduledAt;
    save();
    record(
      trigger,
      makeEvent(trigger, {
        topic: "schedule.missed",
        summary: `One-shot reminder missed (was due ${new Date(due).toISOString()}); skipping`,
        payload: { scheduledFor: new Date(due).toISOString(), missed: true },
        missed: true,
      }),
      "skipped_missed",
      "pipi was asleep or restarted when the reminder came due",
    );
    stopSource(trigger.id);
  }

  /** One scheduled wake, annotated honestly when it is the single late catch-up a policy allowed. */
  async function fireScheduled(trigger, due, { missed = false } = {}) {
    const source = trigger.source;
    const recurring = recurringSchedule(source);
    if (recurring) advanceRecurring(trigger, due);
    else {
      trigger.state.lastScheduledFor = due;
      delete trigger.state.nextScheduledAt;
      save();
    }
    const label = source.at ? "Scheduled time reached" : source.everyMinutes ? `Every ${source.everyMinutes} minutes` : `Schedule ${source.cron}`;
    const firing = ingest(trigger, {
      topic: source.at ? "schedule.at" : source.everyMinutes ? "schedule.every" : "schedule.cron",
      summary: `${label}${missed ? " (missed/late)" : ""}`,
      payload: {
        scheduledFor: new Date(due).toISOString(),
        ...(source.cron ? { cron: source.cron } : {}),
        ...(source.everyMinutes ? { everyMinutes: source.everyMinutes } : {}),
        ...(missed ? { missed: true } : {}),
      },
      dedupKey: `schedule:${due}`,
      ...(missed ? { missed: true } : {}),
    }, source.at ? { bypassDebounce: true } : {});
    await firing;
    if (source.at) {
      // A one-shot is spent whatever the guards decided.
      trigger.state.completedAt = now();
      trigger.enabled = false;
      save();
      if (state.triggers.includes(trigger)) stopSource(trigger.id);
      onChange();
    }
  }

  function startSchedule(trigger, rt) {
    const source = trigger.source;
    let timer;
    let closed = false;
    let running = false;
    const arm = (delay) => {
      if (!closed) timer = timers.setTimeout(tick, delay);
    };
    const tick = () => {
      if (closed || running || state.pausedAll || !trigger.enabled || !state.triggers.includes(trigger)) return;
      const at = now();
      if (source.at) {
        if (trigger.state.completedAt || trigger.state.expiredAt) return;
        const due = Date.parse(source.at);
        if (!Number.isFinite(due)) return;
        if (at - due > ONE_SHOT_SCHEDULE_GRACE_MS) {
          expireOneShot(trigger, due);
          return;
        }
        if (at - due >= SCHEDULE_LATE_GRACE_MS && effectiveMissedPolicy(trigger) === "skip") {
          skipOneShot(trigger, due);
          return;
        }
        noteNextScheduled(trigger, due);
        const wait = due - at;
        if (wait > 0) {
          arm(Math.min(wait, SCHEDULE_HOP_MS));
          return;
        }
        running = true;
        track(
          (async () => {
            await fireScheduled(trigger, due, { missed: at - due > 1000 });
          })().finally(() => {
            running = false;
          }),
        );
        return;
      }

      let due = timeValue(trigger.state.nextScheduledAt);
      let missed = false;
      if (due === undefined) {
        due = nextRecurringTime(trigger, at);
        if (due !== undefined) noteNextScheduled(trigger, due);
      } else if (at - due >= SCHEDULE_LATE_GRACE_MS) {
        if (effectiveMissedPolicy(trigger) === "skip") {
          due = skipMissedWakes(trigger, due);
        } else {
          missed = true;
        }
      }
      if (due === undefined) return;
      const wait = due - now();
      if (wait > 0) {
        arm(Math.min(wait, SCHEDULE_HOP_MS));
        return;
      }
      running = true;
      track(
        (async () => {
          await fireScheduled(trigger, due, { missed });
        })().finally(() => {
          running = false;
          if (!closed && !state.pausedAll && trigger.enabled && state.triggers.includes(trigger)) tick();
        }),
      );
    };
    rt.closers.push(() => {
      closed = true;
      timers.clearTimeout(timer);
    });
    tick();
  }

  // ── Guard pipeline ─────────────────────────────────────────────────────────

  function makeEvent(trigger, raw) {
    const files = [...new Set((raw.files ?? []).filter((file) => typeof file === "string" && file))];
    const summary =
      oneLine(raw.summary) ||
      detachSlice(oneLine(raw.text), 0, SUMMARY_BUDGET) ||
      detachSlice(oneLine(payloadText(raw.payload)), 0, SUMMARY_BUDGET) ||
      raw.topic ||
      trigger.source.type;
    return {
      id: randomId("evt_", 6),
      triggerId: trigger.id,
      source: trigger.source.type,
      topic: raw.topic,
      at: now(),
      summary: clip(summary, SUMMARY_BUDGET),
      text: typeof raw.text === "string" ? raw.text : undefined,
      payload: raw.payload,
      files,
      attach: [...new Set((raw.attach ?? []).filter((file) => typeof file === "string" && file))],
      dedupKey: typeof raw.dedupKey === "string" && raw.dedupKey ? raw.dedupKey : undefined,
      count: 1,
      ...(raw.missed ? { missed: true } : {}),
      ...(raw.test ? { test: true } : {}),
    };
  }

  function record(trigger, event, outcome, reason, targetSessionId) {
    const entry = {
      id: event.id,
      triggerId: trigger.id,
      triggerName: trigger.name,
      source: event.source,
      ...(event.topic ? { topic: event.topic } : {}),
      at: now(),
      outcome,
      ...(reason ? { reason: clip(oneLine(reason), 240) } : {}),
      summary: event.summary,
      ...(targetSessionId ? { targetSessionId } : {}),
      ...(event.count > 1 ? { count: event.count } : {}),
      ...(event.missed ? { missed: true } : {}),
      ...(event.test ? { test: true } : {}),
    };
    appendLedger(entry);
    onChange();
    return { eventId: event.id, triggerId: trigger.id, name: trigger.name, outcome, ...(entry.reason ? { reason: entry.reason } : {}), ...(targetSessionId ? { sessionId: targetSessionId } : {}) };
  }

  function coalesce(events) {
    if (events.length === 1) return events[0];
    const first = events[0];
    const files = [...new Set(events.flatMap((event) => event.files))];
    const attach = [...new Set(events.flatMap((event) => event.attach))].slice(0, MAX_FILES);
    const lines = events.map((event) => `- ${event.summary}`);
    return {
      ...first,
      at: now(),
      summary: clip(`${events.length} events: ${events.map((event) => event.summary).join("; ")}`, SUMMARY_BUDGET),
      text: lines.join("\n"),
      payload: events.map((event) => event.payload).filter((payload) => payload !== undefined).slice(0, MAX_BATCH),
      files,
      attach,
      count: events.length,
      ...(events.some((event) => event.causes?.length) ? { causes: [...new Set(events.flatMap((event) => event.causes ?? []))] } : {}),
    };
  }

  const targetGone = (error) => error?.code === "TARGET_GONE" || error?.targetGone === true;
  const rateLimitWords = (message) => /rate.?limit|usage.?limit|429|quota/i.test(String(message ?? ""));
  const resetTime = (value) => {
    if (value === undefined || value === null || value === "") return undefined;
    const numeric = Number(value);
    const at = Number.isFinite(numeric) ? numeric : Date.parse(String(value));
    return Number.isFinite(at) && at > now() ? at : undefined;
  };

  /** A target that is gone is permanent, not a streak: switch the automation off with a reason a person can act on. */
  function disableForGoneTarget(trigger, reason) {
    const readable = oneLine(reason) || "Target session no longer exists";
    trigger.enabled = false;
    trigger.state.disabledReason = readable;
    delete trigger.state.backoffUntil;
    save();
    if (state.triggers.includes(trigger)) stopSource(trigger.id);
    return readable;
  }

  /** `isTargetBusy` may answer boolean busy, or `{ busy, gone, reason }`; anything else means available. */
  async function targetAvailability(trigger) {
    if (!isTargetBusy) return {};
    const verdict = await isTargetBusy(trigger);
    if (isObject(verdict)) return { busy: verdict.busy === true, gone: verdict.gone === true, reason: typeof verdict.reason === "string" ? verdict.reason : undefined };
    return { busy: verdict === true };
  }

  /** Time still silenced by a provider's own rate limit; an expired backoff clears itself on the first wake after it. */
  function backoffRemaining(trigger) {
    const until = timeValue(trigger.state.backoffUntil);
    if (until === undefined) return 0;
    if (until <= now()) {
      delete trigger.state.backoffUntil;
      save();
      return 0;
    }
    return until - now();
  }

  async function fire(trigger, event) {
    const rt = runtimeFor(trigger);
    let envelope;
    try {
      if (!event.test) {
        const availability = await targetAvailability(trigger);
        if (availability.gone) {
          const reason = disableForGoneTarget(trigger, availability.reason || "Target session no longer exists");
          return record(trigger, event, "error", reason);
        }
        if (availability.busy && effectiveSkipIfBusy(trigger)) {
          // A periodic wake is news only when someone can hear it; skipping is not failure and never trips the breaker.
          return record(trigger, event, "skipped_busy", availability.reason || "target is busy");
        }
        const backingOff = backoffRemaining(trigger);
        if (backingOff > 0) {
          const until = new Date(now() + backingOff).toISOString();
          return record(trigger, event, "rate_limited", `backing off after a provider rate limit until ${until}`);
        }
        rt.fires.push(now());
        trigger.state.lastFiredAt = now();
      }
      envelope = renderEnvelope(trigger, event);
      const result = await deliver(trigger, event, envelope);
      if (!event.test) {
        trigger.state.fireCount = (trigger.state.fireCount ?? 0) + 1;
        if (trigger.once && state.triggers.includes(trigger)) {
          // Watched until it happened: it has, so the watch is over.
          trigger.enabled = false;
          trigger.state.completedAt = now();
          stopSource(trigger.id);
        }
        save();
      }
      return { ...record(trigger, event, "fired", event.count > 1 ? `${event.count} events coalesced` : undefined, result?.sessionId), ...(result?.queued ? { queued: true } : {}) };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!event.test) {
        if (targetGone(error)) {
          const reason = disableForGoneTarget(trigger, message || "Target session no longer exists");
          return record(trigger, event, "error", reason);
        }
        if (error?.rateLimited === true || rateLimitWords(message)) {
          trigger.state.backoffUntil = resetTime(error?.resetAt) ?? now() + RATE_LIMIT_BACKOFF_MS;
          save();
          return record(trigger, event, "error", message);
        }
        trigger.state.errorStreak = (trigger.state.errorStreak ?? 0) + 1;
        if (trigger.state.errorStreak >= ERROR_STREAK_LIMIT && state.triggers.includes(trigger)) {
          // Circuit breaker: a target that keeps failing stops being fed.
          trigger.enabled = false;
          trigger.state.disabledReason = `turned off after ${ERROR_STREAK_LIMIT} failed deliveries: ${clip(oneLine(message), 160)}`;
          stopSource(trigger.id);
        }
        save();
      }
      return record(trigger, event, "error", message);
    }
  }

  function gate(trigger, event) {
    const rt = runtimeFor(trigger);
    const step = async () => {
      if (state.pausedAll) return record(trigger, event, "paused", "all automations are paused");
      if (!trigger.enabled || !state.triggers.includes(trigger)) return record(trigger, event, "paused", "this trigger is turned off");
      const at = now();
      const guard = trigger.guard ?? DEFAULT_GUARD;
      if (guard.cooldownMs > 0 && trigger.state.lastFiredAt && at - trigger.state.lastFiredAt < guard.cooldownMs) {
        return record(trigger, event, "rate_limited", `cooling down for another ${Math.ceil((guard.cooldownMs - (at - trigger.state.lastFiredAt)) / 1000)}s`);
      }
      rt.fires = rt.fires.filter((fired) => at - fired < 3600 * 1000);
      if (rt.fires.length >= guard.maxPerHour) {
        return record(trigger, event, "rate_limited", `reached ${guard.maxPerHour} fires this hour`);
      }
      return fire(trigger, event);
    };
    const previous = rt.fireChain ?? Promise.resolve();
    const result = previous.then(step);
    rt.fireChain = result.catch(() => undefined);
    return result;
  }

  function flushBatch(trigger) {
    const rt = runtime.get(trigger.id);
    const batch = rt?.batch;
    if (!batch) return Promise.resolve(undefined);
    timers.clearTimeout(batch.timer);
    rt.batch = undefined;
    if (state.pausedAll || !trigger.enabled || !state.triggers.includes(trigger)) return Promise.resolve(undefined);
    return gate(trigger, coalesce(batch.events));
  }

  /** One event through the guards. Resolves to what became of it (`pending` while it waits out a debounce). */
  async function ingest(trigger, raw, { causedBy, bypassDebounce = false } = {}) {
    const event = makeEvent(trigger, raw);
    // What this event came out of rides on to whatever it wakes: a chain of
    // triggers feeding each other ends where it would come round again.
    if (causedBy?.size) event.causes = [...causedBy];
    if (state.pausedAll) return record(trigger, event, "paused", "all automations are paused");
    if (!trigger.enabled) return record(trigger, event, "paused", "this trigger is turned off");
    if (causedBy?.has?.(trigger.id)) return record(trigger, event, "filtered", "loop guard: this event came from a run this trigger started");
    const rt = runtimeFor(trigger);
    const guard = trigger.guard ?? DEFAULT_GUARD;
    const at = now();
    if (event.dedupKey && guard.dedupWindowMs > 0) {
      for (const [key, seenAt] of rt.dedup) if (at - seenAt >= guard.dedupWindowMs) rt.dedup.delete(key);
      if (rt.dedup.has(event.dedupKey)) return record(trigger, event, "deduped", "seen within the dedup window");
      rt.dedup.set(event.dedupKey, at);
    }
    let miss;
    try {
      miss = filterMiss(trigger.filter, event);
    } catch (error) {
      miss = `filter error: ${error.message}`;
    }
    if (miss) return record(trigger, event, "filtered", miss);
    if (guard.debounceMs > 0 && !bypassDebounce) {
      const batch = rt.batch ?? (rt.batch = { events: [], startedAt: at, timer: undefined });
      batch.events.push(event);
      timers.clearTimeout(batch.timer);
      // A steady stream still flushes: at a full batch, or once it has waited ten windows.
      if (batch.events.length >= MAX_BATCH || at - batch.startedAt >= guard.debounceMs * 10) return flushBatch(trigger);
      batch.timer = timers.setTimeout(() => track(flushBatch(trigger)), guard.debounceMs);
      return { eventId: event.id, triggerId: trigger.id, name: trigger.name, outcome: "pending" };
    }
    return gate(trigger, event);
  }

  // ── Entrances ──────────────────────────────────────────────────────────────

  /** Publishes on the topic bus: every enabled `topic` trigger whose pattern matches hears it. */
  async function emitTopic({ topic, text: body, payload, files, dedupKey, causedBy } = {}) {
    if (typeof topic !== "string" || !TOPIC_NAME.test(topic)) throw new Error("topic is a dotted name like mail.new");
    const matched = state.triggers.filter((trigger) => trigger.source.type === "topic" && trigger.enabled && topicMatches(trigger.source.topic, topic));
    const fileList = (Array.isArray(files) ? files : []).filter((file) => typeof file === "string" && file).slice(0, MAX_FILES);
    const results = [];
    for (const trigger of matched) {
      results.push(await ingest(trigger, { topic, text: typeof body === "string" ? body : undefined, payload, files: fileList, attach: fileList, dedupKey }, { causedBy }));
    }
    return { topic, matched: matched.length, results };
  }

  /** One `POST /hooks/:id`: authenticate, then feed the pipeline. Answers the HTTP status and JSON body. */
  async function handleWebhook(id, { headers, rawBody }) {
    const trigger = state.triggers.find((item) => item.id === id);
    if (!trigger || trigger.source.type !== "webhook") return { status: 404, body: { error: "no such webhook" } };
    const raw = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody ?? ""), "utf8");
    if (raw.length > WEBHOOK_BODY_LIMIT) return { status: 413, body: { error: "payload too large" } };
    const auth = verifyWebhook({ secret: trigger.source.secret, headers, rawBody: raw, now: now() });
    if (!auth.ok) {
      record(trigger, makeEvent(trigger, { topic: "webhook", summary: "Rejected webhook request" }), "error", `unauthorized: ${auth.error}`);
      return { status: auth.status, body: { error: auth.error } };
    }
    const bodyText = raw.toString("utf8");
    let payload;
    try {
      payload = bodyText.trim() ? JSON.parse(bodyText) : undefined;
    } catch {
      payload = undefined;
    }
    const pick = (...keys) => {
      for (const key of keys) if (isObject(payload) && typeof payload[key] === "string" && payload[key].trim()) return payload[key];
      return undefined;
    };
    const lower = {};
    for (const [key, value] of Object.entries(headers ?? {})) lower[key.toLowerCase()] = Array.isArray(value) ? value[0] : value;
    const topicName = pick("type", "event", "topic");
    const result = await ingest(trigger, {
      topic: topicName && TOPIC_NAME.test(topicName) ? topicName : "webhook",
      summary: pick("summary", "title", "subject", "message", "text"),
      text: payload === undefined ? bodyText : undefined,
      payload,
      dedupKey: auth.id ?? (typeof lower["x-pipi-dedup"] === "string" ? lower["x-pipi-dedup"] : undefined) ?? pick("dedupKey"),
    });
    return { status: result.outcome === "fired" || result.outcome === "pending" ? 202 : 200, body: { ok: true, ...result } };
  }

  /**
   * A session lifecycle event (`idle`, `failed`, `blocked`). `causedBy` names the
   * triggers behind the run that just changed state: none of them hears it, and
   * neither does a trigger whose own target is this session.
   */
  async function emitSession(kind, session, { causedBy } = {}) {
    if (state.pausedAll || !SESSION_EVENTS.includes(kind)) return [];
    const results = [];
    for (const trigger of state.triggers) {
      const source = trigger.source;
      if (source.type !== "session" || !trigger.enabled || !source.events.includes(kind)) continue;
      if (source.agentId && source.agentId !== session.agentId) continue;
      if (source.cwd && source.cwd !== session.cwd) continue;
      if (source.personaId && source.personaId !== session.personaId) continue;
      if (source.parentId && source.parentId !== session.parentId) continue;
      if (causedBy?.has?.(trigger.id)) continue;
      const target = trigger.target;
      if (target.type === "session" && target.sessionId === session.id) continue;
      if (target.type === "persona" && session.persona && (target.personaId ?? DEFAULT_PERSONA_ID) === (session.personaId ?? DEFAULT_PERSONA_ID)) continue;
      const verb = kind === "idle" ? "finished" : kind === "failed" ? "failed" : "is waiting for the person";
      results.push(
        await ingest(trigger, {
          topic: `session.${kind}`,
          summary: `${session.title || session.id} (${session.agentName || session.agentId}) ${verb}`,
          text: session.lastAnswer ? clip(String(session.lastAnswer), 2000) : undefined,
          payload: { sessionId: session.id, title: session.title, agentId: session.agentId, cwd: session.cwd, status: kind, ...(session.parentId ? { parentId: session.parentId } : {}) },
        }, { causedBy }),
      );
    }
    return results;
  }

  /**
   * `fire` sends one test event past every guard, `dry-run` only shows what
   * would be sent, `baseline` reads what the trigger watches without firing.
   */
  async function test(ref, { mode, dryRun = false, text: body, payload, files } = {}) {
    const trigger = find(ref);
    if (!trigger) throw new Error("no such trigger");
    if (mode !== undefined && !TEST_MODES.includes(mode)) throw new Error(`mode must be one of ${TEST_MODES.join(", ")}`);
    if (mode === "baseline") return probe(trigger.id);
    if (mode === "dry-run") dryRun = true;
    const fileList = (Array.isArray(files) ? files : []).filter((file) => typeof file === "string" && file).slice(0, MAX_FILES);
    const event = makeEvent(trigger, {
      topic: trigger.source.type === "topic" ? trigger.source.topic.replace(/\.\*$/, ".test").replace(/^\*$/, "test") : `${trigger.source.type}.test`,
      summary: typeof body === "string" && body.trim() ? body : `Test event for ${trigger.name}`,
      text: typeof body === "string" ? body : undefined,
      payload,
      files: fileList,
      attach: fileList,
      test: true,
    });
    const miss = filterMiss(trigger.filter, event);
    if (dryRun) return { dryRun: true, wouldFire: !miss, ...(miss ? { reason: miss } : {}), envelope: renderEnvelope(trigger, event) };
    return { ...(await fire(trigger, event)), ...(miss ? { filterNote: `a real event like this would be filtered: ${miss}` } : {}) };
  }

  // ── Management ─────────────────────────────────────────────────────────────

  function create(input) {
    const trigger = normalizeTrigger(input, undefined, now(), scheduleLimits);
    if (state.triggers.length >= 200) throw new Error("too many triggers");
    state.triggers.push(trigger);
    save();
    startSource(trigger);
    onChange();
    return trigger;
  }

  function update(ref, patch) {
    const previous = find(ref);
    if (!previous) throw new Error("no such trigger");
    const next = normalizeTrigger(patch, previous, now(), scheduleLimits);
    state.triggers[state.triggers.indexOf(previous)] = next;
    save();
    startSource(next);
    onChange();
    return next;
  }

  function rebindSession(from, to, oldFile) {
    const refs = [];
    for (const trigger of state.triggers) {
      for (const [object, key] of [[trigger, "createdBy"], [trigger.target, "sessionId"], [trigger.source, "parentId"]]) {
        const value = object[key];
        if (value !== from && !(key === "sessionId" && oldFile && value === oldFile)) continue;
        refs.push([object, key, value]);
        object[key] = to;
      }
    }
    if (!refs.length) return;
    try {
      writeOwnerOnly(stateFile, `${JSON.stringify(state, null, 2)}\n`);
    } catch (error) {
      for (const [object, key, value] of refs) object[key] = value;
      throw error;
    }
    onChange();
  }

  function remove(ref) {
    const trigger = find(ref);
    if (!trigger) throw new Error("no such trigger");
    stopSource(trigger.id, { forget: true });
    state.triggers = state.triggers.filter((item) => item !== trigger);
    save();
    onChange();
    return trigger;
  }

  function setPaused(paused) {
    const next = paused === true;
    if (state.pausedAll === next) return;
    state.pausedAll = next;
    save();
    restartAll();
    onChange();
  }

  function setWebhookPort(port) {
    if (port === undefined || port === null || port === 0 || port === "") {
      if (state.webhookPort === undefined) return;
      delete state.webhookPort;
    } else {
      const n = Number(port);
      if (!Number.isInteger(n) || n < 1024 || n > 65535) throw new Error("the webhook port is a number from 1024 to 65535");
      if (state.webhookPort === n) return;
      state.webhookPort = n;
    }
    save();
    onChange();
  }

  /**
   * How a turn that one or more delivered events woke ended. A successful turn
   * clears the trigger's failure streak; ordinary failures build it toward the
   * same breaker as failed deliveries, while a provider rate limit silences the
   * trigger until the provider's reset time (or one hour) instead of failing noisily
   * on every schedule.
   */
  function reportTurnOutcome(eventIds, { failed = false, rateLimited = false, resetAt, reason } = {}) {
    const ids = new Set((Array.isArray(eventIds) ? eventIds : []).filter((id) => typeof id === "string" && id));
    if (!ids.size) return { triggers: 0 };
    const affected = new Set();
    for (const entry of ledger) {
      if (!ids.has(entry.id) || entry.outcome !== "fired") continue;
      const trigger = state.triggers.find((item) => item.id === entry.triggerId);
      if (trigger) affected.add(trigger);
    }
    let changed = false;
    for (const trigger of affected) {
      if (!failed) {
        if ((trigger.state.errorStreak ?? 0) !== 0 || trigger.state.backoffUntil !== undefined) {
          trigger.state.errorStreak = 0;
          delete trigger.state.backoffUntil;
          changed = true;
        }
        continue;
      }
      if (rateLimited) {
        trigger.state.backoffUntil = resetTime(resetAt) ?? now() + RATE_LIMIT_BACKOFF_MS;
        changed = true;
        continue;
      }
      trigger.state.errorStreak = (trigger.state.errorStreak ?? 0) + 1;
      changed = true;
      if (trigger.state.errorStreak >= ERROR_STREAK_LIMIT && state.triggers.includes(trigger)) {
        trigger.enabled = false;
        trigger.state.disabledReason = `turned off after ${ERROR_STREAK_LIMIT} failed runs: ${clip(oneLine(reason || "the woken turn failed"), 160)}`;
        stopSource(trigger.id);
      }
    }
    if (changed) {
      save();
      onChange();
    }
    return { triggers: affected.size, ...(rateLimited ? { rateLimited: true } : {}) };
  }

  /** An agent answered these events with `<pipi-noop/>`: delivered, and nothing in it for the person. */
  function markNoop(eventIds) {
    const ids = new Set(eventIds);
    let changed = false;
    for (const entry of ledger) {
      if (!ids.has(entry.id) || entry.outcome !== "fired" || entry.noop) continue;
      entry.noop = true;
      changed = true;
    }
    if (!changed) return false;
    rewriteLedger();
    onChange();
    return true;
  }

  /** Resolves once nothing the engine started is still running — for tests on a manual clock. */
  async function settled() {
    while (inflight.size) await Promise.all([...inflight]);
  }

  function stop() {
    stopped = true;
    for (const id of [...runtime.keys()]) stopSource(id, { forget: true });
  }

  return {
    load,
    stop,
    settled,
    active,
    find,
    view,
    snapshot,
    recentEvents,
    create,
    update,
    rebindSession,
    remove,
    setPaused,
    setWebhookPort,
    test,
    probe,
    markNoop,
    reportTurnOutcome,
    emitTopic,
    emitSession,
    handleWebhook,
    get pausedAll() {
      return state.pausedAll;
    },
    get webhookPort() {
      return state.webhookPort;
    },
    get triggers() {
      return state.triggers;
    },
  };
}
