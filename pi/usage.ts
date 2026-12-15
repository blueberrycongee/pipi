import { runHelper } from "./sidecar";

export interface TokenTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
}

export interface UsageAgentRow {
  agentId: string;
  sessions: number;
  messages: number;
  tokens: TokenTotals;
  reportedCost: number;
  estimatedCost: number;
  cost: number;
  /** Tokens with neither engine-reported cost nor a known public reference price. */
  unpriced: number;
  cacheSavings: number;
}

/** Why a model row is priced or not (`sidecar/pricing.mjs` `resolveModelPrice`). */
export type PriceStatus = "priced" | "routing" | "composite" | "no-public-price" | "local" | "free" | "unmatched";

export interface UsageModelRow {
  provider: string;
  model: string;
  messages: number;
  tokens: TokenTotals;
  reportedCost: number;
  estimatedCost: number;
  cost: number;
  unpriced: number;
  cacheSavings: number;
  /** Price resolution for this model; `key` names the snapshot entry it was priced as. */
  pricing?: { status: PriceStatus; key?: string; via?: "exact" | "alias" | "variant" };
}

export interface UsageDay {
  day: string;
  tokens: number;
  reportedCost: number;
  estimatedCost: number;
  cost: number;
  sessions?: number;
}

export interface UsageHour {
  hour: number;
  sessions: number;
  tokens: number;
  reportedCost: number;
  estimatedCost: number;
  cost: number;
}

export type UsageTotals = TokenTotals & {
  reportedCost: number;
  estimatedCost: number;
  cost: number;
  unpriced: number;
  cacheSavings: number;
  sessions: number;
  userMessages: number;
  assistantMessages: number;
  toolCalls: number;
};

export interface UsageSlice {
  totals: UsageTotals;
  agents: UsageAgentRow[];
  models: UsageModelRow[];
  daily: UsageDay[];
  hourly?: UsageHour[];
}

export interface UsageRhythm {
  nowHour: number;
  weekStart: string;
  weekSessions: number;
  monthStart: string;
  monthSessions: number;
}

export type UsageTimeframe = "today" | "d7" | "d30" | "all";

/**
 * Token use and two-tier cost accumulated across every saved session (`sidecar/usage-stats.mjs`):
 * `reportedCost` from engine-reported USD + `estimatedCost` from public API reference pricing,
 * with unrecognized/free models transparently remaining in `unpriced`.
 */
export interface UsageStats extends UsageSlice {
  scannedAt: number;
  /** ISO date of the built-in public price snapshot behind `estimatedCost`. */
  pricingSnapshot?: string;
  ranges: Record<UsageTimeframe, UsageSlice>;
  rhythm?: UsageRhythm;
}

const EMPTY_SLICE: UsageSlice = {
  totals: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: 0,
    reportedCost: 0,
    estimatedCost: 0,
    cost: 0,
    unpriced: 0,
    cacheSavings: 0,
    sessions: 0,
    userMessages: 0,
    assistantMessages: 0,
    toolCalls: 0,
  },
  agents: [],
  models: [],
  daily: [],
};

export const EMPTY_USAGE: UsageStats = {
  scannedAt: 0,
  ...EMPTY_SLICE,
  ranges: {
    today: EMPTY_SLICE,
    d7: EMPTY_SLICE,
    d30: EMPTY_SLICE,
    all: EMPTY_SLICE,
  },
};

/** Scans all saved session files on disk; a fresh figure every call. */
export async function usageStats(): Promise<UsageStats> {
  const out = await runHelper("usage-stats.mjs", []);
  const parsed: unknown = JSON.parse(out || "null");
  return parsed && typeof parsed === "object" ? (parsed as UsageStats) : EMPTY_USAGE;
}
