import { cleanup, computed, effect, reduceMotion, signal, Text, untracked, View } from "nsh";
import type { ViewStyle } from "nsh";
import { appForeground, EASING } from "./motion";
import { LayerActive, lazyAnimated } from "./Reveal";

/**
 * Status words that change in place — "Thinking" morphing into "Reading
 * file.ts" as work goes on.
 *
 * In `pace` mode (aggregated tool-call rows and live turn previews), rapid
 * bursts are paced to a calm human-readable cadence with a two-layer vertical
 * cross-glide (outgoing eases up and out while incoming glides up from below),
 * eliminating hard opacity drops, rapid text jitter, and running <-> settled
 * ping-pong between consecutive steps. Discrete one-shot labels (turn header
 * completion, individual tool verbs) swap immediately with a gentle settle.
 *
 * `id` names the row the words belong to: a recycled `List` cell rebound to
 * another row snaps to its words instead of animating between two rows'
 * states. Single-instance text can leave it out.
 */
const BOX_ONLY_CLASSES = new Set(["min-w-0", "shrink", "shrink-0", "flex-1", "grow", "truncate"]);
const MAX_LINE_CHARS = 320;
const OUT_OPACITY_MS = 115;
const OUT_MOVE_MS = 145;
const IN_DELAY_MS = 35;
const IN_OPACITY_MS = 155;
const IN_MOVE_DELAY_MS = 20;
const IN_MOVE_MS = 180;
const ANIM_LOCK_MS = IN_MOVE_DELAY_MS + IN_MOVE_MS;
const LIVE_DWELL_MS = 380;
const SETTLE_HOLD_MS = 340;
const DISCRETE_COALESCE_MS = 180;
const DISCRETE_SETTLE_MS = 185;

export function RollingText(props: {
  id?: () => string;
  text: () => string;
  /** Calm dwell pacing + two-layer cross-glide for high-frequency live status streams. */
  pace?: boolean;
  /** Whether the underlying activity is currently settled (non-running); used with `pace`. */
  settled?: () => boolean;
  /** Whether more steps may still join this group (holds settled summaries briefly to avoid ping-pong). */
  holdSettle?: () => boolean;
  active?: () => boolean;
  class?: string;
  style?: ViewStyle;
}) {
  const canTruncate = () => Boolean(props.class && /\btruncate\b/.test(props.class));
  const line = computed(() => {
    const flat = props.text().replace(/\s*\n\s*/g, " ").replace(/\s+/g, " ").trim();
    return flat.length > MAX_LINE_CHARS ? `${flat.slice(0, MAX_LINE_CHARS - 1)}…` : flat;
  });
  const boxClass = computed(() =>
    (props.class ?? "")
      .split(/\s+/)
      .filter((c) => c && c !== "truncate")
      .join(" "),
  );
  const textClass = computed(() =>
    (props.class ?? "")
      .split(/\s+/)
      .filter((c) => c && !BOX_ONLY_CLASSES.has(c))
      .join(" "),
  );
  const heldWidth = signal<number | undefined>(undefined);
  const widthStyle = computed(() => {
    const held = heldWidth();
    return held === undefined ? props.style : { ...(props.style ?? {}), minWidth: held };
  });

  const initial = untracked(line);
  const shown = signal(initial);
  const leaving = signal<string | undefined>(undefined);
  const morphing = signal(false);
  // The cross-glide's channels exist only once the words actually move: a settled
  // label that never changes holds no native node (recycled cells spend nothing).
  const inOpacity = lazyAnimated(() => 1, "rolling-text");
  const inY = lazyAnimated(() => 0, "rolling-text");
  const outOpacity = lazyAnimated(() => 0, "rolling-text");
  const outY = lazyAnimated(() => 0, "rolling-text");
  const layerActive = LayerActive();
  const channels = () => ({ inOpacity: inOpacity.get(), inY: inY.get(), outOpacity: outOpacity.get(), outY: outY.get() });
  /** Resets only channels that were already allocated, never creating outgoing nodes in discrete mode. */
  const resetChannels = () => {
    const inO = inOpacity.peek();
    const inTranslate = inY.peek();
    const outO = outOpacity.peek();
    const outTranslate = outY.peek();
    if (inO) {
      void inO.stop();
      inO.set(1);
    }
    if (inTranslate) {
      void inTranslate.stop();
      inTranslate.set(0);
    }
    if (outO) {
      void outO.stop();
      outO.set(0);
    }
    if (outTranslate) {
      void outTranslate.stop();
      outTranslate.set(0);
    }
  };
  /** The outgoing layer's channels, if this cell has ever animated one out. */
  const leavingChannels = (): ViewStyle | undefined => {
    const out = outOpacity.peek();
    const y = outY.peek();
    return out && y ? { opacity: out, transform: [{ translateY: y }] } : undefined;
  };
  /** The words' own channels, if this cell has ever animated them in. */
  const wordsStyle = (): ViewStyle | undefined => {
    const o = inOpacity.peek();
    const y = inY.peek();
    return o && y ? { opacity: o, transform: [{ translateY: y }] } : undefined;
  };

  let trackedId = props.id ? untracked(props.id) : undefined;
  let lastCommitAt = props.pace ? Date.now() : 0;
  let pendingText: string | undefined;
  let pendingDueAt = 0;
  let settleHoldAt: number | undefined;
  let pendingTimer: ReturnType<typeof setTimeout> | undefined;
  let leaveTimer: ReturnType<typeof setTimeout> | undefined;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  let measuredWidth = 0;

  const clearTimers = () => {
    clearTimeout(pendingTimer);
    clearTimeout(leaveTimer);
    clearTimeout(settleTimer);
    pendingTimer = undefined;
    leaveTimer = undefined;
    settleTimer = undefined;
  };

  const snap = (text: string, now: number) => {
    clearTimers();
    pendingText = undefined;
    pendingDueAt = 0;
    settleHoldAt = undefined;
    lastCommitAt = props.pace ? now : 0;
    leaving.set(undefined);
    morphing.set(false);
    heldWidth.set(undefined);
    resetChannels();
    shown.set(text);
  };

  const commitPaced = (next: string, reduced: boolean) => {
    pendingTimer = undefined;
    pendingText = undefined;
    pendingDueAt = 0;
    const prev = shown();
    if (next === prev) return;
    lastCommitAt = Date.now();
    clearTimeout(leaveTimer);
    clearTimeout(settleTimer);
    leaveTimer = undefined;
    settleTimer = undefined;

    if (reduced || !prev || !next) {
      leaving.set(undefined);
      morphing.set(false);
      heldWidth.set(undefined);
      resetChannels();
      shown.set(next);
      return;
    }

    // The glide's channels come into being here, before the outgoing words render
    // for their first frame, so the cross-glide always starts from its own pose.
    const live = channels();
    morphing.set(true);
    leaving.set(prev);
    heldWidth.set(measuredWidth > 0 ? measuredWidth : undefined);
    shown.set(next);
    void live.outOpacity.stop();
    void live.outY.stop();
    void live.inOpacity.stop();
    void live.inY.stop();
    live.outOpacity.set(1);
    live.outY.set(0);
    live.inOpacity.set(0);
    live.inY.set(6);
    void live.outOpacity.timing(0, { duration: OUT_OPACITY_MS, easing: EASING.exit });
    void live.outY.timing(-6, { duration: OUT_MOVE_MS, easing: EASING.exit });
    void live.inOpacity.timing(1, { duration: IN_OPACITY_MS, delay: IN_DELAY_MS, easing: EASING.entrance });
    void live.inY.timing(0, { duration: IN_MOVE_MS, delay: IN_MOVE_DELAY_MS, easing: EASING.signature });
    leaveTimer = setTimeout(() => {
      leaveTimer = undefined;
      leaving.set(undefined);
      heldWidth.set(undefined);
    }, OUT_MOVE_MS + 16);
    settleTimer = setTimeout(() => {
      settleTimer = undefined;
      morphing.set(false);
    }, ANIM_LOCK_MS + 16);
  };

  effect(() => {
    const next = line();
    const bound = props.id?.();
    const reduced = reduceMotion();
    const isSettled = props.pace ? (props.settled?.() ?? false) : false;
    const hold = props.pace ? (props.holdSettle?.() ?? false) : false;
    const foreground = appForeground();
    const visible = layerActive() && (props.active?.() ?? true);
    untracked(() => {
      const now = Date.now();
      if (!foreground || !visible) {
        snap(next, now);
        return;
      }
      if (bound !== trackedId) {
        trackedId = bound;
        snap(next, now);
        return;
      }

      if (!props.pace) {
        if (next === shown()) return;
        shown.set(next);
        if (reduced) {
          snap(next, now);
          return;
        }
        clearTimeout(settleTimer);
        morphing.set(true);
        settleTimer = setTimeout(() => {
          settleTimer = undefined;
          morphing.set(false);
        }, DISCRETE_SETTLE_MS);

        if (now - lastCommitAt >= DISCRETE_COALESCE_MS) {
          lastCommitAt = now;
          // Discrete mode never renders the outgoing `leaving` layer, so allocate
          // only the incoming settle channels (leaving `outOpacity` / `outY` uncreated).
          const opacity = inOpacity.get();
          const y = inY.get();
          void opacity.stop();
          void y.stop();
          opacity.set(0.52);
          y.set(3);
          void opacity.timing(1, { duration: IN_OPACITY_MS, easing: EASING.entrance });
          void y.timing(0, { duration: IN_MOVE_MS, easing: EASING.signature });
        }
        return;
      }

      if (isSettled && hold) settleHoldAt ??= now;
      else settleHoldAt = undefined;

      if (next === shown()) {
        clearTimeout(pendingTimer);
        pendingTimer = undefined;
        pendingText = undefined;
        pendingDueAt = 0;
        return;
      }

      if (!shown() || !next) {
        clearTimeout(pendingTimer);
        commitPaced(next, reduced);
        return;
      }

      const elapsed = now - lastCommitAt;
      let delay = 0;
      if (isSettled) {
        if (hold) {
          const holdLeft = settleHoldAt !== undefined ? SETTLE_HOLD_MS - (now - settleHoldAt) : SETTLE_HOLD_MS;
          delay = Math.max(0, LIVE_DWELL_MS - elapsed, holdLeft);
        } else {
          delay = morphing() ? Math.max(0, ANIM_LOCK_MS - elapsed) : 0;
        }
      } else {
        delay = Math.max(0, LIVE_DWELL_MS - elapsed);
      }

      if (delay <= 0) {
        clearTimeout(pendingTimer);
        commitPaced(next, reduced);
        return;
      }

      const dueAt = now + delay;
      pendingText = next;
      // Keep the earliest deadline during live bursts so continuous streams step
      // on a steady rhythm instead of starving, release early if `holdSettle`
      // drops, and extend when entering a settle-hold so brief inter-step gaps
      // never flash the settled summary prematurely.
      const extendHold = isSettled && hold && dueAt > pendingDueAt + 8;
      if (!pendingTimer || dueAt < pendingDueAt - 8 || extendHold) {
        clearTimeout(pendingTimer);
        pendingDueAt = dueAt;
        pendingTimer = setTimeout(() => {
          const target = pendingText;
          if (target !== undefined) commitPaced(target, untracked(reduceMotion));
        }, delay);
      }
    });
  });

  cleanup(() => {
    clearTimers();
    inOpacity.stop();
    inY.stop();
    outOpacity.stop();
    outY.stop();
  });

  return (
    <View
      class={`relative flex-row items-center overflow-hidden ${boxClass()}`}
      style={widthStyle()}
      onLayout={(e) => {
        measuredWidth = e.bounds.size.width;
      }}
    >
      <If when={leaving()}>
        {(prev) => (
          <View class="pointer-events-none absolute inset-y-0 left-0 min-w-0 max-w-full flex-row items-center overflow-hidden">
            <Text
              class={`line-clamp-1 truncate ${textClass()}`}
              style={leavingChannels()}
            >
              {prev()}
            </Text>
          </View>
        )}
      </If>
      <Text
        class={`${canTruncate() ? "min-w-0 shrink truncate " : "shrink-0 "}line-clamp-1 ${textClass()}`}
        style={wordsStyle()}
      >
        {shown()}
      </Text>
    </View>
  );
}
