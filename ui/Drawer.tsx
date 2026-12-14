import {
  cleanup,
  createAnimatedValue,
  effect,
  Keyboard,
  PanResponder,
  platform,
  reduceMotion,
  signal,
  untracked,
  View,
  windowSize,
} from "nsh";
import type { JSX, ViewStyle } from "nsh";
import { hapticLight, hapticSelection, wasRecentHorizontalScrollTouch } from "../lib/layout";
import { SCRIM } from "./styles";

/**
 * Critically damped spring for interactive drawer settle (~230ms, zero wobble).
 * Stiffness 420, damping 41, mass 1 => omega_0 = 20.494, zeta = 1.000.
 */
const DRAWER_SPRING = { stiffness: 420, damping: 41, mass: 1 } as const;
const OMEGA = Math.sqrt(DRAWER_SPRING.stiffness / DRAWER_SPRING.mass);

/** Extra sidebar skirt to the left of x=0 so slight rubber-band over-drag never reveals a gap. */
const OVERSCROLL_SKIRT = 24;

/** Left-edge zone (pt) that always yields to the drawer even over horizontal scrollables. */
const EDGE_OVERRIDE_PX = 36;
/** Android gesture-navigation left-edge back zone (pt): yield to the OS back gesture when closed. */
const ANDROID_BACK_EDGE_PX = 24;

/** Flick velocity & travel thresholds (pt/s & pt) so deliberate flicks feel effortless while accidental twitches spring back. */
const OPEN_FLICK_VELOCITY = 420;
const OPEN_FLICK_MIN_DX = 48;
const FAST_FLICK_VELOCITY = 760;
const FAST_FLICK_MIN_DX = 28;
const CLOSE_FLICK_VELOCITY = 360;
const CLOSE_FLICK_MIN_DX = 32;

/** Analytical position of a critically damped spring at `elapsedSec`, for zero-jump mid-flight grabs. */
function evalSpring(from: number, to: number, v0: number, elapsedSec: number): number {
  if (elapsedSec <= 0) return from;
  if (elapsedSec >= 0.6) return to;
  const x0 = from - to;
  return to + (x0 + (v0 + OMEGA * x0) * elapsedSec) * Math.exp(-OMEGA * elapsedSec);
}

/**
 * Physics-driven left sidebar drawer for mobile and narrow layouts:
 * - One normalized `progress` (0..1) drives drawer slide, pushed chat pane
 *   translation, and dimming scrim in lockstep on the UI thread (zero desync).
 * - Kept warm under `display: "none"` when closed so the first drag frame has
 *   zero cold-mount stutter, while hidden from tests & assistive tech.
 * - Subtracts gesture activation offset (`startDx`) so dragging never jumps on
 *   frame 1, and tracks live spring position analytically so grabbing mid-flight
 *   or swiping shut after a button press catches cleanly at the exact pixel.
 * - Native `panActivation` fails on vertical scroll so conversation scrolling
 *   never fights the drawer; mid-screen horizontal scrollables (code blocks,
 *   tables) keep their touches unless the swipe starts from the left edge.
 */
export function SwipeDrawer(props: {
  open: () => boolean;
  onOpenChange: (open: boolean) => void;
  /** When false (wide desktop), renders children straight through with no gesture hooks. */
  enabled?: () => boolean;
  drawer: JSX.Element;
  drawerClass?: string;
  drawerStyle?: ViewStyle;
  children: JSX.Element;
}) {
  const activeEnabled = () => (props.enabled ? props.enabled() : true);
  /** ~82% of screen width, capped at 320pt so a generous strip of the chat stays visible to tap/drag back. */
  const drawerWidth = () => Math.min(320, Math.max(260, Math.round(windowSize().width * 0.82)));

  const initialOpen = untracked(() => activeEnabled() && props.open());
  const widthVal = createAnimatedValue(untracked(drawerWidth));
  const progress = createAnimatedValue(initialOpen ? 1 : 0);

  /** Mounted & displayed while open, dragging, or settling closed. Kept in memory via `display: "none"` when at rest closed. */
  const visible = signal(initialOpen);
  const dragging = signal(false);

  // Sync width animated value on rotation / resize without rebuilding nodes,
  // skipping wide-desktop resizes where the swipe drawer is inactive.
  let lastSyncedWidth = untracked(drawerWidth);
  effect(() => {
    if (!activeEnabled()) return;
    const nextWidth = drawerWidth();
    if (nextWidth === lastSyncedWidth) return;
    lastSyncedWidth = nextWidth;
    widthVal.set(nextWidth);
  });

  // UI-thread-derived transforms & scrim opacity — guaranteed zero desync at 120Hz.
  const rubber = progress.interpolate({
    inputRange: [0, 1, 1.15],
    outputRange: [0, 1, 1.045],
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  const drawerX = rubber.sub(1).mul(widthVal);
  const paneX = rubber.mul(widthVal);
  const scrimOpacity = progress.interpolate({
    inputRange: [0, 1],
    outputRange: [0, 1],
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  // Authoritative JS-side mirror of `progress` + in-flight spring parameters.
  let liveProgress = initialOpen ? 1 : 0;
  let flight: { from: number; to: number; v0: number; at: number } | null = null;
  let grabProgress = liveProgress;
  let startDx = 0;
  let crossedCommit = initialOpen;
  let pendingVelocity = 0;
  let settleEpoch = 0;
  let hideFallback: ReturnType<typeof setTimeout> | undefined;

  const clearHideFallback = () => {
    if (hideFallback !== undefined) {
      clearTimeout(hideFallback);
      hideFallback = undefined;
    }
  };

  const currentProgress = (): number => {
    if (!flight) return liveProgress;
    const elapsed = (Date.now() - flight.at) / 1000;
    return evalSpring(flight.from, flight.to, flight.v0, elapsed);
  };

  const finishClose = () => {
    clearHideFallback();
    if (!untracked(props.open) && !untracked(dragging)) {
      visible.set(false);
    }
  };

  const settleTo = (open: boolean, velocityPerSec: number) => {
    const target = open ? 1 : 0;
    const from = currentProgress();
    const epoch = ++settleEpoch;
    clearHideFallback();
    void progress.stop();

    if (untracked(reduceMotion)) {
      flight = null;
      liveProgress = target;
      progress.set(target);
      if (!open) visible.set(false);
      return;
    }

    const v0 = Math.max(-6, Math.min(6, velocityPerSec));
    liveProgress = target;
    flight = { from, to: target, v0, at: Date.now() };
    void progress.spring(target, { ...DRAWER_SPRING, velocity: v0 }).then(({ finished }) => {
      if (epoch !== settleEpoch) return;
      flight = null;
      liveProgress = target;
      if (finished && !open) finishClose();
    });

    if (!open) {
      // Safety net in case reduced-motion or engine cancellation suppresses `.then`.
      hideFallback = setTimeout(() => {
        if (epoch === settleEpoch) finishClose();
      }, 360);
    }
  };

  // React to external open/close changes (menu button tap, picking a session, scrim tap, Android back).
  let prevOpen = initialOpen;
  let prevEnabled = untracked(activeEnabled);
  effect(() => {
    const enabled = activeEnabled();
    const open = enabled && props.open();
    untracked(() => {
      if (!enabled) {
        const wasEnabled = prevEnabled;
        prevEnabled = false;
        if (!wasEnabled) return;
        prevOpen = false;
        flight = null;
        liveProgress = 0;
        settleEpoch++;
        clearHideFallback();
        void progress.stop();
        progress.set(0);
        dragging.set(false);
        visible.set(false);
        return;
      }
      prevEnabled = true;
      if (dragging()) {
        prevOpen = open;
        return;
      }
      if (open === prevOpen) return;
      prevOpen = open;
      const v0 = pendingVelocity;
      pendingVelocity = 0;
      if (open) {
        clearHideFallback();
        visible.set(true);
        settleTo(true, v0);
      } else {
        settleTo(false, v0);
      }
    });
  });

  cleanup(() => {
    settleEpoch++;
    clearHideFallback();
    void progress.stop();
  });

  const shouldCaptureMove = (dx: number, dy: number, x0: number): boolean => {
    if (!untracked(activeEnabled)) return false;
    const absX = Math.abs(dx);
    const absY = Math.abs(dy);
    const isOpen = currentProgress() > 0.05;

    if (isOpen) {
      // While open (or mid-flight): horizontal leftward drag anywhere closes cleanly.
      if (dx < -8 && absX > absY * 1.25) return true;
      // Gentle rubber-band if pulling further right on the already-open drawer.
      if (dx > 16 && absX > absY * 1.8) return true;
      return false;
    }

    // While closed: rightward horizontal swipe opens the drawer.
    if (dx <= 10 || absX <= absY * 1.35) return false;
    // On Android, yield left-edge swipes to the OS system back gesture.
    if (platform.os === "android" && x0 < ANDROID_BACK_EDGE_PX) return false;
    // Yield to horizontal code blocks / tables unless the finger started near the left edge.
    if (x0 >= EDGE_OVERRIDE_PX && wasRecentHorizontalScrollTouch()) return false;
    return true;
  };

  const pan = PanResponder.create({
    onMoveShouldSetPanResponderCapture: (_e, g) => shouldCaptureMove(g.dx, g.dy, g.x0),
    onMoveShouldSetPanResponder: (_e, g) => shouldCaptureMove(g.dx, g.dy, g.x0),
    onPanResponderTerminationRequest: () => false,
    onPanResponderGrant: (_e, g) => {
      Keyboard.dismiss();
      clearHideFallback();
      const start = currentProgress();
      settleEpoch++;
      flight = null;
      void progress.stop();
      grabProgress = start;
      liveProgress = start;
      startDx = g.dx;
      crossedCommit = start >= 0.5;
      visible.set(true);
      dragging.set(true);
    },
    onPanResponderMove: (_e, g) => {
      const w = drawerWidth();
      const delta = g.dx - startDx;
      const raw = grabProgress + delta / w;
      const next = raw < 0 ? 0 : raw > 1 ? 1 + Math.min(0.15, (raw - 1) * 0.35) : raw;
      liveProgress = next;
      progress.set(next);

      const threshold = grabProgress > 0.5 ? 0.62 : 0.35;
      const past = next >= threshold;
      if (past !== crossedCommit) {
        crossedCommit = past;
        hapticSelection();
      }
    },
    onPanResponderRelease: (_e, g) => {
      const w = drawerWidth();
      const delta = g.dx - startDx;
      const vx = g.vx;
      const wasOpen = grabProgress > 0.5;

      let nextOpen: boolean;
      if ((vx > OPEN_FLICK_VELOCITY && delta >= OPEN_FLICK_MIN_DX) || (vx > FAST_FLICK_VELOCITY && delta >= FAST_FLICK_MIN_DX)) {
        nextOpen = true;
      } else if (vx < -CLOSE_FLICK_VELOCITY && delta <= -CLOSE_FLICK_MIN_DX) {
        nextOpen = false;
      } else {
        const projected = liveProgress + (Math.abs(delta) >= FAST_FLICK_MIN_DX ? (vx / w) * 0.16 : 0);
        nextOpen = projected >= (wasOpen ? 0.62 : 0.38);
      }

      dragging.set(false);
      const velocityPerSec = vx / w;
      const currentOpen = untracked(props.open);
      if (nextOpen !== currentOpen) {
        if (nextOpen !== crossedCommit) hapticLight();
        pendingVelocity = velocityPerSec;
        props.onOpenChange(nextOpen);
      } else {
        settleTo(nextOpen, velocityPerSec);
      }
    },
    onPanResponderTerminate: (_e, g) => {
      const w = drawerWidth();
      const wasOpen = grabProgress > 0.5;
      const nextOpen = liveProgress >= (wasOpen ? 0.62 : 0.35);
      dragging.set(false);
      const velocityPerSec = g.vx / w;
      if (nextOpen !== untracked(props.open)) {
        pendingVelocity = velocityPerSec;
        props.onOpenChange(nextOpen);
      } else {
        settleTo(nextOpen, velocityPerSec);
      }
    },
  });

  const shownNow = () => activeEnabled() && (visible() || dragging());
  const scrimInteractive = () => activeEnabled() && props.open() && !dragging();

  return (
    <View
      class="relative min-w-0 flex-1 overflow-hidden"
      panActivation={activeEnabled() ? { activeOffsetX: 10, failOffsetY: 12, ...(props.open() ? {} : { direction: "right" as const }) } : undefined}
      {...(activeEnabled() ? pan.panHandlers : undefined)}
    >
      {/* Main pane: glides right in 1:1 lockstep with the drawer while active, untouched at rest on desktop. */}
      <View
        class="relative min-w-0 flex-1"
        style={activeEnabled() ? { transform: [{ translateX: paneX }] } : undefined}
      >
        {props.children}
        {/* Visual dim layer locked directly onto the pushed pane so scrim & slide never desync. */}
        <View
          class={`pointer-events-none absolute inset-0 z-30 ${SCRIM}`}
          style={{ opacity: scrimOpacity, display: shownNow() ? undefined : "none" }}
        />
      </View>

      {/* Tappable scrim strip and warm drawer panel: only mounted while drawer mode is enabled (never duplicated alongside desktop split sidebar). */}
      <If when={activeEnabled()}>
        <View
          testID="sidebar-scrim"
          role="button"
          accessibilityLabel="Close sidebar"
          onPress={() => {
            hapticLight();
            props.onOpenChange(false);
          }}
          class="absolute inset-y-0 right-0 z-35"
          style={{
            left: drawerWidth(),
            display: scrimInteractive() ? undefined : "none",
          }}
        />

        {/* Drawer panel: kept warm via `display: "none"` when closed for zero first-frame hitch. */}
        <View
          testID="sidebar-drawer"
          accessibilityElementsHidden={!shownNow()}
          class={`absolute inset-y-0 z-40 border-r border-sidebar-border shadow-raised ${props.drawerClass ?? "bg-sidebar"}`}
          style={{
            left: -OVERSCROLL_SKIRT,
            width: drawerWidth() + OVERSCROLL_SKIRT,
            paddingLeft: OVERSCROLL_SKIRT,
            transform: [{ translateX: drawerX }],
            display: shownNow() ? undefined : "none",
            ...props.drawerStyle,
          }}
        >
          {props.drawer}
        </View>
      </If>
    </View>
  );
}
