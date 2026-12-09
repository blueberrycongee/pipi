export const DEFAULT_TAIL_TURNS: 12;
export function assistantTextKeys(message: unknown): string[];
export function corruptedReconcileIndexes(messages: readonly unknown[]): Set<number>;
export function isCanonicalTurnBoundary(messages: readonly unknown[], index: number, corruptedIndexes?: ReadonlySet<number>): boolean;
export function analyzeCorruptedReconcileRuns<T>(messages: T[]): {
  corrupted: boolean;
  messages: T[];
  removedDuplicates: number;
  repositioned: number;
};
export function sanitizeCorruptedReconcileRuns<T>(messages: T[]): T[];
export function tailMessagesByTurns<T>(messages: T[], tailTurns?: number): {
  messages: T[];
  startIndex: number;
  truncatedHead: boolean;
  totalMessages: number;
};
