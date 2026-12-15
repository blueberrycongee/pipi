import type { Theme } from "nsh";
import themeJson from "../theme.json";

/** The six studio surface palettes pipi offers. */
export const THEME_PRESETS = ["default", "paper", "graphite", "nord", "tokyo", "catppuccin"] as const;
export type ThemePreset = (typeof THEME_PRESETS)[number];

/** The seven independently selectable accent colors; `"auto"` follows the active palette. */
export const ACCENT_COLORS = ["cobalt", "frost", "violet", "rose", "terracotta", "emerald", "graphite"] as const;
export type AccentColor = (typeof ACCENT_COLORS)[number];
export type AccentChoice = AccentColor | "auto";

export function isThemePreset(value: unknown): value is ThemePreset {
  return typeof value === "string" && (THEME_PRESETS as readonly string[]).includes(value);
}

export function isAccentColor(value: unknown): value is AccentColor {
  return typeof value === "string" && (ACCENT_COLORS as readonly string[]).includes(value);
}

export function isAccentChoice(value: unknown): value is AccentChoice {
  return value === "auto" || isAccentColor(value);
}

type ThemeVars = Record<string, string>;
type DualThemeVars = { light: ThemeVars; dark: ThemeVars };

type SurfaceModeSpec = {
  background: string;
  sidebar: string;
  card: string;
  popover: string;
  secondary: string;
  sunken: string;
  foreground: string;
  mutedForeground: string;
  subtle: string;
  accent: string;
  border: string;
  input: string;
  hairlineHover: string;
  hairlineFocus: string;
  smsIncoming: string;
  smsIncomingCode: string;
};

/**
 * Expands one palette mode's compact spec into every neutral surface token it
 * owns. Brand-bearing foregrounds (`primary-*`, `sidebar-primary-*`) are not
 * neutral surface tokens: they belong to the accent overlay below.
 */
function surfaceMode(spec: SurfaceModeSpec): ThemeVars {
  return {
    background: spec.background,
    foreground: spec.foreground,
    card: spec.card,
    "card-foreground": spec.foreground,
    popover: spec.popover,
    "popover-foreground": spec.foreground,
    secondary: spec.secondary,
    "secondary-foreground": spec.foreground,
    muted: spec.secondary,
    "muted-foreground": spec.mutedForeground,
    accent: spec.accent,
    "accent-foreground": spec.foreground,
    border: spec.border,
    input: spec.input,
    hairline: spec.input,
    "hairline-hover": spec.hairlineHover,
    "hairline-focus": spec.hairlineFocus,
    sidebar: spec.sidebar,
    "sidebar-foreground": spec.foreground,
    "sidebar-accent": spec.accent,
    "sidebar-accent-foreground": spec.foreground,
    "sidebar-border": spec.border,
    subtle: spec.subtle,
    sunken: spec.sunken,
    "sms-incoming": spec.smsIncoming,
    "sms-incoming-code": spec.smsIncomingCode,
  };
}

function surface(light: SurfaceModeSpec, dark: SurfaceModeSpec): DualThemeVars {
  return { light: surfaceMode(light), dark: surfaceMode(dark) };
}

type AccentModeSpec = {
  brand: string;
  brandForeground: string;
  brandText: string;
  brandSoft: string;
  ring: string;
  sidebarRing: string;
  smsOutgoingCode: string;
  smsOutgoingCodeBlock: string;
};

/** Expands one accent mode into the twelve tokens whose polarity must follow the active appearance. */
function accentMode(spec: AccentModeSpec): ThemeVars {
  return {
    brand: spec.brand,
    "brand-foreground": spec.brandForeground,
    primary: spec.brand,
    "primary-foreground": spec.brandForeground,
    "sidebar-primary": spec.brand,
    "sidebar-primary-foreground": spec.brandForeground,
    ring: spec.ring,
    "sidebar-ring": spec.sidebarRing,
    "brand-soft": spec.brandSoft,
    "brand-text": spec.brandText,
    "sms-outgoing-code": spec.smsOutgoingCode,
    "sms-outgoing-code-block": spec.smsOutgoingCodeBlock,
  };
}

function accent(light: AccentModeSpec, dark: AccentModeSpec): DualThemeVars {
  return { light: accentMode(light), dark: accentMode(dark) };
}

const PAPER_SURFACE = surface(
  {
    background: "oklch(0.986 0.006 75)",
    sidebar: "oklch(0.956 0.009 74)",
    card: "oklch(0.996 0.004 75)",
    popover: "oklch(0.996 0.004 75)",
    secondary: "oklch(0.952 0.008 74)",
    sunken: "oklch(0.968 0.007 74)",
    foreground: "oklch(0.205 0.012 58)",
    mutedForeground: "oklch(0.485 0.012 62)",
    subtle: "oklch(0.625 0.01 64)",
    accent: "oklch(0.24 0.018 58 / 5.5%)",
    border: "oklch(0.24 0.018 58 / 8%)",
    input: "oklch(0.24 0.018 58 / 7.5%)",
    hairlineHover: "oklch(0.24 0.018 58 / 13%)",
    hairlineFocus: "oklch(0.24 0.018 58 / 19%)",
    smsIncoming: "oklch(0.934 0.01 74)",
    smsIncomingCode: "oklch(0.988 0.005 75 / 80%)",
  },
  {
    background: "oklch(0.188 0.008 62)",
    sidebar: "oklch(0.154 0.008 60)",
    card: "oklch(0.224 0.009 62)",
    popover: "oklch(0.242 0.01 62)",
    secondary: "oklch(0.252 0.009 62)",
    sunken: "oklch(0.162 0.008 60)",
    foreground: "oklch(0.92 0.008 74)",
    mutedForeground: "oklch(0.685 0.012 68)",
    subtle: "oklch(0.54 0.01 66)",
    accent: "oklch(0.98 0.01 75 / 6%)",
    border: "oklch(0.98 0.01 75 / 8%)",
    input: "oklch(0.98 0.01 75 / 9%)",
    hairlineHover: "oklch(0.98 0.01 75 / 14%)",
    hairlineFocus: "oklch(0.98 0.01 75 / 20%)",
    smsIncoming: "oklch(0.282 0.01 62)",
    smsIncomingCode: "oklch(0.188 0.008 62 / 78%)",
  },
);

const GRAPHITE_SURFACE = surface(
  {
    background: "oklch(1 0 0)",
    sidebar: "oklch(0.96 0 0)",
    card: "oklch(1 0 0)",
    popover: "oklch(1 0 0)",
    secondary: "oklch(0.958 0 0)",
    sunken: "oklch(0.972 0 0)",
    foreground: "oklch(0.165 0 0)",
    mutedForeground: "oklch(0.475 0 0)",
    subtle: "oklch(0.615 0 0)",
    accent: "oklch(0.2 0 0 / 5.5%)",
    border: "oklch(0.2 0 0 / 7.5%)",
    input: "oklch(0.2 0 0 / 7%)",
    hairlineHover: "oklch(0.2 0 0 / 12.5%)",
    hairlineFocus: "oklch(0.2 0 0 / 18%)",
    smsIncoming: "oklch(0.936 0 0)",
    smsIncomingCode: "oklch(0.99 0 0 / 80%)",
  },
  {
    background: "oklch(0.168 0 0)",
    sidebar: "oklch(0.136 0 0)",
    card: "oklch(0.206 0 0)",
    popover: "oklch(0.226 0 0)",
    secondary: "oklch(0.242 0 0)",
    sunken: "oklch(0.144 0 0)",
    foreground: "oklch(0.925 0 0)",
    mutedForeground: "oklch(0.675 0 0)",
    subtle: "oklch(0.525 0 0)",
    accent: "oklch(1 0 0 / 6%)",
    border: "oklch(1 0 0 / 8%)",
    input: "oklch(1 0 0 / 9%)",
    hairlineHover: "oklch(1 0 0 / 14.5%)",
    hairlineFocus: "oklch(1 0 0 / 21%)",
    smsIncoming: "oklch(0.268 0 0)",
    smsIncomingCode: "oklch(0.168 0 0 / 78%)",
  },
);

const NORD_SURFACE = surface(
  {
    background: "oklch(0.978 0.007 238)",
    sidebar: "oklch(0.948 0.011 238)",
    card: "oklch(0.992 0.004 238)",
    popover: "oklch(0.994 0.004 238)",
    secondary: "oklch(0.946 0.011 238)",
    sunken: "oklch(0.962 0.009 238)",
    foreground: "oklch(0.24 0.024 244)",
    mutedForeground: "oklch(0.495 0.02 242)",
    subtle: "oklch(0.625 0.016 240)",
    accent: "oklch(0.28 0.032 244 / 6%)",
    border: "oklch(0.28 0.032 244 / 8.5%)",
    input: "oklch(0.28 0.032 244 / 8%)",
    hairlineHover: "oklch(0.28 0.032 244 / 13.5%)",
    hairlineFocus: "oklch(0.28 0.032 244 / 19%)",
    smsIncoming: "oklch(0.928 0.013 238)",
    smsIncomingCode: "oklch(0.985 0.006 238 / 80%)",
  },
  {
    background: "oklch(0.224 0.02 246)",
    sidebar: "oklch(0.192 0.018 246)",
    card: "oklch(0.258 0.022 246)",
    popover: "oklch(0.276 0.023 246)",
    secondary: "oklch(0.286 0.023 246)",
    sunken: "oklch(0.202 0.019 246)",
    foreground: "oklch(0.922 0.01 238)",
    mutedForeground: "oklch(0.71 0.016 240)",
    subtle: "oklch(0.575 0.016 242)",
    accent: "oklch(0.92 0.018 238 / 6.5%)",
    border: "oklch(0.92 0.018 238 / 8.5%)",
    input: "oklch(0.92 0.018 238 / 9.5%)",
    hairlineHover: "oklch(0.92 0.018 238 / 15%)",
    hairlineFocus: "oklch(0.92 0.018 238 / 22%)",
    smsIncoming: "oklch(0.312 0.024 246)",
    smsIncomingCode: "oklch(0.224 0.02 246 / 78%)",
  },
);

const TOKYO_SURFACE = surface(
  {
    background: "oklch(0.976 0.008 268)",
    sidebar: "oklch(0.946 0.012 268)",
    card: "oklch(0.992 0.005 268)",
    popover: "oklch(0.994 0.005 268)",
    secondary: "oklch(0.944 0.012 268)",
    sunken: "oklch(0.96 0.01 268)",
    foreground: "oklch(0.218 0.026 268)",
    mutedForeground: "oklch(0.485 0.024 268)",
    subtle: "oklch(0.615 0.018 268)",
    accent: "oklch(0.26 0.04 268 / 6%)",
    border: "oklch(0.26 0.04 268 / 8.5%)",
    input: "oklch(0.26 0.04 268 / 8%)",
    hairlineHover: "oklch(0.26 0.04 268 / 13.5%)",
    hairlineFocus: "oklch(0.26 0.04 268 / 19%)",
    smsIncoming: "oklch(0.926 0.014 268)",
    smsIncomingCode: "oklch(0.985 0.006 268 / 80%)",
  },
  {
    background: "oklch(0.184 0.024 268)",
    sidebar: "oklch(0.152 0.022 268)",
    card: "oklch(0.22 0.026 268)",
    popover: "oklch(0.24 0.028 268)",
    secondary: "oklch(0.252 0.027 268)",
    sunken: "oklch(0.16 0.022 268)",
    foreground: "oklch(0.905 0.018 266)",
    mutedForeground: "oklch(0.685 0.022 268)",
    subtle: "oklch(0.545 0.02 268)",
    accent: "oklch(0.9 0.03 266 / 6.5%)",
    border: "oklch(0.9 0.03 266 / 8.5%)",
    input: "oklch(0.9 0.03 266 / 9.5%)",
    hairlineHover: "oklch(0.9 0.03 266 / 15%)",
    hairlineFocus: "oklch(0.9 0.03 266 / 22%)",
    smsIncoming: "oklch(0.278 0.028 268)",
    smsIncomingCode: "oklch(0.184 0.024 268 / 78%)",
  },
);

const CATPPUCCIN_SURFACE = surface(
  {
    background: "oklch(0.958 0.007 266)",
    sidebar: "oklch(0.932 0.01 268)",
    card: "oklch(0.978 0.005 266)",
    popover: "oklch(0.982 0.005 266)",
    secondary: "oklch(0.928 0.01 268)",
    sunken: "oklch(0.944 0.009 266)",
    foreground: "oklch(0.285 0.025 274)",
    mutedForeground: "oklch(0.51 0.022 274)",
    subtle: "oklch(0.635 0.018 274)",
    accent: "oklch(0.3 0.032 274 / 6%)",
    border: "oklch(0.3 0.032 274 / 8.5%)",
    input: "oklch(0.3 0.032 274 / 8%)",
    hairlineHover: "oklch(0.3 0.032 274 / 13.5%)",
    hairlineFocus: "oklch(0.3 0.032 274 / 19%)",
    smsIncoming: "oklch(0.914 0.012 268)",
    smsIncomingCode: "oklch(0.974 0.006 266 / 80%)",
  },
  {
    background: "oklch(0.205 0.022 278)",
    sidebar: "oklch(0.172 0.02 278)",
    card: "oklch(0.242 0.024 278)",
    popover: "oklch(0.26 0.025 278)",
    secondary: "oklch(0.272 0.025 278)",
    sunken: "oklch(0.182 0.02 278)",
    foreground: "oklch(0.908 0.02 274)",
    mutedForeground: "oklch(0.715 0.02 274)",
    subtle: "oklch(0.575 0.018 274)",
    accent: "oklch(0.92 0.024 274 / 6.5%)",
    border: "oklch(0.92 0.024 274 / 8.5%)",
    input: "oklch(0.92 0.024 274 / 9.5%)",
    hairlineHover: "oklch(0.92 0.024 274 / 15%)",
    hairlineFocus: "oklch(0.92 0.024 274 / 22%)",
    smsIncoming: "oklch(0.298 0.025 278)",
    smsIncomingCode: "oklch(0.205 0.022 278 / 78%)",
  },
);

export interface ThemePresetDef {
  id: ThemePreset;
  defaultAccent: AccentColor;
  /** Neutral surface overrides; `default` intentionally has none. */
  surfaces?: DualThemeVars;
  preview: {
    lightBackground: string;
    lightSidebar: string;
    darkBackground: string;
    darkSidebar: string;
  };
}

export const THEME_PRESET_DEFS: Record<ThemePreset, ThemePresetDef> = {
  default: {
    id: "default",
    defaultAccent: "cobalt",
    preview: { lightBackground: "#FFFFFF", lightSidebar: "#F3F4F6", darkBackground: "#131418", darkSidebar: "#0C0D10" },
  },
  paper: {
    id: "paper",
    defaultAccent: "terracotta",
    surfaces: PAPER_SURFACE,
    preview: { lightBackground: "#FAF8F5", lightSidebar: "#F1EDE7", darkBackground: "#161412", darkSidebar: "#0F0D0B" },
  },
  graphite: {
    id: "graphite",
    defaultAccent: "graphite",
    surfaces: GRAPHITE_SURFACE,
    preview: { lightBackground: "#FFFFFF", lightSidebar: "#F4F4F4", darkBackground: "#111111", darkSidebar: "#0A0A0A" },
  },
  nord: {
    id: "nord",
    defaultAccent: "frost",
    surfaces: NORD_SURFACE,
    preview: { lightBackground: "#F5F8FA", lightSidebar: "#EBF0F5", darkBackground: "#1D222B", darkSidebar: "#161A22" },
  },
  tokyo: {
    id: "tokyo",
    defaultAccent: "violet",
    surfaces: TOKYO_SURFACE,
    preview: { lightBackground: "#F6F6FA", lightSidebar: "#ECEEF6", darkBackground: "#141621", darkSidebar: "#0E1019" },
  },
  catppuccin: {
    id: "catppuccin",
    defaultAccent: "rose",
    surfaces: CATPPUCCIN_SURFACE,
    preview: { lightBackground: "#EFF1F5", lightSidebar: "#E6E9EF", darkBackground: "#1A1826", darkSidebar: "#13111C" },
  },
};

export interface AccentColorDef {
  id: AccentColor;
  vars: DualThemeVars;
  preview: { light: string; dark: string };
}

export const ACCENT_COLOR_DEFS: Record<AccentColor, AccentColorDef> = {
  cobalt: {
    id: "cobalt",
    preview: { light: "#4361EE", dark: "#4361EE" },
    vars: accent(
      {
        brand: "oklch(0.555 0.21 266)",
        brandForeground: "oklch(1 0 0)",
        brandText: "oklch(0.49 0.2 266)",
        brandSoft: "oklch(0.6 0.21 268 / 10%)",
        ring: "oklch(0.6 0.21 268 / 50%)",
        sidebarRing: "oklch(0.6 0.21 268 / 55%)",
        smsOutgoingCode: "oklch(0 0 0 / 18%)",
        smsOutgoingCodeBlock: "oklch(0 0 0 / 24%)",
      },
      {
        brand: "oklch(0.605 0.195 266)",
        brandForeground: "oklch(1 0 0)",
        brandText: "oklch(0.76 0.13 266)",
        brandSoft: "oklch(0.6 0.21 268 / 14%)",
        ring: "oklch(0.6 0.21 268 / 55%)",
        sidebarRing: "oklch(0.6 0.21 268 / 60%)",
        smsOutgoingCode: "oklch(0 0 0 / 18%)",
        smsOutgoingCodeBlock: "oklch(0 0 0 / 24%)",
      },
    ),
  },
  frost: {
    id: "frost",
    preview: { light: "#4F8EB3", dark: "#4F8EB3" },
    vars: accent(
      {
        brand: "oklch(0.56 0.115 236)",
        brandForeground: "oklch(1 0 0)",
        brandText: "oklch(0.47 0.115 236)",
        brandSoft: "oklch(0.58 0.115 236 / 11%)",
        ring: "oklch(0.58 0.115 236 / 50%)",
        sidebarRing: "oklch(0.58 0.115 236 / 55%)",
        smsOutgoingCode: "oklch(0 0 0 / 18%)",
        smsOutgoingCodeBlock: "oklch(0 0 0 / 24%)",
      },
      {
        brand: "oklch(0.64 0.115 232)",
        brandForeground: "oklch(0.16 0.015 242)",
        brandText: "oklch(0.77 0.1 230)",
        brandSoft: "oklch(0.64 0.115 232 / 15%)",
        ring: "oklch(0.64 0.115 232 / 55%)",
        sidebarRing: "oklch(0.64 0.115 232 / 60%)",
        smsOutgoingCode: "oklch(1 0 0 / 22%)",
        smsOutgoingCodeBlock: "oklch(1 0 0 / 28%)",
      },
    ),
  },
  violet: {
    id: "violet",
    preview: { light: "#7C6AF0", dark: "#7C6AF0" },
    vars: accent(
      {
        brand: "oklch(0.565 0.18 286)",
        brandForeground: "oklch(1 0 0)",
        brandText: "oklch(0.495 0.175 286)",
        brandSoft: "oklch(0.6 0.18 286 / 10%)",
        ring: "oklch(0.6 0.18 286 / 50%)",
        sidebarRing: "oklch(0.6 0.18 286 / 55%)",
        smsOutgoingCode: "oklch(0 0 0 / 18%)",
        smsOutgoingCodeBlock: "oklch(0 0 0 / 24%)",
      },
      {
        brand: "oklch(0.64 0.165 286)",
        brandForeground: "oklch(1 0 0)",
        brandText: "oklch(0.78 0.125 286)",
        brandSoft: "oklch(0.64 0.165 286 / 15%)",
        ring: "oklch(0.64 0.165 286 / 55%)",
        sidebarRing: "oklch(0.64 0.165 286 / 60%)",
        smsOutgoingCode: "oklch(0 0 0 / 18%)",
        smsOutgoingCodeBlock: "oklch(0 0 0 / 24%)",
      },
    ),
  },
  rose: {
    id: "rose",
    preview: { light: "#C86A8A", dark: "#C86A8A" },
    vars: accent(
      {
        brand: "oklch(0.575 0.145 358)",
        brandForeground: "oklch(1 0 0)",
        brandText: "oklch(0.5 0.145 358)",
        brandSoft: "oklch(0.6 0.145 358 / 10%)",
        ring: "oklch(0.6 0.145 358 / 50%)",
        sidebarRing: "oklch(0.6 0.145 358 / 55%)",
        smsOutgoingCode: "oklch(0 0 0 / 18%)",
        smsOutgoingCodeBlock: "oklch(0 0 0 / 24%)",
      },
      {
        brand: "oklch(0.665 0.135 356)",
        brandForeground: "oklch(0.17 0.015 356)",
        brandText: "oklch(0.79 0.11 356)",
        brandSoft: "oklch(0.665 0.135 356 / 15%)",
        ring: "oklch(0.665 0.135 356 / 55%)",
        sidebarRing: "oklch(0.665 0.135 356 / 60%)",
        smsOutgoingCode: "oklch(1 0 0 / 22%)",
        smsOutgoingCodeBlock: "oklch(1 0 0 / 28%)",
      },
    ),
  },
  terracotta: {
    id: "terracotta",
    preview: { light: "#C96A4B", dark: "#C96A4B" },
    vars: accent(
      {
        brand: "oklch(0.585 0.135 38)",
        brandForeground: "oklch(1 0 0)",
        brandText: "oklch(0.505 0.135 38)",
        brandSoft: "oklch(0.62 0.135 38 / 11%)",
        ring: "oklch(0.62 0.135 38 / 50%)",
        sidebarRing: "oklch(0.62 0.135 38 / 55%)",
        smsOutgoingCode: "oklch(0 0 0 / 18%)",
        smsOutgoingCodeBlock: "oklch(0 0 0 / 24%)",
      },
      {
        brand: "oklch(0.675 0.13 40)",
        brandForeground: "oklch(0.16 0.015 40)",
        brandText: "oklch(0.79 0.11 42)",
        brandSoft: "oklch(0.675 0.13 40 / 15%)",
        ring: "oklch(0.675 0.13 40 / 55%)",
        sidebarRing: "oklch(0.675 0.13 40 / 60%)",
        smsOutgoingCode: "oklch(1 0 0 / 22%)",
        smsOutgoingCodeBlock: "oklch(1 0 0 / 28%)",
      },
    ),
  },
  emerald: {
    id: "emerald",
    preview: { light: "#2F8F6B", dark: "#2F8F6B" },
    vars: accent(
      {
        brand: "oklch(0.545 0.125 162)",
        brandForeground: "oklch(1 0 0)",
        brandText: "oklch(0.46 0.125 162)",
        brandSoft: "oklch(0.58 0.125 162 / 10%)",
        ring: "oklch(0.58 0.125 162 / 50%)",
        sidebarRing: "oklch(0.58 0.125 162 / 55%)",
        smsOutgoingCode: "oklch(0 0 0 / 18%)",
        smsOutgoingCodeBlock: "oklch(0 0 0 / 24%)",
      },
      {
        brand: "oklch(0.655 0.125 162)",
        brandForeground: "oklch(0.15 0.018 162)",
        brandText: "oklch(0.78 0.11 162)",
        brandSoft: "oklch(0.655 0.125 162 / 15%)",
        ring: "oklch(0.655 0.125 162 / 55%)",
        sidebarRing: "oklch(0.655 0.125 162 / 60%)",
        smsOutgoingCode: "oklch(1 0 0 / 22%)",
        smsOutgoingCodeBlock: "oklch(1 0 0 / 28%)",
      },
    ),
  },
  graphite: {
    id: "graphite",
    preview: { light: "#2A2A2D", dark: "#E5E5EA" },
    vars: accent(
      {
        brand: "oklch(0.22 0 0)",
        brandForeground: "oklch(0.99 0 0)",
        brandText: "oklch(0.24 0 0)",
        brandSoft: "oklch(0.22 0 0 / 8%)",
        ring: "oklch(0.25 0 0 / 35%)",
        sidebarRing: "oklch(0.25 0 0 / 40%)",
        smsOutgoingCode: "oklch(1 0 0 / 11%)",
        smsOutgoingCodeBlock: "oklch(1 0 0 / 11%)",
      },
      {
        brand: "oklch(0.92 0 0)",
        brandForeground: "oklch(0.15 0 0)",
        brandText: "oklch(0.9 0 0)",
        brandSoft: "oklch(1 0 0 / 12%)",
        ring: "oklch(1 0 0 / 40%)",
        sidebarRing: "oklch(1 0 0 / 45%)",
        smsOutgoingCode: "oklch(0 0 0 / 8%)",
        smsOutgoingCodeBlock: "oklch(0 0 0 / 8%)",
      },
    ),
  },
};

/** The accent actually shown for a palette when the user's choice is `"auto"`. */
export function resolveAccentColor(preset: ThemePreset, accent: AccentChoice): AccentColor {
  return accent === "auto" ? THEME_PRESET_DEFS[preset].defaultAccent : accent;
}

export type RgbTuple = readonly [number, number, number];

export interface ShaderPaletteRgb {
  paper: RgbTuple;
  accent: RgbTuple;
  ink: RgbTuple;
}

// Calibrated straight-sRGB (0..1) triples derived directly from each palette's
// `oklch` `background` and `foreground` tokens so procedural `<Shader>` presets
// and `<Canvas>` thumbnails blend seamlessly with `PaneVeil` in both appearances.
const SHADER_SURFACE_RGB: Record<
  ThemePreset,
  {
    light: { paper: RgbTuple; ink: RgbTuple };
    dark: { paper: RgbTuple; ink: RgbTuple };
  }
> = {
  default: {
    light: { paper: [1, 1, 1], ink: [0.0618, 0.0736, 0.0947] },
    dark: { paper: [0.0657, 0.0726, 0.0849], ink: [0.8823, 0.8898, 0.903] },
  },
  paper: {
    light: { paper: [0.9915, 0.98, 0.9649], ink: [0.1078, 0.0858, 0.0699] },
    dark: { paper: [0.0864, 0.0729, 0.0618], ink: [0.9089, 0.8934, 0.8738] },
  },
  graphite: {
    light: { paper: [1, 1, 1], ink: [0.0559, 0.0559, 0.0559] },
    dark: { paper: [0.0585, 0.0585, 0.0585], ink: [0.902, 0.902, 0.902] },
  },
  nord: {
    light: { paper: [0.9553, 0.9747, 0.9882], ink: [0.0838, 0.1279, 0.1644] },
    dark: { paper: [0.0777, 0.1119, 0.1427], ink: [0.8759, 0.9032, 0.9223] },
  },
  tokyo: {
    light: { paper: [0.9594, 0.9687, 0.991], ink: [0.0819, 0.1009, 0.1504] },
    dark: { paper: [0.0542, 0.0709, 0.1147], ink: [0.8547, 0.8771, 0.9258] },
  },
  catppuccin: {
    light: { paper: [0.9364, 0.9453, 0.9646], ink: [0.1493, 0.1621, 0.2145] },
    dark: { paper: [0.0811, 0.0872, 0.1302], ink: [0.8633, 0.8784, 0.9348] },
  },
};

// Calibrated straight-sRGB (0..1) triples derived from each accent's `oklch`
// `brand` token in light and dark modes (capturing dark-mode luminance lift).
const SHADER_ACCENT_RGB: Record<AccentColor, { light: RgbTuple; dark: RgbTuple }> = {
  cobalt: { light: [0.2213, 0.3927, 0.9234], dark: [0.2903, 0.4654, 0.9589] },
  frost: { light: [0.0787, 0.4922, 0.6839], dark: [0.1831, 0.5944, 0.7752] },
  violet: { light: [0.4424, 0.3702, 0.8497], dark: [0.525, 0.4738, 0.9187] },
  rose: { light: [0.727, 0.3064, 0.4723], dark: [0.828, 0.4297, 0.5895] },
  terracotta: { light: [0.7422, 0.3556, 0.2344], dark: [0.8517, 0.4726, 0.3386] },
  emerald: { light: [0, 0.5247, 0.3493], dark: [0.2052, 0.6586, 0.474] },
  graphite: { light: [0.104, 0.104, 0.104], dark: [0.8956, 0.8956, 0.8956] },
};

/**
 * Single source of truth for procedural `<Shader>` and `<Canvas>` wallpaper
 * palettes, returning straight sRGB (`0..1`) triples for paper, accent, and ink.
 */
export function resolveShaderPaletteRgb(
  preset: ThemePreset,
  accent: AccentChoice,
  dark: boolean,
): ShaderPaletteRgb {
  const mode = dark ? "dark" : "light";
  const surface = SHADER_SURFACE_RGB[preset][mode];
  const resolvedAccent = SHADER_ACCENT_RGB[resolveAccentColor(preset, accent)][mode];
  return {
    paper: surface.paper,
    accent: resolvedAccent,
    ink: surface.ink,
  };
}

export interface MiniWindowPreviewColors {
  canvas: string;
  sidebar: string;
  accent: string;
  divider: string;
  bubble: string;
  line: string;
  lineStrong: string;
  composer: string;
  composerBorder: string;
  traffic: readonly [string, string, string];
  avatars: readonly [string, string];
  seam: string;
}

/** Resolved preview swatch colors for `<Canvas>` miniature window thumbnails. */
export function resolveMiniWindowPreview(preset: ThemePreset, accent: AccentChoice, dark: boolean): MiniWindowPreviewColors {
  const def = THEME_PRESET_DEFS[preset];
  const resolvedAccent = ACCENT_COLOR_DEFS[resolveAccentColor(preset, accent)].preview;
  return {
    canvas: dark ? def.preview.darkBackground : def.preview.lightBackground,
    sidebar: dark ? def.preview.darkSidebar : def.preview.lightSidebar,
    accent: dark ? resolvedAccent.dark : resolvedAccent.light,
    divider: dark ? "rgba(255, 255, 255, 0.10)" : "rgba(15, 23, 42, 0.08)",
    bubble: dark ? "rgba(255, 255, 255, 0.11)" : "rgba(15, 23, 42, 0.07)",
    line: dark ? "rgba(255, 255, 255, 0.20)" : "rgba(15, 23, 42, 0.15)",
    lineStrong: dark ? "rgba(255, 255, 255, 0.34)" : "rgba(15, 23, 42, 0.24)",
    composer: dark ? "rgba(255, 255, 255, 0.07)" : "rgba(255, 255, 255, 0.94)",
    composerBorder: dark ? "rgba(255, 255, 255, 0.14)" : "rgba(15, 23, 42, 0.10)",
    traffic: dark ? ["#FF5F57", "#FEBC2E", "#28C840"] : ["#FF5F57", "#FEBC2E", "#28C840"],
    avatars: dark ? ["#E48A7A", "#4F8EB3"] : ["#E48A7A", "#4F8EB3"],
    seam: "rgba(255, 255, 255, 0.36)",
  };
}

/**
 * Resolves the whole runtime theme for a palette/accent pair. `undefined` is
 * the deliberate zero-cost answer for the built-in look (`default` + `auto`);
 * wallpaper tinting, when already resolved by the caller, always wins.
 */
export function resolveActiveTheme(
  preset: ThemePreset,
  accent: AccentChoice,
  wallpaperTintedTheme?: Theme | null,
): Theme | undefined {
  if (wallpaperTintedTheme) return wallpaperTintedTheme;
  if (preset === "default" && accent === "auto") return undefined;

  const palette = THEME_PRESET_DEFS[preset];
  const accentDef = ACCENT_COLOR_DEFS[resolveAccentColor(preset, accent)];
  const baseTheme = themeJson.cssVars.theme as Record<string, string>;
  const baseLight = themeJson.cssVars.light as ThemeVars;
  const baseDark = themeJson.cssVars.dark as ThemeVars;

  return {
    cssVars: {
      theme: {
        ...baseTheme,
        brand: accentDef.vars.light.brand!,
        "brand-foreground": accentDef.vars.light["brand-foreground"]!,
      },
      light: {
        ...baseLight,
        ...(palette.surfaces?.light ?? {}),
        ...accentDef.vars.light,
      },
      dark: {
        ...baseDark,
        ...(palette.surfaces?.dark ?? {}),
        ...accentDef.vars.dark,
      },
    },
  };
}
