import {
  Animated,
  cleanup,
  type CompositeAnimation,
  computed,
  context,
  createAnimatedValue,
  effect,
  type JSX,
  Overlay,
  platform,
  reduceMotion,
  signal,
  untracked,
  View,
  type ViewRef,
  type ViewStyle,
} from "nsh";
import { glassDuringResize } from "../lib/resize";
import { isRunning, wallpaper } from "../store/app";
import { MobileSheet } from "../ui/MobileSheet";
import { animateLayoutPass, EASING, SPRING } from "../ui/motion";
import { GLASS_REGULAR, SIDEBAR_GLASS, WALLPAPER_FROST } from "../ui/styles";

/** Unified width for both Super Agent and GroupChat right inspectors. */
export const RIGHT_INSPECTOR_WIDTH = 308;

/** Minimum pane width for desktop docked (push) layout; narrower panes or splits slide in as a frosted overlay. */
export const RIGHT_INSPECTOR_DOCK_THRESHOLD = 820;

export interface RightInspectorFrameValue {
  /** Width in points currently occupied by a docked right inspector to the right of the pane. */
  dockedRightInset: () => number;
}

/** Exposes the active docked inspector width to pane-internal top chrome so caption avoidance clears without ghost padding. */
export const RightInspectorFrameContext = context<RightInspectorFrameValue>({
  dockedRightInset: () => 0,
});

const EXIT_UNMOUNT_MS = 210;
const OVERLAY_SCRIM_OPACITY = 0.45;
const IS_MAC = platform.os === "macos";

interface PortalOverlayEntry {
  id: number;
  render: () => JSX.Element;
}

const overlayHostCount = signal(0);
const overlayInspectorCount = signal(0);
const portalOverlays = signal<readonly PortalOverlayEntry[]>([]);
let nextPortalOverlayId = 1;

/** True while any `RightInspector` is currently presented as a floating overlay or mobile sheet. */
export const isRightInspectorOverlayOpen = () => overlayInspectorCount() > 0;

/**
 * Window-level portal host for `RightInspector` overlays.
 * Mounted in `Shell` after `</SidebarSplit>` and before `z-40` dialogs so the
 * scrim uniformly dims the full window (sidebar + primary + split panes) while
 * staying strictly below Command Palette, Settings, CreateSheet, ZoomLayer,
 * Toasts, and in-inspector popovers.
 */
export function RightInspectorOverlayHost() {
  untracked(() => overlayHostCount.update((n) => n + 1));
  cleanup(() => {
    untracked(() => overlayHostCount.update((n) => Math.max(0, n - 1)));
  });

  return (
    <View testID="right-inspector-overlay-host" class="pointer-events-none absolute inset-0 z-30">
      <Each of={portalOverlays()} key={(entry) => entry.id}>
        {(entry) => untracked(entry).render()}
      </Each>
    </View>
  );
}

function dockedSurfaceClass(): string {
  if (!wallpaper()) return "bg-sunken dark:bg-sidebar";
  if (!WALLPAPER_FROST) return "bg-sunken dark:bg-sidebar";
  return IS_MAC ? "bg-sunken/78 dark:bg-sidebar/76" : "bg-sunken/88 dark:bg-sidebar/86";
}

function dockedGlassStyle(): ViewStyle | undefined {
  if (!wallpaper() || !WALLPAPER_FROST) return undefined;
  return glassDuringResize(IS_MAC ? GLASS_REGULAR : SIDEBAR_GLASS);
}

function overlaySurfaceClass(): string {
  if (!WALLPAPER_FROST) return "bg-sunken dark:bg-sidebar";
  return IS_MAC ? "bg-sunken/82 dark:bg-sidebar/80" : "bg-sunken/90 dark:bg-sidebar/88";
}

function overlayGlassStyle(): ViewStyle | undefined {
  if (!WALLPAPER_FROST) return undefined;
  return glassDuringResize(GLASS_REGULAR);
}

/**
 * Shared native right inspector container for Super Agent details and GroupChat info.
 *
 * - Desktop wide single-pane (`paneWidth >= 820` and not forced overlay): docked push
 *   panel (`0 <-> 308`) with native spring `animateLayoutPass` guarded by `!isRunning()`,
 *   fixed `308px` inner column + GPU `translateX`/`opacity`, and `210ms` delayed unmount
 *   so text never reflows while collapsing.
 * - Streaming protection: if opened while `isRunning()` is true, slides in as a pure GPU
 *   overlay with zero `LayoutAnimation` on the streaming `<List>`.
 * - Narrow desktop / split pane: pure GPU `translateX: 308 <-> 0` frosted overlay drawer
 *   (`w-[308px] max-w-[86%]`) with light scrim and click-outside / Escape dismissal.
 * - Mobile (`!platform.desktop`): native `MobileSheet` bottom sheet.
 */
export function RightInspector(props: {
  open: () => boolean;
  onClose: () => void;
  paneWidth: () => number;
  /** Force overlay presentation (e.g. inside a split pane). */
  forceOverlay?: boolean | (() => boolean);
  /** Render only the overlay/mobile sheet without wrapping pane children (e.g. inside SplitPane). */
  overlayOnly?: boolean;
  /** Suppress rendering the overlay while an unrelated full-stage view covers the workspace. */
  allowOverlay?: () => boolean;
  /** Whether Escape closes the inspector while docked (overlay always closes on Escape). */
  closeOnEscape?: boolean;
  /** Prevent docked Escape capture when another higher-priority handler owns Escape (e.g. stopping a live run). */
  escapeBlocked?: () => boolean;
  dockedTestID?: string;
  overlayTestID?: string;
  backdropTestID?: string;
  accessibilityLabel?: string;
  /** Skip focusing the overlay dialog root when an inner control (e.g. group rename input) owns initial focus. */
  suppressInitialFocus?: () => boolean;
  /** Called after the inspector closes so the host pane can restore focus to its surface. */
  onRestoreFocus?: () => void;
  mobileTitle?: () => string;
  inspector: () => JSX.Element;
  /** Primary pane content to sit beside the docked inspector; omit for overlay-only hosts (e.g. SplitPane). */
  children?: JSX.Element;
}) {
  const isForcedOverlay = () => (typeof props.forceOverlay === "function" ? props.forceOverlay() : Boolean(props.forceOverlay));
  const overlayAllowed = () => props.allowOverlay?.() ?? true;

  // Latch pure-GPU overlay when opened during active streaming so the streaming
  // transcript List never undergoes a global LayoutAnimation or reflow.
  const streamingOverlay = signal(false);
  let prevOpenForStream = untracked(props.open);
  effect(() => {
    const nowOpen = props.open();
    untracked(() => {
      if (nowOpen && !prevOpenForStream) {
        streamingOverlay.set(isRunning());
      } else if (!nowOpen && prevOpenForStream) {
        streamingOverlay.set(false);
      }
      prevOpenForStream = nowOpen;
    });
  });

  const canDock = computed(
    () =>
      platform.desktop &&
      !props.overlayOnly &&
      !isForcedOverlay() &&
      !streamingOverlay() &&
      props.paneWidth() >= RIGHT_INSPECTOR_DOCK_THRESHOLD,
  );
  const dockedActive = computed(() => platform.desktop && props.open() && canDock());
  const overlayActive = computed(() => platform.desktop && props.open() && overlayAllowed() && !canDock());
  const mobileActive = computed(() => !platform.desktop && props.open() && overlayAllowed());

  let countedOverlay = false;
  const syncOverlayCount = (active: boolean) => {
    if (active === countedOverlay) return;
    countedOverlay = active;
    overlayInspectorCount.update((n) => Math.max(0, n + (active ? 1 : -1)));
  };
  effect(() => {
    const active = overlayActive() || mobileActive();
    untracked(() => syncOverlayCount(active));
  });
  cleanup(() => syncOverlayCount(false));

  // ── Docked animation state ───────────────────────────────────────────────
  const initialDocked = untracked(dockedActive);
  const dockedMounted = signal(initialDocked);
  const dockedOpacity = createAnimatedValue(initialDocked ? 1 : 0);
  const dockedSlideX = createAnimatedValue(initialDocked ? 0 : 16);
  let dockedAnim: CompositeAnimation | null = null;
  let dockedTimer: ReturnType<typeof setTimeout> | undefined;

  const clearDockedTimer = () => {
    if (dockedTimer !== undefined) {
      clearTimeout(dockedTimer);
      dockedTimer = undefined;
    }
  };

  let dockedInitialized = false;
  let prevDocked = initialDocked;
  let prevOpenForDocked = untracked(props.open);
  let prevOverlayAllowedForDocked = untracked(overlayAllowed);
  effect(() => {
    const active = dockedActive();
    const reduced = reduceMotion();
    const nowOpen = props.open();
    const allowed = overlayAllowed();
    untracked(() => {
      const wasOpen = prevOpenForDocked;
      const wasAllowed = prevOverlayAllowedForDocked;
      prevOpenForDocked = nowOpen;
      prevOverlayAllowedForDocked = allowed;
      if (!dockedInitialized) {
        dockedInitialized = true;
        prevDocked = active;
        return;
      }
      if (active === prevDocked) return;
      prevDocked = active;

      clearDockedTimer();
      dockedAnim?.stop();
      dockedAnim = null;

      // Instant handoff when transitioning directly between docked and overlay while still open,
      // when hidden behind a full-stage view, or under reduced motion.
      const instant =
        reduced ||
        (wasOpen && nowOpen) ||
        (!active && (isForcedOverlay() || !wasAllowed || !allowed)) ||
        (active && !allowed);
      if (instant) {
        dockedMounted.set(active);
        dockedOpacity.set(active ? 1 : 0);
        dockedSlideX.set(active ? 0 : 16);
        return;
      }

      if (active) {
        dockedMounted.set(true);
        if (!isRunning()) {
          animateLayoutPass({
            duration: 240,
            update: { type: "spring", springDamping: 0.96 },
          });
        }
        dockedOpacity.set(0);
        dockedSlideX.set(16);
        dockedAnim = Animated.parallel([
          Animated.timing(dockedOpacity, { toValue: 1, duration: 220, easing: EASING.signature }),
          Animated.spring(dockedSlideX, { toValue: 0, ...SPRING.surface }),
        ]);
        void dockedAnim.start();
      } else {
        if (!isRunning()) {
          animateLayoutPass({
            duration: 240,
            update: { type: "spring", springDamping: 0.96 },
          });
        }
        dockedAnim = Animated.parallel([
          Animated.timing(dockedOpacity, { toValue: 0, duration: 170, easing: EASING.exit }),
          Animated.timing(dockedSlideX, { toValue: 16, duration: 190, easing: EASING.exit }),
        ]);
        void dockedAnim.start();
        dockedTimer = setTimeout(() => {
          dockedTimer = undefined;
          if (!untracked(dockedActive)) dockedMounted.set(false);
        }, EXIT_UNMOUNT_MS);
      }
    });
  });

  // ── Overlay animation state ──────────────────────────────────────────────
  const initialOverlay = untracked(overlayActive);
  const overlayMounted = signal(initialOverlay);
  const overlaySlideX = createAnimatedValue(initialOverlay ? 0 : RIGHT_INSPECTOR_WIDTH);
  const backdropOpacity = createAnimatedValue(initialOverlay ? OVERLAY_SCRIM_OPACITY : 0);
  let overlayAnim: CompositeAnimation | null = null;
  let overlayTimer: ReturnType<typeof setTimeout> | undefined;
  let panelRef: ViewRef | undefined;
  let focusTimer: ReturnType<typeof setTimeout> | undefined;
  let needsInitialFocus = untracked(overlayActive);
  let restoreFocusPending = false;
  let disposed = false;

  const clearOverlayTimer = () => {
    if (overlayTimer !== undefined) {
      clearTimeout(overlayTimer);
      overlayTimer = undefined;
    }
  };
  const clearFocusTimer = () => {
    if (focusTimer !== undefined) {
      clearTimeout(focusTimer);
      focusTimer = undefined;
    }
  };
  const scheduleOverlayFocus = () => {
    clearFocusTimer();
    if (disposed || !untracked(overlayActive) || untracked(() => Boolean(props.suppressInitialFocus?.()))) {
      needsInitialFocus = false;
      return;
    }
    focusTimer = setTimeout(() => {
      focusTimer = undefined;
      if (disposed || !untracked(overlayActive) || untracked(() => Boolean(props.suppressInitialFocus?.()))) return;
      panelRef?.focus();
    }, 0);
  };
  const handleOverlayPanelRef = (node: ViewRef | undefined) => {
    panelRef = node;
    if (node && needsInitialFocus) {
      needsInitialFocus = false;
      scheduleOverlayFocus();
    }
  };

  let prevOverlayForFocus = false;
  effect(() => {
    const active = overlayActive();
    untracked(() => {
      if (active && !prevOverlayForFocus) {
        needsInitialFocus = true;
        if (panelRef) {
          needsInitialFocus = false;
          scheduleOverlayFocus();
        }
      } else if (!active && prevOverlayForFocus) {
        needsInitialFocus = false;
        clearFocusTimer();
        panelRef?.blur();
      }
      prevOverlayForFocus = active;
    });
  });

  let prevOpenForRestore = untracked(props.open);
  effect(() => {
    const nowOpen = props.open();
    untracked(() => {
      if (nowOpen) {
        restoreFocusPending = false;
      } else if (prevOpenForRestore) {
        restoreFocusPending = true;
        queueMicrotask(() => {
          if (disposed || !restoreFocusPending || untracked(props.open)) return;
          restoreFocusPending = false;
          props.onRestoreFocus?.();
        });
      }
      prevOpenForRestore = nowOpen;
    });
  });

  let overlayInitialized = false;
  let prevOverlay = initialOverlay;
  let prevOpenForOverlay = untracked(props.open);
  effect(() => {
    const active = overlayActive();
    const reduced = reduceMotion();
    const nowOpen = props.open();
    untracked(() => {
      const wasOpen = prevOpenForOverlay;
      prevOpenForOverlay = nowOpen;
      if (!overlayInitialized) {
        overlayInitialized = true;
        prevOverlay = active;
        return;
      }
      if (active === prevOverlay) return;
      prevOverlay = active;

      clearOverlayTimer();
      overlayAnim?.stop();
      overlayAnim = null;

      if (reduced || (wasOpen && nowOpen)) {
        overlayMounted.set(active);
        overlaySlideX.set(active ? 0 : RIGHT_INSPECTOR_WIDTH);
        backdropOpacity.set(active ? OVERLAY_SCRIM_OPACITY : 0);
        return;
      }

      if (active) {
        overlayMounted.set(true);
        overlaySlideX.set(RIGHT_INSPECTOR_WIDTH);
        backdropOpacity.set(0);
        overlayAnim = Animated.parallel([
          Animated.spring(overlaySlideX, { toValue: 0, ...SPRING.surface }),
          Animated.timing(backdropOpacity, { toValue: OVERLAY_SCRIM_OPACITY, duration: 200, easing: EASING.signature }),
        ]);
        void overlayAnim.start();
      } else {
        overlayAnim = Animated.parallel([
          Animated.timing(overlaySlideX, { toValue: RIGHT_INSPECTOR_WIDTH, duration: 200, easing: EASING.exit }),
          Animated.timing(backdropOpacity, { toValue: 0, duration: 180, easing: EASING.exit }),
        ]);
        void overlayAnim.start();
        overlayTimer = setTimeout(() => {
          overlayTimer = undefined;
          if (!untracked(overlayActive)) overlayMounted.set(false);
        }, EXIT_UNMOUNT_MS);
      }
    });
  });

  const renderOverlay = (portaled: boolean) => (
    <View
      class={`absolute inset-0 ${portaled ? "" : "z-50 "}${overlayActive() ? "pointer-events-auto" : "pointer-events-none"}`}
    >
      <If when={overlayActive() && !props.escapeBlocked?.()}>
        <Overlay onCancel={props.onClose} class="pointer-events-none" />
      </If>
      <View
        testID={overlayActive() ? props.backdropTestID : undefined}
        class="absolute inset-0 bg-scrim"
        style={{ opacity: backdropOpacity }}
        onPress={props.onClose}
      />
      <View
        ref={handleOverlayPanelRef}
        testID={overlayActive() ? props.overlayTestID : undefined}
        role="dialog"
        accessibilityLabel={props.accessibilityLabel}
        focusable={overlayActive()}
        class={`absolute bottom-0 right-0 top-0 w-[308px] max-w-[86%] border-l-[0.5px] border-hairline shadow-popover ${overlaySurfaceClass()}`}
        style={{
          transform: [{ translateX: overlaySlideX }],
          ...(overlayGlassStyle() ?? {}),
        }}
      >
        {props.inspector()}
      </View>
    </View>
  );

  const portalId = nextPortalOverlayId++;
  let registeredPortal = false;
  const unregisterPortal = () => {
    if (!registeredPortal) return;
    registeredPortal = false;
    portalOverlays.update((list) => list.filter((entry) => entry.id !== portalId));
  };

  effect(() => {
    const shouldPortal = overlayHostCount() > 0 && overlayMounted();
    untracked(() => {
      if (shouldPortal) {
        if (!registeredPortal) {
          registeredPortal = true;
          portalOverlays.update((list) => [...list, { id: portalId, render: () => renderOverlay(true) }]);
        }
      } else {
        unregisterPortal();
      }
    });
  });

  cleanup(() => {
    disposed = true;
    restoreFocusPending = false;
    needsInitialFocus = false;
    unregisterPortal();
    clearDockedTimer();
    clearOverlayTimer();
    clearFocusTimer();
    dockedAnim?.stop();
    overlayAnim?.stop();
    panelRef = undefined;
  });

  const inlineOverlayNode = (
    <If when={overlayHostCount() === 0 && overlayMounted()}>
      {renderOverlay(false)}
    </If>
  );

  const dockedNode = (
    <If when={dockedActive() || dockedMounted()}>
      <View
        testID={dockedActive() ? props.dockedTestID : undefined}
        class={`h-full shrink-0 overflow-hidden ${dockedActive() && overlayAllowed() ? "pointer-events-auto" : "pointer-events-none"}`}
        style={{ width: dockedActive() ? RIGHT_INSPECTOR_WIDTH : 0 }}
      >
        <If when={dockedActive() && overlayAllowed() && props.closeOnEscape && !props.escapeBlocked?.()}>
          <Overlay onCancel={props.onClose} class="pointer-events-none" />
        </If>
        <If when={dockedMounted()}>
          <View
            class={`h-full w-[308px] shrink-0 border-l-[0.5px] border-hairline ${dockedSurfaceClass()}`}
            style={{
              opacity: dockedOpacity,
              transform: [{ translateX: dockedSlideX }],
              ...(dockedGlassStyle() ?? {}),
            }}
          >
            {props.inspector()}
          </View>
        </If>
      </View>
    </If>
  );

  const mobileNode = (
    <If when={!platform.desktop}>
      <MobileSheet open={mobileActive()} onClose={props.onClose} title={props.mobileTitle?.()}>
        <View class="min-h-0 flex-1">{props.inspector()}</View>
      </MobileSheet>
    </If>
  );

  if (props.overlayOnly) {
    return (
      <>
        {inlineOverlayNode}
        {mobileNode}
      </>
    );
  }

  return (
    <>
      <RightInspectorFrameContext.Provider value={{ dockedRightInset: () => (dockedActive() ? RIGHT_INSPECTOR_WIDTH : 0) }}>
        <View class="relative min-w-0 flex-1">
          {props.children}
          {inlineOverlayNode}
        </View>
      </RightInspectorFrameContext.Provider>
      {dockedNode}
      {mobileNode}
    </>
  );
}
