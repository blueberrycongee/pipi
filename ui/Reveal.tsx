import { batch, cleanup, computed, context, createAnimatedValue, effect, lifecycle, Overlay, platform, reduceMotion, signal, untracked, View } from "nsh";
import type { AnimatedValue, JSX, ViewStyle } from "nsh";
import { Button as BaseButton, Collapsible } from "nsh/base";
import { nonMacTitleBarTopPadding } from "../lib/platform-chrome";
import { glassDuringResize } from "../lib/resize";
import { DURATION, EASING } from "./motion";
import { PLATFORM_GLASS_REGULAR, POPUP, SCRIM } from "./styles";

/**
 * Standard vertical flow presence:
 *
 * Expands and collapses an item in a vertical stack using `Collapsible`'s
 * scoped native spring (`ElementRef::animate_layout`, ~265ms critically damped)
 * paired with compositor-driven opacity + subtle vertical glide — without ever
 * invoking global `LayoutAnimation.configureNext` (so virtualized `List`s
 * elsewhere in the window are never disturbed).
 *
 * - Mounts at rest when `open` is already `true` on initial render.
 * - Animates height + opacity + `translateY` on both `false → true` and `true → false`.
 * - Pass `instant` when an item is replaced in-place in the same commit (such
 *   as a draft session graduating into its saved `SessionRow`), skipping the
 *   collapse while re-arming the 0pt region on the next microtask for future opens.
 */
export function Reveal(props: {
  open: boolean;
  instant?: boolean;
  offset?: number;
  children: JSX.Element;
}) {
  const shift = () => props.offset ?? -4;
  const initiallyOpen = untracked(() => props.open);
  const reveal = signal(true);
  const opacity = createAnimatedValue(initiallyOpen ? 1 : 0);
  const translateY = createAnimatedValue(initiallyOpen ? 0 : shift());
  let wasOpen = initiallyOpen;

  effect(() => {
    const isOpen = props.open;
    if (isOpen === wasOpen) return;
    wasOpen = isOpen;
    const skip = Boolean(untracked(() => props.instant));
    void opacity.stop();
    void translateY.stop();
    if (!isOpen && skip) {
      reveal.set(false);
      opacity.set(0);
      translateY.set(untracked(shift));
      queueMicrotask(() => {
        if (!wasOpen) reveal.set(true);
      });
      return;
    }
    if (!untracked(reveal)) reveal.set(true);
    if (skip || untracked(reduceMotion)) {
      opacity.set(isOpen ? 1 : 0);
      translateY.set(isOpen ? 0 : untracked(shift));
      return;
    }
    const d = untracked(shift);
    // From the live values, like `Presence`/`FloatingLayer`: a re-open
    // mid-collapse dips back open instead of blinking to 0 first.
    if (isOpen) {
      void opacity.timing(1, { duration: DURATION.fast, easing: EASING.entrance });
      void translateY.timing(0, { duration: DURATION.base, easing: EASING.signature });
    } else {
      void opacity.timing(0, { duration: 150, easing: EASING.exit });
      void translateY.timing(d, { duration: DURATION.fast, easing: EASING.exit });
    }
  });

  cleanup(() => {
    void opacity.stop();
    void translateY.stop();
  });

  return (
    <Collapsible
      open={props.open}
      reveal={reveal()}
      content={
        <View
          class={props.open ? undefined : "pointer-events-none"}
          style={{ opacity, transform: [{ translateY }] }}
        >
          {props.children}
        </View>
      }
    />
  );
}

/**
 * Retains the last defined value from `read` so a collapsing `<Reveal>` or
 * `<Presence>` keeps rendering its outgoing content until unmount instead of
 * blanking on the first exit frame.
 */
export interface KeptLast<T> {
  (): T | undefined;
  /** Drops the outgoing value once its exit has finished; the next read starts clean. */
  release: () => void;
}

export function keepLast<T>(read: () => T | undefined, initial?: T): KeptLast<T> {
  let held = initial;
  const kept = (() => {
    const next = read();
    if (next !== undefined) held = next;
    return next ?? held;
  }) as KeptLast<T>;
  kept.release = () => {
    held = initial;
  };
  return kept;
}

/**
 * An animated channel that only comes into being once something actually moves.
 * A recycled `List` cell that never animates — an idle status badge, a settled
 * label — then holds no native node at all, while the first real move allocates
 * it at exactly the value it would have been created with eagerly.
 */
export interface LazyAnimated {
  /** The value, created at `initial` on first use. */
  get(): AnimatedValue;
  /** The value if it exists yet; reading never creates one. */
  peek(): AnimatedValue | undefined;
  /** Stops what it is playing, without creating it. */
  stop(): void;
}

const lazyAnimatedCounts = new Map<string, number>();

/** Test-only: how many native animated nodes `label`'s lazy channels have created. */
export function _lazyAnimatedAllocationsForProbe(label: string): number {
  return lazyAnimatedCounts.get(label) ?? 0;
}

/** A channel created on first use, `label` counting it for the allocation tests. */
export function lazyAnimated(initial: () => number, label = "animated"): LazyAnimated {
  // The channel's own "is it there yet" signal: a style that shows the channel only
  // once it exists (an edited bubble's ink, a rolling label's glide) reads `peek()`
  // and follows the swap when the first real move creates it. A signal is not a
  // native node — what these channels save is the compositor's.
  const made = signal<AnimatedValue | undefined>(undefined);
  return {
    get() {
      let value = untracked(made);
      if (!value) {
        value = createAnimatedValue(initial());
        lazyAnimatedCounts.set(label, (lazyAnimatedCounts.get(label) ?? 0) + 1);
        made.set(value);
      }
      return value;
    },
    peek: () => made(),
    stop() {
      void untracked(made)?.stop();
    },
  };
}

/**
 * The machine behind `<Presence>`, on accessors so it can be driven (and its
 * allocations counted) outside a mounted view.
 */
export function presenceMotion(
  show: () => boolean,
  options: { duration?: () => number | undefined; scaleFrom?: () => number | undefined; visible?: () => boolean } = {},
) {
  const enterMs = () => options.duration?.() ?? DURATION.fast;
  const exitMs = () => Math.round(enterMs() * 0.8);
  const fromScale = () => options.scaleFrom?.() ?? 0.78;
  const initiallyShown = untracked(show);
  const mounted = signal(initiallyShown);
  const opacity = lazyAnimated(() => (initiallyShown ? 1 : 0), "presence");
  const scale = lazyAnimated(() => (initiallyShown ? 1 : fromScale()), "presence");
  let wasShown = initiallyShown;
  let needsCatchup = false;
  let seq = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  effect(() => {
    const now = show();
    const awake = (options.visible?.() ?? true) && lifecycle() === "active";
    if (!awake) {
      seq += 1;
      clearTimeout(timer);
      timer = undefined;
      if (now !== wasShown || untracked(mounted) || opacity.peek() || scale.peek()) needsCatchup = true;
      wasShown = now;
      const o = opacity.peek();
      const sc = scale.peek();
      if (o) {
        void o.stop();
        o.set(now ? 1 : 0);
      }
      if (sc) {
        void sc.stop();
        sc.set(now ? 1 : untracked(fromScale));
      }
      if (!now) mounted.set(false);
      return;
    }
    if (needsCatchup) {
      needsCatchup = false;
      seq += 1;
      clearTimeout(timer);
      timer = undefined;
      if (now) {
        const o = opacity.get();
        const sc = scale.get();
        void o.stop();
        void sc.stop();
        o.set(1);
        sc.set(1);
        mounted.set(true);
      } else {
        const o = opacity.peek();
        const sc = scale.peek();
        if (o) {
          void o.stop();
          o.set(0);
        }
        if (sc) {
          void sc.stop();
          sc.set(untracked(fromScale));
        }
        mounted.set(false);
      }
      wasShown = now;
      return;
    }
    if (now === wasShown) return;
    wasShown = now;
    const mySeq = ++seq;
    clearTimeout(timer);
    // Reversals continue from the live values — a mid-exit re-show dips back up,
    // never snapping a visible indicator to 0 first (`FloatingLayer`'s pattern).
    const o = opacity.get();
    const s = scale.get();
    void o.stop();
    void s.stop();
    if (untracked(reduceMotion)) {
      o.set(now ? 1 : 0);
      s.set(now ? 1 : untracked(fromScale));
      mounted.set(now);
      return;
    }
    const s0 = untracked(fromScale);
    if (now) {
      mounted.set(true);
      void o.timing(1, { duration: untracked(enterMs), easing: EASING.entrance });
      void s.timing(1, { duration: untracked(enterMs), easing: EASING.entrance });
    } else {
      const ms = untracked(exitMs);
      void o.timing(0, { duration: ms, easing: EASING.exit });
      void s.timing(s0, { duration: ms, easing: EASING.exit });
      timer = setTimeout(() => {
        if (seq === mySeq) mounted.set(false);
      }, ms + 16);
    }
  });

  cleanup(() => {
    clearTimeout(timer);
    opacity.stop();
    scale.stop();
  });

  return { mounted, opacity, scale };
}

/**
 * Standard inline presence for fixed-slot indicators (such as a row's running
 * Pip or status badge) whose enter/exit does not reflow sibling heights:
 * fades and scales in on show, fades and scales out before unmounting on hide.
 * Its native nodes are created by the first show — an indicator that never
 * appeared holds none — and never during an exit.
 */
export function Presence(props: {
  show: boolean;
  duration?: number;
  scaleFrom?: number;
  class?: string;
  testID?: string;
  accessibilityLabel?: string;
  children: JSX.Element;
}) {
  const layerActive = LayerActive();
  const motion = presenceMotion(() => props.show, { duration: () => props.duration, scaleFrom: () => props.scaleFrom, visible: layerActive });

  return (
    <If when={motion.mounted()}>
      <View
        testID={props.testID}
        class={`${props.class ?? ""}${props.show ? "" : " pointer-events-none"}`}
        accessibilityLabel={props.accessibilityLabel}
        style={{ opacity: motion.opacity.get(), transform: [{ scale: motion.scale.get() }] }}
      >
        {props.children}
      </View>
    </If>
  );
}

/**
 * Accessor context reporting whether the enclosing `FloatingLayer` / `ViewDeck`
 * pane is currently active on screen (`true` outside any layer/deck). Controls
 * such as `TextField` subscribe so inputs inside a pane hidden via
 * `display: "none"` or a closing sheet immediately release keyboard focus.
 */
export const LayerActive = context<() => boolean>(() => true);

/** One pane inside a `ViewDeck`. */
export interface DeckPane<K extends string> {
  id: K;
  render: () => JSX.Element;
}

/**
 * The one style a deck pane wears (INV-05): an active pane has **no** `display`
 * of its own — `View` keeps nsh's default vertical column flex — and an inactive
 * pane is hidden with `display: "none"` so it stays mounted at steady opacity.
 * Exported (and unit-tested) because `display: "flex"` on an active pane is the
 * silent way nsh's column layout turns into a row and every pane drifts apart.
 */
export function deckPaneStyle(active: boolean): ViewStyle | undefined {
  return active ? undefined : { display: "none" };
}

/** The layer's own clocks (INV-11): bounded `timing` curves only, so a closing
 * sheet can never leave `nsh` non-idle on an unbounded spring. */
export const FLOATING_LAYER_TIMING = { openMs: 180, closeMs: 140 } as const;

/**
 * Multi-pane switcher inside an already-open surface (such as Settings sections
 * and subpages). Lazily mounts each pane on its first visit and keeps visited
 * panes alive (`display: "none"` when inactive) at steady `opacity: 1`:
 *
 * - Synchronous `visited` tracking ensures outgoing and incoming panes switch in
 *   the same commit with zero blank or translucent gap frames.
 * - Revisiting a pane (such as `General` with 14 `<Pip>` canvases or `Agents` with
 *   18 `<AgentLogo>` canvases, or returning from `Providers` to `Agents`) swaps
 *   `display` in place without cold-remounting canvases or losing filter/scroll state.
 * - Active panes omit `display` (`undefined`) so `View` keeps nsh's default
 *   vertical column flex layout (`LayoutStyle.display` defaults `"flex"` to row).
 */
export function ViewDeck<K extends string>(props: {
  active: K;
  panes: readonly DeckPane<K>[];
  class?: string;
}) {
  const parentActive = LayerActive();
  const seen = new Set<K>();
  const visited = computed(() => {
    seen.add(props.active);
    return new Set(seen);
  });

  return (
    <View class={props.class ?? "min-h-0 min-w-0 flex-1"}>
      <Each of={props.panes} key={(pane) => pane.id}>
        {(pane) => {
          const id = () => pane().id;
          const isVisited = () => visited().has(id());
          const isActive = () => props.active === id();
          const paneActive = () => parentActive() && isActive();
          return (
            <If when={isVisited()}>
              <View
                class="min-h-0 min-w-0 flex-1"
                style={deckPaneStyle(isActive())}
              >
                <LayerActive.Provider value={paneActive}>{pane().render()}</LayerActive.Provider>
              </View>
            </If>
          );
        }}
      </Each>
    </View>
  );
}

/**
 * Mounts an overlay only after it is first asked for, then leaves its layer
 * alive so close transitions and in-open state keep their semantics: nothing
 * of a palette, a dialog or Settings is built before it is first opened.
 *
 * The child it mounts is open (`FloatingLayer` reads its own `open`, which is
 * already `true` at that instant), so the layer must be the thing that enters:
 * see `FloatingLayer`'s own-open mount below.
 */
export function LazyMount(props: { when: boolean; children: JSX.Element }) {
  const everOpened = signal(untracked(() => props.when));
  effect(() => {
    if (props.when && !everOpened()) everOpened.set(true);
  });
  return <If when={everOpened()}>{props.children}</If>;
}

/**
 * Test/perf probe: `mounts` counts every `FloatingLayer` that came into being
 * and `entrances` the ones that mounted already open (a `LazyMount` child's
 * first open) and entered from the hidden pose. `Harness` mirrors it to
 * storage so a test can hold first opens to the same motion as later ones.
 */
export const floatingLayerProbe = { mounts: 0, entrances: 0 };

/**
 * Standard in-window glass layer over `SCRIM` (`z-40`, below `Toasts`):
 *
 * - Batches starting pose (`opacity: 0`, `scale: 0.97`, `translateY: 8`) with
 *   `mounted.set(true)` so the first mounted frame never paints a stale pose.
 * - A layer that is already open when it comes into being (`LazyMount`'s child)
 *   is born in that same hidden pose and enters with the same curves, so a
 *   first open glides like every later one instead of appearing settled.
 * - Reverses smoothly from live UI-thread values if re-opened mid-close
 *   (`mounted()` still `true`), never snapping a visible panel back to `0`.
 * - Uses bounded `DURATION.fast` (`180ms`) `timing` curves (`<= 220ms`,
 *   `FLOATING_LAYER_TIMING`) rather than unbounded springs that keep `nsh` non-idle.
 * - Registers a childless `<Overlay onCancel>` while open so `Escape` closes
 *   the layer even when a `TextField` inside it holds focus, while yielding to
 *   any `<Popover>` or `<Dialog>` opened on top of it.
 */
export function FloatingLayer(props: {
  open: boolean;
  openMs?: number;
  onClose: () => void;
  closeLabel: string;
  /** The full-window frame's classes, replacing `items-center justify-center
   * p-6`: where the panel stands and the padding that keeps it off the edges. */
  frameClass?: string;
  /** Inline frame layout values (notably platform-safe padding) classes cannot compute. */
  frameStyle?: ViewStyle;
  panelClass?: string;
  testID?: string;
  /** Keyboard/cancel dismissal; defaults to `onClose` so scrim clicks can keep different semantics. */
  onEscape?: () => void;
  /** Called once a close transition has fully unmounted the layer. */
  onExit?: () => void;
  children: JSX.Element;
}) {
  const parentActive = LayerActive();
  const layerActive = () => parentActive() && props.open;
  const initiallyOpen = untracked(() => props.open);
  const openMs = () => Math.min(FLOATING_LAYER_TIMING.openMs, props.openMs ?? FLOATING_LAYER_TIMING.openMs);
  // A layer that is already open when it mounts is a `LazyMount`'s child: it
  // exists because the reader just asked for it. It enters from the hidden
  // pose like one opening on screen — settling it on the spot (the old
  // `initiallyOpen` shortcut, which the open effect then saw as unchanged) made
  // every first open a cut and only the second one a glide.
  const entersOnMount = initiallyOpen && !untracked(reduceMotion) && untracked(openMs) > 0;
  const settledAtMount = initiallyOpen && !entersOnMount;
  const mounted = signal(initiallyOpen);
  const scrimOpacity = createAnimatedValue(settledAtMount ? 1 : 0);
  const panelOpacity = createAnimatedValue(settledAtMount ? 1 : 0);
  const panelScale = createAnimatedValue(settledAtMount ? 1 : 0.97);
  const panelY = createAnimatedValue(settledAtMount ? 0 : 8);
  let wasOpen = initiallyOpen;
  let enterOnMount = entersOnMount;
  let counted = false;
  let seq = 0;
  let exitTimer: ReturnType<typeof setTimeout> | undefined;

  effect(() => {
    const isOpen = props.open;
    const entersNow = enterOnMount;
    enterOnMount = false;
    if (!counted) {
      counted = true;
      floatingLayerProbe.mounts += 1;
      if (entersNow) floatingLayerProbe.entrances += 1;
    }
    if (isOpen === wasOpen && !entersNow) return;
    wasOpen = isOpen;
    const mySeq = ++seq;
    const reduced = untracked(reduceMotion);
    untracked(() => {
      clearTimeout(exitTimer);
      void scrimOpacity.stop();
      void panelOpacity.stop();
      void panelScale.stop();
      void panelY.stop();
      if (isOpen) {
        const alreadyMounted = mounted();
        const duration = openMs();
        if (reduced || duration <= 0) {
          batch(() => {
            scrimOpacity.set(1);
            panelOpacity.set(1);
            panelScale.set(1);
            panelY.set(0);
            if (!alreadyMounted) mounted.set(true);
          });
          return;
        }
        if (!alreadyMounted) {
          batch(() => {
            scrimOpacity.set(0);
            panelOpacity.set(0);
            panelScale.set(0.97);
            panelY.set(8);
            mounted.set(true);
          });
        }
        void scrimOpacity.timing(1, { duration, easing: EASING.entrance });
        void panelOpacity.timing(1, { duration, easing: EASING.signature });
        void panelScale.timing(1, { duration, easing: EASING.signature });
        void panelY.timing(0, { duration, easing: EASING.signature });
      } else if (mounted()) {
        if (reduced) {
          batch(() => {
            scrimOpacity.set(0);
            panelOpacity.set(0);
            mounted.set(false);
          });
          props.onExit?.();
          return;
        }
        const ms = FLOATING_LAYER_TIMING.closeMs;
        void scrimOpacity.timing(0, { duration: ms, easing: EASING.exit });
        void panelOpacity.timing(0, { duration: ms, easing: EASING.exit });
        void panelScale.timing(0.98, { duration: ms, easing: EASING.exit });
        void panelY.timing(6, { duration: ms, easing: EASING.exit });
        exitTimer = setTimeout(() => {
          if (seq === mySeq) {
            mounted.set(false);
            props.onExit?.();
          }
        }, ms + 16);
      }
    });
  });

  cleanup(() => {
    clearTimeout(exitTimer);
    void scrimOpacity.stop();
    void panelOpacity.stop();
    void panelScale.stop();
    void panelY.stop();
  });

  const resolvedFrameStyle = (): ViewStyle | undefined => {
    const safeTop =
      !props.frameClass && platform.desktop && platform.os !== "macos"
        ? nonMacTitleBarTopPadding(24)
        : undefined;
    if (safeTop === undefined) return props.frameStyle;
    if (!props.frameStyle) return { paddingTop: safeTop };
    const existingTop = typeof props.frameStyle.paddingTop === "number" ? props.frameStyle.paddingTop : 0;
    return {
      ...props.frameStyle,
      paddingTop: Math.max(safeTop, existingTop),
    };
  };

  return (
    <If when={mounted()}>
      <View
        testID={props.testID}
        class={`absolute inset-0 z-40 ${props.frameClass ?? "items-center justify-center p-6"}${props.open ? "" : " pointer-events-none"}`}
        style={resolvedFrameStyle()}
      >
        <View class={`pointer-events-none absolute inset-0 ${SCRIM}`} style={{ opacity: scrimOpacity }} />
        <If when={props.open}>
          <Overlay onCancel={props.onEscape ?? props.onClose} class="pointer-events-none" />
          <BaseButton
            testID={props.testID ? `${props.testID}-scrim` : undefined}
            onPress={props.onClose}
            accessibilityLabel={props.closeLabel}
            class="absolute inset-0"
          />
        </If>
        <View
          testID={props.testID ? `${props.testID}-panel` : undefined}
          class={`overflow-hidden ${POPUP} ${props.panelClass ?? ""}${props.open ? "" : " pointer-events-none"}`}
          style={{ ...glassDuringResize(PLATFORM_GLASS_REGULAR), opacity: panelOpacity, transform: [{ translateY: panelY }, { scale: panelScale }] }}
        >
          <LayerActive.Provider value={layerActive}>{props.children}</LayerActive.Provider>
        </View>
      </View>
    </If>
  );
}
