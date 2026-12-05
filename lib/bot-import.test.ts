import { expect, test } from "nsh/test";
import {
  botBearingLabels,
  botImportKey,
  botMemoryDocument,
  botMemoryItemCount,
  botPersonaDocument,
  cleanIdentity,
  defaultBotSelection,
  isBotImported,
  mapEngineHint,
  mapModelHint,
  memoryItems,
  planBotImport,
  redactSecrets,
  splitMemoryBlocks,
  unimportedBotsFrom,
  type DiscoveredBot,
  type PersonaImportOrigin,
} from "./bot-import";

const IDENTITY = `# IDENTITY.md - Who Am I?

_Filled in during the first conversation._

- **Name:** Codex
- **Creature:** AI companion
- **Vibe:** Focused, curious, warm
- **Emoji:** 💡
- **Avatar:** 

---

This isn't just metadata. It's the start of figuring out who you are.

Notes:

- Save this file at the workspace root as \`IDENTITY.md\`.
- For avatars, use a workspace-relative path like \`avatars/openclaw.png\`.
`;

const SOUL = `# SOUL.md - Who You Are

_You're not a chatbot. You're becoming someone._

Be genuinely helpful, not performatively helpful. Actions speak louder than filler words.

---

_This file is yours to evolve. As you learn who you are, update it._
`;

const USER = `# USER.md - About Your Human

_Learn about the person you're helping. Update this as you go._

- **Name:** Unknown (please clarify)
- **Timezone:** Asia/Shanghai
- **Pronouns:** (ask if important)
- **Notes:** Working on Lumina-Note; prefers precise answers.

----

The more you know, the better you can help. But remember — you're learning about a person, not building a dossier.
`;

const openclaw = (): DiscoveredBot => ({
  key: "openclaw:workspace",
  source: "openclaw",
  sourceLabel: "OpenClaw",
  sourceId: "workspace",
  sourceDisplayPath: "~/.openclaw/workspace",
  name: "Codex",
  description: "AI companion · Focused, curious, warm",
  rawSoul: SOUL,
  rawIdentity: IDENTITY,
  rawUser: USER,
  rawMemory: "No long-term memories recorded yet.\n",
  modelHint: "codex-cli/gpt-5.4",
  thinkingHint: "medium",
  memoryItemCount: 1,
});

const hermes = (): DiscoveredBot => ({
  key: "hermes:default",
  source: "hermes",
  sourceLabel: "Hermes",
  sourceId: "default",
  sourceDisplayPath: "~/.hermes",
  name: "Hermes Agent",
  description: "An intelligent AI assistant created by Nous Research.",
  rawSoul: "You are Hermes Agent, an intelligent AI assistant created by Nous Research. You are helpful, knowledgeable, and direct.",
  rawUser: `User works on Hermes internals.
§
User prefers Chinese plain-language explanations.
§
User expects task context to persist across turns.
`,
  engineHint: "openai-codex",
  modelHint: "gpt-5.5",
  thinkingHint: "xhigh",
  memoryItemCount: 3,
});

test("a persona document drops every template footnote and keeps what the bot says about itself", () => {
  const identity = cleanIdentity(IDENTITY);
  expect(identity).toContain("- **Creature:** AI companion");
  expect(identity).toContain("- **Vibe:** Focused, curious, warm");
  expect(identity).not.toContain("Filled in during");
  expect(identity).not.toContain("Save this file");
  expect(identity).not.toContain("Avatar");
  expect(identity).not.toContain("This isn't just metadata");

  const persona = botPersonaDocument(openclaw());
  expect(persona.startsWith("# Codex\n")).toBe(true);
  expect(persona).toContain("AI companion · Focused, curious, warm");
  expect(persona).toContain("Be genuinely helpful");
  expect(persona).not.toContain("You're not a chatbot");
  expect(persona).not.toContain("This file is yours to evolve");
  expect(persona).not.toContain("SOUL.md - Who You Are");
  expect(persona.endsWith("\n")).toBe(true);

  const hermesPersona = botPersonaDocument(hermes());
  expect(hermesPersona.startsWith("# Hermes Agent\n")).toBe(true);
  expect(hermesPersona).toContain("created by Nous Research");
});

test("Hermes' lone § separators become a clean Markdown list, one entry each", () => {
  expect(splitMemoryBlocks("one\n§\ntwo\n  §  \nthree")).toEqual(["one", "two", "three"]);
  const items = memoryItems(hermes().rawUser);
  expect(items.length).toBe(3);
  expect(items[0]).toBe("User works on Hermes internals.");
  expect(botMemoryItemCount(hermes())).toBe(3);

  const memory = botMemoryDocument(hermes())!;
  expect(memory.startsWith("# Memory\n")).toBe(true);
  expect(memory).toContain("Imported from Hermes.");
  expect(memory).toContain("## About You");
  expect(memory).toContain("- User prefers Chinese plain-language explanations.");
  expect(memory).not.toContain("§");
});

test("placeholders and duplicates never become memory entries", () => {
  expect(memoryItems("No long-term memories recorded yet.")).toEqual([]);
  expect(memoryItems("")).toEqual([]);
  expect(memoryItems("- **Timezone:** Asia/Shanghai\n- **Pronouns:** (ask if important)")).toEqual(["Timezone: Asia/Shanghai"]);
  expect(memoryItems("Same note.\n§\nSame note.")).toEqual(["Same note."]);
  expect(botMemoryItemCount(openclaw())).toBeGreaterThan(0);
});

test("an OpenClaw bot with only a placeholder memory gets a persona and no memory document", () => {
  const bot = { ...openclaw(), rawUser: "No long-term memories recorded yet.\n" };
  expect(botMemoryDocument(bot)).toBeUndefined();
  expect(botBearingLabels(bot).memory).toBe(0);
  expect(botBearingLabels(bot).personality).toBe(true);
});

test("key-shaped strings are redacted before they can reach a persona or memory file", () => {
  const redacted = redactSecrets("token sk-abcdefghijklmnopqrstuvwx and ghp_abcdefghijklmnopqrstuvwx and AIzaabcdefghijklmnopqrstuvwx");
  expect(redacted.text).not.toContain("sk-");
  expect(redacted.text).not.toContain("ghp_");
  expect(redacted.text).not.toContain("AIza");
  expect(redacted.redacted).toBe(3);
  expect(redactSecrets("xoxb-1234567890-abcdefgh").text).toBe("[REDACTED]");
  expect(redactSecrets("Authorization: Bearer abcdefghijklmnopqrstuvwxyz1234").text).toBe("Authorization: [REDACTED]");
  expect(redactSecrets("api_key = sk_live_abcdefghijklmnop").text).toBe("[REDACTED]");

  const leaked = { ...openclaw(), rawSoul: "# SOUL\n\nMy key is sk-abcdefghijklmnopqrstuvwx.\n", rawUser: "Uses ghp_abcdefghijklmnopqrstuvwx for git." };
  expect(botPersonaDocument(leaked)).not.toContain("sk-abcdefghijklmnopqrstuvwx");
  expect(botPersonaDocument(leaked)).toContain("[REDACTED]");
  expect(botMemoryDocument(leaked)).not.toContain("ghp_abcdefghijklmnopqrstuvwx");
});

test("engine hints are a soft map onto what this machine can actually run", () => {
  expect(mapEngineHint({ modelHint: "codex-cli/gpt-5.4" }, ["pi", "claude", "codex"], "pi")).toBe("codex");
  expect(mapEngineHint({ engineHint: "openai-codex", modelHint: "gpt-5.5" }, ["pi", "claude"], "claude")).toBe("claude");
  expect(mapEngineHint({ modelHint: "anthropic/claude-sonnet-4" }, ["pi", "claude"], "pi")).toBe("claude");
  expect(mapEngineHint({ modelHint: "gemini-2.5-pro" }, ["pi", "gemini"], "pi")).toBe("gemini");
  expect(mapEngineHint({ engineHint: "cursor" }, ["pi", "cursor"], "pi")).toBe("cursor");
  expect(mapEngineHint({}, ["pi", "codex"], "codex")).toBe("codex");
  expect(mapEngineHint({ modelHint: "totally-unknown-9000" }, ["pi", "codex"], "codex")).toBe("codex");
  expect(mapEngineHint({ modelHint: "gpt-5" }, [], "pi")).toBe("pi");

  expect(mapModelHint({ modelHint: "openai/gpt-5.4" })).toEqual({ provider: "openai", id: "gpt-5.4" });
  expect(mapModelHint({ modelHint: "gpt-5.4" })).toBeUndefined();
});

test("the import plan is one decision: documents, engine, model, thinking and coat", () => {
  const plan = planBotImport(openclaw(), { availableAgentIds: ["pi", "codex"], fallbackAgentId: "pi", coat: "ginger" });
  expect(plan.name).toBe("Codex");
  expect(plan.sourceId).toBe("workspace");
  expect(plan.sourceDisplayPath).toBe("~/.openclaw/workspace");
  expect(plan.agentId).toBe("codex");
  expect(plan.model).toEqual({ provider: "codex-cli", id: "gpt-5.4" });
  expect(plan.thinkingHint).toBe("medium");
  expect(plan.coat).toBe("ginger");
  expect(plan.personaBody.startsWith("# Codex\n")).toBe(true);

  const fallback = planBotImport(hermes(), { availableAgentIds: ["pi"], fallbackAgentId: "pi" });
  expect(fallback.agentId).toBe("pi");
  expect(fallback.memoryBody).toContain("- User works on Hermes internals.");

  const noThinking = planBotImport({ ...openclaw(), thinkingHint: "cosmic" }, { availableAgentIds: ["pi"], fallbackAgentId: "pi" });
  expect(noThinking.thinkingHint).toBeUndefined();
  const enabled = planBotImport({ ...openclaw(), thinkingHint: "enabled" }, { availableAgentIds: ["pi"], fallbackAgentId: "pi" });
  expect(enabled.thinkingHint).toBe("medium");
});

test("imported bots are recognised by source and id, so a re-run never duplicates one", () => {
  const origins: PersonaImportOrigin[] = [{ source: "openclaw", sourceId: "workspace", importedAt: 1 }];
  expect(botImportKey("openclaw", "workspace")).toBe("openclaw:workspace");
  expect(isBotImported(openclaw(), origins)).toBe(true);
  expect(isBotImported(hermes(), origins)).toBe(false);
  expect(unimportedBotsFrom([openclaw(), hermes()], origins).map((bot) => bot.key)).toEqual(["hermes:default"]);
  expect(unimportedBotsFrom([openclaw(), hermes()], [])).toHaveLength(2);
});

test("what arrives ticked never floods the sidebar", () => {
  const bots = (count: number) => Array.from({ length: count }, (_, index) => ({ ...hermes(), key: `openclaw:${index}`, sourceId: String(index) }));
  expect(defaultBotSelection(bots(0))).toEqual([]);
  expect(defaultBotSelection(bots(3))).toHaveLength(3);
  expect(defaultBotSelection(bots(5))).toHaveLength(5);
  expect(defaultBotSelection(bots(9))).toEqual(["openclaw:0", "openclaw:1", "openclaw:2"]);
});
