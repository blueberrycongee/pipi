export interface SessionLineageSegment {
  sessionId: string;
  file: string;
  agentId: string;
  agentName: string;
  toAgentId: string;
  toAgentName: string;
  switchedAt: number;
}

export const MAX_LINEAGE_SEGMENTS: number;

export function isSessionTranscriptPath(file: unknown): file is string;

export function sanitizeSessionLineage(raw: unknown, excludeFile?: string): SessionLineageSegment[];

export function extendSessionLineage(options: {
  previousLineage?: readonly SessionLineageSegment[];
  previous?: { sessionId?: string; file?: string; agentId?: string; agentName?: string };
  next: { file?: string; agentId: string; agentName: string };
  now?: number;
  hasMessages?: boolean;
}): SessionLineageSegment[];

export function sameSessionLineage(a: readonly SessionLineageSegment[] | undefined, b: readonly SessionLineageSegment[] | undefined): boolean;
