// Typed UI wrapper around the shared longest-prefix `@mention` matcher in
// `sidecar/group-mentions.mjs` so frontend parsing, bubble highlighting, and
// daemon routing share one exact implementation.
import {
  applyGroupMention as sharedApplyGroupMention,
  filterGroupMentionCandidates as sharedFilterGroupMentionCandidates,
  findExcludedGroupMentionRanges as sharedFindExcludedGroupMentionRanges,
  findGroupMentions as sharedFindGroupMentions,
  formatLeadingGroupMention as sharedFormatLeadingGroupMention,
  groupMentionInsertToken as sharedGroupMentionInsertToken,
  isAmbiguousGroupMemberTitle as sharedIsAmbiguousGroupMemberTitle,
  isValidGroupMentionPreBoundary as sharedIsValidGroupMentionPreBoundary,
  parseGroupMentions as sharedParseGroupMentions,
  readActiveGroupMention as sharedReadActiveGroupMention,
  resolveExplicitGroupMentions as sharedResolveExplicitGroupMentions,
  splitGroupMentionSegments as sharedSplitGroupMentionSegments,
  type ActiveGroupMention,
  type ExcludedGroupMentionRange,
  type GroupMentionMatch,
  type GroupMentionMember,
  type GroupMentionSegment,
} from "../sidecar/group-mentions.mjs";

export type {
  ActiveGroupMention,
  ExcludedGroupMentionRange,
  GroupMentionMatch,
  GroupMentionMember,
  GroupMentionSegment,
};

export function isValidGroupMentionPreBoundary(text: string, index: number): boolean {
  return sharedIsValidGroupMentionPreBoundary(text, index);
}

export function findExcludedGroupMentionRanges(text: string): ExcludedGroupMentionRange[] {
  return sharedFindExcludedGroupMentionRanges(text);
}

export function isAmbiguousGroupMemberTitle(
  member: GroupMentionMember,
  members: readonly GroupMentionMember[],
): boolean {
  return sharedIsAmbiguousGroupMemberTitle(member, members);
}

export function groupMentionInsertToken(
  member: GroupMentionMember,
  members: readonly GroupMentionMember[],
): string {
  return sharedGroupMentionInsertToken(member, members);
}

export function findGroupMentions(
  text: string,
  members: readonly GroupMentionMember[],
  fallbackNames?: readonly string[],
): GroupMentionMatch[] {
  return sharedFindGroupMentions(text, members, fallbackNames);
}

export function parseGroupMentions(text: string, members: readonly GroupMentionMember[]): string[] {
  return sharedParseGroupMentions(text, members);
}

export function resolveExplicitGroupMentions(
  rawMentions: readonly unknown[],
  members: readonly GroupMentionMember[],
  defaultPersonaId = "default",
): string[] {
  return sharedResolveExplicitGroupMentions(rawMentions, members, defaultPersonaId);
}

export function splitGroupMentionSegments(
  text: string,
  members: readonly GroupMentionMember[],
  fallbackNames?: readonly string[],
): GroupMentionSegment[] {
  return sharedSplitGroupMentionSegments(text, members, fallbackNames);
}

export function formatLeadingGroupMention(
  text: string,
  members: readonly GroupMentionMember[],
  fallbackNames?: readonly string[],
): string {
  return sharedFormatLeadingGroupMention(text, members, fallbackNames);
}

export function readActiveGroupMention(text: string, caret?: number): ActiveGroupMention | null {
  return sharedReadActiveGroupMention(text, caret);
}

export function filterGroupMentionCandidates<T extends GroupMentionMember>(
  members: readonly T[],
  query: string,
  limit = 6,
): T[] {
  return sharedFilterGroupMentionCandidates(members, query, limit);
}

export function applyGroupMention(
  text: string,
  trigger: ActiveGroupMention | null,
  target: string | GroupMentionMember,
  members?: readonly GroupMentionMember[],
): { text: string; caret: number; dismissedKey: string | undefined } {
  return sharedApplyGroupMention(text, trigger, target, members);
}
