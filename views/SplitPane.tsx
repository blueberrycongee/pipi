import { batch, cleanup, computed, createAnimatedValue, effect, List, platform, reduceMotion, Scroll, signal, Text, untracked, View, windowSize, type ListRef, type ScrollEvent, type ScrollRef, type ViewRef, type WheelEvent } from "nsh";
import { Button as BaseButton, Command, type CommandItem, Input, Popover } from "nsh/base";
import { runtimeModeRank } from "../agents/catalog";
import type { RuntimeMode } from "../agents/types";
import { clip } from "../lib/format";
import { activeLanguage, formatAgentMeta, runtimeModeIcon, runtimeModeText, thinkingText, tr, tf } from "../lib/i18n";
import { CHAT_STAGE, SPLIT_USER_BUBBLE_CAPS, topBarHeight, topVeilHeight } from "../lib/layout";
import { collectTranscriptImages } from "../lib/media";
import { glassDuringResize, setSplitSashResizing } from "../lib/resize";
import { structuralRowMaterializer } from "../lib/structural-rows";
import { transcriptMask } from "../lib/scroll-mask";
import { Pip } from "../mascot/Pip";
import type { ExtensionUiDialog, Model, ThinkingLevel } from "../pi/protocol";
import { providerName } from "../pi/providers";
import { dedupeModelLabel } from "./ModelPicker";
import type { Row, ToolRow } from "../pi/transcript";
import { describeToolCall, DisplayProjector, displayRowsChangeIndex, elapsedSeconds, reasoningPreview, stableDisplayRows, type DisplayRow } from "../pi/turns";
import {
  availableAgents,
  currentRuntimeCeiling,
  currentView,
  daemonSessionOfId,
  hasProbedAgents,
  isAgentNotInstalledFailure,
  placeLabel,
  rankAvailableAgents,
  showAgentSettings,
  wallpaper,
} from "../store/app";
import { backend } from "../store/backend";
import {
  focusedPane,
  focusPane,
  isSplitOpen,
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
import { Button, Chip, IconButton } from "../ui/Button";
import { Icon } from "../ui/Icon";
import {
  DURATION,
  EASING,
  keepLast,
  PATIENCE_MS,
  popupHiddenStyle,
  popupLeavingStyle,
  popupStyle,
  Presence,
} from "../ui/motion";
import { RollingText } from "../ui/RollingText";
import { FOCUS_RING, GLASS_REGULAR, POPUP, PRESS, WALLPAPER_FROST } from "../ui/styles";
import { tip } from "../ui/Tip";
import { codeType, readingType, uiHeight, uiRowHeight, uiType } from "../ui/typography";
import { FOLLOW_THRESHOLD, footOf, HORIZON_GAP, INPUT_WINDOW_MS, RELEASE_SETTLE_MS, ScrollToBottomPill, type ScrollMode, UPWARD_GUARD_MS } from "./chat-scroll";
import { Composer, type ComposerStore } from "./Composer";
import { DocEditor } from "./DocEditor";
import { GroupChat } from "./GroupChat";
import { isKnownMissingPath, MediaStreamContext } from "./Media";
import { allocateProseConversation, evictProseConversation, pipBubbleRows, ProseBlock, proseRows, type ProseRow } from "./Prose";
import { TranscriptRow, type ChatRow } from "./Rows";
import { PersonaHeader } from "./PersonaHeader";
import { PersonaQuestionBubble } from "./PersonaQuestion";
import { PersonaAvatar } from "./PersonaAvatar";
import { personaAdapterRunSummary, PersonaRunPanel, type PersonaEngineAdapter } from "./PersonaEnginePanel";
import { PipWorkingFooter, type PipPresenceScope } from "./PipPresence";
import { PipThrowLayer } from "./PipThrowLayer";
import { HEADER_BAND, HeaderBand } from "./Wallpaper";
import { TopChrome, type SplitChromeMeta } from "./TopChrome";
import {
  createSmsThrowSurface,
  noteThrowFootEnd,
  noteThrowScrollMetrics,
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

const RUNTIME_MODES: readonly RuntimeMode[] = ["approval-required", "auto-accept-edits", "full-access"];
const modelKey = (model: { provider: string; id: string }) => `${model.provider}/${model.id}`;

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

// ── Split chat transcript & pickers ─────────────────────────────────────────

function SplitToolRow(props: { row: ToolRow }) {
  const open = signal(false);
  const info = () => describeToolCall({ ...props.row, name: props.row.name ?? "" }, activeLanguage());
  const hasOutput = () => Boolean(props.row.output?.trim());

  return (
    <View class="w-full py-0.5">
      <BaseButton
        disabled={!hasOutput()}
        onPress={() => open.update((v) => !v)}
        class={`w-full flex-row items-center gap-1.5 rounded-md corner-squircle px-1.5 py-1 text-left ${
          hasOutput() ? `${PRESS} hover:bg-accent` : ""
        }`}
      >
        <Icon
          name={props.row.status === "running" ? "clock" : props.row.status === "error" ? "alert" : info().icon}
          size={13}
          tone={props.row.status === "running" ? "brand" : props.row.status === "error" ? "destructive" : "subtle"}
          class="shrink-0"
        />
        <Text class={`shrink-0 ${uiType("sm")} font-medium text-foreground`}>{info().verb}</Text>
        <If when={info().target}>
          <Text class={`min-w-0 flex-1 truncate font-mono ${uiType("xs")} text-muted-foreground`}>
            {info().target}
          </Text>
        </If>
        <If when={hasOutput()}>
          <Icon name={open() ? "chevronDown" : "chevronRight"} size={12} tone="subtle" class="shrink-0" />
        </If>
      </BaseButton>
      <If when={open() && hasOutput()}>
        <View class="mt-1 rounded-lg corner-squircle border-[0.5px] border-border bg-sunken px-3 py-2">
          <Text class={`select-text font-mono ${codeType()} leading-relaxed text-muted-foreground`}>
            {clip(props.row.output ?? "", 24, 3000).text}
          </Text>
        </View>
      </If>
    </View>
  );
}

function SplitThinkingRow(props: { text: string; streaming: boolean; durationMs?: number }) {
  const open = signal(false);
  const secs = () => (props.durationMs ? elapsedSeconds(props.durationMs) : 0);
  const label = () => {
    if (props.streaming) return tr("Thinking…", "正在思考…");
    const s = secs();
    return s > 0 ? tf("Thought for {s}s", "思考了 {s} 秒", {"s": s}) : tr("Thought", "已思考");
  };
  const preview = () => reasoningPreview(props.text);

  return (
    <View class="w-full py-0.5">
      <BaseButton
        onPress={() => open.update((v) => !v)}
        class={`w-full flex-row items-center gap-1.5 rounded-md corner-squircle px-1.5 py-1 text-left ${PRESS} hover:bg-accent`}
      >
        <Icon name="thinking" size={13} tone="subtle" class="shrink-0" />
        <Text class={`shrink-0 ${uiType("sm")} text-muted-foreground`}>{label()}</Text>
        <If when={!open() && preview()}>
          <Text class={`min-w-0 flex-1 truncate ${uiType("xs")} text-subtle`}>{preview()}</Text>
        </If>
        <Icon name={open() ? "chevronDown" : "chevronRight"} size={12} tone="subtle" class="shrink-0" />
      </BaseButton>
      <If when={open()}>
        <View class="mt-1 border-l-2 border-border pl-3">
          <Text class={`select-text ${readingType("sm")} leading-relaxed text-muted-foreground`}>
            {props.text}
          </Text>
        </View>
      </If>
    </View>
  );
}

type SplitListRow = Row | ProseRow | ChatRow;

function SplitUserRow(props: { row: Extract<Row, { kind: "user" }>; anchor?: () => string | undefined; onAnchor?: (node: ViewRef | undefined) => void }) {
  const hostNode = signal<ViewRef | undefined>(undefined);
  effect(() => {
    const target = props.anchor?.();
    const node = hostNode();
    if (target !== props.row.id || !node) return;
    untracked(() => props.onAnchor?.(node));
    cleanup(() => props.onAnchor?.(undefined));
  });
  if (!props.row.text.trim()) return null;
  return (
    <View ref={(node: ViewRef) => hostNode.set(node)} class="w-full items-end pt-3 pb-1.5">
      <View class={SPLIT_USER_BUBBLE_CAPS[0]}>
        <View class={`${SPLIT_USER_BUBBLE_CAPS[1]} rounded-2xl corner-squircle bg-secondary px-3.5 py-2`}>
          <Text class={`select-text ${readingType()} leading-relaxed text-secondary-foreground`}>
            {props.row.text}
          </Text>
        </View>
      </View>
    </View>
  );
}

function SplitNoticeRow(props: { row: Extract<Row, { kind: "notice" }> }) {
  const isErr = props.row.tone === "error";
  return (
    <View
      class={`my-1.5 flex-row items-start gap-2 rounded-xl corner-squircle border px-3 py-2 ${
        isErr ? "border-destructive/30 bg-destructive/8" : "border-border bg-card"
      }`}
    >
      <Icon name={isErr ? "alert" : "info"} size={14} tone={isErr ? "destructive" : "subtle"} class="mt-0.5 shrink-0" />
      <View class="min-w-0 flex-1 gap-0.5">
        <Text class={`${uiType("sm")} font-medium ${isErr ? "text-destructive" : "text-foreground"}`}>{props.row.title}</Text>
        <If when={props.row.text}>
          <Text class={`select-text ${uiType("xs")} text-muted-foreground`}>
            {props.row.text}
          </Text>
        </If>
      </View>
    </View>
  );
}

function SplitRowItem(props: { row: SplitListRow; proseBucket: number; anchor?: () => string | undefined; onAnchor?: (node: ViewRef | undefined) => void }) {
  const of = <K extends SplitListRow["kind"]>(kind: K) => (props.row.kind === kind ? (props.row as Extract<SplitListRow, { kind: K }>) : undefined);
  return (
    <View class="w-full">
      <If when={of("user")}>{(row) => <SplitUserRow row={row()} anchor={props.anchor} onAnchor={props.onAnchor} />}</If>
      <If when={of("prose")}>
        {(row) => (
          <View class="w-full py-1">
            <ProseBlock row={row()} />
          </View>
        )}
      </If>
      <If when={of("text")}>
        {(row) => (
          <View class="w-full gap-1.5 py-1">
            <Each of={proseRows({ id: row().id, text: row().text, streaming: row().streaming }, props.proseBucket)} key={(b) => b.id}>
              {(b) => <ProseBlock row={b()} />}
            </Each>
          </View>
        )}
      </If>
      <If when={of("thinking")}>{(row) => <SplitThinkingRow text={row().text} streaming={row().streaming} durationMs={row().durationMs} />}</If>
      <If when={of("tool")}>{(row) => <SplitToolRow row={row()} />}</If>
      <If when={of("notice")}>{(row) => <SplitNoticeRow row={row()} />}</If>
    </View>
  );
}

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
            placeholder={(d as Extract<ExtensionUiDialog, { method: "input" }>).placeholder ?? ""}
            class={`flex-1 rounded-lg corner-squircle border border-input bg-background px-2.5 py-1.5 ${uiType("sm")} text-foreground`}
          />
          <Button size="sm" variant="primary" label={tr("Submit", "提交")} onPress={() => props.onAnswer(d.id, { value: inputVal() })} />
        </View>
      </If>
    </View>
  );
}

// ── Split chat pickers (Agent, Model, Thinking, Permission) ─────────────────

function SplitAgentPicker(props: { chat: SplitChatController; onOpen?: () => void }) {
  const open = signal(false);
  const current = () => props.chat.agent();
  const list = () => availableAgents().filter((a) => a.available);

  return (
    <Popover
      open={open()}
      onOpenChange={(e) => {
        if (e.open) props.onOpen?.();
        open.set(e.open);
      }}
      placement="top"
      align="start"
      offset={8}
      margin={12}
      popupClass={`w-56 p-1 ${POPUP}`}
      popupStyle={popupStyle("top", "start")}
      popupStartingStyle={popupHiddenStyle("top", "start")}
      popupEndingStyle={popupLeavingStyle("top", "start")}
      trigger={
        <BaseButton
          accessibilityLabel={tr("Switch split agent", "切换分屏智能体")}
          class={`${uiHeight(24)} max-w-28 shrink-0 overflow-hidden flex-row items-center gap-1.5 rounded-md corner-squircle px-1.5 hover:bg-accent ${PRESS} ${FOCUS_RING}`}
        >
          <View class="shrink-0">
            <AgentLogo id={current().id} size={13} tone="foreground" />
          </View>
          <Text class={`min-w-0 shrink truncate ${uiType("xs")} font-medium text-foreground`}>{current().name}</Text>
        </BaseButton>
      }
    >
      <Scroll class="max-h-60">
        <Each of={list()} key={(a) => a.id}>
          {(a) => {
            const active = () => a().id === props.chat.agentId();
            return (
              <BaseButton
                onPress={() => {
                  open.set(false);
                  void props.chat.chooseAgent(a().id);
                }}
                class={`${uiRowHeight(28)} w-full flex-row items-center gap-2 rounded-md corner-squircle px-2 hover:bg-accent ${PRESS}`}
              >
                <AgentLogo id={a().id} size={14} tone="foreground" />
                <Text class={`min-w-0 flex-1 truncate ${uiType("sm")} ${active() ? "font-medium text-foreground" : "text-muted-foreground"}`}>
                  {a().name}
                </Text>
                <If when={active()}>
                  <Icon name="check" size={13} tone="brand-text" />
                </If>
              </BaseButton>
            );
          }}
        </Each>
      </Scroll>
    </Popover>
  );
}

function SplitModelPicker(props: { chat: SplitChatController; onOpen?: () => void }) {
  const open = signal(false);
  const query = signal("");
  const current = () => props.chat.currentModel();
  const currentKey = () => (current() ? modelKey(current()!) : "");
  const models = () => props.chat.availableModels();
  const byKey = computed(() => new Map<string, Model>(models().map((m) => [modelKey(m), m])));
  const items = computed<CommandItem[]>(() =>
    models().map((m) => ({
      id: modelKey(m),
      label: m.name || m.id,
      keywords: [m.id, m.provider, providerName(m.provider)],
      group: providerName(m.provider),
      checked: modelKey(m) === currentKey(),
    })),
  );

  return (
    <Popover
      open={open()}
      onOpenChange={(e) => {
        if (e.open) {
          props.onOpen?.();
          query.set("");
        }
        open.set(e.open);
      }}
      placement="top"
      align="start"
      offset={8}
      margin={12}
      popupClass={`w-64 overflow-hidden ${POPUP}`}
      popupStyle={popupStyle("top", "start")}
      popupStartingStyle={popupHiddenStyle("top", "start")}
      popupEndingStyle={popupLeavingStyle("top", "start")}
      trigger={
        <Chip
          label={current() ? dedupeModelLabel(current()!.name || current()!.id, props.chat.agentName()) : tr("Model", "模型")}
          onPress={() => open.update((v) => !v)}
          class="min-w-0 max-w-36 shrink"
        />
      }
    >
      <If
        when={models().length > 0}
        else={
          <View class="items-center gap-2 p-4">
            <Text class={`${uiType("xs")} text-muted-foreground`}>{tr("No models available", "暂无可用模型")}</Text>
            <Button
              size="sm"
              variant="secondary"
              label={tr("Configure", "去配置")}
              onPress={() => {
                open.set(false);
                showAgentSettings(props.chat.agentId());
              }}
            />
          </View>
        }
      >
        <Command
          items={items()}
          query={query()}
          onQueryChange={(event) => query.set(event.query)}
          placeholder={tr("Search models…", "搜索模型…")}
          accessibilityLabel={tr("Split models", "分屏模型")}
          onCancel={() => open.set(false)}
          onSelect={(item) => {
            open.set(false);
            const chosen = byKey().get(item.id);
            if (chosen) void props.chat.chooseModel(chosen);
          }}
          class="max-h-72"
        />
      </If>
    </Popover>
  );
}

function SplitThinkingPicker(props: { chat: SplitChatController; onOpen?: () => void }) {
  const open = signal(false);
  const levels = () => props.chat.thinkingLevels();
  const show = () => Boolean(props.chat.currentModel()?.reasoning) && levels().length > 1;
  const current = () => props.chat.thinkingLevel();

  return (
    <If when={show()}>
      <Popover
        open={open()}
        onOpenChange={(e) => {
          if (e.open) props.onOpen?.();
          open.set(e.open);
        }}
        placement="top"
        align="start"
        offset={8}
        margin={12}
        popupClass={`w-44 p-1 ${POPUP}`}
        popupStyle={popupStyle("top", "start")}
        popupStartingStyle={popupHiddenStyle("top", "start")}
        popupEndingStyle={popupLeavingStyle("top", "start")}
        trigger={
          <Chip
            label={thinkingText(current()).label}
            onPress={() => open.update((v) => !v)}
          />
        }
      >
        <Each of={levels()} key={(l) => l}>
          {(level) => {
            const active = () => level() === current();
            return (
              <BaseButton
                onPress={() => {
                  open.set(false);
                  void props.chat.chooseThinkingLevel(level());
                }}
                class={`${uiRowHeight(28)} w-full flex-row items-center justify-between rounded-md corner-squircle px-2 hover:bg-accent ${PRESS}`}
              >
                <Text class={`${uiType("sm")} ${active() ? "font-medium text-foreground" : "text-muted-foreground"}`}>
                  {thinkingText(level()).label}
                </Text>
                <If when={active()}>
                  <Icon name="check" size={13} tone="brand-text" />
                </If>
              </BaseButton>
            );
          }}
        </Each>
      </Popover>
    </If>
  );
}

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
        <IconButton
          icon={runtimeModeIcon(current())}
          size="sm"
          tone={open() ? "foreground" : "subtle"}
          label={runtimeModeText(current()).label}
          tipPlacement="top"
          tooltip={open() ? false : `${runtimeModeText(current()).label} — ${runtimeModeText(current()).hint}`}
          onPress={() => open.update((v) => !v)}
        />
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

function splitPersonaEngineAdapter(chat: SplitChatController): PersonaEngineAdapter {
  return {
    activeAgentId: () => chat.agentId(),
    personaId: () => chat.personaId() ?? "default",
    models: () => chat.availableModels(),
    currentModel: () => chat.currentModel(),
    thinkingLevels: () => chat.thinkingLevels(),
    currentThinkingLevel: () => chat.thinkingLevel(),
    modelConfigs: () => chat.modelConfigs(),
    chooseModel: (model) => chat.chooseModel(model),
    chooseThinkingLevel: (level) => chat.chooseThinkingLevel(level),
    chooseModelConfig: (configId, value) => chat.chooseModelConfig(configId, value),
    switchEngine: (nextAgentId, explicitChoice) => chat.chooseAgent(nextAgentId, explicitChoice),
  };
}

function SplitPersonaWelcomeEngine(props: { chat: SplitChatController; adapter: PersonaEngineAdapter }) {
  const open = signal(false);
  return (
    <Popover
      open={open()}
      onOpenChange={(e) => open.set(e.open)}
      placement="bottom"
      align="center"
      offset={8}
      margin={12}
      closeOnEscape
      closeOnPressOutside
      popupClass={`overflow-hidden ${POPUP}`}
      popupStyle={popupStyle("bottom", "center")}
      popupStartingStyle={popupHiddenStyle("bottom", "center")}
      popupEndingStyle={popupLeavingStyle("bottom", "center")}
      trigger={
        <BaseButton
          testID="split-persona-welcome-engine"
          accessibilityLabel={tr("Engine, model and thinking settings", "引擎、模型与思考深度")}
          class={`${uiHeight(26)} max-w-100 flex-row items-center gap-1.5 rounded-full pl-2.5 pr-2 ${PRESS} ${FOCUS_RING} ${
            wallpaper() && platform.os === "macos"
              ? `border-[0.5px] border-hairline shadow-field dark:shadow-field-dark ${
                  open()
                    ? "border-hairline-hover bg-popover/58 dark:bg-popover/56"
                    : "bg-popover/46 hover:border-hairline-hover hover:bg-popover/58 dark:bg-popover/44 dark:hover:bg-popover/56"
                }`
              : open()
                ? "bg-accent"
                : "hover:bg-accent active:bg-accent"
          }`}
          style={wallpaper() && platform.os === "macos" ? glassDuringResize(GLASS_REGULAR) : undefined}
        >
          <AgentLogo id={props.chat.agentId()} size={12} tone="subtle" />
          <Text class={`min-w-0 shrink truncate ${uiType("xs")} text-muted-foreground`}>{personaAdapterRunSummary(props.adapter)}</Text>
          <Icon name="chevronDown" size={11} tone="subtle" />
        </BaseButton>
      }
    >
      <PersonaRunPanel
        testIDPrefix="split-persona-run"
        adapter={props.adapter}
        active={() => open()}
        onClose={() => open.set(false)}
      />
    </Popover>
  );
}

// ── Live split chat view ────────────────────────────────────────────────────

function SplitChatView(props: { chat: SplitChatController; proseBucket: number }) {
  const throwSurface = splitThrowSurfaceFor(props.chat.key);
  const scrollFeed = createAnimatedValue(0);
  registerThrowScrollValue(scrollFeed, throwSurface);
  cleanup(() => {
    unregisterThrowScrollValue(scrollFeed, throwSurface);
    resetSmsThrows(throwSurface);
  });
  const engineAdapter = splitPersonaEngineAdapter(props.chat);
  const personaPanelWidth = () =>
    Math.max(SPLIT_PANE_MIN_WIDTH, Math.floor((workspaceBounds()?.width ?? windowSize().width) * splitRatio()) - 2);
  let list: ListRef | undefined;
  let ending: ViewRef | undefined;
  const scrollMode = signal<ScrollMode>("tail");
  const bottomFollowing = computed(() => scrollMode() === "tail" || scrollMode() === "horizon");
  const distanceFromEnd = signal(0);
  const activePromptId = signal<string | undefined>(undefined);
  let stagedPromptSeen = "";
  let horizonNode: ViewRef | undefined;
  let checkingHorizon = false;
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
  const transcriptMaskImage = computed(() =>
    transcriptMask(viewHeight(), topVeilHeight(props.chat.isPersona()), foot().edge, !HEADER_BAND),
  );
  const waitVisible = signal(false);

  effect(() => {
    const waiting = props.chat.loading() && props.chat.rows().length === 0;
    if (!waiting) {
      waitVisible.set(false);
      return;
    }
    const timer = setTimeout(() => waitVisible.set(true), PATIENCE_MS);
    cleanup(() => clearTimeout(timer));
  });

  const activityText = () => {
    const dialog = props.chat.pendingDialog();
    if (dialog) return tr("Waiting for confirmation", "等待确认");
    const act = props.chat.activity();
    switch (act.kind) {
      case "compacting":
        return tr("Compacting context", "正在压缩上下文");
      case "retrying":
        return tf("Retrying ({attempt})", "正在重试（第 {attempt} 次）", {"attempt": act.attempt});
      case "writing":
        return tr("Writing", "正在回复");
      case "tool":
        return tf("Running {name}", "正在执行 {name}", {"name": act.name});
      case "thinking":
        return tr("Thinking", "正在思考");
      default:
        return "";
    }
  };

  const disengageFollow = (upward = false) => {
    endSettleEpoch++;
    endSettlePasses = 0;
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
    if (checkingHorizon || untracked(scrollMode) !== "horizon" || !untracked(props.chat.running)) return;
    if (isDragging || Date.now() - inputAt <= INPUT_WINDOW_MS || Date.now() - lastUpwardInputAt <= UPWARD_GUARD_MS) return;
    const targetList = list;
    const targetNode = horizonNode;
    if (!targetList || !targetNode) return;
    checkingHorizon = true;
    void Promise.all([targetList.measure(), targetNode.measure(), ending?.measure()]).then(([frame, prompt, end]) => {
      checkingHorizon = false;
      if (list !== targetList || horizonNode !== targetNode) return;
      if (untracked(scrollMode) !== "horizon" || !untracked(props.chat.running)) return;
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
    const reattachThreshold = props.chat.running() ? 24 : FOLLOW_THRESHOLD;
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
        const reattachThreshold = props.chat.running() ? 24 : 40;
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

  let glideInTurn = false;
  const glideEndIntoPlace = () => {
    const targetList = list;
    if (!targetList || reduceMotion()) return;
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
    isDragging = false;
    scrollMode.set("tail");
    if (animated) list?.scrollToEnd({ animated: true });
    else scheduleEndSettle(2);
  };
  const jumpToLatest = () => follow(!reduceMotion());

  // A newly staged prompt starts the same reading contract as the primary chat:
  // with history above it rides toward the horizon; at the conversation's start it simply follows the tail.
  effect(() => {
    const staged = props.chat.stagedUser();
    const rowsNow = props.chat.rows();
    if (!staged) return;
    untracked(() => {
      const index = rowsNow.findIndex((row) => row.id === staged.id);
      if (index < 0 || staged.id === stagedPromptSeen) return;
      stagedPromptSeen = staged.id;
      const hasHistoryAbove = !persona() && index > 0;
      activePromptId.set(hasHistoryAbove ? staged.id : undefined);
      inputAt = 0;
      lastUpwardInputAt = 0;
      isDragging = false;
      scrollMode.set(hasHistoryAbove ? "horizon" : "tail");
      if (reduceMotion()) scheduleEndSettle(2);
      else if (persona()) glideEndIntoPlace();
      else scheduleEndGlide();
    });
  });

  // Growth under a released reader measures the real end rather than trusting a stale scroll report.
  effect(() => {
    props.chat.rows();
    foot();
    untracked(() => {
      if (scrollMode() === "horizon") checkHorizon();
      measureEnd();
    });
  });

  // A short reply stays at the tail; one held at the reading horizon becomes the reader's on settle.
  effect(() => {
    const running = props.chat.running();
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

  const persona = () => props.chat.isPersona();
  // The window's one listening Pip, when this pane has the focus and Settings is not over it.
  const splitListening = () => focusedPane() === "split" && currentView().name !== "settings";
  const personaRecord = () => (persona() ? daemonSessionOfId(props.chat.daemonId()) : undefined);
  effect(() => {
    noteThrowFootEnd(foot().end, throwSurface);
  });
  cleanup(registerSmsThrowComposerShrinkListener((shrink) => {
    if (!untracked(persona) || shrink <= 0) return;
    figure.update((current) => Math.max(0, current - shrink));
  }, throwSurface));

  const presence: PipPresenceScope = {
    personaId: () => personaRecord()?.personaId ?? (persona() ? "default" : undefined),
    daemonId: () => props.chat.daemonId(),
    isPersona: persona,
    personaName: () => personaRecord()?.title ?? props.chat.title(),
    status: props.chat.liveStatus,
    avatar: props.chat.personaAvatar,
    coat: props.chat.personaCoat,
    mood: props.chat.mood,
    active: () => props.chat.running() || props.chat.stopping(),
    leaving: () => false,
    hasRows: () => props.chat.rows().length > 0,
    interactive: () => false,
    throwSurface,
    // A split pane dispatches at once: it never holds a burst.
    burstPending: () => false,
  };

  const streamForm = () => {
    const dialog = props.chat.pendingDialog();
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

  // Persona panes use the same display projection as the primary chat —
  // per this pane's own session, never the global active-session predicate.
  // The projector + stabilizer + incremental expansion share the settled prefix
  // between frames, so a streaming delta re-projects only the trailing turn.
  const projector = new DisplayProjector();
  const stabilize = stableDisplayRows();
  const expandPersona = (() => {
    const materialize = structuralRowMaterializer<ChatRow>();
    let lastInput: readonly DisplayRow[] | undefined;
    let lastOutput: ChatRow[] = [];
    let cumulative: number[] = [];
    let lastReduced = false;
    return (rows: readonly DisplayRow[]): ChatRow[] => {
      const reduced = reduceMotion();
      // A streaming text row's pacer reveals more of it on drain ticks without
      // the transcript publishing a new array: the same rows then carry no
      // change hint at all, and only re-entering `proseRows` reads the newly
      // shown text.
      let streamingAt = -1;
      for (let at = 0; at < rows.length; at++) {
        const row = rows[at];
        if (row.kind === "text" && row.streaming) {
          streamingAt = at;
          break;
        }
      }
      if (rows === lastInput && reduced === lastReduced && streamingAt < 0 && displayRowsChangeIndex(rows) === undefined) return lastOutput;
      let prefix = 0;
      if (lastInput && reduced === lastReduced) {
        const shared = Math.min(rows.length, lastInput.length);
        const hinted = displayRowsChangeIndex(rows);
        if (hinted !== undefined && hinted <= shared) prefix = hinted;
        else while (prefix < shared && rows[prefix] === lastInput[prefix]) prefix++;
      }
      // An actively streaming row must re-enter `proseRows` on every pacer
      // drain tick even when nothing else about the frame moved.
      if (streamingAt >= 0) prefix = Math.min(prefix, streamingAt);
      const prefixOut = prefix > 0 && cumulative.length >= prefix ? cumulative[prefix - 1] : 0;
      const parts: ChatRow[][] = [];
      const nextCumulative = cumulative;
      nextCumulative.length = prefix;
      let count = prefixOut;
      for (let index = prefix; index < rows.length; index++) {
        const row = rows[index];
        const part: ChatRow[] = row.kind !== "text" ? [row] : row.pip ? pipBubbleRows(row, props.proseBucket) : proseRows(row, props.proseBucket);
        parts.push(part);
        count += part.length;
        nextCumulative[index] = count;
      }
      const out = materialize(prefixOut, lastOutput, count, (at) => lastOutput[at]);
      let outAt = prefixOut;
      for (const part of parts) for (const item of part) out[outAt++] = item;
      lastInput = rows;
      lastOutput = out;
      cumulative = nextCumulative;
      lastReduced = reduced;
      return out;
    };
  })();
  const personaRows = computed<ChatRow[]>(() => {
    const projected = projector.project(props.chat.rows(), props.chat.running(), {}, undefined, {
      cwd: props.chat.cwd(),
      home: backend().home(),
      persona: true,
      lang: activeLanguage(),
    });
    return expandPersona(stabilize(projected));
  });

  // Like the primary transcript, long prose is projected into row-sized blocks before
  // virtualization; one monolithic reply cell is both unmeasureable and easy to cull.
  // The real row objects flow into `proseRows` so its per-row identity cache hits.
  const expandPlain = (() => {
    const materialize = structuralRowMaterializer<SplitListRow>();
    let lastInput: readonly Row[] | undefined;
    let lastOutput: SplitListRow[] = [];
    let cumulative: number[] = [];
    let lastReduced = false;
    return (rows: readonly Row[]): SplitListRow[] => {
      const reduced = reduceMotion();
      // A streaming text row's pacer reveals more of it on drain ticks without
      // the transcript publishing a new array, and only re-entering
      // `proseRows` reads the newly shown text.
      let streamingAt = -1;
      for (let at = 0; at < rows.length; at++) {
        const row = rows[at];
        if (row.kind === "text" && row.streaming) {
          streamingAt = at;
          break;
        }
      }
      if (rows === lastInput && reduced === lastReduced && streamingAt < 0) return lastOutput;
      let prefix = 0;
      if (reduced === lastReduced) {
        const shared = Math.min(rows.length, lastInput?.length ?? 0);
        while (prefix < shared && rows[prefix] === lastInput![prefix]) prefix++;
      }
      // An actively streaming row must re-enter `proseRows` on every pacer
      // drain tick even when nothing else about the frame moved.
      if (streamingAt >= 0) prefix = Math.min(prefix, streamingAt);
      const prefixOut = prefix > 0 && cumulative.length >= prefix ? cumulative[prefix - 1] : 0;
      const parts: SplitListRow[][] = [];
      const nextCumulative = cumulative;
      nextCumulative.length = prefix;
      let count = prefixOut;
      for (let index = prefix; index < rows.length; index++) {
        const row = rows[index];
        const part: SplitListRow[] = row.kind === "text" ? proseRows(row, props.proseBucket) : [row];
        parts.push(part);
        count += part.length;
        nextCumulative[index] = count;
      }
      const out = materialize(prefixOut, lastOutput, count, (at) => lastOutput[at]);
      let outAt = prefixOut;
      for (const part of parts) for (const item of part) out[outAt++] = item;
      lastInput = rows;
      lastOutput = out;
      cumulative = nextCumulative;
      lastReduced = reduced;
      return out;
    };
  })();
  const listRows = computed<SplitListRow[]>(() => (persona() ? personaRows() : expandPlain(props.chat.rows())));
  const hasRows = () => listRows().length > 0;
  const smsSlotOf = (rowId: string) => {
    const rows = listRows();
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i];
      if (row.kind === "user" && row.id === rowId && "sms" in row) return row.sms;
    }
    return undefined;
  };

  const composerStore: ComposerStore = {
    isActive: () => isSplitOpen(),
    isFocused: () => isSplitOpen() && focusedPane() === "split",
    onFocusPane: () => focusPane("split"),
    draft: props.chat.draft,
    setDraft: props.chat.setDraft,
    attachments: props.chat.attachments,
    addAttachment: props.chat.addAttachment,
    removeAttachment: props.chat.removeAttachment,
    files: props.chat.files,
    attachLocalPath: props.chat.attachLocalPath,
    removeFileAttachment: props.chat.removeFileAttachment,
    pickFile: props.chat.pickFile,
    docs: props.chat.docs,
    attachDocPath: props.chat.attachDocPath,
    detachDoc: props.chat.detachDoc,
    focusTick: props.chat.focusTick,
    requestFocus: props.chat.requestFocus,
    ready: () => !props.chat.error(),
    canSend: () => !props.chat.error(),
    failed: () => Boolean(props.chat.error()),
    notInstalled: () => {
      const err = props.chat.error();
      return Boolean(err) && isAgentNotInstalledFailure(props.chat.agent(), err, hasProbedAgents());
    },
    hasModel: () => Boolean(props.chat.currentModel() || props.chat.availableModels().length > 0),
    visionSupported: () => Boolean(props.chat.currentModel()?.input?.includes("image")),
    running: props.chat.running,
    working: () => props.chat.running() || props.chat.stopping(),
    stopping: props.chat.stopping,
    agentId: props.chat.agentId,
    agentName: props.chat.agentName,
    personaName: () => (persona() ? props.chat.personaName() : undefined),
    slashCommands: props.chat.slashCommands,
    pendingDialog: props.chat.pendingDialog,
    answerDialog: props.chat.answerDialog,
    formInStream: persona,
    contextUsage: () => ({ stats: props.chat.sessionStats(), hasRows: props.chat.rows().length > 0 }),
    send: async (mode) => {
      inputAt = 0;
      lastUpwardInputAt = 0;
      isDragging = false;
      if (untracked(scrollMode) !== "horizon") scrollMode.set("tail");
      if (!persona()) scheduleEndSettle(2);
      await props.chat.send(mode);
    },
    stop: props.chat.stop,
    renderLeftPickers: (dismissMenus) => (
      <>
        <SplitAgentPicker chat={props.chat} onOpen={dismissMenus} />
        <View class="mx-0.5 h-3 w-[0.5px] bg-hairline-hover" />
        <SplitModelPicker chat={props.chat} onOpen={dismissMenus} />
        <SplitThinkingPicker chat={props.chat} onOpen={dismissMenus} />
      </>
    ),
    renderPermissionPicker: (dismissMenus) => <SplitPermissionPicker chat={props.chat} onOpen={dismissMenus} />,
    renderExtensionPrompt: () => (
      <If when={props.chat.pendingDialog()?.method !== "form" ? props.chat.pendingDialog() : undefined}>
        {(dialog) => <SplitDialogPrompt dialog={dialog()} onAnswer={props.chat.answerDialog} />}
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
          if (path) void props.chat.attachLocalPath(path);
        }
      }}
    >
      <If
        when={hasRows()}
        else={
          <View class="flex-1 items-center justify-center gap-4 px-6 pb-8">
            <If when={persona()} else={<Pip size={64} mood={props.chat.mood()} listening={splitListening()} />}>
              <View testID="split-persona-welcome-avatar" class="relative size-16 items-center justify-center rounded-full border-[0.5px] border-hairline bg-card">
                <PersonaAvatar avatar={props.chat.personaAvatar} coat={props.chat.personaCoat} size={props.chat.personaAvatar() ? 64 : 48} mood={props.chat.mood()} still={false} listening={splitListening()} />
              </View>
            </If>
            <View class="items-center gap-1">
              <Text class={`text-center ${uiType("lg")} font-semibold tracking-tight text-foreground`}>
                {waitVisible() ? tr("Loading session…", "正在加载会话…") : persona() ? `Hey, I'm ${props.chat.personaName()}.` : tr("Split chat", "分屏对话")}
              </Text>
              <Text class={`text-center ${uiType("xs")} text-subtle`}>
                {persona() ? (props.chat.personaDescription() ?? `${props.chat.agentName()} · ${placeLabel(props.chat.cwd())}`) : `${props.chat.agentName()} · ${placeLabel(props.chat.cwd())}`}
              </Text>
            </View>
            <If when={props.chat.error()}>
              {(err) => {
                const missing = () => isAgentNotInstalledFailure(props.chat.agent(), err(), hasProbedAgents());
                const primaryAlt = () => (missing() ? rankAvailableAgents(availableAgents(), props.chat.agent().id)[0] : undefined);
                return (
                  <View class="items-center gap-2.5">
                    <If when={missing() && props.chat.agent().id === "pi"}>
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
                          onPress={() => void props.chat.chooseAgent(alt().id)}
                        />
                      )}
                    </If>
                  </View>
                );
              }}
            </If>
            <If when={persona()}>
              <SplitPersonaWelcomeEngine chat={props.chat} adapter={engineAdapter} />
            </If>
          </View>
        }
      >
        <MediaStreamContext.Provider
          value={{
            images: () =>
              collectTranscriptImages(untracked(props.chat.rows), {
                cwd: untracked(props.chat.cwd),
                home: backend().home(),
                isMissingPath: isKnownMissingPath,
              }),
            isolateGroups: () => persona(),
          }}
        >
          <View class="min-h-0 flex-1" style={{ maskImage: transcriptMaskImage() }}>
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
              maintainVisibleContentPosition={bottomFollowing() && !followSuppressed() ? { autoscrollToBottomThreshold: FOLLOW_THRESHOLD, animated: !reduceMotion() } : undefined}
              accessibilityLabel={tr("Split conversation", "分屏对话内容")}
              class="min-h-0 flex-1"
              contentStyle={{
                paddingHorizontal: 20,
                paddingTop: topVeilHeight(persona()),
                paddingBottom: foot().end,
              }}
              footer={
                <View class="w-full">
                  <If when={streamForm()}>
                    {(dialog) => <PersonaQuestionBubble request={dialog()} onAnswer={props.chat.answerDialog} presence={presence} shortcuts={focusedPane() === "split"} />}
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
                      class={`h-9 ${CHAT_STAGE} justify-center`}
                    >
                      <Presence show={props.chat.running() || props.chat.mood() === "happy"} scaleFrom={0.96} duration={150}>
                        <View class="flex-row items-center gap-2 pt-1">
                          <Pip size={20} mood={props.chat.mood()} />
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
              {(row) =>
                persona() ? (
                  <TranscriptRow row={row() as ChatRow} activityMaxHeight={180} presence={presence} />
                ) : (
                  <View class={CHAT_STAGE}>
                    <SplitRowItem
                      row={row()}
                      proseBucket={props.proseBucket}
                      anchor={() => activePromptId()}
                      onAnchor={(node) => {
                        horizonNode = node;
                      }}
                    />
                  </View>
                )
              }
            </List>
          </View>
        </MediaStreamContext.Provider>
      </If>

      <ScrollToBottomPill
        visible={hasRows() && !bottomFollowing() && distanceFromEnd() > FOLLOW_THRESHOLD}
        bottom={foot().end}
        onPress={() => {
          jumpToLatest();
        }}
      />

      <HeaderBand show={hasRows()} height={topVeilHeight(persona())} />
      <TopChrome
        pane="split"
        mode={() => (persona() ? "persona" : "coding")}
        personaReading={() => persona() && hasRows()}
        extraHover={personaHeaderHovered}
        headerBandVisible={() => hasRows()}
        splitMeta={(): SplitChromeMeta => {
          const live = daemonSessionOfId(props.chat.daemonId());
          return {
            title: props.chat.title(),
            cwd: props.chat.cwd(),
            agentId: props.chat.agentId(),
            branch: live?.worktree?.branch,
            session: live,
            liveRef: {
              file: props.chat.sessionFile(),
              daemonId: props.chat.daemonId(),
              cwd: props.chat.cwd(),
              agentId: props.chat.agentId(),
              draft: props.chat.draft(),
              hasStarted: props.chat.rows().length > 0 || props.chat.running(),
              isPersona: props.chat.isPersona(),
            },
          };
        }}
      />

      <If when={persona() && hasRows()}>
        <PersonaHeader
          reading
          persona={() => personaRecord() ?? (persona() ? ({ id: props.chat.daemonId() ?? "", title: props.chat.personaName(), persona: true, personaId: props.chat.personaId(), cwd: props.chat.cwd(), avatar: props.chat.personaAvatar(), coat: props.chat.personaCoat(), description: props.chat.personaDescription() }) : undefined)}
          working={() => props.chat.running() || props.chat.stopping() || props.chat.mood() !== "idle"}
          listening={() => focusedPane() === "split"}
          focused={() => focusedPane() === "split"}
          onHoverChange={(on) => personaHeaderHovered.set(on)}
          engineAdapter={engineAdapter}
          engineTestIDPrefix="split-persona-run"
          availableWidth={personaPanelWidth}
        />
      </If>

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

  const releaseLastSurface = () => {
    if (lastKey) releaseSplitThrowSurface(lastKey);
    if (lastProseBucket !== undefined) evictProseConversation(lastProseBucket);
    lastProseBucket = undefined;
  };

  effect(() => {
    const target = splitTarget();
    untracked(() => {
      if (!target || target.kind !== "chat") {
        controller()?.dispose();
        controller.set(undefined);
        proseBucket.set(undefined);
        releaseLastSurface();
        lastKey = "";
        setSplitLiveSession(undefined);
        return;
      }
      const nextKey = target.file || target.ref;
      if (nextKey === lastKey && controller()) return;
      controller()?.dispose();
      releaseLastSurface();
      lastKey = nextKey;
      lastProseBucket = allocateProseConversation();
      proseBucket.set(lastProseBucket);
      const next = createSplitChatController(target, { throwSurface: splitThrowSurfaceFor(nextKey) });
      controller.set(next);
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
    proseBucket.set(undefined);
    releaseLastSurface();
    setSplitLiveSession(undefined);
  });

  const widthPercent = (): `${number}%` => `${Number((splitRatio() * 100).toFixed(2))}%`;

  return (
    <If when={splitTarget()}>
      {(target) => {
        const chat = () => controller();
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
                <DocEditor path={(target() as Extract<SplitTarget, { kind: "doc" }>).path} pane="split" />
              ) : target().kind === "group" ? (
                <GroupChat groupId={(target() as Extract<SplitTarget, { kind: "group" }>).groupId} pane="split" />
              ) : (
                <If when={chat()}>{(c) => (proseBucket() !== undefined ? <SplitChatView chat={c()} proseBucket={proseBucket()!} /> : null)}</If>
              )}
            </View>
          </View>
        );
      }}
    </If>
  );
}
