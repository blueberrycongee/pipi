import {
  Canvas,
  cleanup,
  colorScheme,
  computed,
  effect,
  Image,
  reduceMotion,
  signal,
  token,
  untracked,
  View,
  type AnimatedNode,
  type AnimatedValue,
  type ViewStyle,
} from "nsh";
import { tr } from "../lib/i18n";
import { inlineMediaSrc } from "../lib/media";
import type { CoatId, Mood } from "../mascot/geometry";
import { drawEighthNote, LISTEN_BAR_MS, LISTENING_MIN_SIZE, NOTE_CYCLE_MS, Pip } from "../mascot/Pip";
import { isRemotePersonaAvatarPath } from "../remote/avatar-cache";
import { backend } from "../store/backend";
import { acquireListeningHost, systemMusicPlaying } from "../store/music";
import { pipListeningCompanion } from "../store/prefs";
import { appForeground, EASING, LayerActive } from "../ui/motion";
import { lazyAnimated } from "../ui/Reveal";
import { SurfaceActiveContext } from "./PipAdornments";

export interface PersonaListeningProbe {
  swayPhase: AnimatedValue;
  notePhase: AnimatedValue;
  noteGate: AnimatedValue;
}

export type PersonaListeningEvent =
  | { type: "start"; label: string; probe: PersonaListeningProbe }
  | { type: "rest"; label: string };

let listeningObserver: ((event: PersonaListeningEvent) => void) | null = null;
/** Test-only hook: observes lazy listening companion starts and rests without allocating anything at rest. */
export function _setPersonaListeningObserver(observer: ((event: PersonaListeningEvent) => void) | null) {
  listeningObserver = observer;
}

const SWAY_INPUT = [0, 0.16, 0.36, 0.5, 0.66, 0.86, 1];

export interface ListeningCompanionOptions {
  /** Whether this host is eligible to listen (opted-in, idle, visible, companion pref on). */
  canListen: () => boolean;
  /** Immediate cut (silenced, background, reduced motion, hidden layer/surface, pref off, or ineligible). */
  hardStop: () => boolean;
  /** True when leaving because the persona started working (brisk exit vs gentle music-stop fade). */
  working?: () => boolean;
  /** Compact header cadence: gentler sway, softer peak note opacity. */
  compact?: boolean;
  /** Allocation probe label for `lazyAnimated` (`_lazyAnimatedAllocationsForProbe`). */
  probeLabel: string;
  /** Side length (pt) of the drifting eighth note canvas. */
  noteSize: () => number;
  /** Upward drift distance (negative pt) of the note over one cycle. */
  noteRise: () => number;
  /** Absolute anchor for the drifting note relative to its `relative` wrapper. */
  noteAnchor: () => Pick<ViewStyle, "left" | "right" | "top" | "bottom">;
}

/**
 * Shared lazy listening-along controller for custom/photo avatars and the
 * compact `PersonaHeader` capsule.
 *
 * Allocates **0** native `AnimatedValue`s while silent or ineligible: the sway
 * and note channels come into being only when `systemMusicPlaying()` actually
 * turns on, and every infinite loop stops immediately on hard cut, background,
 * reduced motion, hidden layer/surface, or unmount.
 */
export function useListeningCompanion(options: ListeningCompanionOptions) {
  const swayPhase = lazyAnimated(() => 0, options.probeLabel);
  const notePhase = lazyAnimated(() => 0, options.probeLabel);
  const noteGate = lazyAnimated(() => 0, options.probeLabel);
  const mounted = signal(false);
  const swaying = signal(false);

  let exitTimer: ReturnType<typeof setTimeout> | undefined;
  let swayRunning = false;
  let noteRunning = false;
  let swayNodes: { translateY: AnimatedNode; rotate: AnimatedNode; scale: AnimatedNode } | undefined;
  let noteNodes:
    | {
        rise: number;
        opacity: AnimatedNode;
        translateX: AnimatedNode;
        translateY: AnimatedNode;
        scale: AnimatedNode;
        rotate: AnimatedNode;
        gate: AnimatedValue;
      }
    | undefined;

  const ensureNodes = () => {
    const sway = swayPhase.get();
    const note = notePhase.get();
    const gate = noteGate.get();
    if (!swayNodes) {
      const compact = Boolean(options.compact);
      swayNodes = {
        translateY: sway.interpolate({
          inputRange: SWAY_INPUT,
          outputRange: compact ? [0, 0.5, -0.15, 0, 0.5, -0.15, 0] : [0, 0.9, -0.3, 0, 0.9, -0.3, 0],
        }),
        rotate: sway.interpolate({
          inputRange: SWAY_INPUT,
          outputRange: compact
            ? ["0deg", "-1.5deg", "-0.5deg", "0deg", "1.5deg", "0.5deg", "0deg"]
            : ["0deg", "-1.8deg", "-0.6deg", "0deg", "1.8deg", "0.6deg", "0deg"],
        }),
        scale: sway.interpolate({
          inputRange: SWAY_INPUT,
          outputRange: compact ? [1, 1.018, 1.004, 1, 1.018, 1.004, 1] : [1, 1.022, 1.005, 1, 1.022, 1.005, 1],
        }),
      };
    }
    const rise = untracked(options.noteRise);
    if (!noteNodes || noteNodes.rise !== rise) {
      const peak = options.compact ? 0.78 : 0.86;
      const tail = options.compact ? 0.62 : 0.7;
      noteNodes = {
        rise,
        gate,
        opacity: note.interpolate({ inputRange: [0, 0.22, 0.62, 0.84, 1], outputRange: [0, peak, tail, 0, 0] }).mul(gate),
        translateX: note.interpolate({
          inputRange: [0, 0.32, 0.65, 0.84, 1],
          outputRange: options.compact ? [0, 1.8, -0.9, 1.1, 1.1] : [0, 2.4, -1.2, 1.4, 1.4],
        }),
        translateY: note.interpolate({ inputRange: [0, 0.84, 1], outputRange: [2, rise, rise] }),
        scale: note.interpolate({ inputRange: [0, 0.25, 0.84, 1], outputRange: [0.78, 1, 0.92, 0.92] }),
        rotate: note.interpolate({ inputRange: [0, 0.45, 0.84, 1], outputRange: ["-6deg", "5deg", "-3deg", "-3deg"] }),
      };
    }
    return { sway, note, gate };
  };

  const stopSway = () => {
    if (!swayRunning && !untracked(swaying)) return;
    swayRunning = false;
    swayPhase.stop();
    swayPhase.peek()?.set(0);
    swaying.set(false);
  };

  const takeOff = () => {
    clearTimeout(exitTimer);
    exitTimer = undefined;
    const wasActive = swayRunning || noteRunning || untracked(mounted) || untracked(swaying);
    swayRunning = false;
    noteRunning = false;
    swayPhase.stop();
    notePhase.stop();
    noteGate.stop();
    swayPhase.peek()?.set(0);
    notePhase.peek()?.set(0);
    noteGate.peek()?.set(0);
    swaying.set(false);
    mounted.set(false);
    if (wasActive) listeningObserver?.({ type: "rest", label: options.probeLabel });
  };

  const listening = computed(() => options.canListen() && systemMusicPlaying());

  effect(() => {
    if (options.canListen()) return acquireListeningHost();
  });

  effect(() => {
    const on = listening();
    const hard = options.hardStop();
    const busy = Boolean(options.working?.());
    untracked(() => {
      clearTimeout(exitTimer);
      exitTimer = undefined;
      if (on) {
        const { sway, note, gate } = ensureNodes();
        if (!swayRunning) {
          swayRunning = true;
          sway.set(0);
          void sway.keyframes([0, 1], { duration: LISTEN_BAR_MS, easing: "linear", iterations: "infinite", frameRate: 24 });
        }
        if (!noteRunning) {
          noteRunning = true;
          note.set(0);
          void note.keyframes([0, 1], { duration: NOTE_CYCLE_MS, easing: "linear", iterations: "infinite", frameRate: 20 });
        }
        swaying.set(true);
        mounted.set(true);
        void gate.stop();
        void gate.timing(1, { duration: 240, delay: 100, easing: EASING.entrance });
        listeningObserver?.({ type: "start", label: options.probeLabel, probe: { swayPhase: sway, notePhase: note, noteGate: gate } });
        return;
      }
      if (!mounted() && !swayRunning && !noteRunning) return;
      if (hard) return takeOff();
      stopSway();
      const gate = noteGate.peek();
      if (gate) {
        void gate.stop();
        void gate.timing(0, { duration: busy ? 120 : 160, easing: EASING.exit });
      }
      exitTimer = setTimeout(takeOff, busy ? 130 : 170);
    });
  });

  cleanup(takeOff);

  return {
    listening,
    mounted,
    swayStyle: (): ViewStyle | undefined => {
      if (!swaying() || !swayNodes) return undefined;
      return {
        transform: [{ translateY: swayNodes.translateY }, { rotate: swayNodes.rotate }, { scale: swayNodes.scale }],
      };
    },
    haloStyle: (): ViewStyle | undefined => {
      if (!mounted() || !noteNodes) return undefined;
      return { opacity: noteNodes.gate };
    },
    noteStyle: (): ViewStyle | undefined => {
      if (!mounted() || !noteNodes) return undefined;
      const side = options.noteSize();
      return {
        position: "absolute",
        ...options.noteAnchor(),
        width: side,
        height: side,
        opacity: noteNodes.opacity,
        transform: [
          { translateX: noteNodes.translateX },
          { translateY: noteNodes.translateY },
          { scale: noteNodes.scale },
          { rotate: noteNodes.rotate },
        ],
      };
    },
  };
}

/** Handcrafted vector eighth note (`♪`) sharing `mascot/Pip.tsx`'s exact geometry with a theme-aware accent token. */
export function ListeningNoteCanvas(props: { size: number; testID: string; style?: ViewStyle }) {
  return (
    <Canvas
      class="pointer-events-none"
      testID={props.testID}
      style={props.style}
      draw={(cx, { width }) => {
        colorScheme();
        drawEighthNote(cx, width, token("brand-text"));
      }}
    />
  );
}

/**
 * A persona's circular avatar: its copied image when one is set, the Pip mascot
 * otherwise. A missing or unreadable image falls back to the mascot rather than
 * leaving an empty circle.
 */
export function PersonaAvatar(props: {
  avatar?: string | (() => string | undefined);
  size: number;
  mood?: Mood;
  still?: boolean;
  /** Listen along with the Mac's music on idle stages (both mascot coats and custom/photo avatars). */
  listening?: boolean;
  /** The persona's saved or resolved mascot coat; omitted means the app-wide Pip coat. */
  coat?: CoatId | (() => CoatId | undefined);
  /** Give a custom image its own exact `size` frame instead of filling the avatar's parent. */
  framed?: boolean;
  accessibilityLabel?: string;
  testID?: string;
}) {
  const avatar = () => (typeof props.avatar === "function" ? props.avatar() : props.avatar);
  const coat = () => (typeof props.coat === "function" ? props.coat() : props.coat);
  const failed = signal(false);
  const resolved = signal<{ path: string; src: string } | undefined>(undefined);
  let seen = untracked(avatar);
  let loadSeq = 0;
  cleanup(() => {
    loadSeq++;
  });
  effect(() => {
    const current = avatar();
    const ticket = ++loadSeq;
    if (current !== seen) {
      seen = current;
      failed.set(false);
    }
    if (!current || !isRemotePersonaAvatarPath(current)) return;
    const read = backend().readPersonaAvatar;
    if (!read) return;
    void Promise.resolve()
      .then(() => read.call(backend(), current))
      .then(
        (payload) => {
          if (ticket !== loadSeq) return;
          if (!payload) {
            failed.set(true);
            return;
          }
          resolved.set({ path: current, src: inlineMediaSrc(payload.data, payload.mimeType, payload) });
        },
        () => {
          if (ticket === loadSeq) failed.set(true);
        },
      );
  });
  const displayAvatar = () => {
    const current = avatar();
    if (!current) return undefined;
    if (!isRemotePersonaAvatarPath(current) || !backend().readPersonaAvatar) return current;
    const hit = resolved();
    return hit?.path === current ? hit.src : undefined;
  };
  const custom = () => Boolean(avatar()) && !failed();
  const mood = () => props.mood ?? "idle";
  const isStill = () => props.still ?? !props.listening;
  const layerActive = LayerActive();
  const surfaceActive = SurfaceActiveContext().active;
  const silenced = () => isStill() || reduceMotion() || !appForeground() || !layerActive() || !surfaceActive();
  const canListenCustom = computed(
    () => custom() && Boolean(props.listening) && props.size >= LISTENING_MIN_SIZE && mood() === "idle" && !silenced() && pipListeningCompanion(),
  );
  const noteSize = () => Math.round(Math.max(10, Math.min(14, props.size * 0.165)));
  const customListening = useListeningCompanion({
    canListen: canListenCustom,
    hardStop: () => !custom() || silenced() || !props.listening || props.size < LISTENING_MIN_SIZE || !pipListeningCompanion(),
    working: () => mood() !== "idle",
    probeLabel: "persona-listening",
    noteSize,
    noteRise: () => -Math.round(props.size * 0.14),
    noteAnchor: () => ({ right: -Math.round(noteSize() * 0.15), top: -Math.round(noteSize() * 0.2) }),
  });

  return (
    <If
      when={custom()}
      else={
        <View testID={props.testID} class="size-full items-center justify-center">
          <Pip size={props.size} mood={mood()} still={isStill()} listening={props.listening} coat={coat()} />
        </View>
      }
    >
      <View
        testID={props.testID}
        accessibilityLabel={props.accessibilityLabel ?? tr("Super Agent avatar", "Super Agent 头像")}
        class={`relative ${props.framed ? "" : "size-full"}`}
        style={props.framed ? { width: props.size, height: props.size } : undefined}
      >
        <View class="size-full overflow-hidden rounded-full bg-card" style={customListening.swayStyle()}>
          <If when={Boolean(displayAvatar())}>
            <Image src={displayAvatar()!} class="size-full" style={{ objectFit: "cover" }} onError={() => failed.set(true)} />
          </If>
        </View>
        <If when={customListening.mounted()}>
          <View
            class="pointer-events-none absolute -inset-[2px] rounded-full border border-brand/35 dark:border-brand-text/40"
            style={customListening.haloStyle()}
          />
          <ListeningNoteCanvas testID="persona-listening-note" size={noteSize()} style={customListening.noteStyle()} />
        </If>
      </View>
    </If>
  );
}

/** A working persona's compact running mark: its image in an exact circular frame, or its animated mascot coat. */
export function PersonaRunningAvatar(props: {
  avatar?: string | (() => string | undefined);
  coat?: CoatId | (() => CoatId | undefined);
  size: number;
  testID?: string;
}) {
  return (
    <View testID={props.testID} class="items-center justify-center" style={{ width: props.size, height: props.size }}>
      <PersonaAvatar avatar={props.avatar} coat={props.coat} size={props.size} mood="work" still={!appForeground()} framed />
    </View>
  );
}
