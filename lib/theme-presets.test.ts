// Studio palette/accent generation and preference behaviour.
//
//   nsh test lib/theme-presets.test.ts
import { setTheme, Storage } from "nsh";
import type { Theme } from "nsh";
import { expect, test } from "nsh/test";
import themeJson from "../theme.json";
import {
  ACCENT_COLORS,
  isAccentColor,
  isThemePreset,
  resolveAccentColor,
  resolveActiveTheme,
  resolveShaderPaletteRgb,
  THEME_PRESETS,
  type AccentColor,
  type ThemePreset,
} from "./theme-presets";
import {
  accentColor,
  flushPrefsNow,
  loadPrefs,
  setAccentColor,
  setThemePreset,
  setWallpaperThemeColorsPref,
  themePreset,
  wallpaper,
  wallpaperThemeColors,
} from "../store/prefs";

const ACCENT_TOKEN_KEYS = [
  "brand",
  "brand-foreground",
  "primary",
  "primary-foreground",
  "sidebar-primary",
  "sidebar-primary-foreground",
  "ring",
  "sidebar-ring",
  "brand-soft",
  "brand-text",
  "sms-outgoing-code",
  "sms-outgoing-code-block",
] as const;

const NEUTRAL_TOKEN_KEYS = [
  "background",
  "foreground",
  "card",
  "card-foreground",
  "popover",
  "popover-foreground",
  "secondary",
  "secondary-foreground",
  "muted",
  "muted-foreground",
  "accent",
  "accent-foreground",
  "border",
  "input",
  "hairline",
  "hairline-hover",
  "hairline-focus",
  "sidebar",
  "sidebar-foreground",
  "sidebar-accent",
  "sidebar-accent-foreground",
  "sidebar-border",
  "subtle",
  "sunken",
  "sms-incoming",
  "sms-incoming-code",
] as const;

type Mode = "light" | "dark";
type SurfaceSpec = {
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

function expandSurface(spec: SurfaceSpec): Record<(typeof NEUTRAL_TOKEN_KEYS)[number], string> {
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

type AccentSpec = {
  brand: string;
  brandForeground: string;
  brandText: string;
  brandSoft: string;
  ring: string;
  sidebarRing: string;
  smsOutgoingCode: string;
  smsOutgoingCodeBlock: string;
};

function expandAccent(spec: AccentSpec): Record<(typeof ACCENT_TOKEN_KEYS)[number], string> {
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

const SURFACES: Partial<Record<ThemePreset, Record<Mode, SurfaceSpec>>> = {
  paper: {
    light: {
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
    dark: {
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
  },
  graphite: {
    light: {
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
    dark: {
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
  },
  nord: {
    light: {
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
    dark: {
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
  },
  tokyo: {
    light: {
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
    dark: {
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
  },
  catppuccin: {
    light: {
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
    dark: {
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
  },
};

const ACCENTS: Record<AccentColor, Record<Mode, AccentSpec>> = {
  cobalt: {
    light: {
      brand: "oklch(0.555 0.21 266)",
      brandForeground: "oklch(1 0 0)",
      brandText: "oklch(0.49 0.2 266)",
      brandSoft: "oklch(0.6 0.21 268 / 10%)",
      ring: "oklch(0.6 0.21 268 / 50%)",
      sidebarRing: "oklch(0.6 0.21 268 / 55%)",
      smsOutgoingCode: "oklch(0 0 0 / 18%)",
      smsOutgoingCodeBlock: "oklch(0 0 0 / 24%)",
    },
    dark: {
      brand: "oklch(0.605 0.195 266)",
      brandForeground: "oklch(1 0 0)",
      brandText: "oklch(0.76 0.13 266)",
      brandSoft: "oklch(0.6 0.21 268 / 14%)",
      ring: "oklch(0.6 0.21 268 / 55%)",
      sidebarRing: "oklch(0.6 0.21 268 / 60%)",
      smsOutgoingCode: "oklch(0 0 0 / 18%)",
      smsOutgoingCodeBlock: "oklch(0 0 0 / 24%)",
    },
  },
  frost: {
    light: {
      brand: "oklch(0.56 0.115 236)",
      brandForeground: "oklch(1 0 0)",
      brandText: "oklch(0.47 0.115 236)",
      brandSoft: "oklch(0.58 0.115 236 / 11%)",
      ring: "oklch(0.58 0.115 236 / 50%)",
      sidebarRing: "oklch(0.58 0.115 236 / 55%)",
      smsOutgoingCode: "oklch(0 0 0 / 18%)",
      smsOutgoingCodeBlock: "oklch(0 0 0 / 24%)",
    },
    dark: {
      brand: "oklch(0.64 0.115 232)",
      brandForeground: "oklch(0.16 0.015 242)",
      brandText: "oklch(0.77 0.1 230)",
      brandSoft: "oklch(0.64 0.115 232 / 15%)",
      ring: "oklch(0.64 0.115 232 / 55%)",
      sidebarRing: "oklch(0.64 0.115 232 / 60%)",
      smsOutgoingCode: "oklch(1 0 0 / 22%)",
      smsOutgoingCodeBlock: "oklch(1 0 0 / 28%)",
    },
  },
  violet: {
    light: {
      brand: "oklch(0.565 0.18 286)",
      brandForeground: "oklch(1 0 0)",
      brandText: "oklch(0.495 0.175 286)",
      brandSoft: "oklch(0.6 0.18 286 / 10%)",
      ring: "oklch(0.6 0.18 286 / 50%)",
      sidebarRing: "oklch(0.6 0.18 286 / 55%)",
      smsOutgoingCode: "oklch(0 0 0 / 18%)",
      smsOutgoingCodeBlock: "oklch(0 0 0 / 24%)",
    },
    dark: {
      brand: "oklch(0.64 0.165 286)",
      brandForeground: "oklch(1 0 0)",
      brandText: "oklch(0.78 0.125 286)",
      brandSoft: "oklch(0.64 0.165 286 / 15%)",
      ring: "oklch(0.64 0.165 286 / 55%)",
      sidebarRing: "oklch(0.64 0.165 286 / 60%)",
      smsOutgoingCode: "oklch(0 0 0 / 18%)",
      smsOutgoingCodeBlock: "oklch(0 0 0 / 24%)",
    },
  },
  rose: {
    light: {
      brand: "oklch(0.575 0.145 358)",
      brandForeground: "oklch(1 0 0)",
      brandText: "oklch(0.5 0.145 358)",
      brandSoft: "oklch(0.6 0.145 358 / 10%)",
      ring: "oklch(0.6 0.145 358 / 50%)",
      sidebarRing: "oklch(0.6 0.145 358 / 55%)",
      smsOutgoingCode: "oklch(0 0 0 / 18%)",
      smsOutgoingCodeBlock: "oklch(0 0 0 / 24%)",
    },
    dark: {
      brand: "oklch(0.665 0.135 356)",
      brandForeground: "oklch(0.17 0.015 356)",
      brandText: "oklch(0.79 0.11 356)",
      brandSoft: "oklch(0.665 0.135 356 / 15%)",
      ring: "oklch(0.665 0.135 356 / 55%)",
      sidebarRing: "oklch(0.665 0.135 356 / 60%)",
      smsOutgoingCode: "oklch(1 0 0 / 22%)",
      smsOutgoingCodeBlock: "oklch(1 0 0 / 28%)",
    },
  },
  terracotta: {
    light: {
      brand: "oklch(0.585 0.135 38)",
      brandForeground: "oklch(1 0 0)",
      brandText: "oklch(0.505 0.135 38)",
      brandSoft: "oklch(0.62 0.135 38 / 11%)",
      ring: "oklch(0.62 0.135 38 / 50%)",
      sidebarRing: "oklch(0.62 0.135 38 / 55%)",
      smsOutgoingCode: "oklch(0 0 0 / 18%)",
      smsOutgoingCodeBlock: "oklch(0 0 0 / 24%)",
    },
    dark: {
      brand: "oklch(0.675 0.13 40)",
      brandForeground: "oklch(0.16 0.015 40)",
      brandText: "oklch(0.79 0.11 42)",
      brandSoft: "oklch(0.675 0.13 40 / 15%)",
      ring: "oklch(0.675 0.13 40 / 55%)",
      sidebarRing: "oklch(0.675 0.13 40 / 60%)",
      smsOutgoingCode: "oklch(1 0 0 / 22%)",
      smsOutgoingCodeBlock: "oklch(1 0 0 / 28%)",
    },
  },
  emerald: {
    light: {
      brand: "oklch(0.545 0.125 162)",
      brandForeground: "oklch(1 0 0)",
      brandText: "oklch(0.46 0.125 162)",
      brandSoft: "oklch(0.58 0.125 162 / 10%)",
      ring: "oklch(0.58 0.125 162 / 50%)",
      sidebarRing: "oklch(0.58 0.125 162 / 55%)",
      smsOutgoingCode: "oklch(0 0 0 / 18%)",
      smsOutgoingCodeBlock: "oklch(0 0 0 / 24%)",
    },
    dark: {
      brand: "oklch(0.655 0.125 162)",
      brandForeground: "oklch(0.15 0.018 162)",
      brandText: "oklch(0.78 0.11 162)",
      brandSoft: "oklch(0.655 0.125 162 / 15%)",
      ring: "oklch(0.655 0.125 162 / 55%)",
      sidebarRing: "oklch(0.655 0.125 162 / 60%)",
      smsOutgoingCode: "oklch(1 0 0 / 22%)",
      smsOutgoingCodeBlock: "oklch(1 0 0 / 28%)",
    },
  },
  graphite: {
    light: {
      brand: "oklch(0.22 0 0)",
      brandForeground: "oklch(0.99 0 0)",
      brandText: "oklch(0.24 0 0)",
      brandSoft: "oklch(0.22 0 0 / 8%)",
      ring: "oklch(0.25 0 0 / 35%)",
      sidebarRing: "oklch(0.25 0 0 / 40%)",
      smsOutgoingCode: "oklch(1 0 0 / 11%)",
      smsOutgoingCodeBlock: "oklch(1 0 0 / 11%)",
    },
    dark: {
      brand: "oklch(0.92 0 0)",
      brandForeground: "oklch(0.15 0 0)",
      brandText: "oklch(0.9 0 0)",
      brandSoft: "oklch(1 0 0 / 12%)",
      ring: "oklch(1 0 0 / 40%)",
      sidebarRing: "oklch(1 0 0 / 45%)",
      smsOutgoingCode: "oklch(0 0 0 / 8%)",
      smsOutgoingCodeBlock: "oklch(0 0 0 / 8%)",
    },
  },
};

function mustTheme(theme: Theme | undefined): Theme {
  expect(theme).toBeDefined();
  if (!theme) throw new Error("expected a concrete theme");
  return theme;
}

test("theme preset and accent constants validate exactly the designed ids", () => {
  expect(THEME_PRESETS).toEqual(["default", "paper", "graphite", "nord", "tokyo", "catppuccin"]);
  expect(ACCENT_COLORS).toEqual(["cobalt", "frost", "violet", "rose", "terracotta", "emerald", "graphite"]);
  for (const preset of THEME_PRESETS) expect(isThemePreset(preset)).toBe(true);
  for (const accent of ACCENT_COLORS) expect(isAccentColor(accent)).toBe(true);
  expect(isThemePreset("mocha")).toBe(false);
  expect(isThemePreset(undefined)).toBe(false);
  expect(isAccentColor("auto")).toBe(false);
  expect(isAccentColor("orange")).toBe(false);
});

test("default plus auto is a zero-cover theme, and wallpaper tinting has absolute precedence", () => {
  expect(resolveActiveTheme("default", "auto")).toBeUndefined();
  const wallpaperTheme: Theme = { cssVars: { light: { background: "#123456" }, dark: { background: "#102030" } } };
  expect(resolveActiveTheme("default", "auto", wallpaperTheme)).toBe(wallpaperTheme);
  expect(resolveActiveTheme("tokyo", "rose", wallpaperTheme)).toBe(wallpaperTheme);
});

test("each palette generates its specified neutral light and dark surface tokens", () => {
  const defaultTheme = mustTheme(resolveActiveTheme("default", "cobalt"));
  for (const mode of ["light", "dark"] as const) {
    const base = themeJson.cssVars[mode] as Record<string, string>;
    const vars = defaultTheme.cssVars[mode]!;
    for (const key of NEUTRAL_TOKEN_KEYS) expect(vars[key]).toBe(base[key]);
  }

  for (const [preset, modes] of Object.entries(SURFACES) as [ThemePreset, Record<Mode, SurfaceSpec>][]) {
    const theme = mustTheme(resolveActiveTheme(preset, "auto"));
    for (const mode of ["light", "dark"] as const) {
      const expected = expandSurface(modes[mode]);
      const vars = theme.cssVars[mode]!;
      for (const key of NEUTRAL_TOKEN_KEYS) expect(vars[key]).toBe(expected[key]);
      // Semantic alerts and agent identity colors are not palette-owned and stay stable.
      expect(vars["destructive"]).toBe((themeJson.cssVars[mode] as Record<string, string>)["destructive"]);
      expect(vars["success"]).toBe((themeJson.cssVars[mode] as Record<string, string>)["success"]);
      expect(vars["warning"]).toBe((themeJson.cssVars[mode] as Record<string, string>)["warning"]);
      expect(vars["agent-qwen"]).toBe((themeJson.cssVars[mode] as Record<string, string>)["agent-qwen"]);
    }
  }
});

test("palette defaults resolve to the designed accent and explicit accents override them", () => {
  expect(resolveAccentColor("default", "auto")).toBe("cobalt");
  expect(resolveAccentColor("paper", "auto")).toBe("terracotta");
  expect(resolveAccentColor("graphite", "auto")).toBe("graphite");
  expect(resolveAccentColor("nord", "auto")).toBe("frost");
  expect(resolveAccentColor("tokyo", "auto")).toBe("violet");
  expect(resolveAccentColor("catppuccin", "auto")).toBe("rose");
  expect(resolveAccentColor("paper", "cobalt")).toBe("cobalt");
});

test("every accent writes all twelve brand tokens in both appearances with the specified polarity", () => {
  for (const accent of ACCENT_COLORS) {
    const theme = mustTheme(resolveActiveTheme("default", accent));
    for (const mode of ["light", "dark"] as const) {
      const expected = expandAccent(ACCENTS[accent][mode]);
      const vars = theme.cssVars[mode]!;
      for (const key of ACCENT_TOKEN_KEYS) {
        expect(vars[key]).toBe(expected[key]);
        expect(String(vars[key]).startsWith("var(")).toBe(false);
      }
    }
  }

  const graphite = mustTheme(resolveActiveTheme("graphite", "auto"));
  expect(graphite.cssVars.light?.brand).toBe("oklch(0.22 0 0)");
  expect(graphite.cssVars.light?.["brand-foreground"]).toBe("oklch(0.99 0 0)");
  expect(graphite.cssVars.dark?.brand).toBe("oklch(0.92 0 0)");
  expect(graphite.cssVars.dark?.["brand-foreground"]).toBe("oklch(0.15 0 0)");
});

function parseOklchColor(value: string): { L: number; C: number; H: number; A: number } {
  const m = /^oklch\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+)(%?))?\s*\)$/.exec(value.trim());
  if (!m) throw new Error(`Expected oklch() color, got: ${value}`);
  const A = m[4] === undefined ? 1 : m[5] === "%" ? Number(m[4]) / 100 : Number(m[4]);
  return { L: Number(m[1]), C: Number(m[2]), H: Number(m[3]), A };
}

function oklchToLinearSrgb(c: { L: number; C: number; H: number }): [number, number, number] {
  const hr = (c.H * Math.PI) / 180;
  const a = c.C * Math.cos(hr);
  const b = c.C * Math.sin(hr);
  const l_ = c.L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = c.L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = c.L - 0.0894841775 * a - 1.291485548 * b;
  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;
  const clamp = (v: number) => Math.min(1, Math.max(0, v));
  return [
    clamp(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    clamp(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    clamp(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
  ];
}

function linearToGammaSrgb(v: number): number {
  return v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
}

function gammaToLinearSrgb(v: number): number {
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

function hexToLinearSrgb(hex: string): [number, number, number] {
  const clean = hex.replace(/^#/, "");
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  return [gammaToLinearSrgb(r), gammaToLinearSrgb(g), gammaToLinearSrgb(b)];
}

function blendOverLinear(overlay: { L: number; C: number; H: number; A: number }, baseLinear: [number, number, number]): [number, number, number] {
  const fgLin = oklchToLinearSrgb(overlay);
  const a = overlay.A;
  const out: [number, number, number] = [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    const comp = linearToGammaSrgb(fgLin[i]!) * a + linearToGammaSrgb(baseLinear[i]!) * (1 - a);
    out[i] = gammaToLinearSrgb(comp);
  }
  return out;
}

function relativeLuminance(rgb: [number, number, number]): number {
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
}

function wcagContrast(fg: [number, number, number], bg: [number, number, number]): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

test("sms-outgoing-code and sms-outgoing-code-block meet WCAG AA (>= 4.5:1) across all 14 accent/mode combinations and default theme.json", () => {
  // Base theme.json default (cobalt hex brand + white brand-foreground)
  const baseBrand = hexToLinearSrgb(themeJson.cssVars.theme.brand);
  const baseFg = hexToLinearSrgb(themeJson.cssVars.theme["brand-foreground"]);
  for (const mode of ["light", "dark"] as const) {
    const vars = themeJson.cssVars[mode] as Record<string, string>;
    expect(vars["sms-outgoing-code"]).toBeDefined();
    expect(vars["sms-outgoing-code-block"]).toBeDefined();
    const codeBg = blendOverLinear(parseOklchColor(vars["sms-outgoing-code"]!), baseBrand);
    const blockBg = blendOverLinear(parseOklchColor(vars["sms-outgoing-code-block"]!), baseBrand);
    expect(wcagContrast(baseFg, codeBg)).toBeGreaterThanOrEqual(4.5);
    expect(wcagContrast(baseFg, blockBg)).toBeGreaterThanOrEqual(4.5);
  }

  // All 7 accents × 2 modes = 14 combinations
  let checked = 0;
  for (const accent of ACCENT_COLORS) {
    const theme = mustTheme(resolveActiveTheme("default", accent));
    for (const mode of ["light", "dark"] as const) {
      checked++;
      const vars = theme.cssVars[mode]!;
      const brand = oklchToLinearSrgb(parseOklchColor(String(vars.brand)));
      const fg = oklchToLinearSrgb(parseOklchColor(String(vars["brand-foreground"])));
      const inlineBg = blendOverLinear(parseOklchColor(String(vars["sms-outgoing-code"])), brand);
      const blockBg = blendOverLinear(parseOklchColor(String(vars["sms-outgoing-code-block"])), brand);
      expect(wcagContrast(fg, inlineBg)).toBeGreaterThanOrEqual(4.5);
      expect(wcagContrast(fg, blockBg)).toBeGreaterThanOrEqual(4.5);
    }
  }
  expect(checked).toBe(14);
});

test("every generated palette and accent combination is accepted by the native theme runtime", () => {
  try {
    for (const preset of THEME_PRESETS) {
      for (const accent of ["auto", ...ACCENT_COLORS] as const) {
        setTheme(resolveActiveTheme(preset, accent) ?? null);
      }
    }
  } finally {
    setTheme(null);
  }
});

test("theme prefs hydrate through whitelists, write through normalized setters, and persist", async () => {
  await Storage.setItem("pipi.prefs.v1", JSON.stringify({ themePreset: "nord", accentColor: "rose" }));
  await loadPrefs();
  expect(themePreset()).toBe("nord");
  expect(accentColor()).toBe("rose");

  await Storage.setItem("pipi.prefs.v1", JSON.stringify({ themePreset: "mocha", accentColor: "orange" }));
  await loadPrefs();
  expect(themePreset()).toBe("default");
  expect(accentColor()).toBe("auto");

  setThemePreset("tokyo");
  expect(themePreset()).toBe("tokyo");
  setAccentColor("emerald");
  expect(accentColor()).toBe("emerald");
  await flushPrefsNow();
  const persisted = JSON.parse((await Storage.getItem("pipi.prefs.v1")) ?? "{}") as Record<string, unknown>;
  expect(persisted.themePreset).toBe("tokyo");
  expect(persisted.accentColor).toBe("emerald");
});

test("picking a palette or accent turns wallpaper colors off immediately", async () => {
  const wallpaper = {
    path: "/wallpapers/dune.png",
    name: "dune.png",
    width: 1920,
    height: 1080,
    dominantColor: "#C96A4B",
    kind: "image",
  };
  await Storage.setItem(
    "pipi.prefs.v1",
    JSON.stringify({ wallpaper, wallpaperThemeColors: true, themePreset: "default", accentColor: "auto" }),
  );
  await loadPrefs();
  expect(wallpaperThemeColors()).toBe(true);

  setThemePreset("paper");
  expect(themePreset()).toBe("paper");
  expect(wallpaperThemeColors()).toBe(false);

  setWallpaperThemeColorsPref(true);
  expect(wallpaperThemeColors()).toBe(true);
  setAccentColor("frost");
  expect(accentColor()).toBe("frost");
  expect(wallpaperThemeColors()).toBe(false);

  await flushPrefsNow();
  const persisted = JSON.parse((await Storage.getItem("pipi.prefs.v1")) ?? "{}") as Record<string, unknown>;
  expect(persisted.wallpaperThemeColors).toBe(false);
  expect(persisted.themePreset).toBe("paper");
  expect(persisted.accentColor).toBe("frost");
});

test("resolveShaderPaletteRgb calibrates all 96 palette/accent/mode combinations in straight sRGB", () => {
  const luma = (rgb: readonly [number, number, number]) =>
    0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2];
  const choices = ["auto", ...ACCENT_COLORS] as const;
  let count = 0;

  for (const preset of THEME_PRESETS) {
    for (const accent of choices) {
      for (const dark of [false, true]) {
        count++;
        const resolved = resolveShaderPaletteRgb(preset, accent, dark);
        for (const tuple of [resolved.paper, resolved.accent, resolved.ink]) {
          expect(tuple.length).toBe(3);
          for (const ch of tuple) {
            expect(Number.isFinite(ch)).toBe(true);
            expect(ch).toBeGreaterThanOrEqual(0);
            expect(ch).toBeLessThanOrEqual(1);
          }
        }
        if (dark) {
          expect(luma(resolved.paper)).toBeLessThan(0.2);
          expect(luma(resolved.ink)).toBeGreaterThan(0.8);
        } else {
          expect(luma(resolved.paper)).toBeGreaterThan(0.88);
          expect(luma(resolved.ink)).toBeLessThan(0.25);
        }
        if (accent === "auto") {
          const explicit = resolveShaderPaletteRgb(preset, resolveAccentColor(preset, "auto"), dark);
          expect(resolved).toEqual(explicit);
        }
      }
    }
  }
  expect(count).toBe(96);

  // Dark accents lift luminance over their light counterparts.
  for (const accent of ACCENT_COLORS) {
    const light = resolveShaderPaletteRgb("default", accent, false);
    const dark = resolveShaderPaletteRgb("default", accent, true);
    expect(luma(dark.accent)).toBeGreaterThan(luma(light.accent));
  }

  // Graphite accent remains strictly achromatic in both light and dark modes.
  const graphiteLight = resolveShaderPaletteRgb("graphite", "graphite", false);
  const graphiteDark = resolveShaderPaletteRgb("graphite", "graphite", true);
  expect(graphiteLight.accent[0]).toBe(graphiteLight.accent[1]);
  expect(graphiteLight.accent[1]).toBe(graphiteLight.accent[2]);
  expect(graphiteDark.accent[0]).toBe(graphiteDark.accent[1]);
  expect(graphiteDark.accent[1]).toBe(graphiteDark.accent[2]);
  expect(luma(graphiteLight.accent)).toBeLessThan(0.25);
  expect(luma(graphiteDark.accent)).toBeGreaterThan(0.85);
});

test("legacy wallpaper presets migrate metadata cleanly and theme-synced presets clear dominantColor", async () => {
  await Storage.setItem(
    "pipi.prefs.v1",
    JSON.stringify({
      themePreset: "tokyo",
      accentColor: "auto",
      wallpaperThemeColors: true,
      wallpaper: {
        path: "preset:dotwave",
        name: "Old Dotwave",
        width: 1920,
        height: 1080,
        dominantColor: "#123456",
        kind: "shader",
        preset: "dotwave",
      },
    }),
  );
  await loadPrefs();
  expect(wallpaper()?.preset).toBe("pixel");
  expect(wallpaper()?.path).toBe("preset:pixel");
  expect(wallpaper()?.name).toBe("Pixel");
  expect(wallpaper()?.dominantColor).toBeUndefined();

  await Storage.setItem(
    "pipi.prefs.v1",
    JSON.stringify({
      wallpaper: {
        path: "preset:flock",
        name: "Old Flock",
        width: 1920,
        height: 1080,
        kind: "shader",
        preset: "flock",
      },
    }),
  );
  await loadPrefs();
  expect(wallpaper()?.preset).toBe("jelly");
  expect(wallpaper()?.path).toBe("preset:jelly");
  expect(wallpaper()?.name).toBe("Medusa");
  expect(wallpaper()?.dominantColor).toBe("#3340c8");
});
