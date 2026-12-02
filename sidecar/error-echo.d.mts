export function normalizeErrorEchoText(value: unknown): string;
export function stripDuplicateErrorEcho(text: string, errorMessage: unknown): string;
export function dedupeErrorEchoContent(blocks: unknown, errorMessage: unknown): { content: unknown[]; corrections: { index: number; text: string }[] };
