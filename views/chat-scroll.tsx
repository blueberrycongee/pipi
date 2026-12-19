import { cleanup, createAnimatedValue, effect, platform, reduceMotion, signal, Text, untracked, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { tp, tr } from "../lib/i18n";
import { compactLayout, MOBILE_COMPOSER_PILL_HEIGHT } from "../lib/layout";
import { glassDuringResize } from "../lib/resize";
import { FONT_SIZES } from "../store/prefs";
import { DotMatrixSpinner } from "../ui/DotMatrixSpinner";
import { GlassPill } from "../ui/Glass";
import { Icon } from "../ui/Icon";
import { EASING, SPRING } from "../ui/motion";
import { FOCUS_RING, GLASS_REGULAR, PRESS, PRESS_SCALE } from "../ui/styles";
import { desktopBubbleLineHeight, uiHeight, uiType } from "../ui/typography";

/** How near the end of the conversation (pt) counts as at it: the list follows from within it, and a released
 * reader who scrolls back down re-attaches from within it too — a moving end can never be landed on exactly,
 * and the pill would hide at this distance anyway. */
export const FOLLOW_THRESHOLD = 48;

/** How long (ms) after a scroll gesture of the reader's begins its scroll events are read as theirs. */
export const INPUT_WINDOW_MS = 1500;

/** After the reader releases the view, how long (ms) a move towards the end is not read as theirs: the list settles its layout once as it is released. */
export const RELEASE_SETTLE_MS = 300;

/** After an upward wheel/trackpad gesture, how long (ms) bottom re-attachment is suppressed so trackpad bounce never snaps back. */
export const UPWARD_GUARD_MS = 350;

/** Reading horizon below the title bar: where a newly sent prompt pauses gently when a long reply pushes it there. */
export const HORIZON_GAP = 28;

export type ScrollMode = "tail" | "horizon" | "horizon-held" | "free";

/**
 * The foot of the conversation, measured up from the pane's lower edge. What stands there is the composer's
 * figure as laid out (`figure`, its height): 20 under the composer, the composer, whatever stands on it — the
 * attachments, a long draft, an inline prompt — and 12 over that. At rest that is 124 (a 92pt composer), its
 * top edge at 112; the edge is wherever the figure puts it, and what meets it is placed from it, so the three
 * move together and nothing the composer grows by covers the reply:
 * - `end`: the conversation ends 14 above the edge, a container's pad. The activity line's slot is the last
 *   thing in it, so a reply at rest stands clear of the composer.
 * - "Jump to latest" stands on that same line.
 * - `edge`: rows fade out as they pass under that edge where the pane masks them.
 */
export const FIGURE_REST = restFigureOf(false, FONT_SIZES.reading.default);
/** Resting figure height of a personal agent's single-row message bar (no bottom picker toolbar). */
export const FIGURE_REST_PERSONA = restFigureOf(true, FONT_SIZES.reading.default);

/** Exact one-line desktop composer figure at the current reading size, unified across coding and personal-agent sessions. */
export function restFigureOf(_persona: boolean, readingPoints: number) {
  const inputRest = Math.max(36, desktopBubbleLineHeight(readingPoints) + 14);
  return inputRest + 21;
}

/** Exact one-line mobile composer border height, whose fixed 8pt bottom pad excludes the home-indicator room. */
export function mobileRestFigureOf(persona: boolean, readingPoints: number, compactRow = false) {
  if (compactRow) return MOBILE_COMPOSER_PILL_HEIGHT + 16;
  const inputRest = Math.max(32, Math.ceil((32 * readingPoints) / FONT_SIZES.reading.default));
  return inputRest + (persona ? 25 : 75) + 8;
}

/** Bottom room the phone keeps below the composer while the keyboard is hidden. */
export function mobileComposerHomeInset(safeBottom: number, keyboardHeight: number) {
  return keyboardHeight > 0 ? 0 : Math.max(4, safeBottom - 8);
}

/** Viewport contraction after the composer gives its hidden-keyboard home inset back. */
export function keyboardNetOcclusion(keyboardHeight: number, coveredByViewport: number, homeInset: number) {
  return Math.max(0, Math.max(keyboardHeight, coveredByViewport) - homeInset);
}

/** Extra breathing room (pt) keeping the mobile "Jump to latest" pill cleanly above the composer capsule's top edge and shadow. */
export const MOBILE_SCROLL_PILL_GAP = 12;

export function scrollPillBottom(footEnd: number, desktop = platform.desktop) {
  return footEnd + (desktop ? 0 : MOBILE_SCROLL_PILL_GAP);
}

export function footOf(figure: number, persona = false) {
  const rest = persona ? FIGURE_REST_PERSONA : FIGURE_REST;
  const edge = (figure || rest) - 12;
  return { edge, end: edge + 14 };
}

/** Floating pill surface over scrolling transcripts: native macOS 26 Liquid Glass, frosted on Windows, solid on Linux. */
const SCROLL_PILL_SURFACE =
  platform.os === "macos"
    ? "rounded-full border-[0.5px] border-hairline bg-popover/46 shadow-field hover:border-hairline-hover hover:bg-popover/58 active:bg-popover/64 dark:bg-popover/44 dark:shadow-field-dark dark:hover:bg-popover/56 dark:active:bg-popover/62"
    : platform.os === "windows"
      ? "rounded-full border-[0.5px] border-hairline bg-popover/76 shadow-field hover:border-hairline-hover hover:bg-popover/86 active:bg-popover/90 dark:bg-popover/72 dark:shadow-field-dark dark:hover:bg-popover/82 dark:active:bg-popover/86"
      : "rounded-full border-[0.5px] border-hairline bg-popover shadow-field hover:border-hairline-hover hover:bg-muted active:bg-muted";

/** Assistant-visible row kinds counted for the scrolled-away "N new" pill badge. */
export const ASSISTANT_VISIBLE_ROW_KINDS = new Set<string>([
  "text",
  "media",
  "persona-card",
  "automation-receipt",
  "delivery",
]);

export interface TailAnchorCounter<T extends { id: string }> {
  reset(rows: readonly T[]): number;
  sync(rows: readonly T[], away: boolean): number;
  count(): number;
}

/**
 * Tail-anchored unseen-message counter for scrolled-away transcripts:
 * - Immune to streaming updates on the same row ID (`seenIds`).
 * - Immune to prepended earlier history (only scans rows strictly after `lastAnchorId`).
 * - Immune to fold/unfold UI state (operates on raw transcript rows).
 * - Resets cleanly on return to bottom, pill click, session switch, or whole-list reload.
 */
export function createTailAnchorCounter<T extends { id: string }>(
  isCounted: (row: T) => boolean,
): TailAnchorCounter<T> {
  let lastAnchorId: string | undefined;
  let seenIds = new Set<string>();
  let count = 0;

  const reset = (rows: readonly T[]) => {
    count = 0;
    lastAnchorId = rows.length > 0 ? rows[rows.length - 1]!.id : undefined;
    seenIds = new Set<string>();
    for (const row of rows) {
      if (isCounted(row)) seenIds.add(row.id);
    }
    return count;
  };

  const sync = (rows: readonly T[], away: boolean) => {
    if (!away) return reset(rows);
    const anchorIdx = lastAnchorId ? rows.findIndex((row) => row.id === lastAnchorId) : -1;
    if (anchorIdx < 0) {
      lastAnchorId = rows.length > 0 ? rows[rows.length - 1]!.id : undefined;
      seenIds = new Set<string>();
      for (const row of rows) {
        if (isCounted(row)) seenIds.add(row.id);
      }
      return count;
    }
    for (let i = anchorIdx + 1; i < rows.length; i++) {
      const row = rows[i]!;
      if (isCounted(row) && !seenIds.has(row.id)) {
        seenIds.add(row.id);
        count += 1;
      }
    }
    if (rows.length > 0) lastAnchorId = rows[rows.length - 1]!.id;
    return count;
  };

  return { reset, sync, count: () => count };
}

type ScrollPillState = "waiting" | "streaming" | "new" | "default";

/** Floating pill shown when the reader scrolls up past the follow threshold,
 * or when a long reply pauses at the reading horizon, offering a crisp return to the bottom. */
export function ScrollToBottomPill(props: {
  visible: boolean;
  bottom: number;
  onPress: () => void;
  waiting?: boolean;
  streaming?: boolean;
  newCount?: number;
}) {
  const mounted = signal(false);
  const opacity = createAnimatedValue(0);
  const translateY = createAnimatedValue(8);
  const scale = createAnimatedValue(0.94);
  let timer: ReturnType<typeof setTimeout> | undefined;

  const state = (): ScrollPillState => {
    if (props.waiting) return "waiting";
    if (props.streaming) return "streaming";
    if ((props.newCount ?? 0) > 0) return "new";
    return "default";
  };

  const label = () => {
    switch (state()) {
      case "waiting":
        return tr("Waiting for input", "等待回答");
      case "streaming":
        return tr("Responding", "正在输出");
      case "new":
        return tp(props.newCount ?? 0, "{count} new", "{count} new", "{count} 条新消息");
      default:
        return tr("Jump to latest", "回到最新");
    }
  };

  const leading = () => {
    const s = state();
    if (s === "waiting") {
      return <View testID="scroll-pill-waiting-dot" class="size-1.5 shrink-0 rounded-full bg-brand" />;
    }
    if (s === "streaming") {
      return <DotMatrixSpinner size={10} class="shrink-0" />;
    }
    return undefined;
  };

  effect(() => {
    const show = props.visible;
    const reduced = reduceMotion();
    untracked(() => {
      clearTimeout(timer);
      void opacity.stop();
      void translateY.stop();
      void scale.stop();
      if (show) {
        const entering = !mounted();
        mounted.set(true);
        if (reduced) {
          opacity.set(1);
          translateY.set(0);
          scale.set(1);
        } else {
          if (entering) {
            opacity.set(0);
            translateY.set(8);
            scale.set(0.94);
          }
          void opacity.timing(1, { duration: 160, easing: EASING.entrance });
          void translateY.spring(0, SPRING.snappy);
          void scale.spring(1, SPRING.snappy);
        }
      } else if (mounted()) {
        if (reduced) {
          opacity.set(0);
          translateY.set(8);
          scale.set(0.94);
          mounted.set(false);
        } else {
          void opacity.timing(0, { duration: 140, easing: EASING.exit });
          void translateY.timing(6, { duration: 140, easing: EASING.exit });
          void scale.timing(0.95, { duration: 140, easing: EASING.exit });
          timer = setTimeout(() => mounted.set(false), 156);
        }
      }
    });
  });

  cleanup(() => {
    clearTimeout(timer);
    void opacity.stop();
    void translateY.stop();
    void scale.stop();
  });

  return (
    <If when={mounted()}>
      <View
        class={`pointer-events-none absolute inset-x-0 z-10 ${compactLayout() ? "items-end pr-4" : "items-center"}`}
        style={{ bottom: props.bottom, opacity, transform: [{ translateY }, { scale }] }}
      >
        <If
          when={compactLayout()}
          else={
            <BaseButton
              onPress={props.onPress}
              accessibilityLabel={tr("Scroll to bottom", "滚动到底部")}
              class={`${props.visible ? "pointer-events-auto" : "pointer-events-none"} ${uiHeight(28)} flex-row items-center gap-1.5 px-3 ${SCROLL_PILL_SURFACE} ${PRESS} ${PRESS_SCALE} ${FOCUS_RING}`}
              style={platform.os === "linux" ? undefined : glassDuringResize(GLASS_REGULAR)}
            >
              {leading()}
              <Text class={`${uiType("xs")} font-medium text-foreground ${state() === "new" ? "tabular-nums" : ""}`}>{label()}</Text>
              <View class="rotate-180">
                <Icon name="arrowUp" size={12} tone="muted-foreground" />
              </View>
            </BaseButton>
          }
        >
          <View class={props.visible ? "pointer-events-auto" : "pointer-events-none"}>
            <GlassPill
              size="sm"
              leading={leading()}
              label={label()}
              labelClass={state() === "new" ? "tabular-nums" : undefined}
              accessibilityLabel={tr("Scroll to bottom", "滚动到底部")}
              onPress={props.onPress}
              trailing={
                <View class="rotate-180">
                  <Icon name="arrowUp" size={13} tone="muted-foreground" />
                </View>
              }
            />
          </View>
        </If>
      </View>
    </If>
  );
}
