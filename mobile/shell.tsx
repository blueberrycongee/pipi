import { safeArea, Text, View } from "nsh";
import type { JSX, ViewStyle } from "nsh";
import { cappedFontScale } from "../lib/layout";

/** The floating action row of the phone's one root page: clear space, compact title only after scrolling. */
export const ROOT_HEADER_HEIGHT = 48;

/** Scaled root action-row height so large Dynamic Type never collides with content below. */
export const rootHeaderTitleHeight = () => Math.round(ROOT_HEADER_HEIGHT * cappedFontScale(1.35));

/** A root page's floating header height, safe area included. */
export const rootHeaderHeight = () => safeArea().top + rootHeaderTitleHeight();

/**
 * The Super Agent list's floating head: no bar, fill, or bottom rule — only a
 * centered compact title once the scrolled large title is gone, and the page's
 * own glass actions at the right.
 */
export function RootHeader(props: {
  title: string;
  subtitle?: JSX.Element;
  trailing?: JSX.Element;
  floating?: boolean;
  compact?: boolean;
  testID?: string;
}) {
  return (
    <View
      testID={props.testID}
      class={props.floating ? "absolute inset-x-0 top-0 z-10" : "shrink-0"}
      style={{
        paddingTop: safeArea().top + 4,
        paddingLeft: safeArea().left,
        paddingRight: safeArea().right,
      }}
    >
      <View class="relative h-11 flex-row items-center justify-end pl-5 pr-4">
        <View class="pointer-events-none absolute inset-x-0 top-0 h-11 items-center justify-center">
          <Text
            class={`line-clamp-1 text-[17px] font-semibold text-foreground transition-opacity duration-200 ease-out-quint motion-reduce:transition-none ${props.compact ? "opacity-100" : "opacity-0"}`}
            maxFontSizeMultiplier={1.35}
            role="header"
          >
            {props.title}
          </Text>
        </View>
        {props.trailing}
      </View>
    </View>
  );
}

/** A count on a corner: the one number a row carries when something is unread. */
export function CountBadge(props: { count: number; tone?: "brand" | "warning" | "destructive"; testID?: string; class?: string }) {
  const tone = () => (props.tone === "warning" ? "bg-warning" : props.tone === "destructive" ? "bg-destructive" : "bg-brand");
  return (
    <View
      testID={props.testID}
      class={`min-h-4.5 min-w-4.5 flex-row items-center justify-center rounded-full px-1 py-0.5 ${tone()} ${props.class ?? ""}`}
    >
      <Text maxFontSizeMultiplier={1.35} class="text-2xs font-semibold tabular-nums text-brand-foreground">
        {props.count > 99 ? "99+" : String(props.count)}
      </Text>
    </View>
  );
}
