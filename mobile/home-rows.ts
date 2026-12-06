import { tf, tr } from "../lib/i18n";

/**
 * The home list is one row per Super Agent, never one per conversation: the
 * conversations a Super Agent started are aggregated onto it, so the reader
 * only sees "this one is working for me", "this one waits on me", "this one
 * has news". Pure so the ordering and the wording can be checked without a
 * computer behind them.
 */

export type AgentKind = "blocked" | "failed" | "working" | "unread" | "idle";

/** How strongly the row's one subtitle line is said. Never a colour by name. */
export type SubtitleEmphasis = "warning" | "destructive" | "working" | "subtle" | "muted";

export interface AgentRowSummary {
  key: string;
  title: string;
  personaId?: string;
  /** One of the other computers: its state is only what it reports. */
  remote: boolean;
  /** The computer that holds it is not reachable now. */
  offline: boolean;
  blocked: boolean;
  failed: boolean;
  working: boolean;
  /** Messages not read yet, on the Super Agent or on the sessions it started. */
  unread: number;
  /** Sessions it started that are still at work. */
  workingSubtasks: number;
  time: number;
  /** A quiet line the Super Agent was given when it was made. */
  preview?: string;
  hostName?: string;
}

/** What the row says it is: what waits on the reader outranks what merely runs. */
export function agentKind(row: AgentRowSummary): AgentKind {
  if (row.blocked) return "blocked";
  if (row.failed) return "failed";
  if (row.working) return "working";
  if (row.unread > 0) return "unread";
  return "idle";
}

const rank = (row: AgentRowSummary) => {
  const kind = agentKind(row);
  return kind === "blocked" ? 0 : kind === "unread" ? 1 : 2;
};

/**
 * What waits on the reader first, then what has news, then the most recently
 * active — and the default Pip first among equals that have no activity yet.
 */
export function orderAgents<T extends AgentRowSummary>(rows: readonly T[]): T[] {
  return [...rows].sort((a, b) => {
    const byRank = rank(a) - rank(b);
    if (byRank !== 0) return byRank;
    if (b.time !== a.time) return b.time - a.time;
    if (a.personaId === "default") return -1;
    if (b.personaId === "default") return 1;
    return 0;
  });
}

/** The single line under a Super Agent's name. */
export function agentSubtitle(row: AgentRowSummary, options: { multiHost?: boolean } = {}): { text: string; emphasis: SubtitleEmphasis } {
  const kind = agentKind(row);
  if (kind === "blocked") return { text: tr("Waiting for your confirmation", "等你确认"), emphasis: "warning" };
  if (kind === "failed") return { text: tr("Needs attention", "执行遇到问题"), emphasis: "destructive" };
  if (kind === "working") {
    return {
      text:
        row.workingSubtasks > 0
          ? tf("Working on {n} tasks…", "正在处理 {n} 项任务…", { n: row.workingSubtasks })
          : tr("Thinking…", "正在思考…"),
      emphasis: "working",
    };
  }
  if (row.offline) {
    const host = row.hostName || tr("The computer", "电脑");
    return { text: tf("{host} is offline", "{host} 当前离线", { host }), emphasis: "subtle" };
  }
  const preview = row.preview?.trim();
  const base = preview || tr("Ready for your next task", "随时可以分派任务");
  const place = options.multiHost && row.remote && row.hostName ? ` · ${row.hostName}` : "";
  return { text: `${base}${place}`, emphasis: "muted" };
}

/** Whether the row asks the reader for something (it carries a count or a mark). */
export function agentNeedsReader(row: AgentRowSummary): boolean {
  return row.blocked || row.failed || row.unread > 0;
}
