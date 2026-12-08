// Aggregates token usage and cost across EVERY saved session on this machine —
// Pi sessions under `<agent-dir>/sessions/--<cwd>--/` and external agent sessions
// under `<agent-dir>/pipi-external-sessions/<slug-hash>/` — as JSON on stdout:
//
//   node sidecar/usage-stats.mjs -> UsageStats
//
// Two-tier cost accounting:
//   - `reportedCost`: exact USD reported by the engine (`!unpriced` / `cost > 0`)
//   - `estimatedCost`: public API-equivalent reference cost from `pricing.mjs`
//     for unpriced turns whose model is recognized (`cost = reportedCost + estimatedCost`)
//   - `unpriced`: tokens with neither reported cost nor known reference price
//   - `cacheSavings`: USD saved vs. uncached input rate when model pricing is known
//
// Exposes backward-compatible top-level `{ totals, agents, models, daily }` (all-time)
// alongside `ranges: { today, d7, d30, all }` so timeframe filters stay instantaneous.
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { agentDirPath, externalSessionsBase, legacyExternalSessionsBase } from "./env-paths.mjs";
import { lookupModelPrice } from "./pricing.mjs";
import { closeScanWorkerPool, indexEntries, loadIndex, mapLimit, saveIndex } from "./session-index.mjs";

const ZERO = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 });
const LIST_CONCURRENCY = 24;

function addTokens(tokens, add) {
  if (!add) return;
  tokens.input += Number(add.input) || 0;
  tokens.output += Number(add.output) || 0;
  tokens.cacheRead += Number(add.cacheRead) || 0;
  tokens.cacheWrite += Number(add.cacheWrite) || 0;
  tokens.total += Number(add.total) || 0;
}

export function localDayKey(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function priceModels(modelsObj, fallbackUnpriced) {
  let estimatedCost = 0;
  let unpriced = 0;
  let cacheSavings = 0;
  let accountedUnpriced = 0;
  const pricedParts = [];
  for (const [key, part] of Object.entries(modelsObj ?? {})) {
    const tokens = part.tokens ?? ZERO();
    const ut = part.unpricedTokens ?? ZERO();
    const reportedCost = Number(part.cost) || 0;
    const rawUnpriced = Number(part.unpriced) || Number(ut.total) || 0;
    const price = lookupModelPrice(part.model);
    let partEstimated = 0;
    let partUnpriced = 0;
    let partSavings = 0;
    if (price) {
      if (ut.total > 0) {
        partEstimated =
          (ut.input * price.input + ut.output * price.output + ut.cacheRead * price.cacheRead + ut.cacheWrite * price.cacheWrite) /
          1e6;
      }
      partSavings = (tokens.cacheRead * Math.max(0, price.input - price.cacheRead)) / 1e6;
    } else {
      partUnpriced = rawUnpriced;
    }
    accountedUnpriced += rawUnpriced;
    estimatedCost += partEstimated;
    unpriced += partUnpriced;
    cacheSavings += partSavings;
    pricedParts.push({
      key,
      provider: part.provider || "",
      model: part.model || "",
      tokens,
      reportedCost,
      estimatedCost: partEstimated,
      cost: reportedCost + partEstimated,
      unpriced: partUnpriced,
      cacheSavings: partSavings,
      messages: Number(part.messages) || 0,
    });
  }
  unpriced += Math.max(0, (Number(fallbackUnpriced) || 0) - accountedUnpriced);
  return { estimatedCost, unpriced, cacheSavings, pricedParts };
}

function blankSlice() {
  return {
    total: {
      tokens: ZERO(),
      reportedCost: 0,
      estimatedCost: 0,
      cost: 0,
      unpriced: 0,
      cacheSavings: 0,
      userMessages: 0,
      assistantMessages: 0,
      toolCalls: 0,
    },
    agents: new Map(),
    models: new Map(),
    daily: new Map(),
    sessions: 0,
  };
}

function blankAgentBucket() {
  return {
    tokens: ZERO(),
    reportedCost: 0,
    estimatedCost: 0,
    cost: 0,
    unpriced: 0,
    cacheSavings: 0,
    messages: 0,
    sessions: 0,
  };
}

function foldModelsIntoSlice(into, pricedParts) {
  for (const part of pricedParts) {
    const bucket = into.models.get(part.key) ?? {
      provider: part.provider,
      model: part.model,
      tokens: ZERO(),
      reportedCost: 0,
      estimatedCost: 0,
      cost: 0,
      unpriced: 0,
      cacheSavings: 0,
      messages: 0,
    };
    into.models.set(part.key, bucket);
    addTokens(bucket.tokens, part.tokens);
    bucket.reportedCost += part.reportedCost;
    bucket.estimatedCost += part.estimatedCost;
    bucket.cost += part.cost;
    bucket.unpriced += part.unpriced;
    bucket.cacheSavings += part.cacheSavings;
    bucket.messages += part.messages;
  }
}

function foldDaySummary(into, day, tokens, reportedCost, estimatedCost) {
  const cost = reportedCost + estimatedCost;
  if (!tokens && !cost) return;
  const bucket = into.daily.get(day) ?? { day, tokens: 0, reportedCost: 0, estimatedCost: 0, cost: 0 };
  into.daily.set(day, bucket);
  bucket.tokens += tokens;
  bucket.reportedCost += reportedCost;
  bucket.estimatedCost += estimatedCost;
  bucket.cost += cost;
}

function applyAllTime(entry, into) {
  const owner = entry.agent ?? "external";
  const agent = into.agents.get(owner) ?? blankAgentBucket();
  into.agents.set(owner, agent);
  into.total.userMessages += entry.user;
  into.total.assistantMessages += entry.assistant;
  into.total.toolCalls += entry.toolCalls;
  agent.messages += entry.user + entry.assistant;
  addTokens(into.total.tokens, entry.tokens);
  addTokens(agent.tokens, entry.tokens);

  const pricing = priceModels(entry.models, entry.unpriced);
  const reportedCost = Number(entry.cost) || 0;
  const estimatedCost = pricing.estimatedCost;
  const cost = reportedCost + estimatedCost;

  into.total.reportedCost += reportedCost;
  into.total.estimatedCost += estimatedCost;
  into.total.cost += cost;
  into.total.unpriced += pricing.unpriced;
  into.total.cacheSavings += pricing.cacheSavings;

  agent.reportedCost += reportedCost;
  agent.estimatedCost += estimatedCost;
  agent.cost += cost;
  agent.unpriced += pricing.unpriced;
  agent.cacheSavings += pricing.cacheSavings;

  foldModelsIntoSlice(into, pricing.pricedParts);

  for (const [day, d] of Object.entries(entry.daily ?? {})) {
    const dayPricing = priceModels(d.models, d.unpriced);
    foldDaySummary(into, day, Number(d.tokens) || 0, Number(d.cost) || 0, dayPricing.estimatedCost);
  }
  if (!entry.counted) {
    if (!agent.sessions) into.agents.delete(owner);
    return;
  }
  agent.sessions++;
  into.sessions++;
}

function applyWindow(entry, into, matchDay) {
  const days = Object.entries(entry.daily ?? {}).filter(([day]) => matchDay(day));
  if (!days.length) return;
  const owner = entry.agent ?? "external";
  const agent = into.agents.get(owner) ?? blankAgentBucket();
  into.agents.set(owner, agent);

  let hadActivity = false;
  for (const [day, d] of days) {
    const dayTokens = d.tokenTotals ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: Number(d.tokens) || 0 };
    const dayUser = Number(d.user) || 0;
    const dayAssistant = Number(d.assistant) || 0;
    const dayTools = Number(d.toolCalls) || 0;
    const dayPricing = priceModels(d.models, d.unpriced);
    const dayReported = Number(d.cost) || 0;
    const dayEstimated = dayPricing.estimatedCost;
    const dayCost = dayReported + dayEstimated;

    if (dayTokens.total > 0 || dayCost > 0 || dayUser > 0 || dayAssistant > 0) hadActivity = true;

    into.total.userMessages += dayUser;
    into.total.assistantMessages += dayAssistant;
    into.total.toolCalls += dayTools;
    agent.messages += dayUser + dayAssistant;

    addTokens(into.total.tokens, dayTokens);
    addTokens(agent.tokens, dayTokens);

    into.total.reportedCost += dayReported;
    into.total.estimatedCost += dayEstimated;
    into.total.cost += dayCost;
    into.total.unpriced += dayPricing.unpriced;
    into.total.cacheSavings += dayPricing.cacheSavings;

    agent.reportedCost += dayReported;
    agent.estimatedCost += dayEstimated;
    agent.cost += dayCost;
    agent.unpriced += dayPricing.unpriced;
    agent.cacheSavings += dayPricing.cacheSavings;

    foldModelsIntoSlice(into, dayPricing.pricedParts);
    foldDaySummary(into, day, Number(d.tokens) || 0, dayReported, dayEstimated);
  }

  if (!entry.counted || !hadActivity) {
    if (!agent.sessions) into.agents.delete(owner);
    return;
  }
  agent.sessions++;
  into.sessions++;
}

const sortByTokens = (a, b) => b.tokens.total - a.tokens.total || b.cost - a.cost || (b.sessions ?? b.messages ?? 0) - (a.sessions ?? a.messages ?? 0);

function finalizeSlice(into) {
  return {
    totals: {
      ...into.total.tokens,
      reportedCost: into.total.reportedCost,
      estimatedCost: into.total.estimatedCost,
      cost: into.total.cost,
      unpriced: into.total.unpriced,
      cacheSavings: into.total.cacheSavings,
      userMessages: into.total.userMessages,
      assistantMessages: into.total.assistantMessages,
      toolCalls: into.total.toolCalls,
      sessions: into.sessions,
    },
    agents: [...into.agents.entries()]
      .map(([agentId, a]) => ({
        agentId,
        sessions: a.sessions,
        messages: a.messages,
        tokens: a.tokens,
        reportedCost: a.reportedCost,
        estimatedCost: a.estimatedCost,
        cost: a.cost,
        unpriced: a.unpriced,
        cacheSavings: a.cacheSavings,
      }))
      .sort(sortByTokens),
    models: [...into.models.values()].sort(sortByTokens),
    daily: [...into.daily.values()].sort((a, b) => a.day.localeCompare(b.day)),
  };
}

/**
 * Deduplicates scanned session entries by `(kind, id)` so the same session
 * mirrored in legacy and new external-session directories is never counted twice.
 */
export function dedupeEntries(entries) {
  const byKey = new Map();
  const out = [];
  for (const entry of entries) {
    if (!entry || entry.kind === "other") continue;
    const key = entry.id ? `${entry.kind}:${entry.id}` : undefined;
    if (!key) {
      out.push(entry);
      continue;
    }
    const existingIdx = byKey.get(key);
    if (existingIdx === undefined) {
      byKey.set(key, out.length);
      out.push(entry);
      continue;
    }
    const prev = out[existingIdx];
    const candTokens = Number(entry.tokens?.total) || 0;
    const prevTokens = Number(prev.tokens?.total) || 0;
    const candMod = Number(entry.modified) || 0;
    const prevMod = Number(prev.modified) || 0;
    if (candTokens > prevTokens || (candTokens === prevTokens && candMod > prevMod)) {
      out[existingIdx] = entry;
    }
  }
  return out;
}

/**
 * Builds the full `UsageStats` payload from scanned session entries.
 */
export function aggregateUsageEntries(entries, now = Date.now()) {
  const unique = dedupeEntries(entries);
  const todayKey = localDayKey(now);
  const d7Cutoff = localDayKey(now - 6 * 86_400_000);
  const d30Cutoff = localDayKey(now - 29 * 86_400_000);

  const slices = {
    today: blankSlice(),
    d7: blankSlice(),
    d30: blankSlice(),
    all: blankSlice(),
  };

  for (const entry of unique) {
    applyAllTime(entry, slices.all);
    applyWindow(entry, slices.today, (day) => day === todayKey);
    applyWindow(entry, slices.d7, (day) => day >= d7Cutoff);
    applyWindow(entry, slices.d30, (day) => day >= d30Cutoff);
  }

  const all = finalizeSlice(slices.all);
  const today = finalizeSlice(slices.today);
  const d7 = finalizeSlice(slices.d7);
  const d30 = finalizeSlice(slices.d30);

  return {
    scannedAt: now,
    ...all,
    ranges: { today, d7, d30, all },
  };
}

async function collectSessionFiles() {
  const seen = new Set();
  const bases = [
    ...new Set([
      process.env.PI_CODING_AGENT_SESSION_DIR || path.join(agentDirPath(), "sessions"),
      externalSessionsBase(),
      legacyExternalSessionsBase(),
    ]),
  ];
  const files = [];
  for (const base of bases) {
    let entries;
    try {
      entries = await fsp.readdir(base, { withFileTypes: true });
    } catch {
      continue;
    }
    const ordered = [];
    const dirs = [];
    for (const entry of entries) {
      const full = path.join(base, entry.name);
      if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        ordered.push({ file: full });
        continue;
      }
      if (!entry.isDirectory()) continue;
      ordered.push({ dir: full });
      dirs.push(full);
    }
    const listings = await mapLimit(dirs, LIST_CONCURRENCY, (dir) =>
      fsp.readdir(dir).then(
        (list) => ({ dir, list }),
        () => ({ dir, list: [] }),
      ),
    );
    const byDir = new Map(listings.map((entry) => [entry.dir, entry.list]));
    for (const item of ordered) {
      if (item.file !== undefined) {
        if (!seen.has(item.file)) files.push((seen.add(item.file), item.file));
        continue;
      }
      for (const file of byDir.get(item.dir) ?? []) {
        const candidate = path.join(item.dir, file);
        if (file.endsWith(".jsonl") && !seen.has(candidate)) files.push((seen.add(candidate), candidate));
      }
    }
  }
  return files;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const index = await loadIndex();
  try {
    const files = await collectSessionFiles();
    const entries = await indexEntries(index, files);
    await saveIndex(index);
    process.stdout.write(JSON.stringify(aggregateUsageEntries(entries)));
  } finally {
    await closeScanWorkerPool();
  }
}
