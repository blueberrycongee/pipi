import { Animated, cleanup, type CompositeAnimation, createAnimatedValue, effect, type JSX, platform, reduceMotion, signal, untracked, View, type ViewRef } from "nsh";
import { tr } from "../lib/i18n";
import { compactLayout, SHEET_INSET, SIDEBAR_RAIL_WIDTH, TITLE_BAR_HEIGHT, titleBarArea, trafficLightsOffset } from "../lib/layout";
import { glassDuringResize } from "../lib/resize";
import { conversationKey, currentView, isRunning, wallpaper } from "../store/app";
import {
  setSidebarDrawerOpen,
  setSidebarMode,
  setSidebarRail,
  setSidebarWidth,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  sidebarDrawerOpen,
  sidebarOpen,
  sidebarRail,
  sidebarWidth,
  type SidebarMode,
} from "../store/prefs";
import { refreshWorkspaceBounds, registerWorkspaceMeasurer, setWorkspaceBounds } from "../store/split";
import { SwipeDrawer } from "../ui/Drawer";
import { animateLayoutPass, EASING } from "../ui/motion";
import { GLASS_REGULAR, SIDEBAR_GLASS, WALLPAPER_FROST } from "../ui/styles";
import { Sidebar } from "./Sidebar";
import { SidebarRail } from "./SidebarRail";
import { WallpaperUnderlay } from "./Wallpaper";

/**
 * Minimum horizontal room to the right of `titleBar().left` (macOS traffic
 * lights): 14pt breathing space + 36pt draggable titlebar gap + 98pt for the
 * three top-right sidebar action buttons (`size-7` × 3 + gaps + `pr-2.5`).
 */
const SIDEBAR_HEADER_RIGHT_CLEARANCE = 148;
/**
 * Trailing 8pt gap already included in `titleBarArea().left` by nsh's macOS
 * `controls_width` (`(zoom.origin.x + zoom.size.width) + 8.0` in
 * `crates/nsh-platform-macos/src/chrome.rs`).
 */
export const NSH_TITLEBAR_LEFT_GAP = 8;
/** Minimum symmetric rail width (allows narrower traffic lights like macOS 15 to shrink cleanly to 86pt). */
export const SIDEBAR_RAIL_MIN_WIDTH = 84;
/** Continuing to drag left past `minWidth - SIDEBAR_COLLAPSE_PULL` snaps the sidebar into the narrow Super Agent rail. */
export const SIDEBAR_COLLAPSE_PULL = 56;
/** Hysteresis when dragging back right within the same continuous gesture (`hidden -> rail -> full`). */
export const SIDEBAR_REOPEN_PULL = 18;
/** Dragging the rail left past this x threshold hides the sidebar completely. */
export const SIDEBAR_HIDE_X = 44;
/** Deliberate hover pause before showing the subtle resize hairline, so crossing the border never flashes. */
const SASH_HOVER_DELAY_MS = 140;

/**
 * Symmetric rail width for a given `titleBarArea().left`:
 * - When `titleBarLeft > 0` (macOS windowed with traffic lights):
 *   `zoomRight = titleBarLeft - NSH_TITLEBAR_LEFT_GAP`, so matching the left
 *   `controlsOffset.x` margin on the right gives
 *   `titleBarLeft + (trafficLightsOffset().x - NSH_TITLEBAR_LEFT_GAP)`.
 *   - macOS 26 (`titleBarLeft = 84`) -> `92pt` (16 + 60 + 16).
 *   - macOS 15 (`titleBarLeft = 78`) -> `86pt` (16 + 54 + 16).
 * - When `titleBarLeft <= 0` (Windows / Linux / macOS fullscreen / headless tests):
 *   returns `SIDEBAR_RAIL_WIDTH` (92pt).
 */
export function sidebarRailWidthForTitleBarLeft(titleBarLeft: number): number {
  if (titleBarLeft <= 0) return SIDEBAR_RAIL_WIDTH;
  return Math.max(
    SIDEBAR_RAIL_MIN_WIDTH,
    Math.round(titleBarLeft + (trafficLightsOffset().x - NSH_TITLEBAR_LEFT_GAP)),
  );
}

/**
 * Symmetric rail width for the current window's traffic-light geometry.
 */
export const effectiveSidebarRailWidth = () => sidebarRailWidthForTitleBarLeft(titleBarArea().left || 0);

export interface SidebarDragStep {
  mode: SidebarMode;
  /** Fixed `0` when hidden, fixed `railWidth` (~92pt) in rail, or `[floor, maxWidth]` in full (never intermediate). */
  width: number;
}

/**
 * Pure 3-state sash drag transition with hysteresis and zero intermediate
 * widths between `railWidth` (~92pt) and `floor` (`effectiveSidebarMinWidth`).
 */
export function stepSidebarDrag(
  current: SidebarMode,
  raw: number,
  floor: number,
  maxWidth: number = SIDEBAR_MAX_WIDTH,
  railWidth: number = SIDEBAR_RAIL_WIDTH,
): SidebarDragStep {
  const collapseToRailX = floor - SIDEBAR_COLLAPSE_PULL;
  const reopenToFullX = collapseToRailX + SIDEBAR_REOPEN_PULL;
  const reopenToRailX = SIDEBAR_HIDE_X + SIDEBAR_REOPEN_PULL;

  if (current === "full") {
    if (raw < SIDEBAR_HIDE_X) return { mode: "hidden", width: 0 };
    if (raw <= collapseToRailX) return { mode: "rail", width: railWidth };
    return { mode: "full", width: Math.round(Math.min(maxWidth, Math.max(floor, raw))) };
  }

  if (current === "rail") {
    if (raw < SIDEBAR_HIDE_X) return { mode: "hidden", width: 0 };
    if (raw >= reopenToFullX) return { mode: "full", width: Math.round(Math.min(maxWidth, Math.max(floor, raw))) };
    return { mode: "rail", width: railWidth };
  }

  if (raw >= reopenToFullX) return { mode: "full", width: Math.round(Math.min(maxWidth, Math.max(floor, raw))) };
  if (raw >= reopenToRailX) return { mode: "rail", width: railWidth };
  return { mode: "hidden", width: 0 };
}

/**
 * The sidebar surface across platforms:
 * - macOS: native macOS 26 Liquid Glass (`GLASS_REGULAR`) both over wallpapers
 *   (thinned tint so `NSGlassEffectView` refracts the picture cleanly while
 *   keeping rows crisp WCAG AA legible) and as a refined floating glass sidebar
 *   container on desktop macOS.
 * - Windows: frosted `SIDEBAR_GLASS` backdrop blur over wallpapers, solid fill
 *   otherwise.
 * - Linux: solid fill everywhere (no backdrop filter).
 */
const IS_MAC = platform.os === "macos";

const sidebarSurface = () => {
  if (!WALLPAPER_FROST) return wallpaper() ? "border-r border-sidebar-border bg-sidebar" : "bg-sidebar";
  if (IS_MAC) {
    return wallpaper()
      ? "border-r-[0.5px] border-hairline bg-sidebar/44 dark:bg-sidebar/42"
      : "border-r-[0.5px] border-hairline bg-sidebar/62 dark:bg-sidebar/58";
  }
  return wallpaper() ? "border-r border-sidebar-border bg-sidebar/50" : "bg-sidebar";
};

/** The sidebar's glass as last evaluated, exported for headless resize tests. */
export const sidebarGlassProbe = { glassEffect: "", backdropFilter: "" };

const sidebarGlass = () => {
  const style = !WALLPAPER_FROST ? undefined : IS_MAC ? glassDuringResize(GLASS_REGULAR) : wallpaper() ? glassDuringResize(SIDEBAR_GLASS) : undefined;
  sidebarGlassProbe.glassEffect = style?.glassEffect ?? "";
  sidebarGlassProbe.backdropFilter = style?.backdropFilter ?? "";
  return style;
};

const effectiveSidebarMinWidth = () =>
  Math.max(SIDEBAR_MIN_WIDTH, Math.ceil((titleBarArea().left || 0) + SIDEBAR_HEADER_RIGHT_CLEARANCE));

/**
 * SaaS-style split shell with:
 * - Traffic-light & header-action safe minimum width (`effectiveSidebarMinWidth`),
 * - Elastic clamp at minimum width + automatic collapse when dragging past it,
 * - Layered fixed-width drawer reveal with zero vertical hover-line artifacts.
 */
export function SidebarSplit(props: { children: JSX.Element }) {
  /** A phone, or a window dragged that narrow: the sidebar floats as a drawer over the pane instead of splitting it. */
  const narrow = compactLayout;
  const initialOpen = untracked(sidebarOpen);
  const liveWidth = signal<number | null>(null);
  const dragging = signal(false);
  const sashHover = signal(false);
  const transitioning = signal(false);
  const sidebarMounted = signal(initialOpen);

  const drawerOpacity = createAnimatedValue(initialOpen ? 1 : 0);
  const drawerSlideX = createAnimatedValue(0);
  const panX = createAnimatedValue(0);

  let drawerAnim: CompositeAnimation | null = null;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  let hoverTimer: ReturnType<typeof setTimeout> | undefined;

  const clearHoverTimer = () => {
    if (hoverTimer !== undefined) {
      clearTimeout(hoverTimer);
      hoverTimer = undefined;
    }
  };
  const clearSettleTimer = () => {
    if (settleTimer !== undefined) {
      clearTimeout(settleTimer);
      settleTimer = undefined;
    }
  };

  cleanup(() => {
    clearHoverTimer();
    clearSettleTimer();
    drawerAnim?.stop();
  });

  const minW = effectiveSidebarMinWidth;
  const railW = effectiveSidebarRailWidth;
  const clampedStoredWidth = () => Math.min(SIDEBAR_MAX_WIDTH, Math.max(minW(), sidebarWidth()));
  const currentWidth = () => {
    const live = liveWidth();
    return live !== null ? Math.min(SIDEBAR_MAX_WIDTH, Math.max(minW(), live)) : clampedStoredWidth();
  };
  /** Visual width of the desktop sidebar across all 3 states: 0 (hidden), ~92pt symmetric rail, or 236-480 (full). */
  const renderedWidth = () => {
    if (!sidebarOpen()) return 0;
    return sidebarRail() ? railW() : currentWidth();
  };

  // Coordinated expand / collapse choreography: unmounts the resize sash for
  // the entire transition so no hover indicator line ever slides under the pointer.
  let initialized = false;
  let prevOpen = initialOpen;
  effect(() => {
    const open = sidebarOpen();
    const isNarrow = narrow();
    const reduced = reduceMotion();
    untracked(() => {
      if (!initialized) {
        initialized = true;
        prevOpen = open;
        return;
      }
      if (isNarrow) {
        prevOpen = open;
        return;
      }
      if (open === prevOpen) return;
      prevOpen = open;

      clearHoverTimer();
      sashHover.set(false);
      clearSettleTimer();
      drawerAnim?.stop();
      drawerAnim = null;

      if (reduced || dragging()) {
        transitioning.set(false);
        sidebarMounted.set(open);
        drawerOpacity.set(open ? 1 : 0);
        drawerSlideX.set(0);
        return;
      }

      transitioning.set(true);
      if (open) {
        sidebarMounted.set(true);
        if (!isRunning()) {
          animateLayoutPass({
            duration: 260,
            update: { type: "spring", springDamping: 0.96 },
            create: { type: "easeOut", property: "opacity", duration: 180 },
            delete: { type: "easeIn", property: "opacity", duration: 140 },
          });
        }
        drawerOpacity.set(0.38);
        drawerSlideX.set(-16);
        drawerAnim = Animated.parallel([
          Animated.timing(drawerOpacity, { toValue: 1, duration: 220, easing: EASING.signature }),
          Animated.spring(drawerSlideX, { toValue: 0, stiffness: 340, damping: 34, mass: 1 }),
        ]);
        void drawerAnim.start();
        settleTimer = setTimeout(() => {
          settleTimer = undefined;
          transitioning.set(false);
        }, 275);
      } else {
        if (!isRunning()) {
          animateLayoutPass({
            duration: 200,
            update: { type: "spring", springDamping: 0.98 },
            create: { type: "easeOut", property: "opacity", duration: 150 },
            delete: { type: "easeIn", property: "opacity", duration: 120 },
          });
        }
        drawerAnim = Animated.parallel([
          Animated.timing(drawerOpacity, { toValue: 0, duration: 165, easing: EASING.exit }),
          Animated.timing(drawerSlideX, { toValue: -12, duration: 185, easing: EASING.exit }),
        ]);
        void drawerAnim.start();
        settleTimer = setTimeout(() => {
          settleTimer = undefined;
          transitioning.set(false);
          if (!untracked(sidebarOpen)) sidebarMounted.set(false);
        }, 205);
      }
    });
  });

  // Smooth spring layout transition when toggling between full tree and 92pt rail via shortcut or button.
  let railInitialized = false;
  let prevRail = untracked(sidebarRail);
  effect(() => {
    const rail = sidebarRail();
    const open = sidebarOpen();
    const isNarrow = narrow();
    untracked(() => {
      if (!railInitialized) {
        railInitialized = true;
        prevRail = rail;
        return;
      }
      if (rail === prevRail) return;
      prevRail = rail;
      if (!open || isNarrow || dragging() || reduceMotion() || isRunning()) return;
      animateLayoutPass({
        duration: 220,
        update: { type: "spring", springDamping: 0.96 },
      });
    });
  });

  // A drawer has done its job once another conversation is on the pane:
  // picking a session, starting one, landing in settings — it leaves.
  let navKey: string | undefined;
  effect(() => {
    const key = `${currentView().name}:${conversationKey()}`;
    untracked(() => {
      if (navKey !== undefined && key !== navKey && sidebarDrawerOpen()) setSidebarDrawerOpen(false);
      navKey = key;
    });
  });

  // Drag-to-resize & 3-state snap (`full <-> rail <-> hidden`) state
  let startPageX = 0;
  let startWidth = SIDEBAR_DEFAULT_WIDTH;
  let preDragWidth = SIDEBAR_DEFAULT_WIDTH;
  let startMode: SidebarMode = "full";
  let dragMode: SidebarMode = "full";
  let lastDeltaX = 0;
  // Once the pan recognizer takes the gesture it cancels the press, which the
  // runtime reports as an `onPressUp` (with a zeroed position on some
  // backends): the drag's release is `onPanEnd` from then on.
  let panActive = false;

  const updateDrag = (deltaX: number) => {
    if (!untracked(dragging)) return;
    lastDeltaX = deltaX;
    const floor = minW();
    const raw = startWidth + deltaX;
    const next = stepSidebarDrag(dragMode, raw, floor, SIDEBAR_MAX_WIDTH, railW());

    if (next.mode !== dragMode) {
      dragMode = next.mode;
      if (next.mode === "full") {
        liveWidth.set(next.width);
        setSidebarMode("full");
      } else if (next.mode === "rail") {
        liveWidth.set(floor);
        setSidebarMode("rail");
      } else {
        liveWidth.set(floor);
        setSidebarMode("hidden");
      }
      return;
    }

    if (next.mode === "full") {
      liveWidth.set(next.width);
    }
  };

  const finishDrag = (deltaX: number, velocityX: number) => {
    if (!untracked(dragging)) return;
    dragging.set(false);
    panActive = false;
    clearHoverTimer();
    sashHover.set(false);

    const floor = minW();
    const railWidth = railW();
    const raw = startWidth + deltaX;
    const finalStep = stepSidebarDrag(dragMode, raw, floor, SIDEBAR_MAX_WIDTH, railWidth);
    if (finalStep.mode !== dragMode) {
      dragMode = finalStep.mode;
      setSidebarMode(dragMode);
    }
    liveWidth.set(null);
    panX.set(0);

    if (dragMode === "hidden") {
      setSidebarWidth(preDragWidth);
      // Preserve whichever open mode the user dragged away from so reopening restores it.
      if (startMode === "full" && untracked(sidebarRail)) setSidebarRail(false);
      return;
    }
    if (dragMode === "rail") {
      setSidebarWidth(preDragWidth);
      if (startMode === "rail" && raw < railWidth - 10 && velocityX < -420) {
        setSidebarMode("hidden");
        return;
      }
      if (startMode === "rail" && raw > railWidth + 10 && velocityX > 420) {
        setSidebarMode("full");
        return;
      }
      return;
    }
    if (raw < floor + 10 && velocityX < -420) {
      setSidebarWidth(preDragWidth);
      setSidebarMode("rail");
      return;
    }
    setSidebarWidth(Math.round(Math.min(SIDEBAR_MAX_WIDTH, Math.max(floor, raw))));
  };

  const expandFromRail = () => {
    if (!reduceMotion() && !isRunning()) {
      animateLayoutPass({
        duration: 220,
        update: { type: "spring", springDamping: 0.96 },
      });
    }
    setSidebarRail(false);
  };

  const resetToDefaultWidth = () => {
    const target = Math.max(minW(), SIDEBAR_DEFAULT_WIDTH);
    if (!reduceMotion() && !isRunning()) {
      animateLayoutPass({
        duration: 220,
        update: { type: "spring", springDamping: 0.96 },
      });
    }
    setSidebarWidth(target);
  };

  return (
    <View class={`relative flex-1 flex-row ${wallpaper() ? "bg-background" : "bg-sidebar"}`}>
      <WallpaperUnderlay />
      <If when={!narrow() && sidebarOpen()}>
        <View
          testID="sidebar-container"
          class={`h-full ${sidebarSurface()}`}
          style={{
            width: renderedWidth(),
            opacity: drawerOpacity,
            transform: [{ translateX: drawerSlideX }],
            ...sidebarGlass(),
          }}
        >
          <If when={sidebarMounted()}>
            <If when={sidebarRail()} else={<Sidebar />}>
              <SidebarRail />
            </If>
          </If>
        </View>
      </If>

      {/* Without a wallpaper the main pane sits as a floating paper sheet inside the
          sidebar tray; over a wallpaper the surface runs continuously edge-to-edge. */}
      <SwipeDrawer
        enabled={narrow}
        open={sidebarDrawerOpen}
        onOpenChange={setSidebarDrawerOpen}
        drawerClass={sidebarSurface()}
        drawerStyle={WALLPAPER_FROST ? SIDEBAR_GLASS : undefined}
        drawer={
          <View class="flex-1" style={{ paddingTop: narrow() ? TITLE_BAR_HEIGHT : 0 }}>
            <Sidebar inDrawer />
          </View>
        }
      >
        <View testID="sidebar-pane" class={`relative min-w-0 flex-1 ${wallpaper() ? "" : sidebarOpen() && !narrow() ? "py-[7px] pr-[7px]" : narrow() ? "" : "p-[7px]"}`}>
          <View
            ref={(ref: ViewRef | null) => {
              if (!ref) {
                registerWorkspaceMeasurer(undefined);
                return;
              }
              const measure = async () => {
                const m = await ref.measure().catch(() => null);
                if (!m) return null;
                return {
                  left: m.pagePosition.x,
                  top: m.pagePosition.y,
                  width: m.bounds.size.width,
                  height: m.bounds.size.height,
                };
              };
              registerWorkspaceMeasurer(measure);
              void measure().then((rect) => {
                if (rect && rect.width > 0 && rect.height > 0) setWorkspaceBounds(rect);
              });
            }}
            onLayout={() => {
              setTimeout(() => void refreshWorkspaceBounds(), 0);
            }}
            class={`relative min-w-0 flex-1 flex-row ${
              wallpaper()
                ? ""
                : "overflow-hidden rounded-[14px] corner-squircle border-[0.5px] border-hairline bg-background shadow-sheet dark:shadow-sheet-dark"
            }`}
          >
            {props.children}
          </View>
        </View>
      </SwipeDrawer>

      {/* Windows has no hidden-title-bar fallback drag: the sheet's top inset is
          otherwise a dead strip above the tab bar. Keep this above the tray but
          below the resize sash and the interactive strips that start beneath it. */}
      <If when={platform.desktop && !wallpaper()}>
        <View
          testID="window-drag-top-edge"
          desktop={{ windowDrag: true }}
          class="absolute inset-x-0 top-0 z-10"
          style={{ height: SHEET_INSET }}
        />
      </If>

      <If when={!narrow() && ((sidebarOpen() && !transitioning()) || dragging())}>
        <View
          role="adjustable"
          focusable={false}
          desktop={{ windowDrag: false }}
          accessibilityLabel={tr("Sidebar width", "侧边栏宽度")}
          accessibilityValue={{ min: 0, max: SIDEBAR_MAX_WIDTH, now: renderedWidth() }}
          accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
          onAccessibilityAction={({ actionName }) => {
            const floor = minW();
            if (actionName === "increment") {
              if (sidebarRail()) setSidebarMode("full");
              else setSidebarWidth(Math.min(SIDEBAR_MAX_WIDTH, currentWidth() + 24));
            } else if (actionName === "decrement") {
              if (sidebarRail()) {
                setSidebarMode("hidden");
              } else {
                const next = currentWidth() - 24;
                if (next < floor) setSidebarMode("rail");
                else setSidebarWidth(next);
              }
            }
          }}
          style={
            dragging()
              ? { position: "absolute", top: 0, right: 0, bottom: 0, left: 0, zIndex: 40, cursor: "col-resize" }
              : { position: "absolute", top: 0, bottom: 0, left: renderedWidth() - 5, width: 9, zIndex: 30, cursor: "col-resize" }
          }
          onMouseEnter={() => {
            if (dragging() || transitioning()) return;
            clearHoverTimer();
            hoverTimer = setTimeout(() => {
              hoverTimer = undefined;
              if (untracked(sidebarOpen) && !untracked(transitioning)) {
                sashHover.set(true);
              }
            }, SASH_HOVER_DELAY_MS);
          }}
          onMouseLeave={() => {
            clearHoverTimer();
            if (!dragging()) sashHover.set(false);
          }}
          onMouseMove={(e) => {
            if (!dragging()) return;
            if (e.pressedButton === null) {
              if (!panActive) finishDrag(e.pagePosition.x - startPageX, 0);
              return;
            }
            updateDrag(e.pagePosition.x - startPageX);
          }}
          onPressDown={(e) => {
            if (e.clickCount >= 2) {
              if (sidebarRail()) expandFromRail();
              else resetToDefaultWidth();
              return;
            }
            clearHoverTimer();
            startPageX = e.pagePosition.x;
            startMode = sidebarRail() ? "rail" : "full";
            dragMode = startMode;
            startWidth = renderedWidth();
            preDragWidth = clampedStoredWidth();
            lastDeltaX = 0;
            panActive = false;
            panX.set(0);
            liveWidth.set(startMode === "full" ? startWidth : minW());
            dragging.set(true);
          }}
          onPressUp={(e) => {
            if (panActive) return;
            finishDrag(e.pagePosition.x - startPageX, 0);
          }}
          onTouchMove={(e) => updateDrag(e.pageX - startPageX)}
          onTouchEnd={(e) => {
            if (panActive) return;
            finishDrag(e.pageX - startPageX, 0);
          }}
          onTouchCancel={() => {
            if (!panActive) finishDrag(lastDeltaX, 0);
          }}
          pan={{ x: panX }}
          onPanStart={() => {
            panActive = true;
          }}
          onPanEnd={(e) => {
            panActive = false;
            finishDrag(e.translation.x, e.velocity.x);
          }}
        >
          <View
            class={`pointer-events-none absolute inset-y-0 w-[1.5px] transition-opacity duration-150 ${
              dragging() ? "bg-brand/50" : "bg-foreground/15"
            }`}
            style={{
              left: dragging() ? renderedWidth() - 1 : 4,
              opacity: sidebarOpen() && (dragging() || sashHover()) ? 1 : 0,
            }}
          />
        </View>
      </If>
    </View>
  );
}
