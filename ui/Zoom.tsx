import { batch, cleanup, createAnimatedValue, effect, Overlay, platform, reduceMotion, safeArea, Scroll, signal, Text, untracked, View, windowSize } from "nsh";
import type { JSX, ViewStyle } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { tr } from "../lib/i18n";
import { centeredBoxLeftInSafeSpan, markHorizontalScrollTouch, SHEET_INSET, TITLE_BAR_HEIGHT, titleBarArea, titleBarRightPadding, titleBarTopPadding } from "../lib/layout";
import { IconButton } from "./Button";
import { GlassButton } from "./Glass";
import { Icon } from "./Icon";
import { EASING } from "./motion";
import { FLOATING_LAYER_TIMING, FloatingLayer, keepLast, LayerActive } from "./Reveal";
import { FOCUS_RING, PRESS, PRESS_SCALE } from "./styles";
import { tip } from "./Tip";
import { uiType } from "./typography";

/**
 * The window's one zoom layer:
 * - `"sheet"` (default): roomy scrollable glass card (`FloatingLayer`) for wide tables and prose.
 * - `"stage"`: full-window cinema dark lightbox (`inset-0 z-40 bg-lightbox-scrim`) for images and
 *   videos, completely detached from the light/glass modal sheet so media floats strictly centered
 *   at `(windowW / 2, windowH / 2)` with uniform dark-HUD controls across both light and dark themes.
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

/** Shared cinema dark-HUD pill & button surface recipe for stage lightbox controls. */
export const LIGHTBOX_HUD_SURFACE = "border-[0.5px] border-lightbox-border bg-lightbox-hud shadow-popover";
export const LIGHTBOX_HUD_INTERACTIVE = "hover:bg-lightbox-hud-hover active:bg-lightbox-hud-hover";

/** Symmetric vertical safe margin on macOS & Linux SSD (identical for single-image and gallery stages). */
export const LIGHTBOX_SAFE_Y = 64;

const readZoomText = (value?: ZoomText): string | undefined => (typeof value === "function" ? value() : value);

const zoomed = signal<ZoomContent | undefined>(undefined);
const stagePanning = signal(false);
let retainedZoomContent: ZoomContent | undefined;

/** Test hook: the outgoing content the close transition still legitimately holds. */
export function peekRetainedZoomContent(): ZoomContent | undefined {
  return retainedZoomContent ?? zoomed();
}

/** Coordinates HUD fade-out while the user is actively panning a magnified image. */
export function setZoomStagePanning(active: boolean) {
  if (untracked(stagePanning) !== active) stagePanning.set(active);
}

/** Opens the zoom layer on the window — the same surface whatever it previews. */
export function openZoom(content: ZoomContent) {
  stagePanning.set(false);
  zoomed.set(content);
}

export function closeZoom() {
  stagePanning.set(false);
  zoomed.set(undefined);
}

/** Whether the zoom layer is up — Escape leaves it before anything under it. */
export function isZoomOpen() {
  return zoomed() !== undefined;
}

/**
 * Top inset of the floating stage header bar:
 * - macOS: `SHEET_INSET` (`7pt`) so the `44pt` content strip (`51pt` total) aligns every HUD control
 *   to `stripLine(7) = 29pt`, matching the native traffic lights.
 * - Windows / Linux CSD: `titleBarArea().height` so controls sit cleanly below native caption buttons.
 * - Linux SSD (`height === 0`): `SHEET_INSET` (`7pt`), reclaiming all dead top space.
 */
export function zoomStageTopPadding(): number {
  if (platform.os === "macos") return SHEET_INSET;
  const barHeight = titleBarArea().height;
  return barHeight > 0 ? barHeight : SHEET_INSET;
}

/**
 * Symmetric top and bottom vertical clearance reserved for fitted media in the
 * full-window stage lightbox so every photo centers strictly at `windowHeight / 2`:
 * `64pt` on macOS and Linux SSD (identical for single-image and gallery stages),
 * expanding symmetrically only when a Windows/Linux CSD caption bar sits taller.
 */
export function zoomStageSafeY(): number {
  const topPad = zoomStageTopPadding();
  return Math.max(LIGHTBOX_SAFE_Y, topPad + TITLE_BAR_HEIGHT + 12);
}

/** Full-window desktop cinema lightbox stage, detached from `FloatingLayer`'s card chrome. */
function StageLightbox(props: {
  open: boolean;
  onClose: () => void;
  onExit: () => void;
  badge?: string;
  title?: string;
  subtitle?: string;
  panelClass?: string;
  actions?: () => JSX.Element;
  children: JSX.Element;
}) {
  const parentActive = LayerActive();
  const layerActive = () => parentActive() && props.open;
  const initiallyOpen = untracked(() => props.open);
  const reducedAtMount = untracked(reduceMotion);
  const mounted = signal(initiallyOpen);
  const scrimOpacity = createAnimatedValue(initiallyOpen && reducedAtMount ? 1 : 0);
  const contentOpacity = createAnimatedValue(initiallyOpen && reducedAtMount ? 1 : 0);
  const contentScale = createAnimatedValue(initiallyOpen && reducedAtMount ? 1 : 0.985);
  let wasOpen = initiallyOpen;
  let enterOnMount = initiallyOpen && !reducedAtMount;
  let seq = 0;
  let exitTimer: ReturnType<typeof setTimeout> | undefined;

  const barWidth = signal(untracked(windowSize).width || 1120);
  const leftSlotRight = signal(0);
  const rightSlotLeft = signal(0);
  const centerWidth = signal(0);

  effect(() => {
    const isOpen = props.open;
    const entersNow = enterOnMount;
    enterOnMount = false;
    if (isOpen === wasOpen && !entersNow) return;
    wasOpen = isOpen;
    const mySeq = ++seq;
    const reduced = untracked(reduceMotion);
    untracked(() => {
      clearTimeout(exitTimer);
      void scrimOpacity.stop();
      void contentOpacity.stop();
      void contentScale.stop();
      if (isOpen) {
        const alreadyMounted = mounted();
        if (reduced) {
          batch(() => {
            scrimOpacity.set(1);
            contentOpacity.set(1);
            contentScale.set(1);
            if (!alreadyMounted) mounted.set(true);
          });
          return;
        }
        if (!alreadyMounted) {
          batch(() => {
            scrimOpacity.set(0);
            contentOpacity.set(0);
            contentScale.set(0.985);
            mounted.set(true);
          });
        }
        void scrimOpacity.timing(1, { duration: FLOATING_LAYER_TIMING.openMs, easing: EASING.entrance });
        void contentOpacity.timing(1, { duration: FLOATING_LAYER_TIMING.openMs, easing: EASING.signature });
        void contentScale.timing(1, { duration: FLOATING_LAYER_TIMING.openMs, easing: EASING.signature });
      } else if (mounted()) {
        stagePanning.set(false);
        if (reduced) {
          batch(() => {
            scrimOpacity.set(0);
            contentOpacity.set(0);
            mounted.set(false);
          });
          props.onExit();
          return;
        }
        const ms = FLOATING_LAYER_TIMING.closeMs;
        void scrimOpacity.timing(0, { duration: ms, easing: EASING.exit });
        void contentOpacity.timing(0, { duration: ms, easing: EASING.exit });
        void contentScale.timing(0.985, { duration: ms, easing: EASING.exit });
        exitTimer = setTimeout(() => {
          if (seq === mySeq) {
            mounted.set(false);
            props.onExit();
          }
        }, ms + 16);
      }
    });
  });

  cleanup(() => {
    clearTimeout(exitTimer);
    void scrimOpacity.stop();
    void contentOpacity.stop();
    void contentScale.stop();
  });

  const topPad = () => zoomStageTopPadding();
  const topBarHeight = () => topPad() + TITLE_BAR_HEIGHT;
  const stageLeftInset = () => (platform.os === "macos" ? Math.max(16, titleBarArea().left + 12) : 16);
  const paneWidth = () => barWidth() || windowSize().width || 1120;
  const safeLeft = () => {
    const base = stageLeftInset();
    const measured = leftSlotRight();
    return props.badge && measured > base ? measured + 12 : base;
  };
  const safeRight = () => {
    const w = paneWidth();
    const measured = rightSlotLeft();
    return measured > 0 && measured < w ? measured - 12 : w - 136;
  };
  const centerMaxWidth = () => Math.max(80, safeRight() - safeLeft());
  const centerPillLeft = () => {
    const maxW = centerMaxWidth();
    const measured = centerWidth();
    const pillW = measured > 0 ? Math.min(measured, maxW) : maxW;
    return centeredBoxLeftInSafeSpan(paneWidth(), pillW, safeLeft(), safeRight());
  };

  return (
    <If when={mounted()}>
      <View
        testID="zoom-stage-layer"
        class={`absolute inset-0 z-40${props.open ? "" : " pointer-events-none"}`}
      >
        <View class="pointer-events-none absolute inset-0 bg-lightbox-scrim" style={{ opacity: scrimOpacity }} />
        <If when={props.open}>
          <Overlay onCancel={props.onClose} class="pointer-events-none" />
          <BaseButton
            testID="zoom-stage-scrim"
            onPress={props.onClose}
            accessibilityLabel={tr("Close preview", "关闭预览")}
            class="absolute inset-0"
          />
        </If>

        <View
          class={`relative min-h-0 size-full ${props.panelClass ?? ""}${props.open ? "" : " pointer-events-none"}`}
          style={{ opacity: contentOpacity, transform: [{ scale: contentScale }] }}
        >
          <LayerActive.Provider value={layerActive}>
            <View class="min-h-0 size-full">{props.children}</View>

            <View
              testID="zoom-stage-topbar"
              desktop={{ windowDrag: true }}
              class={`absolute inset-x-0 top-0 z-20 ${PRESS} ${stagePanning() ? "pointer-events-none opacity-0" : "opacity-100"}`}
              style={{ height: topBarHeight(), paddingTop: topPad() }}
              onLayout={(e) => {
                const w = Math.round(e.bounds.size.width);
                if (w > 0 && w !== untracked(barWidth)) barWidth.set(w);
              }}
            >
              <View
                desktop={{ windowDrag: false }}
                class="absolute bottom-0 left-0 z-10 flex-row items-center"
                style={{ top: topPad(), paddingLeft: stageLeftInset() }}
                onLayout={(e) => {
                  const right = Math.round(e.bounds.origin.x + e.bounds.size.width);
                  if (right !== untracked(leftSlotRight)) leftSlotRight.set(right);
                }}
              >
                <If when={props.badge}>
                  {(b) => (
                    <View
                      testID="zoom-gallery-counter"
                      class={`h-8 shrink-0 flex-row items-center rounded-full px-3 ${LIGHTBOX_HUD_SURFACE}`}
                    >
                      <Text class={`${uiType("xs")} font-medium tabular-nums text-lightbox-ink`}>{b()}</Text>
                    </View>
                  )}
                </If>
              </View>

              <If when={props.title || props.subtitle}>
                <View
                  desktop={{ windowDrag: false }}
                  class="pointer-events-none absolute bottom-0 z-10 flex-row items-center"
                  style={{
                    top: topPad(),
                    left: centerPillLeft(),
                    maxWidth: centerMaxWidth(),
                  }}
                >
                  <View
                    testID="zoom-stage-header-pill"
                    class={`pointer-events-auto h-8 max-w-full flex-row items-center gap-2 rounded-full px-3.5 ${LIGHTBOX_HUD_SURFACE}`}
                    onLayout={(e) => {
                      const w = Math.round(e.bounds.size.width);
                      if (w > 0 && Math.abs(w - untracked(centerWidth)) > 0.5) centerWidth.set(w);
                    }}
                  >
                    <If when={props.title}>
                      {(t) => <Text class={`min-w-0 shrink truncate ${uiType("sm")} font-medium text-lightbox-ink`}>{t()}</Text>}
                    </If>
                    <If when={props.subtitle}>
                      {(sub) => <Text class={`shrink-0 ${uiType("xs")} tabular-nums text-lightbox-ink-muted`}>{sub()}</Text>}
                    </If>
                  </View>
                </View>
              </If>

              <View
                desktop={{ windowDrag: false }}
                class="absolute bottom-0 right-0 z-10 flex-row items-center pr-4"
                style={{ top: topPad() }}
                onLayout={(e) => {
                  const left = Math.round(e.bounds.origin.x);
                  if (left > 0 && left !== untracked(rightSlotLeft)) rightSlotLeft.set(left);
                }}
              >
                <View class={`h-9 flex-row items-center gap-0.5 rounded-full px-1 ${LIGHTBOX_HUD_SURFACE}`}>
                  {props.actions?.()}
                  <BaseButton
                    testID="zoom-close"
                    accessibilityLabel={tr("Close preview", "关闭预览")}
                    tooltip={tip(tr("Close preview", "关闭预览"), "escape", "bottom")}
                    onPress={props.onClose}
                    class={`size-7 shrink-0 items-center justify-center rounded-full ${LIGHTBOX_HUD_INTERACTIVE} ${PRESS} ${PRESS_SCALE} ${FOCUS_RING}`}
                  >
                    <Icon name="x" size={15} tone="lightbox-ink" />
                  </BaseButton>
                </View>
              </View>
            </View>
          </LayerActive.Provider>
        </View>
      </View>
    </If>
  );
}

/** The zoom layer itself, mounted once at the shell's root. */
export function ZoomLayer() {
  const keptShown = keepLast(() => zoomed());
  const keptSheet = keepLast(() => {
    const value = zoomed();
    return value && value.layout !== "stage" ? value : undefined;
  });
  const keptStage = keepLast(() => {
    const value = zoomed();
    return value && value.layout === "stage" ? value : undefined;
  });
  retainedZoomContent = undefined;
  const shown = () => {
    const value = keptShown();
    if (value !== undefined) retainedZoomContent = value;
    return value;
  };
  const releaseMobile = () => {
    retainedZoomContent = undefined;
    keptShown.release();
  };
  const releaseSheet = () => {
    keptSheet.release();
    if (!zoomed()) retainedZoomContent = undefined;
  };
  const releaseStage = () => {
    keptStage.release();
    if (!zoomed()) retainedZoomContent = undefined;
  };

  if (!platform.desktop) {
    const isStage = () => shown()?.layout === "stage";
    const badge = () => readZoomText(shown()?.badge);
    const title = () => readZoomText(shown()?.title);
    const subtitle = () => readZoomText(shown()?.subtitle);
    return (
      <FloatingLayer
        open={zoomed() !== undefined}
        onClose={closeZoom}
        onExit={releaseMobile}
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

  const sheetOpen = () => zoomed() !== undefined && zoomed()?.layout !== "stage";
  const stageOpen = () => zoomed() !== undefined && zoomed()?.layout === "stage";
  const sheet = () => {
    const value = keptSheet();
    if (value !== undefined) retainedZoomContent = value;
    return value;
  };
  const stage = () => {
    const value = keptStage();
    if (value !== undefined) retainedZoomContent = value;
    return value;
  };

  const sheetPaddingTop = () => {
    const barHeight = platform.os === "macos" ? 0 : titleBarArea().height;
    return platform.os === "macos" ? 24 : titleBarTopPadding(barHeight, 24);
  };
  const sheetFrameStyle = (): ViewStyle => ({
    paddingTop: sheetPaddingTop(),
    paddingRight: 24,
    paddingBottom: 24,
    paddingLeft: 24,
  });
  const sheetActionsRightPadding = () => {
    const barHeight = platform.os === "macos" ? 0 : titleBarArea().height;
    return sheetPaddingTop() < barHeight ? titleBarRightPadding(titleBarArea().right, 10, 24) : 10;
  };

  return (
    <>
      <FloatingLayer
        open={sheetOpen()}
        onClose={closeZoom}
        onExit={releaseSheet}
        closeLabel={tr("Close preview", "关闭预览")}
        frameClass="items-center justify-center"
        frameStyle={sheetFrameStyle()}
        panelClass={`w-full max-w-240 min-h-0 ${sheet()?.panelClass ?? ""}`}
      >
        <View class="min-h-0 w-full">
          <View class="flex-row items-center justify-end gap-2 pl-4 pr-2.5 pt-2.5" style={{ paddingRight: sheetActionsRightPadding() }}>
            <If when={readZoomText(sheet()?.badge) || readZoomText(sheet()?.title) || readZoomText(sheet()?.subtitle)}>
              <View class="min-w-0 flex-1 flex-row items-baseline gap-2">
                <If when={readZoomText(sheet()?.title)}>
                  {(t) => <Text class={`min-w-0 shrink truncate ${uiType("sm")} font-medium text-foreground`}>{t()}</Text>}
                </If>
                <If when={readZoomText(sheet()?.subtitle)}>
                  {(sub) => <Text class={`shrink-0 ${uiType("xs")} tabular-nums text-subtle`}>{sub()}</Text>}
                </If>
              </View>
            </If>
            {sheet()?.actions?.()}
            <IconButton icon="x" size="sm" label={tr("Close preview", "关闭预览")} shortcut="escape" onPress={closeZoom} />
          </View>
          <Scroll class="min-h-0 max-h-140" contentClass="px-5 pb-5 pt-3">
            {sheet()?.render()}
          </Scroll>
        </View>
      </FloatingLayer>

      <StageLightbox
        open={stageOpen()}
        onClose={closeZoom}
        onExit={releaseStage}
        badge={readZoomText(stage()?.badge)}
        title={readZoomText(stage()?.title)}
        subtitle={readZoomText(stage()?.subtitle)}
        panelClass={stage()?.panelClass}
        actions={stage()?.actions}
      >
        {stage()?.render() ?? null}
      </StageLightbox>
    </>
  );
}
