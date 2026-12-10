import { platform, Text, View } from "nsh";
import type { JSX, ViewStyle } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { compactLayout, paneTopInset, titleBarArea, titleBarRightPadding } from "../lib/layout";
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
 * Shared stage header: a 52pt content row below the standard pane inset, window-drag
 * everywhere except inside its interactive slots, with platform caption buttons avoided.
 */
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
  return (
    <View testID={props.testID} desktop={{ windowDrag: true }} class="relative shrink-0 border-b-[0.5px] border-hairline" style={{ height: 52 + paneTopInset() }}>
      <View
        desktop={{ windowDrag: false }}
        class="absolute bottom-0 left-0 top-0 z-10 flex-row items-center gap-2"
        style={{ paddingTop: paneTopInset(), paddingLeft: leftInset() }}
      >
        <StageBackButton testID={props.backTestID} label={props.backLabel} shortcutHint="escape" onPress={props.onBack} />
        <If when={props.left}>
          <View class="h-4 w-px bg-border/70" />
        </If>
        {props.left}
      </View>

      <View class="pointer-events-none absolute bottom-0 inset-x-0 top-0 items-center justify-center" style={{ paddingTop: paneTopInset() }}>
        <View desktop={{ windowDrag: false }} class="pointer-events-auto max-w-full min-w-0">
          {props.center}
        </View>
      </View>

      <View
        desktop={{ windowDrag: false }}
        class="absolute bottom-0 right-0 top-0 z-10 flex-row items-center gap-2"
        style={{ paddingTop: paneTopInset(), paddingRight: rightInset() }}
      >
        {props.right}
      </View>
    </View>
  );
}
