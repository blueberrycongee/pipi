import { computed, signal } from "nsh";
import {
  botImportKey,
  defaultBotSelection,
  planBotImport,
  unimportedBotsFrom,
  type BotImportPlan,
  type DiscoveredBot,
} from "../lib/bot-import";
import { tf } from "../lib/i18n";
import type { CoatId } from "../mascot/geometry";
import { unusedPersonaCoat, type PersonaCoatSource } from "../lib/persona-coat";
import type { ThinkingLevel } from "../pi/protocol";
import { availableAgents, importPersonalAgent, personalAgents, toast } from "./app";
import { backend } from "./backend";
import { pipCoat, preferredAgentId } from "./prefs";

/**
 * The bots this machine already had, and the ones the person has brought over.
 *
 * Discovery is warm-lazy, never at boot: onboarding starts it while the person
 * reads Step 0, and the import panel refreshes it when it opens. Nothing here
 * blocks a screen — a scan that fails reads exactly like a machine with no
 * external bots, which is the quiet zero-noise outcome the guide wants.
 */
const bots = signal<DiscoveredBot[]>([]);
const scanning = signal(false);
const scanned = signal(false);
let inflight: Promise<DiscoveredBot[]> | undefined;
let warmed = false;

/** Every discovered bot, in discovery order (richer sources first). */
export const discoveredBots = () => bots();

/** Whether a scan is running right now (the import panel's one quiet shimmer). */
export const botsScanning = () => scanning();

/** Whether a scan ever finished: the import panel's empty state waits for this. */
export const botsScanned = () => scanned();

/** Reads the machine's own bots. Concurrent callers share one scan; `refresh` reads the disk again. */
export async function discoverBots(options: { refresh?: boolean } = {}): Promise<DiscoveredBot[]> {
  if (!options.refresh) {
    if (scanned()) return bots();
    if (inflight) return inflight;
  }
  const probe = backend().discoverBots;
  if (!probe) {
    scanned.set(true);
    return bots();
  }
  scanning.set(true);
  const run = (async () => {
    try {
      const found = await probe({ refresh: options.refresh === true });
      bots.set(Array.isArray(found) ? found : []);
    } catch {
      bots.set([]);
    } finally {
      scanning.set(false);
      scanned.set(true);
    }
    return bots();
  })();
  inflight = run;
  try {
    return await run;
  } finally {
    if (inflight === run) inflight = undefined;
  }
}

/** Starts the one background scan onboarding needs; later calls answer from what it found. */
export function warmDiscoveredBots(): Promise<DiscoveredBot[]> {
  if (warmed) return Promise.resolve(bots());
  warmed = true;
  return discoverBots();
}

/** The bots the person's Super Agents were imported from: the server-side `importedFrom` records. */
export const importedOrigins = computed(() => personalAgents().flatMap((persona) => (persona.importedFrom ? [persona.importedFrom] : [])));

/** The keys (`${source}:${sourceId}`) already imported, so no bot becomes two Super Agents. */
export const importedBotIds = computed(() => new Set(importedOrigins().map((origin) => botImportKey(origin.source, origin.sourceId))));

/** The bots still worth offering: what neither the guide nor the import panel has brought over. */
export const unimportedBots = computed(() => unimportedBotsFrom(bots(), importedOrigins()));

/** What arrives ticked in a fresh list. */
export function defaultSelectionFor(list: readonly DiscoveredBot[]): string[] {
  return defaultBotSelection(list);
}

/** The import this machine would make of one bot — documents, engine, model and coat in one place. */
export function planForBot(bot: DiscoveredBot, options: { coat?: string } = {}): BotImportPlan {
  return planBotImport(bot, {
    availableAgentIds: availableAgents()
      .filter((agent) => agent.available)
      .map((agent) => agent.id),
    fallbackAgentId: preferredAgentId(),
    ...(options.coat ? { coat: options.coat } : {}),
  });
}

export interface BotImportOutcome {
  imported: DiscoveredBot[];
  failed: Array<{ bot: DiscoveredBot; error: string }>;
}

/** A toast is one line and never past 120 characters: the daemon's reason is cut, not wrapped. */
function shortReason(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 64 ? `${flat.slice(0, 63).trimEnd()}…` : flat;
}

/**
 * Imports the chosen bots one by one, in the order shown. Each is its own
 * daemon write: one failure is one quiet toast and never rolls back the ones
 * that landed, and a bot already imported is skipped rather than duplicated.
 */
export async function importDiscoveredBots(list: readonly DiscoveredBot[]): Promise<BotImportOutcome> {
  const imported: DiscoveredBot[] = [];
  const failed: Array<{ bot: DiscoveredBot; error: string }> = [];
  const taken = importedBotIds();
  // Coats are handed out in this batch's own order, so three new Super Agents
  // never arrive wearing the same one.
  const coats: PersonaCoatSource[] = personalAgents();
  for (const bot of list) {
    if (taken.has(bot.key)) continue;
    const availableAgentIds = availableAgents()
      .filter((agent) => agent.available)
      .map((agent) => agent.id);
    const coat = bot.avatarPath ? undefined : unusedPersonaCoat(coats, pipCoat(), bot.key);
    if (coat) coats.push({ personaId: bot.key, coat });
    const plan = planBotImport(bot, { availableAgentIds, fallbackAgentId: preferredAgentId(), ...(coat ? { coat } : {}) });
    try {
      await importPersonalAgent({
        source: plan.source,
        sourceId: plan.sourceId,
        ...(plan.sourceDisplayPath ? { sourceDisplayPath: plan.sourceDisplayPath } : {}),
        name: plan.name,
        ...(plan.description ? { description: plan.description } : {}),
        personaBody: plan.personaBody,
        ...(plan.memoryBody ? { memoryBody: plan.memoryBody } : {}),
        ...(plan.avatarPath ? { avatarPath: plan.avatarPath } : {}),
        ...(plan.coat ? { coat: plan.coat } : {}),
        agentId: plan.agentId,
        ...(plan.model ? { model: plan.model } : {}),
        ...(plan.thinkingHint ? { thinkingLevel: plan.thinkingHint as ThinkingLevel } : {}),
      });
      imported.push(bot);
      taken.add(bot.key);
    } catch (error) {
      const reason = shortReason(error);
      failed.push({ bot, error: reason });
      toast("warning", tf("“{name}” could not be imported. {reason}", "「{name}」导入失败。{reason}", { name: bot.name, reason }));
    }
  }
  return { imported, failed };
}

/**
 * A distinct coat for every bot in a list that has no image of its own: the
 * cards read as individuals before anyone reads a name, and the same coats
 * are what the imports will wear.
 */
export function coatsForBots(list: readonly DiscoveredBot[]): Map<string, CoatId> {
  const used: PersonaCoatSource[] = personalAgents();
  const coats = new Map<string, CoatId>();
  for (const bot of list) {
    if (bot.avatarPath) continue;
    const coat = unusedPersonaCoat(used, pipCoat(), bot.key);
    if (!coat) continue;
    used.push({ personaId: bot.key, coat });
    coats.set(bot.key, coat);
  }
  return coats;
}
