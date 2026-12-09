import { activeLanguage, tf } from "../lib/i18n";

/** The daemon refuses a group longer than this; the panel stops adding rows here. */
export const MAX_GROUP_MEMBERS = 32;

const MAX_GROUP_NAME = 80;

/** One row the panel can list: a preset or an existing Super Agent. */
export interface CreateRow {
  id: string;
  name: string;
  blurb: string;
}

/**
 * The name a group gets before the user types one. Two members read as
 * "A and B"; more keep the first two and say how many join them.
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

function matches(row: CreateRow, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return row.name.toLowerCase().includes(needle) || row.blurb.toLowerCase().includes(needle);
}

/** Both lists filtered by the one `To:` field; an empty query keeps everything. */
export function filterOptions<T extends CreateRow>(
  query: string,
  presets: readonly T[],
  agents: readonly T[],
): { presets: T[]; agents: T[] } {
  return {
    presets: presets.filter((row) => matches(row, query)),
    agents: agents.filter((row) => matches(row, query)),
  };
}

/** The single truth source for what the footer button means: how many people are on the line. */
export type PrimaryAction = "continue" | "chat" | "group";

export function primaryAction(chips: readonly string[]): PrimaryAction {
  if (chips.length === 0) return "continue";
  if (chips.length === 1) return "chat";
  return "group";
}
