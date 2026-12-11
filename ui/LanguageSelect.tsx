import { cleanup, locale, Scroll, signal, Text, View } from "nsh";
import { Button, Popover } from "nsh/base";
import { getLangMeta, resolveLang, SUPPORTED_LANGUAGES, tr, tf } from "../lib/i18n";
import { language, setLanguage, type Language } from "../store/prefs";
import { Icon } from "./Icon";
import { popupHiddenStyle, popupLeavingStyle, popupStyle } from "./motion";
import { FOCUS_RING, POPUP, PRESS } from "./styles";
import { uiHeight, uiMinHeight, uiType } from "./typography";

/** One language picker shared by first run and Settings; every language names itself. */
export function LanguageSelect(props: { testIDPrefix?: string; onOpenChange?: (open: boolean) => void }) {
  const open = signal(false);
  const prefix = props.testIDPrefix ?? "settings-language";
  const changeOpen = (value: boolean) => {
    open.set(value);
    props.onOpenChange?.(value);
  };
  cleanup(() => props.onOpenChange?.(false));
  const systemLanguageName = () => getLangMeta(resolveLang(locale())).nativeName;
  const currentLabel = () => language() === "system"
    ? tf("System ({lang})", "跟随系统（{lang}）", { lang: systemLanguageName() })
    : getLangMeta(language() as Exclude<Language, "system">).nativeName;
  const row = (id: Language, label: () => string, detail?: () => string) => {
    const selected = () => language() === id;
    return (
      <Button
        testID={`${prefix}-${id}`}
        role="radio"
        selected={selected()}
        onPress={() => { setLanguage(id); changeOpen(false); }}
        class={`${uiMinHeight(34)} flex-row items-center gap-2 rounded-md corner-squircle px-2 py-1 ${PRESS} hover:bg-accent focus-visible:bg-accent active:bg-accent`}
      >
        <View class="min-w-0 flex-1 flex-row items-center gap-2">
          <Text class={`shrink truncate ${uiType("base")} ${selected() ? "font-medium text-foreground" : "text-muted-foreground"}`}>{label()}</Text>
          {detail ? <Text class={`min-w-0 flex-1 truncate ${uiType("xs")} text-subtle`}>{detail()}</Text> : null}
        </View>
        <View class="w-4 shrink-0 items-center">{selected() ? <Icon name="check" size={14} tone="brand-text" /> : null}</View>
      </Button>
    );
  };
  return (
    <Popover
      open={open()}
      onOpenChange={(event) => changeOpen(event.open)}
      placement="bottom"
      align="end"
      offset={6}
      margin={12}
      popupClass={`w-64 p-1 ${POPUP}`}
      popupStyle={popupStyle("bottom", "end")}
      popupStartingStyle={popupHiddenStyle("bottom", "end")}
      popupEndingStyle={popupLeavingStyle("bottom", "end")}
      trigger={
        <Button
          testID={`${prefix}-trigger`}
          accessibilityLabel={tr("Choose your language", "选择你的语言")}
          class={`${uiHeight(32)} max-w-64 flex-row items-center gap-2 rounded-md corner-squircle border-[0.5px] border-hairline bg-background/80 px-2.5 ${PRESS} ${FOCUS_RING} hover:border-hairline-hover dark:bg-sunken/65`}
        >
          <Text class={`shrink truncate ${uiType("base")} text-foreground`}>{currentLabel()}</Text>
          <Icon name="chevronDown" size={12} tone="muted-foreground" />
        </Button>
      }
    >
      <Scroll class="max-h-80" testID={`${prefix}-menu`}>
        {row("system", () => tr("System", "跟随系统"), () => tf("Auto · {lang}", "自动 · {lang}", { lang: systemLanguageName() }))}
        {SUPPORTED_LANGUAGES.map((item) => row(item.id, () => item.nativeName))}
      </Scroll>
    </Popover>
  );
}
