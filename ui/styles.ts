import { platform, type ViewStyle } from "nsh";

/**
 * Class recipes shared by the component kit: one treatment per kind of
 * surface and interaction, so popups, rows and focus never drift apart.
 * Colors are theme tokens only; sizes come from the scale in `ui/typography.ts`.
 */

/** Native Apple Liquid Glass recipes (`glassEffect` on macOS 26 / iOS 26+,
 * with saturated Gaussian backdrop blur fallback on earlier OSes and web). */
export const GLASS_REGULAR: ViewStyle = {
  glassEffect: "regular",
  backdropFilter: "blur(28px) saturate(180%)",
};

export const GLASS_CLEAR: ViewStyle = {
  glassEffect: "clear",
  backdropFilter: "blur(32px) saturate(190%)",
};

/** macOS-only native Liquid Glass styles (`undefined` on Windows/Linux so
 * non-Apple surfaces opt into glass only when desired). */
export const MACOS_GLASS_REGULAR: ViewStyle | undefined = platform.os === "macos" ? GLASS_REGULAR : undefined;
export const MACOS_GLASS_CLEAR: ViewStyle | undefined = platform.os === "macos" ? GLASS_CLEAR : undefined;

/** Cross-platform floating glass recipes: native Liquid Glass on macOS,
 * backdrop blur on Windows, and solid opaque surfaces on Linux. */
export const PLATFORM_GLASS_REGULAR: ViewStyle | undefined =
  platform.os === "macos" ? GLASS_REGULAR : platform.os === "windows" ? { backdropFilter: GLASS_REGULAR.backdropFilter } : undefined;
export const PLATFORM_GLASS_CLEAR: ViewStyle | undefined =
  platform.os === "macos" ? GLASS_CLEAR : platform.os === "windows" ? { backdropFilter: GLASS_CLEAR.backdropFilter } : undefined;

const GLASS_ISLAND_BLUR: ViewStyle = {
  backdropFilter: "blur(28px) saturate(180%)",
};

/**
 * True when running on macOS 26 (Tahoe) or newer, where `NSGlassEffectView`
 * natively renders Liquid Glass refraction and specular rims. Handles version
 * strings like `"26"`, `"26.0"`, `"26.1"`, and `"27.0.1"` safely.
 */
export function isMacos26OrNewer(os: string = platform.os, version: string = platform.version): boolean {
  if (os !== "macos") return false;
  const match = /^\s*(\d+)/.exec(version);
  if (!match) return false;
  const major = Number(match[1]);
  return Number.isFinite(major) && major >= 26;
}


/** True when running on iOS 26 or newer, where `UIGlassEffect` natively renders Liquid Glass. */
export function isIos26OrNewer(os: string = platform.os, version: string = platform.version): boolean {
  if (os !== "ios") return false;
  const match = /^\s*(\d+)/.exec(version);
  if (!match) return false;
  const major = Number(match[1]);
  return Number.isFinite(major) && major >= 26;
}

/**
 * Native material style for floating Liquid Glass islands across all 4 tiers:
 * - macOS >= 26: `GLASS_CLEAR` (`glassEffect: "clear"` + blur fallback).
 * - macOS < 26: `backdropFilter`-only frosted blur.
 * - Windows: `backdropFilter`-only frosted blur.
 * - Linux: `undefined` (no backdrop filter).
 */
export function glassIslandStyleFor(os: string = platform.os, version: string = platform.version): ViewStyle | undefined {
  if (os === "linux") return undefined;
  if (isMacos26OrNewer(os, version)) return GLASS_CLEAR;
  return GLASS_ISLAND_BLUR;
}

/**
 * Surface class recipe for floating Liquid Glass islands across all 4 tiers:
 * - macOS >= 26: shadow only — NO background color, NO border, NO `corner-squircle`
 *   (because nsh's `decor.rs` paints background/border above `NSGlassEffectView`,
 *   and `corner-squircle` shaves circular glass rims).
 * - macOS < 26: hairline + translucent card tint over frosted blur.
 * - Windows: hairline + richer frosted tint.
 * - Linux: clean opaque card surface.
 */
export function glassIslandSurfaceFor(os: string = platform.os, version: string = platform.version): string {
  if (isMacos26OrNewer(os, version)) {
    return "shadow-glass dark:shadow-glass-dark";
  }
  if (os === "macos") {
    return "border-[0.5px] border-hairline bg-card/40 shadow-glass dark:bg-card/36 dark:shadow-glass-dark";
  }
  if (os === "linux") {
    return "border-[0.5px] border-hairline bg-card shadow-glass dark:bg-card dark:shadow-glass-dark";
  }
  return "border-[0.5px] border-hairline bg-card/78 shadow-glass dark:bg-card/74 dark:shadow-glass-dark";
}

export const GLASS_ISLAND_STYLE: ViewStyle | undefined = glassIslandStyleFor();
export const GLASS_ISLAND_SURFACE: string = glassIslandSurfaceFor();
export const GLASS_ISLAND_INTERACTIVE = "hover:bg-foreground/4 active:bg-foreground/8";

/** Platform-tiered translucent washes laid over native glass:
 * - macOS 26: thinned tint so `NSGlassEffectView` refraction, adaptive contrast
 *   and specular rim carry the surface while keeping text/caret >= WCAG AA.
 * - Windows: richer frosted tint paired with `backdropFilter` blur fallback.
 * - Linux: clean opaque surfaces where backdrop filters are not drawn. */
export interface PlatformSurface {
  macos: string;
  windows: string;
  linux: string;
}

export function surfaceForOs(surface: PlatformSurface, os: string = platform.os): string {
  if (os === "macos") return surface.macos;
  if (os === "linux") return surface.linux;
  return surface.windows;
}

export const GLASS_SURFACE_WASH = {
  composer: {
    macos: "bg-card/48 focus-within:bg-card/56 dark:bg-card/40 dark:focus-within:bg-card/48",
    windows: "bg-card/78 focus-within:bg-card/86 dark:bg-card/74 dark:focus-within:bg-card/82",
    linux: "bg-card focus-within:bg-card dark:bg-card dark:focus-within:bg-card",
  },
  composerTray: {
    macos: "bg-card/54 dark:bg-card/46",
    windows: "bg-card/82 dark:bg-card/76",
    linux: "bg-card dark:bg-card",
  },
  popup: {
    macos: "bg-popover/56 dark:bg-popover/50",
    windows: "bg-popover/76 dark:bg-popover/72",
    linux: "bg-popover dark:bg-popover",
  },
  panel: {
    macos: "bg-popover/52 dark:bg-popover/46",
    windows: "bg-popover/78 dark:bg-popover/74",
    linux: "bg-popover dark:bg-popover",
  },
  pill: {
    macos: "bg-popover/38 dark:bg-popover/34",
    windows: "bg-popover/74 dark:bg-popover/70",
    linux: "bg-popover dark:bg-popover",
  },
  control: {
    macos: "bg-popover/36 hover:bg-popover/54 dark:bg-popover/32 dark:hover:bg-popover/48",
    windows: "bg-popover/76 hover:bg-popover/88 dark:bg-popover/72 dark:hover:bg-popover/84",
    linux: "bg-popover hover:bg-secondary dark:bg-popover dark:hover:bg-secondary",
  },
  header: {
    macos: "bg-background/54 dark:bg-background/48",
    windows: "bg-background/74 dark:bg-background/70",
    linux: "bg-background dark:bg-background",
  },
} as const satisfies Record<string, PlatformSurface>;

/**
 * Cross-platform Liquid Glass for floating mobile controls (top bar buttons,
 * back buttons, pills):
 * - iOS 26+: native `UIGlassEffect` (`glassEffect: "regular"`) over a light
 *   whisper tint so optical refraction and specular rims shine naturally.
 * - iOS <26: native `UIBlurEffect.systemMaterial` (`ios.backdropMaterial`).
 * - Android 12+: `backdropFilter` blur + translucent elevated surface + ripple.
 * - Older Android / fallback: crisp translucent elevated surface with hairline.
 */
const LIQUID_GLASS_BLUR: ViewStyle = { backdropFilter: "blur(24px) saturate(180%)" };
const LIQUID_GLASS_LEGACY_STYLE: ViewStyle = { glassEffect: "regular", ...LIQUID_GLASS_BLUR };

/** Floating mobile control material: native clear glass on iOS 26+, material blur below it, legacy recipe elsewhere. */
export function liquidGlassStyleFor(os: string = platform.os, version: string = platform.version): ViewStyle {
  if (os === "ios") return isIos26OrNewer(os, version) ? GLASS_CLEAR : LIQUID_GLASS_BLUR;
  return LIQUID_GLASS_LEGACY_STYLE;
}

/** iOS's legacy blur material belongs only below iOS 26; on iOS 26+ it would cover `UIGlassEffect`. */
export function liquidGlassIosFor(os: string = platform.os, version: string = platform.version): { backdropMaterial: "regular" } | undefined {
  return os === "ios" && !isIos26OrNewer(os, version) ? { backdropMaterial: "regular" as const } : undefined;
}

/** Circular mobile glass must stay uncovered on iOS 26+: no tint, border, or squircle over the native rim. */
export function liquidGlassSurfaceFor(os: string = platform.os, version: string = platform.version): string {
  if (os === "ios") {
    return isIos26OrNewer(os, version)
      ? "shadow-glass dark:shadow-glass-dark"
      : "border-[0.5px] border-hairline bg-card/28 shadow-raised dark:bg-card/24";
  }
  if (os === "android") return "border-[0.5px] border-hairline-hover bg-card/84 shadow-raised dark:bg-card/80";
  return "border-[0.5px] border-hairline bg-card/65 shadow-raised dark:bg-card/58";
}

export const LIQUID_GLASS_STYLE: ViewStyle = liquidGlassStyleFor();
export const LIQUID_GLASS_IOS = liquidGlassIosFor();
export const LIQUID_GLASS_ANDROID = { elevation: 4, ripple: { borderless: false } };
export const LIQUID_GLASS_SURFACE = liquidGlassSurfaceFor();

/** What stands behind every floating layer — Settings, the palette, a dialog:
 * one backdrop, and no layer picks its own. A layer floats over the window, so
 * the window stays in sight: the `scrim` tint alone sets the layer apart, and
 * what is behind it keeps its shapes and its words. No `backdropFilter` here:
 * macOS draws one as a system material whatever its radius, which leaves
 * nothing of the window to see. */
export const SCRIM = "bg-scrim";

/** The anchored-surface family: popovers, menus, selects, dialogs —
 * translucent over Liquid Glass on macOS, frosted on Windows, solid on Linux. */
export const POPUP = `rounded-xl corner-squircle border-[0.5px] border-hairline shadow-popover ${surfaceForOs(GLASS_SURFACE_WASH.popup)}`;

/** Larger floating Liquid Glass panels (Command Palette, floating sheets) —
 * generous Spotlight curvature and thinned tint over `GLASS_REGULAR`. */
export const GLASS_PANEL_SURFACE = `rounded-2xl corner-squircle border-[0.5px] border-hairline shadow-popover ${surfaceForOs(GLASS_SURFACE_WASH.panel)}`;

/** Floating glass pill toolbar (media actions, Quick Look zoom controls) —
 * pairs with `GLASS_CLEAR` over imagery or `GLASS_REGULAR` over chrome. */
export const GLASS_PILL_SURFACE = `rounded-full border-[0.5px] border-hairline-hover shadow-popover ${surfaceForOs(GLASS_SURFACE_WASH.pill)}`;

/** Compact/circular floating glass control (play orbs, gallery chevrons,
 * media transport controls) — pairs with `GLASS_CLEAR` or `GLASS_REGULAR`. */
export const GLASS_CONTROL_SURFACE = `border-[0.5px] border-hairline-hover shadow-sm ${surfaceForOs(GLASS_SURFACE_WASH.control)}`;

/** Tooltip surface recipe over `GLASS_REGULAR`. */
export const TIP_SURFACE = `rounded-lg corner-squircle border-[0.5px] border-hairline shadow-popover ${surfaceForOs(GLASS_SURFACE_WASH.popup)}`;

/** Toasts stack over the scrolling transcript, unlike other popups: an opaque
 * surface — translucent glass would let rows ghost through — and a tight
 * shadow that does not fall onto the card below. */
export const POPUP_TOAST = "rounded-xl corner-squircle border-[0.5px] border-hairline bg-popover shadow-toast dark:bg-popover";

/** Floating header bar recipe over scrolling pages. */
export const HEADER_GLASS = `border-b-[0.5px] border-hairline ${surfaceForOs(GLASS_SURFACE_WASH.header)}`;

/** How a popup arrives and leaves: a short fade and settle toward its trigger. */
export const POPUP_MOTION = "transition-all duration-200 ease-out-quint motion-reduce:transition-none";
export const POPUP_HIDDEN = "opacity-0 scale-[0.96] translate-y-1";

/** Keyboard focus, the same ring everywhere. */
export const FOCUS_RING = "focus-visible:ring-2 focus-visible:ring-ring";

/** A control that only shows under the group's pointer — or its own keyboard focus, so a
 * control Tab reaches never stays invisible while it holds the ring. */
export const HOVER_REVEAL = "opacity-0 group-hover:opacity-100 focus-visible:opacity-100";

/** The feedback of anything pressable: smooth color & micro-scale press. */
export const PRESS = "transition duration-150 ease-out-quint motion-reduce:transition-none";
export const PRESS_SCALE = "active:scale-[0.97] disabled:active:scale-100 motion-reduce:active:scale-100";

/** Modern hairline + shadow photography input field recipe. */
export const FIELD_SURFACE =
  "border-[0.5px] border-hairline bg-background shadow-field transition-all duration-200 ease-out-quint hover:border-hairline-hover focus:border-hairline-focus focus-within:border-hairline-focus dark:border-hairline dark:bg-sunken/65 dark:shadow-field-dark";

/** Shared elevated card surface for Settings groups and inspector cards. */
export const SETTING_CARD_SURFACE =
  "rounded-2xl corner-squircle border-[0.5px] border-hairline bg-card shadow-sidebar-row dark:shadow-none";

/** Translucent variant of `SETTING_CARD_SURFACE` used over a frosted wallpaper stage. */
export const SETTING_CARD_WALLPAPER_SURFACE =
  "rounded-2xl corner-squircle border-[0.5px] border-hairline bg-card/92 shadow-sidebar-row dark:bg-card/88 dark:shadow-none";

export const settingCardSurface = (hasWallpaper = false) =>
  hasWallpaper ? SETTING_CARD_WALLPAPER_SURFACE : SETTING_CARD_SURFACE;

/** Modern hairline + Liquid Glass + multi-layer photographic ambient shadow for the floating composer. */
export const COMPOSER_SURFACE = `border-[0.5px] border-hairline ${surfaceForOs(GLASS_SURFACE_WASH.composer)} shadow-composer transition-all duration-220 ease-out-quint hover:border-hairline-hover focus-within:border-hairline-focus focus-within:shadow-composer-focus dark:shadow-composer-dark dark:hover:border-hairline-hover dark:focus-within:border-hairline-focus dark:focus-within:shadow-composer-dark-focus motion-reduce:transition-none`;

/** Tucked tray surface (attachments, form resume bar) rising from behind the composer's top edge. */
export const COMPOSER_TRAY_SURFACE = `border-[0.5px] border-b-0 border-hairline ${surfaceForOs(GLASS_SURFACE_WASH.composerTray)}`;

/** Where the wallpaper laid under the whole window can be frosted — everywhere
 * but Linux, which draws no backdrop filter: there the sidebar keeps its solid
 * fill and a conversation its solid page, and the wallpaper shows where it is
 * shown plain (the empty chat). (`withinWindow` vibrancy cannot see nsh's
 * drawn views, so the frost is `backdropFilter`-based.) */
export const WALLPAPER_FROST = platform.os !== "linux";

/** The sidebar's frost over the wallpaper: light enough that the wallpaper's
 * shapes survive, under a theme tint keeping rows legible. */
export const SIDEBAR_GLASS: ViewStyle = {
  backdropFilter: "blur(18px) saturate(170%)",
};

/** A conversation's page over the wallpaper: the sidebar's frost again, so the
 * two read as one sheet of glass — under the page's own wash, which takes it
 * into the page below the title bar. */
export const PAGE_GLASS: ViewStyle = {
  backdropFilter: "blur(22px) saturate(170%)",
};

/** A row in a list or menu: hover and keyboard highlight share one look. */
export const ROW = `h-8 flex-row items-center gap-2 rounded-md corner-squircle px-2 ${PRESS} hover:bg-accent focus-visible:bg-accent active:bg-accent`;

/** Text roles. */
export const LABEL = "text-base text-foreground";
export const SECONDARY = "text-sm text-muted-foreground";
export const CAPTION = "text-xs text-subtle";
