import { Text, View } from "nsh";
import type { JSX, ViewStyle } from "nsh";
import { hapticLight, hapticMedium } from "../lib/layout";
import { Icon, type IconName, type Tone } from "./Icon";
import {
  FOCUS_RING,
  LIQUID_GLASS_ANDROID,
  LIQUID_GLASS_IOS,
  LIQUID_GLASS_STYLE,
  LIQUID_GLASS_SURFACE,
  PRESS,
} from "./styles";
import { tip } from "./Tip";

/**
 * Floating circular Liquid Glass button for mobile chrome (top bar controls,
 * page back buttons, sheet close buttons).
 *
 * Renders Apple's native Liquid Glass (`glassEffect: "regular"`) on iOS 26+
 * and macOS 26+, native `UIBlurEffect.systemMaterial` on earlier iOS, and a
 * crisp frosted elevated circle with Material ripple on Android — one control
 * that feels native on every mobile platform.
 */
export function GlassButton(props: {
  icon: IconName;
  label: string;
  onPress: () => void;
  onLongPress?: () => void;
  tone?: Tone;
  size?: "md" | "sm";
  disabled?: boolean;
  tooltip?: string;
  shortcut?: string;
  testID?: string;
  class?: string;
  style?: ViewStyle;
}) {
  const small = () => props.size === "sm";
  const press = () => {
    if (props.disabled) return;
    hapticLight();
    props.onPress();
  };
  const longPress = props.onLongPress
    ? () => {
        if (props.disabled) return;
        hapticMedium();
        props.onLongPress?.();
      }
    : undefined;
  return (
    <View
      testID={props.testID}
      role="button"
      disabled={props.disabled}
      onPress={press}
      onLongPress={longPress}
      accessibilityLabel={props.label}
      tooltip={props.tooltip ? tip(props.tooltip, props.shortcut) : undefined}
      hitSlop={4}
      ios={LIQUID_GLASS_IOS}
      android={LIQUID_GLASS_ANDROID}
      class={`${small() ? "size-9" : "size-11"} shrink-0 items-center justify-center overflow-hidden rounded-full ${LIQUID_GLASS_SURFACE} ${PRESS} ${FOCUS_RING} active:scale-[0.92] disabled:opacity-40 disabled:active:scale-100 motion-reduce:active:scale-100 ${props.class ?? ""}`}
      style={props.style ? { ...LIQUID_GLASS_STYLE, ...props.style } : LIQUID_GLASS_STYLE}
    >
      <Icon name={props.icon} size={small() ? 17 : 20} tone={props.tone ?? "foreground"} />
    </View>
  );
}

/**
 * Floating capsule Liquid Glass button (back-to-parent chip, reconnecting pill,
 * jump-to-latest pill). Shares the same cross-platform Liquid Glass recipe as
 * `GlassButton`.
 */
export function GlassPill(props: {
  label?: string;
  labelClass?: string;
  accessibilityLabel: string;
  onPress?: () => void;
  icon?: IconName;
  iconTone?: Tone;
  leading?: JSX.Element;
  trailing?: JSX.Element;
  size?: "md" | "sm";
  disabled?: boolean;
  testID?: string;
  class?: string;
  children?: JSX.Element;
}) {
  const small = () => props.size === "sm";
  const press = props.onPress
    ? () => {
        if (props.disabled) return;
        hapticLight();
        props.onPress?.();
      }
    : undefined;
  return (
    <View
      testID={props.testID}
      role={props.onPress ? "button" : undefined}
      disabled={props.disabled}
      onPress={press}
      accessibilityLabel={props.accessibilityLabel}
      hitSlop={4}
      ios={LIQUID_GLASS_IOS}
      android={LIQUID_GLASS_ANDROID}
      class={`${small() ? "min-h-9 gap-1.5 px-3 py-1" : "min-h-11 gap-2 px-3.5 py-1.5"} shrink-0 flex-row items-center justify-center overflow-hidden rounded-full ${LIQUID_GLASS_SURFACE} ${PRESS} ${FOCUS_RING} ${
        props.onPress ? "active:scale-[0.96] disabled:opacity-40 disabled:active:scale-100 motion-reduce:active:scale-100" : ""
      } ${props.class ?? ""}`}
      style={LIQUID_GLASS_STYLE}
    >
      {props.icon ? <Icon name={props.icon} size={small() ? 14 : 16} tone={props.iconTone ?? "foreground"} /> : null}
      {props.leading}
      {props.label ? (
        <Text
          maxFontSizeMultiplier={1.4}
          adjustsFontSizeToFit
          minimumFontScale={0.8}
          class={`shrink line-clamp-1 font-medium text-foreground ${small() ? "text-sm" : "text-base"} ${props.labelClass ?? ""}`}
        >
          {props.label}
        </Text>
      ) : null}
      {props.children}
      {props.trailing}
    </View>
  );
}
