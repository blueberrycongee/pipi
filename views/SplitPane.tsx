import { batch, cleanup, computed, createAnimatedValue, effect, List, platform, reduceMotion, Scroll, signal, Text, untracked, View, windowSize, type ListRef, type ScrollEvent, type ScrollRef, type ViewRef, type WheelEvent } from "nsh";
import { Button as BaseButton, Input, Popover } from "nsh/base";
import { runtimeModeRank } from "../agents/catalog";
import type { RuntimeMode } from "../agents/types";
import { activeLanguage, runtimeModeIcon, runtimeModeText, tr, tf } from "../lib/i18n";
import { chatStage, SPLIT_USER_BUBBLE_CAPS, topBarHeight, topVeilHeight } from "../lib/layout";
import { collectTranscriptImages } from "../lib/media";
import { glassDuringResize, resizeBurstActive, setSplitSashResizing } from "../lib/resize";
import { SWITCH_PATIENCE_MS } from "../lib/session-switch";
import { transcriptMask } from "../lib/scroll-mask";
import { Pip } from "../mascot/Pip";
import type { ExtensionUiDialog } from "../pi/protocol";
import { DisplayProjector, stableDisplayRows } from "../pi/turns";
import {
  availableAgents,
  closePersonaInspector,
  currentRuntimeCeiling,
  currentView,
  daemonSessionOfId,
  daemonStatusOf,
  hasProbedAgents,
  isAgentNotInstalledFailure,
  isCompareOpen,
  isPaletteOpen,
  isStageView,
  openAgentSpace,
  openPersonaInspector,
  onStoreTeardown,
  pendingDialog,
  personaInspector,
  personalAgents,
  placeLabel,
  rankAvailableAgents,
  wallpaper,
} from "../store/app";
import { channelTypeForPreset } from "../lib/persona-presets";
import { healPersonaChannelBinding } from "../store/channels";
import { backend } from "../store/backend";
import { storedPersonaAgentChoice, storedSessionChoice } from "../store/prefs";
import {
  focusedPane,
  focusPane,
  focusPaneSurface,
  isSplitOpen,
  registerPaneFocus,
  setSplitLiveSession,
  setSplitRatio,
  SPLIT_RATIO_DEFAULT,
  SPLIT_RATIO_MAX,
  SPLIT_RATIO_MIN,
  splitDrag,
  splitRatio,
  splitSide,
  splitTarget,
  workspaceBounds,
  type SplitDragState,
  type SplitSide,
  type SplitTarget,
} from "../store/split";
import { createSplitChatController, type SplitChatController } from "../store/split-chat";
import { AgentLogo } from "../ui/AgentLogo";
import { Button, IconButton } from "../ui/Button";
import { Icon } from "../ui/Icon";
import {
  DURATION,
  EASING,
  keepLast,
  LayerActive,
  PATIENCE_MS,
  popupHiddenStyle,
  popupLeavingStyle,
  popupStyle,
  Presence,
} from "../ui/motion";
import { RollingText } from "../ui/RollingText";
import { FOCUS_RING, GLASS_REGULAR, POPUP, PRESS, WALLPAPER_FROST } from "../ui/styles";
import { tip } from "../ui/Tip";
import { uiHeight, uiType } from "../ui/typography";
import { ASSISTANT_VISIBLE_ROW_KINDS, createTailAnchorCounter, FOLLOW_THRESHOLD, footOf, HORIZON_GAP, INPUT_WINDOW_MS, RELEASE_SETTLE_MS, scrollPillBottom, ScrollToBottomPill, type ScrollMode, UPWARD_GUARD_MS } from "./chat-scroll";
import { chatRowsExpansion, processTurnTracker } from "./Chat";
import { findInChatRows, type ChatFindMatch } from "../lib/find-in-chat";
import { Composer, type ComposerStore } from "./Composer";
import { DocEditor } from "./DocEditor";
import { createFindController, FindBar, findBarTop } from "./FindBar";
import { GroupChat } from "./GroupChat";
import { isKnownMissingPath, MediaStreamContext } from "./Media";
import { allocateProseConversation, evictProseConversation } from "./Prose";
import { createFoldController, TranscriptRow, TranscriptScopeContext, type ChatRow, type TranscriptPaneScope } from "./Rows";
import { createSheetOpen } from "./create-sheet";
import { AgentSettingsTab, isAgentInspectorEditing } from "./AgentSettingsTab";
import { PersonaHeader } from "./PersonaHeader";
import { PersonaQuestionBubble } from "./PersonaQuestion";
import { PersonaAvatar } from "./PersonaAvatar";
import { type PersonaEngineAdapter } from "./PersonaEnginePanel";
import { RightInspector } from "./RightInspector";
import { PipWorkingFooter, type PipPresenceScope } from "./PipPresence";
import { PipThrowLayer } from "./PipThrowLayer";
import { ChannelSetupBubble, hasChannelSetupBubble } from "./ChannelRegistry";
import { HEADER_BAND, HeaderBand } from "./Wallpaper";
import { TopChrome, type SplitChromeMeta } from "./TopChrome";
import {
  createSmsThrowSurface,
  noteThrowContentExtent,
  noteThrowFootEnd,
  noteThrowScrollMetrics,
  noteThrowScrollState,
  registerSmsThrowComposerShrinkListener,
  registerThrowScrollValue,
  resetSmsThrows,
  setThrowPaneSize,
  unregisterThrowScrollValue,
} from "../ui/pip-throw";

const splitThrowSurfaces = new Map<string, ReturnType<typeof createSmsThrowSurface>>();

/** Diagnostic bound used by long-session memory tests. */
export function splitThrowSurfaceCount(): number {
  return splitThrowSurfaces.size;
}

export function splitThrowSurfaceFor(key: string) {
  let surface = splitThrowSurfaces.get(key);
  if (!surface) {
    surface = createSmsThrowSurface(`split:${key}`);
    splitThrowSurfaces.set(key, surface);
  }
  return surface;
}

/** Releases a split surface's throw engine when its pane is disposed. */
export function releaseSplitThrowSurface(key: string) {
  splitThrowSurfaces.delete(key);
}

const activeSplitController = signal<SplitChatController | undefined>(undefined);

/** Whether the mounted split chat pane currently has a stoppable run. */
export const canStopSplit = computed(() => {
  const c = activeSplitController();
  return Boolean(isSplitOpen() && c && (c.running() || c.stopping()));
});

/** Whether the mounted split chat pane has a graceful stop in flight (next press forces). */
export const isSplitStopping = computed(() => {
  const c = activeSplitController();
  return Boolean(isSplitOpen() && c && c.stopping());
});

/** Stops the mounted split chat pane's active run, if any. */
export async function stopSplit(): Promise<void> {
  const c = untracked(activeSplitController);
  if (c && (untracked(c.running) || untracked(c.stopping))) await c.stop();
}

/** Personal-agent ID for the mounted split chat pane when it is a Super Agent conversation. */
export const activeSplitPersonaId = computed<string | undefined>(() => {
  if (!isSplitOpen()) return undefined;
  const c = activeSplitController();
  if (c && c.isPersona()) return c.personaId() ?? "default";
  const target = splitTarget();
  if (target?.kind === "chat" && target.personaId) return target.personaId;
  return undefined;
});

const RUNTIME_MODES: readonly RuntimeMode[] = ["approval-required", "auto-accept-edits", "full-access"];

// ── Drag-to-split drop-zone overlay ─────────────────────────────────────────

function DropZoneCard(props: { side: SplitSide; active: () => boolean }) {
  const isLeft = props.side === "left";
  const label = () => (isLeft ? tr("Add left split", "添加到左侧分屏") : tr("Add right split", "添加到右侧分屏"));
  const icon = isLeft ? "splitLeft" : "splitRight";
  const scale = createAnimatedValue(1);
  effect(() => {
    const on = props.active();
    untracked(() => {
      if (reduceMotion()) {
        scale.set(1);
        return;
      }
      void scale.timing(on ? 1.018 : 1, { duration: 120, easing: EASING.signature });
    });
  });
  cleanup(() => void scale.stop());

  return (
    <View
      testID={isLeft ? "split-drop-left" : "split-drop-right"}
      accessibilityLabel={label()}
      class={`items-center justify-center rounded-[18px] corner-squircle border-[1.5px] border-dashed transition-colors duration-150 ease-out-quint motion-reduce:transition-none ${
        props.active()
          ? "border-hairline-hover bg-accent/80 shadow-composer dark:bg-accent/65 dark:shadow-composer-dark"
          : platform.os === "macos"
            ? "border-hairline bg-popover/52 shadow-popover dark:bg-popover/48"
            : "border-border bg-card/88 shadow-popover dark:bg-card/82"
      }`}
      style={{
        ...(platform.os === "linux" ? {} : (glassDuringResize(GLASS_REGULAR) ?? {})),
        position: "absolute",
        top: topBarHeight() + 18,
        bottom: 20,
        ...(isLeft ? { left: 20 } : { right: 20 }),
        width: "34%",
        maxWidth: 320,
        minWidth: 180,
        transform: [{ scale }],
      }}
    >
      <View class="items-center gap-2.5 px-4">
        <Icon name={icon} size={22} tone={props.active() ? "brand-text" : "muted-foreground"} />
        <Text
          class={`text-center ${uiType("base")} font-medium ${
            props.active() ? "text-brand-text" : "text-muted-foreground"
          }`}
        >
          {label()}
        </Text>
      </View>
    </View>
  );
}

/** The ghost's tilt cap while it trails the pointer (degrees). */
const GHOST_MAX_TILT = 7;
/** Pointer speed (px/ms) that reaches full tilt. */
const GHOST_TILT_SPEED = 0.7;
/** Horizontal follow: near-critical so the card tracks the pointer within ~20px. */
/** Tilt wobble: underdamped so a flick swings past center and settles. */
const GHOST_TILT_SPRING = { stiffness: 190, damping: 13, mass: 0.9 };
/** Pickup pop: a quick slightly-overshooting lift when the card appears. */
const GHOST_PICK_SPRING = { stiffness: 420, damping: 16, mass: 0.9 };
/** Pointer-quiet window after which the tilt eases back to level. */
const GHOST_TILT_REST_MS = 140;

/** Where the ghost's leading corner sits for pointer `(x, y)`, clamped inside the workspace. */
function ghostTarget(x: number, y: number) {
  const rect = workspaceBounds();
  if (!rect) return null;
  return {
    left: Math.max(12, Math.min(rect.width - 212, x - rect.left + 14)),
    top: Math.max(12, Math.min(rect.height - 44, y - rect.top - 16)),
  };
}

/**
 * The dragged card: a small preview pill that trails the pointer on springs.
 * Horizontal pointer velocity leans it a few degrees (a card held by a corner);
 * appearing it pops up with a deeper shadow, and on drop or cancel it shrinks
 * out under the overlay's own fade. `reduceMotion` keeps it rigid and level.
 */
function SplitDragGhost(props: { drag: () => SplitDragState; exiting: () => boolean }) {
  const first = ghostTarget(props.drag().x, props.drag().y) ?? { left: 12, top: 12 };
  const gx = createAnimatedValue(first.left);
  const gy = createAnimatedValue(first.top);
  const tilt = createAnimatedValue(0);
  const lift = createAnimatedValue(1);
  let lastX = props.drag().x;
  let lastT = Date.now();
  let lastVx = 0;
  let tiltTimer: ReturnType<typeof setTimeout> | undefined;

  if (!reduceMotion()) {
    lift.set(0.9);
    void lift.spring(1, GHOST_PICK_SPRING);
  }

  effect(() => {
    const d = props.drag();
    const pos = ghostTarget(d.x, d.y);
    if (!pos) return;
    const now = Date.now();
    const dt = now - lastT;
    let vx = lastVx;
    if (dt > 0) vx = (d.x - lastX) / dt;
    lastX = d.x;
    lastT = now;
    lastVx = vx;
    untracked(() => {
      if (reduceMotion()) {
        gx.set(pos.left);
        gy.set(pos.top);
        tilt.set(0);
        return;
      }
      gx.set(pos.left);
      gy.set(pos.top);
      const lean = Math.max(-GHOST_MAX_TILT, Math.min(GHOST_MAX_TILT, (vx / GHOST_TILT_SPEED) * GHOST_MAX_TILT));
      void tilt.spring(lean, GHOST_TILT_SPRING);
      clearTimeout(tiltTimer);
      tiltTimer = setTimeout(() => {
        tiltTimer = undefined;
        void tilt.spring(0, GHOST_TILT_SPRING);
      }, GHOST_TILT_REST_MS);
    });
  });

  effect(() => {
    const off = props.exiting();
    untracked(() => {
      if (reduceMotion() || !off) return;
      void lift.timing(0.92, { duration: DURATION.instant, easing: EASING.exit });
      void tilt.spring(0, GHOST_TILT_SPRING);
    });
  });

  cleanup(() => {
    clearTimeout(tiltTimer);
    void gx.stop();
    void gy.stop();
    void tilt.stop();
    void lift.stop();
  });

  const d = props.drag();
  return (
    <View
      testID="split-drag-ghost"
      class={`pointer-events-none absolute left-0 top-0 max-w-56 flex-row items-center gap-2 rounded-xl corner-squircle border-[0.5px] border-hairline px-2.5 py-1.5 shadow-toast ${
        platform.os === "linux"
          ? "bg-popover"
          : platform.os === "macos"
            ? "bg-popover/48 dark:bg-popover/46"
            : "bg-popover/72 dark:bg-popover/68"
      }`}
      style={{
        ...(platform.os === "linux" ? {} : (glassDuringResize(GLASS_REGULAR) ?? {})),
        transformOrigin: "18% 0%",
        transform: [{ translateX: gx }, { translateY: gy }, { rotate: tilt }, { scale: lift }],
      }}
    >
      {d.target.kind === "doc" ? (
        <Icon name="file" size={13} tone="foreground" class="shrink-0" />
      ) : d.target.kind === "group" ? (
        <Icon name="agents" size={13} tone="foreground" class="shrink-0" />
      ) : d.agentId ? (
        <AgentLogo id={d.agentId} size={13} tone="foreground" />
      ) : (
        <Icon name="terminal" size={13} tone="foreground" class="shrink-0" />
      )}
      <Text class={`min-w-0 flex-1 truncate ${uiType("sm")} font-medium text-foreground`}>{d.title}</Text>
    </View>
  );
}

/**
 * Arc/Dia-style split drop overlay shown over the workspace while a sidebar row
 * or tab pill is dragged into the canvas. Left and right dashed drop zones let
 * the user pick either half; releasing in the center gap cancels cleanly.
 */
export function SplitDropOverlay() {
  const active = computed(() => Boolean(splitDrag()?.overWorkspace));
  const mounted = signal(untracked(active));
  const opacity = createAnimatedValue(untracked(active) ? 1 : 0);
  let hideTimer: ReturnType<typeof setTimeout> | undefined;

  effect(() => {
    const on = active();
    untracked(() => {
      clearTimeout(hideTimer);
      if (reduceMotion()) {
        opacity.set(on ? 1 : 0);
        mounted.set(on);
        return;
      }
      if (on) {
        mounted.set(true);
        void opacity.timing(1, { duration: 130, easing: EASING.entrance });
      } else if (mounted()) {
        void opacity.timing(0, { duration: DURATION.instant, easing: EASING.exit });
        hideTimer = setTimeout(() => {
          hideTimer = undefined;
          if (!untracked(active)) mounted.set(false);
        }, DURATION.instant + 10);
      }
    });
  });
  cleanup(() => {
    clearTimeout(hideTimer);
    void opacity.stop();
  });

  const shownDrag = keepLast(() => (splitDrag()?.overWorkspace ? splitDrag() : undefined));

  return (
    <If when={mounted()}>
      <View
        testID="split-drop-overlay"
        class="pointer-events-none absolute inset-0 z-40 overflow-hidden"
        style={{ opacity }}
      >
        <DropZoneCard side="left" active={() => splitDrag()?.hoverSide === "left"} />
        <DropZoneCard side="right" active={() => splitDrag()?.hoverSide === "right"} />
        <If when={shownDrag()}>
          {(d) => <SplitDragGhost drag={d} exiting={() => !active()} />}
        </If>
      </View>
    </If>
  );
}

// ── Draggable resize sash between primary and split panes ───────────────────

const SPLIT_PANE_MIN_WIDTH = 280;
const sashDragging = signal(false);
let sashStartX = 0;
let sashStartRatio = SPLIT_RATIO_DEFAULT;
let sashLastDeltaX = 0;
let sashPanActive = false;
let sashPressClickCount = 0;
let sashDragMoved = false;

export const isSplitSashDragging = () => sashDragging();

function setSashDragging(active: boolean) {
  if (untracked(sashDragging) === active) return;
  sashDragging.set(active);
  setSplitSashResizing(active);
}

function clampSplitSashRatio(ratio: number, width: number) {
  const minRatio = Math.min(SPLIT_RATIO_MAX, Math.max(SPLIT_RATIO_MIN, SPLIT_PANE_MIN_WIDTH / width));
  return Math.min(SPLIT_RATIO_MAX, Math.max(minRatio, ratio));
}

function updateSplitSashDrag(deltaX: number) {
  if (!untracked(sashDragging)) return;
  const rect = workspaceBounds();
  if (!rect || rect.width <= 0) return;
  sashLastDeltaX = deltaX;
  if (Math.abs(deltaX) >= 4) sashDragMoved = true;
  const delta = deltaX / rect.width;
  const raw = splitSide() === "left" ? sashStartRatio + delta : sashStartRatio - delta;
  setSplitRatio(clampSplitSashRatio(raw, rect.width));
}

function finishSplitSashDrag(deltaX = sashLastDeltaX) {
  if (!untracked(sashDragging)) return;
  updateSplitSashDrag(deltaX);
  setSashDragging(false);
  sashPanActive = false;
}

function resetSplitSashForDoubleClick() {
  if (sashPressClickCount >= 2 && !sashDragMoved) setSplitRatio(SPLIT_RATIO_DEFAULT);
}

export function notifySplitSashMove(pageX: number, pressed: boolean) {
  if (!untracked(sashDragging)) return;
  if (!pressed) {
    if (!sashPanActive) finishSplitSashDrag();
    return;
  }
  updateSplitSashDrag(pageX - sashStartX);
}

export function notifySplitSashUp(pageX?: number) {
  if (!untracked(sashDragging) || sashPanActive) return;
  finishSplitSashDrag(pageX === undefined ? sashLastDeltaX : pageX - sashStartX);
}

export function SplitResizeSash() {
  const hovered = signal(false);
  const panX = createAnimatedValue(0);
  let hoverTimer: ReturnType<typeof setTimeout> | undefined;

  const clearHover = () => {
    if (hoverTimer !== undefined) {
      clearTimeout(hoverTimer);
      hoverTimer = undefined;
    }
  };
  cleanup(() => {
    clearHover();
    setSashDragging(false);
    sashPanActive = false;
  });

  return (
    <View
      testID="split-resize-sash"
      role="adjustable"
      focusable={false}
      desktop={{ windowDrag: false }}
      accessibilityLabel={tr("Split pane width", "分屏宽度")}
      class="relative z-20 w-[1px] shrink-0 bg-border/70"
    >
      <View
        testID="split-resize-sash-hit"
        style={{ position: "absolute", top: 0, bottom: 0, left: -4, width: 9, zIndex: 25, cursor: "col-resize" }}
        pan={{ x: panX }}
        panActivation={{ activeOffsetX: 4 }}
        onPanStart={() => {
          sashPanActive = true;
        }}
        onPanEnd={(e) => {
          sashPanActive = false;
          panX.set(0);
          finishSplitSashDrag(e.translation.x);
          resetSplitSashForDoubleClick();
          hovered.set(false);
        }}
        onMouseEnter={() => {
          if (sashDragging()) return;
          clearHover();
          hoverTimer = setTimeout(() => {
            hoverTimer = undefined;
            hovered.set(true);
          }, 120);
        }}
        onMouseLeave={() => {
          clearHover();
          if (!sashDragging()) hovered.set(false);
        }}
        onPressDown={(e) => {
          clearHover();
          sashPressClickCount = e.clickCount;
          sashStartX = e.pagePosition.x;
          const width = workspaceBounds()?.width;
          sashStartRatio = width ? clampSplitSashRatio(splitRatio(), width) : splitRatio();
          sashLastDeltaX = 0;
          sashDragMoved = false;
          sashPanActive = false;
          panX.set(0);
          setSashDragging(true);
        }}
        onPressUp={() => {
          if (!sashPanActive) {
            finishSplitSashDrag();
            resetSplitSashForDoubleClick();
          }
          hovered.set(false);
        }}
        onTouchMove={(e) => updateSplitSashDrag(e.pageX - sashStartX)}
        onTouchEnd={(e) => {
          if (!sashPanActive) finishSplitSashDrag(e.pageX - sashStartX);
          resetSplitSashForDoubleClick();
        }}
        onTouchCancel={() => {
          if (!sashPanActive) finishSplitSashDrag();
        }}
      >
        <View
          class={`pointer-events-none absolute inset-y-0 left-1 w-[2px] transition-opacity duration-150 ${
            sashDragging() ? "bg-brand/60" : "bg-foreground/18"
          }`}
          style={{ opacity: sashDragging() || hovered() ? 1 : 0 }}
        />
      </View>
    </View>
  );
}

// ── Split chat prompts & pickers ────────────────────────────────────────────

function SplitDialogPrompt(props: { dialog: ExtensionUiDialog; onAnswer: (id: string, answer: any) => void }) {
  const inputVal = signal("");
  const d = props.dialog;

  if (d.method === "form") return null;

  return (
    <View
      class={`mb-2 gap-2.5 rounded-2xl corner-squircle border-[0.5px] border-hairline p-3 shadow-popover ${
        platform.os === "macos" ? "bg-popover/56 dark:bg-popover/54" : "bg-card/90"
      }`}
      style={platform.os === "linux" ? undefined : glassDuringResize(GLASS_REGULAR)}
    >
      <View class="gap-1">
        <Text class={`${uiType("base")} font-medium text-foreground`}>{d.title}</Text>
        <If when={d.method === "confirm" && d.message}>
          <Text class={`select-text ${uiType("xs")} text-muted-foreground`}>
            {(d as Extract<ExtensionUiDialog, { method: "confirm" }>).message}
          </Text>
        </If>
      </View>
      <If when={d.method === "confirm"}>
        <View class="flex-row justify-end gap-2">
          <Button size="sm" variant="secondary" label={tr("Deny", "拒绝")} onPress={() => props.onAnswer(d.id, { confirmed: false })} />
          <Button size="sm" variant="primary" label={tr("Allow", "允许")} onPress={() => props.onAnswer(d.id, { confirmed: true })} />
        </View>
      </If>
      <If when={d.method === "select"}>
        <View class="gap-1">
          <Each of={(d as Extract<ExtensionUiDialog, { method: "select" }>).options} key={(opt) => opt}>
            {(opt) => (
              <BaseButton
                onPress={() => props.onAnswer(d.id, { value: opt() })}
                class={`${uiHeight(28)} rounded-md corner-squircle px-2.5 text-left hover:bg-accent ${PRESS}`}
              >
                <Text class={`${uiType("sm")} text-foreground`}>{opt()}</Text>
              </BaseButton>
            )}
          </Each>
        </View>
      </If>
      <If when={d.method === "input"}>
        <View class="flex-row items-center gap-2">
          <Input
            value={inputVal()}
            onChange={({ value }) => inputVal.set(value)}
            onSubmit={() => props.onAnswer(d.id, { value: inputVal() })}
            autoCorrect={false}
            placeholder={(d as Extract<ExtensionUiDialog, { method: "input" }>).placeholder ?? ""}
            class={`flex-1 rounded-lg corner-squircle border border-input bg-background px-2.5 py-1.5 ${uiType("sm")} text-foreground`}
          />
          <Button size="sm" variant="primary" label={tr("Submit", "提交")} onPress={() => props.onAnswer(d.id, { value: inputVal() })} />
        </View>
      </If>
    </View>
  );
}

// ── Split chat permission picker & engine adapter ───────────────────────────

function SplitPermissionPicker(props: { chat: SplitChatController; onOpen?: () => void }) {
  const open = signal(false);
  const current = () => props.chat.runtimeMode();
  const ceiling = () => currentRuntimeCeiling();
  const supported = () => {
    const raw = props.chat.agent().supportedRuntimeModes;
    return RUNTIME_MODES.filter(
      (m) => runtimeModeRank(m) <= runtimeModeRank(ceiling()) && (raw.length === 0 || raw.includes(m)),
    );
  };

  return (
    <Popover
      open={open()}
      onOpenChange={(e) => {
        if (e.open) props.onOpen?.();
        open.set(e.open);
      }}
      placement="top"
      align="end"
      offset={8}
      margin={12}
      popupClass={`w-52 p-1 ${POPUP}`}
      popupStyle={popupStyle("top", "end")}
      popupStartingStyle={popupHiddenStyle("top", "end")}
      popupEndingStyle={popupLeavingStyle("top", "end")}
      trigger={
        <BaseButton
          testID="composer-permission"
          onPress={() => open.update((v) => !v)}
          accessibilityLabel={`${runtimeModeText(current()).label} — ${runtimeModeText(current()).hint}`}
          tooltip={open() ? undefined : tip(`${runtimeModeText(current()).label} — ${runtimeModeText(current()).hint}`, undefined, "top")}
          class={`size-6 shrink-0 items-center justify-center rounded-full ${PRESS} ${FOCUS_RING} hover:bg-accent active:bg-accent ${open() ? "bg-accent" : ""}`}
        >
          <Icon name={runtimeModeIcon(current())} size={14} tone={open() ? "foreground" : "subtle"} />
        </BaseButton>
      }
    >
      <Each of={supported()} key={(m) => m}>
        {(mode) => {
          const active = () => mode() === current();
          const info = () => runtimeModeText(mode());
          return (
            <BaseButton
              onPress={() => {
                open.set(false);
                void props.chat.chooseRuntimeMode(mode());
              }}
              class={`w-full flex-row items-center gap-2 rounded-md corner-squircle px-2 py-1.5 hover:bg-accent ${PRESS}`}
            >
              <Icon name={runtimeModeIcon(mode())} size={14} tone={active() ? "brand-text" : "muted-foreground"} />
              <View class="min-w-0 flex-1">
                <Text class={`${uiType("sm")} ${active() ? "font-medium text-foreground" : "text-foreground"}`}>
                  {info().label}
                </Text>
              </View>
              <If when={active()}>
                <Icon name="check" size={13} tone="brand-text" />
              </If>
            </BaseButton>
          );
        }}
      </Each>
    </Popover>
  );
}

function splitPersonaEngineAdapter(chat: () => SplitChatController): PersonaEngineAdapter {
  return {
    activeAgentId: () => chat().agentId(),
    personaId: () => (chat().isPersona() ? (chat().personaId() ?? "default") : undefined),
    preferredChoice: (agentId) =>
      chat().isPersona() ? storedPersonaAgentChoice(chat().personaId() ?? "default", agentId) : storedSessionChoice(agentId),
    models: () => chat().availableModels(),
    currentModel: () => chat().currentModel(),
    thinkingLevels: () => chat().thinkingLevels(),
    currentThinkingLevel: () => chat().thinkingLevel(),
    modelConfigs: () => chat().modelConfigs(),
    selectedConfigs: () =>
      (chat().isPersona() ? storedPersonaAgentChoice(chat().personaId() ?? "default", chat().agentId()) : storedSessionChoice(chat().agentId()))?.modelConfigs ?? {},
    chooseModel: (model) => chat().chooseModel(model),
    chooseThinkingLevel: (level) => chat().chooseThinkingLevel(level),
    chooseModelConfig: (configId, value) => chat().chooseModelConfig(configId, value),
    switchEngine: (nextAgentId, explicitChoice) => chat().chooseAgent(nextAgentId, explicitChoice),
  };
}

// ── Live split chat view ────────────────────────────────────────────────────

const SPLIT_PANE_THROW_KEY = "pane";

/**
 * Pane-local fold store for the split chat surface, keyed by a monotonic
 * split-session sequence (never `sessionId`) so swapping left ↔ right keeps
 * the reader's folds intact while staying 100% isolated from the primary pane.
 */
const splitFoldBucket = signal(0);
const splitFolds = createFoldController(() => splitFoldBucket());
let splitFoldOwnerKey = "";
let splitFoldSeq = 0;

function syncSplitFoldOwner(chatKey: string): number {
  if (chatKey === splitFoldOwnerKey) return untracked(splitFoldBucket);
  splitFoldOwnerKey = chatKey;
  const next = ++splitFoldSeq;
  splitFoldBucket.set(next);
  splitFolds.enterConversation(next);
  return next;
}

function resetSplitFolds() {
  splitFoldOwnerKey = "";
  splitFolds.dispose();
  splitFoldBucket.set(++splitFoldSeq);
}

onStoreTeardown(() => {
  splitFoldOwnerKey = "";
  splitFoldSeq = 0;
  splitFolds.dispose();
  splitFoldBucket.set(0);
});

function SplitChatView(props: { chat: () => SplitChatController; proseBucket: () => number }) {
  const c = () => props.chat();
  const throwSurface = splitThrowSurfaceFor(SPLIT_PANE_THROW_KEY);
  const scrollFeed = createAnimatedValue(0);
  registerThrowScrollValue(scrollFeed, throwSurface);
  cleanup(() => {
    unregisterThrowScrollValue(scrollFeed, throwSurface);
    resetSmsThrows(throwSurface);
  });
  const engineAdapter = splitPersonaEngineAdapter(c);
  const personaPanelWidth = () =>
    Math.max(SPLIT_PANE_MIN_WIDTH, Math.floor((workspaceBounds()?.width ?? windowSize().width) * splitRatio()) - 2);
  let list: ListRef | undefined;
  let ending: ViewRef | undefined;
  const scrollMode = signal<ScrollMode>("tail");
  const bottomFollowing = computed(() => scrollMode() === "tail" || scrollMode() === "horizon");
  const newMessageCount = signal(0);
  const tailCounter = createTailAnchorCounter<{ id: string; kind: string }>((row) => ASSISTANT_VISIBLE_ROW_KINDS.has(row.kind));
  let trackedSplitScrollKey = untracked(() => c().key);
  effect(() => {
    const key = c().key;
    const rows = c().rows();
    const away = !bottomFollowing();
    const resetting = key !== trackedSplitScrollKey;
    trackedSplitScrollKey = key;
    const next = resetting ? tailCounter.reset(rows) : tailCounter.sync(rows, away);
    if (untracked(newMessageCount) !== next) newMessageCount.set(next);
  });
  const distanceFromEnd = signal(0);
  const activePromptId = signal<string | undefined>(undefined);
  let stagedPromptSeen = "";
  let horizonNode: ViewRef | undefined;
  let currentHorizon: { id: string; node: ViewRef } | undefined;
  let checkingHorizon = false;
  const reportSplitHorizon = (id: string, node: ViewRef | undefined) => {
    if (node) {
      if (currentHorizon?.id === id && currentHorizon?.node === node) return;
      currentHorizon = { id, node };
      horizonNode = node;
    } else if (currentHorizon?.id === id) {
      currentHorizon = undefined;
      horizonNode = undefined;
    }
  };
  let inputAt = 0;
  let releasedAt = 0;
  let lastUpwardInputAt = 0;
  let isDragging = false;
  let wheelDirection = 0;
  let lastY: number | undefined;
  let lastDistance = 0;
  let lastMax = 0;
  let lastScrollDir = 0;
  let endSettlePasses = 0;
  let endSettleEpoch = 0;
  const followSuppressed = signal(false);
  let followRestoreTimer: ReturnType<typeof setTimeout> | undefined;
  const releaseFollowSuppression = () => {
    if (followRestoreTimer) clearTimeout(followRestoreTimer);
    followRestoreTimer = undefined;
    if (untracked(followSuppressed)) followSuppressed.set(false);
  };
  const suppressFollowForGlide = () => {
    if (followRestoreTimer) clearTimeout(followRestoreTimer);
    followSuppressed.set(true);
    followRestoreTimer = setTimeout(() => {
      followRestoreTimer = undefined;
      followSuppressed.set(false);
    }, 420);
  };
  cleanup(releaseFollowSuppression);
  const figure = signal(0);
  const foot = computed(() => footOf(figure()), { equals: (a, b) => a.end === b.end });
  const viewHeight = signal(0);
  const personaHeaderHovered = signal(false);
  let settledHeight = 0;
  const settledViewHeight = computed(
    () => {
      const height = viewHeight();
      if (height <= 0) return settledHeight;
      if (!resizeBurstActive() || settledHeight <= 0) settledHeight = height;
      return settledHeight;
    },
    { equals: (a, b) => a === b },
  );
  const transcriptMaskImage = computed(() =>
    transcriptMask(settledViewHeight(), topVeilHeight(c().isPersona()), foot().edge, !HEADER_BAND),
  );
  const waitVisible = signal(false);

  // Reset per-conversation scroll & throw state when switching targets in place without unmounting outer chrome.
  let seenChatKey = untracked(() => c().key);
  effect(() => {
    const nextKey = c().key;
    if (nextKey === seenChatKey) return;
    seenChatKey = nextKey;
    untracked(() => {
      resetSmsThrows(throwSurface);
      scrollMode.set("tail");
      distanceFromEnd.set(0);
      activePromptId.set(undefined);
      stagedPromptSeen = "";
      horizonNode = undefined;
      currentHorizon = undefined;
      checkingHorizon = false;
      inputAt = 0;
      releasedAt = 0;
      lastUpwardInputAt = 0;
      isDragging = false;
      wheelDirection = 0;
      lastY = undefined;
      lastDistance = 0;
      lastMax = 0;
      lastScrollDir = 0;
      endSettleEpoch++;
      endSettlePasses = 0;
      cancelReturnToBottom();
      releaseFollowSuppression();
    });
  });

  effect(() => {
    const waiting = c().loading() && c().rows().length === 0;
    if (!waiting) {
      waitVisible.set(false);
      return;
    }
    const timer = setTimeout(() => waitVisible.set(true), SWITCH_PATIENCE_MS);
    cleanup(() => clearTimeout(timer));
  });

  const isSplitActive = () => c().running() || c().stopping();
  const hasSaidRow = () => c().rows().some((row) => row.kind !== "user");
  const activityText = () => {
    if (c().stopping()) return tr("Stopping…", "正在停止…");
    const dialog = c().pendingDialog();
    if (dialog) return tr("Waiting for confirmation", "等待确认");
    const said = hasSaidRow();
    const act = c().activity();
    switch (act.kind) {
      case "compacting":
        return tr("Compacting context", "正在压缩上下文");
      case "retrying":
        return tf("Retrying ({attempt})", "正在重试（第 {attempt} 次）", {"attempt": act.attempt});
      case "writing":
        return said ? "" : tr("Writing", "正在回复");
      case "tool":
        return said ? "" : tf("Running {name}", "正在执行 {name}", {"name": act.name});
      case "thinking":
        return said ? "" : tr("Thinking", "正在思考");
      default:
        return "";
    }
  };

  const disengageFollow = (upward = false) => {
    endSettleEpoch++;
    endSettlePasses = 0;
    cancelReturnToBottom();
    releasedAt = Date.now();
    if (upward) lastUpwardInputAt = releasedAt;
    if (untracked(scrollMode) !== "free") scrollMode.set("free");
  };

  const measureEnd = () => {
    if (untracked(bottomFollowing)) return;
    const pad = untracked(foot).end;
    void Promise.all([list?.measure(), ending?.measure()]).then(([frame, end]) => {
      if (!frame || !end || untracked(bottomFollowing)) return;
      const gap = end.pagePosition.y + end.bounds.size.height + pad - (frame.pagePosition.y + frame.bounds.size.height);
      lastMax = Math.max(0, (lastY ?? 0) + gap);
      distanceFromEnd.set(Math.max(0, gap));
    });
  };

  const checkHorizon = () => {
    if (checkingHorizon || untracked(scrollMode) !== "horizon" || !untracked(() => c().running())) return;
    if (isDragging || Date.now() - inputAt <= INPUT_WINDOW_MS || Date.now() - lastUpwardInputAt <= UPWARD_GUARD_MS) return;
    const targetList = list;
    const targetNode = horizonNode;
    if (!targetList || !targetNode) return;
    checkingHorizon = true;
    void Promise.all([targetList.measure(), targetNode.measure(), ending?.measure()]).then(([frame, prompt, end]) => {
      checkingHorizon = false;
      if (list !== targetList || horizonNode !== targetNode) return;
      if (untracked(scrollMode) !== "horizon" || !untracked(() => c().running())) return;
      if (isDragging || Date.now() - inputAt <= INPUT_WINDOW_MS || Date.now() - lastUpwardInputAt <= UPWARD_GUARD_MS) return;
      if (!frame || !prompt || frame.bounds.size.height <= 0) return;
      const pad = untracked(foot).end;
      const frameBottom = frame.pagePosition.y + frame.bounds.size.height;
      if (end && end.pagePosition.y + end.bounds.size.height + pad < frameBottom - 24) return;
      const hTop = frame.pagePosition.y + HORIZON_GAP;
      const readableBottom = frameBottom - pad;
      const readableH = Math.max(120, readableBottom - hTop);
      const promptTop = prompt.pagePosition.y;
      const promptBottom = promptTop + prompt.bounds.size.height;
      const reached = prompt.bounds.size.height <= readableH * 0.4 ? promptTop <= hTop + 24 : promptBottom <= hTop + readableH * 0.32;
      if (!reached) return;
      endSettleEpoch++;
      endSettlePasses = 0;
      scrollMode.set("horizon-held");
      if (promptTop < frame.pagePosition.y + 4) {
        const promptId = untracked(activePromptId);
        const promptIndex = promptId ? untracked(listRows).findIndex((row) => row.id === promptId) : -1;
        if (promptIndex >= 0) targetList.scrollToIndex({ index: promptIndex, viewPosition: 0, viewOffset: HORIZON_GAP, animated: !untracked(reduceMotion) });
      }
      measureEnd();
    });
  };

  const onWheel = (e: WheelEvent) => {
    releaseFollowSuppression();
    inputAt = Date.now();
    wheelDirection = Math.sign(e.delta.y);
    if (e.delta.y < -0.1) {
      disengageFollow(true);
      return;
    }
    if (e.delta.y > 0.1 && untracked(scrollMode) === "horizon-held") scrollMode.set("free");
  };

  const onDragStart = () => {
    releaseFollowSuppression();
    isDragging = true;
    wheelDirection = 0;
    inputAt = Date.now();
    endSettleEpoch++;
    endSettlePasses = 0;
  };

  const onDragEnd = () => {
    isDragging = false;
    inputAt = Date.now();
    const now = Date.now();
    const reattachThreshold = c().running() ? 24 : FOLLOW_THRESHOLD;
    if (
      !untracked(bottomFollowing) &&
      lastScrollDir > 0 &&
      lastDistance <= reattachThreshold &&
      now - lastUpwardInputAt > UPWARD_GUARD_MS &&
      now - releasedAt > RELEASE_SETTLE_MS
    ) {
      scrollMode.set("tail");
    }
  };

  const onScroll = (e: ScrollEvent) => {
    const y = e.offset.y;
    noteThrowScrollMetrics(y, e.contentSize.height, e.size.height, throwSurface);
    const max = Math.max(0, e.contentSize.height - e.size.height);
    const distance = Math.max(0, e.contentSize.height - (y + e.size.height));
    const now = Date.now();
    const movedWithinContent = lastY !== undefined && lastY >= 0 && lastY <= lastMax + 0.5 && Math.abs(max - lastMax) <= 0.5;

    if (now - inputAt < INPUT_WINDOW_MS) {
      if (movedWithinContent && lastY !== undefined && Math.abs(y - lastY) > 0.5) {
        lastScrollDir = y < lastY ? -1 : 1;
      }
      if (
        untracked(bottomFollowing) &&
        isDragging &&
        wheelDirection <= 0 &&
        movedWithinContent &&
        lastY !== undefined &&
        y < lastY - 0.5 &&
        distance > lastDistance + 0.5
      ) {
        disengageFollow(true);
      } else if (untracked(scrollMode) === "horizon-held" && movedWithinContent && lastY !== undefined && Math.abs(y - lastY) > 0.5) {
        releasedAt = now;
        if (y < lastY - 0.5) lastUpwardInputAt = now;
        scrollMode.set("free");
      } else if (!untracked(bottomFollowing) && lastY !== undefined && y > lastY + 0.5) {
        const reattachThreshold = c().running() ? 24 : 40;
        if (
          distance <= reattachThreshold &&
          now - lastUpwardInputAt > UPWARD_GUARD_MS &&
          now - releasedAt > RELEASE_SETTLE_MS
        ) {
          scrollMode.set("tail");
        }
      }
    }
    lastY = y;
    lastDistance = distance;
    lastMax = max;
    if (Math.round(distance) !== Math.round(untracked(distanceFromEnd))) distanceFromEnd.set(distance);
    if (untracked(scrollMode) === "horizon") checkHorizon();

    if (endSettlePasses > 0) {
      endSettlePasses--;
      if (untracked(bottomFollowing) && !isDragging && now - inputAt > INPUT_WINDOW_MS && Math.abs(distance) > 1) {
        list?.scrollTo({ y: Math.max(0, e.contentSize.height - e.size.height), animated: false });
      }
    }
  };

  const scheduleEndSettle = (passes = 2) => {
    const epoch = ++endSettleEpoch;
    const targetList = list;
    if (!targetList) return;
    endSettlePasses = passes;
    void Promise.all([targetList.measure(), ending?.measure()]).then(([frame, end]) => {
      if (epoch !== endSettleEpoch) return;
      if (!untracked(bottomFollowing) || isDragging || Date.now() - inputAt <= INPUT_WINDOW_MS) return;
      if (!frame || list !== targetList) return;
      const pad = untracked(foot).end;
      if (end && frame.bounds.size.height > 0) {
        const gap = end.pagePosition.y + end.bounds.size.height + pad - (frame.pagePosition.y + frame.bounds.size.height);
        if (Math.abs(gap) <= 1 || (gap < 0 && (lastY === undefined || lastY <= 0.5))) {
          endSettlePasses = 0;
          distanceFromEnd.set(0);
          return;
        }
        if (lastY !== undefined) {
          targetList.scrollTo({ y: Math.max(0, lastY + gap), animated: false });
          return;
        }
      }
      targetList.scrollToEnd({ animated: false });
    });
  };

  /**
   * The send's return to the end as one motion, like the primary chat's: the
   * measure waits out this turn's layout — the just-staged bubble included —
   * then an animated scroll covers the remaining gap, so the list's return
   * and the bubble's rise read as a single move rather than a teleport plus
   * an entrance.
   */
  const scheduleEndGlide = () => {
    const epoch = ++endSettleEpoch;
    const targetList = list;
    if (!targetList) return;
    void Promise.all([targetList.measure(), ending?.measure()]).then(([frame, end]) => {
      if (epoch !== endSettleEpoch) return;
      if (!untracked(bottomFollowing) || isDragging || Date.now() - inputAt <= INPUT_WINDOW_MS) return;
      if (!frame || list !== targetList) return;
      const pad = untracked(foot).end;
      if (end && frame.bounds.size.height > 0) {
        const gap = end.pagePosition.y + end.bounds.size.height + pad - (frame.pagePosition.y + frame.bounds.size.height);
        if (Math.abs(gap) <= 1 || (gap < 0 && (lastY === undefined || lastY <= 0.5))) {
          distanceFromEnd.set(0);
          return;
        }
        if (lastY !== undefined) {
          targetList.scrollTo({ y: Math.max(0, lastY + gap), animated: true });
          return;
        }
      }
      targetList.scrollToEnd({ animated: true });
    });
  };

  let returnToBottomEpoch = 0;
  let returningToBottom = false;
  let returnToBottomFrame: number | undefined;
  let returnToBottomTimer: ReturnType<typeof setTimeout> | undefined;

  const cancelReturnToBottom = () => {
    returnToBottomEpoch++;
    returningToBottom = false;
    if (returnToBottomFrame !== undefined) cancelAnimationFrame(returnToBottomFrame);
    returnToBottomFrame = undefined;
    clearTimeout(returnToBottomTimer);
    returnToBottomTimer = undefined;
  };
  cleanup(cancelReturnToBottom);

  const returnToBottomOnSend = (targetList: ListRef, animated: boolean) => {
    endSettleEpoch++;
    endSettlePasses = 0;
    releaseFollowSuppression();
    const epoch = ++returnToBottomEpoch;
    returningToBottom = true;
    clearTimeout(returnToBottomTimer);
    returnToBottomTimer = undefined;
    if (returnToBottomFrame !== undefined) cancelAnimationFrame(returnToBottomFrame);
    returnToBottomFrame = undefined;

    targetList.scrollToEnd({ animated });

    const isStillOwned = () =>
      epoch === returnToBottomEpoch &&
      list === targetList &&
      untracked(bottomFollowing) &&
      !isDragging &&
      Date.now() - inputAt > INPUT_WINDOW_MS;

    const finishReturn = () => {
      if (epoch !== returnToBottomEpoch) return;
      returningToBottom = false;
      clearTimeout(returnToBottomTimer);
      returnToBottomTimer = undefined;
    };

    const settlePass = (attempt: number) => {
      if (!isStillOwned()) {
        finishReturn();
        return;
      }
      void Promise.all([targetList.measure(), ending?.measure()]).then(([frame, end]) => {
        if (!isStillOwned()) {
          finishReturn();
          return;
        }
        const pad = untracked(foot).end;
        if (frame && end && frame.bounds.size.height > 0) {
          const endBottom = end.pagePosition.y - frame.pagePosition.y + end.bounds.size.height;
          if (lastY === undefined || lastY <= 0.5) {
            noteThrowContentExtent(endBottom + pad, frame.bounds.size.height, throwSurface);
          }
          const gap = endBottom + pad - frame.bounds.size.height;
          if (gap <= 2) {
            lastDistance = 0;
            distanceFromEnd.set(0);
            finishReturn();
            return;
          }
          const useAnimated = animated && attempt === 0 && gap > FOLLOW_THRESHOLD;
          if (!useAnimated && lastY !== undefined && gap <= FOLLOW_THRESHOLD) {
            targetList.scrollTo({ y: Math.max(0, lastY + gap), animated: false });
          } else {
            targetList.scrollToEnd({ animated: useAnimated });
          }
        } else {
          targetList.scrollToEnd({ animated: animated && attempt === 0 });
        }
        if (attempt >= 4) {
          finishReturn();
          return;
        }
        const delay = attempt === 0 ? (animated ? 220 : 48) : 140;
        returnToBottomTimer = setTimeout(() => {
          returnToBottomTimer = undefined;
          settlePass(attempt + 1);
        }, delay);
      });
    };

    returnToBottomFrame = requestAnimationFrame(() => {
      returnToBottomFrame = undefined;
      settlePass(0);
    });
  };

  let glideInTurn = false;
  const glideEndIntoPlace = () => {
    const targetList = list;
    if (!targetList || reduceMotion() || returningToBottom) return;
    endSettleEpoch++;
    endSettlePasses = 0;
    suppressFollowForGlide();
    if (glideInTurn) return;
    glideInTurn = true;
    queueMicrotask(() => {
      glideInTurn = false;
    });
    targetList.scrollToEnd({ animated: true });
  };

  const follow = (animated: boolean) => {
    inputAt = 0;
    lastUpwardInputAt = 0;
    releasedAt = 0;
    isDragging = false;
    wheelDirection = 0;
    scrollMode.set("tail");
    if (animated) list?.scrollToEnd({ animated: true });
    else scheduleEndSettle(2);
  };
  const jumpToLatest = () => {
    newMessageCount.set(tailCounter.reset(untracked(() => c().rows())));
    follow(!reduceMotion());
  };

  // A newly staged prompt starts the same reading contract as the primary chat:
  // with history above it rides toward the horizon; at the conversation's start it simply follows the tail.
  effect(() => {
    const staged = c().stagedUser();
    const rowsNow = c().rows();
    if (!staged) return;
    untracked(() => {
      const index = rowsNow.findIndex((row) => row.id === staged.id);
      if (index < 0 || staged.id === stagedPromptSeen) return;
      stagedPromptSeen = staged.id;
      const wasFollowing = scrollMode() === "tail" || scrollMode() === "horizon";
      const wasAway = distanceFromEnd() > FOLLOW_THRESHOLD || lastDistance > FOLLOW_THRESHOLD;
      const hasHistoryAbove = !persona() && index > 0;
      activePromptId.set(hasHistoryAbove ? staged.id : undefined);
      inputAt = 0;
      lastUpwardInputAt = 0;
      releasedAt = 0;
      isDragging = false;
      wheelDirection = 0;
      scrollMode.set(hasHistoryAbove ? "horizon" : "tail");
      if (list) {
        if (reduceMotion()) returnToBottomOnSend(list, false);
        else if (persona()) {
          if (wasAway || (!wasFollowing && lastY === undefined)) returnToBottomOnSend(list, true);
          else glideEndIntoPlace();
        } else if (!wasFollowing || wasAway) {
          returnToBottomOnSend(list, true);
        } else {
          scheduleEndGlide();
        }
      }
    });
  });

  // Growth under a released reader measures the real end rather than trusting a stale scroll report.
  effect(() => {
    c().rows();
    foot();
    untracked(() => {
      if (scrollMode() === "horizon") checkHorizon();
      measureEnd();
    });
  });

  // A short reply stays at the tail; one held at the reading horizon becomes the reader's on settle.
  effect(() => {
    const running = c().running();
    untracked(() => {
      if (running) return;
      const mode = scrollMode();
      if (mode === "horizon") scrollMode.set("tail");
      else if (mode === "horizon-held") {
        scrollMode.set("free");
        measureEnd();
      }
    });
  });

  // The composer rising under a following view raises the conversation's end with it.
  let footEnd = untracked(foot).end;
  effect(() => {
    const end = foot().end;
    const rose = end > footEnd;
    footEnd = end;
    if (!rose || !untracked(bottomFollowing) || isDragging || Date.now() - inputAt <= INPUT_WINDOW_MS) return;
    scheduleEndSettle(2);
  });

  const persona = () => c().isPersona();
  // The window's one listening Pip, when this pane has the focus and no full-stage view covers it.
  const splitListening = () => focusedPane() === "split" && !isStageView();
  const personaRecord = () => {
    if (!persona()) return undefined;
    const byId = daemonSessionOfId(c().daemonId());
    if (byId) return byId;
    const pid = c().personaId();
    return pid ? personalAgents().find((item) => (item.personaId ?? "default") === pid) : undefined;
  };
  const splitChannelPersona = () => {
    const session = personaRecord();
    return channelTypeForPreset(session?.presetId) ? session : undefined;
  };
  effect(() => {
    const cp = splitChannelPersona();
    if (cp && isSplitOpen()) healPersonaChannelBinding(cp);
  });
  effect(() => {
    noteThrowFootEnd(foot().end, throwSurface);
  });
  effect(() => {
    noteThrowScrollState(bottomFollowing(), distanceFromEnd(), throwSurface);
  });
  cleanup(registerSmsThrowComposerShrinkListener((shrink) => {
    if (!untracked(persona) || shrink <= 0) return;
    figure.update((current) => Math.max(0, current - shrink));
  }, throwSurface));

  const presence: PipPresenceScope = {
    personaId: () => personaRecord()?.personaId ?? (persona() ? "default" : undefined),
    daemonId: () => c().daemonId(),
    isPersona: persona,
    personaName: () => personaRecord()?.title ?? c().title(),
    status: () => c().liveStatus(),
    avatar: () => c().personaAvatar(),
    coat: () => c().personaCoat(),
    mood: () => c().mood(),
    active: () => c().liveStatus().active,
    leaving: () => false,
    hasRows: () => c().rows().length > 0,
    interactive: () => false,
    throwSurface,
    // A split pane dispatches at once: it never holds a burst.
    burstPending: () => false,
  };

  const streamForm = () => {
    const dialog = c().pendingDialog();
    return persona() && dialog?.method === "form" ? dialog : undefined;
  };

  // A question arriving at a followed tail is part of the conversation: glide it into view,
  // but never pull a reader who stepped away in history.
  let streamFormSeen = "";
  effect(() => {
    const id = streamForm()?.id ?? "";
    if (id === streamFormSeen) return;
    streamFormSeen = id;
    if (!id) return;
    untracked(() => {
      if (!bottomFollowing() || isDragging) return;
      inputAt = 0;
      lastUpwardInputAt = 0;
      if (reduceMotion()) scheduleEndSettle(2);
      else glideEndIntoPlace();
    });
  });

  // Both coding and persona split panes use the exact same display projection
  // and turn/activity folding pipeline as the primary chat, isolated behind this
  // pane's own FoldController and TranscriptScopeContext so folds never leak
  // across panes.
  splitFolds.onFoldToggle(() => disengageFollow(false));
  splitFolds.onFoldSettled(() => measureEnd());
  cleanup(() => {
    splitFolds.onFoldToggle(() => {});
    splitFolds.onFoldSettled(() => {});
    if (!untracked(isSplitOpen)) resetSplitFolds();
  });

  let findMatchOfRef: (rowId: string) => "none" | "match" | "current" = () => "none";
  const splitScope: TranscriptPaneScope = {
    folds: splitFolds,
    isPersona: persona,
    cwd: () => c().cwd(),
    mood: () => c().mood(),
    rows: () => c().rows(),
    horizonPromptId: () => activePromptId(),
    reportHorizon: reportSplitHorizon,
    codingUserBubbleCaps: SPLIT_USER_BUBBLE_CAPS,
    allowPrimaryActions: false,
    findMatchOf: (rowId) => findMatchOfRef(rowId),
  };

  const trackProcessRows = processTurnTracker();
  const makeDisplay = () => ({
    projector: new DisplayProjector(),
    processOf: new Map<string, string>(),
    stable: stableDisplayRows(),
    expand: chatRowsExpansion(),
  });
  let displayBucket = -1;
  let display = makeDisplay();

  const listRows = computed<ChatRow[]>(() => {
    const bucket = props.proseBucket();
    const chatKey = c().key;
    const foldKey = untracked(() => syncSplitFoldOwner(chatKey));
    if (bucket !== displayBucket) {
      displayBucket = bucket;
      display = makeDisplay();
    }
    splitFolds.trackFoldState();
    const projected = display.projector.project(
      c().rows(),
      isSplitActive(),
      {
        chosen: splitFolds.chosen,
        said: splitFolds.said,
        byDefault: splitFolds.byDefault,
        keepMounted: splitFolds.isTurnClosing,
      },
      display.processOf,
      {
        cwd: c().cwd(),
        home: backend().home(),
        persona: persona(),
        lang: activeLanguage(),
      },
      { foldsToken: splitFolds.foldProjectionToken(), reuseArrays: true },
    );
    const stabilized = display.stable(projected);
    const lastRowId = projected.at(-1)?.id;
    const visibleRows = display.expand(stabilized, lastRowId, persona(), undefined, bucket);
    splitFolds.setProcessTurns(trackProcessRows(visibleRows, display.processOf, foldKey));
    return visibleRows;
  });

  const find = createFindController<ChatFindMatch>({
    target: "split-chat",
    search: (query) =>
      findInChatRows(listRows(), query, {
        lang: activeLanguage(),
        isExpanded: (id) => splitFolds.isOpen(id, false),
      }),
    onJump: (match) => {
      disengageFollow(false);
      inputAt = Date.now();
      list?.scrollToIndex({ index: match.index, viewPosition: 0.5, animated: !untracked(reduceMotion) });
    },
    onRestoreFocus: () => c().requestFocus(),
  });
  findMatchOfRef = find.matchOf;

  let prevSplitFindKey = untracked(() => c().key);
  effect(() => {
    const key = c().key;
    const splitOpen = isSplitOpen();
    untracked(() => {
      if (!splitOpen || key !== prevSplitFindKey) {
        prevSplitFindKey = key;
        if (find.open()) find.close(false);
      }
    });
  });
  const hasRunningTurn = computed(() => {
    const rows = listRows();
    for (let at = rows.length - 1; at >= 0; at--) {
      if (rows[at].kind === "turn") return Boolean((rows[at] as Extract<ChatRow, { kind: "turn" }>).running);
    }
    return false;
  });
  const codingFooterActive = () => (isSplitActive() && (!hasRunningTurn() || activityText() !== "")) || c().mood() === "happy";
  const activityMaxHeight = computed(() => {
    const h = settledViewHeight();
    if (h <= 0) return 180;
    return Math.min(320, Math.max(140, (h - topBarHeight() - foot().end) / 2));
  });
  const hasRows = () => listRows().length > 0;
  const showChannelBubble = () => hasChannelSetupBubble(splitChannelPersona(), listRows().length);
  const showTranscript = () => hasRows() || showChannelBubble();
  const loadingExisting = () => !showTranscript() && c().loading() && !c().error();
  const readingChrome = () => showTranscript() || loadingExisting();
  const onChannelFooterGrow = () => {
    queueMicrotask(() => {
      if (!untracked(bottomFollowing) || isDragging) return;
      inputAt = 0;
      lastUpwardInputAt = 0;
      if (reduceMotion()) scheduleEndSettle(2);
      else glideEndIntoPlace();
    });
  };
  const smsSlotOf = (rowId: string) => {
    const rows = listRows();
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i];
      if (row.kind === "user" && row.id === rowId && "sms" in row) return row.sms;
    }
    return undefined;
  };

  effect(() => {
    const ctrl = c();
    cleanup(registerPaneFocus("split", () => ctrl.requestFocus()));
  });

  const composerStore: ComposerStore = {
    isActive: () => isSplitOpen() && !isStageView(),
    isFocused: () => isSplitOpen() && !isStageView() && focusedPane() === "split",
    onFocusPane: () => focusPane("split"),
    draft: () => c().draft(),
    setDraft: (v) => c().setDraft(v),
    attachments: () => c().attachments(),
    addAttachment: (att) => c().addAttachment(att),
    removeAttachment: (idx) => c().removeAttachment(idx),
    files: () => c().files(),
    attachLocalPath: (p) => c().attachLocalPath(p),
    removeFileAttachment: (p) => c().removeFileAttachment(p),
    pickFile: () => c().pickFile(),
    docs: () => c().docs(),
    attachDocPath: (p) => c().attachDocPath(p),
    detachDoc: (p) => c().detachDoc(p),
    focusTick: () => c().focusTick(),
    requestFocus: () => c().requestFocus(),
    ready: () => !c().error(),
    canSend: () => !c().error(),
    failed: () => Boolean(c().error()),
    notInstalled: () => {
      const err = c().error();
      return Boolean(err) && isAgentNotInstalledFailure(c().agent(), err, hasProbedAgents());
    },
    hasModel: () => Boolean(c().currentModel() || c().availableModels().length > 0),
    visionSupported: () => Boolean(c().currentModel()?.input?.includes("image")),
    running: () => c().running(),
    working: () => c().running() || c().stopping(),
    stopping: () => c().stopping(),
    agentId: () => c().agentId(),
    agentName: () => c().agentName(),
    personaName: () => (persona() ? c().personaName() : undefined),
    slashCommands: () => c().slashCommands(),
    pendingDialog: () => c().pendingDialog(),
    answerDialog: (id, answer) => c().answerDialog(id, answer),
    formInStream: persona,
    contextUsage: () => ({ stats: c().sessionStats(), hasRows: c().rows().length > 0 }),
    send: async (mode) => {
      inputAt = 0;
      lastUpwardInputAt = 0;
      releasedAt = 0;
      isDragging = false;
      wheelDirection = 0;
      if (!persona()) {
        if (untracked(scrollMode) !== "horizon") scrollMode.set("tail");
        scheduleEndSettle(2);
      }
      await c().send(mode);
    },
    stop: () => c().stop(),
    engineAdapter: () => engineAdapter,
    engineTriggerTestID: "split-composer-engine",
    engineTestIDPrefix: "split-composer-run",
    renderPermissionPicker: (dismissMenus) => <SplitPermissionPicker chat={c()} onOpen={dismissMenus} />,
    renderExtensionPrompt: () => (
      <If when={c().pendingDialog()?.method !== "form" ? c().pendingDialog() : undefined}>
        {(dialog) => <SplitDialogPrompt dialog={dialog()} onAnswer={(id, ans) => c().answerDialog(id, ans)} />}
      </If>
    ),
    inputTestID: "split-composer-input",
    inputLabel: tr("Split message", "分屏消息"),
    sendTestID: "split-send",
    stopTestID: "split-stop",
    autoFocus: false,
    throwSurface,
  };

  return (
    <View
      class="relative min-h-0 flex-1"
      onLayout={(e) => {
        viewHeight.set(Math.round(e.bounds.size.height));
        setThrowPaneSize(e.bounds.size.width, e.bounds.size.height, throwSurface, 20);
      }}
      onFileDrop={(e) => {
        for (const uri of e.uris) {
          const path = decodeURIComponent(uri.replace(/^file:\/\//, ""));
          if (path) void c().attachLocalPath(path);
        }
      }}
    >
      <If
        when={showTranscript()}
        else={
          <If
            when={loadingExisting()}
            else={
              <View class="flex-1 items-center justify-center gap-4 px-6 pb-8">
                <If when={persona()} else={<Pip size={64} mood={c().mood()} listening={splitListening()} />}>
                  <View testID="split-persona-welcome-avatar" class="relative size-16 items-center justify-center rounded-full border-[0.5px] border-hairline bg-card">
                    <PersonaAvatar avatar={() => c().personaAvatar()} coat={() => c().personaCoat()} size={c().personaAvatar() ? 64 : 48} mood={c().mood()} still={false} listening={splitListening()} />
                  </View>
                </If>
                <View class="items-center gap-1">
                  <Text class={`text-center ${uiType("lg")} font-semibold tracking-tight text-foreground`}>
                    {persona()
                      ? tf("Hey, I'm {personaDisplayName}.", "嗨，我是 {personaDisplayName}", { personaDisplayName: c().personaName() })
                      : tr("Split chat", "分屏对话")}
                  </Text>
                  <If when={!persona() || Boolean(c().personaDescription()?.trim())}>
                    <Text class={`text-center ${uiType("xs")} text-subtle`}>
                      {persona() ? c().personaDescription() : `${c().agentName()} · ${placeLabel(c().cwd())}`}
                    </Text>
                  </If>
                </View>
                <If when={c().error()}>
                  {(err) => {
                    const missing = () => isAgentNotInstalledFailure(c().agent(), err(), hasProbedAgents());
                    const primaryAlt = () => (missing() ? rankAvailableAgents(availableAgents(), c().agent().id)[0] : undefined);
                    return (
                      <View class="items-center gap-2.5">
                        <If when={missing() && c().agent().id === "pi"}>
                          <Text class={`max-w-72 text-center ${uiType("xs")} leading-relaxed text-muted-foreground`}>
                            {tr(
                              "pipi doesn't require Pi — you can run any coding agent installed on this device.",
                              "pipi 不依赖 Pi——你可以直接使用本机已安装的任意编码智能体。",
                            )}
                          </Text>
                        </If>
                        <Text class={`max-w-72 text-center ${uiType("xs")} text-destructive`}>{err()}</Text>
                        <If when={primaryAlt()}>
                          {(alt) => (
                            <Button
                              size="sm"
                              variant="primary"
                              label={tf("Start with {name}", "改用 {name} 启动", { name: alt().name })}
                              onPress={() => void c().chooseAgent(alt().id)}
                            />
                          )}
                        </If>
                      </View>
                    );
                  }}
                </If>
              </View>
            }
          >
            <View class="flex-1 items-center justify-center gap-4 px-6 pb-8">
              <Presence show={waitVisible()} scaleFrom={0.96} duration={DURATION.base}>
                <View class="items-center gap-3">
                  <Pip size={56} mood="sleep" />
                  <Text class={`text-center ${uiType("sm")} text-muted-foreground`}>
                    {tr("Loading session…", "正在加载会话…")}
                  </Text>
                </View>
              </Presence>
            </View>
          </If>
        }
      >
        <MediaStreamContext.Provider
          value={{
            images: () =>
              collectTranscriptImages(untracked(() => c().rows()), {
                cwd: untracked(() => c().cwd()),
                home: backend().home(),
                isMissingPath: isKnownMissingPath,
              }),
            isolateGroups: () => persona(),
          }}
        >
          <TranscriptScopeContext.Provider value={splitScope}>
            <View class="min-h-0 flex-1" style={{ maskImage: transcriptMaskImage() }}>
              <Each of={[c().key]} key={(k) => k}>
                {() => (
                  <List
                    ref={(node) => {
                      list = node;
                    }}
                    each={listRows()}
                    scrollValue={scrollFeed}
                    initialScrollAtEnd
                    estimatedItemSize={44}
                    keyExtractor={(row) => row.id}
                    onScroll={onScroll}
                    scrollEventThrottle={16}
                    onScrollDragStart={onDragStart}
                    onScrollDragEnd={onDragEnd}
                    onMomentumStart={() => {
                      inputAt = Date.now();
                    }}
                    onWheel={onWheel}
                    maintainVisibleContentPosition={bottomFollowing() && !followSuppressed() ? { autoscrollToBottomThreshold: FOLLOW_THRESHOLD, animated: !reduceMotion() && !resizeBurstActive() } : undefined}
                    accessibilityLabel={tr("Split conversation", "分屏对话内容")}
                    class="min-h-0 flex-1"
                    contentStyle={{
                      paddingHorizontal: 20,
                      paddingTop: topVeilHeight(persona()),
                      paddingBottom: foot().end,
                    }}
                    footer={
                      <View class="w-full">
                        <If when={splitChannelPersona()}>
                          {(cp) => (
                            <ChannelSetupBubble
                              persona={cp}
                              presence={presence}
                              active={() => isSplitOpen()}
                              rowCount={() => listRows().length}
                              availableWidth={personaPanelWidth}
                              onHeightChange={onChannelFooterGrow}
                            />
                          )}
                        </If>
                        <If when={streamForm()}>
                          {(dialog) => <PersonaQuestionBubble request={dialog()} onAnswer={(id, ans) => c().answerDialog(id, ans)} presence={presence} shortcuts={!isStageView() && focusedPane() === "split"} />}
                        </If>
                        {persona() ? (
                          <PipWorkingFooter
                            presence={presence}
                            suppressed={() => streamForm() !== undefined}
                            anchor={(node) => {
                              ending = node;
                            }}
                            onSpaceOpenChange={() => {
                              queueMicrotask(() => {
                                if (bottomFollowing() && !isDragging) glideEndIntoPlace();
                              });
                            }}
                          />
                        ) : (
                          <View
                            ref={(node: ViewRef) => {
                              ending = node;
                            }}
                            class={`h-9 ${chatStage(false)} justify-center`}
                          >
                            <Presence show={codingFooterActive()} scaleFrom={0.96} duration={150}>
                              <View class="flex-row items-center gap-2 pt-1">
                                <Pip size={20} mood={c().mood()} />
                                <If when={activityText()}>
                                  <RollingText text={activityText} class={`${uiType("xs")} text-muted-foreground`} />
                                </If>
                              </View>
                            </Presence>
                          </View>
                        )}
                      </View>
                    }
                  >
                    {(row) => (
                      <TranscriptRow
                        row={row()}
                        activityMaxHeight={activityMaxHeight()}
                        surfaceKey={props.proseBucket()}
                        presence={persona() ? presence : undefined}
                      />
                    )}
                  </List>
                )}
              </Each>
            </View>
          </TranscriptScopeContext.Provider>
        </MediaStreamContext.Provider>
      </If>

      <ScrollToBottomPill
        visible={showTranscript() && !bottomFollowing() && distanceFromEnd() > FOLLOW_THRESHOLD}
        bottom={scrollPillBottom(foot().end)}
        waiting={Boolean(c().pendingDialog()) || daemonStatusOf(c().daemonId()) === "blocked"}
        streaming={c().running()}
        newCount={newMessageCount()}
        onPress={() => {
          jumpToLatest();
        }}
      />

      <HeaderBand show={readingChrome()} height={topVeilHeight(persona())} />
      <TopChrome
        pane="split"
        mode={() => (persona() ? "persona" : "coding")}
        personaReading={() => persona() && readingChrome()}
        extraHover={personaHeaderHovered}
        headerBandVisible={readingChrome}
        splitMeta={(): SplitChromeMeta => {
          const live = daemonSessionOfId(c().daemonId());
          return {
            title: c().title(),
            cwd: c().cwd(),
            agentId: c().agentId(),
            branch: live?.worktree?.branch,
            session: live,
            liveRef: {
              file: c().sessionFile(),
              daemonId: c().daemonId(),
              cwd: c().cwd(),
              agentId: c().agentId(),
              draft: c().draft(),
              hasStarted: c().rows().length > 0 || c().running(),
              isPersona: c().isPersona(),
            },
          };
        }}
      />

      <If when={persona() && readingChrome()}>
        <PersonaHeader
          reading
          persona={() => personaRecord() ?? (persona() ? ({ id: c().daemonId() ?? "", title: c().personaName(), persona: true, personaId: c().personaId(), cwd: c().cwd(), avatar: c().personaAvatar(), coat: c().personaCoat(), description: c().personaDescription() }) : undefined)}
          working={() => c().running() || c().stopping() || c().mood() !== "idle"}
          listening={() => focusedPane() === "split"}
          focused={() => focusedPane() === "split"}
          onHoverChange={(on) => personaHeaderHovered.set(on)}
          engineAdapter={engineAdapter}
          engineTestIDPrefix="split-persona-run"
          availableWidth={personaPanelWidth}
          onOpenDetails={(id) => openPersonaInspector(id, "split")}
        />
      </If>
      <FindBar
        open={find.open}
        focusTick={find.focusTick}
        top={() => findBarTop(persona())}
        query={find.query}
        hasSettledQuery={find.hasSettledQuery}
        activeIndex={find.activeIndex}
        total={find.total}
        onQueryChange={find.setQuery}
        onNext={find.stepNext}
        onPrev={find.stepPrev}
        onClose={() => find.close(true)}
      />

      {/* Unified Composer — exact same component & capabilities as the primary pane, docked over the transcript's measured foot. */}
      <View
        class="pointer-events-none absolute inset-x-0 bottom-0 z-20"
        onLayout={(e) => figure.set(Math.round(e.bounds.size.height))}
      >
        <Composer store={composerStore} edgePadding="px-5" />
      </View>
      <If when={persona()}>
        <PipThrowLayer surface={throwSurface} smsSlotOf={smsSlotOf} />
      </If>
      <RightInspector
        open={() => personaInspector().open && personaInspector().targetPane === "split"}
        onClose={closePersonaInspector}
        paneWidth={personaPanelWidth}
        forceOverlay
        overlayOnly
        allowOverlay={() => !isStageView()}
        escapeBlocked={isAgentInspectorEditing}
        accessibilityLabel={tr("Super Agent Details", "Super Agent 详情")}
        onRestoreFocus={() => {
          if (!isSplitOpen() || isStageView() || isPaletteOpen() || isCompareOpen() || createSheetOpen() || pendingDialog()) return;
          focusPaneSurface("split");
        }}
        overlayTestID="persona-inspector-overlay"
        backdropTestID="persona-inspector-backdrop"
        mobileTitle={() => tr("Super Agent Details", "Super Agent 详情")}
        inspector={() => (
          <AgentSettingsTab
            personaId={() => personaInspector().personaId}
            active={() => personaInspector().open && personaInspector().targetPane === "split" && !isStageView()}
            engineAdapter={engineAdapter}
            onClose={closePersonaInspector}
            onOpenPersonaRules={() => {
              const id = personaInspector().personaId;
              closePersonaInspector();
              openAgentSpace(id, "persona");
            }}
            onDeleted={closePersonaInspector}
          />
        )}
      />
    </View>
  );
}

// ── Split pane shell ────────────────────────────────────────────────────────

/**
 * The secondary split pane mounted beside the primary workspace (`left` or
 * `right`). Supports live concurrent chat sessions and Markdown documents.
 */
export function SplitPane() {
  const controller = signal<SplitChatController | undefined>(undefined);
  const proseBucket = signal<number | undefined>(undefined);
  let lastKey = "";
  let lastProseBucket: number | undefined;

  const releaseLastProse = () => {
    if (lastProseBucket !== undefined) evictProseConversation(lastProseBucket);
    lastProseBucket = undefined;
  };

  effect(() => {
    const target = splitTarget();
    untracked(() => {
      if (!target || target.kind !== "chat") {
        if (personaInspector().open && personaInspector().targetPane === "split") closePersonaInspector();
        controller()?.dispose();
        controller.set(undefined);
        activeSplitController.set(undefined);
        proseBucket.set(undefined);
        releaseLastProse();
        releaseSplitThrowSurface(SPLIT_PANE_THROW_KEY);
        lastKey = "";
        setSplitLiveSession(undefined);
        return;
      }
      const nextKey = target.file || target.ref;
      if (nextKey === lastKey && controller()) return;
      if (personaInspector().open && personaInspector().targetPane === "split") closePersonaInspector();
      controller()?.dispose();
      releaseLastProse();
      lastKey = nextKey;
      lastProseBucket = allocateProseConversation();
      proseBucket.set(lastProseBucket);
      const next = createSplitChatController(target, { throwSurface: splitThrowSurfaceFor(SPLIT_PANE_THROW_KEY) });
      controller.set(next);
      activeSplitController.set(next);
      setSplitLiveSession({
        key: nextKey,
        file: next.sessionFile,
        daemonId: next.daemonId,
        cwd: next.cwd,
        agentId: next.agentId,
        title: next.title,
        isPersona: next.isPersona,
        draft: next.draft,
        hasStarted: () => next.rows().length > 0 || next.running(),
      });
    });
  });

  cleanup(() => {
    controller()?.dispose();
    controller.set(undefined);
    activeSplitController.set(undefined);
    proseBucket.set(undefined);
    releaseLastProse();
    releaseSplitThrowSurface(SPLIT_PANE_THROW_KEY);
    setSplitLiveSession(undefined);
  });

  const widthPercent = (): `${number}%` => `${Number((splitRatio() * 100).toFixed(2))}%`;

  return (
    <If when={splitTarget()}>
      {(target) => {
        const chatReady = () => Boolean(controller() && proseBucket() !== undefined);
        return (
          <View
            testID="split-pane"
            accessibilityLabel={
              splitSide() === "left" ? tr("Left split pane", "左侧分屏") : tr("Right split pane", "右侧分屏")
            }
            class={`relative min-w-0 shrink-0 ${wallpaper() && WALLPAPER_FROST ? "bg-background/88" : "bg-background"}`}
            style={{
              width: widthPercent(),
              minWidth: SPLIT_PANE_MIN_WIDTH,
            }}
            onPressDown={() => focusPane("split")}
          >
            {/* Pane body: document editor or live chat */}
            <View class="relative min-h-0 flex-1">
              {target().kind === "doc" ? (
                <LayerActive.Provider value={() => !isStageView()}>
                  <DocEditor path={(target() as Extract<SplitTarget, { kind: "doc" }>).path} pane="split" />
                </LayerActive.Provider>
              ) : target().kind === "group" ? (
                <GroupChat groupId={(target() as Extract<SplitTarget, { kind: "group" }>).groupId} pane="split" />
              ) : (
                <If when={chatReady()}>
                  <SplitChatView chat={() => controller()!} proseBucket={() => proseBucket()!} />
                </If>
              )}
            </View>
          </View>
        );
      }}
    </If>
  );
}
