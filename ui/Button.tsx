import { keymap, platform, Text, View } from "nsh";
import type { Edges, JSX, ViewStyle } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { compactLayout, hapticLight, isTouchLayout } from "../lib/layout";
import { Icon, type IconName, type Tone } from "./Icon";
import { splitKeystrokeTokens, type ShortcutBinding } from "./kbd";
import { StableLabel } from "./StableLabel";
import { FOCUS_RING, PRESS, PRESS_SCALE } from "./styles";
import { tip } from "./Tip";
import { uiHeight, uiIconSize, uiScale, uiType } from "./typography";

type Variant = "primary" | "secondary" | "ghost" | "danger";
type Size = "sm" | "md" | "lg";

const VARIANT: Record<Variant, string> = {
  primary: "bg-primary text-primary-foreground hover:bg-primary/90 active:bg-primary/80",
  secondary: "bg-secondary text-secondary-foreground hover:bg-secondary/80 active:bg-secondary/70",
  ghost: "text-foreground hover:bg-accent active:bg-accent",
  danger: "text-destructive hover:bg-destructive/10 active:bg-destructive/15",
};

const ICON_TONE: Record<Variant, Tone> = {
  primary: "brand-foreground",
  secondary: "foreground",
  ghost: "muted-foreground",
  danger: "destructive",
};

function buttonSizeClass(size: Size): string {
  if (isTouchLayout()) {
    switch (size) {
      case "sm":
        return "h-8 gap-1.5 rounded-lg corner-squircle px-2.5 text-sm";
      case "lg":
        return "h-11 gap-2 rounded-xl corner-squircle px-4 text-md";
      default:
        return "h-9 gap-1.5 rounded-lg corner-squircle px-3 text-base";
    }
  }
  switch (size) {
    case "sm":
      return `${uiHeight(24)} gap-1.5 rounded-md corner-squircle px-2 ${uiType("sm")}`;
    case "lg":
      return `${uiHeight(32)} gap-2 rounded-lg corner-squircle px-3.5 ${uiType("base")}`;
    default:
      return `${uiHeight(28)} gap-1.5 rounded-md corner-squircle px-2.5 ${uiType("base")}`;
  }
}

/** The app's button: a label, an optional icon before it and shortcut after it (desktop only). */
export function Button(props: {
  label: string;
  onPress: () => void;
  variant?: Variant;
  size?: Size;
  icon?: IconName;
  shortcut?: string;
  disabled?: boolean;
  /** Every label this button can swap to in place: their widest width is the button's width. */
  stableLabels?: readonly string[];
  tooltip?: string;
  class?: string;
  testID?: string;
}) {
  const label = () =>
    props.stableLabels ? <StableLabel text={props.label} states={props.stableLabels} textClass="font-medium" /> : <Text class="font-medium">{props.label}</Text>;
  return (
    <BaseButton
      testID={props.testID}
      tooltip={platform.desktop && props.tooltip ? tip(props.tooltip) : undefined}
      onPress={() => {
        hapticLight();
        props.onPress();
      }}
      disabled={props.disabled}
      class={`shrink-0 flex-row items-center justify-center ${PRESS} ${PRESS_SCALE} ${FOCUS_RING} disabled:opacity-40 ${buttonSizeClass(props.size ?? "md")} ${VARIANT[props.variant ?? "secondary"]} ${props.class ?? ""}`}
    >
      {props.icon ? <Icon name={props.icon} size={isTouchLayout() ? 15 : uiIconSize(14)} tone={ICON_TONE[props.variant ?? "secondary"]} /> : null}
      {label()}
      {props.shortcut && platform.desktop ? <Text class={`${uiType("xs")} opacity-60`}>{keymap.label(props.shortcut)}</Text> : null}
    </BaseButton>
  );
}

/** An icon-only button: always named for screen readers, explained by a tooltip. */
export function IconButton(props: {
  icon: IconName;
  label: string;
  onPress?: () => void;
  shortcut?: string;
  tone?: Tone;
  size?: "sm" | "md";
  disabled?: boolean;
  selected?: boolean;
  tooltip?: boolean | string;
  disabledTooltip?: string;
  tipPlacement?: "top" | "bottom" | "left" | "right";
  hitSlop?: number | Partial<Edges>;
  class?: string;
  style?: ViewStyle;
  testID?: string;
}) {
  const touch = () => isTouchLayout();
  const tipLabel = () => (typeof props.tooltip === "string" ? props.tooltip : props.label);
  return (
    <BaseButton
      testID={props.testID}
      onPress={
        props.onPress
          ? () => {
              hapticLight();
              props.onPress?.();
            }
          : undefined
      }
      disabled={props.disabled}
      selected={props.selected}
      hitSlop={props.hitSlop ?? (touch() ? 4 : undefined)}
      accessibilityLabel={props.label}
      tooltip={
        platform.desktop
          ? props.disabled
            ? props.disabledTooltip
              ? tip(props.disabledTooltip, undefined, props.tipPlacement)
              : undefined
            : props.tooltip !== false
              ? tip(tipLabel(), props.shortcut, props.tipPlacement)
              : undefined
          : undefined
      }
      class={`shrink-0 items-center justify-center ${touch() ? "rounded-full" : "rounded-md corner-squircle"} ${PRESS} active:scale-[0.94] disabled:active:scale-100 motion-reduce:active:scale-100 ${FOCUS_RING} hover:bg-accent active:bg-accent selected:bg-accent disabled:opacity-40 ${
        props.size === "sm" ? (compactLayout() ? "size-8" : "size-6") : (compactLayout() ? "size-9" : "size-7")
      } ${props.class ?? ""}`}
      style={props.style}
    >
      <Icon name={props.icon} tone={props.tone ?? "muted-foreground"} />
    </BaseButton>
  );
}

/** A single physical keycap. Uses semantic bottom-edge thickness instead of custom shadows (`INV-18`). */
export function KeyCap(props: { text: string; compact?: boolean }) {
  const containerClass = () =>
    props.compact
      ? "shrink-0 min-w-[18px] min-h-[18px] py-0.5 px-1 items-center justify-center rounded-[4px] bg-foreground/8"
      : "shrink-0 min-w-[22px] min-h-[22px] py-0.5 px-1.5 items-center justify-center rounded-[5px] corner-squircle border-[0.5px] border-b-[1.5px] border-hairline-hover bg-card dark:border-b-[0.5px] dark:bg-secondary/95";
  const textClass = () =>
    props.compact
      ? `${uiType("2xs")} font-medium text-muted-foreground leading-none whitespace-nowrap`
      : `${uiType("2xs")} font-medium text-foreground leading-none whitespace-nowrap`;
  return (
    <View class={containerClass()}>
      <Text class={textClass()}>{props.text}</Text>
    </View>
  );
}

/**
 * A keystroke split into physical `<KeyCap>` elements in platform modifier order.
 * `keys` is a `keymap` keystroke (`"mod+k"`); `text` is a literal cap for typed syntax (`"!"`).
 *
 * Note: `<Kbd>` renders a `<View>` container and must not be nested directly inside `<Text>`.
 */
export function Kbd(props: { keys?: string; text?: string; compact?: boolean }) {
  return (
    <View class="shrink-0 flex-row items-center gap-1">
      {props.keys ? (
        <Each of={splitKeystrokeTokens(props.keys)} key={(token, i) => `${i}-${token}`}>
          {(token) => <KeyCap text={token()} compact={props.compact} />}
        </Each>
      ) : (
        <KeyCap text={props.text ?? ""} compact={props.compact} />
      )}
    </View>
  );
}

function renderChordItem(spec: ShortcutBinding, compact?: boolean): JSX.Element {
  switch (spec.kind) {
    case "chord":
      return <Kbd keys={spec.keys} compact={compact} />;
    case "literal":
      return <KeyCap text={spec.text} compact={compact} />;
    case "range":
      return (
        <View class="shrink-0 flex-row items-center gap-1">
          <Kbd keys={spec.from} compact={compact} />
          <Text class={`px-0.5 text-subtle ${uiType("2xs")}`}>–</Text>
          <Kbd keys={spec.to} compact={compact} />
        </View>
      );
    case "or":
      return (
        <View class="shrink-0 flex-row flex-wrap items-center gap-1">
          {spec.items.map((item, index) => (
            <>
              {index > 0 ? <Text class={`px-0.5 text-subtle ${uiType("2xs")}`}>/</Text> : null}
              {renderChordItem(item, compact)}
            </>
          ))}
        </View>
      );
  }
}

/** Renders a structured shortcut binding (chord, literal, alternative `/` list, or `–` range) with physical keycaps. */
export function KeyChord(props: { spec: ShortcutBinding; compact?: boolean; align?: "start" | "end"; class?: string }) {
  return (
    <View
      class={`flex-row flex-wrap items-center ${props.align === "start" ? "justify-start" : "justify-end"} gap-1 ${props.class ?? ""}`}
    >
      {renderChordItem(props.spec, props.compact)}
    </View>
  );
}

/** A chip: a compact control that shows a current choice and opens something to change it. */
export function Chip(props: {
  label: string;
  icon?: IconName;
  iconTone?: Tone;
  iconOnly?: boolean;
  tipText?: string;
  disabledTooltip?: string;
  tipPlacement?: "top" | "bottom" | "left" | "right";
  onPress?: () => void;
  disabled?: boolean;
  leading?: JSX.Element;
  trailing?: JSX.Element;
  class?: string;
  testID?: string;
}) {
  const touch = () => isTouchLayout();
  const maxWidth = () => (uiScale() > 1 ? "max-w-60" : "max-w-52");
  return (
    <BaseButton
      testID={props.testID}
      onPress={
        props.onPress
          ? () => {
              hapticLight();
              props.onPress?.();
            }
          : undefined
      }
      disabled={props.disabled}
      tooltip={
        platform.desktop
          ? props.disabled
            ? props.disabledTooltip
              ? tip(props.disabledTooltip, undefined, props.tipPlacement)
              : undefined
            : props.tipText
              ? tip(props.tipText, undefined, props.tipPlacement)
              : undefined
          : undefined
      }
      accessibilityLabel={props.label}
      hitSlop={touch() ? 3 : undefined}
      class={`${touch() ? (props.iconOnly ? "size-9 justify-center rounded-full" : "h-9 rounded-full px-2.5") : `${uiHeight(24)} rounded-md corner-squircle px-1.5`} min-w-0 ${maxWidth()} shrink flex-row items-center gap-1.5 ${uiType("sm")} text-muted-foreground ${PRESS} ${PRESS_SCALE} ${FOCUS_RING} hover:bg-accent hover:text-foreground active:bg-accent aria-expanded:bg-accent disabled:opacity-50 ${props.class ?? ""}`}
    >
      {props.leading}
      {props.icon ? <Icon name={props.icon} size={touch() ? 16 : uiIconSize(14)} tone={props.iconTone} /> : null}
      {props.iconOnly ? null : <Text class="shrink truncate">{props.label}</Text>}
      {props.trailing}
    </BaseButton>
  );
}
