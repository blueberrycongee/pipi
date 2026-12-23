import { computed, platform, signal, Text, untracked, View } from "nsh";
import type { JSX, ViewStyle } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { centeredBoxLeftInSafeSpan, compactLayout, paneTopInset, TITLE_BAR_HEIGHT, titleBarArea, titleBarRightPadding } from "../lib/layout";
import { effectiveTitleBarBottom } from "../lib/platform-chrome";
import { glassDuringResize } from "../lib/resize";
import { tr } from "../lib/i18n";
import { sidebarOpen, wallpaper } from "../store/prefs";
import { Icon } from "./Icon";
import { LayerActive } from "./Reveal";
import { FOCUS_RING, PRESS, WALLPAPER_FROST } from "./styles";
import { tip } from "./Tip";
import { uiType } from "./typography";

/** The shared Tier-1 stage canvas surface: opaque without a wallpaper, softly frosted over one where the platform supports it. */
export function stageCanvasClass(): string {
  if (!wallpaper()) return "bg-background";
  return WALLPAPER_FROST ? "bg-background/90 dark:bg-background/88" : "bg-background";
}

export function stageCanvasStyle(): ViewStyle | undefined {
  if (!wallpaper() || !WALLPAPER_FROST) return undefined;
  return glassDuringResize({ backdropFilter: "blur(36px) saturate(160%)" });
}

const flag = (value: boolean | (() => boolean) | undefined, fallback: boolean) => (typeof value === "function" ? value() : (value ?? fallback));

/**
 * The one container every workspace stage uses. `open` controls mounting;
 * `active` is forwarded through `LayerActive` so covered-but-alive stages release
 * keyboard focus and pause their chrome work without unmounting their contents.
 */
export function StageCanvas(props: {
  open?: boolean | (() => boolean);
  active?: boolean | (() => boolean);
  zClass?: string;
  testID?: string;
  class?: string;
  children: JSX.Element;
}) {
  const parentActive = LayerActive();
  const open = () => flag(props.open, true);
  const active = () => parentActive() && flag(props.active, true);
  return (
    <If when={open()}>
      <View
        testID={props.testID}
        class={`absolute inset-0 min-h-0 min-w-0 ${props.zClass ?? "z-20"} ${stageCanvasClass()} ${props.class ?? ""}`}
        style={stageCanvasStyle()}
      >
        <LayerActive.Provider value={active}>{props.children}</LayerActive.Provider>
      </View>
    </If>
  );
}

/** The light back control every first-level stage header shares. */
export function StageBackButton(props: { label?: string; shortcutHint?: string; tooltip?: string; testID?: string; onPress: () => void }) {
  const label = () => props.label ?? tr("Back", "返回");
  return (
    <View desktop={{ windowDrag: false }} class="shrink-0">
      <BaseButton
        testID={props.testID}
        onPress={props.onPress}
        accessibilityLabel={label()}
        tooltip={platform.desktop ? tip(props.tooltip ?? label(), props.shortcutHint) : undefined}
        class={`h-8 flex-row items-center gap-1.5 rounded-lg px-2.5 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
      >
        <Icon name="arrowLeft" size={14} tone="muted-foreground" />
        <Text class={`${uiType("base")} text-muted-foreground`}>{label()}</Text>
      </BaseButton>
    </View>
  );
}

/**
 * Shared stage header: aligned on the desktop `stripLine` (`48pt`), window-drag
 * everywhere except inside its interactive slots, with platform caption buttons avoided.
 */
const STAGE_CENTER_SAFE_GAP = 8;

export function StageHeader(props: {
  backLabel?: string;
  backTestID?: string;
  onBack: () => void;
  left?: JSX.Element;
  center?: JSX.Element;
  right?: JSX.Element;
  avoidTrafficLights?: boolean;
  testID?: string;
}) {
  const leftInset = () =>
    props.avoidTrafficLights !== false && (!sidebarOpen() || compactLayout()) && titleBarArea().left > 0 ? titleBarArea().left + 12 : 16;
  const rightInset = () => titleBarRightPadding(titleBarArea().right, 16);
  const headerHeight = () => (platform.desktop ? effectiveTitleBarBottom() : 52 + paneTopInset());
  const headerPaddingTop = () => paneTopInset();
  const headerPaddingBottom = () =>
    platform.desktop ? Math.max(0, effectiveTitleBarBottom() - TITLE_BAR_HEIGHT - paneTopInset()) : 0;

  const headerWidth = signal(0);
  const leftWidth = signal(0);
  const rightWidth = signal(0);
  const centerMeasuredWidth = signal(0);

  const safeLeft = computed(() => {
    const w = headerWidth();
    if (!w) return 0;
    return Math.min(w, leftWidth() + STAGE_CENTER_SAFE_GAP);
  });
  const safeRight = computed(() => {
    const w = headerWidth();
    if (!w) return 0;
    return Math.max(safeLeft(), w - rightWidth() - STAGE_CENTER_SAFE_GAP);
  });
  const safeWidth = computed(() => Math.max(0, safeRight() - safeLeft()));
  const effectiveCenterWidth = computed(() => {
    const max = safeWidth();
    if (!headerWidth()) return centerMeasuredWidth();
    if (max <= 0) return 0;
    const measured = centerMeasuredWidth();
    return Math.min(measured > 0 ? measured : max, max);
  });
  const centerClamped = computed(() => {
    const w = headerWidth();
    const cw = effectiveCenterWidth();
    if (!w || safeRight() <= safeLeft() || cw <= 0) return false;
    const idealLeft = (w - cw) / 2;
    const idealRight = idealLeft + cw;
    return idealLeft < safeLeft() || idealRight > safeRight();
  });
  const centerLeft = computed(() => {
    const w = headerWidth();
    const cw = effectiveCenterWidth();
    if (!w || safeRight() <= safeLeft()) return (w - cw) / 2;
    return centeredBoxLeftInSafeSpan(w, cw, safeLeft(), safeRight());
  });

  return (
    <View
      testID={props.testID}
      desktop={{ windowDrag: true }}
      class="relative shrink-0 border-b-[0.5px] border-hairline"
      style={{ height: headerHeight() }}
      onLayout={(e) => {
        const next = Math.round(e.bounds.size.width);
        if (next !== untracked(headerWidth)) headerWidth.set(next);
      }}
    >
      <View
        desktop={{ windowDrag: false }}
        class="absolute bottom-0 left-0 top-0 z-10 flex-row items-center gap-2"
        style={{ paddingTop: headerPaddingTop(), paddingBottom: headerPaddingBottom(), paddingLeft: leftInset() }}
        onLayout={(e) => {
          const next = Math.round(e.bounds.size.width);
          if (next !== untracked(leftWidth)) leftWidth.set(next);
        }}
      >
        <StageBackButton testID={props.backTestID} label={props.backLabel} shortcutHint="escape" onPress={props.onBack} />
        <If when={props.left}>
          <View class="h-4 w-px bg-border/70" />
        </If>
        {props.left}
      </View>

      <If when={props.center}>
        <View
          class={
            centerClamped()
              ? "pointer-events-none absolute bottom-0 top-0 justify-center"
              : "pointer-events-none absolute bottom-0 inset-x-0 top-0 items-center justify-center"
          }
          style={{
            paddingTop: headerPaddingTop(),
            paddingBottom: headerPaddingBottom(),
            ...(centerClamped() ? { left: centerLeft() } : undefined),
          }}
        >
          <View
            desktop={{ windowDrag: false }}
            class="pointer-events-auto max-w-full min-w-0"
            style={headerWidth() > 0 ? { maxWidth: safeWidth() } : undefined}
            onLayout={(e) => {
              const next = Math.round(e.bounds.size.width);
              if (next !== untracked(centerMeasuredWidth)) centerMeasuredWidth.set(next);
            }}
          >
            {props.center}
          </View>
        </View>
      </If>

      <View
        desktop={{ windowDrag: false }}
        class="absolute bottom-0 right-0 top-0 z-10 flex-row items-center gap-2"
        style={{ paddingTop: headerPaddingTop(), paddingBottom: headerPaddingBottom(), paddingRight: rightInset() }}
        onLayout={(e) => {
          const next = Math.round(e.bounds.size.width);
          if (next !== untracked(rightWidth)) rightWidth.set(next);
        }}
      >
        {props.right}
      </View>
    </View>
  );
}
