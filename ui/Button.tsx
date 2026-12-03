import { keymap, Text } from "nsh";
import type { Edges, JSX, ViewStyle } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Icon, type IconName, type Tone } from "./Icon";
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

const ICON_TONE: Record<Variant, Tone> = { primary: "brand-foreground", secondary: "foreground", ghost: "muted-foreground", danger: "destructive" };

function buttonSizeClass(size: Size): string {
  switch (size) {
    case "sm":
      return `${uiHeight(24)} gap-1.5 rounded-md corner-squircle px-2 ${uiType("sm")}`;
    case "lg":
      return `${uiHeight(32)} gap-2 rounded-lg corner-squircle px-3.5 ${uiType("base")}`;
    default:
      return `${uiHeight(28)} gap-1.5 rounded-md corner-squircle px-2.5 ${uiType("base")}`;
  }
}

/** The app's button: a label, an optional icon before it and shortcut after it. */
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
  class?: string;
  testID?: string;
}) {
  const label = () =>
    props.stableLabels ? <StableLabel text={props.label} states={props.stableLabels} textClass="font-medium" /> : <Text class="font-medium">{props.label}</Text>;
  return (
    <BaseButton
      testID={props.testID}
      onPress={props.onPress}
      disabled={props.disabled}
      class={`shrink-0 flex-row items-center justify-center ${PRESS} ${PRESS_SCALE} ${FOCUS_RING} disabled:opacity-40 ${buttonSizeClass(props.size ?? "md")} ${VARIANT[props.variant ?? "secondary"]} ${props.class ?? ""}`}
    >
      {props.icon ? <Icon name={props.icon} size={uiIconSize(14)} tone={ICON_TONE[props.variant ?? "secondary"]} /> : null}
      {label()}
      {props.shortcut ? <Text class={`${uiType("xs")} opacity-60`}>{keymap.label(props.shortcut)}</Text> : null}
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
  tipPlacement?: "top" | "bottom" | "left" | "right";
  hitSlop?: number | Partial<Edges>;
  class?: string;
  style?: ViewStyle;
  testID?: string;
}) {
  const tipLabel = () => (typeof props.tooltip === "string" ? props.tooltip : props.label);
  return (
    <BaseButton
      testID={props.testID}
      onPress={props.onPress}
      disabled={props.disabled}
      selected={props.selected}
      hitSlop={props.hitSlop}
      accessibilityLabel={props.label}
      tooltip={props.disabled || props.tooltip === false ? undefined : tip(tipLabel(), props.shortcut, props.tipPlacement)}
      class={`shrink-0 items-center justify-center rounded-md corner-squircle ${PRESS} active:scale-[0.94] disabled:active:scale-100 motion-reduce:active:scale-100 ${FOCUS_RING} hover:bg-accent active:bg-accent selected:bg-accent disabled:opacity-40 ${props.size === "sm" ? "size-6" : "size-7"} ${props.class ?? ""}`}
      style={props.style}
    >
      <Icon name={props.icon} tone={props.tone ?? "muted-foreground"} />
    </BaseButton>
  );
}

/** A keystroke as the platform writes it, in a quiet keycap. `keys` is a `keymap` keystroke (`"mod+k"`); `text` is a literal cap for typed syntax (`"!"`). */
export function Kbd(props: { keys?: string; text?: string }) {
  return <Text class={`shrink-0 rounded-sm corner-squircle border border-border bg-muted px-1 ${uiType("2xs")} text-muted-foreground`}>{props.keys ? keymap.label(props.keys) : props.text}</Text>;
}

/** A chip: a compact control that shows a current choice and opens something to change it. */
export function Chip(props: { label: string; icon?: IconName; iconOnly?: boolean; tipText?: string; tipPlacement?: "top" | "bottom" | "left" | "right"; onPress?: () => void; disabled?: boolean; leading?: JSX.Element; trailing?: JSX.Element; class?: string; testID?: string }) {
  const maxWidth = () => (uiScale() > 1 ? "max-w-60" : "max-w-52");
  return (
    <BaseButton
      testID={props.testID}
      onPress={props.onPress}
      disabled={props.disabled}
      tooltip={props.disabled || !props.tipText ? undefined : tip(props.tipText, undefined, props.tipPlacement)}
      accessibilityLabel={props.label}
      class={`${uiHeight(24)} min-w-0 ${maxWidth()} shrink flex-row items-center gap-1.5 rounded-md corner-squircle px-1.5 ${uiType("sm")} text-muted-foreground ${PRESS} ${PRESS_SCALE} ${FOCUS_RING} hover:bg-accent hover:text-foreground active:bg-accent aria-expanded:bg-accent disabled:opacity-50 ${props.class ?? ""}`}
    >
      {props.leading}
      {props.icon ? <Icon name={props.icon} size={uiIconSize(14)} /> : null}
      {props.iconOnly ? null : (
        <Text class="shrink truncate">
          {props.label}
        </Text>
      )}
      {props.trailing}
    </BaseButton>
  );
}
