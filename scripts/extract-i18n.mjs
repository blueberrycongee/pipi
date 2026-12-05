#!/usr/bin/env node
// Extracts the statically knowable English→简体中文 message baseline from tr/tf/tp calls.
//
//   node scripts/extract-i18n.mjs           rewrite lib/locales/source-messages.json
//   node scripts/extract-i18n.mjs --check   compare only: report drift, write nothing, exit 1
//
// `--check` is the invariant gate (`INV-16`): the baseline in the tree must be
// exactly what the code says today, so a new tr() call cannot land without its
// source message (and its placeholders) being recorded.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const BASELINE_PATH = "lib/locales/source-messages.json";
const skipDirs = new Set([".git", ".nsh", "node_modules", "lib/locales"]);
function sourceFiles(root) {
  const files = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full).split(path.sep).join("/");
      if (entry.isDirectory()) {
        if (!skipDirs.has(entry.name) && !skipDirs.has(rel)) walk(full);
      } else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.includes(".test.")) files.push({ rel, full });
    }
  }
  walk(root);
  // Sorted by POSIX relative path, so "conflicts kept first" always means the
  // same first across macOS, Linux and Windows.
  return files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0)).map((entry) => entry.full);
}

function scanString(s, i, q) {
  i++;
  while (i < s.length) {
    if (s[i] === "\\") { i += 2; continue; }
    if (s[i] === q) return i + 1;
    i++;
  }
  return s.length;
}
function scanTemplate(s, i) {
  i++;
  while (i < s.length) {
    if (s[i] === "\\") { i += 2; continue; }
    if (s[i] === "`") return i + 1;
    if (s.startsWith("${", i)) {
      let depth = 1, j = i + 2;
      while (j < s.length && depth) {
        if (s[j] === '"' || s[j] === "'") { j = scanString(s, j, s[j]); continue; }
        if (s[j] === "`") { j = scanTemplate(s, j); continue; }
        if (s[j] === "{") depth++;
        else if (s[j] === "}") {
          depth--;
          if (!depth) break;
        }
        j++;
      }
      i = j + 1;
      continue;
    }
    i++;
  }
  return s.length;
}
function findCalls(s, name) {
  const out = [];
  const re = new RegExp(`(?<![\\w$.])${name}\\s*\\(`, "g");
  let m;
  while ((m = re.exec(s))) {
    const open = s.indexOf("(", m.index);
    let depth = 0, i = open;
    while (i < s.length) {
      const c = s[i];
      if (c === '"' || c === "'") { i = scanString(s, i, c); continue; }
      if (c === "`") { i = scanTemplate(s, i); continue; }
      if (s.startsWith("//", i)) { const j = s.indexOf("\n", i); i = j < 0 ? s.length : j + 1; continue; }
      if (s.startsWith("/*", i)) { const j = s.indexOf("*/", i + 2); i = j < 0 ? s.length : j + 2; continue; }
      if ("([{".includes(c)) depth++;
      else if (")]}".includes(c)) {
        depth--;
        if (!depth) { out.push(s.slice(m.index, i + 1)); re.lastIndex = i + 1; break; }
      }
      i++;
    }
  }
  return out;
}
function splitArgs(body) {
  const inner = body.slice(body.indexOf("(") + 1, -1);
  const args = [];
  let start = 0, depth = 0, i = 0;
  while (i < inner.length) {
    const c = inner[i];
    if (c === '"' || c === "'") { i = scanString(inner, i, c); continue; }
    if (c === "`") { i = scanTemplate(inner, i); continue; }
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth--;
    else if (c === "," && depth === 0) { args.push(inner.slice(start, i).trim()); start = i + 1; }
    i++;
  }
  const tail = inner.slice(start).trim();
  if (tail) args.push(tail);
  return args;
}
function decode(raw) {
  raw = raw.trim();
  if (raw.startsWith("`")) {
    if (raw.includes("${")) return undefined;
    raw = raw.slice(1, -1);
  } else if (raw.startsWith('"') || raw.startsWith("'")) {
    const q = raw[0];
    if (!raw.endsWith(q)) return undefined;
    raw = raw.slice(1, -1);
  } else return undefined;
  return raw.replace(/\\([\\`'"nrt$])/g, (_, c) => ({ n: "\n", r: "\r", t: "\t" })[c] ?? c);
}

export function extractMessages(root = process.cwd()) {
  const messages = {};
  const conflicts = [];
  const stats = { calls: 0, extracted: 0 };
  for (const file of sourceFiles(root)) {
    const source = fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");
    for (const name of ["trFor", "tfFor", "tpFor", "tr", "tf", "tp"]) {
      for (const body of findCalls(source, name)) {
        stats.calls++;
        const args = splitArgs(body);
        const pairs = [];
        if (name === "tr" || name === "tf") pairs.push([args[0], args[1]]);
        else if (name === "trFor" || name === "tfFor") pairs.push([args[1], args[2]]);
        else if (name === "tp") pairs.push([args[1], args[3]], [args[2], args[3]]);
        else if (name === "tpFor") pairs.push([args[2], args[4]], [args[3], args[4]]);
        for (const [rawEn, rawZh] of pairs) {
          const en = decode(rawEn ?? "");
          const zh = decode(rawZh ?? "");
          if (!en || !zh) continue;
          if (messages[en] && messages[en] !== zh) conflicts.push({ en, existing: messages[en], zh, file: path.relative(root, file) });
          else messages[en] ??= zh;
          stats.extracted++;
        }
      }
    }
  }
  const sorted = Object.fromEntries(Object.keys(messages).sort((a, b) => a.localeCompare(b)).map((key) => [key, messages[key]]));
  return {
    out: {
      generatedBy: "scripts/extract-i18n.mjs",
      description: "Statically extracted English source messages and their Simplified Chinese baseline. Keys are exact English source strings; values are the existing zh translation.",
      count: Object.keys(sorted).length,
      messages: sorted,
    },
    conflicts,
    stats,
  };
}

/** Every way a freshly extracted baseline differs from the one on disk, as readable lines. */
export function baselineDrift(expected, actual) {
  const drift = [];
  if (!actual || typeof actual !== "object") return ["the baseline file is missing or not an object"];
  const expectedMessages = expected.messages ?? {};
  const actualMessages = actual.messages ?? {};
  for (const key of Object.keys(expectedMessages)) {
    if (!(key in actualMessages)) drift.push(`missing: ${JSON.stringify(key)}`);
    else if (actualMessages[key] !== expectedMessages[key]) drift.push(`changed: ${JSON.stringify(key)} (baseline ${JSON.stringify(actualMessages[key])}, code ${JSON.stringify(expectedMessages[key])})`);
  }
  for (const key of Object.keys(actualMessages)) {
    if (!(key in expectedMessages)) drift.push(`stale: ${JSON.stringify(key)}`);
  }
  if (actual.count !== expected.count) drift.push(`count: baseline ${JSON.stringify(actual.count)}, code ${expected.count}`);
  return drift;
}

function main(argv = process.argv.slice(2)) {
  const root = process.cwd();
  const check = argv.includes("--check");
  const { out, conflicts, stats } = extractMessages(root);
  const target = path.join(root, BASELINE_PATH);
  if (check) {
    let actual;
    try {
      actual = JSON.parse(fs.readFileSync(target, "utf8"));
    } catch (error) {
      console.error(`${BASELINE_PATH} is not readable JSON: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
    const drift = baselineDrift(out, actual);
    if (drift.length) {
      console.error(`${BASELINE_PATH} is out of date (${drift.length} difference${drift.length === 1 ? "" : "s"}); run \`npm run i18n:extract\`:`);
      for (const line of drift.slice(0, 50)) console.error(`  ${line}`);
      if (drift.length > 50) console.error(`  … and ${drift.length - 50} more`);
      return 1;
    }
    console.log(`${BASELINE_PATH} matches ${out.count} extracted messages`);
    return 0;
  }
  fs.writeFileSync(target, `${JSON.stringify(out, null, 2)}\n`);
  console.log(`extracted ${out.count} unique messages (${stats.extracted} entries)${conflicts.length ? `; ${conflicts.length} conflicts kept first` : ""}`);
  if (conflicts.length) {
    for (const c of conflicts.slice(0, 20)) console.warn(`conflict: ${JSON.stringify(c.en)}`);
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = main();
}
