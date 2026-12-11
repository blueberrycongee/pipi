import { Canvas, colorScheme, Text, View } from "nsh";
import type { CanvasRenderingContext2D } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { tr } from "../lib/i18n";
import { compactLayout, hapticLight } from "../lib/layout";
import {
  ACCENT_COLOR_DEFS,
  ACCENT_COLORS,
  THEME_PRESET_DEFS,
  THEME_PRESETS,
  resolveAccentColor,
  resolveMiniWindowPreview,
  type AccentChoice,
  type MiniWindowPreviewColors,
  type ThemePreset,
} from "../lib/theme-presets";
import {
  accentColor,
  appearance,
  setAccentColor,
  setAppearance,
  setThemePreset,
  setWallpaperThemeColorsPref,
  themePreset,
  wallpaper,
  wallpaperThemeColors,
  type Appearance,
} from "../store/prefs";
import { Rule, SettingRow } from "../ui/Controls";
import { FOCUS_RING, PRESS } from "../ui/styles";
import { tip } from "../ui/Tip";
import { uiType } from "../ui/typography";

const APPEARANCE_ORDER: readonly Appearance[] = ["light", "system", "dark"];
const TAU = Math.PI * 2;

export function appearanceLabel(value: Appearance): string {
  switch (value) {
    case "light":
      return tr("Light", "浅色");
    case "system":
      return tr("System", "跟随系统");
    case "dark":
      return tr("Dark", "深色");
  }
}

export function presetLabel(id: ThemePreset): string {
  switch (id) {
    case "default":
      return tr("Default", "默认");
    case "paper":
      return tr("Warm Paper", "暖纸");
    case "graphite":
      return tr("Graphite", "石墨");
    case "nord":
      return tr("Nord", "北欧");
    case "tokyo":
      return tr("Tokyo Night", "夜靛");
    case "catppuccin":
      return tr("Catppuccin", "柔雾");
  }
}

function accentLabel(id: (typeof ACCENT_COLORS)[number]): string {
  switch (id) {
    case "cobalt":
      return tr("Cobalt", "蓝");
    case "frost":
      return tr("Frost", "冰蓝");
    case "violet":
      return tr("Violet", "紫");
    case "rose":
      return tr("Rose", "玫瑰");
    case "terracotta":
      return tr("Terracotta", "陶红");
    case "emerald":
      return tr("Emerald", "绿");
    case "graphite":
      return tr("Ink", "墨黑");
  }
}

function accentPreview(id: (typeof ACCENT_COLORS)[number], dark: boolean): string {
  const preview = ACCENT_COLOR_DEFS[id].preview;
  return dark ? preview.dark : preview.light;
}

function traceRoundedRect(cx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  const radius = Math.min(r, w / 2, h / 2);
  cx.beginPath();
  cx.moveTo(x + radius, y);
  cx.arcTo(x + w, y, x + w, y + h, radius);
  cx.arcTo(x + w, y + h, x, y + h, radius);
  cx.arcTo(x, y + h, x, y, radius);
  cx.arcTo(x, y, x + w, y, radius);
  cx.closePath();
}

function fillCircle(cx: CanvasRenderingContext2D, x: number, y: number, r: number, color: string) {
  cx.fillStyle = color;
  cx.beginPath();
  cx.arc(x, y, r, 0, TAU);
  cx.fill();
}

function drawMiniatureWindow(cx: CanvasRenderingContext2D, w: number, h: number, colors: MiniWindowPreviewColors) {
  const sidebarW = Math.max(24, Math.round(w * 0.27));

  // Canvas & sidebar surfaces
  cx.fillStyle = colors.canvas;
  cx.fillRect(0, 0, w, h);
  cx.fillStyle = colors.sidebar;
  cx.fillRect(0, 0, sidebarW, h);

  // Crisp 0.5px sidebar hairline divider
  cx.fillStyle = colors.divider;
  cx.fillRect(sidebarW, 0, 0.5, h);

  // Top-left window traffic lights
  const dotY = 8;
  fillCircle(cx, 8, dotY, 2.0, colors.traffic[0]);
  fillCircle(cx, 14.5, dotY, 2.0, colors.traffic[1]);
  fillCircle(cx, 21, dotY, 2.0, colors.traffic[2]);

  // Left narrow avatar rail (3 dots + subtle labels)
  const avatarColors = [colors.accent, colors.avatars[0], colors.avatars[1]];
  const railBarW = Math.max(0, sidebarW - 22);
  for (let i = 0; i < 3; i++) {
    const rowY = 22 + i * 12;
    fillCircle(cx, 10, rowY, 2.8, avatarColors[i]!);
    if (railBarW >= 6) {
      cx.fillStyle = i === 0 ? colors.lineStrong : colors.line;
      traceRoundedRect(cx, 16, rowY - 1.5, i === 0 ? railBarW : railBarW * (i === 1 ? 0.78 : 0.64), 3, 1.5);
      cx.fill();
    }
  }

  // Right miniature chat pane
  const chatX = sidebarW + 9;
  const chatW = Math.max(24, w - sidebarW - 18);

  // Incoming assistant bubble (muted grey)
  const incW = Math.min(chatW * 0.58, 78);
  cx.fillStyle = colors.bubble;
  traceRoundedRect(cx, chatX, 13, incW, 13, 4.5);
  cx.fill();
  cx.fillStyle = colors.line;
  traceRoundedRect(cx, chatX + 5, 18.2, Math.max(8, incW - 14), 2.5, 1.25);
  cx.fill();

  // Outgoing user bubble (active accent color)
  const outW = Math.min(chatW * 0.42, 58);
  cx.fillStyle = colors.accent;
  traceRoundedRect(cx, chatX + chatW - outW, 30, outW, 11, 5.5);
  cx.fill();

  // Second compact incoming reply bubble
  const inc2W = Math.min(chatW * 0.44, 60);
  cx.fillStyle = colors.bubble;
  traceRoundedRect(cx, chatX, 45, inc2W, 9.5, 4.25);
  cx.fill();

  // Bottom slim pill composer
  const compH = 10;
  const compY = h - compH - 5.5;
  cx.fillStyle = colors.composer;
  traceRoundedRect(cx, chatX, compY, chatW, compH, compH / 2);
  cx.fill();
  cx.strokeStyle = colors.composerBorder;
  cx.lineWidth = 0.5;
  cx.stroke();
  fillCircle(cx, chatX + chatW - 5, compY + compH / 2, 2.4, colors.accent);
}

function AppearanceCard(props: { mode: Appearance }) {
  const selected = () => appearance() === props.mode;
  const label = () => appearanceLabel(props.mode);
  return (
    <BaseButton
      testID={`theme-appearance-${props.mode}`}
      role="radio"
      selected={selected()}
      accessibilityLabel={label()}
      onPress={() => {
        hapticLight();
        setAppearance(props.mode);
      }}
      class={`min-w-0 flex-1 items-center gap-2 rounded-xl corner-squircle ${PRESS} ${FOCUS_RING}`}
    >
      <View
        class={`h-[76px] w-full overflow-hidden rounded-xl corner-squircle border-[0.5px] border-hairline ${
          selected() ? "ring-2 ring-brand ring-offset-2 ring-offset-card" : ""
        }`}
      >
        <Canvas
          class="h-full w-full"
          accessibilityElementsHidden
          draw={(cx, { width, height }) => {
            if (width <= 0 || height <= 0) return;
            const preset = themePreset();
            const accent = accentColor();
            if (props.mode === "light") {
              drawMiniatureWindow(cx, width, height, resolveMiniWindowPreview(preset, accent, false));
              return;
            }
            if (props.mode === "dark") {
              drawMiniatureWindow(cx, width, height, resolveMiniWindowPreview(preset, accent, true));
              return;
            }
            const lightPreview = resolveMiniWindowPreview(preset, accent, false);
            const darkPreview = resolveMiniWindowPreview(preset, accent, true);
            drawMiniatureWindow(cx, width, height, lightPreview);
            cx.save();
            cx.beginPath();
            cx.moveTo(width * 0.58, 0);
            cx.lineTo(width, 0);
            cx.lineTo(width, height);
            cx.lineTo(width * 0.42, height);
            cx.closePath();
            cx.clip();
            drawMiniatureWindow(cx, width, height, darkPreview);
            cx.restore();

            // Subtle 0.5px diagonal light seam along the split edge
            cx.save();
            cx.strokeStyle = lightPreview.seam;
            cx.lineWidth = 0.5;
            cx.beginPath();
            cx.moveTo(width * 0.58, 0);
            cx.lineTo(width * 0.42, height);
            cx.stroke();
            cx.restore();
          }}
        />
      </View>
      <View class="flex-row items-center gap-1.5">
        <View
          class={`size-3 shrink-0 items-center justify-center rounded-full ${
            selected() ? "bg-brand" : "border-[1.25px] border-muted-foreground/50"
          }`}
        >
          <If when={selected()}>
            <View class="size-1.5 rounded-full bg-brand-foreground" />
          </If>
        </View>
        <Text class={`${uiType("sm")} ${selected() ? "font-medium text-foreground" : "text-muted-foreground"}`}>
          {label()}
        </Text>
      </View>
    </BaseButton>
  );
}

function ThemePresetCard(props: { id: ThemePreset }) {
  const selected = () => themePreset() === props.id;
  const label = () => presetLabel(props.id);
  const dark = () => colorScheme() === "dark";
  const compact = () => compactLayout();
  const preview = () => {
    const def = THEME_PRESET_DEFS[props.id];
    const isDark = dark();
    return {
      background: isDark ? def.preview.darkBackground : def.preview.lightBackground,
      sidebar: isDark ? def.preview.darkSidebar : def.preview.lightSidebar,
      accent: accentPreview(def.defaultAccent, isDark),
    };
  };
  return (
    <BaseButton
      testID={`theme-preset-${props.id}`}
      role="radio"
      selected={selected()}
      accessibilityLabel={label()}
      tooltip={tip(label(), undefined, "top")}
      onPress={() => {
        hapticLight();
        setThemePreset(props.id);
      }}
      class={`${compact() ? "w-[31%]" : "min-w-0 flex-1"} items-center rounded-lg corner-squircle ${PRESS} ${FOCUS_RING}`}
    >
      <View
        class={`h-10 w-full flex-row overflow-hidden rounded-lg corner-squircle border-[0.5px] border-hairline ${
          selected() ? "ring-2 ring-brand ring-offset-1 ring-offset-card" : ""
        }`}
      >
        <View style={{ width: "28%", backgroundColor: preview().sidebar }} />
        <View class="w-[0.5px] shrink-0 bg-hairline" />
        <View class="relative min-w-0 flex-1" style={{ backgroundColor: preview().background }}>
          <View
            class="absolute bottom-1 right-1 h-[5px] w-[18px] rounded-full"
            style={{ backgroundColor: preview().accent }}
          />
        </View>
      </View>
      <Text class={`mt-1.5 max-w-full truncate text-center text-[11px] ${selected() ? "font-medium text-foreground" : "text-muted-foreground"}`}>
        {label()}
      </Text>
    </BaseButton>
  );
}

function AccentDot(props: { choice: AccentChoice; label: string }) {
  const selected = () => accentColor() === props.choice;
  const dark = () => colorScheme() === "dark";
  const paletteDefault = () => resolveAccentColor(themePreset(), "auto");
  const dotColor = () => accentPreview(props.choice === "auto" ? paletteDefault() : props.choice, dark());
  return (
    <BaseButton
      testID={`theme-accent-${props.choice}`}
      role="radio"
      selected={selected()}
      accessibilityLabel={props.label}
      tooltip={tip(props.label, undefined, "top")}
      onPress={() => {
        hapticLight();
        setAccentColor(props.choice);
      }}
      class={`${compactLayout() ? "size-[22px]" : "size-7"} relative shrink-0 items-center justify-center rounded-full ${PRESS} ${FOCUS_RING}`}
    >
      <If when={selected()}>
        <View class="pointer-events-none absolute inset-0 rounded-full border-[1.5px] border-foreground/85" />
      </If>
      <If
        when={props.choice === "auto"}
        else={<View class="size-5 rounded-full border-[0.5px] border-hairline" style={{ backgroundColor: dotColor() }} />}
      >
        <View class="size-5 items-center justify-center rounded-full border-[1.5px]" style={{ borderColor: dotColor() }}>
          <View class="size-2.5 rounded-full" style={{ backgroundColor: dotColor() }} />
        </View>
      </If>
    </BaseButton>
  );
}

/**
 * Three-tier studio theme picker:
 * 1) Three `<Canvas>` miniature window appearance cards (Light / System / Dark),
 * 2) Six compact dual-surface palette swatches,
 * 3) Accent color dots row (+ conditional wallpaper tint notice).
 */
export function ThemePicker() {
  const wallpaperTintActive = () => wallpaperThemeColors() && Boolean(wallpaper()?.dominantColor);
  return (
    <>
      <View class="gap-3 py-3">
        <Text class={`${uiType("base")} text-foreground`}>{tr("Theme", "主题")}</Text>
        <View class="flex-row gap-3">
          {APPEARANCE_ORDER.map((mode) => (
            <AppearanceCard mode={mode} />
          ))}
        </View>
      </View>
      <Rule />
      <View class="gap-2.5 py-2.5">
        <Text class={`${uiType("base")} text-foreground`}>{tr("Palette", "配色")}</Text>
        <View class={`flex-row ${compactLayout() ? "flex-wrap gap-1.5" : "gap-1.5"}`}>
          {THEME_PRESETS.map((id) => (
            <ThemePresetCard id={id} />
          ))}
        </View>
      </View>
      <Rule />
      <SettingRow title={tr("Accent color", "主题色")}>
        <View class={`flex-row items-center ${compactLayout() ? "gap-0" : "gap-2"}`}>
          <AccentDot choice="auto" label={tr("Palette default", "跟随配色默认")} />
          {ACCENT_COLORS.map((id) => (
            <AccentDot choice={id} label={accentLabel(id)} />
          ))}
        </View>
      </SettingRow>
      <If when={wallpaperTintActive()}>
        <View>
          <Rule />
          <View class="flex-row items-center justify-between gap-3 py-2">
            <Text class={`min-w-0 flex-1 truncate ${uiType("xs")} text-subtle`}>
              {tr("Wallpaper colors take priority", "当前优先使用壁纸取色")}
            </Text>
            <BaseButton
              testID="theme-wallpaper-colors-disable"
              onPress={() => {
                hapticLight();
                setWallpaperThemeColorsPref(false);
              }}
              accessibilityLabel={tr("Turn off wallpaper colors", "关闭壁纸取色")}
              class={`${uiType("xs")} shrink-0 rounded-md corner-squircle px-1.5 py-1 text-brand-text ${PRESS} ${FOCUS_RING} hover:bg-accent`}
            >
              <Text class={`${uiType("xs")} text-brand-text`}>{tr("Turn off wallpaper colors", "关闭壁纸取色")}</Text>
            </BaseButton>
          </View>
        </View>
      </If>
    </>
  );
}
