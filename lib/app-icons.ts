import type { ImageAsset } from "nsh";
import classicUi from "../assets/app-icons/classic.png";
import classicDock from "../assets/app-icons/classic-dock.png";
import obsidianUi from "../assets/app-icons/obsidian.png";
import obsidianDock from "../assets/app-icons/obsidian-dock.png";
import cobaltUi from "../assets/app-icons/cobalt.png";
import cobaltDock from "../assets/app-icons/cobalt-dock.png";
import emeraldUi from "../assets/app-icons/emerald.png";
import emeraldDock from "../assets/app-icons/emerald-dock.png";
import violetUi from "../assets/app-icons/violet.png";
import violetDock from "../assets/app-icons/violet-dock.png";
import terracottaUi from "../assets/app-icons/terracotta.png";
import terracottaDock from "../assets/app-icons/terracotta-dock.png";
import crimsonUi from "../assets/app-icons/crimson.png";
import crimsonDock from "../assets/app-icons/crimson-dock.png";
import amberUi from "../assets/app-icons/amber.png";
import amberDock from "../assets/app-icons/amber-dock.png";
import matchaUi from "../assets/app-icons/matcha.png";
import matchaDock from "../assets/app-icons/matcha-dock.png";
import silverUi from "../assets/app-icons/silver.png";
import silverDock from "../assets/app-icons/silver-dock.png";
import { APP_ICON_IDS, DEFAULT_APP_ICON, isAppIconId, type AppIconId } from "./app-icon-id";
import { tr } from "./i18n";

export { APP_ICON_IDS, DEFAULT_APP_ICON, isAppIconId };
export type { AppIconId };

export interface AppIconOption {
  readonly id: AppIconId;
  /** Localized short name of the colorway. */
  readonly label: () => string;
  /** 256×256 full-bleed squircle PNG for in-app UI and Windows taskbar. */
  readonly uiSrc: ImageAsset;
  /** 512×512 Apple HIG proportioned PNG (~82.4% squircle + soft shadow) for macOS Dock. */
  readonly dockSrc: ImageAsset;
}

export function appIconLabel(id: AppIconId): string {
  switch (id) {
    case "classic":
      return tr("Classic", "经典白");
    case "obsidian":
      return tr("Obsidian", "墨黑");
    case "cobalt":
      return tr("Cobalt", "钴蓝");
    case "emerald":
      return tr("Emerald", "松绿");
    case "violet":
      return tr("Violet", "夜紫");
    case "terracotta":
      return tr("Terracotta", "陶橙");
    case "crimson":
      return tr("Crimson", "绯红");
    case "amber":
      return tr("Amber", "琥珀");
    case "matcha":
      return tr("Matcha", "抹茶");
    case "silver":
      return tr("Silver", "雾银");
  }
}

export const APP_ICONS: readonly AppIconOption[] = [
  { id: "classic", label: () => appIconLabel("classic"), uiSrc: classicUi, dockSrc: classicDock },
  { id: "obsidian", label: () => appIconLabel("obsidian"), uiSrc: obsidianUi, dockSrc: obsidianDock },
  { id: "cobalt", label: () => appIconLabel("cobalt"), uiSrc: cobaltUi, dockSrc: cobaltDock },
  { id: "emerald", label: () => appIconLabel("emerald"), uiSrc: emeraldUi, dockSrc: emeraldDock },
  { id: "violet", label: () => appIconLabel("violet"), uiSrc: violetUi, dockSrc: violetDock },
  { id: "terracotta", label: () => appIconLabel("terracotta"), uiSrc: terracottaUi, dockSrc: terracottaDock },
  { id: "crimson", label: () => appIconLabel("crimson"), uiSrc: crimsonUi, dockSrc: crimsonDock },
  { id: "amber", label: () => appIconLabel("amber"), uiSrc: amberUi, dockSrc: amberDock },
  { id: "matcha", label: () => appIconLabel("matcha"), uiSrc: matchaUi, dockSrc: matchaDock },
  { id: "silver", label: () => appIconLabel("silver"), uiSrc: silverUi, dockSrc: silverDock },
];

const APP_ICON_BY_ID: Readonly<Record<AppIconId, AppIconOption>> = Object.fromEntries(
  APP_ICONS.map((item) => [item.id, item]),
) as Record<AppIconId, AppIconOption>;

export function appIconOption(id: AppIconId): AppIconOption {
  return APP_ICON_BY_ID[id] ?? APP_ICON_BY_ID[DEFAULT_APP_ICON];
}

export function appIconUiAsset(id: AppIconId): ImageAsset {
  return appIconOption(id).uiSrc;
}

/** Picks the macOS HIG padded Dock PNG on macOS, or the full-bleed squircle PNG on Windows/UI. */
export function appIconNativeAsset(id: AppIconId, os: string): ImageAsset {
  const option = appIconOption(id);
  return os === "macos" ? option.dockSrc : option.uiSrc;
}

export function appIconAssetUrl(asset: ImageAsset | string): string {
  return typeof asset === "string" ? asset : asset.url;
}
