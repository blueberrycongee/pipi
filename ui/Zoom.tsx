import { platform, safeArea, Scroll, signal, Text, View } from "nsh";
import type { JSX, ViewStyle } from "nsh";
import { tr } from "../lib/i18n";
import { markHorizontalScrollTouch, titleBarArea, titleBarRightPadding, titleBarTopPadding } from "../lib/layout";
import { IconButton } from "./Button";
import { GlassButton } from "./Glass";
import { FloatingLayer, keepLast } from "./Reveal";
import { uiType } from "./typography";

/**
 * The window's one zoom layer: content that wants more room than its place in
 * the transcript gives it — a wide table, a picture — previewed in the glass
 * sheet every floating surface shares (`FloatingLayer` over `SCRIM`).
 *
 * `openZoom` hands it a render; whatever wants the same surface later (image
 * preview, diff, …) mounts nothing new. The preview is given whole — a
 * snapshot, not a view of the row it came from — so a recycled `List` cell or
 * a switched session leaves it standing.
 */
type ZoomText = string | (() => string | undefined);

export interface ZoomContent {
  /** `"sheet"` (default): roomy scrollable card for tables/prose. `"stage"`: full-window lightbox for media. */
  layout?: "sheet" | "stage";
  /** Optional compact badge ahead of the title (e.g. gallery position `"2 / 5"`). */
  badge?: ZoomText;
  /** A caption in the strip over the preview (a picture's name); a table needs none. */
  title?: ZoomText;
  /** Optional metadata beside the title (dimensions, file size). */
  subtitle?: ZoomText;
  /** Extra classes on the panel over the default sheet/stage. */
  panelClass?: string;
  /** Optional header actions placed next to the close button (Open, Show in Finder). */
  actions?: () => JSX.Element;
  render: () => JSX.Element;
}

const readZoomText = (value?: ZoomText): string | undefined => (typeof value === "function" ? value() : value);

const zoomed = signal<ZoomContent | undefined>(undefined);
let retainedZoomContent: ZoomContent | undefined;

/** Test hook: the outgoing content the close transition still legitimately holds. */
export function peekRetainedZoomContent(): ZoomContent | undefined {
  return retainedZoomContent ?? zoomed();
}

/** Opens the zoom layer on the window — the same surface whatever it previews. */
export function openZoom(content: ZoomContent) {
  zoomed.set(content);
}

export function closeZoom() {
  zoomed.set(undefined);
}

/** Whether the zoom layer is up — Escape leaves it before anything under it. */
export function isZoomOpen() {
  return zoomed() !== undefined;
}

/** Stage top padding matching `ZoomLayer` on the active platform (`44pt` macOS, `titleBarArea().height` on Windows/Linux CSD, `12pt` on Linux SSD). */
export function zoomStageTopPadding(): number {
  return platform.os === "macos" ? 44 : titleBarTopPadding(titleBarArea().height, 12);
}

/** The zoom layer itself, mounted once at the shell's root. */
export function ZoomLayer() {
  const keptShown = keepLast(() => zoomed());
  retainedZoomContent = undefined;
  const shown = () => {
    const value = keptShown();
    if (value !== undefined) retainedZoomContent = value;
    return value;
  };
  const releaseShown = () => {
    retainedZoomContent = undefined;
    keptShown.release();
  };
  const isStage = () => shown()?.layout === "stage";
  const badge = () => readZoomText(shown()?.badge);
  const title = () => readZoomText(shown()?.title);
  const subtitle = () => readZoomText(shown()?.subtitle);

  const frameInset = () => (isStage() ? 12 : 24);
  const framePaddingTop = () => {
    const inset = frameInset();
    // macOS reports an inflated height after the app recentres its traffic
    // lights; the stage's long-standing 44pt top inset is the correct one there.
    const ownTop = platform.os === "macos" && isStage() ? 44 : inset;
    const barHeight = platform.os === "macos" ? 0 : titleBarArea().height;
    return platform.os === "macos" ? ownTop : titleBarTopPadding(barHeight, ownTop);
  };
  const frameStyle = (): ViewStyle => {
    const inset = frameInset();
    return {
      paddingTop: framePaddingTop(),
      paddingRight: inset,
      paddingBottom: inset,
      paddingLeft: inset,
    };
  };
  const actionsRightPadding = () => {
    const barHeight = platform.os === "macos" ? 0 : titleBarArea().height;
    return framePaddingTop() < barHeight ? titleBarRightPadding(titleBarArea().right, 10, frameInset()) : 10;
  };

  if (!platform.desktop) {
    return (
      <FloatingLayer
        open={zoomed() !== undefined}
        onClose={closeZoom}
        onExit={releaseShown}
        closeLabel={tr("Close preview", "关闭预览")}
        frameClass="items-stretch justify-stretch p-0"
        panelClass="size-full rounded-none border-0 bg-background/95 dark:bg-background/95"
      >
        <View class="min-h-0 flex-1">
          <View
            class="shrink-0 flex-row items-center justify-between gap-3 pb-2"
            style={{
              paddingTop: safeArea().top + 8,
              paddingLeft: Math.max(16, safeArea().left),
              paddingRight: Math.max(16, safeArea().right),
            }}
          >
            <View class="min-w-0 flex-1 flex-row items-center gap-2">
              <If when={badge()}>
                {(b) => (
                  <View class="shrink-0 rounded-md corner-squircle border-[0.5px] border-hairline bg-secondary/90 px-2 py-0.5">
                    <Text class={`${uiType("xs")} font-medium tabular-nums text-muted-foreground`}>{b()}</Text>
                  </View>
                )}
              </If>
              <View class="min-w-0 flex-1">
                <If when={title()}>
                  {(t) => <Text class="truncate text-lg font-semibold text-foreground">{t()}</Text>}
                </If>
                <If when={subtitle()}>
                  {(sub) => <Text class={`truncate ${uiType("xs")} text-subtle`}>{sub()}</Text>}
                </If>
              </View>
            </View>
            <GlassButton testID="zoom-close" icon="x" label={tr("Close preview", "关闭预览")} onPress={closeZoom} />
          </View>
          <If
            when={isStage()}
            else={
              <Scroll
                class="min-h-0 flex-1"
                onTouchStartCapture={markHorizontalScrollTouch}
                contentStyle={{
                  paddingTop: 12,
                  paddingBottom: Math.max(24, safeArea().bottom + 12),
                  paddingLeft: Math.max(16, safeArea().left),
                  paddingRight: Math.max(16, safeArea().right),
                }}
              >
                {shown()?.render()}
              </Scroll>
            }
          >
            <View class="min-h-0 flex-1" style={{ paddingBottom: safeArea().bottom }}>
              {shown()?.render()}
            </View>
          </If>
        </View>
      </FloatingLayer>
    );
  }
  return (
    <FloatingLayer
      open={zoomed() !== undefined}
      onClose={closeZoom}
      onExit={releaseShown}
      closeLabel={tr("Close preview", "关闭预览")}
      frameClass="items-center justify-center"
      frameStyle={frameStyle()}
      panelClass={isStage() ? `h-full w-full min-h-0 ${shown()?.panelClass ?? ""}` : `w-full max-w-240 min-h-0 ${shown()?.panelClass ?? ""}`}
    >
      <If
        when={isStage()}
        else={
          <View class="min-h-0 w-full">
            <View class="flex-row items-center justify-end gap-2 pl-4 pr-2.5 pt-2.5" style={{ paddingRight: actionsRightPadding() }}>
              <If when={badge() || title() || subtitle()}>
                <View class="min-w-0 flex-1 flex-row items-baseline gap-2">
                  <If when={title()}>
                    {(t) => <Text class={`min-w-0 shrink truncate ${uiType("sm")} font-medium text-foreground`}>{t()}</Text>}
                  </If>
                  <If when={subtitle()}>
                    {(sub) => <Text class={`shrink-0 ${uiType("xs")} tabular-nums text-subtle`}>{sub()}</Text>}
                  </If>
                </View>
              </If>
              {shown()?.actions?.()}
              <IconButton icon="x" size="sm" label={tr("Close preview", "关闭预览")} shortcut="escape" onPress={closeZoom} />
            </View>
            <Scroll class="min-h-0 max-h-140" contentClass="px-5 pb-5 pt-3">
              {shown()?.render()}
            </Scroll>
          </View>
        }
      >
        <View class="min-h-0 size-full">
          <View class="h-11 shrink-0 flex-row items-center justify-end gap-2 border-b-[0.5px] border-hairline pl-3.5 pr-2.5" style={{ paddingRight: actionsRightPadding() }}>
            <If when={badge() || title() || subtitle()}>
              <View class="min-w-0 flex-1 flex-row items-center gap-2">
                <If when={badge()}>
                  {(b) => (
                    <View
                      testID="zoom-gallery-counter"
                      class="shrink-0 rounded-md corner-squircle border-[0.5px] border-hairline bg-secondary/90 px-2 py-0.5"
                    >
                      <Text class={`${uiType("xs")} font-medium tabular-nums text-muted-foreground`}>{b()}</Text>
                    </View>
                  )}
                </If>
                <If when={title()}>
                  {(t) => <Text class={`min-w-0 shrink truncate ${uiType("sm")} font-medium text-foreground`}>{t()}</Text>}
                </If>
                <If when={subtitle()}>
                  {(sub) => <Text class={`shrink-0 ${uiType("xs")} tabular-nums text-subtle`}>{sub()}</Text>}
                </If>
              </View>
            </If>
            {shown()?.actions?.()}
            <IconButton icon="x" size="sm" label={tr("Close preview", "关闭预览")} shortcut="escape" onPress={closeZoom} />
          </View>
          <View class="min-h-0 w-full flex-1">{shown()?.render()}</View>
        </View>
      </If>
    </FloatingLayer>
  );
}
