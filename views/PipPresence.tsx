import { Animated, Canvas, cleanup, colorScheme, computed, createAnimatedValue, effect, Keyboard, keymap, Path2D, platform, reduceMotion, Scroll, signal, Text, token, untracked, View } from "nsh";
import type { AnimatedValue, CanvasRenderingContext2D, CompositeAnimation, JSX, ScrollRef, ViewRef, ViewStyle } from "nsh";
import { Button as BaseButton, Popover, TextView } from "nsh/base";
import { Menu } from "nsh/desktop";
import { conversationTime, validTimestamp } from "../lib/format";
import { activeLanguage, tr } from "../lib/i18n";
import { chatStage, isTouchLayout, pipBubbleCaps } from "../lib/layout";
import { glassDuringResize } from "../lib/resize";
import { replyExcerpt } from "../lib/doc-wire";
import { mendSettledStrongEmphasis, mendTableBlockBoundaries } from "../lib/mend";
import { pipAnchor } from "../lib/pip-anchors";
import { createPipLongPress } from "../lib/pip-long-press";
import { derivePipLiveStatus, formatElapsedCompact, formatPipTurnSummary, type PipLiveStatus, type PipPhase, samePipLiveStatus } from "../lib/pip-status";
import { Pip } from "../mascot/Pip";
import { openMobileBubbleSheet } from "../mobile/BubbleSheet";
import type { CoatId, Mood } from "../mascot/geometry";
import type { PipTurnMeta } from "../pi/turns";
import type { MessageVersion } from "../pi/protocol";
import { stripRunawayProtocolShell, visibleEditVersions } from "../pi/transcript";
import {
  activeAgent,
  activePersonaCoat,
  activePersonaId,
  copyMessage,
  currentActivity,
  currentChildSessionsForStatus,
  currentDaemonSession,
  conversationKey,
  draftModel,
  hasPendingPersonaBurst,
  headingDaemonSession,
  isLeavingSession,
  isPersonaSession,
  isRunning,
  isStopping,
  openDaemonSession,
  pendingDialog,
  personaAvatar,
  personaCoatForDaemonSession,
  personaDisplayName,
  personaOwnerOfSession,
  pipMood,
  runStart,
  sessionState,
  sidecarPhase,
  transcriptRows,
} from "../store/app";
import { openPipMessageMenu, pipFocusCoveredId, pipMessageMenu } from "../store/pip-interactions";
import { Icon } from "../ui/Icon";
import {
  appForeground,
  EASING,
  isRowSeen,
  LayerActive,
  popupHiddenStyle,
  popupLeavingStyle,
  popupStyle,
  useSmsBubbleEntrance,
  useSmsCompanionEntrance,
} from "../ui/motion";
import { traceMotion } from "../ui/motion-trace";
import { activeThrowFlights, isSmsBubbleFlying, noteThrowWorkingFooterHeight, registerThrowBubbleNode, wasSmsBubbleThrown, type SmsThrowSurface } from "../ui/pip-throw";
import { lazyAnimated } from "../ui/Reveal";
import { FOCUS_RING, GLASS_REGULAR, HOVER_REVEAL, PRESS, PRESS_SCALE } from "../ui/styles";
import { uiType } from "../ui/typography";
import { PersonaAvatar } from "./PersonaAvatar";
import { PipMessageAdornments, PipMessageHoverActions, pipMessageNode, registerPipMessageNode, SurfaceActiveContext } from "./PipAdornments";
import { PipBubbleBlocks, type PipBubbleRow } from "./Prose";
import { closeEditHistory, editHistoryEscapeBlocked, editHistoryState, enterEditHistory, enterEditHistoryBridge, leaveEditHistory, toggleEditHistoryPin } from "./pip-edit-history";
import { beginMeasuredPipLongPressFocus } from "./pip-focus-measure";

const EDIT_HISTORY_SPRING_STIFFNESS = 170;
const EDIT_HISTORY_SPRING_DAMPING = 26;

export function useEditHistoryReveal(rowId: () => string, open: () => boolean) {
  const height = signal(0);
  // The fade and glide are created by the first open (or the first read of `style`):
  // a bubble whose edit history stays folded holds no native node for either.
  const fade = lazyAnimated(() => 0, "edit-history-reveal");
  const glide = lazyAnimated(() => 3, "edit-history-reveal");
  let appliedStyle: { opacity: AnimatedValue; transform: { translateY: AnimatedValue }[] } | undefined;
  let trackedId = "";
  let currentOpen = false;
  let measured = 0;
  let position = 0;
  let velocity = 0;
  let target = 0;
  let frame: number | undefined;
  let lastAt = 0;
  let measureSnap = true;

  const stopFrame = () => {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
  };

  const settle = (value: number) => {
    stopFrame();
    position = target = value;
    velocity = 0;
    height.set(Math.max(0, Math.round(value * 100) / 100));
  };

  const step = () => {
    const now = Date.now();
    const dt = Math.min(0.032, Math.max(0.004, (now - lastAt) / 1000));
    lastAt = now;
    const force = -EDIT_HISTORY_SPRING_STIFFNESS * (position - target) - EDIT_HISTORY_SPRING_DAMPING * velocity;
    velocity += force * dt;
    position += velocity * dt;
    if (position < 0) {
      position = 0;
      if (velocity < 0) velocity = 0;
    }
    if ((target === 0 && position < 0.6) || (Math.abs(position - target) < 0.5 && Math.abs(velocity) < 8)) {
      settle(target);
      return;
    }
    height.set(Math.max(0, Math.round(position * 100) / 100));
    frame = requestAnimationFrame(step);
  };

  const startFrame = () => {
    if (frame !== undefined) return;
    lastAt = Date.now();
    frame = requestAnimationFrame(step);
  };

  const animateOpen = (nextOpen: boolean) => {
    measureSnap = false;
    target = nextOpen ? measured : 0;
    const opacity = fade.get();
    const translateY = glide.get();
    void opacity.stop();
    void translateY.stop();
    if (untracked(reduceMotion)) {
      opacity.set(nextOpen ? 1 : 0);
      translateY.set(0);
      settle(target);
      return;
    }
    if (nextOpen) {
      void opacity.timing(1, { duration: 180, easing: EASING.entrance });
      void translateY.timing(0, { duration: 220, easing: EASING.signature });
    } else {
      void opacity.timing(0, { duration: 145, easing: EASING.exit });
      void translateY.timing(3, { duration: 165, easing: EASING.exit });
    }
    startFrame();
  };

  const snapOpen = (nextOpen: boolean) => {
    // A folded history that has never been open has no channels to snap, and none to create.
    // An already-open history on mount or cell recycle must allocate and snap to visible (1 / 0)
    // so it never paints invisible at full expanded height.
    if (!nextOpen && !fade.peek()) {
      settle(0);
      return;
    }
    const opacity = fade.get();
    const translateY = glide.get();
    void opacity.stop();
    void translateY.stop();
    opacity.set(nextOpen ? 1 : 0);
    translateY.set(nextOpen ? 0 : 3);
    settle(nextOpen ? measured : 0);
  };

  effect(() => {
    const id = rowId();
    const nextOpen = open();
    untracked(() => {
      if (id !== trackedId) {
        trackedId = id;
        currentOpen = nextOpen;
        measured = 0;
        measureSnap = nextOpen;
        snapOpen(nextOpen);
        return;
      }
      if (nextOpen === currentOpen) return;
      currentOpen = nextOpen;
      animateOpen(nextOpen);
    });
  });

  cleanup(() => {
    stopFrame();
    fade.stop();
    glide.stop();
  });

  return {
    height,
    get style() {
      const opacity = fade.peek();
      const translateY = glide.peek();
      if (opacity && translateY) return (appliedStyle ??= { opacity, transform: [{ translateY }] });
      // An opening history paints from its own hidden pose on the very first frame;
      // one that stayed folded has no pose to paint (and nothing to paint it with).
      if (!open()) return undefined;
      const opened = { opacity: fade.get(), transform: [{ translateY: glide.get() }] };
      return (appliedStyle = opened);
    },
    measure(contentHeight: number) {
      if (contentHeight <= 0) return;
      measured = contentHeight;
      if (!currentOpen) {
        measureSnap = false;
        return;
      }
      target = contentHeight;
      if (measureSnap || untracked(reduceMotion)) {
        measureSnap = false;
        settle(contentHeight);
        return;
      }
      if (Math.abs(position - contentHeight) > 0.5) startFrame();
    },
  };
}

function PipEditHistoryVersion(props: { row: PipBubbleRow; version: MessageVersion; index: number }) {
  const content = computed(() => stripRunawayProtocolShell(props.version.content));
  const doc = computed(() => TextView.parse(mendTableBlockBoundaries(mendSettledStrongEmphasis(content())), { streaming: false }));
  const historyRow = computed<PipBubbleRow>(() => ({
    ...props.row,
    id: `${props.row.id}#edit-${props.index}`,
    blocks: doc().blocks,
    ...(doc().footnotes?.length ? { footnotes: doc().footnotes } : { footnotes: undefined }),
    copyText: content(),
    versions: undefined,
    edited: false,
    mediaOnly: false,
  }));
  const pad = () => (doc().blocks.length > 1 || props.row.wide ? "px-3.5 py-2.5" : "px-3.5 py-[7px]");
  const caps = () => pipBubbleCaps(props.row.wide);
  return (
    <View class={`self-start ${caps()[0]}`}>
      <View
        testID="pip-edit-history-version"
        selectable
        class={`${caps()[1]} rounded-[18px] corner-squircle bg-sms-incoming ${pad()}`}
        style={{ opacity: 0.52 }}
      >
        <PipBubbleBlocks row={historyRow()} />
      </View>
    </View>
  );
}

/** Crisp curved macOS iMessage tail drawn on a 11x15 Retina canvas. */
const TAIL_PATH = new Path2D(
  "M 11 0 L 5.5 0 C 5.5 6.8 3.6 11.4 0.4 13.8 C 0.1 14.05 0.25 14.5 0.7 14.5 C 4.4 14.5 7.6 13.3 10.2 11.2 L 11 11.2 Z",
);

export function BubbleTail(props: { side: "left" | "right"; tone: "sms-incoming" | "brand" }) {
  const draw = (cx: CanvasRenderingContext2D) => {
    cx.save();
    if (props.side === "right") {
      cx.translate(11, 0);
      cx.scale(-1, 1);
    }
    cx.fillStyle = token(props.tone);
    cx.fill(TAIL_PATH);
    cx.restore();
  };

  return (
    <View
      class={`pointer-events-none absolute bottom-0 ${props.side === "left" ? "-left-[5.5px]" : "-right-[5.5px]"}`}
      style={{ width: 11, height: 15 }}
    >
      <Canvas style={{ width: 11, height: 15 }} draw={draw} />
    </View>
  );
}

/** Cluster radii shared by every iMessage-style incoming bubble surface. */
export function smsIncomingRadius(first: boolean, last: boolean) {
  if (first && last) return "rounded-[18px] rounded-bl-[5px]";
  if (first) return "rounded-[18px] rounded-bl-[6px]";
  if (last) return "rounded-[18px] rounded-tl-[6px] rounded-bl-[5px]";
  return "rounded-[18px] rounded-l-[6px]";
}

/** Cluster radii shared by every iMessage-style outgoing bubble surface. */
export function smsOutgoingRadius(first: boolean, last: boolean) {
  if (first && last) return "rounded-[18px] rounded-br-[5px]";
  if (first) return "rounded-[18px] rounded-br-[6px]";
  if (last) return "rounded-[18px] rounded-tr-[6px] rounded-br-[5px]";
  return "rounded-[18px] rounded-r-[6px]";
}

/** The outgoing SMS pop-in exactly as the 1:1 surface drives it; Throw winners stay hidden for handoff. */
export function useSmsOutgoingBubbleMotion(
  rowId: () => string,
  surface?: SmsThrowSurface,
  enabled: () => boolean = () => true,
) {
  return useSmsBubbleEntrance(rowId, () => "right", {
    enabled,
    skip: () => enabled() && wasSmsBubbleThrown(rowId(), surface),
    traceHidden: () => enabled() && isSmsBubbleFlying(rowId(), surface),
  });
}

/** Shared outgoing SMS bubble shell: entrance, Throw handoff registration, radius and tail all live here. */
export function SmsOutgoingBubble(props: {
  rowId: () => string;
  first: () => boolean;
  last: () => boolean;
  surface?: SmsThrowSurface;
  enabled?: () => boolean;
  testID?: string;
  class?: string;
  selectable?: boolean;
  style?: ViewStyle;
  onNode?: (node: ViewRef | undefined) => void;
  onContextMenu?: (e: { pagePosition: { x: number; y: number } }) => void;
  onLongPress?: () => void;
  onPressDown?: (e?: unknown) => void;
  onMouseMove?: (e?: unknown) => void;
  onMouseLeave?: () => void;
  onPressUp?: (e?: unknown) => void;
  onPress?: () => void;
  children: JSX.Element;
}) {
  const enabled = () => props.enabled?.() ?? true;
  const entrance = useSmsOutgoingBubbleMotion(props.rowId, props.surface, enabled);
  const node = signal<ViewRef | undefined>(undefined);
  const surface = SurfaceActiveContext();
  effect(() => {
    if (!surface.active()) return;
    const id = props.rowId();
    const target = node();
    if (!enabled() || !target) return;
    const unregister = registerThrowBubbleNode(id, target, props.surface);
    if (unregister) cleanup(unregister);
  });
  const flying = () => enabled() && isSmsBubbleFlying(props.rowId(), props.surface);
  return (
    <View
      testID={props.testID}
      ref={(ref: ViewRef | undefined) => {
        node.set(ref);
        props.onNode?.(ref);
      }}
      class={`relative max-w-full gap-1.5 ${smsOutgoingRadius(props.first(), props.last())} corner-squircle bg-brand px-3.5 py-[7px] ${props.class ?? ""}`}
      style={{ ...entrance, opacity: flying() ? 0 : 1, ...(props.style ?? {}) }}
      selectable={props.selectable}
      onContextMenu={props.onContextMenu}
      onLongPress={props.onLongPress}
      onPressDown={props.onPressDown}
      onMouseMove={props.onMouseMove}
      onMouseLeave={props.onMouseLeave}
      onPressUp={props.onPressUp}
      onPress={props.onPress}
    >
      {props.children}
      <If when={props.last()}>
        <View testID="sms-outgoing-tail" class="pointer-events-none absolute inset-0">
          <BubbleTail side="right" tone="brand" />
        </View>
      </If>
    </View>
  );
}

/** Live status snapshot for Pip, derived reactively from real store + transcript + daemon state. */
export const pipLiveStatus = computed<PipLiveStatus>(() => {
  const model = sessionState()?.model ?? draftModel();
  const modelName = model?.name || model?.id || "";
  const agentName = activeAgent().name;
  const engineLabel = [agentName, modelName].filter(Boolean).join(" · ");
  const dialog = pendingDialog();
  return derivePipLiveStatus({
    name: personaDisplayName(),
    lang: activeLanguage(),
    rows: transcriptRows(),
    running: isRunning(),
    stopping: isStopping(),
    activity: currentActivity(),
    runStartedAt: runStart(),
    pendingDialog: dialog ? { method: dialog.method, title: dialog.title } : undefined,
    daemonSession: headingDaemonSession() ?? currentDaemonSession(),
    childSessions: currentChildSessionsForStatus(),
    sidecarFailed: sidecarPhase().name === "failed",
    engineLabel,
  });
}, { equals: samePipLiveStatus });

function phaseDotClass(phase: PipPhase): string {
  switch (phase) {
    case "thinking":
    case "tool":
    case "writing":
    case "waiting_sessions":
    case "compacting":
      return "bg-brand";
    case "stopping":
    case "waiting_user":
    case "retrying":
      return "bg-warning";
    case "error":
      return "bg-destructive";
    default:
      return "bg-subtle/50";
  }
}

/** Native macOS 26 Liquid Glass for floating status popovers, frosted blur on Windows, solid on Linux. */
const STATUS_CARD_GLASS: ViewStyle | undefined =
  platform.os === "macos"
    ? GLASS_REGULAR
    : platform.os === "windows"
      ? { backdropFilter: GLASS_REGULAR.backdropFilter }
      : undefined;

const STATUS_CARD_POPUP =
  platform.os === "linux"
    ? "rounded-xl corner-squircle border-[0.5px] border-hairline bg-popover shadow-popover"
    : platform.os === "macos"
      ? "rounded-xl corner-squircle border-[0.5px] border-hairline bg-popover/48 shadow-popover dark:bg-popover/46"
      : "rounded-xl corner-squircle border-[0.5px] border-hairline bg-popover/74 shadow-popover dark:bg-popover/70";

function statusCardPopupStyle(isOpen: boolean): ViewStyle {
  const { glassEffect: _g, backdropFilter: _b, ...motion } = popupStyle("top", "start");
  const glass = isOpen ? glassDuringResize(STATUS_CARD_GLASS) : STATUS_CARD_GLASS;
  return { ...motion, ...glass };
}

/** Floating Liquid Glass real-time status card opened on demand from a Pip avatar or the working label. */
/** The coat of the persona chain on screen, falling back to the active persona for the card's own session. */
const presenceOwner = () => personaOwnerOfSession(headingDaemonSession() ?? currentDaemonSession());
const presenceCoat = () => personaCoatForDaemonSession(headingDaemonSession() ?? currentDaemonSession()) ?? activePersonaCoat();
const presenceAvatar = () => presenceOwner()?.avatar ?? personaAvatar();

export interface PipPresenceScope {
  /** Stable persona identity of the surface this scope belongs to. */
  personaId?: () => string | undefined;
  daemonId?: () => string | undefined;
  isPersona?: () => boolean;
  personaName?: () => string;
  status?: () => PipLiveStatus;
  avatar?: () => string | undefined;
  coat?: () => CoatId | undefined;
  mood?: () => Mood;
  active?: () => boolean;
  leaving?: () => boolean;
  /** Whether this pane's conversation already has rows (a split pane does not read the primary transcript). */
  hasRows?: () => boolean;
  /** Whether persona message interactions should use the primary pane's global menu/scope. */
  interactive?: () => boolean;
  /** Isolated Throw + Morph/footer state owned by this persona surface. */
  throwSurface?: SmsThrowSurface;
  /** Whether this surface's sent bubbles are still held by the burst window, before the run starts. */
  burstPending?: () => boolean;
  /** Group surfaces reuse the same avatar shell while keeping membership navigation as their own action. */
  onAvatarPress?: () => void;
  avatarAccessibilityLabel?: () => string;
  /** Whether to render the 28px sender avatar column beside incoming bubbles (true in group chats; false in 1:1). */
  showBubbleAvatar?: boolean;
}

const scopedStatus = (scope: PipPresenceScope | undefined) => () => scope?.status?.() ?? pipLiveStatus();
const scopedAvatar = (scope: PipPresenceScope | undefined) => () => (scope?.avatar ? scope.avatar() : presenceAvatar());
const scopedCoat = (scope: PipPresenceScope | undefined) => () => (scope?.coat ? scope.coat() : presenceCoat());
const scopedMood = (scope: PipPresenceScope | undefined) => () => scope?.mood?.() ?? pipMood();

function PipStatusCard(props: {
  open: () => boolean;
  presence?: PipPresenceScope;
  turnMeta?: () => PipTurnMeta | undefined;
  /** Whether the clicked turn's process is unfolded in the stream. */
  processOpen?: () => boolean;
  /** Folds or unfolds the clicked turn's process into the stream. The card stays open. */
  onToggleProcess?: () => void;
}) {
  const status = scopedStatus(props.presence);
  const now = signal(Date.now());

  // Tick the elapsed counter only while the card is open and Pip has an active start timestamp.
  effect(() => {
    if (!props.open()) return;
    const startedAt = status().startedAt;
    if (startedAt === undefined) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = () => {
      const at = Date.now();
      now.set(at);
      const into = Math.max(0, at - startedAt) % 1000;
      timer = setTimeout(tick, 1000 - into + 4);
    };
    tick();
    cleanup(() => clearTimeout(timer));
  });

  const elapsed = () => {
    const startedAt = status().startedAt;
    if (startedAt === undefined) return "";
    const ms = Math.max(0, now() - startedAt);
    return ms >= 1000 ? formatElapsedCompact(ms) : "";
  };

  const idleTurnLine = () => {
    const meta = props.turnMeta?.();
    if (!meta || status().active) return "";
    return formatPipTurnSummary(meta, activeLanguage());
  };

  const messageTime = () => {
    if (status().active) return "";
    const at = validTimestamp(props.turnMeta?.()?.at);
    return at !== undefined ? conversationTime(at, Date.now(), activeLanguage()) : "";
  };

  /** The one door to a settled turn's process lives here, on the avatar's card: the stream itself stays clean. */
  const showProcessToggle = () => !status().active && props.turnMeta?.()?.hasDetails === true && props.onToggleProcess !== undefined;
  const detailLine = () => status().detail?.replace(/\s+/g, " ").trim();

  return (
    <View testID="pip-status-card" class="w-60 select-none gap-1.5 p-2.5">
      {/* Header: avatar + Pip, with phase and elapsed seconds only while work is live. */}
      <View class="flex-row items-center gap-2">
        <View class="size-5 shrink-0 overflow-hidden rounded-full border-[0.5px] border-hairline bg-card">
          <PersonaAvatar avatar={scopedAvatar(props.presence)} coat={scopedCoat(props.presence)} size={20} still testID="pip-status-avatar" />
        </View>
        <If when={status().active}>
          <View class={`size-2 shrink-0 rounded-full ${phaseDotClass(status().phase)}`} />
        </If>
        <Text class={`shrink-0 ${uiType("sm")} font-medium text-foreground`}>{status().name}</Text>
        <If when={status().active}>
          <>
            <Text class={`shrink-0 ${uiType("xs")} text-subtle`}>·</Text>
            <Text class={`min-w-0 flex-1 truncate ${uiType("xs")} text-muted-foreground`}>{status().headline}</Text>
          </>
        </If>
        <If when={elapsed()}>
          <Text testID="pip-status-elapsed" class={`shrink-0 ${uiType("xs")} tabular-nums text-subtle`}>
            {elapsed()}
          </Text>
        </If>
        <If when={messageTime()}>
          {(time) => (
            <Text testID="pip-status-time" class={`ml-auto min-w-0 shrink truncate ${uiType("2xs")} tabular-nums text-subtle`}>
              {time()}
            </Text>
          )}
        </If>
      </View>

      {/* The current action, never more than one ellipsized line. */}
      <If when={status().active ? detailLine() : ""}>
        {(detail) => (
          <View class="flex-row items-center gap-1.5">
            <If
              when={status().phase === "tool"}
              else={
                <Icon
                  name={status().phase === "error" ? "alert" : status().phase === "waiting_user" ? "clock" : "info"}
                  size={12}
                  tone={status().phase === "error" ? "destructive" : status().phase === "waiting_user" ? "warning" : "muted-foreground"}
                />
              }
            >
              <View class={`size-2.5 shrink-0 rounded-full border-[1.5px] border-input border-t-brand ${appForeground() ? "motion-safe:animate-spin" : ""}`} />
            </If>
            <Text testID="pip-status-detail" class={`min-w-0 flex-1 truncate ${uiType("xs")} text-foreground`}>
              {detail()}
            </Text>
          </View>
        )}
      </If>

      {/* Idle turn metadata: how long it took and what it did. */}
      <If when={idleTurnLine()}>
        <Text testID="pip-status-turn-summary" class={`truncate ${uiType("xs")} text-muted-foreground`}>
          {idleTurnLine()}
        </Text>
      </If>

      <If when={showProcessToggle()}>
        <BaseButton
          testID="pip-process-toggle"
          onPress={() => props.onToggleProcess?.()}
          accessibilityLabel={(props.processOpen?.() ?? false) ? tr("Hide process", "收起过程") : tr("Show process", "查看过程")}
          class={`-ml-1.5 self-start flex-row items-center gap-1 rounded-md corner-squircle px-1.5 py-0.5 ${PRESS} ${FOCUS_RING} hover:bg-accent active:bg-accent`}
        >
          <View
            class={`transition-transform duration-200 ease-out-quint motion-reduce:transition-none ${
              (props.processOpen?.() ?? false) ? "rotate-90" : ""
            }`}
          >
            <Icon name="chevronRight" size={11} tone="subtle" />
          </View>
          <Text class={`${uiType("xs")} text-muted-foreground`}>
            {(props.processOpen?.() ?? false) ? tr("Hide process", "收起过程") : tr("Show process", "查看过程")}
          </Text>
        </BaseButton>
      </If>

      {/* Quiet engine/model caption when idle. */}
      <If when={!status().active && status().engineLabel}>
        <Text class={`truncate ${uiType("2xs")} text-subtle`}>{status().engineLabel}</Text>
      </If>
    </View>
  );
}

/**
 * Reusable clickable Pip avatar with a floating real-time status card.
 * Anchors at the bottom-left of both the typing indicator and each delivered Pip bubble cluster.
 */
export function PipAvatarBadge(props: {
  /** Active working indicator at the bottom (`true`) vs delivered message avatar (`false`). */
  active?: boolean;
  presence?: PipPresenceScope;
  /** Stable id for recycled List cells so switching cells closes any stray popover. */
  rowId?: () => string;
  /** Optional metadata for a delivered turn (shown when clicked at rest). */
  turnMeta?: () => PipTurnMeta | undefined;
  /** Whether this turn's process is unfolded in the stream (the card's toggle reads it). */
  processOpen?: () => boolean;
  /** Folds or unfolds this turn's process into the stream. */
  onToggleProcess?: () => void;
  /** Optional external open state, for the working footer's lifetime. */
  externalOpen?: () => boolean;
  onExternalOpenChange?: (open: boolean) => void;
  hideAvatar?: () => boolean;
  testID?: string;
  /** Extra trigger content (the working label): one press target, never an outside press. */
  children?: JSX.Element;
}) {
  const localOpen = signal(false);
  const isControlled = Boolean(props.externalOpen);
  const open = () => (props.externalOpen ? props.externalOpen() : localOpen());
  const avatarHidden = () => props.hideAvatar?.() ?? false;

  // Recycled list cells reset their open state when bound to another row.
  let boundId = untracked(() => props.rowId?.() ?? "");
  effect(() => {
    const nextId = props.rowId?.() ?? "";
    if (nextId !== boundId) {
      boundId = nextId;
      localOpen.set(false);
    }
  });

  const status = scopedStatus(props.presence);
  const isBusy = () => Boolean(props.active) && status().active;
  // A delivered message's avatar never works: a static "Name: Ready" keeps it off the live status
  // subscription entirely. Only the active working indicator follows status, and only a changed
  // name or headline reaches the native label, not every status tick.
  const label = computed(() =>
    props.active
      ? `${status().name}: ${status().headline}`
      : `${props.presence?.personaName?.() ?? personaDisplayName()}: ${tr("Ready", "空闲待命")}`,
  );
  const avatarSize = () => (props.active ? 19 : 18);

  // A group reuses the avatar's exact shell and entrance, but membership navigation
  // stays the group's own action instead of opening a one-persona status card.
  if (props.presence?.onAvatarPress) {
    return (
      <View
        role="button"
        testID={props.testID ?? (avatarHidden() ? undefined : props.active ? "pip-active-avatar" : "pip-message-avatar")}
        accessibilityLabel={props.presence.avatarAccessibilityLabel?.() ?? label()}
        accessibilityState={{ busy: isBusy() }}
        class={`shrink-0 flex-row items-center ${avatarHidden() ? `rounded-md ${PRESS} hover:opacity-80 active:opacity-65` : "gap-3.5 rounded-full"} ${FOCUS_RING}`}
        onPress={props.presence.onAvatarPress}
      >
        <If when={!avatarHidden()}>
          <View class={`size-7 shrink-0 select-none items-center justify-center overflow-hidden rounded-full border-[0.5px] border-hairline bg-card/90 ${PRESS} ${PRESS_SCALE} hover:border-hairline-hover hover:bg-card`}>
            <PersonaAvatar avatar={scopedAvatar(props.presence)} coat={scopedCoat(props.presence)} size={scopedAvatar(props.presence)() ? 28 : avatarSize()} mood={props.active ? scopedMood(props.presence)() : "idle"} still={!props.active} />
          </View>
        </If>
        {props.children}
      </View>
    );
  }

  return (
    <Popover
      open={open()}
      onOpenChange={(e) => {
        if (isControlled) props.onExternalOpenChange?.(e.open);
        else localOpen.set(e.open);
      }}
      placement="top"
      align="start"
      offset={8}
      margin={12}
      closeOnEscape
      closeOnPressOutside
      popupClass={STATUS_CARD_POPUP}
      popupStyle={statusCardPopupStyle(open())}
      popupStartingStyle={popupHiddenStyle("top", "start")}
      popupEndingStyle={popupLeavingStyle("top", "start")}
      trigger={
        <View
          role="button"
          testID={props.testID ?? (avatarHidden() ? undefined : props.active ? "pip-active-avatar" : "pip-message-avatar")}
          accessibilityLabel={label()}
          accessibilityState={{ busy: isBusy(), expanded: open() }}
          class={`shrink-0 flex-row items-center ${avatarHidden() ? `rounded-md ${PRESS} hover:opacity-80 active:opacity-65` : "gap-3.5 rounded-full"} ${FOCUS_RING}`}
        >
          <If when={!avatarHidden()}>
            <View
              class={`size-7 shrink-0 select-none items-center justify-center overflow-hidden rounded-full border-[0.5px] border-hairline bg-card/90 ${PRESS} ${PRESS_SCALE} hover:border-hairline-hover hover:bg-card`}
            >
              <PersonaAvatar avatar={scopedAvatar(props.presence)} coat={scopedCoat(props.presence)} size={scopedAvatar(props.presence)() ? 28 : avatarSize()} mood={props.active ? scopedMood(props.presence)() : "idle"} still={!props.active} />
            </View>
          </If>
          {props.children}
        </View>
      }
    >
      <PipStatusCard open={open} presence={props.presence} turnMeta={props.turnMeta} processOpen={props.processOpen} onToggleProcess={props.onToggleProcess} />
    </Popover>
  );
}

export function PipTypingDots() {
  const surface = SurfaceActiveContext();
  const layerActive = LayerActive();
  const surfaceActive = () => surface.active() && layerActive();
  const dots = [0, 1, 2].map(() => ({
    opacity: createAnimatedValue(0.36),
    scale: createAnimatedValue(0.88),
    translateY: createAnimatedValue(0),
  }));
  traceMotion(() => `typingdots:${surface.key}`, {
    o0: dots[0].opacity,
    s0: dots[0].scale,
    y0: dots[0].translateY,
    o1: dots[1].opacity,
    s1: dots[1].scale,
    y1: dots[1].translateY,
    o2: dots[2].opacity,
    s2: dots[2].scale,
    y2: dots[2].translateY,
  });
  const stopAll = () => {
    for (const dot of dots) {
      void dot.opacity.stop();
      void dot.scale.stop();
      void dot.translateY.stop();
    }
  };

  effect(() => {
    if (!surfaceActive() || reduceMotion() || !appForeground()) {
      const staticAlphas = [0.45, 0.72, 0.96];
      stopAll();
      dots.forEach((dot, index) => {
        dot.opacity.set(staticAlphas[index]);
        dot.scale.set(1);
        dot.translateY.set(0);
      });
      return;
    }

    const running: CompositeAnimation[] = [];
    dots.forEach((dot, index) => {
      const delay = index * 165;
      const anim = Animated.parallel([
        Animated.keyframes(dot.opacity, {
          keyframes: [
            { offset: 0, value: 0.36, easing: "easeInOut" },
            { offset: 0.28, value: 0.96, easing: "easeInOut" },
            { offset: 0.62, value: 0.36, easing: "easeInOut" },
            { offset: 1, value: 0.36 },
          ],
          duration: 1180,
          delay,
          iterations: "infinite",
          frameRate: 24,
        }),
        Animated.keyframes(dot.scale, {
          keyframes: [
            { offset: 0, value: 0.88, easing: "easeInOut" },
            { offset: 0.28, value: 1.12, easing: "easeInOut" },
            { offset: 0.62, value: 0.88, easing: "easeInOut" },
            { offset: 1, value: 0.88 },
          ],
          duration: 1180,
          delay,
          iterations: "infinite",
          frameRate: 24,
        }),
        Animated.keyframes(dot.translateY, {
          keyframes: [
            { offset: 0, value: 0, easing: "easeInOut" },
            { offset: 0.28, value: -1.8, easing: "easeInOut" },
            { offset: 0.62, value: 0, easing: "easeInOut" },
            { offset: 1, value: 0 },
          ],
          duration: 1180,
          delay,
          iterations: "infinite",
          frameRate: 24,
        }),
      ]);
      void anim.start();
      running.push(anim);
    });

    cleanup(() => {
      for (const anim of running) anim.stop();
      stopAll();
    });
  });

  return (
    <>
      {dots.map((dot, index) => (
        <View
          testID={`pip-typing-dot-${index}`}
          class="size-[5px] rounded-full bg-muted-foreground"
          style={{
            opacity: dot.opacity,
            transform: [{ translateY: dot.translateY }, { scale: dot.scale }],
          }}
        />
      ))}
    </>
  );
}

export function PipTypingBubbleHandoff(props: { show: () => boolean; onMountedChange?: (mounted: boolean) => void }) {
  const initiallyShown = untracked(props.show);
  const mounted = signal(initiallyShown);
  const opacity = createAnimatedValue(initiallyShown ? 1 : 0);
  const scale = createAnimatedValue(initiallyShown ? 1 : 0.9);
  const translateX = createAnimatedValue(initiallyShown ? 0 : -8);
  const translateY = createAnimatedValue(initiallyShown ? 0 : 2);
  let handoffTimer: ReturnType<typeof setTimeout> | undefined;

  const settle = () => {
    opacity.set(1);
    scale.set(1);
    translateX.set(0);
    translateY.set(0);
  };
  const stopAll = () => {
    void opacity.stop();
    void scale.stop();
    void translateX.stop();
    void translateY.stop();
  };

  effect(() => {
    const show = props.show();
    const reduced = reduceMotion();
    untracked(() => {
      clearTimeout(handoffTimer);
      handoffTimer = undefined;
      stopAll();
      if (show) {
        mounted.set(true);
        if (reduced) {
          settle();
          return;
        }
        void opacity.timing(1, { duration: 150, easing: EASING.entrance });
        void scale.timing(1, { duration: 180, easing: EASING.settle });
        void translateX.timing(0, { duration: 180, easing: EASING.settle });
        void translateY.timing(0, { duration: 180, easing: EASING.settle });
      } else if (mounted()) {
        if (reduced) {
          opacity.set(0);
          mounted.set(false);
          return;
        }
        void opacity.timing(0, { duration: 140, easing: EASING.exit });
        void scale.timing(0.88, { duration: 140, easing: EASING.exit });
        void translateX.timing(-9, { duration: 140, easing: EASING.exit });
        void translateY.timing(2, { duration: 140, easing: EASING.exit });
        handoffTimer = setTimeout(() => mounted.set(false), 140 + 16);
      }
    });
  });

  cleanup(() => {
    clearTimeout(handoffTimer);
    stopAll();
  });

  effect(() => {
    props.onMountedChange?.(mounted());
  });

  return (
    <If when={mounted()}>
      <View
        testID="pip-typing-bubble"
        class="h-7 w-14 flex-row items-center justify-center gap-[5px] rounded-full bg-sms-incoming"
        style={{
          transformOrigin: "left bottom",
          opacity,
          transform: [{ translateX }, { translateY }, { scale }],
        }}
      >
        <PipTypingDots />
      </View>
    </If>
  );
}

/**
 * Quiet working row for Pip conversations; the avatar and label share a click-open live status card.
 * The outer node always stays mounted for the transcript's end measurement, while its working
 * slot collapses to 0pt at rest and opens to 36pt (8pt over the 28pt row) as a send —
 * already during Throw + Morph — or the run itself asks for it.
 */
export function PipWorkingFooter(props: { anchor?: (node: ViewRef | undefined) => void; active?: () => boolean; suppressed?: () => boolean; onSpaceOpenChange?: (open: boolean) => void; presence?: PipPresenceScope }) {
  const isSurfaceActive = () => (props.active ? props.active() : true);
  const conversationHasRows = () => props.presence?.hasRows?.() ?? transcriptRows().length > 0;
  const liveStatus = () => props.presence?.status?.() ?? pipLiveStatus();
  const quietBackgroundWake = () => {
    if (!isSurfaceActive() || !isRunning()) return false;
    const phase = liveStatus().phase;
    if (phase !== "thinking" && phase !== "tool" && phase !== "writing") return false;
    const rows = transcriptRows();
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i];
      if (row.kind === "text") {
        // A persona transcript already cut its protocol lines: any visible character is speech.
        if (/\S/.test(row.text)) return false;
        continue;
      }
      if (row.kind === "thinking" || row.kind === "tool") continue;
      if (row.kind === "delivery" || row.kind === "event") return true;
      return false;
    }
    return false;
  };
  // The status model is the footer's single activity contract. Lifecycle-only daemon states
  // (`starting`, stale store signals, engine handoffs) can never make an idle headline materialize.
  const liveWorkActive = () => {
    const live = liveStatus();
    return live.active === true && live.phase !== "idle";
  };
  const isChatActive = () => isSurfaceActive() && !quietBackgroundWake() && !(props.suppressed?.() ?? false) && liveWorkActive();
  const leavingSurface = () => props.presence?.leaving?.() ?? isLeavingSession();
  const stoppingNow = () => (props.presence?.status ? props.presence.status().phase === "stopping" : isStopping());
  const alreadyWorking = untracked(() => isChatActive() && conversationHasRows());
  const shown = signal(alreadyWorking);
  const spaceOpen = signal(untracked(() => (isChatActive() || (isSurfaceActive() && activeThrowFlights(props.presence?.throwSurface).length > 0)) && conversationHasRows()));
  const throwBridge = signal(untracked(() => isSurfaceActive() && activeThrowFlights(props.presence?.throwSurface).length > 0));
  let bridgeTimer: ReturnType<typeof setTimeout> | undefined;
  const cardOpen = signal(false);
  const opacity = createAnimatedValue(alreadyWorking ? 1 : 0);
  /** Where the working row's fade last headed: 1 shown, 0 leaving or gone. */
  let opacityTarget: 0 | 1 = alreadyWorking ? 1 : 0;
  const label = signal(untracked(() => (alreadyWorking ? liveStatus().headline : "")));
  const composing = () => {
    if (!isSurfaceActive() || stoppingNow()) return false;
    const live = liveStatus();
    return live.textStreaming || (live.phase === "writing" && !live.textLanded);
  };
  const handoffQuiet = () => {
    if (!isSurfaceActive() || stoppingNow()) return false;
    const live = liveStatus();
    return live.textLanded && !composing() && (live.phase === "writing" || live.phase === "thinking" || live.phase === "idle");
  };
  const typing = signal(untracked(() => isChatActive() && composing()));
  const typingBubbleMounted = signal(untracked(() => isChatActive() && composing()));
  let exitTimer: ReturnType<typeof setTimeout> | undefined;
  let wasSurfaceActive = untracked(isSurfaceActive);

  effect(() => {
    const surfaceActive = isSurfaceActive();
    if (!surfaceActive) {
      wasSurfaceActive = false;
      untracked(() => {
        clearTimeout(exitTimer);
        exitTimer = undefined;
        clearTimeout(bridgeTimer);
        bridgeTimer = undefined;
        void opacity.stop();
        cardOpen.set(false);
        if (throwBridge()) throwBridge.set(false);
      });
      return;
    }
    if (leavingSurface()) {
      wasSurfaceActive = true;
      return;
    }
    const returning = !wasSurfaceActive;
    wasSurfaceActive = true;
    const active = isChatActive();
    const flying = activeThrowFlights(props.presence?.throwSurface).length > 0;
    // A sent bubble waits out the burst window (1.2s, 2.5s while typing) before the
    // run starts: the slot stays open for as long as that batch is actually pending.
    const burstPending = props.presence?.burstPending?.() ?? hasPendingPersonaBurst();
    const bridging = throwBridge();
    const reserve = active || flying || burstPending || bridging;
    const reduced = reduceMotion();
    untracked(() => {
      // Streaming re-runs this effect every frame; the fade only restarts when the row's visibility actually turns.
      const turning = returning || (active ? opacityTarget !== 1 : shown() && (opacityTarget !== 0 || reduced));
      if (turning) {
        clearTimeout(exitTimer);
        void opacity.stop();
      }
      if (flying || burstPending) {
        clearTimeout(bridgeTimer);
        bridgeTimer = undefined;
        throwBridge.set(true);
      } else if (bridging && !active && !bridgeTimer) {
        // The flush hands the slot to the run in the same turn; this short grace only
        // covers a dispatch that has to await its process before the run shows.
        bridgeTimer = setTimeout(() => {
          bridgeTimer = undefined;
          throwBridge.set(false);
        }, 240);
      }
      noteThrowWorkingFooterHeight(reserve ? 36 : 0, props.presence?.throwSurface);
      if (reserve !== spaceOpen()) {
        spaceOpen.set(reserve);
        if (!returning) props.onSpaceOpenChange?.(reserve);
      }
      if (active) {
        shown.set(true);
        label.set(liveStatus().headline);
        typing.set(composing());
        if (!turning) return;
        opacityTarget = 1;
        if (reduced || returning) opacity.set(1);
        else void opacity.timing(1, { duration: 160, easing: EASING.entrance });
      } else if (shown()) {
        cardOpen.set(false);
        label.set("");
        typing.set(false);
        if (!turning) return;
        opacityTarget = 0;
        if (reduced || returning) {
          opacity.set(0);
          shown.set(false);
        } else {
          void opacity.timing(0, { duration: 160, easing: EASING.exit });
          exitTimer = setTimeout(() => shown.set(false), 160 + 16);
        }
      }
    });
  });

  cleanup(() => {
    clearTimeout(exitTimer);
    clearTimeout(bridgeTimer);
    void opacity.stop();
  });

  let footNode: ViewRef | undefined;
  traceMotion(() => "footer", { fo: opacity }, () => footNode);

  const status = liveStatus;
  effect(() => {
    if (isChatActive() && !leavingSurface()) {
      label.set(status().headline);
      typing.set(composing());
    } else if (!liveWorkActive()) {
      label.set("");
      typing.set(false);
    }
  });

  return (
    <View ref={(node: ViewRef) => { footNode = node; props.anchor?.(node); }} testID="pip-working-footer" class={`${chatStage(true)} select-none`}>
      <View class="overflow-hidden" style={{ height: spaceOpen() ? 36 : 0 }}>
        <View class="h-9 w-full pt-2">
          <If when={shown() && liveWorkActive()}>
            <View testID="pip-working-row" class="h-7 w-full flex-row items-center" style={{ opacity }}>
              <PipAvatarBadge active presence={props.presence} hideAvatar={() => true} externalOpen={cardOpen} onExternalOpenChange={(open) => cardOpen.set(open)}>
                <View
                  testID="pip-working-label"
                  class="relative h-7 min-w-0 max-w-full justify-center items-start rounded-sm"
                  style={{ minWidth: typingBubbleMounted() ? 56 : 0 }}
                >
                  <View class="absolute bottom-0 left-0">
                    <PipTypingBubbleHandoff show={typing} onMountedChange={(mounted) => typingBubbleMounted.set(mounted)} />
                  </View>
                  <If when={!typing() && !handoffQuiet()}>
                    <Text testID="pip-waiting-label" class={`truncate ${uiType("xs")} text-muted-foreground`}>{label()}</Text>
                  </If>
                </View>
              </PipAvatarBadge>
            </View>
          </If>
        </View>
      </View>
    </View>
  );
}

let companionEntranceAllocations = 0;

/** Test-only: how many companion `AnimatedValue`s `PipCompanionAvatar` has allocated. */
export function _pipCompanionEntranceAllocationsForProbe(): number {
  return companionEntranceAllocations;
}

/**
 * Companion avatar mounted only for a cluster's tail bubble (`props.row.pip.tail`).
 * Mid-cluster bubbles never mount this view (0 companion `AnimatedValue`s at rest),
 * while a recycled `<List>` cell transitioning `false -> true` mounts fresh at its
 * starting pose and plays the companion entrance cleanly.
 */
function PipCompanionAvatar(props: {
  row: PipBubbleRow;
  presence?: PipPresenceScope;
  processOpen?: () => boolean;
  onToggleProcess?: () => void;
}) {
  companionEntranceAllocations += 3;
  const avatarEntrance = useSmsCompanionEntrance(
    () => props.row.id,
    {
      enabled: () => props.row.pip.tail === true,
      skip: () => Boolean(props.row.edited) || isRowSeen(props.row.rowId),
      stagger: () => props.row.bubbleIndex,
    },
  );
  return (
    <View style={avatarEntrance}>
      <PipAvatarBadge
        presence={props.presence}
        rowId={() => props.row.id}
        turnMeta={() => props.row.pip.meta}
        processOpen={props.processOpen}
        onToggleProcess={props.onToggleProcess}
      />
    </View>
  );
}

/**
 * One iMessage-style incoming SMS bubble from Pip:
 * - Soft neutral gray bubble (`bg-sms-incoming`) with cluster-aware corner radii
 *   and a crisp curved bottom-left tail on the last bubble of the cluster.
 * - Pip's clickable avatar sits cleanly at the bottom-left beside the final bubble's tail.
 * - New live bubbles pop out from `left bottom` as the reveal queue mounts them.
 */
export function PipBubbleView(props: {
  row: PipBubbleRow;
  presence?: PipPresenceScope;
  processOpen?: (turnId?: string) => boolean;
  onToggleProcess?: (turnId?: string) => void;
  renderCopy?: (id: string, text: string, cls?: string) => JSX.Element;
}) {
  const historyKey = () => `${conversationKey()}:${props.row.id}`;
  const editVersions = computed(() => visibleEditVersions(props.row.versions));
  const historyOpen = () => editHistoryState(historyKey()).open;
  const historyReveal = useEditHistoryReveal(historyKey, historyOpen);
  let historyScroll: ScrollRef | null = null;
  let historyScrolledKey = "";
  let historyScrollTimer: ReturnType<typeof setTimeout> | undefined;
  let historyContentHeight = 0;
  let historyViewHeight = 0;
  let historyOffset = 0;
  const historyScrollable = signal(false);
  effect(() => {
    historyKey();
    untracked(() => {
      clearTimeout(historyScrollTimer);
      historyContentHeight = 0;
      historyViewHeight = 0;
      historyOffset = 0;
      historyScrollable.set(false);
      historyScrolledKey = "";
    });
  });
  cleanup(() => clearTimeout(historyScrollTimer));
  effect(() => {
    if (!historyOpen() || editHistoryEscapeBlocked()) return;
    const key = historyKey();
    cleanup(keymap.bind("escape", () => closeEditHistory(key), { when: "always" }));
  });
  const syncHistoryScrollable = () => historyScrollable.set(historyContentHeight > historyViewHeight + 1);
  const historyMaxOffset = () => Math.max(0, historyContentHeight - historyViewHeight);
  const scrollHistoryTo = (y: number) => {
    historyOffset = Math.max(0, Math.min(historyMaxOffset(), y));
    historyScroll?.scrollTo({ y: historyOffset, animated: false });
  };
  const historyWheel = (e: { delta: { y: number }; deltaMode: "points" | "lines" }) => {
    scrollHistoryTo(historyOffset + e.delta.y * (e.deltaMode === "lines" ? 32 : 1));
  };
  const entrance = useSmsBubbleEntrance(
    () => props.row.id,
    () => "left",
    {
      skip: () => Boolean(props.row.edited) || isRowSeen(props.row.rowId),
      stagger: () => props.row.bubbleIndex,
    },
  );

  const bubbleRadius = () => smsIncomingRadius(props.row.first, props.row.last);

  const personaInteractive = () => props.presence?.interactive?.() ?? props.presence?.isPersona?.() ?? isPersonaSession();
  const personaScope = () => `${props.presence?.personaId?.() ?? activePersonaId() ?? "default"}:${props.presence?.daemonId?.() ?? currentDaemonSession()?.id ?? "unattached"}`;
  const messageTarget = () => pipAnchor(transcriptRows(), props.row.rowId, props.row.bubbleIndex) ?? props.row.id;
  const messageSnapshot = () => {
    const turnMeta = props.row.pip.meta;
    const turnId = turnMeta?.turnId;
    const processOpen = turnId && props.processOpen ? () => props.processOpen!(turnId) : undefined;
    const onToggleProcess = turnId && props.onToggleProcess ? () => props.onToggleProcess!(turnId) : undefined;
    return {
      scope: personaScope(),
      target: messageTarget(),
      rowId: props.row.rowId,
      displayId: props.row.id,
      side: "left" as const,
      author: props.presence?.personaName?.() ?? personaDisplayName(),
      excerpt: replyExcerpt(props.row.copyText || props.row.fullText || ""),
      images: 0,
      text: props.row.copyText,
      copyText: props.row.copyText,
      fullText: props.row.fullText,
      blocks: props.row.blocks,
      wide: props.row.wide,
      mediaOnly: props.row.mediaOnly,
      first: props.row.first,
      last: props.row.last,
      tail: props.row.pip.tail,
      ...(validTimestamp(props.row.at) !== undefined ? { at: validTimestamp(props.row.at) } : {}),
      ...(props.row.footnotes?.length ? { footnotes: props.row.footnotes } : {}),
      ...(turnMeta ? { turnMeta } : {}),
      ...(processOpen ? { processOpen } : {}),
      ...(onToggleProcess ? { onToggleProcess } : {}),
    };
  };
  const surface = SurfaceActiveContext();
  const surfaceActive = surface.active;
  const bubbleNode = signal<ViewRef | undefined>(undefined);
  traceMotion(() => props.row.id, {}, () => untracked(bubbleNode));
  effect(() => {
    if (!surfaceActive()) return;
    const rowId = props.row.id;
    const node = bubbleNode();
    if (!node) return;
    const unregister = registerPipMessageNode(rowId, node, surface.key);
    if (unregister) cleanup(unregister);
  });
  const openPersonaMenu = (x: number, y: number, anchor?: { x: number; y: number; width: number; height: number }, tapbackOnly = false) =>
    openPipMessageMenu(messageSnapshot(), x, y, anchor, tapbackOnly);
  const openPersonaMenuAtNode = (x: number, y: number, node: ViewRef | undefined, tapbackOnly = false) => {
    if (!node) {
      openPersonaMenu(x, y, undefined, tapbackOnly);
      return;
    }
    void node.measure().then((m) => {
      if (!m) return openPersonaMenu(x, y, undefined, tapbackOnly);
      openPersonaMenu(x, y, { x: m.pagePosition.x, y: m.pagePosition.y, width: m.bounds.size.width, height: m.bounds.size.height }, tapbackOnly);
    }).catch(() => openPersonaMenu(x, y, undefined, tapbackOnly));
  };
  const openMobileActions = () => {
    if (platform.desktop || !personaInteractive()) return;
    openMobileBubbleSheet(messageSnapshot());
  };
  const tapbackPress = createPipLongPress(() => {
    if (!platform.desktop || !personaInteractive()) return;
    void beginMeasuredPipLongPressFocus(messageSnapshot());
  });
  cleanup(() => tapbackPress.dispose());
  const onBubblePress = () => {
    tapbackPress.cancel();
    if (!platform.desktop) Keyboard.dismiss();
  };
  const leaveBubble = () => {
    tapbackPress.cancel();
    if (editVersions().length > 1) leaveEditHistory(historyKey(), "bridge");
  };
  const openPersonaActions = () => {
    const node = pipMessageNode(props.row.id) ?? bubbleNode();
    if (!node) return;
    void node.measure().then((m) => {
      if (!m) return;
      const anchor = { x: m.pagePosition.x, y: m.pagePosition.y, width: m.bounds.size.width, height: m.bounds.size.height };
      openPersonaMenu(anchor.x + anchor.width + 4, anchor.y + anchor.height / 2 - 12, anchor);
    }).catch(() => undefined);
  };

  const contextMenu = (e: { pagePosition: { x: number; y: number } }) => {
    if (personaInteractive()) {
      if (!platform.desktop) {
        openMobileActions();
        return;
      }
      openPersonaMenuAtNode(e.pagePosition.x, e.pagePosition.y, pipMessageNode(props.row.id) ?? bubbleNode());
      return;
    }
    const turnMeta = props.row.pip.meta;
    const turnId = turnMeta?.turnId;
    const canToggleProcess = Boolean(turnMeta?.hasDetails && turnId && props.onToggleProcess);
    const items = [
      ...(props.row.copyText
        ? [{ label: tr("Copy", "复制"), onSelect: () => void copyMessage(props.row.copyText) }]
        : []),
      ...(props.row.fullText && props.row.fullText !== props.row.copyText
        ? [{ label: tr("Copy Full Reply", "复制完整回复"), onSelect: () => void copyMessage(props.row.fullText) }]
        : []),
      ...(canToggleProcess
        ? [{
            label: (props.processOpen?.(turnId) ?? false) ? tr("Hide process", "收起过程") : tr("Show process", "查看过程"),
            onSelect: () => props.onToggleProcess?.(turnId),
          }]
        : []),
    ];
    if (items.length > 0) Menu.popup(items, e.pagePosition);
  };

  const bubblePad = () => (props.row.blocks.length > 1 || props.row.wide ? "px-3.5 py-2.5" : "px-3.5 py-[7px]");
  /** Text to 62.5%/720pt; code, tables and media to 80%/960pt on desktop — a wider share on touch. */
  const caps = () => {
    const wide = props.row.wide || Boolean(props.row.mediaOnly);
    if (!isTouchLayout() || !platform.desktop) return pipBubbleCaps(wide);
    return [`flex-row ${wide ? "max-w-[92%]" : "max-w-[86%]"}`, "shrink max-w-full"] as const;
  };
  const tapbackHighlighted = () => pipMessageMenu()?.tapbackOnly === true && pipMessageMenu()?.displayId === props.row.id;

  // In-place edit transition: the words stay put while a soft sheen passes over
  // the bubble, then the replacement lands with one short fade and one final sweep.
  // None of the three channels exists until this bubble actually edits: a settled
  // bubble (or a recycled cell that never edited) holds no node for them.
  const editingInPlace = computed(() => props.row.editing === true);
  const editContentOpacity = lazyAnimated(() => 1, "pip-bubble-edit");
  const editSweepX = lazyAnimated(() => -96, "pip-bubble-edit");
  const revealSweepX = lazyAnimated(() => -96, "pip-bubble-edit");
  /** The words' ink while an edit plays; absent (full ink) until one ever does. */
  const editInkStyle = () => {
    const ink = editContentOpacity.peek();
    return ink ? { opacity: ink } : undefined;
  };
  /** Drops the words back to a given ink without creating the channel for a row that never edits. */
  const settleEditInk = (value: number) => {
    const ink = editContentOpacity.peek();
    if (!ink) return;
    void ink.stop();
    ink.set(value);
  };
  const editBubbleWidth = signal(180);
  const revealSweepMounted = signal(false);
  let editRevealSeq = 0;
  let editRevealAnim: CompositeAnimation | undefined;
  let editRevealTimer: ReturnType<typeof setTimeout> | undefined;
  let editRowId = untracked(() => props.row.id);
  let editWasEditing = untracked(() => props.row.editing === true);
  let editVersionsSeen = untracked(() => props.row.versions?.length ?? 0);
  let editCopySeen = untracked(() => props.row.copyText);

  const editWidth = () => {
    const measured = editBubbleWidth();
    return measured > 0 ? measured : 180;
  };
  const editBarWidth = (width = editWidth()) => Math.max(24, Math.round(width * 0.52));
  const editSweepGradient = () =>
    colorScheme() === "dark"
      ? "linear-gradient(100deg, rgba(255,255,255,0) 0%, rgba(255,255,255,0.12) 50%, rgba(255,255,255,0) 100%)"
      : "linear-gradient(100deg, rgba(255,255,255,0) 0%, rgba(255,255,255,0.62) 50%, rgba(255,255,255,0) 100%)";
  const measureEditBubble = (width: number) => {
    if (width > 0 && Math.abs(width - untracked(editBubbleWidth)) > 0.5) editBubbleWidth.set(width);
  };
  const stopEditReveal = () => {
    editRevealSeq++;
    clearTimeout(editRevealTimer);
    editRevealTimer = undefined;
    editRevealAnim?.stop();
    editRevealAnim = undefined;
    if (untracked(revealSweepMounted)) revealSweepMounted.set(false);
  };
  const playEditReveal = (reduced: boolean, foreground: boolean, active: boolean) => {
    if (reduced || !foreground || !active) return;
    const width = editWidth();
    const bar = editBarWidth(width);
    const mine = ++editRevealSeq;
    clearTimeout(editRevealTimer);
    editRevealAnim?.stop();
    const sweep = revealSweepX.get();
    sweep.set(-bar);
    revealSweepMounted.set(true);
    const anim = Animated.keyframes(sweep, {
      keyframes: [
        { offset: 0, value: -bar, easing: "easeInOut" },
        { offset: 1, value: width + 8 },
      ],
      duration: 520,
      iterations: 1,
    });
    editRevealAnim = anim;
    void anim.start((result) => {
      if (result.finished && mine === editRevealSeq) {
        if (editRevealAnim === anim) editRevealAnim = undefined;
        revealSweepMounted.set(false);
      }
    });
    editRevealTimer = setTimeout(() => {
      if (mine !== editRevealSeq) return;
      if (editRevealAnim === anim) editRevealAnim = undefined;
      revealSweepMounted.set(false);
    }, 560);
  };

  effect(() => {
    const rowId = props.row.id;
    const editing = props.row.editing === true;
    const versionCount = props.row.versions?.length ?? 0;
    const copyText = props.row.copyText;
    const reduced = reduceMotion();
    const foreground = appForeground();
    const active = surfaceActive();
    untracked(() => {
      if (rowId !== editRowId) {
        editRowId = rowId;
        editWasEditing = editing;
        editVersionsSeen = versionCount;
        editCopySeen = copyText;
        stopEditReveal();
        settleEditInk(1);
        return;
      }
      const versionsIncreased = versionCount > editVersionsSeen;
      const editingCleared = editWasEditing && !editing;
      const contentUpdated = copyText !== editCopySeen;
      const reveal = versionsIncreased || (editingCleared && contentUpdated);
      editWasEditing = editing;
      editVersionsSeen = versionCount;
      editCopySeen = copyText;
      const still = reduced || !foreground || !active;
      if (editing) {
        const ink = editContentOpacity.get();
        void ink.stop();
        const target = reduced ? 0.78 : 0.66;
        if (still) ink.set(target);
        else void ink.timing(target, { duration: 180, easing: "easeInOut" });
        return;
      }
      if (reveal) {
        const ink = editContentOpacity.get();
        void ink.stop();
        if (still) ink.set(1);
        else {
          ink.set(0.58);
          void ink.timing(1, { duration: 240, easing: EASING.signature });
        }
        playEditReveal(reduced, foreground, active);
        return;
      }
      if (editingCleared) {
        const ink = editContentOpacity.peek();
        if (!ink) return;
        void ink.stop();
        if (still) ink.set(1);
        else void ink.timing(1, { duration: 180, easing: EASING.signature });
      }
    });
  });

  effect(() => {
    if (appForeground() && surfaceActive()) return;
    const reduced = reduceMotion();
    untracked(() => {
      stopEditReveal();
      // A frozen window lands the words where they stand; a row that never edited
      // has no ink channel to land (and must not create one here).
      settleEditInk(props.row.editing === true ? (reduced ? 0.78 : 0.66) : 1);
      editSweepX.stop();
      revealSweepX.stop();
    });
  });

  effect(() => {
    const active = editingInPlace() && surfaceActive();
    const reduced = reduceMotion();
    const foreground = appForeground();
    const width = editWidth();
    const bar = editBarWidth(width);
    if (!active || reduced || !foreground) {
      // The sheen is not on screen: only a bubble that lit it owns a channel to park.
      untracked(() => {
        const parked = editSweepX.peek();
        if (parked) void parked.stop();
        parked?.set(-bar);
      });
      return;
    }
    const sweep = editSweepX.get();
    sweep.set(-bar);
    const anim = Animated.keyframes(sweep, {
      keyframes: [
        { offset: 0, value: -bar, easing: "easeInOut" },
        { offset: 1, value: width + 8 },
      ],
      duration: 1450,
      iterations: "infinite",
      frameRate: 24,
    });
    void anim.start();
    cleanup(() => anim.stop());
  });

  cleanup(() => {
    stopEditReveal();
    editContentOpacity.stop();
    editSweepX.stop();
    revealSweepX.stop();
  });

  const editOverlays = () => (
    <>
      <If when={editingInPlace()}>
        <View
          testID={surfaceActive() ? "pip-message-editing-shimmer" : undefined}
          class={`pointer-events-none absolute inset-0 overflow-hidden ${bubbleRadius()} corner-squircle`}
        >
          <If when={!reduceMotion()}>
            <View
              class="pointer-events-none absolute inset-y-0"
              style={{ width: editBarWidth(), backgroundImage: editSweepGradient(), transform: [{ translateX: editSweepX.get() }] }}
            />
          </If>
        </View>
      </If>
      <If when={revealSweepMounted()}>
        <View
          testID={surfaceActive() ? "pip-message-edit-reveal-shimmer" : undefined}
          class={`pointer-events-none absolute inset-0 overflow-hidden ${bubbleRadius()} corner-squircle`}
        >
          <View
            class="pointer-events-none absolute inset-y-0"
            style={{ width: editBarWidth(), backgroundImage: editSweepGradient(), transform: [{ translateX: revealSweepX.get() }] }}
          />
        </View>
      </If>
    </>
  );

  /**
   * The full reply's Copy rides the tail bubble's hover strip, continuing just past the
   * message-actions button. It is absolute so the transcript carries no footer row's height.
   */
  const copyReplyAction = () => {
    if (!platform.desktop || !props.row.pip.tail || !props.row.fullText || !props.renderCopy) return null;
    return (
      <View class="absolute -right-16 bottom-0 top-0 z-30 w-8 flex-row items-center justify-start" style={{ pointerEvents: "box-none" }}>
        {props.renderCopy(`${props.row.id}#reply`, props.row.fullText, `transition-opacity duration-150 motion-reduce:transition-none ${HOVER_REVEAL}`)}
      </View>
    );
  };

  const showAvatar = () => Boolean(props.presence?.showBubbleAvatar);

  return (
    <View class={`group flex-row items-end ${showAvatar() ? "gap-3" : ""}`}>
      <If when={showAvatar()}>
        <View class="w-7 shrink-0 pb-0.5">
          <If when={props.row.pip.tail}>
            <PipCompanionAvatar
              row={props.row}
              presence={props.presence}
              processOpen={props.processOpen}
              onToggleProcess={props.onToggleProcess}
            />
          </If>
        </View>
      </If>
      <View class="min-w-0 flex-1 items-start">
        <If when={editVersions().length > 1}>
          <View
            testID={surfaceActive() ? "pip-edit-history-region" : undefined}
            selectable
            onMouseEnter={() => enterEditHistory(historyKey(), "history")}
            onMouseLeave={() => leaveEditHistory(historyKey(), "history")}
            class={`w-full overflow-hidden ${historyOpen() ? "" : "pointer-events-none"}`}
            style={{ height: historyReveal.height() }}
          >
            <View
              class="pb-1.5"
              onLayout={(e) => {
                historyReveal.measure(e.bounds.size.height);
                const scrollKey = `${props.row.id}:${editVersions().length}:${e.bounds.size.height}`;
                if (historyScroll && historyScrolledKey !== scrollKey) {
                  historyScrolledKey = scrollKey;
                  clearTimeout(historyScrollTimer);
                  historyScrollTimer = setTimeout(() => scrollHistoryTo(Number.POSITIVE_INFINITY), 0);
                }
              }}
              style={historyReveal.style}
            >
              <Scroll
                ref={(ref) => { historyScroll = ref; }}
                testID={surfaceActive() ? "pip-edit-history" : undefined}
                class="w-full"
                style={{ maxHeight: 288 }}
                scrollEventThrottle={16}
                onLayout={(e) => { historyViewHeight = e.bounds.size.height; syncHistoryScrollable(); }}
                onScroll={(e) => { historyOffset = e.offset.y; }}
              >
                <View
                  class="w-full items-start gap-1.5 py-0.5"
                  onLayout={(e) => { historyContentHeight = e.bounds.size.height; syncHistoryScrollable(); }}
                  onWheel={historyScrollable() ? historyWheel : undefined}
                >
                  {/* The unfolded history is the only thing this stack can show: while the
                      history is folded shut its versions are not mounted at all, so a settled
                      bubble lays out (and parses) no edit copies it never reveals. */}
                  <If when={historyOpen() || historyReveal.height() > 0}>
                    <Each of={editVersions().slice(0, -1)} key={(version, index) => `${props.row.id}:${index}:${version.at}:${version.content.length}`}>
                      {(version, index) => <PipEditHistoryVersion row={props.row} version={version()} index={index()} />}
                    </Each>
                  </If>
                </View>
              </Scroll>
            </View>
          </View>
        </If>
        <View class={caps()[0]}>
          <If
            when={props.row.mediaOnly}
            else={
              <View
                testID={surfaceActive() ? "pip-sms-bubble" : undefined}
                ref={(node: ViewRef | undefined) => bubbleNode.set(node)}
                selectable
                onMouseEnter={() => { if (editVersions().length > 1) enterEditHistoryBridge(historyKey()); }}
                onMouseLeave={leaveBubble}
                onContextMenu={contextMenu}
                onLongPress={platform.desktop ? undefined : openMobileActions}
                onPressDown={platform.desktop ? tapbackPress.down : undefined}
                onMouseMove={platform.desktop ? tapbackPress.move : undefined}
                onPressUp={platform.desktop ? tapbackPress.up : undefined}
                onPress={onBubblePress}
                onLayout={(e) => measureEditBubble(e.bounds.size.width)}
                style={{ ...entrance, visibility: pipFocusCoveredId() === props.row.id ? "hidden" : "visible" }}
                class={`relative ${caps()[1]} ${bubbleRadius()} corner-squircle bg-sms-incoming ${bubblePad()} ${tapbackHighlighted() ? "shadow-sm" : ""}`}
              >
                {personaInteractive() ? <PipMessageAdornments scope={personaScope()} target={messageTarget()} side="left" /> : null}
                {platform.desktop && personaInteractive() ? <PipMessageHoverActions side="left" onPress={openPersonaActions} /> : null}
                {copyReplyAction()}
                <If when={props.row.pip.tail}>
                  <BubbleTail side="left" tone="sms-incoming" />
                </If>
                <PipBubbleBlocks row={props.row} style={editInkStyle()} />
                {editOverlays()}
              </View>
            }
          >
            <View testID={surfaceActive() ? "pip-sms-bubble" : undefined} ref={(node: ViewRef | undefined) => bubbleNode.set(node)} onLayout={(e) => measureEditBubble(e.bounds.size.width)} style={{ ...entrance, visibility: pipFocusCoveredId() === props.row.id ? "hidden" : "visible" }} class={`relative ${caps()[1]} ${tapbackHighlighted() ? "shadow-sm" : ""}`} onMouseEnter={() => { if (editVersions().length > 1) enterEditHistoryBridge(historyKey()); }} onMouseLeave={leaveBubble} onContextMenu={contextMenu} onLongPress={platform.desktop ? undefined : openMobileActions} onPressDown={platform.desktop ? tapbackPress.down : undefined} onMouseMove={platform.desktop ? tapbackPress.move : undefined} onPressUp={platform.desktop ? tapbackPress.up : undefined} onPress={onBubblePress}>
              {personaInteractive() ? <PipMessageAdornments scope={personaScope()} target={messageTarget()} side="left" /> : null}
              {platform.desktop && personaInteractive() ? <PipMessageHoverActions side="left" onPress={openPersonaActions} /> : null}
              {copyReplyAction()}
              <PipBubbleBlocks row={props.row} style={editInkStyle()} />
              {editOverlays()}
            </View>
          </If>
        </View>
        <If when={editVersions().length > 1}>
          <View class="relative h-0 w-full overflow-visible" style={{ pointerEvents: "box-none" }}>
            <View
              testID={surfaceActive() ? "pip-message-edited" : undefined}
              role="button"
              accessibilityLabel={tr("Edited", "已编辑")}
              accessibilityState={{ expanded: historyOpen() }}
              onMouseEnter={() => enterEditHistory(historyKey(), "trigger")}
              onMouseLeave={() => leaveEditHistory(historyKey(), "trigger")}
              onPress={() => toggleEditHistoryPin(historyKey())}
              onKeyDown={(e) => { if ((e.key === "Escape" || e.key === "escape") && !editHistoryEscapeBlocked()) closeEditHistory(historyKey()); }}
              class={`absolute left-0 top-px h-3.5 flex-row items-center px-1 hover:opacity-80 ${FOCUS_RING}`}
            >
              <Text class={`${uiType("2xs")} text-subtle`}>{tr("Edited", "已编辑")}</Text>
            </View>
          </View>
        </If>
      </View>
    </View>
  );
}
