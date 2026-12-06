import { safeArea, Text, View } from "nsh";
import type { JSX, ViewStyle } from "nsh";
import { cappedFontScale } from "../lib/layout";

/** The title row of the phone's one root page: one line of large type and what is done from it. */
export const ROOT_HEADER_HEIGHT = 56;

/** Scaled root title row height so large Dynamic Type never collides with content below. */
export const rootHeaderTitleHeight = () => Math.round(ROOT_HEADER_HEIGHT * cappedFontScale(1.75));

// A bar is not a pane of Liquid Glass: over a whole edge the material draws its own rim and
// shadow, a slab laid on the page. A floating head is the system's bar blur over the page's own
// color, so rows pass under it and it never stands apart from the page it names.
const HEADER_BAR = "border-b-[0.5px] border-hairline bg-background/80 dark:bg-background/76";
const HEADER_BLUR: ViewStyle = { backdropFilter: "blur(28px) saturate(180%)" };
const HEADER_MATERIAL_IOS = { backdropMaterial: "chrome" as const };

/** A root page's header height, safe area included. */
export const rootHeaderHeight = () => safeArea().top + rootHeaderTitleHeight();

/**
 * The Super Agent list's head: the page's name in large type, one quiet line
 * under it only when the page has something to say (a connection that is not
 * healthy), and the page's own two actions at the right. `floating` lays it,
 * translucent, over the page's scroll, whose content starts under it by
 * `rootHeaderHeight`; a head over nothing is the page itself.
 */
export function RootHeader(props: {
  title: string;
  subtitle?: JSX.Element;
  trailing?: JSX.Element;
  floating?: boolean;
  testID?: string;
}) {
  return (
    <View
      testID={props.testID}
      ios={props.floating ? HEADER_MATERIAL_IOS : undefined}
      class={props.floating ? `absolute inset-x-0 top-0 z-10 ${HEADER_BAR}` : "shrink-0 bg-background"}
      style={{
        ...(props.floating ? HEADER_BLUR : undefined),
        paddingTop: safeArea().top,
        paddingLeft: safeArea().left,
        paddingRight: safeArea().right,
      }}
    >
      <View class="flex-row items-center gap-3 py-1.5 pl-5 pr-4" style={{ minHeight: rootHeaderTitleHeight() }}>
        <View class="min-w-0 flex-1 justify-center gap-0.5">
          <Text
            class="line-clamp-2 text-2xl font-semibold tracking-tight text-foreground"
            maxFontSizeMultiplier={1.75}
            adjustsFontSizeToFit
            minimumFontScale={0.8}
            role="header"
          >
            {props.title}
          </Text>
          {props.subtitle}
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
