import { Animated, batch, cleanup, type CompositeAnimation, computed, createAnimatedValue, effect, type JSX, Overlay, platform, type Point, reduceMotion, Scroll, signal, Text, untracked, View, type ViewRef } from "nsh";
import type { ContextMenuEvent } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Menu } from "nsh/desktop";
import { runsSummary, sourceIcon, standing, triggersForPersona } from "../lib/automation";
import { tf, tp, tr } from "../lib/i18n";
import { effectiveTitleBarBottom } from "../lib/layout";
import { glassDuringResize } from "../lib/resize";
import type { Trigger } from "../pi/triggers";
import {
  activePersonaSession,
  currentView,
  disconnectWechat,
  focusComposer,
  isCompareOpen,
  isPaletteOpen,
  isPersonaSession,
  isRunning,
  openLocalFile,
  openPersonaMemory,
  resetWechatPairing,
  setDraft,
  startWechatQr,
  pollWechatQr,
  bindWechatPersona,
  underlyingView,
  wechatStatus,
} from "../store/app";
import { backend } from "../store/backend";
import { ensureMemorySummary, memorySummaries } from "../store/memory";
import { isSplitOpen } from "../store/split";
import { automations, automationsPaused, isAutomationModalOpen, openAutomationCreate, openAutomationDetail, personaDrawerOpen, setAutomationEnabled, setAutomationsPaused, setPersonaDrawerOpen } from "../store/triggers";
import {
  clampPersonaDrawerWidth,
  personaDrawerWidth,
  PERSONA_DRAWER_DEFAULT_WIDTH,
  PERSONA_DRAWER_MAX_WIDTH,
  PERSONA_DRAWER_MIN_WIDTH,
  setPersonaDrawerWidth,
} from "../store/prefs";
import { IconButton } from "../ui/Button";
import { QrCode } from "../ui/QrCode";
import { Switch } from "../ui/Controls";
import { Icon, type IconName } from "../ui/Icon";
import { animateLayoutPass, EASING, keepLast, LayerActive, type LayoutPassConfig } from "../ui/motion";
import { FOCUS_RING, GLASS_REGULAR, PRESS } from "../ui/styles";
import { uiHeight, uiIconSize, uiMinHeight, uiType } from "../ui/typography";
import { OwnerAvatar, personaOf, triggerMenu } from "./AutomationModal";
import { personaCapsuleRef, personaRunSummary } from "./PersonaHeader";
import { isPersonaPanelOpen, openPersonaPanel } from "./PersonaSettingsModal";

/** The primary pane's width from which the drawer docks beside the chat instead of over it. */
const DOCK_MIN_WIDTH = 820;
/** Dragging the edge this far past the minimum width folds the drawer, as the sidebar folds (`SidebarSplit`). */
const DRAWER_COLLAPSE_PULL = 56;
/** Coming back within this much of the minimum in the same drag opens it again. */
const DRAWER_REOPEN_PULL = 18;
/** A release this close to the minimum while flung toward it at this speed (pt/s) folds it too. */
const DRAWER_FLING_ZONE = 10;
const DRAWER_FLING_SPEED = 420;

/** Overlay inspector sheet surface: native Liquid Glass on macOS, frosted on Windows, solid on Linux. */
const OVERLAY_DRAWER_SURFACE =
  platform.os === "macos"
    ? "border-l-[0.5px] border-hairline bg-popover/56 shadow-popover dark:bg-popover/54"
    : platform.os === "windows"
      ? "border-l-[0.5px] border-hairline bg-popover/78 shadow-popover dark:bg-popover/74"
      : "border-l border-hairline bg-popover shadow-popover";

const OVERLAY_DRAWER_GLASS = () =>
  platform.os === "macos"
    ? glassDuringResize(GLASS_REGULAR)
    : platform.os === "windows"
      ? glassDuringResize({ backdropFilter: "blur(24px) saturate(170%)" })
      : undefined;

/** The drawer is open over the chat (a split, or a narrow pane): Escape closes it first. */
const overlaid = signal(false);
export const isPersonaDrawerOverlaid = () => overlaid();

/** Width of the docked drawer slot currently covering the window's right frame, for top-chrome caption insets. */
export const personaDrawerDockedWidth = signal(0);

/**
 * Whether the drawer shows now: open, and the conversation under the window is
 * a Super Agent's. Settings lays over the chat without taking the drawer away:
 * it is still there, in place, when Settings closes.
 */
export const personaDrawerVisible = () => personaDrawerOpen() && isPersonaSession() && underlyingView().name === "chat";

/**
 * Test/perf probe: `mounts` counts the drawer coming into being, `entrances`
 * every open that played its entrance (Reduced Motion's settled opens are not
 * entrances). `Harness` mirrors it to storage.
 */
export const personaDrawerProbe = { mounts: 0, entrances: 0 };

/** External drawer toggle buttons (e.g. TopChrome `(i)`): a press on one toggles the drawer itself and must never trigger outside dismissal. */
const drawerToggleRefs = new Set<ViewRef>();

export function registerPersonaDrawerToggle(ref: ViewRef | undefined): () => void {
  if (!ref) return () => {};
  drawerToggleRefs.add(ref);
  return () => {
    drawerToggleRefs.delete(ref);
  };
}

/** ⌘⇧I: the drawer of the Super Agent in front, open or closed. Elsewhere it does nothing. */
export function togglePersonaDrawerHere() {
  if (!isPersonaSession() || currentView().name !== "chat") return;
  setPersonaDrawerOpen(!personaDrawerOpen());
}

const wechatQrLaunchTick = signal(0);
let wechatQrLaunchPending = false;
let wechatQrLaunchPersonaId = "";

export function openPersonaDrawerForWechatQr(requestedPersonaId = activePersonaSession()?.personaId) {
  const personaId = requestedPersonaId;
  if (!personaId || !isPersonaSession() || currentView().name !== "chat") return;
  wechatQrLaunchPending = true;
  wechatQrLaunchPersonaId = personaId;
  setPersonaDrawerOpen(true);
  wechatQrLaunchTick.update((n) => n + 1);
}

const wechatBindingJobs = new Map<string, Promise<void>>();

function bindWechatPersonaDeduped(personaId: string): Promise<void> {
  const status = wechatStatus();
  if (status.boundPersonaId === personaId) return Promise.resolve();
  const key = `${status.accountId ?? "unknown"}:${personaId}`;
  const existing = wechatBindingJobs.get(key);
  if (existing) return existing;
  const job = bindWechatPersona(personaId);
  wechatBindingJobs.set(key, job);
  const forget = () => {
    if (wechatBindingJobs.get(key) === job) wechatBindingJobs.delete(key);
  };
  void job.then(forget, forget);
  return job;
}

export function healWechatPersonaBinding(personaId: string | undefined) {
  const status = wechatStatus();
  if (!personaId || status.status !== "connected" || status.boundPersonaId) return;
  void bindWechatPersonaDeduped(personaId).catch(() => undefined);
}

/** One of the Super Agent's automations: a press opens it whole, the switch turns it on and off. */
function DrawerRow(props: { trigger: Trigger }) {
  const t = () => props.trigger;
  const state = () => standing(t(), automationsPaused());
  const off = () => state() === "paused" || state() === "completed";
  const line = () => {
    if (state() === "error" || state() === "stopped") {
      const detail = t().lastEvent?.reason ?? t().sourceError ?? t().disabledReason;
      const text = detail ? (detail.length > 44 ? `${detail.slice(0, 44)}…` : detail) : tr("Error · tap for details", "出错 · 点击查看详情");
      return { text, tone: "text-destructive" };
    }
    if (state() === "paused") return { text: t().enabled ? tr("Paused (all)", "全局已暂停") : tr("Paused", "已暂停"), tone: "text-subtle" };
    if (state() === "completed") return { text: tr("Completed", "已完成"), tone: "text-subtle" };
    return { text: runsSummary(t(), backend().home()), tone: "text-muted-foreground" };
  };
  return (
    <View testID={`persona-drawer-automation-${t().id}`} class="relative">
      <BaseButton
        accessibilityLabel={t().name}
        onPress={() => openAutomationDetail(t().id)}
        onContextMenu={(e: ContextMenuEvent) => void Menu.popup(triggerMenu(t()), e.pagePosition)}
        class={`${uiMinHeight(48)} flex-row items-start gap-2.5 rounded-lg corner-squircle py-2 pl-2.5 pr-14 ${PRESS} ${FOCUS_RING} hover:bg-accent/60 active:bg-accent`}
      >
        <View class="pt-0.5">
          <Icon name={sourceIcon(t().source.type)} size={uiIconSize(14)} tone={off() ? "subtle" : "muted-foreground"} />
        </View>
        <View class="min-w-0 flex-1 gap-0.5">
          <Text class={`truncate ${uiType("sm")} font-medium ${off() ? "text-muted-foreground" : "text-foreground"}`}>{t().name}</Text>
          <Text class={`truncate ${uiType("xs")} ${line().tone}`}>{line().text}</Text>
        </View>
      </BaseButton>
      <View class="absolute right-2.5 top-3">
        <Switch checked={t().enabled} onChange={(on) => void setAutomationEnabled(t().id, on)} label={tf("Enable {name}", "启用 {name}", { name: t().name })} />
      </View>
    </View>
  );
}

function LinkRow(props: { testID: string; icon: IconName; label: string; detail?: string; onPress: () => void }) {
  return (
    <BaseButton
      testID={props.testID}
      accessibilityLabel={props.label}
      onPress={props.onPress}
      class={`${uiHeight(32)} flex-row items-center gap-2 rounded-lg corner-squircle px-2.5 ${PRESS} ${FOCUS_RING} hover:bg-accent/60 active:bg-accent`}
    >
      <Icon name={props.icon} size={13} tone="muted-foreground" />
      <Text class={`shrink-0 ${uiType("sm")} text-foreground`}>{props.label}</Text>
      <Text class={`min-w-0 flex-1 truncate text-right ${uiType("xs")} text-subtle`}>{props.detail ?? ""}</Text>
      <Icon name="chevronRight" size={11} tone="subtle" />
    </BaseButton>
  );
}

/**
 * The Super Agent's own panel, beside its conversation: its face and name, the
 * automations that wake it — each a press from the window's automation layer
 * and a switch from on or off — and a few doors to how it runs and what it
 * remembers. Docked at the pane's right edge when there is room and no split;
 * otherwise laid over the conversation's right side, so the split's own
 * measure never moves. Mounted the first time it opens (`LazyMount` in
 * `Shell`); it hides, never unmounts, when another surface comes forward.
 * Settings is not one: it lays over the window and the drawer stays where it
 * is, out of reach of keys and Escape until Settings closes.
 */
export function PersonaInfoDrawer(props: { primaryWidth: () => number }) {
  // Held through the exit: a drawer leaving for an ordinary session keeps the face it had, never Pip's.
  const persona = keepLast(activePersonaSession);
  const personaId = () => persona()?.personaId ?? "default";
  const info = computed(() => personaOf(personaId()));
  const mine = computed(() => triggersForPersona(automations(), personaId()));
  const runSummary = computed(() => personaRunSummary());
  const docked = () => !isSplitOpen() && props.primaryWidth() >= DOCK_MIN_WIDTH;
  const memoryDetail = () => {
    const summary = memorySummaries()[personaId()];
    if (!summary) return "";
    if (summary.active === 0) return tr("Empty", "暂无");
    if (summary.pinned > 0) return tf("{count} · {pinned} pinned", "{count} 条 · {pinned} 置顶", { count: summary.active, pinned: summary.pinned });
    return tp(summary.active, "{count} item", "{count} items", "{count} 条");
  };

  effect(() => {
    const over = personaDrawerVisible() && !docked() && currentView().name === "chat";
    untracked(() => overlaid.set(over));
  });
  cleanup(() => overlaid.set(false));

  // The memory row's count is a lazy read: only while the drawer itself is open.
  effect(() => {
    if (!personaDrawerVisible()) return;
    void ensureMemorySummary(personaId());
  });

  // Its controls take keys only while it is the thing in front: never under Settings or a window-wide layer.
  const drawerInteractive = () =>
    personaDrawerVisible() &&
    currentView().name === "chat" &&
    !isPaletteOpen() &&
    !isCompareOpen() &&
    !isAutomationModalOpen() &&
    !isPersonaPanelOpen();

  // Open and close as the sidebar does on the other side (`SidebarSplit` in
  // `Shell`): docked, a slot whose width springs open over a fixed-width
  // surface that fades and slides in, so the conversation beside it never
  // re-wraps mid-way; over the chat, the surface alone fades and slides. A
  // running chat never wears a layout animation: its slot moves in one step.
  const initiallyVisible = untracked(personaDrawerVisible);
  // Already open when it comes into being: `LazyMount`'s first open, which enters like every later one.
  const entersOnMount = initiallyVisible && !untracked(reduceMotion);
  const settledAtMount = initiallyVisible && !entersOnMount;
  const slotOpen = signal(settledAtMount);
  const laid = signal(initiallyVisible);
  const transitioning = signal(entersOnMount);
  const opacity = createAnimatedValue(settledAtMount ? 1 : 0);
  const slide = createAnimatedValue(settledAtMount ? 0 : untracked(docked) ? 16 : 32);
  personaDrawerProbe.mounts += 1;

  let drawerAnim: CompositeAnimation | null = null;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  let openFrame: number | undefined;
  let seq = 0;
  let was = initiallyVisible;

  const halt = () => {
    if (openFrame !== undefined) cancelAnimationFrame(openFrame);
    openFrame = undefined;
    clearTimeout(settleTimer);
    settleTimer = undefined;
    drawerAnim?.stop();
    drawerAnim = null;
  };
  cleanup(halt);

  const drawerQrUrl = signal("");
  const drawerQrStatus = signal<"idle" | "waiting" | "connected" | "expired" | "error">("idle");
  const drawerQrError = signal("");
  let drawerQrToken = "";
  let drawerQrPersonaId = "";
  let drawerQrTimer: ReturnType<typeof setTimeout> | undefined;
  let drawerQrGeneration = 0;
  const clearDrawerQrTimer = () => {
    if (drawerQrTimer) clearTimeout(drawerQrTimer);
    drawerQrTimer = undefined;
  };
  cleanup(() => {
    drawerQrGeneration += 1;
    clearDrawerQrTimer();
  });
  const clearDrawerQrPresentation = () => {
    clearDrawerQrTimer();
    drawerQrUrl.set("");
    if (drawerQrStatus() === "waiting") drawerQrStatus.set("idle");
  };
  const cancelDrawerQr = () => {
    drawerQrGeneration += 1;
    clearDrawerQrPresentation();
    drawerQrToken = "";
    drawerQrPersonaId = "";
  };
  effect(() => {
    if (!personaDrawerVisible()) {
      cancelDrawerQr();
      return;
    }
    if (wechatStatus().status === "connected") clearDrawerQrPresentation();
  });
  effect(() => {
    if (drawerQrToken && drawerQrPersonaId && personaId() !== drawerQrPersonaId) cancelDrawerQr();
  });
  effect(() => {
    if (!personaDrawerVisible() || info().presetId !== "wechat-companion") return;
    healWechatPersonaBinding(personaId());
  });

  const pollDrawerQr = async (generation: number) => {
    if (!drawerQrToken || generation !== drawerQrGeneration) return;
    const targetPersonaId = drawerQrPersonaId || personaId();
    try {
      const result = await pollWechatQr(drawerQrToken);
      if (generation !== drawerQrGeneration) return;
      if (result.status === "connected") {
        if (targetPersonaId !== personaId()) return;
        drawerQrStatus.set("connected");
        await bindWechatPersonaDeduped(targetPersonaId);
        drawerQrUrl.set("");
        drawerQrToken = "";
        drawerQrPersonaId = "";
        return;
      }
      if (result.status === "expired") {
        drawerQrStatus.set("expired");
        drawerQrUrl.set("");
        drawerQrToken = "";
        drawerQrPersonaId = "";
        return;
      }
    } catch (error) {
      if (generation !== drawerQrGeneration) return;
      const message = error instanceof Error ? error.message : String(error);
      drawerQrError.set(message);
      if (/no active QR login session/i.test(message)) {
        drawerQrStatus.set("error");
        drawerQrUrl.set("");
        drawerQrToken = "";
        drawerQrPersonaId = "";
        return;
      }
    }
    if (wechatStatus().status === "connected") return;
    drawerQrTimer = setTimeout(() => void pollDrawerQr(generation), 2000);
  };

  const startDrawerQrLogin = async () => {
    drawerQrGeneration += 1;
    const generation = drawerQrGeneration;
    clearDrawerQrTimer();
    drawerQrError.set("");
    drawerQrStatus.set("waiting");
    drawerQrUrl.set("");
    try {
      const result = await startWechatQr();
      if (generation !== drawerQrGeneration) return;
      drawerQrUrl.set(result.qrUrl);
      drawerQrToken = result.qrToken;
      drawerQrPersonaId = personaId();
      void pollDrawerQr(generation);
    } catch (error) {
      if (generation !== drawerQrGeneration) return;
      drawerQrStatus.set("error");
      drawerQrError.set(error instanceof Error ? error.message : String(error));
    }
  };

  let consumedWechatQrLaunchTick = 0;
  effect(() => {
    const tick = wechatQrLaunchTick();
    if (!wechatQrLaunchPending || tick === consumedWechatQrLaunchTick || !personaDrawerVisible()) return;
    consumedWechatQrLaunchTick = tick;
    const requestedPersonaId = wechatQrLaunchPersonaId;
    wechatQrLaunchPending = false;
    wechatQrLaunchPersonaId = "";
    if (requestedPersonaId !== personaId()) return;
    if (wechatStatus().status !== "connected") void startDrawerQrLogin();
  });

  const settle = (ms: number, then: () => void) => {
    const mineSeq = seq;
    settleTimer = setTimeout(() => {
      settleTimer = undefined;
      if (seq === mineSeq) then();
    }, ms);
  };

  /** A window-wide layout pass for the docked slot — and only when no chat is
   * running: a live transcript's list lays out in that same pass and would be
   * re-laid mid-stream. A running chat moves its slot in one step instead. */
  const layoutPass = (config: LayoutPassConfig) => {
    if (!untracked(isRunning)) {
      animateLayoutPass(config);
    }
  };

  /** `wasLaid`: the surface is still on screen from a close under way, so it turns back from where it is. */
  const runOpen = (wasLaid: boolean) => {
    personaDrawerProbe.entrances += 1;
    transitioning.set(true);
    if (!untracked(docked)) {
      if (!wasLaid) {
        opacity.set(0);
        slide.set(32);
      }
      batch(() => {
        laid.set(true);
        slotOpen.set(true);
      });
      drawerAnim = Animated.parallel([
        Animated.timing(opacity, { toValue: 1, duration: 200, easing: EASING.signature }),
        Animated.spring(slide, { toValue: 0, stiffness: 340, damping: 34, mass: 1 }),
      ]);
      void drawerAnim.start();
      settle(220, () => transitioning.set(false));
    } else if (untracked(isRunning)) {
      if (!wasLaid) {
        opacity.set(0);
        slide.set(16);
      }
      batch(() => {
        laid.set(true);
        slotOpen.set(true);
      });
      drawerAnim = Animated.parallel([
        Animated.timing(opacity, { toValue: 1, duration: 180, easing: EASING.signature }),
        Animated.timing(slide, { toValue: 0, duration: 180, easing: EASING.signature }),
      ]);
      void drawerAnim.start();
      settle(195, () => transitioning.set(false));
    } else {
      layoutPass({
        duration: 260,
        update: { type: "spring", springDamping: 0.96 },
        create: { type: "easeOut", property: "opacity", duration: 180 },
        delete: { type: "easeIn", property: "opacity", duration: 140 },
      });
      if (!wasLaid) {
        opacity.set(0.38);
        slide.set(16);
      }
      batch(() => {
        laid.set(true);
        slotOpen.set(true);
      });
      drawerAnim = Animated.parallel([
        Animated.timing(opacity, { toValue: 1, duration: 220, easing: EASING.signature }),
        Animated.spring(slide, { toValue: 0, stiffness: 340, damping: 34, mass: 1 }),
      ]);
      void drawerAnim.start();
      settle(275, () => transitioning.set(false));
    }
  };

  const runClose = () => {
    transitioning.set(true);
    if (!untracked(docked)) {
      drawerAnim = Animated.parallel([
        Animated.timing(opacity, { toValue: 0, duration: 150, easing: EASING.exit }),
        Animated.timing(slide, { toValue: 24, duration: 165, easing: EASING.exit }),
      ]);
      void drawerAnim.start();
      settle(175, () =>
        batch(() => {
          transitioning.set(false);
          laid.set(false);
          slotOpen.set(false);
        }),
      );
    } else if (untracked(isRunning)) {
      // The slot stays open under the fade: its width goes in one step at the end, never animated.
      drawerAnim = Animated.parallel([
        Animated.timing(opacity, { toValue: 0, duration: 140, easing: EASING.exit }),
        Animated.timing(slide, { toValue: 16, duration: 140, easing: EASING.exit }),
      ]);
      void drawerAnim.start();
      settle(155, () =>
        batch(() => {
          slotOpen.set(false);
          laid.set(false);
          transitioning.set(false);
        }),
      );
    } else {
      layoutPass({
        duration: 200,
        update: { type: "spring", springDamping: 0.98 },
        create: { type: "easeOut", property: "opacity", duration: 150 },
        delete: { type: "easeIn", property: "opacity", duration: 120 },
      });
      slotOpen.set(false);
      drawerAnim = Animated.parallel([
        Animated.timing(opacity, { toValue: 0, duration: 165, easing: EASING.exit }),
        Animated.timing(slide, { toValue: 12, duration: 185, easing: EASING.exit }),
      ]);
      void drawerAnim.start();
      settle(205, () =>
        batch(() => {
          transitioning.set(false);
          laid.set(false);
        }),
      );
    }
  };

  // The first open lands one frame at width 0, then opens like any other.
  if (entersOnMount) {
    openFrame = requestAnimationFrame(() => {
      openFrame = undefined;
      runOpen(false);
    });
  }

  effect(() => {
    const on = personaDrawerVisible();
    untracked(() => {
      if (on === was) return;
      was = on;
      seq += 1;
      const firstPending = openFrame !== undefined;
      const wasLaid = laid() && !firstPending;
      halt();
      if (reduceMotion()) {
        batch(() => {
          slotOpen.set(on);
          laid.set(on);
          transitioning.set(false);
        });
        opacity.set(on ? 1 : 0);
        slide.set(0);
        return;
      }
      if (on) runOpen(wasLaid);
      else if (firstPending) {
        batch(() => {
          laid.set(false);
          slotOpen.set(false);
          transitioning.set(false);
        });
      } else runClose();
    });
  });

  // Open across a change of standing (the pane crossing 820pt, a split opening or closing): it stays open in the new one.
  effect(() => {
    docked();
    untracked(() => {
      if (!personaDrawerVisible() || openFrame !== undefined) return;
      batch(() => {
        slotOpen.set(true);
        laid.set(true);
      });
    });
  });

  // The drawer's own width: a drag on its left edge holds a live figure, and
  // the release remembers it. Double-pressing that edge returns the default.
  // Dragged on past the minimum (or flung at it) the drawer folds, keeping the
  // width it had before the drag for its next open — the sidebar's gesture.
  const dragging = signal(false);
  const hovered = signal(false);
  const liveWidth = signal<number | null>(null);
  const panX = createAnimatedValue(0);
  let startPageX = 0;
  let startWidth = PERSONA_DRAWER_DEFAULT_WIDTH;
  let preDragWidth = PERSONA_DRAWER_DEFAULT_WIDTH;
  let collapsedInDrag = false;
  let lastDeltaX = 0;
  let pressClickCount = 0;
  let dragMoved = false;
  let hoverTimer: ReturnType<typeof setTimeout> | undefined;
  let panActive = false;
  let dragStartedAt = 0;
  let lastMoveAt = 0;
  let lastMoveDeltaX = 0;
  let moveVelocityX = 0;

  const clearHover = () => {
    if (hoverTimer !== undefined) {
      clearTimeout(hoverTimer);
      hoverTimer = undefined;
    }
  };
  cleanup(() => {
    clearHover();
    dragging.set(false);
    panActive = false;
  });

  const widthFor = (raw: number) => clampPersonaDrawerWidth(raw, props.primaryWidth());
  const drawerWidth = () => widthFor(liveWidth() ?? personaDrawerWidth());

  effect(() => {
    const width = docked() && slotOpen() ? drawerWidth() : 0;
    untracked(() => personaDrawerDockedWidth.set(width));
  });
  cleanup(() => personaDrawerDockedWidth.set(0));

  const updateDrag = (deltaX: number) => {
    if (!untracked(dragging)) return;
    const now = Date.now();
    const elapsed = Math.max(0.008, (now - (lastMoveAt || dragStartedAt || now)) / 1000);
    const stepVelocity = (deltaX - lastMoveDeltaX) / elapsed;
    moveVelocityX = moveVelocityX === 0 ? stepVelocity : moveVelocityX * 0.35 + stepVelocity * 0.65;
    lastMoveAt = now;
    lastMoveDeltaX = deltaX;
    lastDeltaX = deltaX;
    if (Math.abs(deltaX) >= 4) dragMoved = true;
    const raw = startWidth - deltaX;
    if (!collapsedInDrag) {
      if (raw <= PERSONA_DRAWER_MIN_WIDTH - DRAWER_COLLAPSE_PULL) {
        collapsedInDrag = true;
        liveWidth.set(PERSONA_DRAWER_MIN_WIDTH);
        setPersonaDrawerOpen(false);
        return;
      }
      liveWidth.set(widthFor(raw));
    } else if (raw >= PERSONA_DRAWER_MIN_WIDTH - DRAWER_REOPEN_PULL) {
      collapsedInDrag = false;
      liveWidth.set(widthFor(raw));
      setPersonaDrawerOpen(true);
    }
  };
  const finishDrag = (deltaX = lastDeltaX, velocityX = 0) => {
    if (!untracked(dragging)) return;
    dragging.set(false);
    panActive = false;
    clearHover();
    hovered.set(false);
    const raw = startWidth - deltaX;
    liveWidth.set(null);
    if (collapsedInDrag) {
      collapsedInDrag = false;
      setPersonaDrawerWidth(preDragWidth);
      return;
    }
    const releaseVelocityX = velocityX || (Date.now() - lastMoveAt <= 120 ? moveVelocityX : 0);
    if (raw < PERSONA_DRAWER_MIN_WIDTH + DRAWER_FLING_ZONE && releaseVelocityX > DRAWER_FLING_SPEED) {
      setPersonaDrawerWidth(preDragWidth);
      setPersonaDrawerOpen(false);
      return;
    }
    setPersonaDrawerWidth(widthFor(raw));
  };
  const resetWidth = () => {
    // Only the double press's return to the default rides a layout animation, and never under a running chat.
    if (untracked(docked) && !untracked(reduceMotion) && !untracked(isRunning)) {
      layoutPass({ duration: 220, update: { type: "spring", springDamping: 0.96 } });
    }
    setPersonaDrawerWidth(PERSONA_DRAWER_DEFAULT_WIDTH);
  };

  const askInChat = () => {
    setDraft(tr("Set up an automation for me: ", "帮我建一个自动化："));
    focusComposer();
  };
  const add = () =>
    void Menu.popup([
      { label: tf("Ask {name} in Chat", "在对话中让 {name} 创建", { name: info().name }), onSelect: askInChat },
      { label: tr("Set One Up by Hand…", "手动新建…"), onSelect: () => openAutomationCreate({ personaId: personaId() }) },
    ]);
  const openFile = (file: "PERSONA.md") => {
    const cwd = persona()?.cwd;
    if (cwd) void openLocalFile(`${cwd.replace(/\/$/, "")}/${file}`);
  };

  const sash = (): JSX.Element => (
    <If when={(personaDrawerVisible() && !transitioning()) || dragging()}>
      {/* Its left edge is the handle: 9pt of hit area riding the border, one
          quiet line while hovered or dragged. Never a layout animation, and gone
          while the drawer opens or closes, so no line slides under the pointer. */}
      <View
        testID="persona-drawer-sash-hit"
        role="adjustable"
        focusable={false}
        desktop={{ windowDrag: false }}
        accessibilityLabel={tr("Super Agent panel width", "Super Agent 面板宽度")}
        accessibilityValue={{
          min: PERSONA_DRAWER_MIN_WIDTH,
          max: Math.min(PERSONA_DRAWER_MAX_WIDTH, Math.max(PERSONA_DRAWER_MIN_WIDTH, Math.floor(props.primaryWidth() * 0.55))),
          now: drawerWidth(),
        }}
        accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
        onAccessibilityAction={({ actionName }) => {
          if (actionName === "increment") setPersonaDrawerWidth(drawerWidth() + 24);
          else if (actionName === "decrement") setPersonaDrawerWidth(drawerWidth() - 24);
        }}
        style={
          dragging()
            ? { position: "absolute", top: 0, bottom: 0, left: -2000, right: -2000, zIndex: 40, cursor: "col-resize" }
            : { position: "absolute", top: 0, bottom: 0, left: -4, width: 9, zIndex: 25, cursor: "col-resize" }
        }
        onMouseEnter={() => {
          if (dragging()) return;
          clearHover();
          hoverTimer = setTimeout(() => {
            hoverTimer = undefined;
            hovered.set(true);
          }, 120);
        }}
        onMouseLeave={() => {
          clearHover();
          if (!dragging()) hovered.set(false);
        }}
        onMouseMove={(e) => {
          if (!dragging()) return;
          if (e.pressedButton === null) {
            if (!panActive) finishDrag();
            return;
          }
          updateDrag(e.pagePosition.x - startPageX);
        }}
        onPressDown={(e) => {
          clearHover();
          pressClickCount = e.clickCount;
          startPageX = e.pagePosition.x;
          startWidth = drawerWidth();
          preDragWidth = startWidth;
          collapsedInDrag = false;
          lastDeltaX = 0;
          dragMoved = false;
          panActive = false;
          dragStartedAt = Date.now();
          lastMoveAt = 0;
          lastMoveDeltaX = 0;
          moveVelocityX = 0;
          liveWidth.set(startWidth);
          dragging.set(true);
        }}
        onPressUp={() => {
          if (panActive) return;
          finishDrag();
          if (pressClickCount >= 2 && !dragMoved) resetWidth();
        }}
        onTouchMove={(e) => updateDrag(e.pageX - startPageX)}
        onTouchEnd={(e) => {
          if (panActive) return;
          finishDrag(e.pageX - startPageX);
          if (pressClickCount >= 2 && !dragMoved) resetWidth();
        }}
        onTouchCancel={() => {
          if (!panActive) finishDrag();
        }}
        pan={{ x: panX }}
        panActivation={{ activeOffsetX: 4 }}
        onPanStart={() => {
          panActive = true;
        }}
        onPanEnd={(e) => {
          panActive = false;
          panX.set(0);
          finishDrag(e.translation.x, e.velocity.x);
          if (pressClickCount >= 2 && !dragMoved) resetWidth();
        }}
      />
      {/* The drawer's own left edge, never the hit area's: the hit area spans the
          window while dragged, so a line inside it would ride its far edge. */}
      <View
        testID="persona-drawer-sash-line"
        class={`pointer-events-none absolute inset-y-0 left-0 z-45 w-[1.5px] transition-opacity duration-150 ${
          dragging() ? "bg-brand/50" : "bg-foreground/15"
        }`}
        style={{ opacity: personaDrawerVisible() && (dragging() || hovered()) ? 1 : 0 }}
      />
    </If>
  );

  // Over the chat, a press anywhere outside the drawer puts it away, as a
  // popover goes; the capsule's own press toggles it, and the edge's 4pt
  // overhang belongs to the drawer's resize handle.
  const surfaceRef = signal<ViewRef | undefined>(undefined);
  const contains = (box: { bounds: { size: { width: number; height: number } }; pagePosition: Point } | null | undefined, at: Point, slop = 0) =>
    Boolean(
      box &&
        at.x >= box.pagePosition.x - slop &&
        at.x <= box.pagePosition.x + box.bounds.size.width &&
        at.y >= box.pagePosition.y &&
        at.y <= box.pagePosition.y + box.bounds.size.height,
    );
  const dismissOutside = async (at: Point) => {
    // A toggle or capsule ref unmounted mid-gesture rejects its measure; that
    // must never swallow the dismissal itself.
    const toggles = Array.from(drawerToggleRefs);
    const [self, capsule, ...toggleBoxes] = await Promise.all([
      untracked(surfaceRef)?.measure().catch(() => null),
      personaCapsuleRef()?.measure().catch(() => null),
      ...toggles.map((node) => node.measure().catch(() => null)),
    ]);
    if (!untracked(personaDrawerVisible) || untracked(docked) || untracked(dragging)) return;
    if (contains(self, at, 5) || contains(capsule, at) || toggleBoxes.some((box) => contains(box, at))) return;
    setPersonaDrawerOpen(false);
  };

  const content = (): JSX.Element => (
    <LayerActive.Provider value={drawerInteractive}>
      <View testID={docked() ? "persona-info-drawer-docked" : "persona-info-drawer-overlay"} class="flex-row items-center justify-between px-3 pb-1 pt-2">
        <IconButton testID="persona-drawer-settings" icon="gear" size="sm" label={tr("Super Agent Settings", "Super Agent 设置")} onPress={openPersonaPanel} />
        <IconButton testID="persona-drawer-close" icon="x" size="sm" label={tr("Close Panel", "关闭面板")} shortcut="mod+shift+i" onPress={() => setPersonaDrawerOpen(false)} />
      </View>
      <Scroll class="min-h-0 flex-1" contentClass="gap-5 px-3 pb-6">
        <View class="items-center gap-2 pt-1">
          <OwnerAvatar personaId={personaId()} size={64} />
          <Text testID="persona-drawer-name" class={`max-w-full truncate ${uiType("lg")} font-semibold text-foreground`}>
            {persona()?.title || info().name}
          </Text>
          <If when={persona()?.description?.trim()}>
            <Text class={`line-clamp-2 text-center ${uiType("xs")} leading-relaxed text-muted-foreground`}>{persona()?.description}</Text>
          </If>
        </View>

        <View class="gap-1">
          <View class="flex-row items-center justify-between pl-2.5">
            <Text class={`${uiType("xs")} font-medium text-subtle`}>{tr("Automations", "自动化")}</Text>
            <IconButton testID="persona-drawer-add" icon="plus" size="sm" label={tr("New Automation", "新建自动化")} onPress={add} />
          </View>
          <If when={automationsPaused()}>
            <BaseButton
              testID="persona-drawer-resume"
              accessibilityLabel={tr("Resume All", "全部恢复")}
              onPress={() => void setAutomationsPaused(false)}
              class={`${uiHeight(28)} flex-row items-center gap-1.5 rounded-lg corner-squircle px-2.5 ${PRESS} ${FOCUS_RING} hover:bg-accent/60`}
            >
              <View class="size-1.5 rounded-full bg-warning" />
              <Text class={`min-w-0 flex-1 truncate ${uiType("xs")} text-muted-foreground`}>{tr("All automations are paused", "全部自动化已暂停")}</Text>
              <Text class={`shrink-0 ${uiType("xs")} font-medium text-foreground`}>{tr("Resume All", "全部恢复")}</Text>
            </BaseButton>
          </If>
          <If
            when={mine().length > 0}
            else={
              <Text testID="persona-drawer-empty" class={`px-2.5 py-1 ${uiType("xs")} text-subtle`}>
                {tf("Ask {name} in chat to watch something for you.", "在对话里让 {name} 帮你盯着点什么。", { name: info().name })}
              </Text>
            }
          >
            <View testID="persona-drawer-automations" class="rounded-xl corner-squircle border-[0.5px] border-hairline p-1">
              <Each of={mine()} key={(trigger) => trigger.id}>
                {(trigger) => <DrawerRow trigger={trigger()} />}
              </Each>
            </View>
          </If>
        </View>

        <If when={info().presetId === "wechat-companion"}>
          {(() => {
            const status = wechatStatus();
            const statusPill = () => {
              if (status.status === "connected") return { text: tr("Connected", "已连接"), tone: "text-success bg-success/10" };
              if (status.status === "expired") return { text: tr("Session expired", "会话已过期"), tone: "text-warning bg-warning/10" };
              return { text: tr("Unlinked", "未连接"), tone: "text-subtle bg-muted" };
            };
            const pill = statusPill();
            return (
              <View class="gap-2 rounded-xl corner-squircle border-[0.5px] border-hairline p-3">
                <View class="flex-row items-center justify-between">
                  <Text class={`${uiType("xs")} font-medium text-subtle`}>{tr("WeChat", "微信")}</Text>
                  <View class={`rounded-full px-2 py-0.5 ${pill.tone}`}>
                    <Text class={`${uiType("2xs")} font-medium`}>{pill.text}</Text>
                  </View>
                </View>
                <If when={status.status === "connected"}>
                  <View class="gap-1.5">
                    <If when={status.pairingCode}>
                      <View class="flex-row items-center gap-2">
                        <Text class={`${uiType("xs")} text-muted-foreground`}>{tr("Pairing code", "配对码")}</Text>
                        <Text class={`font-mono ${uiType("sm")} text-foreground`}>{status.pairingCode}</Text>
                        <IconButton
                          testID="persona-drawer-wechat-reset-pairing"
                          icon="refresh"
                          size="sm"
                          label={tr("Reset pairing code", "重置配对码")}
                          onPress={() => void resetWechatPairing()}
                        />
                      </View>
                    </If>
                    <If when={status.pairedCount !== undefined}>
                      <Text class={`${uiType("xs")} text-muted-foreground`}>
                        {tf("{count} paired account", "{count} 个已配对账户", { count: status.pairedCount ?? 0 })}
                      </Text>
                    </If>
                  </View>
                </If>
                <If when={drawerQrUrl() && drawerQrStatus() === "waiting"}>
                  <View class="items-center gap-2 py-1">
                    <QrCode value={drawerQrUrl()} size={168} label={tr("WeChat login QR code", "微信登录二维码")} />
                    <Text class={`${uiType("2xs")} text-muted-foreground`}>{tr("Scan with WeChat to connect", "用微信扫码连接")}</Text>
                  </View>
                </If>
                <If when={drawerQrStatus() === "expired"}>
                  <Text class={`${uiType("xs")} text-warning`}>{tr("QR code expired. Scan again.", "二维码已过期，请重新扫码。")}</Text>
                </If>
                <If when={drawerQrError()}>
                  <Text class={`${uiType("xs")} text-destructive`}>{drawerQrError()}</Text>
                </If>
                <View class="flex-row gap-2">
                  <If when={status.status !== "connected"}>
                    <BaseButton
                      testID="persona-drawer-wechat-scan"
                      accessibilityLabel={tr("Scan QR code", "扫描二维码")}
                      onPress={() => void startDrawerQrLogin()}
                      class={`${uiHeight(28)} flex-1 flex-row items-center justify-center gap-1.5 rounded-full bg-foreground px-2.5 ${PRESS} ${FOCUS_RING} hover:bg-foreground/90`}
                    >
                      <Icon name="qr" size={13} tone="background" />
                      <Text class={`${uiType("xs")} font-medium text-background`}>{tr("Scan QR", "扫码")}</Text>
                    </BaseButton>
                  </If>
                  <If when={status.status === "connected"}>
                    <BaseButton
                      testID="persona-drawer-wechat-disconnect"
                      accessibilityLabel={tr("Disconnect", "断开连接")}
                      onPress={() => void disconnectWechat()}
                      class={`${uiHeight(28)} flex-1 flex-row items-center justify-center gap-1.5 rounded-lg corner-squircle px-2.5 ${PRESS} ${FOCUS_RING} hover:bg-destructive/10`}
                    >
                      <Icon name="x" size={13} tone="destructive" />
                      <Text class={`${uiType("xs")} font-medium text-destructive`}>{tr("Disconnect", "断开")}</Text>
                    </BaseButton>
                  </If>
                </View>
              </View>
            );
          })()}
        </If>

        <View class="gap-0.5 border-t border-border/60 pt-3">
          <LinkRow testID="persona-drawer-engine" icon="gear" label={tr("Engine", "运行引擎")} detail={runSummary()} onPress={openPersonaPanel} />
          <LinkRow testID="persona-drawer-persona-md" icon="file" label={tr("Persona & rules", "人设与规则")} onPress={() => openFile("PERSONA.md")} />
          <LinkRow testID="persona-drawer-memory" icon="sparkle" label={tr("Memory", "记忆")} detail={memoryDetail()} onPress={() => openPersonaMemory(personaId())} />
        </View>
      </Scroll>
    </LayerActive.Provider>
  );

  return (
    <If
      when={docked()}
      else={
        <View
          ref={(node: ViewRef | undefined) => surfaceRef.set(node)}
          style={{
            position: "absolute",
            top: effectiveTitleBarBottom(),
            bottom: 0,
            right: 0,
            zIndex: 30,
            width: drawerWidth(),
            // Mid-drag the surface is no longer laid, but the sash inside this
            // overlay must stay mounted: hiding it would break a same-drag
            // reopen and strand its window-wide hit shield.
            ...(laid() || dragging() ? {} : { display: "none" }),
          }}
        >
          {/* Clips the right edge only (a slide never spills into a split beside it), leaving the shadow its room on the left. */}
          <View
            class="pointer-events-none"
            style={{ position: "absolute", top: 0, bottom: 0, right: 0, left: -24, paddingLeft: 24, overflow: "hidden", ...(laid() ? {} : { display: "none" }) }}
          >
            <View
              testID="persona-info-drawer"
              class={`h-full w-full flex-col ${OVERLAY_DRAWER_SURFACE} ${personaDrawerVisible() ? "pointer-events-auto" : "pointer-events-none"}`}
              style={{
                opacity,
                transform: [{ translateX: slide }],
                ...(dragging() && platform.os !== "macos" ? undefined : OVERLAY_DRAWER_GLASS()),
              }}
            >
              <If when={laid()}>{content()}</If>
            </View>
          </View>
          {sash()}
          <If when={drawerInteractive() ? surfaceRef() : undefined}>
            {(surface) => <Overlay anchor={surface()} onPressOutside={(e) => void dismissOutside(e.pagePosition)} />}
          </If>
        </View>
      }
    >
      <View class="relative shrink-0" style={{ width: slotOpen() ? drawerWidth() : 0 }}>
        <View class="h-full w-full overflow-hidden">
          <View
            testID="persona-info-drawer"
            class={`relative h-full flex-col border-l border-border bg-background ${personaDrawerVisible() ? "" : "pointer-events-none"}`}
            style={{
              ...(laid() ? {} : { display: "none" }),
              width: drawerWidth(),
              paddingTop: effectiveTitleBarBottom(),
              opacity,
              transform: [{ translateX: slide }],
            }}
          >
            <If when={platform.desktop}>
              <View desktop={{ windowDrag: true }} class="absolute inset-x-0 top-0" style={{ height: effectiveTitleBarBottom() }} />
            </If>
            <If when={laid()}>{content()}</If>
          </View>
        </View>
        {sash()}
      </View>
    </If>
  );
}
