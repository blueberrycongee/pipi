import { tf, type Lang } from "./i18n";
import { messageAnchorKey, olderCutoff } from "./tail-window";
import type { SessionLineageSegment } from "../pi/daemon";
import type { AgentMessage } from "../pi/protocol";
import {
  applySessionEdits,
  parseSessionTailSnapshot,
  readSessionEdits,
  tailReadHeadEnd,
  type SessionMessageEdit,
  type SessionSnapshot,
  type SessionTailRead,
} from "../pi/session-file";
import { Transcript, type Row } from "../pi/transcript";
import { DEFAULT_TAIL_TURNS, isCanonicalTurnBoundary, tailMessagesByTurns } from "../sidecar/session-heal-core.mjs";
import { sameSessionLineage } from "../sidecar/session-lineage-core.mjs";

export interface LineageFileReader {
  readFileTail?: (
    path: string,
    maxBytes?: number,
    endOffsetBytes?: number,
    minTurns?: number,
    options?: { includeEdits?: boolean },
  ) => Promise<SessionTailRead & { endOffsetBytes?: number }>;
  readFallbackSnapshot?: (path: string, persona: boolean) => Promise<SessionSnapshot | undefined>;
}

export interface LineageCursor {
  /** Immutable snapshot of the session's persisted lineage (oldest → newest). */
  lineage: readonly SessionLineageSegment[];
  /**
   * Segment index owning the oldest currently loaded rows in the transcript:
   * - `lineage.length` means only the current session file has been loaded so far.
   * - `0 <= oldestSegmentIndex < lineage.length` means we have crossed into `lineage[oldestSegmentIndex]`.
   */
  oldestSegmentIndex: number;
  /** Byte offset where the loaded window of `lineage[oldestSegmentIndex]` starts (`0` = reached file start). */
  segmentHeadOffset: number;
  /** File revision of `lineage[oldestSegmentIndex]` for safe byte-offset paging. */
  segmentFileRev?: { size: number; mtimeMs?: number };
  /** Anchor fallback when a seeded lineage segment came from live wire history without a byte offset. */
  segmentAnchor?: string;
  segmentRepresented?: number;
  /** In-memory older messages remaining for fallback (non-daemon) snapshot readers. */
  segmentFallbackRemaining?: AgentMessage[];
  /** True once the current (newest) session file has been loaded all the way to byte 0 (or is empty). */
  currentFileExhausted: boolean;
  /** Engine identity of the oldest visible segment currently on screen, for divider labeling when skipping missing files. */
  oldestVisibleAgentId?: string;
  oldestVisibleAgentName?: string;
  /** Row ID of the final lineage→current divider separating persisted lineage rows from the current session's rows. */
  boundaryDividerId?: string;
}

export interface LoadedLineageTail {
  rows: Row[];
  cursor: LineageCursor;
  hasMore: boolean;
}

/** Hard cap on predecessor segments read automatically on first paint (older segments stay lazy behind `earlierAvailable`). */
export const MAX_FIRST_PAINT_LINEAGE_SEGMENTS = 2;
/** Hard byte ceiling per predecessor `readFileTail` read during first-paint tail stitching. */
export const FIRST_PAINT_LINEAGE_MAX_BYTES = 256 * 1024;

const TAIL_READ_WINDOWS = [FIRST_PAINT_LINEAGE_MAX_BYTES, 512 * 1024, 1024 * 1024, 2 * 1024 * 1024, 4 * 1024 * 1024];
const PAGE_READ_WINDOWS = [512 * 1024, 1024 * 1024, 2 * 1024 * 1024, 4 * 1024 * 1024];

const lineageCursors = new WeakMap<object, LineageCursor>();

export function getLineageCursor(target: object): LineageCursor | undefined {
  return lineageCursors.get(target);
}

export function setLineageCursor(target: object, cursor: LineageCursor | undefined): void {
  if (!cursor) {
    lineageCursors.delete(target);
    return;
  }
  lineageCursors.set(target, cloneLineageCursor(cursor));
}

export function cloneLineageCursor(cursor: LineageCursor): LineageCursor {
  return {
    ...cursor,
    lineage: cursor.lineage.map((seg) => ({ ...seg })),
    ...(cursor.segmentFileRev ? { segmentFileRev: { ...cursor.segmentFileRev } } : {}),
    ...(cursor.segmentFallbackRemaining ? { segmentFallbackRemaining: cursor.segmentFallbackRemaining.slice() } : {}),
  };
}

export function copyLineageCursor(from: object, to: object): LineageCursor | undefined {
  const cursor = lineageCursors.get(from);
  if (!cursor) return undefined;
  const copy = cloneLineageCursor(cursor);
  lineageCursors.set(to, copy);
  return copy;
}

export function countCanonicalTurns(messages: readonly AgentMessage[]): number {
  let turns = 0;
  for (let i = 0; i < messages.length; i++) {
    if (isCanonicalTurnBoundary(messages, i)) turns++;
  }
  return turns;
}

export function engineSwitchDividerTitle(previousName: string, name: string): string {
  return tf("Switched agent from {previousName} to {name}", "已从 {previousName} 切换至 {name}", {
    previousName,
    name,
  });
}

export function lineageDividerId(segmentIndex: number, fromAgentId: string, toAgentId: string): string {
  return `lin-div:${segmentIndex}:${fromAgentId}->${toAgentId}`;
}

export function makeLineageDividerRow(
  segmentIndex: number,
  fromAgentId: string,
  fromAgentName: string,
  toAgentId: string,
  toAgentName: string,
): Extract<Row, { kind: "summary" }> {
  return {
    kind: "summary",
    id: lineageDividerId(segmentIndex, fromAgentId, toAgentId),
    title: engineSwitchDividerTitle(fromAgentName, toAgentName),
    text: "",
  };
}

/** Materializes messages from a historical lineage segment with globally unique segment-prefixed row IDs. */
export function materializeLineageSegmentRows(
  messages: readonly AgentMessage[],
  options: {
    segmentIndex: number;
    lang: () => Lang;
    persona: boolean;
    existingIds?: ReadonlySet<string>;
  },
): Row[] {
  if (!messages.length) return [];
  const temp = new Transcript(options.lang, { persona: () => options.persona });
  temp.load([...messages], false);
  const prefix = `lin:${options.segmentIndex}:`;
  const used = new Set<string>(options.existingIds ?? []);
  return temp.rows().map((row) => {
    let id = `${prefix}${row.id}`;
    if (used.has(id)) {
      let n = 2;
      while (used.has(`${id}~${n}`)) n++;
      id = `${id}~${n}`;
    }
    used.add(id);
    return { ...row, id };
  });
}

interface SegmentPageResult {
  messages: AgentMessage[];
  truncatedHead: boolean;
  headOffsetBytes: number;
  totalBytes?: number;
  mtimeMs?: number;
  fallbackRemainingMessages?: AgentMessage[];
}

async function resolveEditsForTail(
  file: string,
  read: SessionTailRead,
  persona: boolean,
): Promise<readonly SessionMessageEdit[]> {
  if (!persona) return [];
  if (Array.isArray(read.edits)) return read.edits;
  return readSessionEdits(file);
}

async function readLineageSegmentPage(
  file: string,
  options: {
    endOffsetBytes?: number;
    expectedRev?: { size: number; mtimeMs?: number };
    minTurns: number;
    maxBytes?: number;
    persona: boolean;
    reader: LineageFileReader;
  },
): Promise<SegmentPageResult | undefined> {
  const { endOffsetBytes, expectedRev, minTurns, maxBytes, persona, reader } = options;
  if (typeof reader.readFileTail === "function") {
    const windows =
      maxBytes !== undefined
        ? [Math.max(4096, maxBytes)]
        : endOffsetBytes !== undefined
          ? PAGE_READ_WINDOWS
          : TAIL_READ_WINDOWS;
    let snap: SessionSnapshot | undefined;
    let lastRead: (SessionTailRead & { endOffsetBytes?: number }) | undefined;
    for (const bytes of windows) {
      let read: (SessionTailRead & { endOffsetBytes?: number }) | undefined;
      try {
        read = await reader.readFileTail(file, bytes, endOffsetBytes, minTurns, { includeEdits: persona });
      } catch {
        return undefined;
      }
      if (!read) return undefined;
      if (
        expectedRev &&
        (read.totalBytes !== expectedRev.size ||
          (expectedRev.mtimeMs !== undefined && read.mtimeMs !== undefined && read.mtimeMs !== expectedRev.mtimeMs))
      ) {
        return undefined;
      }
      lastRead = read;
      snap = parseSessionTailSnapshot(read, { keepBackgroundTools: false, minTurns });
      if (snap && snap.messages.length) break;
      if (read.tailOffsetBytes <= tailReadHeadEnd(read)) break;
    }
    if (!snap || !snap.messages.length || !lastRead) return undefined;
    const edits = await resolveEditsForTail(file, lastRead, persona);
    const messages = persona ? applySessionEdits(snap.messages, edits, true) : snap.messages;
    if (!messages.length) return undefined;
    return {
      messages,
      truncatedHead: snap.truncatedHead === true,
      headOffsetBytes: snap.truncatedHead === true ? (snap.headOffsetBytes ?? 0) : 0,
      totalBytes: snap.totalBytes,
      mtimeMs: snap.mtimeMs,
    };
  }

  if (endOffsetBytes === undefined && typeof reader.readFallbackSnapshot === "function") {
    const snap = await reader.readFallbackSnapshot(file, persona).catch(() => undefined);
    if (!snap?.messages.length) return undefined;
    if (!Number.isFinite(minTurns) || minTurns >= snap.messages.length) {
      return {
        messages: snap.messages,
        truncatedHead: false,
        headOffsetBytes: 0,
      };
    }
    const { messages, startIndex, truncatedHead } = tailMessagesByTurns(snap.messages, minTurns);
    if (!messages.length) return undefined;
    return {
      messages,
      truncatedHead,
      headOffsetBytes: 0,
      ...(truncatedHead && startIndex > 0 ? { fallbackRemainingMessages: snap.messages.slice(0, startIndex) } : {}),
    };
  }
  return undefined;
}

async function readLineageSegmentByAnchor(
  file: string,
  options: {
    represented: number;
    anchor: string;
    turnBatch: number;
    persona: boolean;
    reader: LineageFileReader;
  },
): Promise<SegmentPageResult | undefined> {
  const { represented, anchor, turnBatch, persona, reader } = options;
  if (typeof reader.readFileTail !== "function") return undefined;
  let snap: SessionSnapshot | undefined;
  let lastRead: (SessionTailRead & { endOffsetBytes?: number }) | undefined;
  let wideMessages: AgentMessage[] = [];
  let cutoff = 0;
  let end: number | undefined;
  let precedingAnchor = false;
  let revision: Pick<SessionSnapshot, "totalBytes" | "mtimeMs"> | undefined;

  for (;;) {
    for (const bytes of PAGE_READ_WINDOWS) {
      let read: (SessionTailRead & { endOffsetBytes?: number }) | undefined;
      try {
        read = await reader.readFileTail(file, bytes, end, undefined, { includeEdits: persona });
      } catch {
        return undefined;
      }
      if (!read) return undefined;
      lastRead = read;
      snap = parseSessionTailSnapshot(read, { keepBackgroundTools: false, minTurns: Infinity });
      if (snap || read.tailOffsetBytes <= tailReadHeadEnd(read)) break;
    }
    if (!snap || !lastRead) return undefined;
    if (revision && (revision.totalBytes !== snap.totalBytes || revision.mtimeMs !== snap.mtimeMs)) return undefined;
    revision = snap;
    const edits = await resolveEditsForTail(file, lastRead, persona);
    wideMessages = persona ? applySessionEdits(snap.messages, edits, true) : snap.messages;
    if (precedingAnchor) {
      cutoff = wideMessages.length;
      break;
    }
    cutoff = olderCutoff(wideMessages, represented, anchor);
    if (cutoff < wideMessages.length && messageAnchorKey(wideMessages[cutoff]) === anchor) {
      if (cutoff > 0) break;
      if (!snap.truncatedHead) return undefined;
      precedingAnchor = true;
    }
    end = snap.headOffsetBytes;
    if (!end) return undefined;
  }

  let start = 0;
  let turns = 0;
  for (let at = cutoff - 1; at >= 0; at--) {
    if (!isCanonicalTurnBoundary(wideMessages, at)) continue;
    turns++;
    if (turns >= turnBatch) {
      start = at;
      break;
    }
  }
  const batchMessages = wideMessages.slice(start, cutoff);
  if (!batchMessages.length) return undefined;
  const moreInFile = start > 0 || snap.truncatedHead === true;
  return {
    messages: batchMessages,
    truncatedHead: moreInFile,
    headOffsetBytes: start === 0 && snap.truncatedHead ? (snap.headOffsetBytes ?? 0) : 0,
    totalBytes: snap.totalBytes,
    mtimeMs: snap.mtimeMs,
  };
}

/**
 * Loads enough trailing turns from persisted `lineage` segments to fill the first
 * screen whenever the current engine segment holds fewer than `DEFAULT_TAIL_TURNS`
 * turns. Strictly bounded to at most `maxSegments` (default 2) predecessor segments
 * and `maxBytesPerSegment` (default 256 KB) per read so cold opens never scan the
 * whole chain; older segments remain lazily accessible via `hydrateEarlierRows`.
 * Missing or unreadable lineage files are silently skipped without errors.
 */
export async function loadLineageTailPrefix(options: {
  lineage: readonly SessionLineageSegment[];
  remainingTurns?: number;
  maxSegments?: number;
  maxBytesPerSegment?: number;
  currentAgentId?: string;
  currentAgentName?: string;
  persona: boolean;
  lang: () => Lang;
  reader: LineageFileReader;
  existingIds?: ReadonlySet<string>;
}): Promise<LoadedLineageTail> {
  const { lineage, persona, lang, reader } = options;
  let remaining = Math.max(0, options.remainingTurns ?? DEFAULT_TAIL_TURNS);
  const maxSegments = Math.max(0, options.maxSegments ?? MAX_FIRST_PAINT_LINEAGE_SEGMENTS);
  const maxBytesPerSegment = Math.max(4096, options.maxBytesPerSegment ?? FIRST_PAINT_LINEAGE_MAX_BYTES);
  const usedIds = new Set<string>(options.existingIds ?? []);
  const chunks: Row[][] = [];
  let oldestSegmentIndex = lineage.length;
  let lastAttemptedIndex = lineage.length;
  let segmentsRead = 0;
  let segmentHeadOffset = 0;
  let segmentFileRev: { size: number; mtimeMs?: number } | undefined;
  let segmentFallbackRemaining: AgentMessage[] | undefined;
  let rightAgentId = options.currentAgentId;
  let rightAgentName = options.currentAgentName;
  let boundaryDividerId: string | undefined;

  for (let idx = lineage.length - 1; idx >= 0 && remaining > 0 && segmentsRead < maxSegments; idx--) {
    const seg = lineage[idx]!;
    segmentsRead++;
    lastAttemptedIndex = idx;
    const page = await readLineageSegmentPage(seg.file, {
      endOffsetBytes: undefined,
      minTurns: remaining,
      maxBytes: maxBytesPerSegment,
      persona,
      reader,
    });
    if (!page || !page.messages.length) continue;

    const segRows = materializeLineageSegmentRows(page.messages, {
      segmentIndex: idx,
      lang,
      persona,
      existingIds: usedIds,
    });
    if (!segRows.length) continue;
    for (const row of segRows) usedIds.add(row.id);

    const toId = rightAgentId || seg.toAgentId;
    const toName = rightAgentName || seg.toAgentName;
    const divider = makeLineageDividerRow(idx, seg.agentId, seg.agentName, toId, toName);
    if (!boundaryDividerId) boundaryDividerId = divider.id;
    usedIds.add(divider.id);

    chunks.unshift([...segRows, divider]);
    rightAgentId = seg.agentId;
    rightAgentName = seg.agentName;
    oldestSegmentIndex = idx;
    segmentHeadOffset = page.truncatedHead ? page.headOffsetBytes : 0;
    segmentFileRev = page.totalBytes !== undefined ? { size: page.totalBytes, mtimeMs: page.mtimeMs } : undefined;
    segmentFallbackRemaining = page.fallbackRemainingMessages;

    remaining -= Math.max(1, countCanonicalTurns(page.messages));
    if (page.truncatedHead) break;
  }

  const rows = chunks.flat();
  const hasLoadedSegment = oldestSegmentIndex < lineage.length;
  // If we scanned all the way to segment 0 and every file was missing/empty, nothing earlier exists.
  const scannedAllMissing = !hasLoadedSegment && lastAttemptedIndex === 0;
  const effectiveOldestIndex = hasLoadedSegment ? oldestSegmentIndex : lastAttemptedIndex;
  const hasMore = scannedAllMissing
    ? false
    : hasLoadedSegment
      ? segmentHeadOffset > 0 || Boolean(segmentFallbackRemaining?.length) || oldestSegmentIndex > 0
      : effectiveOldestIndex > 0;

  const cursor: LineageCursor = {
    lineage: lineage.map((seg) => ({ ...seg })),
    oldestSegmentIndex: scannedAllMissing ? 0 : effectiveOldestIndex,
    segmentHeadOffset,
    ...(segmentFileRev ? { segmentFileRev } : {}),
    ...(segmentFallbackRemaining?.length ? { segmentFallbackRemaining } : {}),
    currentFileExhausted: true,
    oldestVisibleAgentId: rightAgentId,
    oldestVisibleAgentName: rightAgentName,
    ...(boundaryDividerId ? { boundaryDividerId } : {}),
  };

  return { rows, cursor, hasMore };
}

/**
 * Loads the next older batch across lineage segments for `hydrateEarlierRows`.
 * Pages backward within `cursor.oldestSegmentIndex` until byte 0, then seamlessly
 * steps into `oldestSegmentIndex - 1` and inserts one engine-switch divider.
 */
export async function loadEarlierLineageBatch(options: {
  cursor: LineageCursor;
  turnBatch: number;
  persona: boolean;
  lang: () => Lang;
  reader: LineageFileReader;
  existingIds: ReadonlySet<string>;
}): Promise<{ rows: Row[]; hasMore: boolean }> {
  const { cursor, turnBatch, persona, lang, reader } = options;
  const usedIds = new Set<string>(options.existingIds);
  const chunks: Row[][] = [];
  let remaining = Math.max(1, turnBatch);

  // 1. Finish older pages inside the currently-open lineage segment first (no divider).
  if (cursor.oldestSegmentIndex < cursor.lineage.length) {
    const seg = cursor.lineage[cursor.oldestSegmentIndex]!;
    if (cursor.segmentFallbackRemaining?.length) {
      const { messages, startIndex, truncatedHead } = tailMessagesByTurns(cursor.segmentFallbackRemaining, remaining);
      cursor.segmentFallbackRemaining = truncatedHead && startIndex > 0 ? cursor.segmentFallbackRemaining.slice(0, startIndex) : undefined;
      if (messages.length) {
        const segRows = materializeLineageSegmentRows(messages, {
          segmentIndex: cursor.oldestSegmentIndex,
          lang,
          persona,
          existingIds: usedIds,
        });
        for (const row of segRows) usedIds.add(row.id);
        if (segRows.length) {
          chunks.unshift(segRows);
          remaining -= Math.max(1, countCanonicalTurns(messages));
        }
      }
    } else if (cursor.segmentHeadOffset > 0) {
      const page = await readLineageSegmentPage(seg.file, {
        endOffsetBytes: cursor.segmentHeadOffset,
        expectedRev: cursor.segmentFileRev,
        minTurns: remaining,
        persona,
        reader,
      });
      if (page && page.messages.length) {
        const segRows = materializeLineageSegmentRows(page.messages, {
          segmentIndex: cursor.oldestSegmentIndex,
          lang,
          persona,
          existingIds: usedIds,
        });
        for (const row of segRows) usedIds.add(row.id);
        if (segRows.length) {
          chunks.unshift(segRows);
          remaining -= Math.max(1, countCanonicalTurns(page.messages));
        }
        cursor.segmentHeadOffset = page.truncatedHead ? page.headOffsetBytes : 0;
        cursor.segmentFileRev = page.totalBytes !== undefined ? { size: page.totalBytes, mtimeMs: page.mtimeMs } : cursor.segmentFileRev;
        if (page.truncatedHead) {
          const rows = chunks.flat();
          return { rows, hasMore: true };
        }
      } else {
        cursor.segmentHeadOffset = 0;
      }
    } else if (cursor.segmentAnchor && cursor.segmentRepresented !== undefined) {
      const page = await readLineageSegmentByAnchor(seg.file, {
        represented: cursor.segmentRepresented,
        anchor: cursor.segmentAnchor,
        turnBatch: remaining,
        persona,
        reader,
      });
      if (page && page.messages.length) {
        const segRows = materializeLineageSegmentRows(page.messages, {
          segmentIndex: cursor.oldestSegmentIndex,
          lang,
          persona,
          existingIds: usedIds,
        });
        for (const row of segRows) usedIds.add(row.id);
        if (segRows.length) {
          chunks.unshift(segRows);
          remaining -= Math.max(1, countCanonicalTurns(page.messages));
        }
        cursor.segmentRepresented += page.messages.length;
        cursor.segmentAnchor = messageAnchorKey(page.messages[0]!);
        cursor.segmentHeadOffset = page.truncatedHead ? page.headOffsetBytes : 0;
        cursor.segmentFileRev = page.totalBytes !== undefined ? { size: page.totalBytes, mtimeMs: page.mtimeMs } : cursor.segmentFileRev;
        if (page.truncatedHead) {
          const rows = chunks.flat();
          return { rows, hasMore: true };
        }
        cursor.segmentAnchor = undefined;
        cursor.segmentRepresented = undefined;
      } else {
        cursor.segmentAnchor = undefined;
        cursor.segmentRepresented = undefined;
      }
    }
  }

  // 2. Step backward into earlier lineage segments, inserting one engine-switch divider per crossing.
  const currentSegExhausted = () =>
    cursor.oldestSegmentIndex === cursor.lineage.length ||
    (cursor.segmentHeadOffset === 0 && !cursor.segmentFallbackRemaining?.length && !cursor.segmentAnchor);

  while (remaining > 0 && currentSegExhausted() && cursor.oldestSegmentIndex > 0) {
    const nextIdx = cursor.oldestSegmentIndex - 1;
    const seg = cursor.lineage[nextIdx]!;
    cursor.oldestSegmentIndex = nextIdx;
    cursor.segmentHeadOffset = 0;
    cursor.segmentFileRev = undefined;
    cursor.segmentFallbackRemaining = undefined;
    cursor.segmentAnchor = undefined;
    cursor.segmentRepresented = undefined;

    const page = await readLineageSegmentPage(seg.file, {
      endOffsetBytes: undefined,
      minTurns: remaining,
      persona,
      reader,
    });
    if (!page || !page.messages.length) continue;

    const segRows = materializeLineageSegmentRows(page.messages, {
      segmentIndex: nextIdx,
      lang,
      persona,
      existingIds: usedIds,
    });
    if (!segRows.length) continue;
    for (const row of segRows) usedIds.add(row.id);

    const toId = cursor.oldestVisibleAgentId || seg.toAgentId;
    const toName = cursor.oldestVisibleAgentName || seg.toAgentName;
    const divider = makeLineageDividerRow(nextIdx, seg.agentId, seg.agentName, toId, toName);
    if (!cursor.boundaryDividerId) cursor.boundaryDividerId = divider.id;
    usedIds.add(divider.id);

    chunks.unshift([...segRows, divider]);
    cursor.oldestVisibleAgentId = seg.agentId;
    cursor.oldestVisibleAgentName = seg.agentName;
    cursor.segmentHeadOffset = page.truncatedHead ? page.headOffsetBytes : 0;
    cursor.segmentFileRev = page.totalBytes !== undefined ? { size: page.totalBytes, mtimeMs: page.mtimeMs } : undefined;
    cursor.segmentFallbackRemaining = page.fallbackRemainingMessages;

    remaining -= Math.max(1, countCanonicalTurns(page.messages));
    if (page.truncatedHead) break;
  }

  const rows = chunks.flat();
  const hasMore =
    cursor.segmentHeadOffset > 0 ||
    Boolean(cursor.segmentFallbackRemaining?.length) ||
    Boolean(cursor.segmentAnchor) ||
    cursor.oldestSegmentIndex > 0;
  return { rows, hasMore };
}

/**
 * Extracts an already-hydrated lineage prefix (every row through the final
 * lineage→current boundary divider) from a warm `before` transcript so `landHistory`
 * can preserve it synchronously when the current session's authoritative history lands.
 */
export function extractReusableLineagePrefix(
  before: Transcript,
  expectedLineage: readonly SessionLineageSegment[] | undefined,
): { prefixRows: Row[]; cursor: LineageCursor } | undefined {
  if (!expectedLineage?.length) return undefined;
  const cursor = getLineageCursor(before);
  if (!cursor || !cursor.boundaryDividerId) return undefined;
  if (!sameSessionLineage(cursor.lineage, expectedLineage)) return undefined;
  const beforeRows = before.rows();
  const boundaryIdx = beforeRows.findIndex((row) => row.id === cursor.boundaryDividerId);
  if (boundaryIdx < 0) return undefined;
  return {
    prefixRows: beforeRows.slice(0, boundaryIdx + 1),
    cursor: cloneLineageCursor(cursor),
  };
}

/** Whether `cursor` still has unloaded history in older lineage segments or inside its oldest loaded segment. */
export function lineageCursorHasMore(cursor: LineageCursor | undefined): boolean {
  if (!cursor || !cursor.lineage.length) return false;
  if (cursor.oldestSegmentIndex === cursor.lineage.length) return true;
  return (
    cursor.segmentHeadOffset > 0 ||
    Boolean(cursor.segmentFallbackRemaining?.length) ||
    Boolean(cursor.segmentAnchor) ||
    cursor.oldestSegmentIndex > 0
  );
}
