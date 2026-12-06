import { batch, Clipboard, cleanup, computed, createAnimatedValue, effect, keymap, Overlay, platform, reduceMotion, safeArea, Scroll, signal, Text, untracked, View } from "nsh";
import type { AnimatedNode, AnimatedValue, ContextMenuEvent, GestureResponderEvent, InputRef, MouseEvent, ScrollRef, ViewRef, ViewStyle } from "nsh";
import { Button as BaseButton, Input } from "nsh/base";
import { Menu, type MenuItem } from "nsh/desktop";
import { compactLayout, paneTopInset, TITLE_BAR_HEIGHT, titleBarArea, titleBarRightPadding } from "../lib/layout";
import { tr, tf } from "../lib/i18n";
import { basename, tildePath } from "../lib/format";
import { fileUriToPath } from "../lib/media";
import { Pip } from "../mascot/Pip";
import type { DaemonSession } from "../pi/daemon";
import {
  cancelRenaming,
  currentDaemonSession,
  currentParentSession,
  currentTitle,
  currentView,
  daemonSessionOfId,
  drivingPersonaOf,
  isSwitching,
  isChatFolder,
  isPersonaSession,
  isCurrentSessionArchived,
  isRenaming,
  openDaemonSession,
  openWorkspace,
  personaCoatOf,
  renameSession,
  sessionState,
  sidecarPhase,
  startRenaming,
  unarchiveCurrentSession,
  wallpaper,
} from "../store/app";
import { backend } from "../store/backend";
import { docTabTitle, revealDoc } from "../store/docs";
import { revealLabel } from "../store/editors";
import { stripTabWidth, TAB_GAP, tabWidthBounds } from "../lib/strip-width";
import { prefsReady, setSidebarOpen, sidebarOpen, sidebarShown, uiSize } from "../store/prefs";
import {
  activeTabId,
  addDocToNewSession,
  addDocToTab,
  chatTabSession,
  chatTabTitle,
  closeTab,
  docChatTargets,
  isDraftRef,
  moveTab,
  newDocTab,
  openDocTab,
  openNewSessionTab,
  openTabs,
  pickDocTab,
  saveDocAs,
  selectTab,
  tabId,
  type OpenTab,
} from "../store/tabs";
import {
  closeSplit,
  endSplitDrag,
  focusedPane,
  isPointInWorkspace,
  isSplitOpen,
  isTabInSplit,
  moveSplitDrag,
  openSplit,
  promoteSplitToPrimary,
  splitDrag,
  splitLiveSession,
  splitTarget,
  splitTargetFromTab,
  startSplitDrag,
  swapSplitSide,
} from "../store/split";
import { AgentLogo } from "../ui/AgentLogo";
import { Chip, IconButton } from "../ui/Button";
import { GlassButton } from "../ui/Glass";
import { Icon } from "../ui/Icon";
import { DURATION, EASING, Presence } from "../ui/motion";
import { collapsedBirthPersonaIds, registerPersonaBirthSidebarToggle } from "../ui/persona-birth";
import { FIELD_SURFACE, GLASS_REGULAR, HEADER_GLASS, PRESS } from "../ui/styles";
import { registerTooltipSuppressor, tip } from "../ui/Tip";
import { motionTraceOn, traceMotion } from "../ui/motion-trace";
import { uiHeight, uiIconSize, uiScale, uiType } from "../ui/typography";
import { PersonaRunningAvatar } from "./PersonaAvatar";

/** How fast the pills take a new width — a new tab's squeeze, a freed strip's growth. */
const W_TWEEN_MS = 180;
/** How long the strip keeps its pills on transforms after a tab opens or closes: the flow spring's rest. */
const FLOW_REST_MS = 700;

/** Active pill and lifted-pill fills tuned for macOS 26 Liquid Glass harmony. */
const IS_MAC = platform.os === "macos";
const hasBarChrome = () => !wallpaper() || isSplitOpen();

const TAB_LIFT_SURFACE = IS_MAC
  ? "bg-popover/62 shadow-raised dark:bg-popover/58"
  : "bg-card shadow-raised";

function tabPillFillClass(active: boolean, overWallpaper: boolean): string {
  if (IS_MAC) {
    if (overWallpaper) {
      return active
        ? "border-hairline bg-popover/48 shadow-field dark:bg-popover/46 dark:shadow-field-dark"
        : "border-transparent group-hover:bg-popover/28 dark:group-hover:bg-popover/26";
    }
    return active
      ? "border-hairline bg-card/72 shadow-field dark:bg-card/66 dark:shadow-field-dark"
      : "border-transparent group-hover:bg-accent/70";
  }
  return active ? "border-hairline bg-muted/85 dark:bg-card" : "border-transparent group-hover:bg-accent";
}

function tabContextChipClass(overWallpaper: boolean): string {
  if (IS_MAC && overWallpaper) {
    return "border-[0.5px] border-hairline bg-popover/46 hover:border-hairline-hover hover:bg-popover/58 dark:bg-popover/44 dark:hover:bg-popover/56";
  }
  return IS_MAC ? "bg-muted/75 hover:bg-accent/80" : "bg-muted hover:bg-accent";
}

/** The strip's glass as last mounted, exported for headless resize tests. */
export const tabBarGlassProbe = { glassEffect: "", backdropFilter: "" };

/** One pill's lazily created native animation bundle (allocated only on first move/lift). */
interface PillChannels {
  shift: AnimatedValue;
  dragX: AnimatedValue;
  lift: AnimatedValue;
  liftScale: AnimatedNode;
  liftOpacity: AnimatedNode;
}

let tabPillChannelAllocations = 0;

/** Test-only: how many native `AnimatedValue`s `TabPill`'s lazy channels have created. */
export function _tabPillChannelAllocationsForProbe(): number {
  return tabPillChannelAllocations;
}

/**
 * Reactive lazy channel holder for one `TabPill`: a pill at rest allocates zero
 * native `AnimatedValue`s, and the first drag, lift, or flow shift creates the
 * bundle and notifies `liveStyle()` and `liftPlateOpacity()` reactively even
 * when `motionTraceOn()` is false.
 */
export function createTabPillChannels(options: {
  id: () => string;
  stripActive: () => boolean;
  dragging: () => boolean;
  born?: AnimatedValue;
  tracing?: boolean;
}) {
  const channels = signal<PillChannels | undefined>(undefined);
  const lifted = signal(false);
  const ensureChannels = (): PillChannels => {
    let current = untracked(channels);
    if (!current) {
      const shift = createAnimatedValue(0);
      const dragX = createAnimatedValue(0);
      const lift = createAnimatedValue(0);
      tabPillChannelAllocations += 3;
      current = {
        shift,
        dragX,
        lift,
        liftScale: lift.interpolate({ inputRange: [0, 1], outputRange: [1, 1.03] }),
        liftOpacity: lift.interpolate({ inputRange: [0, 1], outputRange: [1, 0.95] }),
      };
      channels.set(current);
    }
    return current;
  };
  const row: PillAnim = {
    id: options.id(),
    get shift() {
      return ensureChannels().shift;
    },
    get dragX() {
      return ensureChannels().dragX;
    },
    get lift() {
      return ensureChannels().lift;
    },
    moved: () => untracked(channels) !== undefined,
    setLifted: (on) => lifted.set(on),
    shiftTarget: 0,
    shiftRun: Promise.resolve({ finished: true }),
    liftTarget: 0,
    liftRun: Promise.resolve({ finished: true }),
  };
  if (options.tracing) {
    const live = ensureChannels();
    traceMotion(() => `tab-drag:${options.id()}`, { shift: live.shift, dragX: live.dragX, lift: live.lift, ...(options.born ? { born: options.born } : {}) });
  }
  const stop = () => {
    const current = untracked(channels);
    if (!current) return;
    void current.shift.stop();
    void current.dragX.stop();
    void current.lift.stop();
  };
  /** Whether this pill has anything moving: the drag, a drop settling, or its own flight home. */
  const live = () => options.stripActive() || lifted();
  const liveStyle = () => {
    // At rest a pill carries nothing but its birth fade (when it is being born):
    // no transform, no lift look, and no native channel behind them.
    if (!live()) return options.born ? { opacity: options.born } : undefined;
    const now = channels();
    if (!now) return options.born ? { opacity: options.born } : undefined;
    const ink = lifted() ? now.liftOpacity : options.born;
    return {
      zIndex: lifted() ? 30 : undefined,
      transform: [{ translateX: now.shift }, { translateX: now.dragX }, { scale: now.liftScale }],
      ...(ink ? { opacity: ink } : {}),
    };
  };
  const liftPlateOpacity = () => ((lifted() || options.dragging()) ? channels()?.lift : undefined);
  return { row, lifted, liveStyle, liftPlateOpacity, stop };
}

function probeTabBarStyle(style: ViewStyle): ViewStyle {
  tabBarGlassProbe.glassEffect = style.glassEffect ?? "";
  tabBarGlassProbe.backdropFilter = style.backdropFilter ?? "";
  return style;
}

// ── Drag to reorder ──────────────────────────────────────────────────────────
// The sidebar's drag engine laid on its side: a held pill lifts — grows a
// little, throws a shadow, rides over the strip — while the pills it passes
// flow to the slots it would leave them. Every pill owns its slot offset as a
// native spring retargeted mid-flow; the lifted pill follows the pointer with
// no spring. A release commits the order and rebases each offset by the slot
// the commit gives it, so the commit itself cannot jump; the springs then land
// on the new layout (see `finishDrag`). A press that travels past DRAG_ARM_X,
// or rests past DRAG_HOLD_MS, lifts it; a touch drag is claimed horizontally by
// `panActivation`, so a vertical swipe stays the strip's scroll.

/** Points of travel before a held pill becomes a drag. */
const DRAG_ARM_X = 6;
/** How long a press stays still before it lifts the pill (a mouse, or a touch that does not scroll). */
const DRAG_HOLD_MS = 150;
/** Sideways travel that lets a pill claim a touch drag from the scroll around it. */
const DRAG_CLAIM_X = 12;
/** How far above or below the strip a drag may wander before it is called off. */
const DRAG_ESCAPE_Y = 96;
/** How near the strip's edge a dragged pill starts to scroll it, and how fast at the edge. */
const DRAG_EDGE = 40;
const DRAG_EDGE_SPEED = 200;

/** The lift and the drop, and the flow of the other pills — the sidebar's springs (mass 1). */
const LIFT_SPRING = { stiffness: 300, damping: 24, mass: 1 } as const;
const FLOW_SPRING = { stiffness: 280, damping: 25, mass: 1 } as const;
const DROP_SPRING = { stiffness: 350, damping: 30, mass: 1 } as const;

/** A pill's place in the strip at lift, in scroll-content coordinates (scroll offsets cancel). */
interface PillFrame {
  id: string;
  left: number;
  width: number;
}

/** One pill's animated channels: its slot offset, the lifted pill's follow, and its lift (grow, fade, plate). */
interface PillAnim {
  id: string;
  /** The slot offset the flow moves it by; reading it creates the pill's channels. */
  shift: AnimatedValue;
  /** The lifted pill's follow of the pointer; created with the channels. */
  dragX: AnimatedValue;
  /** The lift (0 at rest, 1 in hand), and its growth/fade look. */
  lift: AnimatedValue;
  /** Whether this pill has ever moved — a strip at rest holds no native channels at all. */
  moved: () => boolean;
  setLifted: (lifted: boolean) => void;
  shiftTarget: number;
  shiftRun: Promise<{ finished: boolean }>;
  liftTarget: number;
  liftRun: Promise<{ finished: boolean }>;
}

/** The chat status mark of a tab, in its own non-overlapping slot before the close control. */
function StatusMark(props: { session: () => DaemonSession | undefined }) {
  const status = () => props.session()?.status;
  const unread = () => props.session()?.unread === true;
  const working = () => status() === "working" || status() === "blocked" || props.session()?.starting === true || props.session()?.stopping === true;
  const blocked = () => status() === "blocked";
  const failed = () => status() === "failed" || status() === "interrupted";
  const hasAny = () => working() || failed() || unread();
  const persona = () => drivingPersonaOf(props.session());
  return (
    <If when={hasAny()}>
      <View class="relative mr-0.5 size-3.5 shrink-0 items-center justify-center">
        <Presence show={working() && !blocked()} accessibilityLabel={tr("Running in the background", "后台运行中")}>
          <If when={persona()} else={<Pip size={14} mood="work" />}>
            {(owner) => (
              <PersonaRunningAvatar
                avatar={() => owner().avatar}
                coat={() => personaCoatOf(owner())}
                size={14}
                testID={`tab-running-persona-${owner().personaId ?? "default"}`}
              />
            )}
          </If>
        </Presence>
        <Presence
          show={blocked()}
          accessibilityLabel={tr("Waiting for confirmation", "等待确认")}
          class="absolute inset-0 items-center justify-center"
        >
          <Icon name="clock" size={12} tone="warning" />
        </Presence>
        <Presence
          show={failed()}
          accessibilityLabel={status() === "interrupted" ? tr("Interrupted", "已中断") : tr("Failed", "已失败")}
          class="absolute inset-0 items-center justify-center"
        >
          <Icon name="alert" size={12} tone="destructive" />
        </Presence>
        <Presence
          show={!working() && !failed() && unread()}
          accessibilityLabel={tr("Finished in the background", "后台已完成")}
          class="absolute inset-0 items-center justify-center"
        >
          <View class="size-[5px] rounded-full bg-brand" />
        </Presence>
      </View>
    </If>
  );
}

/** What one tab names itself: the live title only after that tab has landed. */
function tabTitle(tab: OpenTab): string {
  if (tab.kind === "doc") return docTabTitle(tab.ref);
  // During a switch `currentTitle` follows the destination before the old
  // surface has been replaced. Keep the old pill's text stable until landing.
  if (!isSwitching() && activeTabId() === tabId(tab) && currentView().name === "chat") return currentTitle();
  return chatTabTitle(tab);
}

/**
 * The split pane's controls in the single shared title strip. Personal agents
 * already carry their identity capsule inside the pane, so they leave this end
 * as bare controls; ordinary chats and documents keep one quiet title there.
 */
function SplitChromeControls() {
  const keyOf = (target: NonNullable<ReturnType<typeof splitTarget>>) =>
    target.kind === "chat" ? target.file || target.ref : "";
  const readerFor = (target: NonNullable<ReturnType<typeof splitTarget>> | null) => {
    if (!target || target.kind !== "chat") return undefined;
    const reader = splitLiveSession();
    return reader?.key === keyOf(target) ? reader : undefined;
  };
  const meta = computed(() => {
    const target = splitTarget();
    if (!target) return undefined;
    const live = readerFor(target);
    if (target.kind === "doc") {
      const title = docTabTitle(target.path);
      const subtitle = basename(target.path);
      return { kind: "doc" as const, title, subtitle: subtitle === title ? "" : subtitle, agentId: undefined as string | undefined, persona: false };
    }
    const session = daemonSessionOfId(live?.daemonId() ?? target.daemonId);
    const title = live?.title() ?? target.title ?? session?.title ?? tr("New session", "新会话");
    const cwd = live?.cwd() ?? target.cwd ?? session?.cwd ?? "";
    const place = cwd && !isChatFolder(cwd) ? basename(cwd) : "";
    return {
      kind: "chat" as const,
      title,
      subtitle: place && place !== title ? place : "",
      agentId: live?.agentId() ?? target.agentId ?? session?.agentId,
      persona: Boolean(target.personaId || live?.isPersona() || session?.persona),
    };
  });
  const liveRef = () => {
    const target = untracked(splitTarget);
    const live = untracked(() => readerFor(target));
    return live
      ? {
          file: live.file(),
          daemonId: live.daemonId(),
          cwd: live.cwd(),
          agentId: live.agentId(),
        }
      : undefined;
  };

  return (
    <View
      testID="split-chrome-controls"
      desktop={{ windowDrag: false }}
      class="ml-1 min-w-0 shrink flex-row items-center gap-1"
    >
      <If when={focusedPane() === "split"}>
        <View class="size-1.5 shrink-0 rounded-full bg-brand" />
      </If>
      <If when={Boolean(meta() && !meta()!.persona)}>
        <View class="min-w-0 shrink flex-row items-center gap-1.5">
          {meta()?.kind === "doc" ? (
            <Icon name="file" size={uiIconSize(13)} tone="muted-foreground" class="shrink-0" />
          ) : meta()?.agentId ? (
            <AgentLogo id={meta()!.agentId!} size={uiIconSize(13)} tone="foreground" />
          ) : (
            <Icon name="terminal" size={uiIconSize(13)} tone="subtle" class="shrink-0" />
          )}
          <Text testID="split-pane-title" class={`min-w-0 max-w-36 shrink truncate ${uiType("sm")} font-medium text-foreground`}>
            {meta()?.title}
          </Text>
          <If when={Boolean(meta()?.subtitle)}>
            <Text class={`max-w-24 shrink-0 truncate ${uiType("2xs")} text-subtle`}>{meta()?.subtitle}</Text>
          </If>
        </View>
      </If>
      <View class="shrink-0 flex-row items-center gap-0.5">
        <IconButton
          testID="split-swap"
          icon="swap"
          size="sm"
          label={tr("Swap split sides", "交换左右分屏")}
          onPress={swapSplitSide}
        />
        <IconButton
          testID="split-promote"
          icon="expand"
          size="sm"
          label={tr("Open in main pane", "在主视图中打开")}
          onPress={() => promoteSplitToPrimary(liveRef())}
        />
        <IconButton
          testID="split-close"
          icon="x"
          size="sm"
          label={tr("Close split", "关闭分屏")}
          onPress={closeSplit}
        />
      </View>
    </View>
  );
}

let activeTabBarBridge:
  | {
      onMove: (x: number, y: number, pressed: boolean) => void;
      onUp: () => void;
    }
  | undefined;

/** Called from `Shell`'s window-level pointer move so a tab dragged downward out of the strip hands off into split view. */
export function notifyTabBarPointerMove(x: number, y: number, pressed: boolean) {
  activeTabBarBridge?.onMove(x, y, pressed);
}

/** Called from `Shell`'s window-level pointer up so a pending tab arm or drag never lingers after release outside the strip. */
export function notifyTabBarPointerUp() {
  activeTabBarBridge?.onUp();
}

export function TabBar() {
  const pillRefs = new Map<string, ViewRef>();
  /** Each pill's animated channels, keyed by tab id. */
  const pillAnims = new Map<string, PillAnim>();
  /** A press that has not travelled far enough to lift a drag yet. */
  let mouseArm: { id: string; x: number; y: number; tab: OpenTab } | null = null;
  let holdTimer: ReturnType<typeof setTimeout> | undefined;
  /** The tab a press lifted into a drag: its release is a drop, not a click — reordering must not also select it. */
  let draggedId: string | null = null;
  /** The drag in flight — a signal so the lifted pill's look and transform swap the moment it lifts. */
  const dragSig = signal<{ id: string } | null>(null);
  const drag = () => dragSig();
  cleanup(registerTooltipSuppressor(() => drag() !== null));
  /** The slot offsets the drag currently wants the other pills at. */
  const dragShifts = signal<Record<string, number>>({});
  /** Targets kept through a drop's settle: rebased on the commit, these finish the springs. */
  const settle = signal<Record<string, number> | null>(null);
  /** A drop's settle; a newer drag supersedes the callbacks of an older one. */
  let settleGen = 0;
  /** The strip's pills measured at lift, in scroll-content coordinates. */
  let dragFrames: PillFrame[] = [];
  /** The lifted order's signature: a strip change under the drag cancels it. */
  let dragIds = "";
  let dragOwnLeft = 0;
  let dragOwnWidth = 0;
  /** The dragged pill's committed layout move if dropped now. */
  let dragDeltaX = 0;
  /** The insertion the pills' flow shows (`dragTargetSet` says it differs from the current order). */
  let dragTargetSet = false;
  let dragTargetIndex = 0;

  /** The pointer's page-x, where it lifted, and the scroll offset it lifted at. */
  let lastPageX = Number.NaN;
  let dragStartX = Number.NaN;
  let dragStartScrollX = 0;
  /** The strip's scroll offset, live (`onScroll`), and the furthest a drag may take it. */
  let stripScroll: ScrollRef | null = null;
  let scrollX = 0;
  let dragScrollMax = 0;
  /** The strip's viewport (page coordinates) and the pill's own page-y band, for the escape margin. */
  let dragViewportLeft = 0;
  let dragViewportWidth = 0;
  let dragTop = 0;
  let dragBottom = 0;
  /** The drag's input path: the pointer that lifted it, or the pill's touch claim. */
  let dragVia: "pointer" | "touch" = "pointer";
  let dragStarting = false;
  /** The edge-scroll loop's frame and its last tick. */
  let edgeFrame: number | undefined;
  let edgeAt = 0;

  function springTo(value: AnimatedValue, to: number, spring: { stiffness: number; damping: number; mass: number }) {
    if (reduceMotion()) {
      value.set(to);
      return Promise.resolve({ finished: true });
    }
    return value.spring(to, spring);
  }

  function pillSpring(row: PillAnim, target: number) {
    if (row.shiftTarget === target) return row.shiftRun;
    row.shiftTarget = target;
    row.shiftRun = springTo(row.shift, target, FLOW_SPRING);
    return row.shiftRun;
  }

  function pillLift(row: PillAnim, target: number) {
    if (row.liftTarget === target) return row.liftRun;
    row.liftTarget = target;
    row.liftRun = springTo(row.lift, target, target ? LIFT_SPRING : DROP_SPRING);
    return row.liftRun;
  }

  /** Folds offsets a previous drop left (or a settle still finishing) into their values, at rest. */
  function normalizePill(row: PillAnim) {
    // A pill that never moved is already home: there is nothing to fold.
    if (!row.moved()) return;
    void row.shift.stop();
    void row.dragX.stop();
    void row.lift.stop();
    row.shift.flattenOffset();
    row.dragX.setOffset(0);
    row.dragX.set(0);
    row.lift.set(0);
    row.liftTarget = 0;
    row.liftRun = Promise.resolve({ finished: true });
    row.setLifted(false);
    row.shiftTarget = 0;
    row.shiftRun = springTo(row.shift, 0, FLOW_SPRING);
  }

  // ── The pills' width ─────────────────────────────────────────────────────
  //
  // A browser's strip: the pills share the viewport evenly from TAB_MAX_W
  // down to a floor, and only then does it scroll. A close while the pointer
  // is over the strip does not grow them — the pills after the closed one
  // slide a slot left and the next close button lands under the pointer,
  // which holds their width until it leaves: a run of closes is one gesture.
  // The width tweens on `wNow`; the places a membership change takes ride the
  // flow spring.
  const stripW = signal(0);
  const wNow = signal(tabWidthBounds(untracked(uiScale)).max);
  /** The width a close pinned the pills at while the pointer stays in the strip. */
  const stuckW = signal<number | undefined>(undefined);
  let pointerInStrip = false;
  /** The first measured width lands without a tween: a restored strip is simply there. */
  let wSeeded = false;
  let wTween: { from: number; to: number; at: number; frame: number } | undefined;

  /** The width the pills aim at: a close's pin never grows them, and never holds them past a narrower fit. */
  function targetW() {
    const room = stripTabWidth(stripW(), openTabs().length, uiScale());
    const stuck = stuckW();
    return stuck === undefined ? room : Math.min(stuck, room);
  }

  function wTick() {
    const t = wTween;
    if (!t) return;
    const k = Math.min(1, (Date.now() - t.at) / W_TWEEN_MS);
    wNow.set(t.from + (t.to - t.from) * (1 - (1 - k) ** 3));
    if (k >= 1) wTween = undefined;
    else t.frame = requestAnimationFrame(wTick);
  }

  function retargetW(to: number) {
    const current = wNow();
    // A drag or a drop's settle holds measured frames: land, don't drift.
    if (!wSeeded || reduceMotion() || drag() || settle() || Math.abs(to - current) < 0.5) {
      if (wTween) {
        cancelAnimationFrame(wTween.frame);
        wTween = undefined;
      }
      wNow.set(to);
      if (stripW() > 0) wSeeded = true;
      return;
    }
    if (wTween) {
      if (wTween.to === to) return;
      cancelAnimationFrame(wTween.frame);
    }
    wTween = { from: current, to, at: Date.now(), frame: requestAnimationFrame(wTick) };
  }

  effect(() => {
    const to = targetW();
    untracked(() => {
      // A width move under a drag's measured pills makes its drop a guess:
      // hand them back, then let the resize land.
      if (drag() && Math.abs(to - wNow()) >= 0.5) finishDrag(false);
      retargetW(to);
    });
  });
  // A pin that outlived a drag's settle — the pointer left the strip
  // mid-flight — lets go once the pills come to rest.
  effect(() => {
    if (drag() || settle() !== null || pointerInStrip) return;
    untracked(() => stuckW.set(undefined));
  });
  cleanup(() => {
    if (wTween) cancelAnimationFrame(wTween.frame);
  });

  // ── The strip's own flow ──────────────────────────────────────────────────
  //
  // A tab that opens or closes changes the others' places. Each pill that
  // stays starts from where it stood (its old slot, as an offset from the new
  // one) and springs home on the drag's own flow spring; the "+" rides the
  // strip's end the same way. A new pill is in its slot from its first frame
  // and only fades in. Nothing is animated that the reader did not just see
  // happen: the strip a launch restores is simply there.
  const flowing = signal(false);
  const plusShift = createAnimatedValue(0);
  let stripIds: string[] = untracked(() => openTabs().map((t) => tabId(t)));
  /** Pills this change added: whichever runs first, the effect or the pill's mount, the pill knows it is new. */
  const bornIds = new Set<string>();
  let stripSeeded = false;
  let flowTimer: ReturnType<typeof setTimeout> | undefined;
  effect(() => {
    if (!prefsReady() || stripSeeded) return;
    // After the restored strip (set in this same turn) has mounted.
    const timer = setTimeout(() => (stripSeeded = true), 0);
    cleanup(() => clearTimeout(timer));
  });
  cleanup(() => clearTimeout(flowTimer));
  effect(() => {
    const ids = openTabs().map((t) => tabId(t));
    untracked(() => {
      const before = stripIds;
      stripIds = ids;
      const added = ids.filter((id) => !before.includes(id));
      const removed = before.filter((id) => !ids.includes(id));
      // A close with the pointer in the strip pins the pills' width, so each
      // next close lands under it; an open hands the room back at once.
      if (ids.length < before.length && pointerInStrip) stuckW.set(wNow());
      else if (ids.length > before.length) stuckW.set(undefined);
      // A reorder is the drag's own motion (its drop rebases the offsets); only membership flows here.
      if ((!added.length && !removed.length) || !stripSeeded || reduceMotion() || drag() || settle()) return;
      bornIds.clear();
      if (ids.length > before.length) {
        for (const id of added) bornIds.add(id);
        queueMicrotask(() => bornIds.clear());
      }
      // The layout this commit uses still has the width `wNow` shows, even
      // with a squeeze tween due: its stride is what the slots moved by.
      const stride = wNow() + TAB_GAP;
      let moved = false;
      ids.forEach((id, index) => {
        const stood = before.indexOf(id);
        const row = pillAnims.get(id);
        if (stood < 0 || stood === index || !row) return;
        void row.shift.stop();
        row.shift.set((stood - index) * stride);
        row.shiftTarget = Number.NaN;
        void pillSpring(row, 0);
        moved = true;
      });
      const plus = (before.length - ids.length) * stride;
      if (plus) {
        void plusShift.stop();
        plusShift.set(plus);
        void springTo(plusShift, 0, FLOW_SPRING);
        moved = true;
      }
      if (!moved) return;
      flowing.set(true);
      clearTimeout(flowTimer);
      flowTimer = setTimeout(() => flowing.set(false), FLOW_REST_MS);
    });
  });

  /** A press went down on a pill; a still press lifts it after `DRAG_HOLD_MS`. */
  function armPress(id: string, x: number, y: number, tab: OpenTab) {
    disarmPress();
    mouseArm = { id, x, y, tab };
    holdTimer = setTimeout(() => {
      holdTimer = undefined;
      const arm = mouseArm;
      if (!arm || drag() || dragStarting) return;
      void beginDrag(arm.id, "pointer");
    }, DRAG_HOLD_MS);
  }

  function disarmPress() {
    if (holdTimer !== undefined) clearTimeout(holdTimer);
    holdTimer = undefined;
    mouseArm = null;
  }

  /** Hands an active or armed tab drag off to the workspace split-drop overlay when pulled downward into the pane. */
  function handoffToSplit(tab: OpenTab, id: string, pageX: number, pageY: number) {
    draggedId = id;
    disarmPress();
    if (drag()) finishDrag(false);
    startSplitDrag({
      source: "tab",
      target: splitTargetFromTab(tab),
      title: tabTitle(tab),
      agentId: chatTabSession(tab)?.agentId,
      x: pageX,
      y: pageY,
    });
  }

  /** Measures the strip once and lifts the pill; a release before the measure lands is dropped. */
  async function beginDrag(id: string, via: "pointer" | "touch") {
    if (drag() || dragStarting) return;
    dragStarting = true;
    dragVia = via;
    const armX = mouseArm?.x ?? Number.NaN;
    disarmPress();
    draggedId = id;
    settleGen++;
    settle.set(null);
    for (const row of pillAnims.values()) normalizePill(row);
    // A width tween in flight would move the measured pills under the drag.
    if (wTween) {
      cancelAnimationFrame(wTween.frame);
      wNow.set(wTween.to);
      wTween = undefined;
    }
    const ids = openTabs().map((t) => tabId(t));
    // The lifted order's signature lands with the lift itself: the re-layout
    // guard reads it before the measure resolves, not after.
    dragIds = ids.join("\n");
    batch(() => {
      dragShifts.set({});
      dragSig.set({ id });
    });
    const [viewBox, ...measured] = await Promise.all([
      stripScroll?.measure().catch(() => null),
      ...ids.map(async (tid) => {
        const m = await pillRefs.get(tid)?.measure().catch(() => null);
        return m
          ? { id: tid, pageX: m.pagePosition.x, pageY: m.pagePosition.y, width: m.bounds.size.width, height: m.bounds.size.height }
          : null;
      }),
    ]);
    dragStarting = false;
    const d = drag();
    if (d?.id !== id) return;
    dragViewportLeft = viewBox ? viewBox.pagePosition.x : 0;
    dragViewportWidth = viewBox ? viewBox.bounds.size.width : 0;
    dragStartScrollX = scrollX;
    const mine = measured.find((m) => m?.id === id);
    const frames = measured
      .filter((m): m is NonNullable<typeof m> => m !== null)
      .map((m) => ({ id: m.id, left: m.pageX - dragViewportLeft + dragStartScrollX, width: m.width }))
      .sort((a, b) => a.left - b.left);
    if (!mine || !frames.some((f) => f.id === id)) {
      finishDrag(false);
      return;
    }
    dragFrames = frames;
    dragOwnLeft = frames.find((f) => f.id === id)!.left;
    dragOwnWidth = mine.width;
    dragTop = mine.pageY;
    dragBottom = mine.pageY + mine.height;
    // Edge scrolling stops once the last pill reaches the strip's end.
    const last = frames[frames.length - 1];
    dragScrollMax = Math.max(0, last.left + last.width + 12 - dragViewportWidth);
    dragStartX = Number.isFinite(lastPageX)
      ? lastPageX
      : Number.isFinite(armX)
        ? armX
        : mine.pageX + mine.width / 2;
    dragTargetSet = false;
    dragTargetIndex = frames.findIndex((f) => f.id === id);
    dragDeltaX = 0;
    syncDragPosition();
    updateDragTarget(dragStartX);
    startEdgeScroll();
  }

  /** The lifted pill follows the pointer: its own move plus the content scrolled under it. */
  function syncDragPosition() {
    const d = drag();
    if (!d || !Number.isFinite(lastPageX) || !Number.isFinite(dragStartX)) return;
    const row = pillAnims.get(d.id);
    if (!row) return;
    const first = dragFrames[0];
    const last = dragFrames[dragFrames.length - 1];
    const min = first ? first.left - dragOwnLeft : -Infinity;
    const max = last ? last.left + last.width - (dragOwnLeft + dragOwnWidth) : Infinity;
    row.dragX.set(Math.max(min, Math.min(max, lastPageX - dragStartX + (scrollX - dragStartScrollX))));
  }

  /** Where `pageX` would drop the pill: the midpoint of each measured pill cuts it in two. */
  function updateDragTarget(pageX: number) {
    const d = drag();
    const frames = dragFrames;
    if (!d || !frames.length || !Number.isFinite(pageX)) return;
    const contentX = pageX - dragViewportLeft + scrollX;
    const others = frames.filter((f) => f.id !== d.id);
    let insertion = others.length;
    for (let i = 0; i < others.length; i++) {
      if (contentX < others[i].left + others[i].width / 2) {
        insertion = i;
        break;
      }
    }
    if (dragTargetSet && dragTargetIndex === insertion) return;
    const order = others.map((f) => f.id);
    order.splice(insertion, 0, d.id);
    const current = frames.map((f) => f.id);
    if (order.every((id, i) => id === current[i])) {
      dragTargetSet = false;
      dragDeltaX = 0;
      dragShifts.set({});
      return;
    }
    // Lay the new order on the slots the strip has now: each slot keeps the
    // gap that follows it in the real layout.
    const widthOf = new Map(frames.map((f) => [f.id, f.width]));
    const lefts = new Map<string, number>();
    let left = frames[0].left;
    for (let p = 0; p < order.length; p++) {
      const oid = order[p];
      lefts.set(oid, left);
      const gap = frames[p + 1] ? Math.max(0, frames[p + 1].left - (frames[p].left + frames[p].width)) : 0;
      left += (widthOf.get(oid) ?? frames[p].width) + gap;
    }
    dragTargetSet = true;
    dragTargetIndex = insertion;
    dragDeltaX = (lefts.get(d.id) ?? dragOwnLeft) - dragOwnLeft;
    const shifts: Record<string, number> = {};
    for (const f of others) shifts[f.id] = (lefts.get(f.id) ?? f.left) - f.left;
    dragShifts.set(shifts);
  }

  /**
   * Ends the drag: a committed drop applies the order the flow last showed.
   * Every pill is rebased by the slot the commit gives it before the order
   * lands, so the natural layout jumps under offsets that cancel it; the
   * springs finish toward the targets the drag had them at, then fold the
   * offsets away in place.
   */
  function finishDrag(commit: boolean) {
    const d = untracked(drag);
    const frames = dragFrames;
    const shifts = untracked(dragShifts);
    stopEdgeScroll();
    // A drag that left the strip lets a pinned width go once it lands.
    if (!pointerInStrip) stuckW.set(undefined);
    if (!d) {
      batch(() => {
        settle.set(null);
        dragShifts.set({});
        dragTargetSet = false;
      });
      disarmPress();
      return;
    }
    const gen = ++settleGen;
    const dragged = pillAnims.get(d.id);
    const delta = dragDeltaX;
    const changed = commit && dragTargetSet;
    if (changed && dragged) {
      for (const f of frames) {
        const row = pillAnims.get(f.id);
        if (!row) continue;
        if (f.id === d.id) row.dragX.setOffset(-delta);
        else if (row.moved() || shifts[f.id]) row.shift.setOffset(-(shifts[f.id] ?? 0));
      }
      const targets = { ...shifts };
      batch(() => {
        settle.set(targets);
        dragFrames = [];
        dragShifts.set({});
        dragTargetSet = false;
        dragSig.set(null);
        moveTab(d.id, dragTargetIndex);
      });
      finishLift(dragged, delta, gen);
      const jobs: Promise<unknown>[] = [];
      for (const f of frames) {
        if (f.id === d.id) continue;
        const row = pillAnims.get(f.id);
        if (!row) continue;
        jobs.push(
          pillSpring(row, targets[f.id] ?? 0).then(() => {
            if (gen !== settleGen) return;
            if (!row.moved()) return;
            row.shift.flattenOffset();
            row.shiftTarget = 0;
          }),
        );
      }
      void Promise.all(jobs).then(() => {
        if (gen === settleGen) settle.set(null);
      });
      return;
    }
    // A cancelled drag, or a drop that changes nothing: every pill flows home.
    const homeTargets: Record<string, number> = {};
    for (const f of frames) if (f.id !== d.id) homeTargets[f.id] = 0;
    batch(() => {
      settle.set(frames.some((f) => f.id !== d.id) ? homeTargets : null);
      dragFrames = [];
      dragShifts.set({});
      dragTargetSet = false;
      dragSig.set(null);
    });
    if (dragged) finishLift(dragged, 0, gen);
    const homeJobs: Promise<unknown>[] = [];
    for (const f of frames) {
      if (f.id === d.id) continue;
      const row = pillAnims.get(f.id);
      if (!row) continue;
      homeJobs.push(
        pillSpring(row, 0).then(() => {
          if (gen !== settleGen) return;
          if (!row.moved()) return;
          row.shift.flattenOffset();
          row.shiftTarget = 0;
        }),
      );
    }
    if (homeJobs.length) {
      void Promise.all(homeJobs).then(() => {
        if (gen !== settleGen) return;
        settle.set(null);
      });
    }
  }

  /** Lands the lifted pill: the drop's spring and the lift's fade, then its offsets fold away in place. */
  function finishLift(row: PillAnim, delta: number, gen: number) {
    const liftDone = pillLift(row, 0);
    if (reduceMotion()) {
      row.dragX.setOffset(0);
      row.dragX.set(0);
      void liftDone.then(() => {
        if (gen === settleGen) row.setLifted(false);
      });
      return;
    }
    void Promise.all([row.dragX.spring(delta, DROP_SPRING), liftDone]).then(() => {
      if (gen !== settleGen) return;
      row.dragX.flattenOffset();
      row.setLifted(false);
    });
  }

  /** A mouse release anywhere ends a pointer drag (or disarms one that never lifted). */
  function endPointerDrag() {
    if (drag() && dragVia === "pointer") finishDrag(true);
    else if (!drag()) disarmPress();
  }

  /** The pointer's page-y left the pill's band by the escape margin: the drag is called off. */
  const escaped = (pageY: number) => pageY < dragTop - DRAG_ESCAPE_Y || pageY > dragBottom + DRAG_ESCAPE_Y;

  function stopEdgeScroll() {
    if (edgeFrame !== undefined) cancelAnimationFrame(edgeFrame);
    edgeFrame = undefined;
    edgeAt = 0;
  }

  function startEdgeScroll() {
    if (edgeFrame !== undefined || !drag()) return;
    edgeAt = 0;
    edgeFrame = requestAnimationFrame(edgeTick);
  }

  function edgeTick() {
    edgeFrame = undefined;
    if (!drag() || !Number.isFinite(lastPageX) || dragViewportWidth <= 0) return;
    const fromLeft = lastPageX - dragViewportLeft;
    const fromRight = dragViewportLeft + dragViewportWidth - lastPageX;
    const closeness = (distance: number) => Math.min(1, Math.max(0, (DRAG_EDGE - distance) / DRAG_EDGE));
    let speed = 0;
    if (fromLeft < DRAG_EDGE) speed = -DRAG_EDGE_SPEED * closeness(Math.max(0, fromLeft));
    else if (fromRight < DRAG_EDGE) speed = DRAG_EDGE_SPEED * closeness(Math.max(0, fromRight));
    if (!speed) {
      edgeAt = 0;
      return;
    }
    const now = Date.now();
    const dt = edgeAt ? Math.min(64, now - edgeAt) : 16;
    edgeAt = now;
    const max = Math.max(scrollX, dragScrollMax);
    const next = Math.min(max, Math.max(0, scrollX + (speed * dt) / 1000));
    if (Math.abs(next - scrollX) < 0.25) return;
    stripScroll?.scrollTo({ x: next, animated: false });
    scrollX = next;
    syncDragPosition();
    updateDragTarget(lastPageX);
    edgeFrame = requestAnimationFrame(edgeTick);
  }

  // The active tab always stays in view: a rename or a status mark that widened
  // its pill, or a click on a half-hidden tab, never leaves it clipped.
  effect(() => {
    const active = activeTabId();
    if (!active || drag() || settle()) return;
    const pill = pillRefs.get(active);
    if (!pill) return;
    // A pill mounted in this commit takes no reveal until it is laid out:
    // `measure` resolves then, `null` if it has left the tree instead.
    void pill.measure().then((m) => {
      if (m && untracked(activeTabId) === active) {
        pill.reveal({ horizontal: "nearest", animated: !untracked(reduceMotion) });
      }
    });
  });

  // The strip changed under the drag's measured pills: a drop can no longer be
  // trusted to land where the flow says.
  effect(() => {
    if (!drag()) return;
    const ids = openTabs()
      .map((t) => tabId(t))
      .join("\n");
    if (ids !== dragIds) finishDrag(false);
  });

  // Escape is the drag's while one is in flight: it hands the pills back
  // (newest binding wins, so it does not also stop a run).
  effect(() => {
    if (!drag()) return;
    cleanup(keymap.bind("escape", () => finishDrag(false), { when: "always" }));
  });

  // Register window-level pointer bridge so pulling a tab pill downward past the
  // 44pt strip seamlessly hands off into the workspace's split drop zones.
  const bridge = {
    onMove(x: number, y: number, pressed: boolean) {
      if (splitDrag()) return;
      if (!pressed) {
        if (drag() && dragVia === "pointer") finishDrag(true);
        else if (!drag()) disarmPress();
        return;
      }
      const d = drag();
      if (d && dragVia === "pointer") {
        if (dragBottom > 0 && y > dragBottom + 16 && isPointInWorkspace(x, y)) {
          const tab = openTabs().find((t) => tabId(t) === d.id);
          if (tab) {
            handoffToSplit(tab, d.id, x, y);
            return;
          }
        }
        return;
      }
      const arm = mouseArm;
      if (arm && y - arm.y > 20 && isPointInWorkspace(x, y)) {
        handoffToSplit(arm.tab, arm.id, x, y);
      }
    },
    onUp() {
      if (splitDrag()) {
        disarmPress();
        return;
      }
      endPointerDrag();
    },
  };
  activeTabBarBridge = bridge;
  cleanup(() => {
    if (activeTabBarBridge === bridge) activeTabBarBridge = undefined;
  });

  function menuItems(tab: OpenTab): MenuItem[] {
    const id = tabId(tab);
    const items: MenuItem[] = [];
    if (tab.kind === "chat" && activeTabId() === id && !isDraftRef(tab.ref)) {
      items.push({
        label: tr("Rename…", "重命名…"),
        disabled: sidecarPhase().name !== "ready",
        onSelect: () => startRenaming(),
      });
    }
    items.push({ label: tr("Split Right", "向右分屏"), onSelect: () => openSplit(splitTargetFromTab(tab), "right") });
    items.push({ label: tr("Split Left", "向左分屏"), onSelect: () => openSplit(splitTargetFromTab(tab), "left") });
    items.push({ type: "separator" });
    items.push({ label: tr("Close Tab", "关闭标签页"), onSelect: () => closeTab(id) });
    if (openTabs().length > 1) {
      items.push({
        label: tr("Close Other Tabs", "关闭其他标签页"),
        onSelect: () => {
          for (const t of openTabs()) if (tabId(t) !== id) closeTab(tabId(t));
        },
      });
    }
    if (tab.kind === "doc") {
      const targets = docChatTargets();
      items.push({ type: "separator" });
      items.push({
        label: targets.hasActiveDraft ? tr("Add to Current Draft", "添加到当前草稿") : tr("New Session with Document", "用新会话讨论"),
        onSelect: () =>
          targets.hasActiveDraft && targets.draftTab
            ? void addDocToTab(tab.ref, targets.draftTab, { selection: false })
            : void addDocToNewSession(tab.ref, { selection: false }),
      });
      for (const s of targets.sessions) {
        items.push({
          label: tf("Add to “{title}”", "添加到「{title}」", {"title": s.title}),
          onSelect: () => void addDocToTab(tab.ref, s.tab, { selection: false }),
        });
      }
      items.push({ type: "separator" });
      items.push({
        label: revealLabel(),
        onSelect: () => void revealDoc(tab.ref),
      });
      items.push({
        label: tr("Save As…", "另存为…"),
        onSelect: () => void saveDocAs(tab.ref),
      });
      items.push({
        label: tr("Copy Path", "复制路径"),
        onSelect: () => void Clipboard.writeText(tab.ref),
      });
    }
    return items;
  }

  /** The rename field inside the active chat tab's pill (the title bar's old input, moved into the tab). */
  function RenameField() {
    const name = signal(sessionState()?.sessionName ?? currentTitle());
    const anchor = signal<InputRef | undefined>(undefined);
    const commit = () => {
      if (isRenaming()) void renameSession(name());
    };
    return (
      <>
        <Input
          ref={(ref) => {
            if (ref) anchor.set(ref);
          }}
          value={name()}
          onChange={({ value }) => name.set(value)}
          onSubmit={commit}
          onBlur={commit}
          autoFocus
          scrollbar={false}
          accessibilityLabel={tr("Session name", "会话名称")}
          placeholder={tr("Name this session", "为会话命名")}
          class={`${uiHeight(24, { max: 28 })} min-w-0 flex-1 rounded corner-squircle px-1.5 ${uiType("sm")} font-medium text-foreground caret-brand placeholder:text-subtle ${FIELD_SURFACE}`}
        />
        <If when={anchor()}>
          {(field) => <Overlay anchor={field()} onPressOutside={commit} onCancel={cancelRenaming} />}
        </If>
      </>
    );
  }

  function TabPill(props: { tab: () => OpenTab; index: () => number }) {
    const id = () => tabId(props.tab());
    const label = computed(() => tabTitle(props.tab()));
    /** The page position the current touch went down on (the lift's travel check). */
    let touchX0 = 0;
    let touchY0 = 0;
    const active = () => activeTabId() === id();
    const session = () => chatTabSession(props.tab());
    const renaming = () => isRenaming() && active() && props.tab().kind === "chat";
    const dragging = () => drag()?.id === id();
    /** A pill the reader just saw open fades in, in its slot from the first frame. */
    const fresh = untracked(() => {
      if (!stripSeeded || reduceMotion()) return false;
      if (bornIds.has(id())) return true;
      return !stripIds.includes(id()) && openTabs().length > stripIds.length;
    });
    // Only the pill being born fades: a restored strip holds no opacity node. (The
    // motion trace films every pill's own ink, so there it stays a channel at 1.)
    const tracing = untracked(motionTraceOn);
    const born = fresh || tracing ? createAnimatedValue(fresh ? 0 : 1) : undefined;
    if (fresh && born) void born.timing(1, { duration: DURATION.fast, easing: EASING.entrance });
    cleanup(() => void born?.stop());
    const { row, lifted, liveStyle, liftPlateOpacity, stop: stopChannels } = createTabPillChannels({
      id,
      stripActive: () => drag() !== null || settle() !== null || flowing(),
      dragging,
      born,
      tracing,
    });
    pillAnims.set(id(), row);
    cleanup(() => {
      pillAnims.delete(id());
      stopChannels();
    });
    const targetShift = () => {
      const s = settle();
      if (s !== null) return s[id()] ?? 0;
      return dragShifts()[id()] ?? 0;
    };
    effect(() => {
      const target = targetShift();
      untracked(() => void pillSpring(row, target));
    });
    effect(() => {
      const on = dragging();
      untracked(() => {
        if (on) {
          // The channels come first: the lift's look and fade read them this commit.
          void pillLift(row, 1);
          lifted.set(true);
        } else if (lifted()) {
          void pillLift(row, 0);
        }
      });
    });
    return (
      <View
        ref={(ref) => {
          if (ref) pillRefs.set(id(), ref);
          else pillRefs.delete(id());
        }}
        testID={`tab-${props.index()}`}
        role="tab"
        accessibilityLabel={label()}
        accessibilityState={{ selected: active() }}
        class={`group relative ${uiHeight(28, { max: 34 })} shrink-0 flex-row items-center rounded-md corner-squircle pl-2 pr-1`}
        style={{ width: wNow(), ...liveStyle() }}
        onPressDown={(e) => {
          draggedId = null;
          if (e.clickCount >= 2) {
            // Double press is the fast close gesture. Cancel the pending drag
            // arm first: the following press event belongs to the close, not
            // to selecting or reordering this tab.
            disarmPress();
            draggedId = null;
            closeTab(id());
            return;
          }
          lastPageX = e.pagePosition.x;
          armPress(id(), e.pagePosition.x, e.pagePosition.y, props.tab());
        }}
        onPress={() => {
          // A double press closes the pill during press-down. The native press
          // event may still arrive for that same view; it must not reopen or
          // select the tab we just removed.
          if (!openTabs().some((tab) => tabId(tab) === id())) return;
          if (draggedId === id()) {
            draggedId = null;
            return;
          }
          selectTab(props.tab());
        }}
        onPressUp={endPointerDrag}
        onMouseUp={(e) => {
          if (e.button === "middle") closeTab(id());
        }}
        onContextMenu={(e: ContextMenuEvent) => Menu.popup(menuItems(props.tab()), e.pagePosition)}
        panActivation={{ activeOffsetX: DRAG_CLAIM_X, failOffsetY: DRAG_CLAIM_X }}
        onTouchStart={(e: GestureResponderEvent) => {
          touchX0 = e.pageX;
          touchY0 = e.pageY;
          lastPageX = e.pageX;
        }}
        onTouchMove={(e: GestureResponderEvent) => {
          lastPageX = e.pageX;
          if (splitDrag()) {
            moveSplitDrag(e.pageX, e.pageY);
            return;
          }
          const d = drag();
          if (!d) {
            if (e.pageY - touchY0 > 20 && isPointInWorkspace(e.pageX, e.pageY)) {
              handoffToSplit(props.tab(), id(), e.pageX, e.pageY);
              return;
            }
            if (Math.abs(e.pageX - touchX0) > DRAG_ARM_X) void beginDrag(id(), "touch");
            return;
          }
          if (d.id !== id()) return;
          if (dragBottom > 0 && e.pageY > dragBottom + 16 && isPointInWorkspace(e.pageX, e.pageY)) {
            handoffToSplit(props.tab(), id(), e.pageX, e.pageY);
            return;
          }
          if (escaped(e.pageY)) {
            finishDrag(false);
            return;
          }
          syncDragPosition();
          updateDragTarget(e.pageX);
          startEdgeScroll();
        }}
        onTouchEnd={() => {
          if (splitDrag()) {
            endSplitDrag(true);
            return;
          }
          if (drag()?.id === id()) finishDrag(true);
          else if (!drag()) disarmPress();
        }}
        onTouchCancel={() => {
          if (splitDrag()) {
            endSplitDrag(false);
            return;
          }
          if (drag()?.id === id()) finishDrag(false);
          else if (!drag()) disarmPress();
        }}
      >
        {/* The lifted pill's own surface: its shadow rides in with the lift, under the pill's fill.
            A pill that is not in hand has no plate to fade — and no lift channel to read. */}
        <If when={liftPlateOpacity()}>
          {(liftOpacity) => (
            <View
              testID={dragging() ? "tab-drag-lift" : undefined}
              class={`pointer-events-none absolute inset-0 rounded-md corner-squircle ${TAB_LIFT_SURFACE}`}
              style={{ ...(IS_MAC ? GLASS_REGULAR : undefined), opacity: liftOpacity() }}
            />
          )}
        </If>
        {/* Fill: the active tab's quiet sculpted surface on its hairline edge, hover on the rest — under everything in the pill. */}
        <View
          class={`pointer-events-none absolute inset-0 rounded-lg corner-squircle border-[0.5px] transition-colors duration-150 ease-out-quint motion-reduce:transition-none ${tabPillFillClass(active(), !hasBarChrome())}`}
          style={IS_MAC && active() && !hasBarChrome() ? GLASS_REGULAR : undefined}
        />
        {props.tab().kind === "chat" ? (
          session()?.agentId ? (
            <View class={`shrink-0 transition-opacity duration-150 ${active() ? "opacity-100" : "opacity-65 group-hover:opacity-100"}`}>
              <AgentLogo id={session()!.agentId} size={uiIconSize(13)} tone={active() ? "foreground" : "muted-foreground"} />
            </View>
          ) : (
            <Icon name={isDraftRef(props.tab().ref) ? "pencil" : "terminal"} size={uiIconSize(13)} tone={active() ? "foreground" : "subtle"} class="shrink-0" />
          )
        ) : (
          <Icon name="file" size={uiIconSize(13)} tone={active() ? "foreground" : "subtle"} class="shrink-0" />
        )}
        <If
          when={renaming()}
          else={
            <Text
              class={`mx-1.5 min-w-0 flex-1 truncate ${uiType("sm")} transition-colors duration-150 ease-out-quint motion-reduce:transition-none ${
                active() ? "font-medium text-foreground" : "text-muted-foreground group-hover:text-foreground"
              }`}
            >
              {label()}
            </Text>
          }
        >
          <RenameField />
        </If>
        {/* Dedicated non-overlapping status dot, split indicator, followed by the close control. */}
        <If when={isTabInSplit(props.tab())}>
          <Icon name="split" size={11} tone="brand-text" class="mr-0.5 shrink-0" />
        </If>
        {props.tab().kind === "chat" ? <StatusMark session={session} /> : null}
        <View class={`relative ${uiSize() >= 15 ? "size-5" : "size-4"} shrink-0 items-center justify-center`}>
          <BaseButton
            onPress={() => closeTab(id())}
            accessibilityLabel={tr("Close tab", "关闭标签页")}
            class={`absolute inset-0 items-center justify-center rounded transition-opacity ${PRESS} ${
              active() ? "opacity-55 hover:opacity-100" : "opacity-0 group-hover:opacity-100"
            }`}
          >
            <Icon name="x" size={11} tone="muted-foreground" />
          </BaseButton>
        </View>
      </View>
    );
  }

  /** The "+" button's other surfaces, on a right press: the press itself opens a new tab at once. */
  function newMenuItems(): MenuItem[] {
    return [
      { label: tr("New Tab", "新建标签页"), shortcut: "mod+t", onSelect: () => void openNewSessionTab({ newTab: true }) },
      { label: tr("New Document", "新建文档"), shortcut: "mod+shift+n", onSelect: () => void newDocTab() },
      { type: "separator" },
      { label: tr("Open Markdown File…", "打开 Markdown 文件…"), onSelect: () => void pickDocTab() },
    ];
  }

  const parent = () => currentParentSession();
  const worktree = () => currentDaemonSession()?.worktree;
  const chatActive = () => currentView().name === "chat";
  const chrome = hasBarChrome;

  return (
    <If
      when={compactLayout()}
      else={
        <View
      testID="tabbar"
      desktop={{ windowDrag: true }}
      class={`absolute inset-x-0 top-0 z-20 flex-row items-center gap-1 ${chrome() ? HEADER_GLASS : ""}`}
      style={probeTabBarStyle({
        ...(chrome() ? GLASS_REGULAR : undefined),
        height: TITLE_BAR_HEIGHT + paneTopInset(),
        paddingTop: paneTopInset(),
        paddingLeft: sidebarOpen() ? 12 : (titleBarArea().left ? titleBarArea().left + 12 : 12),
        paddingRight: titleBarRightPadding(titleBarArea().right),
      })}
      onMouseMove={(e: MouseEvent) => {
        lastPageX = e.pagePosition.x;
        if (e.pressedButton === "left") {
          const arm = mouseArm;
          if (!drag() && arm) {
            if (e.pagePosition.y - arm.y > 20 && isPointInWorkspace(e.pagePosition.x, e.pagePosition.y)) {
              handoffToSplit(arm.tab, arm.id, e.pagePosition.x, e.pagePosition.y);
              return;
            }
            if (Math.abs(e.pagePosition.x - arm.x) > DRAG_ARM_X) void beginDrag(arm.id, "pointer");
          }
          if (drag() && dragVia === "pointer") {
            if (dragBottom > 0 && e.pagePosition.y > dragBottom + 16 && isPointInWorkspace(e.pagePosition.x, e.pagePosition.y)) {
              const cur = drag();
              const tab = cur ? openTabs().find((t) => tabId(t) === cur.id) : undefined;
              if (cur && tab) {
                handoffToSplit(tab, cur.id, e.pagePosition.x, e.pagePosition.y);
                return;
              }
            }
            if (escaped(e.pagePosition.y)) {
              finishDrag(false);
              return;
            }
            syncDragPosition();
            updateDragTarget(e.pagePosition.x);
            startEdgeScroll();
          }
        } else if (e.pressedButton === null) {
          // The button let go where no release was heard (a drag released off window).
          if (drag() && dragVia === "pointer") finishDrag(true);
          else if (!drag()) disarmPress();
        }
      }}
      onMouseUp={endPointerDrag}
      onFileDrop={(e) => {
        for (const uri of e.uris) {
          const path = fileUriToPath(uri) ?? (/^file:/i.test(uri) ? undefined : uri);
          if (path && /\.(md|markdown|mdown|txt)$/i.test(path)) openDocTab(path, { newTab: true });
        }
      }}
    >
      <Presence show={!sidebarOpen()} scaleFrom={0.92} class="shrink-0 flex-row items-center gap-1">
        <View
          ref={(node: ViewRef | undefined) => registerPersonaBirthSidebarToggle(node)}
          testID="sidebar-toggle-birth-target"
          class="relative"
        >
          <IconButton icon="sidebar" label={tr("Show sidebar", "显示侧边栏")} shortcut="mod+b" onPress={() => setSidebarOpen(true)} />
          <If when={collapsedBirthPersonaIds().size > 0}>
            <View testID="sidebar-toggle-birth-dot" class="pointer-events-none absolute -right-0.5 -top-0.5 size-[5.5px] rounded-full bg-brand" />
          </If>
        </View>
        <IconButton icon="pencil" label={tr("New session", "新建会话")} shortcut="mod+n" onPress={() => void openNewSessionTab({ newTab: false })} />
      </Presence>
      <Scroll
        ref={(ref) => {
          stripScroll = ref;
        }}
        horizontal
        role="tablist"
        desktop={{ windowDrag: true }}
        class="min-w-0 flex-1"
        contentClass="flex-row items-center gap-1 px-1"
        onLayout={(e) => stripW.set(e.bounds.size.width)}
        onMouseEnter={() => {
          pointerInStrip = true;
        }}
        onMouseLeave={() => {
          pointerInStrip = false;
          // The pointer left the strip: a close's pin lets the pills' room
          // back. Mid-drag the measured frames keep the width they saw.
          if (!drag() && !settle()) stuckW.set(undefined);
        }}
        onScroll={(e) => {
          // The strip moved under the drag's measured pills: the pointer's
          // place in the content changed with it, so the follow and the target do too.
          scrollX = e.offset.x;
          if (drag()) {
            syncDragPosition();
            updateDragTarget(lastPageX);
          }
        }}
      >
        <Each of={openTabs()} key={(tab) => tabId(tab)}>
          {(tab, index) => <TabPill tab={tab} index={index} />}
        </Each>
        <View
          class="shrink-0"
          style={{ transform: [{ translateX: plusShift }] }}
          onContextMenu={(e: ContextMenuEvent) => Menu.popup(newMenuItems(), e.pagePosition)}
        >
          <IconButton
            testID="tab-new"
            icon="plus"
            size="sm"
            label={tr("New tab", "新建标签页")}
            shortcut="mod+t"
            onPress={() => void openNewSessionTab({ newTab: true })}
            class="my-0.5 shrink-0"
          />
        </View>
      </Scroll>
      {/* The open session's context, kept from the old title bar — only while a chat tab is active. */}
      <If when={chatActive()}>
        <View class="min-w-0 shrink flex-row items-center gap-1">
          <Presence show={!!parent()} class="shrink-0">
            <If when={parent()}>
              {(up) => (
                <BaseButton
                  onPress={() => openDaemonSession(up().id)}
                  tooltip={tip(tf("Back to {title}", "回到 {title}", {"title": up().title}))}
                  class={`${uiHeight(24, { max: 30 })} max-w-44 shrink-0 flex-row items-center gap-1 rounded-md corner-squircle px-1.5 ${PRESS} ${tabContextChipClass(!chrome())}`}
                  style={IS_MAC && !chrome() ? GLASS_REGULAR : undefined}
                >
                  <Icon name="arrowLeft" size={12} tone="subtle" />
                  <Text class={`shrink truncate ${uiType("2xs")} text-muted-foreground`}>{up().title}</Text>
                </BaseButton>
              )}
            </If>
          </Presence>
          <Presence show={isCurrentSessionArchived()}>
            <Chip
              testID="titlebar-archived-chip"
              label={tr("Archived", "已归档")}
              icon="unarchive"
              tipText={tr("Unarchive", "取消归档")}
              onPress={unarchiveCurrentSession}
              class="shrink-0 bg-muted text-muted-foreground"
            />
          </Presence>
          <Presence show={!!worktree() && !isPersonaSession()}>
            <If when={worktree()}>
              {(wt) => (
                <BaseButton
                  onPress={() => void openWorkspace(wt().path)}
                  tooltip={tip(tf("Open worktree {path}", "打开工作树目录 {path}", {"path": tildePath(wt().path, backend().home())}))}
                  class={`${uiHeight(24, { max: 30 })} max-w-36 shrink-0 flex-row items-center gap-1 rounded-md corner-squircle px-1.5 ${PRESS} ${tabContextChipClass(!chrome())}`}
                  style={IS_MAC && !chrome() ? GLASS_REGULAR : undefined}
                >
                  <Icon name="fork" size={11} tone="subtle" />
                  <Text class={`shrink truncate font-mono ${uiType("2xs")} text-muted-foreground`}>{wt().branch}</Text>
                </BaseButton>
              )}
            </If>
          </Presence>
        </View>
      </If>
      <If when={isSplitOpen()}>
        <SplitChromeControls />
      </If>
    </View>
      }
    >
      {/* Compact / phone-width window: floating Liquid Glass controls only, no tab strip or renameable title. */}
      <View
        desktop={{ windowDrag: true }}
        class="pointer-events-none absolute inset-x-0 top-0 z-20 flex-row items-center justify-between gap-2 pr-3"
        style={{
          height: TITLE_BAR_HEIGHT + (platform.desktop ? paneTopInset() : 0),
          paddingTop: !platform.desktop ? safeArea().top + 8 : paneTopInset(),
          paddingLeft: titleBarArea().left ? titleBarArea().left + 12 : 12,
        }}
      >
        <View class="pointer-events-auto shrink-0">
          <GlassButton icon="sidebar" size="sm" label={tr("Show sidebar", "显示侧边栏")} onPress={() => setSidebarOpen(true)} />
        </View>
        <View class="pointer-events-auto shrink-0">
          <GlassButton
            icon="pencil"
            size="sm"
            label={tr("New session", "新建会话")}
            disabled={sidecarPhase().name !== "ready"}
            onPress={() => void openNewSessionTab({ newTab: false })}
          />
        </View>
      </View>
    </If>
  );
}
