import type { RuntimeMode } from "../agents/types";

/** What the daemon's trigger engine (`sidecar/triggers.mjs`) says over the control channel. */

export type TriggerSourceType = "http" | "fs" | "webhook" | "topic" | "command" | "schedule" | "session";

export type HttpExtract = "text" | "json" | "rss" | "regex";
export type HttpCondition = "changed" | "new-items" | "contains" | "regex" | "lt" | "lte" | "gt" | "gte" | "eq";
export type CommandMode = "on-change" | "on-non-empty" | "on-exit-nonzero";
export type SessionEventKind = "idle" | "failed" | "blocked";

export type TriggerSource =
  | {
      type: "http";
      url: string;
      method?: string;
      headers?: Record<string, string>;
      body?: string;
      intervalSeconds?: number;
      extract?: HttpExtract;
      jsonPath?: string;
      pattern?: string;
      condition?: HttpCondition;
      value?: string | number;
      fireOnFirstMatch?: boolean;
    }
  | { type: "fs"; path: string; recursive?: boolean; glob?: string[]; extensions?: string[]; events?: Array<"add" | "change">; settleMs?: number; attachFiles?: boolean }
  | { type: "webhook"; secret?: string; secretHint?: string; rotateSecret?: boolean }
  | { type: "topic"; topic: string }
  | { type: "command"; command: string; cwd?: string; intervalSeconds?: number; mode?: CommandMode; includeStderr?: boolean; allowNonZero?: boolean }
  | { type: "schedule"; cron?: string; everyMinutes?: number; at?: string }
  | { type: "session"; events?: SessionEventKind[]; agentId?: string; cwd?: string; personaId?: string; parentId?: string };

export type TriggerTarget =
  | { type: "persona"; personaId?: string; agent?: string; runtimeMode?: RuntimeMode }
  | { type: "session"; sessionId: string }
  | { type: "spawn"; agent: string; cwd: string; title?: string; worktree?: boolean; model?: string; thinking?: string; runtimeMode?: RuntimeMode };

export interface TriggerFilter {
  contains?: string[];
  regex?: string;
  jsonEquals?: Record<string, unknown>;
  path?: string[];
}

export interface TriggerGuard {
  dedupWindowMs: number;
  debounceMs: number;
  cooldownMs: number;
  maxPerHour: number;
}

export type TriggerOutcome = "fired" | "filtered" | "deduped" | "rate_limited" | "paused" | "error" | "skipped_busy" | "skipped_missed" | "expired";

/** One line of the daemon's event ledger: what came in and what the guards made of it. */
export interface TriggerEvent {
  id: string;
  triggerId: string;
  triggerName: string;
  source: TriggerSourceType;
  topic?: string;
  at: number;
  outcome: TriggerOutcome;
  reason?: string;
  summary?: string;
  targetSessionId?: string;
  count?: number;
  missed?: boolean;
  test?: boolean;
  /** The agent answered `<pipi-noop/>`: delivered, and nothing in it for the person. */
  noop?: boolean;
}

/** A trigger as the daemon lists it. */
export interface Trigger {
  id: string;
  name: string;
  enabled: boolean;
  source: TriggerSource;
  filter?: TriggerFilter;
  guard: TriggerGuard;
  target: TriggerTarget;
  prompt: string;
  once?: boolean;
  missedPolicy?: "skip" | "fire-once";
  skipIfBusy?: boolean;
  backoffUntil?: number;
  expiredAt?: number;
  createdAt: number;
  updatedAt: number;
  createdBy: string;
  ceiling: RuntimeMode;
  /** Where a webhook trigger is reached; `ephemeral` when the address changes with the daemon. */
  webhook?: { url: string; ephemeral?: boolean };
  /** What a polling watch (`http`, `command`) last saw. */
  watch?: { checkedAt?: number; value?: string; matched?: boolean };
  completedAt?: number;
  lastFiredAt?: number;
  fireCount: number;
  lastEvent?: { at: number; outcome: TriggerOutcome; reason?: string; summary?: string; targetSessionId?: string; noop?: boolean };
  sourceError?: string;
  disabledReason?: string;
  nextAt?: number;
}

export interface TriggersSnapshot {
  pausedAll: boolean;
  webhookPort?: number;
  /** The fixed port could not be bound; webhooks stay on the daemon's own port meanwhile. */
  webhookPortError?: string;
  triggers: Trigger[];
  events: TriggerEvent[];
}

/** What a person or an agent hands the daemon to make a trigger; a patch names only what changes. */
export interface TriggerInput {
  name?: string;
  enabled?: boolean;
  source?: TriggerSource;
  filter?: TriggerFilter | null;
  guard?: Partial<TriggerGuard>;
  target?: TriggerTarget;
  prompt?: string;
  once?: boolean;
  missedPolicy?: "skip" | "fire-once";
  skipIfBusy?: boolean;
  /** Explicitly discard the stored baseline and rebuild it on the next read. */
  resetState?: boolean;
}

export type TriggerTestMode = "baseline" | "dry-run" | "fire";

/** `test_trigger`'s answer: a probe's reading, a dry run's verdict, or a real fire's outcome. */
export interface TriggerTestResult {
  mode?: "baseline";
  ok?: boolean;
  error?: string;
  currentValue?: string;
  items?: number;
  latest?: string[];
  conditionMet?: boolean;
  pendingChange?: string;
  matchingFilesNow?: number;
  exitCode?: number;
  stderr?: string;
  warning?: string;
  hint?: string;
  schedule?: string;
  missedPolicy?: "skip" | "fire-once";
  skipIfBusy?: boolean;
  nextAt?: string;
  nextAtMs?: number;
  dryRun?: boolean;
  wouldFire?: boolean;
  envelope?: string;
  eventId?: string;
  outcome?: TriggerOutcome | "pending";
  reason?: string;
  sessionId?: string;
  filterNote?: string;
}
