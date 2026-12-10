import { activeLanguage, tf } from "../lib/i18n";

/** The daemon refuses a group longer than this; the checklist stops adding members here. */
export const MAX_GROUP_MEMBERS = 32;

const MAX_GROUP_NAME = 80;

/** One Super Agent row in the group creation checklist. */
export interface CreateRow {
  id: string;
  name: string;
  blurb: string;
}

/**
 * The default group name before the user types a custom one. Two members read as
 * "A and B"; three list all three; four or more keep the first two and count the rest.
 */
export function autoGroupName(names: readonly string[]): string {
  const clean = names.map((name) => name.trim()).filter(Boolean);
  if (clean.length === 0) return "";
  const first = clean[0]!;
  if (clean.length === 1) return first.slice(0, MAX_GROUP_NAME);
  const second = clean[1]!;
  const name =
    clean.length === 2
      ? tf("{first} and {second}", "{first} 和 {second}", { first, second })
      : clean.length === 3
        ? `${first}${activeLanguage() === "zh" ? "、" : ", "}${second}${activeLanguage() === "zh" ? "、" : ", "}${clean[2]}`
        : tf("{first}, {second} and {count} more", "{first}、{second} 及另外 {count} 人", { first, second, count: clean.length - 2 });
  return name.slice(0, MAX_GROUP_NAME);
}

/** Filters candidate Super Agents by name or description; an empty query keeps everything. */
export function filterAgents<T extends CreateRow>(query: string, agents: readonly T[]): T[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...agents];
  return agents.filter((row) => row.name.toLowerCase().includes(needle) || row.blurb.toLowerCase().includes(needle));
}

/** A group chat requires at least two Super Agents. */
export function canCreateGroup(agentCount: number): boolean {
  return agentCount >= 2;
}
