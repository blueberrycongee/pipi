export const APP_ICON_IDS = [
  "classic",
  "obsidian",
  "cobalt",
  "emerald",
  "violet",
  "terracotta",
  "crimson",
  "amber",
  "matcha",
  "silver",
] as const;

export type AppIconId = (typeof APP_ICON_IDS)[number];

export const DEFAULT_APP_ICON: AppIconId = "classic";

const APP_ICON_SET = new Set<string>(APP_ICON_IDS);

export function isAppIconId(value: unknown): value is AppIconId {
  return typeof value === "string" && APP_ICON_SET.has(value);
}
