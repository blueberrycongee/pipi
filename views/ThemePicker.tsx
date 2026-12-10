import { colorScheme, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { tr } from "../lib/i18n";
import { compactLayout, hapticLight } from "../lib/layout";
import {
  ACCENT_COLOR_DEFS,
  ACCENT_COLORS,
  THEME_PRESET_DEFS,
  THEME_PRESETS,
  resolveAccentColor,
  type AccentChoice,
  type ThemePreset,
} from "../lib/theme-presets";
import {
  accentColor,
  setAccentColor,
  setThemePreset,
  setWallpaperThemeColorsPref,
  themePreset,
  wallpaper,
  wallpaperThemeColors,
} from "../store/prefs";
import { Rule, SettingRow } from "../ui/Controls";
import { FOCUS_RING, PRESS } from "../ui/styles";
import { tip } from "../ui/Tip";
import { uiType } from "../ui/typography";

function presetLabel(id: ThemePreset): string {
  switch (id) {
    case "default":
      return tr("Default", "默认");
    case "paper":
      return "Notion";
    case "graphite":
      return "Linear";
    case "nord":
      return "Nord";
    case "tokyo":
      return "Tokyo Night";
    case "catppuccin":
      return "Catppuccin";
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
        class={`h-11 w-full flex-row overflow-hidden rounded-lg corner-squircle border-[0.5px] border-hairline ${
          selected() ? "ring-2 ring-brand ring-offset-1 ring-offset-background" : ""
        }`}
      >
        <View style={{ width: "28%", backgroundColor: preview().sidebar }} />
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
        <View class="pointer-events-none absolute inset-0 rounded-full border-[1.5px] border-foreground/80" />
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
 * The standalone studio theme picker: six live surface swatches, then the
 * accent dots. It owns no group or separator above itself so Settings can drop
 * it directly beneath the existing appearance row.
 */
export function ThemePicker() {
  const wallpaperTintActive = () => wallpaperThemeColors() && Boolean(wallpaper()?.dominantColor);
  return (
    <>
      <View class="gap-3 py-2.5">
        <Text class={`${uiType("base")} font-medium text-foreground`}>{tr("Palette", "配色")}</Text>
        <View class={`flex-row ${compactLayout() ? "flex-wrap gap-1.5" : "gap-1.5"}`}>
          {THEME_PRESETS.map((id) => <ThemePresetCard id={id} />)}
        </View>
      </View>
      <Rule />
      <SettingRow title={tr("Accent color", "主题色")}>
        <View class={`flex-row items-center ${compactLayout() ? "gap-0" : "gap-2"}`}>
          <AccentDot choice="auto" label={tr("Palette default", "跟随配色默认")} />
          {ACCENT_COLORS.map((id) => <AccentDot choice={id} label={accentLabel(id)} />)}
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
