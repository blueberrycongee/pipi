/**
 * External bots, cleaned into what pipi keeps: a `PERSONA.md` and a `MEMORY.md`.
 *
 * Every source (`sidecar/discover-bots.mjs`) hands over its own raw notes — an
 * OpenClaw `IDENTITY.md`/`SOUL.md`/`USER.md`/`MEMORY.md`, a Hermes `SOUL.md`
 * with `§`-separated memories, a frontmatter agent prompt. This module is the
 * one place that turns them into pipi's documents, so the daemon and the UI
 * never disagree about what an imported Super Agent reads.
 *
 * Three rules hold here, not in the finder:
 * - template footnotes and placeholders are dropped, never imported as memory;
 * - the engine a source hints at is a *soft* map onto what this machine can run;
 * - a key-shaped string a person accidentally pasted into a note is redacted
 *   before it can be copied into pipi's own files.
 */

export type ExternalBotSource = "openclaw" | "hermes" | "claude-code" | "opencode" | "cursor" | "codex";

export const EXTERNAL_BOT_SOURCES: readonly ExternalBotSource[] = ["openclaw", "hermes", "claude-code", "opencode", "cursor", "codex"];

export interface PersonaImportOrigin {
  source: ExternalBotSource;
  /** Stable inside the source: `workspace`, `profile:research`, `code-reviewer`. */
  sourceId: string;
  /** A `~`-relative path, for diagnostics only. */
  sourceDisplayPath?: string;
  importedAt: number;
}

export interface DiscoveredBot {
  /** `${source}:${sourceId}` — the cross-source dedupe key. */
  key: string;
  source: ExternalBotSource;
  sourceLabel: string;
  sourceId: string;
  sourceDisplayPath: string;
  name: string;
  description?: string;
  rawSoul?: string;
  rawIdentity?: string;
  rawUser?: string;
  rawMemory?: string;
  /** A validated local image (inside the source's own folder, not a symlink, ≤10MB). */
  avatarPath?: string;
  engineHint?: string;
  modelHint?: string;
  thinkingHint?: string;
  memoryItemCount?: number;
  truncated?: boolean;
  modifiedAt?: number;
}

export interface BotImportPlan {
  source: ExternalBotSource;
  sourceId: string;
  sourceDisplayPath?: string;
  name: string;
  description?: string;
  personaBody: string;
  memoryBody?: string;
  avatarPath?: string;
  /** Worn until a custom image is set. */
  coat?: string;
  agentId: string;
  model?: { provider: string; id: string };
  thinkingHint?: string;
}

// ── Secret redaction ─────────────────────────────────────────────────────────

const SECRET_PATTERNS: Array<{ pattern: RegExp; replacement: string }> = [
  { pattern: /\bsk-(?:ant-|proj-|or-)?[A-Za-z0-9_-]{16,}\b/g, replacement: "[REDACTED]" },
  { pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, replacement: "[REDACTED]" },
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, replacement: "[REDACTED]" },
  { pattern: /\bAIza[0-9A-Za-z_-]{20,}\b/g, replacement: "[REDACTED]" },
  { pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, replacement: "[REDACTED]" },
  { pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g, replacement: "[REDACTED]" },
  { pattern: /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{20,}/g, replacement: "[REDACTED]" },
  { pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}\b/g, replacement: "[REDACTED]" },
  { pattern: /\b(?:api[_-]?key|secret|token|password|passwd)\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]{16,}["']?/gi, replacement: "[REDACTED]" },
];

/** What a text says with every key-shaped string replaced: the count is the preview's one quiet hint. */
export function redactSecrets(text: string): { text: string; redacted: number } {
  let out = String(text ?? "");
  let redacted = 0;
  for (const { pattern, replacement } of SECRET_PATTERNS) {
    out = out.replace(pattern, () => {
      redacted += 1;
      return replacement;
    });
  }
  return { text: out, redacted };
}

// ── Note cleaning ────────────────────────────────────────────────────────────

const TEMPLATE_LINE_RES = [
  /^_?filled in during the first conversation\.?_?$/i,
  /^_?you're not a chatbot\. you're becoming someone\.?_?$/i,
  /^_?this file is yours to evolve\..*_?$/i,
  /^_?learn about the person you're helping\..*_?$/i,
  /^_?\(what do they care about\?.*\)_?$/i,
  /^_?the more you know, the better you can help\..*$/i,
  /^_?save this file at the workspace root.*$/i,
  /^_?for avatars, use a workspace-relative path.*$/i,
  /^_?this isn't just metadata.*$/i,
  /^_?no long-term memories recorded yet\.?_?$/i,
  /^-+\s*$/,
  /^notes:$/i,
];

function isTemplateLine(line: string): boolean {
  // A template footnote may be a bullet of the note it was pasted into
  // (`- Save this file at the workspace root …`), so the marker goes first.
  const flat = line
    .trim()
    .replace(/^[-*]\s+/, "")
    .replace(/^_(.*)_$/, "$1")
    .trim();
  if (!flat) return false;
  return TEMPLATE_LINE_RES.some((re) => re.test(flat));
}

function stripHeadings(text: string): string {
  return String(text ?? "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((line) => !/^\s*#{1,6}\s+/.test(line))
    .join("\n");
}

/** Cuts template footnotes, placeholders and empty bullets out of one note's body. */
function cleanLines(text: string): string[] {
  const kept: string[] = [];
  let blank = false;
  for (const raw of stripHeadings(text).split("\n")) {
    const line = raw.replace(/\s+$/, "");
    if (isTemplateLine(line)) continue;
    if (!line.trim()) {
      if (kept.length && !blank) kept.push("");
      blank = true;
      continue;
    }
    blank = false;
    kept.push(line);
  }
  while (kept.length && !kept[kept.length - 1].trim()) kept.pop();
  return kept;
}

const IDENTITY_FIELDS = new Set(["Creature", "Vibe", "Emoji"]);

/** The identity note's real facts: name is the heading, and an empty Avatar is not a fact. */
export function cleanIdentity(text?: string): string {
  if (!text) return "";
  const bullets: string[] = [];
  const prose: string[] = [];
  for (const line of cleanLines(text)) {
    const field = line.match(/^\s*[-*]\s*\*\*([^*]+?):?\*\*\s*:?\s*(.*)$/);
    if (field) {
      const label = field[1].replace(/:$/, "").trim();
      const value = field[2].trim();
      if (!value || label === "Avatar" || label === "Name") continue;
      if (IDENTITY_FIELDS.has(label)) bullets.push(`- **${label}:** ${value}`);
      continue;
    }
    if (line.trim()) prose.push(line.trim());
  }
  return [...bullets, ...(prose.length ? [prose.join(" ")] : [])].join("\n");
}

/** A persona note's prose: the identity's facts, then the soul, without either file's own heading. */
function cleanProse(text?: string): string {
  if (!text) return "";
  return cleanLines(text)
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// ── Memory conversion ────────────────────────────────────────────────────────

/** Hermes splits its memories with a lone `§`; every other source uses Markdown already. */
export function splitMemoryBlocks(text: string): string[] {
  return String(text ?? "")
    .replace(/\r\n/g, "\n")
    .split(/\n\s*§\s*\n/)
    .map((part) => part.trim())
    .filter(Boolean);
}

const MEMORY_PLACEHOLDER_RE =
  /^(no long-term memories recorded yet\.?|unknown \(please clarify\)|\(ask if important\)|_?learn about the person you're helping\.?_?|_?\(what do they care about\?.*\)_?)$/i;

/**
 * One note's entries as clean Markdown list items: a `§` block that is itself a
 * bullet list keeps its bullets, any other block becomes one entry, and
 * placeholders never become entries.
 */
export function memoryItems(text?: string): string[] {
  if (!text) return [];
  const items: string[] = [];
  for (const block of splitMemoryBlocks(text)) {
    const lines = stripHeadings(block)
      .split("\n")
      .map((line) => line.trimEnd())
      .filter((line) => line.trim() && !isTemplateLine(line));
    if (!lines.length) continue;
    const bullet = (line: string) => line.match(/^\s*[-*]\s+(.*)$/);
    if (lines.some((line) => bullet(line))) {
      let current: string | undefined;
      for (const line of lines) {
        const hit = bullet(line);
        if (hit) {
          if (current) items.push(current);
          current = hit[1].trim();
          continue;
        }
        current = current ? `${current} ${line.trim()}` : line.trim();
      }
      if (current) items.push(current);
    } else {
      items.push(lines.join(" ").replace(/\s+/g, " ").trim());
    }
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const flat = item
      .replace(/^\*\*(.+?):?\*\*\s*:?\s*/, "$1: ")
      .replace(/\s+/g, " ")
      .trim();
    const value = flat.includes(": ") ? flat.slice(flat.indexOf(": ") + 2).trim() : flat;
    if (!flat || MEMORY_PLACEHOLDER_RE.test(flat) || MEMORY_PLACEHOLDER_RE.test(value)) continue;
    const lower = flat.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(flat);
  }
  return out;
}

function memorySections(bot: DiscoveredBot): Array<{ heading: string; items: string[] }> {
  const sections: Array<{ heading: string; items: string[] }> = [];
  const about = memoryItems(bot.rawUser);
  if (about.length) sections.push({ heading: "## About You", items: about });
  const notes = memoryItems(bot.rawMemory);
  if (notes.length) sections.push({ heading: "## Notes", items: notes });
  return sections;
}

/** How many memory entries a bot brings: what its card says, and what the memory file holds. */
export function botMemoryItemCount(bot: DiscoveredBot): number {
  return memorySections(bot).reduce((total, section) => total + section.items.length, 0);
}

// ── Documents ────────────────────────────────────────────────────────────────

/** The bot's `PERSONA.md`: its name, one line of description, then what it says about itself. */
export function botPersonaDocument(bot: DiscoveredBot): string {
  const name = (bot.name || "").replace(/\s+/g, " ").trim() || "Super Agent";
  const description = (bot.description ?? "").replace(/\s+/g, " ").trim();
  const parts: string[] = [`# ${name}`];
  if (description) parts.push(description);
  const identity = cleanIdentity(bot.rawIdentity);
  if (identity) parts.push(identity);
  const soul = cleanProse(bot.rawSoul);
  if (soul) parts.push(soul);
  const text = parts.join("\n\n").replace(/\n{3,}/g, "\n\n").trim();
  return `${redactSecrets(text).text}\n`;
}

/** The bot's `MEMORY.md`, or `undefined` when it has nothing worth keeping. */
export function botMemoryDocument(bot: DiscoveredBot): string | undefined {
  const sections = memorySections(bot);
  if (!sections.length) return undefined;
  const parts = ["# Memory", "", `Imported from ${bot.sourceLabel}.`];
  for (const section of sections) {
    parts.push("", section.heading, "");
    for (const item of section.items) parts.push(`- ${item}`);
  }
  const text = redactSecrets(parts.join("\n")).text;
  return `${text.replace(/\n{3,}/g, "\n\n").trim()}\n`;
}

/** What the card says the bot brings: the notes there are, and the engine it hinted at. */
export function botBearingLabels(bot: DiscoveredBot): { personality: boolean; memory: number; avatar: boolean } {
  return {
    personality: Boolean(cleanProse(bot.rawSoul) || cleanIdentity(bot.rawIdentity)),
    memory: botMemoryItemCount(bot),
    avatar: Boolean(bot.avatarPath),
  };
}

// ── Engine mapping ───────────────────────────────────────────────────────────

/**
 * The engines a source's model names point at, most specific first. Matching is
 * a plain substring test on the hint, so `codex-cli/gpt-5.4` and `openai-codex`
 * both land on Codex.
 */
const ENGINE_HINTS: Array<{ agentId: string; needles: string[] }> = [
  { agentId: "claude", needles: ["claude", "anthropic", "sonnet", "opus", "haiku"] },
  { agentId: "codex", needles: ["codex", "openai", "gpt-5", "gpt-4", "o3", "o4", "chatgpt"] },
  { agentId: "gemini", needles: ["gemini", "google"] },
  { agentId: "opencode", needles: ["opencode"] },
  { agentId: "cursor", needles: ["cursor"] },
  { agentId: "copilot", needles: ["copilot", "github-models"] },
  { agentId: "grok", needles: ["grok", "xai"] },
  { agentId: "kimi", needles: ["kimi", "moonshot"] },
  { agentId: "qwen", needles: ["qwen", "dashscope"] },
  { agentId: "devin", needles: ["devin", "cognition"] },
  { agentId: "hermes", needles: ["hermes", "nous-research"] },
  { agentId: "goose", needles: ["goose", "block"] },
];

/**
 * The engine this bot runs on here: the one its notes hint at when this machine
 * actually has it, else the person's own preferred engine. Never a failure —
 * an unknown hint simply keeps the chosen engine.
 */
export function mapEngineHint(bot: Pick<DiscoveredBot, "engineHint" | "modelHint">, availableAgentIds: readonly string[], fallbackAgentId: string): string {
  const available = new Set(availableAgentIds);
  const hint = `${bot.engineHint ?? ""} ${bot.modelHint ?? ""}`.toLowerCase();
  if (hint.trim()) {
    for (const rule of ENGINE_HINTS) {
      if (!available.has(rule.agentId)) continue;
      if (rule.needles.some((needle) => hint.includes(needle))) return rule.agentId;
    }
  }
  if (available.has(fallbackAgentId)) return fallbackAgentId;
  return availableAgentIds[0] ?? fallbackAgentId;
}

/** The model a source hinted at, when it is a `provider/model` string. */
export function mapModelHint(bot: Pick<DiscoveredBot, "modelHint">): { provider: string; id: string } | undefined {
  const hint = (bot.modelHint ?? "").trim();
  const match = hint.match(/^([A-Za-z0-9._-]+)\/([A-Za-z0-9._:-]+)$/);
  if (!match) return undefined;
  return { provider: match[1], id: match[2] };
}

// ── Identity, selection, dedupe ──────────────────────────────────────────────

export function botImportKey(source: string, sourceId: string): string {
  return `${source}:${sourceId}`;
}

/** Whether a discovered bot is already one of the person's Super Agents. */
export function isBotImported(bot: Pick<DiscoveredBot, "key" | "source" | "sourceId">, origins: readonly PersonaImportOrigin[]): boolean {
  return origins.some((origin) => origin.source === bot.source && origin.sourceId === bot.sourceId);
}

/** The bots not imported yet, in discovery order. */
export function unimportedBotsFrom(bots: readonly DiscoveredBot[], origins: readonly PersonaImportOrigin[]): DiscoveredBot[] {
  const taken = new Set(origins.map((origin) => botImportKey(origin.source, origin.sourceId)));
  return bots.filter((bot) => !taken.has(bot.key));
}

/**
 * What arrives ticked: up to five were found, all of them; more than five and
 * only the three richest lead, so a first run never floods the sidebar.
 */
export function defaultBotSelection(bots: readonly DiscoveredBot[]): string[] {
  const keys = bots.map((bot) => bot.key);
  return keys.length <= 5 ? keys : keys.slice(0, 3);
}

export interface BotPlanOptions {
  availableAgentIds: readonly string[];
  /** The person's Step-2 engine choice, used when a source's hint is not on this machine. */
  fallbackAgentId: string;
  coat?: string;
}

/** The whole import, decided in one place: documents, engine, model and coat. */
export function planBotImport(bot: DiscoveredBot, options: BotPlanOptions): BotImportPlan {
  const name = (bot.name || "").replace(/\s+/g, " ").trim() || prettifyBotName(bot.sourceId) || "Super Agent";
  const description = (bot.description ?? "").replace(/\s+/g, " ").trim() || firstSentence(bot.rawSoul) || "";
  const agentId = mapEngineHint(bot, options.availableAgentIds, options.fallbackAgentId);
  const model = mapModelHint(bot);
  const thinkingHint = mapThinkingHint(bot.thinkingHint);
  return {
    source: bot.source,
    sourceId: bot.sourceId,
    ...(bot.sourceDisplayPath ? { sourceDisplayPath: bot.sourceDisplayPath } : {}),
    name,
    ...(description ? { description } : {}),
    personaBody: botPersonaDocument(bot),
    ...(botMemoryDocument(bot) ? { memoryBody: botMemoryDocument(bot) } : {}),
    ...(bot.avatarPath ? { avatarPath: bot.avatarPath } : {}),
    ...(options.coat ? { coat: options.coat } : {}),
    agentId,
    ...(model ? { model } : {}),
    ...(thinkingHint ? { thinkingHint } : {}),
  };
}

/** A thinking level a source named, mapped onto pipi's own ladder; unknown values say nothing. */
function mapThinkingHint(hint?: string): string | undefined {
  const value = (hint ?? "").trim().toLowerCase();
  if (!value) return undefined;
  if (value === "on" || value === "true" || value === "enabled") return "medium";
  if (value === "off" || value === "false" || value === "disabled") return "off";
  const known = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"];
  if (known.includes(value)) return value;
  if (value === "extra-high" || value === "extra_high") return "xhigh";
  return undefined;
}

function prettifyBotName(raw: string): string {
  return String(raw ?? "")
    .replace(/^(?:profile|agent)[:.]/, "")
    .replace(/[._-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

function firstSentence(text?: string): string | undefined {
  const flat = String(text ?? "")
    .replace(/^#.*$/gm, "")
    .replace(/[*_`>#]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!flat) return undefined;
  const end = flat.search(/[.!?。！？](\s|$)/);
  const sentence = end > 0 ? flat.slice(0, end + 1) : flat;
  return sentence.length > 120 ? `${sentence.slice(0, 119).trimEnd()}…` : sentence;
}
