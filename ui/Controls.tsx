import { effect, platform, signal, Text, untracked, View } from "nsh";
import type { InputRef, JSX, KeyEvent } from "nsh";
import { Button as BaseButton, Input, Switch as BaseSwitch, Tab, Tabs } from "nsh/base";
import { isAccessibilityTextSize, isTouchLayout } from "../lib/layout";
import { LayerActive } from "./Reveal";
import { wallpaper } from "../store/prefs";
import { FIELD_SURFACE, FOCUS_RING, PRESS, PRESS_SCALE, SETTING_CARD_SURFACE, settingCardSurface, WALLPAPER_FROST } from "./styles";
import { uiHeight, uiMinHeight, uiType } from "./typography";

/** An on/off control: the same white knob both ways; the track alone says which. */
export function Switch(props: { checked: boolean; onChange: (checked: boolean) => void; label: string; disabled?: boolean; testID?: string }) {
  return (
    <BaseSwitch
      testID={props.testID}
      checked={props.checked}
      disabled={props.disabled}
      accessibilityLabel={props.label}
      onChange={({ checked }) => props.onChange(checked)}
      hitSlop={6}
      class={`group shrink-0 rounded-full ${PRESS} ${PRESS_SCALE} ${FOCUS_RING} disabled:opacity-50`}
      trackClass="w-8 rounded-full bg-foreground/15 p-0.5 transition-colors duration-100 checked:bg-primary enabled:group-hover:bg-foreground/20 enabled:group-active:bg-foreground/25 checked:enabled:group-hover:bg-primary/90 checked:enabled:group-active:bg-primary/80 motion-reduce:transition-none"
      thumbClass="size-4 rounded-full bg-primary-foreground shadow-thumb transition-transform duration-150 ease-out-quint checked:translate-x-3 motion-reduce:transition-none"
    />
  );
}

/** A choice among a few options, all visible. Uses `Tabs`'s native sliding indicator so switching options never arms a window-wide `LayoutAnimation`. */
export function Segmented<T extends string>(props: {
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (value: T) => void;
  label: string;
  fullWidth?: boolean;
  /** Segments a thumb can hit (36pt) instead of a pointer's (24pt). */
  large?: boolean;
  /** Tighter horizontal padding and 11px label for narrow inspector columns. */
  compact?: boolean;
  testID?: string;
  optionTestID?: (value: T) => string;
}) {
  const stacked = () => Boolean(props.large && !platform.desktop && isAccessibilityTextSize());
  const tabSizing = () => {
    if (props.large) return !platform.desktop ? "min-h-11 py-1.5 text-base px-2.5" : "h-9 text-base px-2.5";
    if (props.compact) return `${uiHeight(24)} text-[11px] px-1.5`;
    return `${uiHeight(24)} ${uiType("sm")} px-2.5`;
  };
  return (
    <View
      testID={props.testID}
      class={`${props.fullWidth ? "w-full" : "shrink-0"} rounded-lg corner-squircle bg-muted p-0.5 dark:bg-sunken/85`}
      accessibilityLabel={props.label}
    >
      <If
        when={stacked()}
        else={
          <Tabs
            class={`${props.fullWidth ? "w-full" : ""} flex-row`}
            // No shadow in dark: nsh 0.8.1 sometimes paints a shadowed Tabs indicator as a
            // solid white box, which only a white (light) card hides.
            indicatorClass="inset-y-0 rounded-md corner-squircle bg-card shadow-sm dark:bg-secondary dark:shadow-none"
          >
            <Each of={props.options}>
              {(option) => (
                <Tab
                  testID={props.optionTestID?.(option().value)}
                  selected={props.value === option().value}
                  onPress={() => {
                    if (props.value !== option().value) props.onChange(option().value);
                  }}
                  class={`${tabSizing()} ${props.fullWidth ? "min-w-0 flex-1" : "shrink-0"} items-center justify-center rounded-md corner-squircle text-muted-foreground transition-colors duration-150 ${FOCUS_RING} hover:text-foreground selected:text-foreground`}
                >
                  <Text class={props.fullWidth ? "truncate" : ""}>{option().label}</Text>
                </Tab>
              )}
            </Each>
          </Tabs>
        }
      >
        <View class="w-full gap-1">
          <Each of={props.options}>
            {(option) => {
              const selected = () => props.value === option().value;
              return (
                <BaseButton
                  testID={props.optionTestID?.(option().value)}
                  onPress={() => {
                    if (props.value !== option().value) props.onChange(option().value);
                  }}
                  accessibilityLabel={option().label}
                  class={`min-h-11 w-full items-center justify-center rounded-md corner-squircle px-3 py-2.5 transition-colors duration-150 ${PRESS} ${FOCUS_RING} ${
                    selected() ? "bg-card shadow-sm dark:bg-secondary dark:shadow-none" : "active:bg-card/50"
                  }`}
                >
                  <Text class={`text-center text-base font-medium ${selected() ? "text-foreground" : "text-muted-foreground"}`}>
                    {option().label}
                  </Text>
                </BaseButton>
              );
            }}
          </Each>
        </View>
      </If>
    </View>
  );
}

/** A single-line text field in the app's look. The placeholder is drawn by an
 * overlay `Text`, not the host `Input`: host text re-rasterizes at integer
 * offsets under ancestor transforms (section entrances, popover springs), so
 * its glyphs visibly step or pop in a frame late — the overlay rides the
 * composited layer like every other label. */
export function TextField(props: {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  masked?: boolean;
  mono?: boolean;
  autoFocus?: boolean;
  onSubmit?: () => void;
  onBlur?: () => void;
  onKeyDown?: (e: KeyEvent) => void;
  label: string;
  testID?: string;
  ref?: (input: InputRef) => void;
  /** Classes for the wrapper: the field's footprint in the layout (`flex-1`, `w-full`, …). */
  class?: string;
  /** Extra classes for the `Input` itself (padding overrides like `pl-8`). */
  inputClass?: string;
  /** Left inset of the hint overlay when `inputClass` shifts the text start (`left-8` under a leading icon). */
  hintClass?: string;
}) {
  const layerActive = LayerActive();
  const focused = signal(false);
  /** An input method's marked text shows in the field while `value` is still empty; the hint stays away for it. */
  const composing = signal(false);
  let inputRef: InputRef | undefined;
  effect(() => {
    if (!layerActive() && untracked(focused)) {
      inputRef?.blur();
    }
  });
  return (
    <View class={`relative ${props.class ?? ""}`}>
      <Input
        ref={(el) => {
          inputRef = el ?? undefined;
          if (el) props.ref?.(el);
        }}
        testID={props.testID}
        value={props.value}
        onChange={({ value }) => props.onChange(value)}
        onSubmit={props.onSubmit}
        onKeyDown={props.onKeyDown}
        onFocus={() => focused.set(true)}
        onBlur={() => {
          focused.set(false);
          composing.set(false);
          props.onBlur?.();
        }}
        onCompositionChange={({ composing: now }) => composing.set(now)}
        masked={props.masked}
        scrollbar={false}
        autoFocus={props.autoFocus}
        autoCorrect={false}
        autoCapitalize="none"
        accessibilityLabel={props.label}
        class={`${isTouchLayout() ? "h-11 rounded-xl px-3.5 text-md" : `${uiHeight(32)} rounded-lg px-2.5 ${uiType("base")}`} w-full corner-squircle ${props.mono ? `font-mono ${uiType("sm")}` : ""} text-foreground caret-brand ${FIELD_SURFACE} ${props.inputClass ?? ""}`}
      />
      <If when={props.placeholder !== undefined && props.value.length === 0 && !composing()}>
        <View class={`pointer-events-none absolute inset-y-0 min-w-0 justify-center ${isTouchLayout() ? "right-3.5" : "right-2.5"} ${props.hintClass ?? (isTouchLayout() ? "left-3.5" : "left-2.5")}`}>
          <Text class={`truncate text-subtle ${props.mono ? `font-mono ${uiType("sm")}` : isTouchLayout() ? "text-md" : uiType("base")}`}>{props.placeholder}</Text>
        </View>
      </If>
    </View>
  );
}

/** A settings row: what it is and what it does on the left, its control on the right. */
export function SettingRow(props: { title: string; titleAccessory?: JSX.Element; description?: string; children?: JSX.Element }) {
  return (
    <View class={`${uiMinHeight(44)} flex-row items-center justify-between gap-4 py-2.5`}>
      <View class="min-w-0 flex-1 gap-0.5">
        {props.titleAccessory ? (
          <View class="min-w-0 flex-row items-center gap-1">
            <Text class={`shrink truncate ${uiType("base")} text-foreground`}>{props.title}</Text>
            {props.titleAccessory}
          </View>
        ) : (
          <Text class={`${uiType("base")} text-foreground`}>{props.title}</Text>
        )}
        {props.description ? <Text class={`${uiType("sm")} leading-relaxed text-muted-foreground`}>{props.description}</Text> : null}
      </View>
      {props.children}
    </View>
  );
}

/** A titled group of settings rows, ruled between rows. */
export function SettingGroup(props: { title?: string; headerAccessory?: JSX.Element; testID?: string; children?: JSX.Element }) {
  const cardSurface = () => (wallpaper() && WALLPAPER_FROST ? settingCardSurface(true) : SETTING_CARD_SURFACE);
  return (
    <View testID={props.testID} class="gap-1.5">
      {props.title || props.headerAccessory ? (
        <View class="flex-row items-center justify-between gap-2 px-1.5">
          {props.title ? (
            <Text class={`${uiType("sm")} font-medium text-muted-foreground`} role="header">
              {props.title}
            </Text>
          ) : (
            <View />
          )}
          {props.headerAccessory}
        </View>
      ) : null}
      <View class={`${cardSurface()} px-4`}>{props.children}</View>
    </View>
  );
}

/** The hairline between rows of a group. */
export function Rule() {
  return <View class="h-[0.5px] bg-border/80" />;
}
