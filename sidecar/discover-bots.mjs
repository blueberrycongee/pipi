// The bots this machine already has, found by reading only their public
// identity and memory notes:
//
//   node sidecar/discover-bots.mjs ['{"timeoutMs":1500}']   → a JSON array on stdout
//
// Sources, in the order pipi cares about them:
//   Tier 1 — OpenClaw (`~/.openclaw`) and Hermes (`~/.hermes`): real persona +
//            long-term memory notes, imported at high fidelity.
//   Tier 2 — Claude Code, OpenCode, Cursor and Codex custom agents: named role
//            prompts with frontmatter, imported as their own Super Agents.
//
// The scan is read-only and dependency-injected (`{ home, env, platform, fs }`)
// so every platform's on-disk layout is testable from any one of them. It never
// follows a symlink, never opens a credential, database, backup or `.env` file,
// never reads more than 128KB of any file, and gives every adapter a shared
// 1.5s budget. Anything that goes wrong is a local skip: the CLI always prints
// a valid JSON array and always exits 0.
import nodeFs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const MAX_FILE_BYTES = 128 * 1024;
export const DEFAULT_TIMEOUT_MS = 1500;
export const MAX_BOTS_TOTAL = 32;
export const MAX_AVATAR_BYTES = 10 * 1024 * 1024;
export const AVATAR_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);

/**
 * Anything whose name marks it as a credential, a database, a key material
 * file or a backup is refused before it is ever opened, whichever adapter asked.
 */
export const FORBIDDEN_PATH_RE =
  /(^|[\\/])(\.env(\..+)?|auth[^\\/]*\.json|credentials?[^\\/]*|secrets?[^\\/]*|device-auth\.json|cookies?[^\\/]*|.*\.(sqlite|sqlite3|db|db-wal|db-shm|key|pem|p12|bak(\..*)?))$/i;

/** The file names an external bot's identity notes use; nothing else is read as one. */
const NOTE_FILES = new Set(["SOUL.md", "IDENTITY.md", "USER.md", "MEMORY.md"]);

const pathFor = (platform) => (platform === "win32" ? path.win32 : path.posix);

function envValue(env, key) {
  const value = env?.[key];
  return typeof value === "string" && value.trim() ? value : undefined;
}

function homeOf({ home, env }) {
  return home || envValue(env, "HOME") || envValue(env, "USERPROFILE") || os.homedir();
}

/** A `~`-relative display path: diagnostics only, never a raw credential-bearing location. */
export function tildePath(file, platform = process.platform, home) {
  const api = pathFor(platform);
  const base0 = home || homeOf({ env: process.env, platform });
  try {
    const normalized = api.normalize(String(file || ""));
    const base = api.normalize(base0);
    return normalized === base ? "~" : normalized.startsWith(`${base}${api.sep}`) ? `~${api.sep}${normalized.slice(base.length + 1)}` : normalized;
  } catch {
    return String(file || "");
  }
}

// ── Safe primitives ──────────────────────────────────────────────────────────

/**
 * Reads a small UTF-8 note. Refuses a forbidden name, a symlink, a directory,
 * a file past `maxBytes` (cut, never streamed whole) and anything read after
 * the shared deadline. Every failure is a value, never a throw.
 */
export function safeReadUtf8(fsMod, filePath, { maxBytes = MAX_FILE_BYTES, deadline = Infinity } = {}) {
  if (Date.now() > deadline) return { ok: false, reason: "timeout" };
  if (FORBIDDEN_PATH_RE.test(filePath)) return { ok: false, reason: "forbidden" };
  let stat;
  try {
    stat = fsMod.lstatSync(filePath);
  } catch {
    return { ok: false, reason: "missing" };
  }
  if (!stat || stat.isSymbolicLink?.()) return { ok: false, reason: "symlink" };
  if (!stat.isFile?.()) return { ok: false, reason: "not-regular-file" };
  if (!stat.size) return { ok: true, text: "", truncated: false, mtimeMs: stat.mtimeMs };
  const toRead = Math.min(stat.size, maxBytes);
  const buf = Buffer.alloc(toRead);
  let fd;
  try {
    fd = fsMod.openSync(filePath, "r");
    const bytesRead = fsMod.readSync(fd, buf, 0, toRead, 0);
    return {
      ok: true,
      text: buf.subarray(0, bytesRead).toString("utf8"),
      truncated: stat.size > maxBytes,
      mtimeMs: stat.mtimeMs,
    };
  } catch {
    return { ok: false, reason: "read-error" };
  } finally {
    if (fd !== undefined) {
      try {
        fsMod.closeSync(fd);
      } catch {}
    }
  }
}

function readThat(fsMod, filePath, deadline, maxBytes = MAX_FILE_BYTES) {
  const read = safeReadUtf8(fsMod, filePath, { maxBytes, deadline });
  return read.ok ? read : undefined;
}

function readJson(fsMod, filePath, deadline) {
  const read = readThat(fsMod, filePath, deadline);
  if (!read) return undefined;
  try {
    return JSON.parse(read.text.replace(/^\uFEFF/, ""));
  } catch {
    return undefined;
  }
}

function isDirectory(fsMod, dir) {
  try {
    const stat = fsMod.lstatSync(dir);
    return Boolean(stat?.isDirectory?.()) && !stat.isSymbolicLink?.();
  } catch {
    return false;
  }
}

function isFile(fsMod, file) {
  try {
    const stat = fsMod.lstatSync(file);
    return Boolean(stat?.isFile?.()) && !stat.isSymbolicLink?.();
  } catch {
    return false;
  }
}

function listDir(fsMod, dir) {
  try {
    return fsMod.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

/**
 * A local image an external bot points at: inside `root`, not a symlink, a real
 * extension, at most 10MB. Anything else is `undefined` — the bot still imports,
 * wearing a Pip coat instead.
 */
export function safeAvatarPath(fsMod, file, root, platform = process.platform) {
  if (!file || typeof file !== "string") return undefined;
  const api = pathFor(platform);
  const candidate = api.isAbsolute(file) ? file : api.join(root, file);
  const base = api.normalize(root);
  const normalized = api.normalize(candidate);
  if (normalized !== base && !normalized.startsWith(`${base}${api.sep}`)) return undefined;
  if (FORBIDDEN_PATH_RE.test(normalized)) return undefined;
  if (!AVATAR_EXTENSIONS.has(api.extname(normalized).toLowerCase())) return undefined;
  let stat;
  try {
    stat = fsMod.lstatSync(normalized);
  } catch {
    return undefined;
  }
  if (!stat || stat.isSymbolicLink?.() || !stat.isFile?.()) return undefined;
  if (!stat.size || stat.size > MAX_AVATAR_BYTES) return undefined;
  return normalized;
}

// ── Shared text helpers ──────────────────────────────────────────────────────

/** The first `# Heading` of a note, without its markup. */
function headingOf(text) {
  return String(text || "").match(/^#\s+(.+?)\s*$/m)?.[1]?.replace(/\s+#+\s*$/, "").trim() || undefined;
}

/** Everything a note says after its first heading. */
function bodyOf(text) {
  const source = String(text || "").replace(/\r\n/g, "\n").trim();
  if (!source) return "";
  return source.replace(/^#\s+.+?\s*$/m, "").replace(/^\s+/, "").trim();
}

function firstSentence(text, limit = 160) {
  const flat = String(text || "")
    .replace(/^#+\s*/gm, "")
    .replace(/[*_`>#]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!flat) return undefined;
  const end = flat.search(/[.!?。！？](\s|$)/);
  const sentence = end > 0 ? flat.slice(0, end + 1) : flat;
  const brief = sentence.length > limit ? `${sentence.slice(0, limit - 1).trimEnd()}…` : sentence;
  return brief || undefined;
}

/** `code-reviewer` / `research_notes` → `Code Reviewer` / `Research Notes`. */
export function prettifyName(raw) {
  const text = String(raw || "")
    .replace(/\.(md|markdown|toml|json|jsonc)$/i, "")
    .replace(/[._-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return "";
  return text
    .split(" ")
    .map((word) => (word === word.toUpperCase() && word.length > 1 ? word : word.charAt(0).toUpperCase() + word.slice(1)))
    .join(" ");
}

/** The frontmatter block and the prose after it, for the agents' own Markdown files. */
export function parseFrontmatter(text) {
  const source = String(text || "").replace(/\r\n/g, "\n");
  const match = source.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!match) return { fields: {}, body: source.trim() };
  const fields = {};
  for (const line of match[1].split("\n")) {
    const pair = line.match(/^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
    if (!pair) continue;
    let value = pair[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    if (value) fields[pair[1]] = value;
  }
  return { fields, body: match[2].trim() };
}

/** A JSON-with-comments file (`opencode.jsonc`), read leniently: comments and trailing commas go, nothing executes. */
export function parseJsonc(text) {
  let out = "";
  let index = 0;
  const source = String(text || "");
  while (index < source.length) {
    const char = source[index];
    if (char === '"') {
      out += char;
      index += 1;
      while (index < source.length) {
        const next = source[index];
        out += next;
        index += 1;
        if (next === "\\") {
          if (index < source.length) {
            out += source[index];
            index += 1;
          }
          continue;
        }
        if (next === '"') break;
      }
      continue;
    }
    if (char === "/" && source[index + 1] === "/") {
      const end = source.indexOf("\n", index);
      index = end < 0 ? source.length : end;
      continue;
    }
    if (char === "/" && source[index + 1] === "*") {
      const end = source.indexOf("*/", index + 2);
      index = end < 0 ? source.length : end + 2;
      continue;
    }
    out += char;
    index += 1;
  }
  out = out.replace(/,(\s*[}\]])/g, "$1");
  try {
    return JSON.parse(out);
  } catch {
    return undefined;
  }
}

/**
 * The `[agents.<id>]` tables of a Codex `config.toml`, read without a TOML
 * parser: section headers, `key = "value"` pairs and `"""…"""` blocks only.
 * Anything else (arrays, inline tables, other sections) is left alone.
 */
export function codexAgentTables(text) {
  const tables = [];
  let current;
  let multiline;
  for (const line of String(text || "").replace(/\r\n/g, "\n").split("\n")) {
    if (multiline) {
      if (line.trim().endsWith('"""')) {
        current.fields[multiline] = `${current.fields[multiline]}${current.fields[multiline] ? "\n" : ""}${line.trim().slice(0, -3)}`.trim();
        multiline = undefined;
      } else {
        current.fields[multiline] = `${current.fields[multiline]}${current.fields[multiline] ? "\n" : ""}${line}`.trim();
      }
      continue;
    }
    const section = line.match(/^\s*\[agents\.([A-Za-z0-9._-]+)\]\s*(?:#.*)?$/);
    if (section) {
      current = { id: section[1], fields: {} };
      tables.push(current);
      continue;
    }
    if (/^\s*\[/.test(line)) {
      current = undefined;
      continue;
    }
    if (!current) continue;
    const pair = line.match(/^\s*([A-Za-z0-9_.-]+)\s*=\s*(.*)$/);
    if (!pair) continue;
    let raw = pair[2].trim();
    if (raw.startsWith('"""')) {
      const rest = raw.slice(3);
      if (rest.trim().endsWith('"""')) current.fields[pair[1]] = rest.trim().slice(0, -3).trim();
      else {
        current.fields[pair[1]] = rest.trim();
        multiline = pair[1];
      }
      continue;
    }
    const quoted = raw.match(/^"((?:[^"\\]|\\.)*)"\s*(?:#.*)?$/);
    if (quoted) current.fields[pair[1]] = quoted[1].replace(/\\"/g, '"').replace(/\\n/g, "\n");
  }
  return tables;
}

// ── Adapters ─────────────────────────────────────────────────────────────────

function baseBot(source, sourceLabel, sourceId, displayPath, name) {
  return {
    key: `${source}:${sourceId}`,
    source,
    sourceLabel,
    sourceId,
    sourceDisplayPath: displayPath,
    name,
  };
}

/** OpenClaw: `~/.openclaw/workspace`'s identity notes, plus any agent with a workspace of its own. */
export function openclawAdapter(ctx) {
  const { fs: fsMod, platform, deadline } = ctx;
  const api = pathFor(platform);
  const root = api.join(ctx.home, ".openclaw");
  if (!isDirectory(fsMod, root)) return [];
  const config = readJson(fsMod, api.join(root, "openclaw.json"), deadline) ?? {};
  const defaults = config?.agents?.defaults ?? {};
  const entries = [];
  const list = config?.agents?.list;
  if (Array.isArray(list)) {
    for (const entry of list) if (entry && typeof entry === "object") entries.push(entry);
  }
  const map = config?.agents?.entries;
  if (map && typeof map === "object" && !Array.isArray(map)) {
    for (const [id, entry] of Object.entries(map)) if (entry && typeof entry === "object") entries.push({ id, ...entry });
  }
  const workspaces = [{ id: undefined, entry: undefined, dir: api.join(root, "workspace") }];
  for (const entry of entries) {
    if (typeof entry.workspace !== "string" || !entry.workspace.trim()) continue;
    const dir = api.isAbsolute(entry.workspace) ? entry.workspace : api.join(root, entry.workspace);
    workspaces.push({ id: typeof entry.id === "string" ? entry.id : undefined, entry, dir });
  }
  const bots = [];
  const seen = new Set();
  for (const space of workspaces) {
    if (Date.now() > deadline) break;
    if (!isDirectory(fsMod, space.dir)) continue;
    const display = tildePath(space.dir, platform, ctx.home);
    if (seen.has(display)) continue;
    seen.add(display);
    const notes = {};
    let modifiedAt = 0;
    let truncated = false;
    for (const name of NOTE_FILES) {
      const read = readThat(fsMod, `${space.dir}/${name}`, deadline);
      if (!read) continue;
      notes[name] = read.text;
      modifiedAt = Math.max(modifiedAt, read.mtimeMs || 0);
      if (read.truncated) truncated = true;
    }
    if (!Object.keys(notes).length) continue;
    const identity = notes["IDENTITY.md"] ?? "";
    const soul = notes["SOUL.md"] ?? "";
    const user = notes["USER.md"] ?? "";
    const memory = notes["MEMORY.md"] ?? "";
    const hasMemory = Boolean(nonPlaceholder(user) || nonPlaceholder(memory));
    if (!bodyOf(identity) && !bodyOf(soul) && !hasMemory) continue;
    const entry = space.entry ?? {};
    const identityFields = bulletFields(identity);
    const name =
      cleanName(entry.identity?.name) ||
      cleanName(identityFields.Name) ||
      (space.id && space.id !== "main" ? prettifyName(space.id) : "") ||
      "OpenClaw";
    const description =
      cleanName(entry.identity?.theme) ||
      [identityFields.Creature, identityFields.Vibe].filter(Boolean).join(" · ") ||
      firstSentence(bodyOf(soul), 120);
    const avatarRef = cleanName(entry.identity?.avatar) || cleanName(identityFields.Avatar);
    const avatarPath = safeAvatarPath(fsMod, avatarRef, space.dir, platform);
    const model = modelHintOf(entry.model) ?? modelHintOf(defaults.model);
    const bot = baseBot("openclaw", "OpenClaw", space.id || "workspace", display, name);
    bots.push({
      ...bot,
      ...(description ? { description } : {}),
      rawSoul: soul || undefined,
      rawIdentity: identity || undefined,
      rawUser: user || undefined,
      rawMemory: memory || undefined,
      ...(avatarPath ? { avatarPath } : {}),
      ...(model ? { modelHint: model } : {}),
      ...(cleanName(defaults.thinkingDefault) ? { thinkingHint: cleanName(defaults.thinkingDefault) } : {}),
      ...(memoryItemCountOf(user, memory) ? { memoryItemCount: memoryItemCountOf(user, memory) } : {}),
      ...(truncated ? { truncated: true } : {}),
      ...(modifiedAt ? { modifiedAt } : {}),
    });
  }
  return bots;
}

/** Hermes: `~/.hermes` and each of `~/.hermes/profiles/<profile>` — never the built-in personality presets. */
export function hermesAdapter(ctx) {
  const { fs: fsMod, platform, deadline } = ctx;
  const api = pathFor(platform);
  const root = api.join(ctx.home, ".hermes");
  if (!isDirectory(fsMod, root)) return [];
  const candidates = [{ id: undefined, dir: root }];
  for (const dirent of listDir(fsMod, api.join(root, "profiles"))) {
    if (!dirent?.isDirectory?.() || dirent.isSymbolicLink?.()) continue;
    candidates.push({ id: dirent.name, dir: api.join(root, "profiles", dirent.name) });
  }
  const bots = [];
  for (const candidate of candidates) {
    if (Date.now() > deadline) break;
    const read = (...parts) => readThat(fsMod, api.join(candidate.dir, ...parts), deadline);
    const soul = read("SOUL.md");
    const user = read("memories", "USER.md") ?? read("USER.md");
    const memory = read("memories", "MEMORY.md") ?? read("MEMORY.md");
    const soulText = soul?.text ?? "";
    const userText = user?.text ?? "";
    const memoryText = memory?.text ?? "";
    if (!soulText.trim() && !nonPlaceholder(userText) && !nonPlaceholder(memoryText)) continue;
    const config =
      parseHermesConfig(readThat(fsMod, api.join(candidate.dir, "config.yaml"), deadline)?.text ?? "") ??
      (candidate.id ? undefined : parseHermesConfig(readThat(fsMod, api.join(root, "config.yaml"), deadline)?.text ?? ""));
    const name =
      (candidate.id ? prettifyName(candidate.id) : "") ||
      cleanName(headingOf(soulText)) ||
      cleanName(soulText.match(/You are ([^,.\n]{1,60})/)?.[1]) ||
      "Hermes";
    const description = firstSentence(bodyOf(soulText) || soulText, 120);
    const count = memoryItemCountOf(userText, memoryText);
    const modifiedAt = Math.max(soul?.mtimeMs || 0, user?.mtimeMs || 0, memory?.mtimeMs || 0);
    const truncated = Boolean(soul?.truncated || user?.truncated || memory?.truncated);
    const bot = baseBot("hermes", "Hermes", candidate.id ? `profile:${candidate.id}` : "default", tildePath(candidate.dir, platform, ctx.home), name);
    bots.push({
      ...bot,
      ...(description ? { description } : {}),
      rawSoul: soulText || undefined,
      rawUser: userText || undefined,
      rawMemory: memoryText || undefined,
      ...(config?.model ? { modelHint: config.model } : {}),
      ...(config?.provider ? { engineHint: config.provider } : {}),
      ...(config?.thinking ? { thinkingHint: config.thinking } : {}),
      ...(count ? { memoryItemCount: count } : {}),
      ...(truncated ? { truncated: true } : {}),
      ...(modifiedAt ? { modifiedAt } : {}),
    });
  }
  return bots;
}

/** The three frontmatter-agent sources, one shape of file each. */
function markdownAgentAdapter(ctx, { source, sourceLabel, dirs, engineHint }) {
  const { fs: fsMod, platform, deadline } = ctx;
  const api = pathFor(platform);
  const bots = [];
  const seen = new Set();
  for (const dir of dirs) {
    if (!dir || Date.now() > deadline) continue;
    for (const dirent of listDir(fsMod, dir)) {
      if (Date.now() > deadline) break;
      if (dirent.isSymbolicLink?.() || !dirent.isFile?.()) continue;
      if (!/\.md$/i.test(dirent.name)) continue;
      const file = api.join(dir, dirent.name);
      const read = readThat(fsMod, file, deadline);
      if (!read) continue;
      const sourceId = dirent.name.replace(/\.md$/i, "");
      if (seen.has(sourceId)) continue;
      const { fields, body } = parseFrontmatter(read.text);
      if (!body.trim()) continue;
      seen.add(sourceId);
      const name = cleanName(fields.name) || cleanName(headingOf(body)) || prettifyName(sourceId);
      const description = cleanName(fields.description) || firstSentence(body, 120);
      bots.push({
        ...baseBot(source, sourceLabel, sourceId, tildePath(file, platform, ctx.home), name),
        ...(description ? { description } : {}),
        rawSoul: body,
        ...(engineHint ? { engineHint } : {}),
        ...(cleanName(fields.model) ? { modelHint: cleanName(fields.model) } : {}),
        ...(read.truncated ? { truncated: true } : {}),
        ...(read.mtimeMs ? { modifiedAt: read.mtimeMs } : {}),
      });
    }
  }
  return bots;
}

export function claudeCodeAdapter(ctx) {
  const api = pathFor(ctx.platform);
  return markdownAgentAdapter(ctx, {
    source: "claude-code",
    sourceLabel: "Claude Code",
    dirs: [api.join(ctx.home, ".claude", "agents")],
    engineHint: "claude",
  });
}

export function cursorAdapter(ctx) {
  const api = pathFor(ctx.platform);
  return markdownAgentAdapter(ctx, {
    source: "cursor",
    sourceLabel: "Cursor",
    dirs: [api.join(ctx.home, ".cursor", "agents")],
    engineHint: "cursor",
  });
}

/** The built-in OpenCode agents carry a mode but no prompt of their own: never bots. */
const OPENCODE_BUILTINS = new Set(["build", "plan", "general", "explore"]);

export function opencodeAdapter(ctx) {
  const { fs: fsMod, platform, deadline } = ctx;
  const api = pathFor(platform);
  const configDir = envValue(ctx.env, "XDG_CONFIG_HOME") || api.join(ctx.home, ".config");
  const root = api.join(configDir, "opencode");
  const bots = markdownAgentAdapter(ctx, {
    source: "opencode",
    sourceLabel: "OpenCode",
    dirs: [api.join(root, "agents"), api.join(root, "agent")],
    engineHint: "opencode",
  });
  const seen = new Set(bots.map((bot) => bot.sourceId));
  for (const name of ["opencode.jsonc", "opencode.json"]) {
    if (Date.now() > deadline) break;
    const config = parseJsonc(readThat(fsMod, api.join(root, name), deadline)?.text ?? "");
    if (!config || typeof config !== "object") continue;
    for (const collection of [config.agent, config.agents]) {
      if (!collection || typeof collection !== "object" || Array.isArray(collection)) continue;
      for (const [id, entry] of Object.entries(collection)) {
        if (!entry || typeof entry !== "object") continue;
        if (OPENCODE_BUILTINS.has(id) || seen.has(id)) continue;
        const prompt = typeof entry.prompt === "string" ? entry.prompt : "";
        if (!prompt.trim()) continue;
        seen.add(id);
        const description = cleanName(entry.description) || firstSentence(prompt, 120);
        bots.push({
          ...baseBot("opencode", "OpenCode", id, tildePath(api.join(root, name), platform, ctx.home), cleanName(entry.name) || prettifyName(id)),
          ...(description ? { description } : {}),
          rawSoul: prompt,
          engineHint: "opencode",
          ...(cleanName(entry.model) ? { modelHint: cleanName(entry.model) } : {}),
        });
      }
    }
  }
  return bots;
}

export function codexAdapter(ctx) {
  const { fs: fsMod, platform, deadline } = ctx;
  const api = pathFor(platform);
  const root = api.join(ctx.home, ".codex");
  if (!isDirectory(fsMod, root)) return [];
  const bots = markdownAgentAdapter(ctx, {
    source: "codex",
    sourceLabel: "Codex",
    dirs: [api.join(root, "agents")],
    engineHint: "codex",
  });
  const seen = new Set(bots.map((bot) => bot.sourceId));
  const configFile = api.join(root, "config.toml");
  const read = readThat(fsMod, configFile, deadline);
  if (!read) return bots;
  for (const table of codexAgentTables(read.text)) {
    if (seen.has(table.id)) continue;
    const instructions = String(table.fields.developer_instructions ?? "").trim();
    const description = cleanName(table.fields.description) || firstSentence(instructions, 120);
    if (!instructions && !description) continue;
    seen.add(table.id);
    bots.push({
      ...baseBot("codex", "Codex", table.id, tildePath(configFile, platform, ctx.home), prettifyName(table.id)),
      ...(description ? { description } : {}),
      ...(instructions ? { rawSoul: instructions } : {}),
      engineHint: "codex",
      ...(cleanName(table.fields.model) ? { modelHint: cleanName(table.fields.model) } : {}),
      ...(read.truncated ? { truncated: true } : {}),
      ...(read.mtimeMs ? { modifiedAt: read.mtimeMs } : {}),
    });
  }
  return bots;
}

// ── Note parsing helpers ─────────────────────────────────────────────────────

function cleanName(value) {
  if (typeof value !== "string") return "";
  return value.replace(/\s+/g, " ").trim().slice(0, 80);
}

/** The `- **Field:** value` lines of an identity note. */
function bulletFields(text) {
  const fields = {};
  for (const line of String(text || "").replace(/\r\n/g, "\n").split("\n")) {
    const pair = line.match(/^\s*[-*]\s*\*\*([^*]+?):?\*\*\s*:?\s*(.*)$/);
    if (!pair) continue;
    const value = pair[2].replace(/^[-–—:\s]+/, "").trim();
    if (value) fields[cleanName(pair[1])] = value.slice(0, 200);
  }
  return fields;
}

/** A placeholder note says nothing about a person: those never become memory entries. */
function nonPlaceholder(text) {
  const flat = String(text || "")
    .replace(/\r\n/g, "\n")
    .replace(/^#.*$/gm, "")
    .replace(/_?\(.*?\)_?/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  if (!flat) return false;
  return !/^(no long-term memories recorded yet\.?|learn about the person you're helping\.? update this as you go\.?|what do they care about\??.*|unknown \(please clarify\)|\(ask if important\))$/.test(flat);
}

/** How many real memory lines a note pair holds (Hermes separates them with a lone `§`). */
function memoryItemCountOf(...texts) {
  let count = 0;
  for (const text of texts) {
    if (!nonPlaceholder(text)) continue;
    for (const part of String(text || "").replace(/\r\n/g, "\n").split(/\n\s*§\s*\n/)) {
      const line = part.replace(/^#.*$/gm, "").trim();
      if (line && nonPlaceholder(line)) count += 1;
    }
  }
  return count;
}

function modelHintOf(model) {
  if (typeof model === "string" && model.trim()) return model.trim();
  if (model && typeof model === "object" && typeof model.primary === "string" && model.primary.trim()) return model.primary.trim();
  return undefined;
}

/**
 * Hermes's `config.yaml`, read one key at a time. Only `model.default`,
 * `model.provider` and `agent.reasoning_effort` are ever looked at; no YAML
 * tags, anchors or other values are interpreted at all.
 */
export function parseHermesConfig(text) {
  const out = {};
  let section;
  for (const line of String(text || "").replace(/\r\n/g, "\n").split("\n")) {
    if (/^\s*#/.test(line) || !line.trim()) continue;
    const header = line.match(/^([A-Za-z_][A-Za-z0-9_]*):\s*(?:#.*)?$/);
    if (header) {
      section = header[1];
      continue;
    }
    const indented = line.match(/^\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/);
    if (!indented) continue;
    const key = `${section ?? ""}.${indented[1]}`;
    if (!["model.default", "model.provider", "agent.reasoning_effort"].includes(key)) continue;
    const value = indented[2].replace(/\s+#.*$/, "").trim().replace(/^["']|["']$/g, "");
    if (!value || value === "{}" || value === "null" || value === "~") continue;
    if (key === "model.default") out.model = value;
    else if (key === "model.provider") out.provider = value;
    else out.thinking = value;
  }
  return Object.keys(out).length ? out : undefined;
}

// ── Discovery ────────────────────────────────────────────────────────────────

export const ADAPTERS = [
  { id: "openclaw", tier: 1, run: openclawAdapter },
  { id: "hermes", tier: 1, run: hermesAdapter },
  { id: "claude-code", tier: 2, run: claudeCodeAdapter },
  { id: "opencode", tier: 2, run: opencodeAdapter },
  { id: "cursor", tier: 2, run: cursorAdapter },
  { id: "codex", tier: 2, run: codexAdapter },
];

const TIER_OF = new Map(ADAPTERS.map((adapter) => [adapter.id, adapter.tier]));

function rankBots(bots) {
  return bots
    .map((bot, index) => ({ bot, index }))
    .sort((a, b) => {
      const tierA = TIER_OF.get(a.bot.source) ?? 9;
      const tierB = TIER_OF.get(b.bot.source) ?? 9;
      if (tierA !== tierB) return tierA - tierB;
      const depthA = Number(Boolean(a.bot.rawUser || a.bot.rawMemory)) + Number(Boolean(a.bot.avatarPath));
      const depthB = Number(Boolean(b.bot.rawUser || b.bot.rawMemory)) + Number(Boolean(b.bot.avatarPath));
      if (depthA !== depthB) return depthB - depthA;
      const modified = (b.bot.modifiedAt ?? 0) - (a.bot.modifiedAt ?? 0);
      if (modified) return modified;
      return a.index - b.index;
    })
    .map(({ bot }) => bot);
}

/**
 * Every bot this machine's supported tools keep, in import order: richer
 * sources first, then the ones with memory or a face, then the most recently
 * touched. Never throws: an adapter that fails is a source that found nothing.
 */
export function discoverBots({ home, env = {}, platform = process.platform, fs = nodeFs, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const deadline = Date.now() + (Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS);
  const resolved = homeOf({ home, env });
  const ctx = { home: resolved, env, platform, fs, deadline };
  const found = [];
  for (const adapter of ADAPTERS) {
    if (Date.now() > deadline) break;
    try {
      const bots = adapter.run(ctx);
      if (Array.isArray(bots)) for (const bot of bots) found.push(bot);
    } catch {
      // A broken source is a source that found nothing.
    }
  }
  const unique = [];
  const seen = new Set();
  for (const bot of rankBots(found)) {
    if (!bot?.key || seen.has(bot.key)) continue;
    seen.add(bot.key);
    unique.push(bot);
    if (unique.length >= MAX_BOTS_TOTAL) break;
  }
  return unique.map((bot) => ({ ...bot, sourceDisplayPath: bot.sourceDisplayPath || tildePath(resolved, platform, resolved) }));
}

// ── CLI ──────────────────────────────────────────────────────────────────────

async function main() {
  const [raw] = process.argv.slice(2);
  let payload = {};
  try {
    payload = raw ? JSON.parse(raw) : {};
  } catch {
    payload = {};
  }
  const timeoutMs = Number(payload?.timeoutMs);
  return discoverBots({ ...(Number.isFinite(timeoutMs) && timeoutMs > 0 ? { timeoutMs } : {}) });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
    .then((bots) => {
      process.stdout.write(JSON.stringify(Array.isArray(bots) ? bots : []));
      process.exit(0);
    })
    .catch(() => {
      process.stdout.write("[]");
      process.exit(0);
    });
}
