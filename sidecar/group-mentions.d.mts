export interface GroupMentionMember {
  personaId: string;
  title: string;
}

export interface GroupMentionMatch {
  start: number;
  end: number;
  text: string;
  personaId?: string;
}

export interface GroupMentionSegment {
  text: string;
  mention: boolean;
  personaId?: string;
}

export interface ActiveGroupMention {
  start: number;
  end: number;
  query: string;
}

export interface ExcludedGroupMentionRange {
  start: number;
  end: number;
}

export function isValidGroupMentionPreBoundary(text: string, index: number): boolean;

export function findExcludedGroupMentionRanges(text: string): ExcludedGroupMentionRange[];

export function isAmbiguousGroupMemberTitle(
  member: GroupMentionMember,
  members: readonly GroupMentionMember[],
): boolean;

export function groupMentionInsertToken(
  member: GroupMentionMember,
  members: readonly GroupMentionMember[],
): string;

export function findGroupMentions(
  text: string,
  members: readonly GroupMentionMember[],
  fallbackNames?: readonly string[],
): GroupMentionMatch[];

export function parseGroupMentions(
  text: string,
  members: readonly GroupMentionMember[],
): string[];

export function resolveExplicitGroupMentions(
  rawMentions: readonly unknown[],
  members: readonly GroupMentionMember[],
  defaultPersonaId?: string,
): string[];

export function splitGroupMentionSegments(
  text: string,
  members: readonly GroupMentionMember[],
  fallbackNames?: readonly string[],
): GroupMentionSegment[];

export function formatLeadingGroupMention(
  text: string,
  members: readonly GroupMentionMember[],
  fallbackNames?: readonly string[],
): string;

export function readActiveGroupMention(
  text: string,
  caret?: number,
): ActiveGroupMention | null;

export function filterGroupMentionCandidates<T extends GroupMentionMember>(
  members: readonly T[],
  query: string,
  limit?: number,
): T[];

export function applyGroupMention(
  text: string,
  trigger: ActiveGroupMention | null,
  target: string | GroupMentionMember,
  members?: readonly GroupMentionMember[],
): { text: string; caret: number; dismissedKey: string | undefined };
