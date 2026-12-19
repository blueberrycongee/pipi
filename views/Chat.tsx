import { Animated, batch, cleanup, computed, createAnimatedValue, effect, Keyboard, keyboardFrame, List, platform, reduceMotion, safeArea, Scroll, signal, Text, untracked, View } from "nsh";
import type { AnimatedValue, JSX, ListRef, MouseEvent, ScrollEvent, Signal, ViewRef, WheelEvent } from "nsh";
import { Button as BaseButton, Popover } from "nsh/base";
import { Menu } from "nsh/desktop";
import { edgeStep, edgeTarget } from "../lib/edge-scroll";
import { basename, tildePath } from "../lib/format";
import { activeLanguage, tr, tf, tp } from "../lib/i18n";
import { collectTranscriptImages, fileUriToPath } from "../lib/media";
import { chatStage, compactLayout, hapticSelection, shortChatKeyboardViewport, topBarHeight, topVeilHeight } from "../lib/layout";
import { glassDuringResize, resizeBurstActive } from "../lib/resize";
import { TRANSCRIPT_HEAD_FADE, transcriptMask } from "../lib/scroll-mask";
import {
  COLD_SETTLE_MAX_MS,
  derivePresentation,
  finishCurtainPhase,
  HIDDEN_CODING_SURFACE_EVICT_MS,
  HIDDEN_SURFACE_EVICT_MS,
  KEEP_ALIVE_CODING_LIMIT,
  KEEP_ALIVE_PARKED_ROW_BUDGET,
  KEEP_ALIVE_PERSONA_LIMIT,
  samePresentationCommit,
  selectSurfaceEvictions,
  SURFACE_SCROLL_ANCHOR_LIMIT,
  SWITCH_ARRIVE_MS,
  SWITCH_LEAVE_MS,
  SWITCH_PATIENCE_MS,
  transitionCurtain,
  type CurtainPhase,
  type StageScreen,
} from "../lib/session-switch";
import { markPacersSeeded } from "../lib/stream-pacer";
import { markVeilsSeeded } from "../lib/veil";
import type { Mood } from "../mascot/geometry";
import { Pip } from "../mascot/Pip";
import { daemonSessionHasLiveWork, type DaemonSession } from "../pi/daemon";
import { mobileUploadState, retryFailedUpload } from "../mobile/attach";
import { MobileComposer } from "../mobile/MobileComposer";
import { Spinner } from "../mobile/kit";
import {
  activeAgent,
  activePersonaCoat,
  activePersonaDescription,
  activePersonaId,
  activePersonaSession,
  answerDialog,
  attachLocalPath,
  availableAgents,
  canStop,
  chooseWorkspace,
  composerAttachments,
  composerDocs,
  composerDraft,
  composerFiles,
  conversationKey,
  copyText,
  currentActivity,
  currentDaemonSession,
  daemonSessionOfId,
  descendantSessionsOf,
  focusComposer,
  hasPendingPersonaBurst,
  headingDaemonSession,
  hasModel,
  hasProbedAgents,
  isAgentNotInstalledFailure,
  isChatFolder,
  isDraftAhead,
  isHydratingTranscript,
  isLeavingSession,
  isPersonaSession,
  isRunning,
  isStopping,
  isSnapshotPending,
  pendingSession,
  isSwitching,
  newSession,
  newSessionInWorkspace,
  pendingDialog,
  personaAvatar,
  personaCoatForDaemonSession,
  personaCoatOf,
  personaDisplayName,
  personaOwnerOfSession,
  personalAgents,
  pipMood,
  placeLabel,
  rankAvailableAgents,
  restartPi,
  scrollToEndTick,
  sendAnchorTick,
  sessionArrivedTick,
  sessionLandedTick,
  sessionState,
  showAgentSettings,
  showSettings,
  sidecarPhase,
  switchAgentHarness,
  transcriptReconcileSilent,
  transcriptReconcileTick,
  transcriptRows,
  activeTranscriptHasEarlier,
  earlierHistoryState,
  hydrateEarlierRows,
  waitingCount,
  wallpaper,
  workspacePath,
  currentView,
} from "../store/app";
import { backend } from "../store/backend";
import { preferredAgentId, readingSize, recentWorkspaces, setPreferredAgentId } from "../store/prefs";
import { isEphemeralWorkspacePath } from "../lib/workspace-path";
import { focusedPane, isSplitOpen } from "../store/split";
import { openNewChatTab } from "../store/tabs";
import { AgentLogo } from "../ui/AgentLogo";
import { Button } from "../ui/Button";
import { GlassPill } from "../ui/Glass";
import { Icon } from "../ui/Icon";
import { MobileSheet } from "../ui/MobileSheet";
import { DURATION, EASING, enterStagger, keepLast, LayerActive, markRowsSeen, popupHiddenStyle, popupLeavingStyle, popupStyle, PATIENCE_MS, Presence, SPRING } from "../ui/motion";
import { motionTraceOn, traceMotion } from "../ui/motion-trace";
import { pushWave } from "../ui/bubble-lag";
import {
  activeThrowFlights,
  invalidateSmsThrowTarget,
  noteThrowContentExtent,
  noteThrowFootEnd,
  noteThrowScrollMetrics,
  noteThrowScrollState,
  notifyThrowComposerLayout,
  registerSmsThrowComposerShrinkListener,
  registerThrowScrollValue,
  resetSmsThrows,
  setThrowPaneSize,
  smsThrowNetDisplacement,
  unregisterThrowScrollValue,
} from "../ui/pip-throw";
import { isSmsWaveRow, pipFollowChange } from "../lib/pip-follow";
import { RollingText } from "../ui/RollingText";
import { StudioMat } from "../ui/StudioMat";
import { tip } from "../ui/Tip";
import { FOCUS_RING, GLASS_REGULAR, LIQUID_GLASS_ANDROID, LIQUID_GLASS_IOS, LIQUID_GLASS_STYLE, LIQUID_GLASS_SURFACE, POPUP, PRESS, PRESS_SCALE } from "../ui/styles";
import { uiHeight, uiMinHeight, uiType } from "../ui/typography";
import { findInChatRows, type ChatFindMatch } from "../lib/find-in-chat";
import { Composer } from "./Composer";
import { createFindController, FindBar, findBarTop } from "./FindBar";
import { hasFormTakeover, hasInlinePrompt } from "./ExtensionDialog";
import { isKnownMissingPath, MediaStreamContext } from "./Media";
import { channelTypeForPreset } from "../lib/persona-presets";
import { healPersonaChannelBinding } from "../store/channels";
import { ChannelSetupBubble, hasChannelSetupBubble } from "./ChannelRegistry";
import { PersonaAvatar } from "./PersonaAvatar";
import { PersonaHeader, personaHeaderClearance } from "./PersonaHeader";
import { PersonaQuestionBubble } from "./PersonaQuestion";
import { pipLiveStatus, PipWorkingFooter, type PipPresenceScope } from "./PipPresence";
import { PipThrowLayer } from "./PipThrowLayer";
import { cachedProseRows, pipBubbleRows, proseRows } from "./Prose";
import {
  type ChatRow,
  type TranscriptPaneScope,
  PRIMARY_TRANSCRIPT_SCOPE,
  enterConversation,
  evictConversation,
  heldActions,
  isTurnClosing,
  onFoldSettled,
  onFoldToggle,
  recallingUserSnapshots,
  replyActions,
  setHorizonPrompt,
  setProcessTurns,
  trackFoldState,
  foldProjectionToken,
  trackRecallingUsers,
  TranscriptRow,
  TranscriptScopeContext,
  turnChoice,
  turnDefault,
  turnSay,
} from "./Rows";
import { HEADER_BAND, HeaderBand, PaneVeil } from "./Wallpaper";
import { TopChrome } from "./TopChrome";
import { DisplayProjector, displayRowIds, displayRowsChangeIndex, stableDisplayRows, type DisplayRow } from "../pi/turns";
import { resolveAnchor } from "../lib/pip-anchors";
import { structuralRowMaterializer } from "../lib/structural-rows";
import { pipLongPressTarget, pipMessageMenu, pipReplyLocate, pipReplyTarget, resetPipInteractionChrome } from "../store/pip-interactions";
import { Reveal } from "../ui/Reveal";
import { MobileBubbleSheetLayer } from "../mobile/BubbleSheet";
import { PipLongPressFocusLayer, PipMessageMenuLayer, PipReplyFocusLayer } from "./PipMessageLayers";
import { SurfaceActiveContext } from "./PipAdornments";
import { resetEditHistories } from "./pip-edit-history";
import { ASSISTANT_VISIBLE_ROW_KINDS, createTailAnchorCounter, FOLLOW_THRESHOLD, footOf, HORIZON_GAP, INPUT_WINDOW_MS, keyboardNetOcclusion, mobileComposerHomeInset, mobileRestFigureOf, RELEASE_SETTLE_MS, restFigureOf, scrollPillBottom, ScrollToBottomPill, type ScrollMode, UPWARD_GUARD_MS } from "./chat-scroll";

/** Floating capsule surface over transcripts and wallpapers: native Liquid Glass on macOS, frosted on Windows, solid on Linux. */
const FLOATING_CAPSULE_SURFACE =
  platform.os === "macos"
    ? "rounded-full border-[0.5px] border-hairline bg-popover/46 shadow-field hover:border-hairline-hover hover:bg-popover/58 active:bg-popover/64 dark:bg-popover/44 dark:shadow-field-dark dark:hover:bg-popover/56 dark:active:bg-popover/62"
    : platform.os === "windows"
      ? "rounded-full border-[0.5px] border-hairline bg-popover/76 shadow-field hover:border-hairline-hover hover:bg-popover/86 active:bg-popover/90 dark:bg-popover/72 dark:shadow-field-dark dark:hover:bg-popover/82 dark:active:bg-popover/86"
      : "rounded-full border-[0.5px] border-hairline bg-popover shadow-field hover:border-hairline-hover hover:bg-muted active:bg-muted";

const FLOATING_CAPSULE_ACTIVE_TINT =
  platform.os === "macos"
    ? "border-hairline-hover bg-popover/58 dark:bg-popover/56"
    : platform.os === "windows"
      ? "border-hairline-hover bg-popover/86 dark:bg-popover/82"
      : "border-hairline-hover bg-muted";

const floatingGlass = () => (platform.os === "linux" ? undefined : glassDuringResize(GLASS_REGULAR));

/** Whether the displayed conversation is actively running. */
function isChatActive() {
  return isRunning() || waitingCount() > 0 || isStopping();
}

/** The active personal-agent elicitation carried inside the conversation stream rather than the composer. */
const personaStreamForm = () => {
  const dialog = pendingDialog();
  return dialog?.method === "form" && isPersonaSession() ? dialog : undefined;
};

/**
 * What the run is doing, in a word or two — when no row says it.
 *
 * The conversation says the work where it happens: the turn's header ("Working
 * 12s"), the step under way ("Reading package.json"), the reply as it is
 * written. Pip stands under them and feels it (`pipMood`); words here that
 * restate the row a line above ("Running read" under "Reading package.json")
 * are the same thing said three times, and the one said worst. So once the run
 * has rows of its own on screen (`said`) the line keeps to Pip — and speaks for
 * what no row says: a wait on the reader or on other sessions, a compaction, a
 * retry, and the moment before the run's first row.
 */
function activityLabel(said: boolean) {
  if (isStopping()) return tr("Stopping…", "正在停止…");
  const dialog = pendingDialog();
  if (dialog?.method === "form") return hasFormTakeover() ? "" : tr("Waiting for your answer", "等待你的回答");
  if (dialog) return tr("Waiting for confirmation", "等待确认");
  // A blocked session is waiting before its dialog replay lands: the daemon's
  // word is earlier than the attach's, and "thinking" would be a lie it tells.
  if ((headingDaemonSession() ?? currentDaemonSession())?.status === "blocked") return tr("Waiting for confirmation", "等待确认");
  if (!isRunning()) {
    const waiting = waitingCount();
    if (waiting > 0) return tp(waiting, "Waiting on {count} session", "Waiting on {count} sessions", "等待 {count} 个会话");
  }
  const activity = currentActivity();
  switch (activity.kind) {
    case "compacting":
      return tr("Compacting context", "正在压缩上下文");
    case "retrying":
      return activity.maxAttempts > 0
        ? tf("Retrying ({attempt} of {maxAttempts})", "正在重试（{attempt}/{maxAttempts}）", {"attempt": activity.attempt, "maxAttempts": activity.maxAttempts})
        : tf("Retrying (attempt {attempt})", "正在重试（第 {attempt} 次）", {"attempt": activity.attempt});
    case "writing":
      return said ? "" : tr("Writing", "正在回复");
    case "tool": {
      if (said) return "";
      const oneLine = activity.name.replace(/\s*\n\s*/g, " ; ").replace(/\s+/g, " ").trim();
      return oneLine ? tf("Running {oneLine}", "正在执行 {oneLine}", {"oneLine": oneLine}) : tr("Working", "正在处理");
    }
    default:
      return said ? "" : tr("Thinking", "正在思考");
  }
}

/** The line under the transcript while Pi works: Pip and what it is doing (the turn's header keeps the time).
 * Reserves a constant 36pt (`h-9`) slot so starting, finishing or celebrating a run never
 * shifts the scroll content height or causes a layout jump at the end of a stream.
 * It is the last thing in the list, so where it stands is where the conversation ends (`anchor`). */
function ActivityLine(props: { anchor?: (node: ViewRef | undefined) => void; said: () => boolean; hostedByTurn: () => boolean; active?: () => boolean }) {
  const isSurfaceActive = () => (props.active ? props.active() : true);
  const reason = () => {
    const activity = currentActivity();
    return activity.kind === "retrying" ? activity.reason : "";
  };
  const label = () => (isSurfaceActive() && isChatActive() ? activityLabel(props.said()) : "");
  // When a live TurnHeaderView already anchors Pip on screen and there is no
  // extra status label to announce, keep this foot slot quietly empty so Pip
  // is never duplicated underneath the running turn.
  const activeHere = () => isSurfaceActive() && ((isChatActive() && (!props.hostedByTurn() || label() !== "")) || pipMood() === "happy");
  const alreadyWorking = untracked(() => activeHere() && transcriptRows().some((row) => row.kind !== "user"));
  const shown = signal(alreadyWorking);
  const opacity = createAnimatedValue(alreadyWorking ? 1 : 0);
  const translateY = createAnimatedValue(alreadyWorking ? 0 : 4);
  let exitTimer: ReturnType<typeof setTimeout> | undefined;
  let wasSurfaceActive = untracked(isSurfaceActive);

  effect(() => {
    const surfaceActive = isSurfaceActive();
    if (!surfaceActive || isLeavingSession()) {
      wasSurfaceActive = surfaceActive;
      clearTimeout(exitTimer);
      void opacity.stop();
      void translateY.stop();
      return;
    }
    const returning = !wasSurfaceActive;
    wasSurfaceActive = true;
    const active = activeHere();
    const reduced = reduceMotion();
    untracked(() => {
      clearTimeout(exitTimer);
      void opacity.stop();
      void translateY.stop();
      if (active) {
        const entering = !shown();
        shown.set(true);
        if (reduced || returning) {
          opacity.set(1);
          translateY.set(0);
        } else if (entering) {
          opacity.set(0);
          translateY.set(4);
          void opacity.keyframes([0, 1], { duration: 160, delay: 45, easing: EASING.entrance });
          void translateY.spring(0, SPRING.snappy);
        } else {
          void opacity.timing(1, { duration: 160, easing: EASING.entrance });
          void translateY.spring(0, SPRING.snappy);
        }
      } else if (shown()) {
        if (reduced || returning) {
          opacity.set(0);
          translateY.set(4);
          shown.set(false);
        } else {
          void opacity.timing(0, { duration: 200, easing: EASING.exit });
          void translateY.timing(3, { duration: 200, easing: EASING.exit });
          exitTimer = setTimeout(() => shown.set(false), 216);
        }
      }
    });
  });

  cleanup(() => {
    clearTimeout(exitTimer);
    void opacity.stop();
    void translateY.stop();
  });

  // The words leave as they came, whole: they keep what they said to the last frame of the fade.
  const shownLabel = keepLast(() => label() || undefined, "");

  return (
    <View ref={(node: ViewRef) => props.anchor?.(node)} class={`${shortChatKeyboardViewport() ? (isChatActive() && activeHere() ? "h-7" : "h-0") : "h-9"} ${chatStage(false)} select-none justify-center overflow-hidden`}>
      <If when={shown()}>
        <View
          class="min-w-0 flex-row items-center gap-2.5 pt-1"
          style={{ opacity, transform: [{ translateY }] }}
          accessibilityState={{ busy: isChatActive() }}
          accessibilityLabel={isChatActive() ? activityLabel(false) : undefined}
        >
          <View class="shrink-0">
            <Pip size={22} mood={pipMood()} />
          </View>
          <Presence show={label() !== ""} scaleFrom={1} duration={160} class="min-w-0 shrink flex-row items-center gap-2.5">
            <RollingText text={() => shownLabel() ?? ""} class={`min-w-0 shrink truncate ${uiType("sm")} text-muted-foreground`} />
            <If when={reason()}>
              <Text class={`min-w-0 flex-1 truncate ${uiType("xs")} text-subtle`}>{reason()}</Text>
            </If>
          </Presence>
        </View>
      </If>
    </View>
  );
}

/**
 * A centered message with Pip: every state the chat can be in before there is a conversation.
 *
 * `around` is the same message with the composer in the middle of it (`HERO`): Pip and the title stand
 * on the composer's top edge and what follows hangs from its lower one. Both are placed from the
 * composer's own box, so the three are one figure whatever the composer grows to.
 */
type PersonaShellSession = Pick<DaemonSession, "id" | "title" | "cwd" | "persona" | "personaId" | "avatar" | "coat" | "description" | "presetId"> &
  Partial<Pick<DaemonSession, "status" | "starting" | "stopping">>;

function Stage(props: {
  title: string | (() => string);
  detail?: string | (() => string | undefined);
  wrapDetail?: boolean;
  size?: number;
  around?: boolean;
  instant?: boolean | (() => boolean);
  mood?: () => Mood;
  persona?: () => boolean;
  personaSession?: () => PersonaShellSession | undefined;
  children?: JSX.Element;
}) {
  const titleText = () => (typeof props.title === "function" ? props.title() : props.title);
  const detailText = () => (typeof props.detail === "function" ? props.detail() : props.detail);
  const mood = () => (props.mood ? props.mood() : pipMood());
  const instant = () => (typeof props.instant === "function" ? props.instant() : props.instant);
  const isPersona = () => (props.persona ? props.persona() : isPersonaSession());
  const avatar = () => (props.personaSession ? props.personaSession()?.avatar : personaAvatar());
  const coat = () => (props.personaSession ? personaCoatOf(props.personaSession()) : activePersonaCoat());
  const instantAtMount = untracked(() => instant());
  const stagger = (step: number) => (instantAtMount ? undefined : enterStagger(step));
  // One Pip in the window listens along at most: with a split open, the focused pane's; under Settings, About's.
  const listening = () => currentView().name !== "settings" && (!isSplitOpen() || focusedPane() === "primary");
  const pip = (
    <If
      when={isPersona()}
      else={
        <View style={stagger(0)}>
          <Pip size={props.size ?? 96} mood={mood()} listening={listening()} />
        </View>
      }
    >
      <View style={stagger(0)}>
        <View testID="persona-welcome-avatar" class="relative size-20 items-center justify-center rounded-full border-[0.5px] border-hairline bg-card shadow-raised">
          <PersonaAvatar avatar={avatar} coat={coat} size={avatar() ? 80 : 56} mood={mood()} still={false} listening={listening()} />
        </View>
      </View>
    </If>
  );
  const words = (
    <View class="max-w-110 items-center gap-1.5" style={stagger(1)}>
      <Text class={`text-center ${uiType("2xl")} font-semibold tracking-tight text-foreground`} role="header">
        {titleText()}
      </Text>
      <If when={detailText()}>
        <Text
          class={
            props.wrapDetail
              ? `max-w-110 text-center ${uiType("sm")} leading-relaxed text-muted-foreground`
              : `max-w-90 truncate text-center ${uiType("sm")} text-subtle`
          }
        >
          {detailText()}
        </Text>
      </If>
    </View>
  );
  if (untracked(() => props.around)) {
    return (
      <>
        {/* 12 under the title and the composer's own 12 over its surface: a group's gap between them. */}
        <View class="absolute inset-x-0 bottom-full items-center gap-6 px-8 pb-3">
          {pip}
          {words}
        </View>
        <If when={props.children}>
          {/* The composer keeps 12 under its surface; add 6 for 18 total breathing room under its shadow. */}
          <View class="absolute inset-x-0 top-full mt-1.5 items-center px-8" style={stagger(2)}>
            <View class="pointer-events-auto items-center gap-6">{props.children}</View>
          </View>
        </If>
      </>
    );
  }
  return (
    <View class={`flex-1 items-center justify-center gap-6 ${platform.desktop && !compactLayout() ? "px-8 pb-28 pt-12" : "px-6 py-4"}`}>
      {pip}
      {words}
      <If when={props.children}>
        <View class="w-full items-center gap-6" style={stagger(2)}>
          {props.children}
        </View>
      </If>
    </View>
  );
}

/** Shared open state so the compact Workspace MobileSheet mounts above the z-10 Composer layer. */
const workspaceSheetOpen = signal(false);

/** The project the new session will run in: its name, underlined as the switcher to another one. */
function WelcomeProject(props: { onActiveChange?: (active: boolean) => void }) {
  const open = signal(false);
  const closing = signal(false);
  const home = backend().home();
  const current = () => workspacePath();
  // Only the folders the person listed. Viewing a session elsewhere (a child
  // run's scratch folder, an unlisted repo) never adds it here; an empty list
  // on first run falls back to the folder already on screen.
  const buildProjects = () => {
    const list = recentWorkspaces();
    if (list.length) return list;
    const active = current();
    return active && !isChatFolder(active) && !isEphemeralWorkspacePath(active) ? [active] : [];
  };
  const shownCurrent = signal(untracked(current));
  const shownProjects = signal<string[]>(untracked(buildProjects));
  effect(() => {
    const active = current();
    const list = buildProjects();
    if (!open() && !closing()) {
      shownCurrent.set(active);
      shownProjects.set(list);
    }
  });
  effect(() => {
    props.onActiveChange?.(open() || closing() || workspaceSheetOpen());
  });
  cleanup(() => props.onActiveChange?.(false));
  const closeAndRun = (action: () => void) => {
    closing.set(true);
    open.set(false);
    workspaceSheetOpen.set(false);
    setTimeout(action, 0);
  };
  const pick = (cwd: string) => {
    hapticSelection();
    closeAndRun(() => void newSessionInWorkspace(cwd));
  };

  const addFolderButton = (touch: boolean) => (
    <BaseButton
      onPress={() => closeAndRun(() => void chooseWorkspace())}
      class={`mt-1 ${
        touch ? "min-h-13 gap-3 rounded-xl px-3 py-2" : `${uiMinHeight(36)} gap-2.5 rounded-md px-2 py-1`
      } flex-row items-center corner-squircle ${PRESS} hover:bg-accent focus-visible:bg-accent active:bg-accent`}
    >
      <Icon name="folderPlus" size={touch ? 18 : 15} tone="muted-foreground" />
      <View class="min-w-0 flex-1">
        <Text class={`truncate ${touch ? "text-md font-medium" : uiType("base")} text-foreground`}>{tr("Add Project Folder…", "添加项目文件夹…")}</Text>
      </View>
    </BaseButton>
  );

  const chatButton = (touch: boolean) => (
    <BaseButton
      selected={isChatFolder(shownCurrent())}
      onPress={() => closeAndRun(() => void openNewChatTab())}
      class={`mt-1 ${
        touch ? "min-h-13 gap-3 rounded-xl px-3 py-2" : `${uiMinHeight(36)} gap-2.5 rounded-md px-2 py-1`
      } flex-row items-center corner-squircle ${PRESS} hover:bg-accent focus-visible:bg-accent active:bg-accent selected:bg-accent/60`}
    >
      <Icon name="message" size={touch ? 18 : 15} tone={isChatFolder(shownCurrent()) ? "foreground" : "muted-foreground"} />
      <View class="min-w-0 flex-1 gap-0.5">
        <Text class={`truncate ${touch ? "text-md font-medium" : uiType("base")} text-foreground`}>{tr("Chat", "闲聊")}</Text>
        <Text class={`truncate ${touch ? "text-sm" : uiType("xs")} text-subtle`}>{tr("No project folder", "不在任何项目里")}</Text>
      </View>
      <View class="w-5 shrink-0 items-center">{isChatFolder(shownCurrent()) ? <Icon name="check" size={touch ? 16 : 14} tone="brand-text" /> : null}</View>
    </BaseButton>
  );

  const projectList = (touch: boolean) => (
    <View>
      <Scroll class="max-h-72" contentClass={touch ? "px-3 pb-2" : undefined}>
        <Each of={shownProjects()} key={(cwd) => cwd}>
          {(cwd) => (
            <BaseButton
              selected={cwd() === shownCurrent()}
              onPress={() => pick(cwd())}
              class={`${
                touch ? "min-h-13 gap-3 rounded-xl px-3 py-2" : `${uiMinHeight(36)} gap-2.5 rounded-md px-2 py-1`
              } flex-row items-center corner-squircle ${PRESS} hover:bg-accent focus-visible:bg-accent active:bg-accent selected:bg-accent/60`}
            >
              <Icon name={cwd() === shownCurrent() ? "folderOpen" : "folder"} size={touch ? 18 : 15} tone={cwd() === shownCurrent() ? "foreground" : "muted-foreground"} />
              <View class="min-w-0 flex-1 gap-0.5">
                <Text class={`truncate ${touch ? "text-md font-medium" : uiType("base")} ${cwd() === shownCurrent() ? "text-foreground" : "text-muted-foreground"}`}>{basename(cwd())}</Text>
                <Text class={`truncate ${touch ? "text-sm" : uiType("xs")} text-subtle`}>{tildePath(cwd(), home)}</Text>
              </View>
              <View class="w-5 shrink-0 items-center">{cwd() === shownCurrent() ? <Icon name="check" size={touch ? 16 : 14} tone="brand-text" /> : null}</View>
            </BaseButton>
          )}
        </Each>
      </Scroll>
      <View class="mx-1 h-px bg-border" />
      {chatButton(touch)}
      {addFolderButton(touch)}
    </View>
  );

  return (
    <If
      when={compactLayout()}
      else={
        <Popover
          open={open()}
          onOpenChange={(e) => {
            if (e.open) {
              closing.set(false);
              shownCurrent.set(untracked(current));
              shownProjects.set(untracked(buildProjects));
            } else {
              closing.set(true);
            }
            open.set(e.open);
          }}
          onClose={() => closing.set(false)}
          placement="bottom"
          align="center"
          offset={8}
          margin={12}
          popupClass={`w-72 p-1 ${POPUP}`}
          popupStyle={popupStyle("bottom", "center")}
          popupStartingStyle={popupHiddenStyle("bottom", "center")}
          popupEndingStyle={popupLeavingStyle("bottom", "center")}
          trigger={
            <BaseButton
              accessibilityLabel={tr("Project this session works in", "会话所在项目")}
              class={`${uiHeight(28)} flex-row items-center gap-1.5 ${PRESS} ${FOCUS_RING} ${
                // Over a wallpaper the words cannot stand on the picture: they get native Liquid Glass, as a capsule.
                wallpaper() ? `${FLOATING_CAPSULE_SURFACE} pl-3 pr-2.5` : "rounded-md corner-squircle px-2 hover:bg-accent"
              }`}
              style={wallpaper() ? floatingGlass() : undefined}
            >
              <Icon name={isChatFolder(current()) ? "message" : "folder"} size={12.5} tone="subtle" />
              <Text class={`max-w-80 truncate ${uiType("sm")} text-muted-foreground`}>{`${activeAgent().name} · ${placeLabel(current())}`}</Text>
              <Icon name="chevronDown" size={11.5} tone="subtle" />
            </BaseButton>
          }
        >
          {projectList(false)}
        </Popover>
      }
    >
      <BaseButton
        accessibilityLabel={tr("Project this session works in", "会话所在项目")}
        hitSlop={!platform.desktop ? 4 : undefined}
        onPress={() => {
          Keyboard.dismiss();
          workspaceSheetOpen.set(true);
        }}
        class={`${!platform.desktop ? "h-10" : "h-9"} max-w-72 flex-row items-center gap-1.5 rounded-full border-[0.5px] border-hairline bg-secondary/75 pl-3.5 pr-3 ${PRESS} ${FOCUS_RING} active:scale-[0.97] active:bg-accent motion-reduce:active:scale-100`}
      >
        <Icon name={isChatFolder(current()) ? "message" : "folder"} size={13} tone="subtle" />
        {/* The capsule is what is capped: a cap on the words alone leaves it as wide as the whole path. A long path keeps its end, the project's own name. */}
        <Text class="min-w-0 shrink truncate text-sm text-muted-foreground" style={{ textOverflow: "ellipsis-start" }}>{`${activeAgent().name} · ${placeLabel(current())}`}</Text>
        <Icon name="chevronDown" size={13} tone="subtle" />
      </BaseButton>
    </If>
  );
}

/** Compact/mobile Workspace switcher sheet mounted at the top of Chat's stacking order. */
function WorkspaceMobileSheet() {
  const home = backend().home();
  const current = () => workspacePath();
  const projects = () => {
    const active = current();
    const rest = recentWorkspaces().filter((path) => path !== active);
    return active ? [active, ...rest] : rest;
  };
  const closeAndRun = (action: () => void) => {
    workspaceSheetOpen.set(false);
    setTimeout(action, 0);
  };
  return (
    <MobileSheet
      open={workspaceSheetOpen()}
      onClose={() => workspaceSheetOpen.set(false)}
      title={tr("Workspace", "工作区")}
      heightClass="h-[52%]"
    >
      <Scroll class="min-h-0 flex-1" contentClass="px-3 pb-2">
        <Each of={projects()} key={(cwd) => cwd}>
          {(cwd) => (
            <BaseButton
              selected={cwd() === current()}
              onPress={() => {
                hapticSelection();
                closeAndRun(() => void newSessionInWorkspace(cwd()));
              }}
              class={`min-h-13 flex-row items-center gap-3 rounded-xl px-3 py-2 corner-squircle ${PRESS} hover:bg-accent focus-visible:bg-accent active:bg-accent selected:bg-accent/60`}
            >
              <Icon name={cwd() === current() ? "folderOpen" : "folder"} size={18} tone={cwd() === current() ? "foreground" : "muted-foreground"} />
              <View class="min-w-0 flex-1 gap-0.5">
                <Text class={`truncate text-md font-medium ${cwd() === current() ? "text-foreground" : "text-muted-foreground"}`}>{basename(cwd())}</Text>
                <Text class="truncate text-sm text-subtle">{tildePath(cwd(), home)}</Text>
              </View>
              <View class="w-5 shrink-0 items-center">{cwd() === current() ? <Icon name="check" size={16} tone="brand-text" /> : null}</View>
            </BaseButton>
          )}
        </Each>
        <View class="mx-1 my-1 h-px bg-border" />
        <BaseButton
          onPress={() => closeAndRun(() => void chooseWorkspace())}
          class={`min-h-12 w-full flex-row items-center gap-3 rounded-xl px-3 py-2 corner-squircle ${PRESS} hover:bg-accent focus-visible:bg-accent active:bg-accent`}
        >
          <Icon name="folderPlus" size={18} tone="muted-foreground" />
          <View class="min-w-0 flex-1">
            <Text class="truncate text-md font-medium text-foreground">{tr("Add Project Folder…", "添加项目文件夹…")}</Text>
          </View>
        </BaseButton>
      </Scroll>
    </MobileSheet>
  );
}

/**
 * The centered hero stage shared across `"starting"` and `"welcome"` so Pip and
 * the stage wrapper stay mounted when the CLI finishes waking up instead of
 * unmounting and replaying `enterStagger` (which flickers the whole center).
 */
function HeroStage(props: {
  mode: () => "welcome" | "starting";
  fading?: () => boolean;
  around?: boolean;
  instant?: boolean | (() => boolean);
  persona?: () => boolean;
  personaSession?: () => PersonaShellSession | undefined;
  personaName?: () => string;
}) {
  const agentName = () => activeAgent().name;
  const isPersona = () => (props.persona ? props.persona() : isPersonaSession());
  const shownPersonaName = () => (props.personaName ? props.personaName() : personaDisplayName());
  const shownPersonaDescription = () => (props.personaSession ? props.personaSession()?.description : activePersonaDescription());
  const slow = signal(false);
  const pickerActive = signal(false);
  let lastMood: Mood = untracked(pipMood);
  const stageMood = (): Mood => {
    if (props.fading?.()) return lastMood;
    lastMood = pipMood();
    return lastMood;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  effect(() => {
    const starting = props.mode() === "starting";
    clearTimeout(timer);
    if (!starting) {
      slow.set(false);
      return;
    }
    timer = setTimeout(() => slow.set(true), SLOW_WAKE_MS);
  });
  cleanup(() => clearTimeout(timer));
  const title = () =>
    props.mode() === "starting"
      ? tf("Waking {agentName}…", "正在唤醒 {agentName}…", {"agentName": agentName()})
      : isPersona()
        ? tf("Hey, I'm {personaDisplayName}.", "嗨，我是 {personaDisplayName}", {"personaDisplayName": shownPersonaName()})
        : isChatFolder(workspacePath())
          ? tr("What's on your mind?", "想聊点什么？")
          : tr("What are we building?", "今天要构建什么？");
  return (
    <Stage
      around={props.around ?? true}
      instant={props.instant}
      title={title}
      detail={() => (props.mode() === "welcome" && isPersona() ? shownPersonaDescription() : undefined)}
      mood={stageMood}
      persona={isPersona}
      personaSession={props.personaSession}
    >
      <If when={Boolean(workspacePath()) && !isPersona() && (props.mode() === "welcome" || pickerActive())}>
        <View class={props.mode() === "welcome" ? "items-center" : "pointer-events-none h-0 overflow-hidden opacity-0"}>
          <WelcomeProject onActiveChange={(on) => pickerActive.set(on)} />
        </View>
      </If>
      <If when={props.mode() === "starting" && slow()}>
        <Text class={`max-w-110 text-center ${uiType("xs")} text-subtle`}>
          {tr(
            "Taking longer than usual — you can restart the agent or start a fresh session.",
            "响应时间较长，你可以重启智能体或开启新会话。",
          )}
        </Text>
        <View class="flex-row flex-wrap justify-center gap-2">
          <Button label={tf("Restart {agentName}", "重启 {agentName}", {"agentName": agentName()})} variant="primary" size="lg" icon="refresh" onPress={() => void restartPi()} />
          <Button label={tr("New session", "新会话")} size="lg" icon="plus" onPress={() => void newSession()} />
        </View>
      </If>
    </Stage>
  );
}

function Connect() {
  const agentName = () => activeAgent().name;
  return (
    <Stage title={tr("Connect a model to begin", "连接模型以开始使用")} detail={tf("{agentName} has no models configured yet.", "{agentName} 尚未配置可用模型。", {"agentName": agentName()})}>
      <Button label={tf("Configure {agentName}", "配置 {agentName}", {"agentName": agentName()})} variant="primary" size="lg" icon="plug" onPress={() => showAgentSettings()} />
    </Stage>
  );
}

const SLOW_WAKE_MS = 5000;

function Waking(props: { around?: boolean }) {
  const agentName = () => activeAgent().name;
  const slow = signal(false);
  const timer = setTimeout(() => slow.set(true), SLOW_WAKE_MS);
  cleanup(() => clearTimeout(timer));
  return (
    <Stage around={props.around} title={tf("Waking {agentName}…", "正在唤醒 {agentName}…", {"agentName": agentName()})} size={80}>
      <If when={slow()}>
        <Text class={`max-w-110 text-center ${uiType("xs")} text-subtle`}>
          {tr(
            "Taking longer than usual — you can restart the agent or start a fresh session.",
            "响应时间较长，你可以重启智能体或开启新会话。",
          )}
        </Text>
        <View class="flex-row flex-wrap justify-center gap-2">
          <Button label={tf("Restart {agentName}", "重启 {agentName}", {"agentName": agentName()})} variant="primary" size="lg" icon="refresh" onPress={() => void restartPi()} />
          <Button label={tr("New session", "新会话")} size="lg" icon="plus" onPress={() => void newSession()} />
        </View>
      </If>
    </Stage>
  );
}

/** Far enough outside the window that a parked surface is ignored by every geometry fast path. */
const HIDDEN_SURFACE_LEFT = -100000;
/** Delay after slow-switch dimming starts before the centered Waiting stage fades in (totals `PATIENCE_MS` from click). */
const WAITING_DELAY_MS = Math.max(0, PATIENCE_MS - SWITCH_PATIENCE_MS);

/**
 * What a session change shows once it has outlasted patience: a destination
 * that lands sooner never passes through it, and one that lands later takes
 * its place as this fades. `around`: the composer stands in the middle of the pane, and so does the wait.
 */
function Waiting(props: { show: boolean; around?: boolean }) {
  const mounted = signal(false);
  const opacity = createAnimatedValue(0);
  let timer: ReturnType<typeof setTimeout> | undefined;
  effect(() => {
    const show = props.show;
    untracked(() => {
      clearTimeout(timer);
      void opacity.stop();
      if (show) {
        mounted.set(true);
        if (reduceMotion()) opacity.set(1);
        else {
          opacity.set(0);
          opacity.keyframes([0, 1], { duration: DURATION.slower, delay: WAITING_DELAY_MS, easing: EASING.signature });
        }
      } else if (mounted()) {
        if (reduceMotion()) return mounted.set(false);
        void opacity.timing(0, { duration: SWITCH_LEAVE_MS, easing: EASING.exit });
        timer = setTimeout(() => mounted.set(false), SWITCH_LEAVE_MS + 10);
      }
    });
  });
  cleanup(() => {
    clearTimeout(timer);
    void opacity.stop();
  });
  return (
    <If when={mounted()}>
      <View class={`absolute inset-0 ${props.show ? "" : "pointer-events-none"}`} style={{ opacity }}>
        <Waking around={props.around} />
      </View>
    </If>
  );
}

export function Failure(props: { title: string; detail: string }) {
  const technicalOpen = signal(false);
  const copied = signal(false);
  const copyDetail = () => {
    void copyText(props.detail);
    copied.set(true);
    setTimeout(() => copied.set(false), 1600);
  };
  const agent = () => activeAgent();
  const agentName = () => agent().name;
  const notInstalled = () => isAgentNotInstalledFailure(agent(), props.detail, hasProbedAgents());
  const alternatives = () => (notInstalled() ? rankAvailableAgents(availableAgents(), agent().id) : []);
  const primaryAlt = () => alternatives()[0];
  const extraAlts = () => alternatives().slice(1, 4);

  const headingTitle = () => {
    if (notInstalled()) {
      return agent().id === "pi"
        ? tr("Pi CLI isn't installed", "Pi CLI 未安装")
        : tf("{name} isn't installed", "{name} 未安装", { name: agentName() });
    }
    return props.title || tf("{agentTitle} could not start", "{agentTitle} 无法启动", { agentTitle: agentName() });
  };

  const subtitle = () =>
    notInstalled() && agent().id === "pi"
      ? tr(
          "pipi doesn't require Pi — you can run any coding agent installed on this device.",
          "pipi 不依赖 Pi——你可以直接使用本机已安装的任意编码智能体。",
        )
      : undefined;

  const startWith = (targetId: string) => {
    const pref = preferredAgentId();
    const prefSpec = availableAgents().find((a) => a.id === pref);
    if (!prefSpec || !prefSpec.available || prefSpec.enabled === false) {
      setPreferredAgentId(targetId);
    }
    void switchAgentHarness(targetId);
  };

  return (
    <Stage title={headingTitle} detail={subtitle} wrapDetail size={80}>
      <View class="w-full max-w-130 items-center gap-2">
        <View class="flex-row items-center gap-2">
          <Button
            testID="failure-technical-toggle"
            label={technicalOpen() ? tr("Hide technical details", "隐藏技术详情") : tr("View technical details", "查看技术详情")}
            stableLabels={[tr("View technical details", "查看技术详情"), tr("Hide technical details", "隐藏技术详情")]}
            variant="ghost"
            size="sm"
            icon={technicalOpen() ? "chevronDown" : "chevronRight"}
            onPress={() => technicalOpen.set(!technicalOpen())}
          />
          <Button
            testID="failure-copy-detail"
            label={copied() ? tr("Copied", "已复制") : tr("Copy details", "复制详情")}
            stableLabels={[tr("Copy details", "复制详情"), tr("Copied", "已复制")]}
            variant="ghost"
            size="sm"
            icon="copy"
            onPress={copyDetail}
          />
        </View>
        <Reveal open={technicalOpen()}>
          <View class="max-h-48 w-full overflow-hidden rounded-lg corner-squircle border border-border bg-sunken p-3" selectable>
            <Text class={`font-mono ${uiType("xs")} leading-relaxed text-muted-foreground`}>{props.detail}</Text>
          </View>
        </Reveal>
      </View>
      <View class="items-center gap-3">
        <View class="flex-row flex-wrap justify-center gap-2">
          <If
            when={notInstalled()}
            else={
              <>
                <Button
                  testID="failure-retry"
                  label={tf("Restart {agentName}", "重启 {agentName}", { agentName: agentName() })}
                  variant="primary"
                  size="lg"
                  icon="refresh"
                  onPress={() => void restartPi()}
                />
                <Button
                  testID="failure-configure-agents"
                  label={tr("Configure Agents…", "配置智能体…")}
                  size="lg"
                  icon="agents"
                  onPress={() => showSettings("agents")}
                />
              </>
            }
          >
            <If
              when={primaryAlt()}
              else={
                <>
                  <Button
                    testID="failure-configure-agents"
                    label={tr("Configure Agents…", "配置智能体…")}
                    variant="primary"
                    size="lg"
                    icon="agents"
                    onPress={() => showSettings("agents")}
                  />
                  <Button
                    testID="failure-retry"
                    label={tf("Retry {name}", "重试 {name}", { name: agentName() })}
                    variant="secondary"
                    size="lg"
                    icon="refresh"
                    onPress={() => void restartPi()}
                  />
                </>
              }
            >
              {(alt) => (
                <>
                  <Button
                    testID="failure-switch-primary"
                    label={tf("Start with {name}", "改用 {name} 启动", { name: alt().name })}
                    variant="primary"
                    size="lg"
                    onPress={() => startWith(alt().id)}
                  />
                  <Button
                    testID="failure-configure-agents"
                    label={tr("Configure Agents…", "配置智能体…")}
                    variant="secondary"
                    size="lg"
                    icon="agents"
                    onPress={() => showSettings("agents")}
                  />
                  <Button
                    testID="failure-retry"
                    label={tf("Retry {name}", "重试 {name}", { name: agentName() })}
                    variant="ghost"
                    size="lg"
                    icon="refresh"
                    onPress={() => void restartPi()}
                  />
                </>
              )}
            </If>
          </If>
        </View>
        <If when={extraAlts().length > 0}>
          <View testID="failure-alt-agents" class="flex-row flex-wrap items-center justify-center gap-1.5">
            <Text class={`${uiType("xs")} text-subtle`}>{tr("Or switch to", "或切换到")}</Text>
            <Each of={extraAlts()} key={(alt) => alt.id}>
              {(alt) => (
                <BaseButton
                  testID={`failure-switch-${alt().id}`}
                  onPress={() => startWith(alt().id)}
                  class={`${uiHeight(26)} flex-row items-center gap-1.5 rounded-full border-[0.5px] border-hairline bg-card/72 px-2.5 ${PRESS} ${PRESS_SCALE} ${FOCUS_RING} hover:bg-accent active:bg-accent`}
                >
                  <AgentLogo id={alt().id} size={13} tone="foreground" />
                  <Text class={`${uiType("xs")} font-medium text-foreground`}>{alt().name}</Text>
                </BaseButton>
              )}
            </Each>
          </View>
        </If>
      </View>
    </Stage>
  );
}

/** How long (ms) a selection drag that has left the pane goes on scrolling after the selection last grew: the button going up out there is not heard. */
const EDGE_BEAT_MS = 250;


/**
 * Where the composer stands while there is no conversation: in the middle of the pane, with the stage
 * around it. The pane's free height is shared out over and under the figure — Pip and the title (`head`),
 * the composer, the project under it (`foot`) — a little more of it under (`rise` to `sink`), so the
 * figure sits just above the middle, where the eye puts the middle.
 */
const HERO = { head: 136, foot: 34, rise: 9, sink: 11 } as const;

/** How the composer travels between the middle of the pane and its foot: as a spring with no bounce in it
 * moves, a little softer than a panel's — it goes a third of the window, and has all but landed in ~550ms. */
const DOCK_SPRING = { stiffness: 260, damping: 32, mass: 0.96 } as const;
const DOCK_FPS = 60;
/** How near its end the travel is over, as a share of the way: a point in some three hundred. */
const DOCK_REST = 1 / 300;
/** How long (ms) the stage the composer leaves takes to fade where it stood. */
const STAGE_OUT_MS = 140;

/**
 * That spring as the native driver runs it, a value per frame from 0 to 1, cut where it has all but landed.
 * The travel plays these frames as keyframes, not the spring itself: over so long a way the driver's spring
 * goes on well after it has stopped on screen (a send kept the app busy for two seconds and more), and
 * nothing that waits for the app to be idle should wait for that. The same frames say where a travel under
 * way has got to.
 */
let dockCurve: number[] | undefined;
function dockFrames() {
  if (!dockCurve) {
    const samples = Animated.sampleSpring({ toValue: 1, ...DOCK_SPRING }, DOCK_FPS);
    const landed = samples.findIndex((at) => Math.abs(1 - at) < DOCK_REST);
    dockCurve = [...samples.slice(0, landed < 0 ? samples.length : landed), 1];
  }
  return dockCurve;
}

type Screen = StageScreen;
/**
 * A floating bubble at the pane's top-right, on the line a sent prompt lands:
 * the reader's own last question, in its own words and in the user bubble's own
 * shape, while that question is out of view — above the top as its reply runs
 * on, or below the bottom while older history is being read. Pressing it lands
 * the view back on the prompt.
 */
function PromptJumpPill(props: {
  visible: boolean;
  prompt: () => { index: number; text: string; images: number; below: boolean } | undefined;
  top: number;
  onPress: () => void;
}) {
  // `Presence` is the standard indicator show/hide; `keepLast` holds the
  // prompt's words through the exit fade instead of blanking its first frame.
  const prompt = keepLast(props.prompt);
  const text = () => (prompt()?.text ?? "").replace(/\s*\n\s*/g, " ").replace(/\s+/g, " ").trim();
  const images = () => prompt()?.images ?? 0;
  const below = () => prompt()?.below ?? false;
  const imageLabel = () => tp(images(), "{count} image", "{count} images", "{count} 张图片");
  return (
    <View class={`pointer-events-none absolute inset-x-0 z-10 ${platform.desktop ? "px-6" : "items-end pr-4"}`} style={{ top: props.top }}>
      <View class={platform.desktop ? `${chatStage(false)} items-end` : "items-end"}>
        <Presence show={props.visible}>
          <If
            when={!platform.desktop}
            else={
              <BaseButton
                onPress={props.onPress}
                accessibilityLabel={below() ? tr("Forward to the last prompt", "前往最后一条提问") : tr("Back to the prompt", "回到上一条提问")}
                tooltip={tip(below() ? tr("Jump to latest prompt", "跳至最新提问") : tr("Jump to prompt", "跳回提问"), undefined, "left")}
                class={`pointer-events-auto ${uiHeight(28)} max-w-44 flex-row items-center gap-1.5 px-3 ${FLOATING_CAPSULE_SURFACE} ${PRESS} ${PRESS_SCALE} ${FOCUS_RING}`}
                style={floatingGlass()}
              >
                <View class={below() ? "rotate-180" : undefined}>
                  <Icon name="arrowUp" size={12} tone="muted-foreground" />
                </View>
                <If when={text()}>
                  <Text class={`min-w-0 shrink truncate ${uiType("xs")} text-foreground`}>{text()}</Text>
                </If>
                <If when={!text() && images() > 0}>
                  <Icon name="image" size={12} tone="muted-foreground" />
                  <Text class={`${uiType("xs")} text-foreground`}>{imageLabel()}</Text>
                </If>
              </BaseButton>
            }
          >
            <View class="pointer-events-auto">
              <GlassPill
                size="sm"
                accessibilityLabel={below() ? tr("Forward to the last prompt", "前往最后一条提问") : tr("Back to the prompt", "回到上一条提问")}
                onPress={props.onPress}
                class="max-w-52"
              >
                <View class={below() ? "rotate-180" : undefined}>
                  <Icon name="arrowUp" size={13} tone="muted-foreground" />
                </View>
                <If when={text()}>
                  <Text maxFontSizeMultiplier={1.35} class="min-w-0 shrink line-clamp-1 text-sm font-medium text-foreground">
                    {text()}
                  </Text>
                </If>
                <If when={!text() && images() > 0}>
                  <Icon name="image" size={13} tone="muted-foreground" />
                  <Text maxFontSizeMultiplier={1.35} class="line-clamp-1 text-sm font-medium text-foreground">
                    {imageLabel()}
                  </Text>
                </If>
              </GlassPill>
            </View>
          </If>
        </Presence>
      </View>
    </View>
  );
}

/** Structural config helper compatible with nsh stage-1 `animated?: boolean` and older types alike. */
function followEndConfig(animated: boolean) {
  return { autoscrollToBottomThreshold: FOLLOW_THRESHOLD, animated };
}

/** The logical parking box of each Keep-Alive surface, exported for headless resize tests. */
export interface ChatSurfaceParking {
  live: boolean;
  hidden: boolean;
  left: number;
  width: number;
  height: number;
  measuredLeft: number;
  measuredWidth: number;
  measuredHeight: number;
}

/** Logical surface geometry: hidden native views are intentionally outside the test engine's visible tree. */
export const chatSurfaceParking = new Map<number, ChatSurfaceParking>();

export const chatResizeMetrics = {
  scrollSamples: 0,
  scrollYReversals: 0,
  contentSizeReversals: 0,
  viewableSamples: 0,
  viewableReversals: 0,
  scrollYs: [] as number[],
  contentSizes: [] as number[],
  viewableFirsts: [] as number[],
};

type ResizeMetricState = { last: number | undefined; direction: -1 | 0 | 1 };
const resizeMetricState = (): ResizeMetricState => ({ last: undefined, direction: 0 });
const scrollYResizeMetric = resizeMetricState();
const contentSizeResizeMetric = resizeMetricState();
const viewableResizeMetric = resizeMetricState();
let resizeMetricsArmed = false;
let resizeMetricsCloseTimer: ReturnType<typeof setTimeout> | undefined;

const resetResizeMetricStates = () => {
  for (const state of [scrollYResizeMetric, contentSizeResizeMetric, viewableResizeMetric]) {
    state.last = undefined;
    state.direction = 0;
  }
  chatResizeMetrics.scrollYs = [];
  chatResizeMetrics.contentSizes = [];
  chatResizeMetrics.viewableFirsts = [];
};

const armResizeMetrics = () => {
  if (resizeMetricsArmed) return;
  resizeMetricsArmed = true;
  resetResizeMetricStates();
};

const noteResizeDirection = (
  state: ResizeMetricState,
  value: number,
  epsilon: number,
  key: "scrollYReversals" | "contentSizeReversals" | "viewableReversals",
) => {
  if (state.last === undefined) {
    state.last = value;
    return;
  }
  const delta = value - state.last;
  if (Math.abs(delta) <= epsilon) return;
  const direction = delta > 0 ? 1 : -1;
  if (state.direction !== 0 && direction !== state.direction) chatResizeMetrics[key]++;
  state.direction = direction;
  state.last = value;
};

const noteChatResizeScroll = (y: number, contentHeight: number, viewportHeight: number) => {
  if (!resizeMetricsArmed && !resizeBurstActive()) return;
  armResizeMetrics();
  chatResizeMetrics.scrollSamples++;
  if (chatResizeMetrics.scrollYs.length < 240) chatResizeMetrics.scrollYs.push(Math.round(y * 10) / 10);
  if (chatResizeMetrics.contentSizes.length < 240) chatResizeMetrics.contentSizes.push(Math.round(contentHeight * 10) / 10);
  const endGap = Math.max(0, contentHeight - viewportHeight - y);
  noteResizeDirection(scrollYResizeMetric, endGap, 0.5, "scrollYReversals");
  noteResizeDirection(contentSizeResizeMetric, contentHeight, 0.5, "contentSizeReversals");
};

const noteChatResizeViewable = (first: number) => {
  if ((!resizeMetricsArmed && !resizeBurstActive()) || first < 0) return;
  armResizeMetrics();
  chatResizeMetrics.viewableSamples++;
  if (chatResizeMetrics.viewableFirsts.length < 240) chatResizeMetrics.viewableFirsts.push(first);
  noteResizeDirection(viewableResizeMetric, first, 0, "viewableReversals");
};

interface SurfaceScrollAnchor {
  scrollMode: ScrollMode;
  distanceFromEnd: number;
  lastY: number | undefined;
  lastDistance: number;
  lastMax: number;
  topRow: number;
  bottomRow: number;
  viewSpan: number;
  lastFootEnd: number;
}

interface KeepAliveSurface {
  key: number;
  persona: boolean;
  settled: ReturnType<typeof signal<boolean>>;
  settleDone: boolean;
  opacity: AnimatedValue;
  scrollFeed: AnimatedValue;
  frozenRows: ChatRow[];
  lockedWidth: number;
  lockedHeight: number;
  lastFootEnd: number;
  scrollMode: Signal<ScrollMode>;
  daemonId: Signal<string | undefined>;
  presence: PipPresenceScope;
  distanceFromEnd: number;
  lastY: number | undefined;
  lastDistance: number;
  lastMax: number;
  topRow: number;
  bottomRow: number;
  viewSpan: number;
  list?: ListRef;
  ending?: ViewRef;
  settleFrame?: number;
  settleFrame2?: number;
  settleTimer?: ReturnType<typeof setTimeout>;
  slimTimer?: ReturnType<typeof setTimeout>;
  restoreScroll: boolean;
}

/** First concrete-row index rewritten by a chat expansion array. */
const chatRowChangeIndexes = new WeakMap<readonly ChatRow[], number>();

function markChatRowsChange(rows: readonly ChatRow[], index: number) {
  chatRowChangeIndexes.set(rows, index);
}

function chatRowsChangeIndex(rows: readonly ChatRow[]): number | undefined {
  return chatRowChangeIndexes.get(rows);
}

/**
 * Incrementally maintains each visible row's owning turn and its order within
 * that turn. Streaming rewrites only the tail, so settled process rows are not
 * recounted or re-inserted into a fresh Map on every delta.
 */
export function processTurnTracker(): (rows: readonly ChatRow[], processOf: ReadonlyMap<string, string>, key: number) => Map<string, { turn: string; at: number }> {
  let lastRows: readonly ChatRow[] | undefined;
  let rowIds: string[] = [];
  let trackedKey = -1;
  const placements = new Map<string, { turn: string; at: number }>();
  return (rows, processOf, key) => {
    const ownerOf = (row: ChatRow): string | undefined =>
      processOf.get(row.id) ?? (row.kind === "prose" || row.kind === "pip-bubble" || row.kind === "actions" ? processOf.get(row.rowId) : undefined);
    if (key !== trackedKey) {
      placements.clear();
      rowIds = [];
      lastRows = undefined;
      trackedKey = key;
    }
    let start = 0;
    const shared = Math.min(rows.length, lastRows?.length ?? 0);
    const hinted = chatRowsChangeIndex(rows);
    if (rows === lastRows && hinted === undefined) return placements;
    if (hinted !== undefined && hinted <= shared) start = hinted;
    else while (start < shared && rows[start] === lastRows![start]) start++;
    for (let at = start; at < rowIds.length; at++) placements.delete(rowIds[at]);
    rowIds.length = start;
    const counts = new Map<string, number>();
    for (let at = start; at < rows.length; at++) {
      const row = rows[at];
      rowIds[at] = row.id;
      const turn = ownerOf(row);
      if (!turn) continue;
      if (!counts.has(turn)) {
        // At most one turn can straddle the rewrite boundary. Recover its
        // already-placed count from the placement map instead of rescanning
        // the settled prefix for every row.
        let before = 0;
        for (let scan = at - 1; scan >= 0; scan--) {
          const prior = placements.get(rowIds[scan]);
          if (!prior || prior.turn !== turn) break;
          before = Math.max(before, prior.at + 1);
        }
        counts.set(turn, before);
      }
      const order = counts.get(turn)!;
      counts.set(turn, order + 1);
      placements.set(row.id, { turn, at: order });
    }
    lastRows = rows;
    return placements;
  };
}

/**
 * Incrementally expands stabilized display rows into the chat's concrete rows.
 * Projection/prose hand the first rewritten display-row index along, so settled
 * prefix rows are neither walked nor re-expanded on every streaming delta. The
 * flat array the list consumes structurally shares that stable prefix.
 */
export function chatRowsExpansion(): (rows: readonly DisplayRow[], lastRowId: string | undefined, persona: boolean, leading?: ChatRow, proseBucket?: number) => ChatRow[] {
  const materialize = structuralRowMaterializer<ChatRow>();
  let lastInput: readonly DisplayRow[] | undefined;
  let lastOutput: ChatRow[] = [];
  let cumulative: number[] = [];
  let lastKey = "";
  let streamingAt = -1;
  /** Where the previous frame's `lastRowId` sat: a new tail row moves the held-actions seat. */
  let prevLastIdx = -1;
  /** The previous frame's `lastRowId` itself: `reuseArrays` rewrites `lastInput` in place, so its slots no longer say what last frame held. */
  let prevLastId: string | undefined;
  return (rows, lastRowId, persona, leading, proseBucket) => {
    const shift = leading ? 1 : 0;
    // `lastRowId` stays out of the key: a tail append moves the seat, which the
    // `prevLastIdx` re-expansion below covers — a key change would re-expand everything.
    const key = `${persona ? 1 : 0}:${leading?.id ?? ""}:${reduceMotion() ? 1 : 0}:${proseBucket ?? ""}`;
    // A streaming text row's pacer reveals more of it on drain ticks without
    // the transcript publishing a new array: the same rows then carry no change
    // hint at all, and only re-entering `proseRows` reads the newly shown text.
    const hinted = displayRowsChangeIndex(rows);
    // Same array is not the same frame: a zero-copy producer rewrites its
    // published array in place, so only a cleared change hint proves the rows
    // still read as they did. Without it a streamed reply's growth stayed out
    // of the list until the run settled and the array was finally handed back
    // as a new one (a reply frozen mid-word, its follow-up turn starting early).
    if (rows === lastInput && key === lastKey && streamingAt < 0 && hinted === undefined && rows.at(-1)?.id === prevLastId) return lastOutput;
    let prefix = 0;
    const shared = Math.min(rows.length, lastInput?.length ?? 0);
    if (key !== lastKey) {
      prefix = 0;
    } else {
      if (rows === lastInput) prefix = Math.min(hinted ?? shared, shared);
      else while (prefix < shared && rows[prefix] === lastInput![prefix]) prefix++;
      // The seat moved to a new tail row: the row it left loses its held
      // actions, so re-expand from where it sat (never before the hint). The
      // clamp never skips the tail row itself, and a seat beyond a shrunken
      // tail cannot strand the prefix out of bounds.
      if (prevLastIdx >= 0 && lastRowId !== prevLastId) prefix = Math.min(prefix, prevLastIdx, Math.max(0, rows.length - 1));
      // Media immediately following a final answer belongs to that answer's
      // action block. If the boundary cuts inside such a run, back up to its
      // text row so the tail rewrite reproduces the same ownership.
      while (prefix > 0 && rows[prefix]?.kind === "media") {
        let owner = prefix - 1;
        while (owner > 0 && rows[owner].kind === "media") owner--;
        const ownerRow = rows[owner];
        if (ownerRow?.kind !== "text" || !ownerRow.final) break;
        prefix = owner;
      }
    }
    // An actively streaming row must re-enter `proseRows` on every pacer drain
    // tick even when nothing else about the frame moved.
    if (streamingAt >= 0) prefix = Math.min(prefix, streamingAt);
    streamingAt = -1;
    const storedPrefixOut = prefix > 0 && cumulative.length >= prefix ? cumulative[prefix - 1] : 0;
    const prefixOut = storedPrefixOut + shift;
    const parts: (readonly ChatRow[])[] = [];
    const nextCumulative = cumulative;
    nextCumulative.length = prefix;
    let count = prefixOut;
    let consumedMediaThrough = -1;
    let seatIdx = -1;
    for (let idx = prefix; idx < rows.length; idx++) {
      const row = rows[idx];
      if (streamingAt < 0 && row.kind === "text" && row.streaming) streamingAt = idx;
      if (row.id === lastRowId) seatIdx = idx;
      const toProse = (textRow: Extract<DisplayRow, { kind: "text" }>) => (proseBucket !== undefined ? proseRows(textRow, proseBucket) : cachedProseRows(textRow));
      let part: readonly ChatRow[];
      if (row.kind !== "text") {
        part = idx <= consumedMediaThrough ? [] : [row];
      } else if (row.pip) {
        part = proseBucket !== undefined ? pipBubbleRows(row, proseBucket) : pipBubbleRows(row);
      } else if (persona) {
        part = toProse(row);
      } else if (row.final) {
        const media: ChatRow[] = [];
        let next = idx + 1;
        while (next < rows.length && rows[next].kind === "media") {
          media.push(rows[next] as ChatRow);
          next++;
        }
        consumedMediaThrough = Math.max(consumedMediaThrough, next - 1);
        part = [...toProse(row), ...media, replyActions(row)];
      } else if (row.id === lastRowId) {
        part = [...toProse(row), heldActions(row)];
      } else {
        part = toProse(row);
      }
      parts.push(part);
      count += part.length;
      nextCumulative[idx] = count - shift;
    }
    const out = materialize(prefixOut, lastOutput, count, (at) => (leading && at === 0 ? leading : lastOutput[at]));
    if (leading) out[0] = leading;
    let outAt = prefixOut;
    for (const part of parts) for (const item of part) out[outAt++] = item;
    markChatRowsChange(out, prefixOut);
    lastInput = rows;
    lastOutput = out;
    cumulative = nextCumulative;
    lastKey = key;
    prevLastIdx = seatIdx >= 0 ? seatIdx : lastRowId === undefined ? -1 : prevLastIdx;
    prevLastId = lastRowId;
    return out;
  };
}

export function MobileActivityPills(props: { voiceActive: boolean; voiceFinishing: boolean }) {
  const pill = `absolute left-1/2 z-20 -translate-x-1/2 flex-row items-center gap-2 rounded-full overflow-hidden px-3 py-1.5 ${LIQUID_GLASS_SURFACE}`;
  const uploadText = () => {
    const upload = mobileUploadState();
    if (upload.name === "failed") return `${tr("Upload failed", "上传失败")} · ${upload.fileName}`;
    if (upload.name === "uploading") return `${tr("Uploading", "正在上传")} ${upload.fileName} · ${upload.progress}%`;
    return "";
  };
  return (
    <>
      <If when={props.voiceActive}>
        <View testID="voice-listening-pill" class={`pointer-events-none bottom-28 ${pill}`} ios={LIQUID_GLASS_IOS} android={LIQUID_GLASS_ANDROID} style={LIQUID_GLASS_STYLE}>
          <Icon name="mic" size={14} tone="brand-text" />
          <Text class="text-sm font-medium text-foreground">
            {props.voiceFinishing ? tr("Finishing…", "正在完成…") : tr("Listening…", "正在聆听…")}
          </Text>
        </View>
      </If>
      <If when={mobileUploadState().name !== "idle"}>
        <View testID="upload-progress-pill" class={`bottom-36 ${pill}`} ios={LIQUID_GLASS_IOS} android={LIQUID_GLASS_ANDROID} style={LIQUID_GLASS_STYLE}>
          <If when={mobileUploadState().name === "failed"} else={<Spinner size={12} />}>
            <Icon name="alert" size={14} tone="destructive" />
          </If>
          <Text class="max-w-56 truncate text-sm font-medium text-foreground">{uploadText()}</Text>
          <If when={mobileUploadState().name === "failed"}>
            <BaseButton
              testID="upload-retry"
              accessibilityLabel={tr("Retry upload", "重试上传")}
              onPress={retryFailedUpload}
              class={`h-7 items-center justify-center rounded-full bg-accent px-2.5 ${PRESS}`}
            >
              <Text class="text-xs font-medium text-accent-foreground">{tr("Retry", "重试")}</Text>
            </BaseButton>
          </If>
        </View>
      </If>
    </>
  );
}

function conversationDisplay() {
  return { projector: new DisplayProjector(), processOf: new Map<string, string>(), stable: stableDisplayRows(), expand: chatRowsExpansion() };
}

/** The main pane: the conversation, or what stands in for it, over the composer. */
export function Chat(props?: { onAttachImage?: () => void; onAttachFile?: () => void; onVoice?: () => void; voiceActive?: () => boolean; topInset?: number; visible?: () => boolean }) {
  let list: ListRef | undefined;
  const surfaceMap = new Map<number, KeepAliveSurface>();
  const displays = new Map<number, ReturnType<typeof conversationDisplay>>();
  const surfaceLru: number[] = [];
  const surfaceKeys = signal<number[]>([]);
  const surfaceAnchors = new Map<number, SurfaceScrollAnchor>();
  let activeSurfaceKey = -1;
  /** What the pane is presenting right now; a cold target may already be mounted underneath it. */
  const presentedSurfaceKey = signal(-1);
  /** First alignment after a hot return must be a same-frame jump, never a smooth end-scroll. */
  const hotAlignKey = signal(-1);
  /**
   * Natural Reading Physics (`ScrollMode`):
   * - `"tail"`: pins cleanly to the end via `maintainVisibleContentPosition`.
   * - `"horizon"`: active after sending a fresh prompt; rides growth from the
   *   bottom until the sent prompt reaches `horizonInset()`, then pauses cleanly
   *   in `"horizon-held"` so long replies are read from the top without yanking.
   * - `"horizon-held"`: pauses at the reading horizon while the reply continues
   *   growing below; never yanks to the end when the run settles.
   * - `"free"`: user scrolled or toggled a fold; user intent always wins
   *   immediately with zero tug-of-war or snap-back jitter.
   */
  const scrollMode = signal<ScrollMode>("tail");
  const bottomFollowing = computed(() => scrollMode() === "tail" || scrollMode() === "horizon");
  const newMessageCount = signal(0);
  const tailCounter = createTailAnchorCounter<{ id: string; kind: string }>((row) => ASSISTANT_VISIBLE_ROW_KINDS.has(row.kind));
  let trackedScrollSessionKey = untracked(conversationKey);
  effect(() => {
    const key = conversationKey();
    const rows = transcriptRows();
    const away = !bottomFollowing();
    const resetting = key !== trackedScrollSessionKey || isLeavingSession() || isSnapshotPending();
    trackedScrollSessionKey = key;
    const next = resetting ? tailCounter.reset(rows) : tailCounter.sync(rows, away);
    if (untracked(newMessageCount) !== next) newMessageCount.set(next);
  });
  // The active surface owns the same mode reactively for its native list; the global signal remains
  // the transient control channel used by the pane's scroll logic while that surface is active.
  effect(() => {
    const mode = scrollMode();
    const surface = surfaceMap.get(activeSurfaceKey);
    if (surface && untracked(surface.scrollMode) !== mode) surface.scrollMode.set(mode);
  });
  effect(() => {
    if (resizeBurstActive()) {
      clearTimeout(resizeMetricsCloseTimer);
      resizeMetricsCloseTimer = undefined;
      armResizeMetrics();
      return;
    }
    if (!resizeMetricsArmed || resizeMetricsCloseTimer) return;
    resizeMetricsCloseTimer = setTimeout(() => {
      resizeMetricsCloseTimer = undefined;
      resizeMetricsArmed = false;
    }, 300);
  });
  cleanup(() => clearTimeout(resizeMetricsCloseTimer));
  const followSuppressed = signal(false);
  let followRestoreTimer: ReturnType<typeof setTimeout> | undefined;
  const releaseFollowSuppression = () => {
    clearTimeout(followRestoreTimer);
    followRestoreTimer = undefined;
    if (untracked(followSuppressed)) followSuppressed.set(false);
    cancelEndGlide();
  };
  // Keep the small-step position maintainer out of the whole animated end
  // glide, not just its first commit frame; each fresh insertion re-arms the
  // quiet window, while a gesture of the reader's immediately hands control back.
  // The window outlasts the native animated end scroll's deceleration (~320–400ms):
  // reopening the maintainer before it rests lets it add a correcting scroll.
  const suppressFollowForGlide = () => {
    followSuppressed.set(true);
    clearTimeout(followRestoreTimer);
    followRestoreTimer = setTimeout(() => {
      followRestoreTimer = undefined;
      followSuppressed.set(false);
    }, 420);
  };
  cleanup(() => clearTimeout(followRestoreTimer));
  const distanceFromEnd = signal(0);
  // Bumped on scroll, row growth, and resize: the reply-focus replica re-measures off this.
  const replyFocusTrack = signal(0);
  const bumpReplyFocusTrack = () => {
    replyFocusTrack.update((n) => n + 1);
  };
  const topRow = signal(-1);
  const bottomRow = signal(-1);
  let viewSpan = -1;
  let measuringTop = false;
  const measureTop = () => {
    // Where the top sits only feeds `promptAway`, which a persona conversation never shows.
    if (measuringTop || isPersonaSession()) return;
    const target = list;
    if (!target) return;
    measuringTop = true;
    void target.measureScrollPosition().then((at) => {
      measuringTop = false;
      if (list === target && at) {
        topRow.set(at.index);
        bottomRow.set(viewSpan < 0 ? -1 : at.index + viewSpan);
      }
    });
  };
  let inputAt = 0;
  let releasedAt = 0;
  let lastUpwardInputAt = 0;
  let isDragging = false;
  let touchScrollActive = false;
  let wheelDirection = 0;
  let lastY: number | undefined;
  let lastDistance = 0;
  let lastScrollDir = 0;
  const activePromptId = signal<string | undefined>(undefined);
  let horizonNode: ViewRef | undefined;
  let checkingHorizon = false;
  effect(() => {
    const id = activePromptId();
    untracked(() => {
      setHorizonPrompt(id, (node) => {
        horizonNode = node;
      });
    });
  });
  cleanup(() => setHorizonPrompt(undefined, () => {}));

  effect(() => {
    healPersonaChannelBinding(activePersonaSession());
  });

  const activeChannelSetup = computed(
    () => hasChannelSetupBubble(activePersonaSession(), transcriptRows().length),
  );
  let held: Screen = "starting";
  const screen = computed<Screen>(() => {
    const phase = sidecarPhase().name;
    if (phase === "failed") return (held = "failed");
    // What is being left stays (steady during the fast disk-snapshot grace, or dimmed if slow)
    // until its successor lands: no state in between passes through.
    if (isLeavingSession() || isSnapshotPending()) return held;
    if (isDraftAhead()) return (held = "welcome");
    if (phase === "starting" || isSwitching() || !sessionState()) return (held = transcriptRows().length ? "transcript" : "starting");
    if (transcriptRows().length || isRunning()) return (held = "transcript");
    if (!hasModel()) return (held = "connect");
    if (activeChannelSetup()) return (held = "transcript");
    return (held = "welcome");
  });
  /** What the pane has committed to present while a cold target settles underneath it. */
  const initialVisualScreen = untracked(screen);
  const settledScreen = signal<Screen>(initialVisualScreen === "transcript" ? "starting" : initialVisualScreen);
  /** Monotonic opacity curtain for slow switches past `SWITCH_PATIENCE_MS`. */
  const curtainPhase = signal<CurtainPhase>("steady");
  const pane = createAnimatedValue(1);
  effect(() => {
    if (motionTraceOn()) traceMotion(() => "chat-pane", { opacity: pane });
  });
  let curtainTimer: ReturnType<typeof setTimeout> | undefined;
  const clearCurtainTimer = () => {
    if (curtainTimer !== undefined) {
      clearTimeout(curtainTimer);
      curtainTimer = undefined;
    }
  };
  /** A target transcript surface that is mounted and laid out, but not yet safe to present. */
  const coldTargetSurface = computed(() => {
    surfaceKeys();
    if (screen() !== "transcript") return undefined;
    const key = conversationKey();
    if (key === presentedSurfaceKey()) return undefined;
    const target = surfaceMap.get(key);
    return target && !target.settled() ? target : undefined;
  });
  const resolveSurfacePersonaSession = (surface: KeepAliveSurface): PersonaShellSession | undefined => {
    if (!surface.persona) return undefined;
    const id = surface.presence.daemonId?.();
    const live = daemonSessionOfId(id);
    if (live?.persona) return live;
    const personaId = surface.presence.personaId?.();
    if (personaId !== undefined) {
      const owned = personalAgents().find((item) => (item.personaId ?? "default") === personaId);
      if (owned) return owned;
    }
    return {
      id: id ?? "",
      title: surface.presence.personaName?.() ?? "Pip",
      cwd: "",
      persona: true,
      personaId,
      avatar: surface.presence.avatar?.(),
      coat: surface.presence.coat?.(),
    };
  };
  let heldWelcomePersona = untracked(isPersonaSession);
  let heldWelcomePersonaSession: PersonaShellSession | undefined = untracked(activePersonaSession);
  let heldWelcomePersonaName = untracked(personaDisplayName);
  const heroLayout = computed(() => platform.desktop && !compactLayout());
  /**
   * Single atomic Presentation Commit driving the entire stage:
   * `HeaderBand`, `PaneVeil`, `TopChrome`, `PersonaHeader`,
   * transcript presentation, `Waiting`, and `Composer`.
   */
  const presentation = computed(
    () => {
      surfaceKeys();
      const settled = settledScreen();
      const curtain = curtainPhase();
      const leaving = isLeavingSession();
      const snap = isSnapshotPending();
      const coldPending = coldTargetSurface() !== undefined;
      const targetDaemon = pendingSession() ? headingDaemonSession() : currentDaemonSession();
      const targetPersonaSessionNow = targetDaemon?.persona ? targetDaemon : activePersonaSession();
      const targetPersona = Boolean(targetPersonaSessionNow);
      const targetPersonaName = targetPersonaSessionNow?.title ?? personaDisplayName();
      const targetWorking = Boolean(
        canStop() ||
          (curtain === "veiled" &&
            (daemonSessionHasLiveWork(targetDaemon) ||
              (targetDaemon ? descendantSessionsOf(targetDaemon.id).some((item) => daemonSessionHasLiveWork(item)) : false))),
      );
      if ((settled === "welcome" || settled === "starting") && !snap && !coldPending) {
        heldWelcomePersona = targetPersona;
        heldWelcomePersonaSession = targetPersonaSessionNow;
        heldWelcomePersonaName = targetPersonaName;
      }
      const presented = surfaceMap.get(presentedSurfaceKey());
      const presentedSurface = presented
        ? {
            key: presented.key,
            persona: presented.persona,
            daemonId: presented.presence.daemonId?.(),
            personaSession: resolveSurfacePersonaSession(presented),
            personaName: resolveSurfacePersonaSession(presented)?.title ?? presented.presence.personaName?.() ?? personaDisplayName(),
            working: presented.presence.active?.() ?? false,
          }
        : undefined;
      return derivePresentation<PersonaShellSession>({
        settledScreen: settled,
        curtain,
        leaving,
        snapPending: snap,
        coldTargetPending: coldPending,
        heroLayout: heroLayout(),
        presentedSurface,
        targetPersona,
        targetPersonaSession: targetPersonaSessionNow,
        targetPersonaName,
        targetWorking,
        heldWelcomePersona,
        heldWelcomePersonaSession,
        heldWelcomePersonaName,
      });
    },
    { equals: samePresentationCommit },
  );
  const transcriptLayerVisible = () => presentation().transcriptLayerVisible;
  const visualPersona = () => presentation().persona;
  const visualPersonaSession = () => presentation().personaSession;
  const visualPersonaName = () => presentation().personaName;
  const visualWorking = () => presentation().working;

  const isTargetCommitted = (): boolean => {
    const on = untracked(screen);
    if (untracked(settledScreen) !== on) return false;
    if (on !== "transcript") return true;
    const key = untracked(conversationKey);
    if (untracked(presentedSurfaceKey) !== key) return false;
    return surfaceMap.get(key)?.settleDone === true;
  };
  const syncCurtain = () => {
    const action = transitionCurtain(untracked(curtainPhase), {
      leaving: untracked(isLeavingSession),
      targetCommitted: isTargetCommitted(),
      reducedMotion: untracked(reduceMotion),
    });
    if (action.kind === "none") return;
    clearCurtainTimer();
    void pane.stop();
    curtainPhase.set(action.phase);
    if (action.immediate) {
      pane.set(action.toOpacity);
      return;
    }
    const duration = action.kind === "dim" ? SWITCH_LEAVE_MS : SWITCH_ARRIVE_MS;
    const easing = action.kind === "dim" ? EASING.exit : EASING.entrance;
    void pane.timing(action.toOpacity, { duration, easing });
    const expectedPhase = action.phase;
    curtainTimer = setTimeout(() => {
      curtainTimer = undefined;
      if (untracked(curtainPhase) === expectedPhase) {
        curtainPhase.set(finishCurtainPhase(expectedPhase));
      }
    }, duration + 16);
  };
  cleanup(() => {
    clearCurtainTimer();
    void pane.stop();
  });

  const trackProcessRows = processTurnTracker();
  let shown: ChatRow[] = [];
  let shownKey = -1;
  let enteredKey = -1;
  const ensureEntered = (key: number) => {
    if (enteredKey === key) return;
    enteredKey = key;
    untracked(() => {
      enterConversation(key);
      const seenIds = displayRowIds(transcriptRows());
      markRowsSeen(seenIds);
      markPacersSeeded(seenIds);
      markVeilsSeeded(seenIds);
    });
  };
  const displayRows = computed<ChatRow[]>(() => {
    const key = conversationKey();
    if ((isLeavingSession() || isSnapshotPending()) && shownKey === key && shown.length > 0) return shown;
    ensureEntered(key);
    trackFoldState();
    trackRecallingUsers();
    let display = displays.get(key);
    if (!display) displays.set(key, (display = conversationDisplay()));
    const { projector, processOf, stable, expand } = display;
    const projected = projector.project(
      transcriptRows(),
      isChatActive(),
      {
        chosen: turnChoice,
        said: turnSay,
        byDefault: turnDefault,
        keepMounted: isTurnClosing,
      },
      processOf,
      { cwd: workspacePath(), home: backend().home(), persona: isPersonaSession(), lang: activeLanguage() },
      { foldsToken: foldProjectionToken(), reuseArrays: true },
    );
    let merged = projected;
    const snapEntries = Object.entries(recallingUserSnapshots());
    if (snapEntries.length > 0) {
      const existingIds = new Set(merged.map((row) => row.id));
      const missing = snapEntries.filter(([id]) => !existingIds.has(id));
      if (missing.length > 0) {
        merged = [...merged];
        for (const [, snap] of missing) {
          const afterIdx = snap.prevId ? merged.findIndex((row) => row.id === snap.prevId) : -1;
          if (afterIdx >= 0) merged.splice(afterIdx + 1, 0, snap.row);
          else merged.push(snap.row);
        }
      }
    }
    const watching = bottomFollowing();
    // The actions row's seat sits under a text row only while it trails the
    // conversation — the one that can still become the reply. A text row with
    // rows after it (the next step's call, a queued send) is mid-turn
    // commentary: a seat there stands as a blank line among the steps. The seat
    // never leaves before a next text row takes it (one commit: a seat lost and
    // a seat gained is no height at all), so no seat's leaving ever pulls the
    // rows around it.
    const stabilized = stable(merged);
    const lastRowId = merged.at(-1)?.id;
    const rows = expand(stabilized, lastRowId, isPersonaSession(), activeTranscriptHasEarlier() ? { kind: "earlier", id: `earlier:${key}:${earlierHistoryState()}` } : undefined);
    const visibleRows = rows;
    // The rows a turn's fold shows, in order (commentary is a row per block, each the turn's its reply is).
    setProcessTurns(trackProcessRows(visibleRows, processOf, key));
    // The same rows are the same list: an event that changed nothing on screen reaches the list as nothing.
    if (key === shownKey && watching && visibleRows.length === shown.length) {
      // Structural sharing proves the settled prefix. Only the rewritten tail
      // ever needs an object comparison; unchanged frames carry no rewrite hint.
      const rewriteAt = chatRowsChangeIndex(visibleRows) ?? visibleRows.length;
      let unchanged = true;
      for (let at = rewriteAt; at < visibleRows.length; at++) {
        if (visibleRows[at] !== shown[at]) {
          unchanged = false;
          break;
        }
      }
      if (unchanged) {
        const liveSurface = surfaceMap.get(key);
        if (liveSurface) liveSurface.frozenRows = shown;
        return shown;
      }
    }
    shownKey = key;
    shown = visibleRows;
    const liveSurface = surfaceMap.get(key);
    if (liveSurface) liveSurface.frozenRows = visibleRows;
    return visibleRows;
  });

  /**
   * The run has rows of its own on screen — its header, its steps, its reply — so the conversation says
   * what it is doing and Pip's line need not. Not "a row is live": the answer once known, no row is, yet
   * the run is not settled, and words would pop in under a finished reply for the frames in between.
   * Before the run's first row the last thing said is still the reader's own message.
   */
  const hasRunningTurn = computed(() => {
    const rows = displayRows();
    for (let at = rows.length - 1; at >= 0; at--) {
      if (rows[at].kind === "turn") return Boolean((rows[at] as Extract<ChatRow, { kind: "turn" }>).running);
    }
    return false;
  });

  // The list itself reports an approach to its start one viewport before the
  // wall (and again after each prepended page that leaves the reader there).
  // Row-index effects fire only after the sentinel is already visible, so the
  // gesture never has to hit row zero for history to arrive.
  const loadEarlierAtStart = () => {
    if (untracked(resizeBurstActive)) return;
    if (!activeTranscriptHasEarlier() || earlierHistoryState() !== "idle") return;
    void hydrateEarlierRows();
  };

  // Streaming growth, folds, and version edits resize rows without firing scroll events.
  effect(() => {
    displayRows();
    untracked(bumpReplyFocusTrack);
  });

  const liveRowShown = computed(() => {
    const rows = displayRows();
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i];
      if (row.kind !== "user") return true;
      // Messages waiting in the queue trail the end; they are not what the run is answering.
      if (!row.queued) return false;
    }
    return false;
  });

  /**
   * The last prompt sent, while it is out of view — the bubble's only subject.
   * Above the viewport's top while its reply is being read, or below the bottom
   * while older history is being read (`below`).
   */
  const promptAway = computed(() => {
    // A personal conversation is one continuous thread: there is no task's
    // question to jump back to, and the bubble is never offered there.
    if (isPersonaSession()) return undefined;
    const top = topRow();
    if (top < 0) return undefined;
    const mode = scrollMode();
    const activeId = activePromptId();
    const rows = displayRows();
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i];
      if (row.kind !== "user") continue;
      if (mode === "horizon-held" && row.id === activeId) return undefined;
      if (i < top) return { index: i, text: row.text, images: row.images, below: false };
      const bottom = bottomRow();
      // Below is only real where the scroll says the view left the end: a stale
      // range report (a `viewSpan` measured on other rows) can put the last rows
      // out of view while the offset still sits on the end.
      if (bottom >= 0 && i > bottom && distanceFromEnd() > FOLLOW_THRESHOLD) return { index: i, text: row.text, images: row.images, below: true };
      return undefined;
    }
    return undefined;
  });

  const horizonInset = () =>
    (platform.desktop ? untracked(() => topVeilHeight(visualPersona())) : untracked(topBarHeight)) + (props?.topInset ?? 0) + HORIZON_GAP;

  /** Back to that prompt: it lands just under the title bar's reading horizon. */
  const jumpToPrompt = () => {
    const target = untracked(promptAway);
    if (!target) return;
    disengageFollow(false);
    inputAt = Date.now();
    list?.scrollToIndex({ index: target.index, viewPosition: 0, viewOffset: horizonInset(), animated: !untracked(reduceMotion) });
  };

  // A quote preview's press brings the message it answers back into view, without following the tail again.
  effect(() => {
    const request = pipReplyLocate();
    if (!request) return;
    untracked(() => {
      const resolved = resolveAnchor(transcriptRows(), request.target);
      if (!resolved.displayId) return;
      const index = displayRows().findIndex((row) => row.id === resolved.displayId);
      if (index < 0) return;
      disengageFollow(false);
      inputAt = Date.now();
      list?.scrollToIndex({ index, viewPosition: 0.35, animated: !untracked(reduceMotion) });
    });
  });

  const find = createFindController<ChatFindMatch>({
    target: "primary-chat",
    search: (query) =>
      findInChatRows(displayRows(), query, {
        lang: activeLanguage(),
        isExpanded: (id) => PRIMARY_TRANSCRIPT_SCOPE.folds.isOpen(id, false),
      }),
    onJump: (match) => {
      disengageFollow(false);
      inputAt = Date.now();
      list?.scrollToIndex({ index: match.index, viewPosition: 0.5, animated: !untracked(reduceMotion) });
    },
    onRestoreFocus: () => focusComposer(),
  });

  const primaryTranscriptScope: TranscriptPaneScope = {
    ...PRIMARY_TRANSCRIPT_SCOPE,
    findMatchOf: find.matchOf,
  };

  let prevFindConvKey = untracked(conversationKey);
  effect(() => {
    const key = conversationKey();
    const inChat = currentView().name === "chat";
    untracked(() => {
      if (key !== prevFindConvKey) {
        prevFindConvKey = key;
        if (find.open()) find.close(false);
      } else if (!inChat && find.open()) {
        find.close(false);
      }
    });
  });

  const failure = () => {
    const phase = sidecarPhase();
    return phase.name === "failed" ? phase : { title: "", detail: "" };
  };

  /**
   * Where the composer stands. A conversation docks it at the pane's foot. On
   * desktops, with no conversation yet, the composer stands in the middle with
   * the stage around it (`HERO`). On phones, the composer always stays docked
   * at the bottom where thumbs rest (and where opening the keyboard never shoves
   * the welcome figure off the top of the screen), while the welcome stage
   * centers cleanly in the open canvas above it.
   */
  const hero = computed(() => presentation().hero);
  /** The composer's offset from where it is laid out: zero but while it travels. */
  const slide = createAnimatedValue(0);
  /** The stage's offset from the composer's layout: zero around it, and the way back up once it has left. */
  const stand = createAnimatedValue(0);
  const stageFade = createAnimatedValue(1);
  /** The stage around the composer: the screen's while it stands in the middle, and that one still while it fades. */
  const stage = signal<Screen | undefined>(untracked(hero) ? untracked(screen) : undefined);
  /** Suppresses `Stage` enter-stagger when switching directly into an empty session or persona. */
  const heroInstant = signal(false);
  const stageInset = () => platform.desktop && isSplitOpen() ? 20 : 24;
  let paneWidth = 0;
  let paneHeight = 0;
  const viewHeight = signal(0);
  /** Remembered resting composer figure height per mode, so switching predicts the exact foot on Frame 0. */
  const figureCoding = signal(0);
  const figurePersona = signal(0);
  const composerHomeInset = () => (platform.desktop ? 0 : mobileComposerHomeInset(safeArea().bottom, keyboardFrame().height));
  const exactRestFigure = (persona: boolean) => (platform.desktop ? restFigureOf(persona, readingSize()) : mobileRestFigureOf(persona, readingSize(), true));
  const restingFigure = (persona: boolean) => (persona ? figurePersona() : figureCoding()) || exactRestFigure(persona);
  /** The composer's latest measured figure is valid only while its mode still matches. */
  const composerMeasuredHeight = signal(0);
  let composerMeasuredMode: "coding" | "persona" | undefined;
  const figureFor = (persona: boolean) => {
    const mode = persona ? "persona" : "coding";
    return composerMeasuredMode === mode && composerMeasuredHeight() > 0 ? composerMeasuredHeight() : restingFigure(persona);
  };
  /** Target-surface figure: the cold surface measures against the mode it will reveal with. */
  const figure = () => figureFor(isPersonaSession()) + composerHomeInset();
  /** Presented-shell figure: chrome stays with the held old surface until the atomic flip. */
  const visualFigure = () => figureFor(visualPersona()) + composerHomeInset();
  cleanup(registerSmsThrowComposerShrinkListener((shrink) => {
    if (!untracked(isPersonaSession) || shrink <= 0) return;
    composerMeasuredHeight.update((current) => Math.max(0, current - shrink));
  }));
  let heroFigure = 0;
  /** How far the pane goes on under the composer in the middle, as laid out: the way down to the dock. */
  let drop = 0;
  /** The same before it is laid out, for the way up: the lower spacer's share of the free height. */
  const dropAhead = () => HERO.foot + (Math.max(0, paneHeight - untracked(figure) - HERO.head - HERO.foot) * HERO.sink) / (HERO.rise + HERO.sink);
  /** The travel under way, to start the next one from where this one has got to. */
  let travel: { from: number; at: number } | undefined;
  const slideNow = () => {
    if (!travel) return 0;
    const frames = dockFrames();
    const frame = Math.round(((Date.now() - travel.at) / 1000) * DOCK_FPS);
    return frame < frames.length ? travel.from * (1 - frames[frame]) : 0;
  };
  let stageTimer: ReturnType<typeof setTimeout> | undefined;
  let wasHero = untracked(hero);
  let wasLeaving = untracked(isLeavingSession);
  effect(() => {
    const middle = hero();
    const on = presentation().stage;
    const leaving = isLeavingSession();
    untracked(() => {
      // The pane was dimmed out for a change that has now landed: its stage is not there to fade.
      const dimmedOut = wasLeaving || curtainPhase() !== "steady";
      wasLeaving = leaving;
      if (middle && (on === "welcome" || on === "starting")) {
        clearTimeout(stageTimer);
        heroInstant.set(isSwitching());
        stage.set(on);
      }
      if (middle === wasHero) return;
      wasHero = middle;
      const instant = reduceMotion() || isSwitching();
      const way = middle ? dropAhead() : drop || dropAhead();
      const from = slideNow() + (middle ? way : -way);
      // Sending a multi-line draft or attachment from Welcome clears the composer in the same frame it docks:
      // compensate `stand` by the composer's height drop so `bottom-full` hero content stays pinned while fading out.
      const restFigure = exactRestFigure(isPersonaSession());
      const shrink = !middle && heroFigure > restFigure && !composerDraft() && !composerAttachments().length && !composerDocs().length && !composerFiles().length ? heroFigure - restFigure : 0;
      travel = undefined;
      // Up: the stage is where it will be, and the composer comes to it. Down: it stays where it was.
      stand.set(middle ? 0 : -(way + shrink));
      void slide.stop();
      if (instant) {
        slide.set(0);
        queueMicrotask(notifyThrowComposerLayout);
      } else {
        const mine = (travel = { from, at: Date.now() });
        // Set first: the layout changes in this turn, and so must where the composer is drawn.
        slide.set(from);
        const frames = dockFrames();
        void slide
          .keyframes(
            frames.map((at) => from * (1 - at)),
            { duration: ((frames.length - 1) * 1000) / DOCK_FPS, easing: "linear" },
          )
          .then(() => {
            if (travel === mine) travel = undefined;
            notifyThrowComposerLayout();
          });
      }
      if (middle) return;
      void stageFade.stop();
      if (instant || dimmedOut) return stage.set(undefined);
      stageFade.set(1);
      void stageFade.timing(0, { duration: STAGE_OUT_MS, easing: EASING.exit });
      stageTimer = setTimeout(() => stage.set(undefined), STAGE_OUT_MS + 10);
    });
  });
  cleanup(() => {
    clearTimeout(stageTimer);
    void slide.stop();
    void stageFade.stop();
  });

  const disengageFollow = (upward = false) => {
    endSettleEpoch++;
    endSettlePasses = 0;
    cancelReturnToBottom();
    releasedAt = Date.now();
    if (upward) lastUpwardInputAt = releasedAt;
    if (untracked(scrollMode) !== "free") scrollMode.set("free");
  };

  const checkHorizon = () => {
    if (checkingHorizon || untracked(scrollMode) !== "horizon" || !untracked(isRunning)) return;
    if (isDragging || Date.now() - inputAt <= INPUT_WINDOW_MS || Date.now() - lastUpwardInputAt <= UPWARD_GUARD_MS) return;
    const targetList = list;
    const targetNode = horizonNode;
    if (!targetList || !targetNode) return;
    checkingHorizon = true;
    void Promise.all([targetList.measure(), targetNode.measure(), ending?.measure()]).then(([frame, pBox, end]) => {
      checkingHorizon = false;
      if (list !== targetList || horizonNode !== targetNode) return;
      if (untracked(scrollMode) !== "horizon" || !untracked(isRunning)) return;
      if (isDragging || Date.now() - inputAt <= INPUT_WINDOW_MS || Date.now() - lastUpwardInputAt <= UPWARD_GUARD_MS) return;
      if (!frame || !pBox || frame.bounds.size.height <= 0) return;
      const pad = untracked(foot).end;
      const frameBottom = frame.pagePosition.y + frame.bounds.size.height;
      if (end && end.pagePosition.y + end.bounds.size.height + pad < frameBottom - 24) return;
      const hTop = frame.pagePosition.y + horizonInset();
      const readableBottom = frameBottom - pad;
      const readableH = Math.max(120, readableBottom - hTop);
      const pTop = pBox.pagePosition.y;
      const pBottom = pTop + pBox.bounds.size.height;
      const reached = pBox.bounds.size.height <= readableH * 0.4 ? pTop <= hTop + 24 : pBottom <= hTop + readableH * 0.32;
      if (reached) {
        endSettleEpoch++;
        endSettlePasses = 0;
        scrollMode.set("horizon-held");
        if (pTop < frame.pagePosition.y + untracked(topBarHeight) + (props?.topInset ?? 0) + 4) {
          const promptId = untracked(activePromptId);
          const promptIdx = promptId ? untracked(displayRows).findIndex((r) => r.id === promptId) : -1;
          if (promptIdx >= 0) {
            // The ride overshot the line — a mount pushed the prompt past the
            // horizon before this measure landed. Glide it back onto the line:
            // an un-animated correction here is a hard jump in the middle of
            // the bubble's own rise.
            targetList.scrollToIndex({ index: promptIdx, viewPosition: 0, viewOffset: horizonInset(), animated: !untracked(reduceMotion) });
          }
        }
        measureEnd();
        measureTop();
      }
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
    if (e.delta.y > 0.1 && untracked(scrollMode) === "horizon-held") {
      scrollMode.set("free");
    }
  };

  const onDragStart = () => {
    releaseFollowSuppression();
    isDragging = true;
    touchScrollActive = !platform.desktop;
    wheelDirection = 0;
    // A drag is the reader taking the transcript, even before its first point
    // of movement proves a direction; the pin can reattach when they come back.
    disengageFollow(false);
    inputAt = Date.now();
    endSettleEpoch++;
    endSettlePasses = 0;
  };

  const onMomentumStart = () => {
    inputAt = Date.now();
    if (!platform.desktop) touchScrollActive = true;
  };

  const onDragEnd = () => {
    isDragging = false;
    inputAt = Date.now();
    const now = Date.now();
    const reattachThreshold = isChatActive() ? 24 : FOLLOW_THRESHOLD;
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
    const max = Math.max(0, e.contentSize.height - e.size.height);
    noteChatResizeScroll(y, e.contentSize.height, e.size.height);
    noteThrowScrollMetrics(y, e.contentSize.height, e.size.height);
    const distance = Math.max(0, e.contentSize.height - (y + e.size.height));
    const now = Date.now();
    const movedWithinContent = lastY !== undefined && lastY >= 0 && lastY <= lastMax + 0.5 && Math.abs(max - lastMax) <= 0.5;

    if (now - inputAt < INPUT_WINDOW_MS) {
      if (movedWithinContent && lastY !== undefined && Math.abs(y - lastY) > 0.5) {
        lastScrollDir = y < lastY ? -1 : 1;
      }
      if (
        untracked(bottomFollowing) &&
        ((isDragging && wheelDirection <= 0) || (!platform.desktop && touchScrollActive) || untracked(selecting)) &&
        movedWithinContent && lastY !== undefined && y < lastY - 0.5 && distance > lastDistance + 0.5
      ) {
        disengageFollow(true);
      } else if (untracked(scrollMode) === "horizon-held" && movedWithinContent && lastY !== undefined && Math.abs(y - lastY) > 0.5) {
        releasedAt = now;
        if (y < lastY - 0.5) lastUpwardInputAt = now;
        scrollMode.set("free");
      } else if (!untracked(bottomFollowing) && lastY !== undefined && (y > lastY + 0.5 || (wheelDirection > 0 && distance <= 2))) {
        const reattachThreshold = isChatActive() ? 24 : 40;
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
    if (untracked(visualPersona)) bumpReplyFocusTrack();

    if (untracked(scrollMode) === "horizon") checkHorizon();

    if (endSettlePasses > 0) {
      endSettlePasses--;
      if (untracked(bottomFollowing) && !isDragging && now - inputAt > INPUT_WINDOW_MS && Math.abs(distance) > 1) {
        list?.scrollTo({ y: Math.max(0, e.contentSize.height - e.size.height), animated: false });
      }
    }
    measureTop();
  };
  const onInput = () => {
    inputAt = Date.now();
  };

  /**
   * A selection dragged to an edge of what can be read — the title bar's band above, the composer's top
   * below — scrolls the conversation on (`lib/edge-scroll.ts`), as text does everywhere. The platform's own
   * autoscroll looks for a scroll view around the selectable view, and here the list is inside it, under a
   * frame that goes on behind both edges: so the pane does it. The pane listens to the mouse only while a
   * selection is being made (the selection changing says so; the button up, or a move without it, ends it),
   * and each frame the pointer rests in an edge the list moves by a step, as the reader's own scroll: up
   * releases the view, down to the end follows again. The platform extends the selection as the pointer
   * moves, not as the text moves under it: held still, the highlight catches up on the next move.
   */
  const selecting = signal(false);
  let selected = "";
  let selectedAt = 0;
  /** Where the pressed pointer is down the pane, once it has moved; and whether that is where it left it. */
  let pointerY: number | undefined;
  let pointerOut = false;
  let lastMax = 0;
  let edgeFrame: number | undefined;
  let edgeAt = 0;
  let edgeFrom: number | undefined;
  let edgeAim: number | undefined;
  let edgeAsking = false;
  const edgeRest = () => {
    edgeAt = 0;
    edgeFrom = edgeAim = undefined;
  };
  const edgeTick = () => {
    edgeFrame = undefined;
    if (!untracked(selecting) || pointerY === undefined) return edgeRest();
    const top = untracked(topBarHeight);
    const bottom = paneHeight - untracked(visualFigure);
    const step = edgeStep(pointerY, top, bottom);
    if (!step || (pointerOut && Date.now() - selectedAt > EDGE_BEAT_MS)) return edgeRest();
    edgeFrame = requestAnimationFrame(edgeTick);
    if (lastY === undefined) {
      // A list that has not scrolled yet has not said where it is: ask it, and step from the row it names. It reports from then on.
      if (edgeAsking || !list) return;
      edgeAsking = true;
      void list.measureScrollPosition().then((at) => {
        edgeAsking = false;
        if (!at || lastY !== undefined || !untracked(selecting)) return;
        onInput();
        list?.scrollToIndex({ index: at.index, viewOffset: -(at.offset + step), animated: false });
      });
      return;
    }
    // Frames as long as at 60 Hz move as far, whatever the display's rate.
    const now = Date.now();
    const scale = edgeAt ? Math.min(4, Math.max(0.25, ((now - edgeAt) * 60) / 1000)) : 1;
    edgeAt = now;
    const target = edgeTarget(step * scale, lastY, lastMax, edgeFrom, edgeAim);
    // At an end: nothing to ask for again.
    if (target === (edgeFrom === lastY ? edgeAim : lastY)) return;
    edgeFrom = lastY;
    edgeAim = target;
    onInput();
    list?.scrollTo({ y: target, animated: false });
  };
  const edgeKick = () => {
    edgeFrame ??= requestAnimationFrame(edgeTick);
  };
  const endSelecting = () => {
    if (untracked(selecting)) selecting.set(false);
    pointerY = undefined;
    pointerOut = false;
    cancelAnimationFrame(edgeFrame);
    edgeFrame = undefined;
    edgeRest();
  };
  const onSelection = (e: { text: string }) => {
    if (!platform.desktop) return;
    // Its box moves with every scroll: only the text changing is the reader selecting.
    if (e.text === selected) return;
    selected = e.text;
    if (!e.text) return endSelecting();
    selectedAt = Date.now();
    if (!untracked(selecting)) selecting.set(true);
    edgeKick();
  };
  const onSelectMove = (e: MouseEvent) => {
    if (e.pressedButton !== "left") return endSelecting();
    pointerY = e.position.y;
    pointerOut = false;
    edgeKick();
  };
  const onSelectLeave = (e: MouseEvent) => {
    if (e.pressedButton !== "left") return endSelecting();
    pointerY = e.position.y;
    pointerOut = true;
    edgeKick();
  };
  cleanup(endSelecting);

  const foot = computed(() => footOf(figure(), isPersonaSession()), { equals: (a, b) => a.end === b.end });
  const visualFoot = computed(() => footOf(visualFigure(), visualPersona()), { equals: (a, b) => a.end === b.end && a.edge === b.edge });
  const personaHeaderHovered = signal(false);
  const maskTop = computed(() => (platform.desktop ? topVeilHeight(visualPersona()) : topBarHeight()));
  const maskFloatingTop = computed(() => (platform.desktop ? !HEADER_BAND : true));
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
  const transcriptMaskImage = computed(() => transcriptMask(settledViewHeight(), maskTop(), visualFoot().edge, maskFloatingTop(), props?.topInset));
  effect(() => {
    noteThrowFootEnd(foot().end);
  });
  effect(() => {
    noteThrowScrollState(bottomFollowing(), distanceFromEnd());
  });
  const activityMaxHeight = computed(() => Math.min(320, Math.max(0, (settledViewHeight() - topBarHeight() - foot().end) / 2)));

  // A released view holds its offset, so the list reports no scroll while the
  // reply grows under it, and the distance last reported goes stale: a reader
  // who scrolled up less than the threshold would never be offered the way
  // back. So what changes the rows of a released view measures where the end
  // went: the activity line's foot plus the pad under it, from the list's own.
  let ending: ViewRef | undefined;
  const measureEnd = () => {
    if (untracked(bottomFollowing)) return;
    const pad = untracked(foot).end;
    void Promise.all([list?.measure(), ending?.measure()]).then(([frame, end]) => {
      // Rows far from the end are not mounted: the distance the scroll reported stands.
      if (!frame || !end || untracked(bottomFollowing)) return;
      const gap = end.pagePosition.y + end.bounds.size.height + pad - (frame.pagePosition.y + frame.bounds.size.height);
      // The list is not told how content grew under a held offset; keep the max
      // offset it would have from the measure, so a return knows where to go.
      lastMax = Math.max(0, (lastY ?? 0) + gap);
      distanceFromEnd.set(Math.max(0, gap));
    });
  };
  effect(() => {
    displayRows();
    foot();
    untracked(() => {
      if (scrollMode() === "horizon") checkHorizon();
      measureEnd();
      // Rows can change what the top row is without a scroll (a fold closing
      // above a held view, history landing): measure keeps the bubble aimed.
      measureTop();
    });
  });

  // When a run finishes, a short reply stays in tail mode; a long reply held at the reading horizon
  // transitions cleanly to free mode without yanking the reader down to the bottom.
  effect(() => {
    const running = isRunning();
    untracked(() => {
      if (running) return;
      const mode = scrollMode();
      if (mode === "horizon") {
        scrollMode.set("tail");
      } else if (mode === "horizon-held") {
        scrollMode.set("free");
        measureEnd();
      }
    });
  });

  let listKey = -1;
  let listReady = false;
  let scrollArmed = false;
  // Defer imperative un-animated end-scrolls until this turn's layout pass has
  // settled (`targetList.measure()`), and measure the exact remaining gap to the
  // footer anchor so a shrinking composer or unmeasured bubble never overshoots
  // `maxScroll` into a 1-frame blank band before clamping back.
  let endSettlePasses = 0;
  let endSettleEpoch = 0;
  const scheduleEndSettle = (passes = 2) => {
    const epoch = ++endSettleEpoch;
    const expectedKey = untracked(conversationKey);
    const targetList = list;
    if (!targetList || listKey !== expectedKey || !listReady) return;
    endSettlePasses = passes;
    void Promise.all([targetList.measure(), ending?.measure()]).then(([frame, end]) => {
      if (epoch !== endSettleEpoch) return;
      if (!untracked(bottomFollowing) || isDragging || Date.now() - inputAt <= INPUT_WINDOW_MS) return;
      if (!frame || list !== targetList || listKey !== expectedKey || !listReady) return;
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

  // On a phone the keyboard lifts the composer by shrinking this pane. The list's
  // own bottom-pin does not treat that viewport contraction as a content change,
  // so the conversation is pushed by the newly covered height: a followed (or
  // nearly followed) tail glides to the end, while a reader in history keeps the
  // same words in view by the same offset delta. `keyboardFrame` and the pane's
  // measured contraction describe one event; taking the larger as one occlusion
  // state keeps a frame in which only one has arrived from pushing twice.
  let keyboardFullViewHeight = 0;
  let keyboardFullViewWidth = 0;
  let keyboardViewHeight = 0;
  let keyboardOcclusion: number | undefined;
  let pendingKeyboardPush = 0;
  let keyboardPushFrame: number | undefined;
  let keyboardRetryFrame: number | undefined;
  const pushTranscriptForKeyboard = (delta: number, attempt = 0) => {
    const targetList = list;
    const ready = Boolean(targetList && listKey === untracked(conversationKey) && listReady);
    if (!ready) {
      if (attempt < 12) {
        keyboardRetryFrame = requestAnimationFrame(() => {
          keyboardRetryFrame = undefined;
          pushTranscriptForKeyboard(delta, attempt + 1);
        });
      }
      return;
    }
    if (!targetList || isDragging) return;
    if (untracked(bottomFollowing)) {
      targetList.scrollToEnd({ animated: false });
      return;
    }
    if (Math.abs(delta) > 1 && untracked(distanceFromEnd) > FOLLOW_THRESHOLD && lastY !== undefined) {
      targetList.scrollTo({ y: Math.max(0, lastY + delta), animated: false });
    }
  };
  const scheduleKeyboardPush = (delta: number) => {
    pendingKeyboardPush += delta;
    if (keyboardPushFrame !== undefined) return;
    keyboardPushFrame = requestAnimationFrame(() => {
      keyboardPushFrame = undefined;
      const push = pendingKeyboardPush;
      pendingKeyboardPush = 0;
      pushTranscriptForKeyboard(push);
    });
  };
  effect(() => {
    if (platform.desktop) return;
    const keyboard = keyboardFrame().height;
    const height = viewHeight();
    untracked(() => {
      if (height <= 0) return;
      const viewportChanged = height !== keyboardViewHeight;
      keyboardViewHeight = height;
      if (keyboard <= 0 && height >= keyboardFullViewHeight) {
        keyboardFullViewHeight = height;
        keyboardFullViewWidth = paneWidth;
      }
      // Only a same-width contraction can be the keyboard lifting the pane; a
      // rotation or split-width change is ordinary layout, not an occlusion.
      const coveredByViewport =
        keyboardFullViewHeight > 0 && Math.abs(paneWidth - keyboardFullViewWidth) <= 1
          ? Math.max(0, keyboardFullViewHeight - height)
          : 0;
      const homeInset = mobileComposerHomeInset(safeArea().bottom, 0);
      const occlusion = keyboardNetOcclusion(keyboard, coveredByViewport, homeInset);
      if (keyboardOcclusion === undefined) {
        keyboardOcclusion = occlusion;
        return;
      }
      const delta = occlusion - keyboardOcclusion;
      keyboardOcclusion = occlusion;
      // Defer one beat so the padding/layout contraction the keyboard caused is
      // measured before the list is asked to move (a freshly entered session's
      // list can need the retry beat too).
      if (Math.abs(delta) > 1 || (keyboard > 0 && viewportChanged)) scheduleKeyboardPush(delta);
    });
  });
  cleanup(() => {
    cancelAnimationFrame(keyboardPushFrame);
    cancelAnimationFrame(keyboardRetryFrame);
  });

  // A discrete tail insertion in a persona conversation is one motion:
  // hold back `maintainVisibleContentPosition` for the insertion commit (its
  // small-step path is an unanimated jump), measure the end where that commit
  // laid it out, then move there over the next frames. A command issued before
  // the measurement has no real distance yet, while the core intentionally
  // jumps small steps even with `animated` — both read as the same snap in a
  // burst. Driving only this short, discrete glide keeps streaming and large
  // jumps on the platform's own scroll physics.
  let glideInTurn = false;
  let glideMeasureEpoch = 0;
  let glideMeasureFrame: number | undefined;
  let endGlideFrame: number | undefined;
  let endGlide:
    | {
        list: ListRef;
        key: number;
        from: number;
        to: number;
        y: number;
        startedAt: number;
        duration: number;
      }
    | undefined;

  const endGlidePosition = (glide: NonNullable<typeof endGlide>, now = Date.now()) => {
    const progress = Math.min(1, Math.max(0, (now - glide.startedAt) / glide.duration));
    const eased = 1 - Math.pow(1 - progress, 3);
    return glide.from + (glide.to - glide.from) * eased;
  };

  const cancelEndGlide = () => {
    glideMeasureEpoch++;
    if (glideMeasureFrame !== undefined) cancelAnimationFrame(glideMeasureFrame);
    if (endGlideFrame !== undefined) cancelAnimationFrame(endGlideFrame);
    glideMeasureFrame = undefined;
    endGlideFrame = undefined;
    endGlide = undefined;
  };
  cleanup(cancelEndGlide);

  const stepEndGlide = () => {
    endGlideFrame = undefined;
    const glide = endGlide;
    if (!glide) return;
    if (
      list !== glide.list ||
      listKey !== glide.key ||
      !listReady ||
      !untracked(bottomFollowing) ||
      isDragging ||
      Date.now() - inputAt <= INPUT_WINDOW_MS
    ) {
      endGlide = undefined;
      return;
    }
    const now = Date.now();
    const progress = Math.min(1, Math.max(0, (now - glide.startedAt) / glide.duration));
    const eased = 1 - Math.pow(1 - progress, 3);
    const y = glide.from + (glide.to - glide.from) * eased;
    glide.y = y;
    glide.list.scrollTo({ y, animated: false });
    if (progress < 1) {
      endGlideFrame = requestAnimationFrame(stepEndGlide);
      return;
    }
    const finished = glide;
    endGlide = undefined;
    // The pin this replaces retargets as rows measure. Do the same once at
    // the glide's end: an estimated cell caught up during the motion leaves a
    // few points of end still below the frame, and those points are the burst's
    // missing travel rather than a snap to absorb.
    remeasureEndGlide(finished.list, finished.key);
  };

  const beginEndGlide = (targetList: ListRef, key: number, gap: number) => {
    if (gap <= 1) return;
    suppressFollowForGlide();
    const now = Date.now();
    const continuing = endGlide && endGlide.list === targetList && endGlide.key === key ? endGlidePosition(endGlide, now) : undefined;
    const from = continuing ?? lastY;
    if (from === undefined) {
      targetList.scrollToEnd({ animated: true });
      return;
    }
    if (endGlideFrame !== undefined) cancelAnimationFrame(endGlideFrame);
    endGlideFrame = undefined;
    const distance = Math.max(0, gap);
    endGlide = {
      list: targetList,
      key,
      from,
      to: from + distance,
      y: from,
      startedAt: now,
      duration: Math.min(320, Math.max(190, 170 + distance * 1.8)),
    };
    endGlideFrame = requestAnimationFrame(stepEndGlide);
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

  /**
   * Reliable return-to-bottom for explicit user sends triggered while away in
   * history. Keeps native `maintainVisibleContentPosition` enabled, kicks off
   * `scrollToEnd` immediately, and verifies after the new row + virtualized
   * cells materialize so unmeasured row heights or an unmounted footer can
   * never strand the viewport partway down a long transcript.
   */
  const returnToBottomOnSend = (targetList: ListRef, key: number, animated: boolean) => {
    endSettleEpoch++;
    endSettlePasses = 0;
    cancelEndGlide();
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
      listKey === key &&
      listReady &&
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
            noteThrowContentExtent(endBottom + pad, frame.bounds.size.height);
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
          // Footer is still outside the virtualized window: drive straight to the real end.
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

  const glideEndIntoPlace = () => {
    const targetList = list;
    const key = untracked(conversationKey);
    if (!targetList || listKey !== key || !listReady || reduceMotion() || returningToBottom) return;
    suppressFollowForGlide();
    if (glideInTurn) return;
    glideInTurn = true;
    queueMicrotask(() => {
      glideInTurn = false;
    });
    measureEndGlideGap(targetList, key, ++glideMeasureEpoch);
  };

  const measureEndGlideGap = (targetList: ListRef, key: number, epoch: number) => {
    if (glideMeasureFrame !== undefined) cancelAnimationFrame(glideMeasureFrame);
    glideMeasureFrame = requestAnimationFrame(() => {
      glideMeasureFrame = undefined;
      void Promise.all([targetList.measure(), ending?.measure()]).then(([frame, end]) => {
        if (epoch !== glideMeasureEpoch) return;
        if (list !== targetList || listKey !== key || !listReady || returningToBottom) return;
        if (!untracked(bottomFollowing) || isDragging || Date.now() - inputAt <= INPUT_WINDOW_MS) return;
        if (!frame || frame.bounds.size.height <= 0) return;
        if (!end) {
          // Footer is virtualized out of view: hand off to the native return-to-bottom.
          returnToBottomOnSend(targetList, key, !untracked(reduceMotion));
          return;
        }
        const pad = untracked(foot).end;
        const endBottom = end.pagePosition.y - frame.pagePosition.y + end.bounds.size.height;
        if (lastY === undefined || lastY <= 0.5) {
          noteThrowContentExtent(endBottom + pad, frame.bounds.size.height);
        }
        const visualGap = endBottom + pad - frame.bounds.size.height;
        beginEndGlide(targetList, key, visualGap);
      });
    });
  };

  const remeasureEndGlide = (targetList: ListRef, key: number) => {
    measureEndGlideGap(targetList, key, ++glideMeasureEpoch);
  };

  // A persona question arriving at a followed tail glides into view like a new bubble;
  // a reader away in history keeps their place and finds it waiting at the end.
  let streamFormSeen = untracked(() => personaStreamForm()?.id ?? "");
  effect(() => {
    const id = personaStreamForm()?.id ?? "";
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

  // A persona conversation's tail is a keyed sequence, not just its last row.
  // A concurrent Pip reply can be committed above a just-sent staged bubble,
  // and an edit/media/delegation row can replace or join the sequence under it.
  // Any of those moves the end; while the reader follows it, one animated
  // end-pin carries the change. Rows that arrive while the reader is away are
  // folded into the snapshot instead, so they never pull a free reading position.
  let lagTrackedKey = -1;
  let lagReconcile = untracked(transcriptReconcileTick);
  let lagRows: readonly ChatRow[] = [];
  effect(() => {
    const key = conversationKey();
    const reconcile = transcriptReconcileTick();
    const rows = displayRows();
    untracked(() => {
      if (key !== lagTrackedKey || reconcile !== lagReconcile || isHydratingTranscript()) {
        lagTrackedKey = key;
        lagReconcile = reconcile;
        lagRows = rows;
        return;
      }
      if (!isPersonaSession() || !bottomFollowing()) {
        lagRows = rows;
        return;
      }
      const change = pipFollowChange(lagRows, rows, chatRowsChangeIndex(rows));
      lagRows = rows;
      // A dispatch flipping the landed bubble's receipt ("Delivered" → "Read") or
      // delivery state moves nothing: a second end glide would only tug it again.
      if (change.firstIndex < 0 || change.receiptOnly) return;

      // The reader's own drag always wins. The row snapshot above still moves
      // on, and the throw target below is still corrected; only the competing
      // end-pin waits for the drag to end.
      if (!isDragging) glideEndIntoPlace();

      // A throw's target is scroll-invariant, not insertion-invariant. When
      // this change stands before a bubble still in flight, its content Y has
      // moved down by the inserted/grown rows: measure that slot once more.
      const flying = activeThrowFlights();
      if (flying.length > 0) {
        for (const flight of flying) {
          const targetIndex = rows.findIndex((row) => row.id === flight.id);
          const beforeTarget = ({ index }: { index: number }) => index < targetIndex;
          const shifted = targetIndex >= 0 && (change.added.some(beforeTarget) || change.changed.some(beforeTarget));
          if (shifted) invalidateSmsThrowTarget(flight.id);
        }
      }

      const wave = [...change.added].reverse().find(({ row }) => isSmsWaveRow(row));
      if (wave && !reduceMotion() && lastMax > 4 && wave.index > 0) {
        const above = rows
          .slice(Math.max(0, wave.index - 25), wave.index)
          .map((row) => row.id)
          .reverse();
        const netThrowGap = wave.row.kind === "user" ? smsThrowNetDisplacement(wave.row.id) : undefined;
        pushWave(above, netThrowGap ?? (wave.row.kind === "user" ? 56 : 64));
      }
    });
  });

  const follow = (animated: boolean) => {
    inputAt = 0;
    lastUpwardInputAt = 0;
    isDragging = false;
    wheelDirection = 0;
    scrollMode.set("tail");
    if (animated) list?.scrollToEnd({ animated: true });
    else scheduleEndSettle(2);
  };

  // A fold the reader presses grows or shrinks the rows under it, not those above: let go of the end.
  onFoldToggle(() => {
    pokeRepaint();
    disengageFollow(false);
  });
  onFoldSettled(() => {
    pokeRepaint();
    measureEnd();
  });

  // The way back to the end the reader asked for: a live reply still moves it
  // under the flight, but the flight is theirs.
  const jumpToLatest = () => {
    newMessageCount.set(tailCounter.reset(untracked(transcriptRows)));
    follow(!reduceMotion());
  };

  effect(() => {
    const cue = sendAnchorTick();
    untracked(() => {
      if (!cue) return;
      const wasFollowing = scrollMode() === "tail" || scrollMode() === "horizon";
      const wasAway = distanceFromEnd() > FOLLOW_THRESHOLD || lastDistance > FOLLOW_THRESHOLD;
      const rows = transcriptRows();
      const promptPos = rows.findIndex((row) => row.id === cue.rowId);
      // A persona conversation follows its end as Messages does: its replies are
      // bubbles that land whole, never a long reply to hold at the horizon.
      const hasHistoryAbove = !cue.queued && !isPersonaSession() && (promptPos > 0 || (promptPos < 0 && rows.length > 0));
      if (!cue.queued) activePromptId.set(hasHistoryAbove ? cue.rowId : undefined);
      // Explicit user send supersedes any recent scroll gesture (`INPUT_WINDOW_MS`).
      inputAt = 0;
      lastUpwardInputAt = 0;
      releasedAt = 0;
      isDragging = false;
      touchScrollActive = false;
      wheelDirection = 0;
      if (hasHistoryAbove) scrollMode.set("horizon");
      else if (isPersonaSession() || !wasFollowing || scrollMode() !== "horizon") scrollMode.set("tail");
      // A persona send already at the tail glides as one short Messages motion;
      // returning from history uses the native end-scroll with post-layout and
      // virtualization settle so a far-up viewport never stalls partway down.
      if (list && listKey === conversationKey() && listReady) {
        if (isPersonaSession()) {
          if (reduceMotion()) returnToBottomOnSend(list, conversationKey(), false);
          else if (wasAway || (!wasFollowing && lastY === undefined)) returnToBottomOnSend(list, conversationKey(), true);
          else glideEndIntoPlace();
        } else if (!wasFollowing || wasAway) {
          returnToBottomOnSend(list, conversationKey(), !reduceMotion());
        }
      }
    });
  });

  effect(() => {
    scrollToEndTick();
    if (!scrollArmed) {
      scrollArmed = true;
      return;
    }
    untracked(() => {
      if (scrollMode() === "horizon") return;
      if (isDragging || Date.now() - inputAt <= INPUT_WINDOW_MS) return;
      inputAt = 0;
      lastUpwardInputAt = 0;
      scrollMode.set("tail");
      // A conversation mounting a fresh `<List>` in this turn opens at its end natively via
      // `initialScrollAtEnd` (before its first frame, following while rows measure); calling
      // `scrollTo` during that synchronous swap would hit the outgoing list or cancel the pass.
      if (list && listKey === conversationKey() && listReady) {
        scheduleEndSettle(3);
      }
    });
  });

  // The foot rising moves the end up with it — attachments, a draft growing, an inline prompt — and the list
  // does not go along by itself (it loses its place, and paints blank): a view that follows is sent to the end again,
  // while one held at the reading horizon or released stays steady. Mode switches between coding and persona
  // conversations are ignored because each mode predicts its own resting height.
  let footEnd = untracked(foot).end;
  let footKey = untracked(conversationKey);
  let footInset = untracked(composerHomeInset);
  effect(() => {
    const end = foot().end;
    const inset = composerHomeInset();
    const insetChanged = inset !== footInset;
    footInset = inset;
    const key = untracked(conversationKey);
    const sameConversation = key === footKey;
    footKey = key;
    const rose = sameConversation && end > footEnd;
    footEnd = end;
    if (insetChanged) return;
    if (!rose || !untracked(bottomFollowing) || isDragging || Date.now() - inputAt <= INPUT_WINDOW_MS) return;
    if ((untracked(hasInlinePrompt) || untracked(hasFormTakeover)) && !untracked(reduceMotion)) list?.scrollToEnd({ animated: true });
    else scheduleEndSettle(2);
  });
  /**
   * One more mount batch shortly after the transcript's big changes. The
   * platform defers painting a view mounted while it is not shown and catches
   * up on its next pass — a pass an idle surface can miss, leaving laid-out
   * space and accessibility text but no pixels. This pulse is that pass: a
   * zero-size child mounts and unmounts, so any deferred text draws. (nsh
   * upstream, to be removed once the surface retries its deferred draws.)
   */
  const repaint = signal(0);
  const repaintTimers: ReturnType<typeof setTimeout>[] = [];
  const pokeRepaint = () => {
    for (const timer of repaintTimers.splice(0)) clearTimeout(timer);
    repaintTimers.push(
      setTimeout(() => repaint.update((n) => n + 1), 300),
      setTimeout(() => repaint.update((n) => n + 1), 900),
    );
  };
  cleanup(() => {
    for (const timer of repaintTimers.splice(0)) clearTimeout(timer);
  });
  // A run settling is exactly the heavy-mount moment above.
  let wasActive = untracked(isChatActive);
  effect(() => {
    const active = isChatActive();
    const was = wasActive;
    wasActive = active;
    if (was && !active) pokeRepaint();
  });
  // The whole conversation landing (a parked session adopted, a file loaded).
  let landedArmed = false;
  effect(() => {
    sessionLandedTick();
    if (!landedArmed) {
      landedArmed = true;
      return;
    }
    untracked(() => {
      const key = conversationKey();
      const hot = surfaceMap.get(key)?.settleDone === true;
      if (!hot) pokeRepaint();
      if (!hot && bottomFollowing() && !isDragging && Date.now() - inputAt > INPUT_WINDOW_MS && list && listKey === key && listReady) {
        scheduleEndSettle(2);
      }
    });
  });

  const cancelSurfaceSettle = (surface: KeepAliveSurface) => {
    cancelAnimationFrame(surface.settleFrame);
    cancelAnimationFrame(surface.settleFrame2);
    if (surface.settleTimer !== undefined) clearTimeout(surface.settleTimer);
    surface.settleFrame = undefined;
    surface.settleFrame2 = undefined;
    surface.settleTimer = undefined;
  };

  const disposeSurface = (surface: KeepAliveSurface) => {
    cancelSurfaceSettle(surface);
    if (surface.slimTimer !== undefined) clearTimeout(surface.slimTimer);
    surface.slimTimer = undefined;
    void surface.opacity.stop();
    unregisterThrowScrollValue(surface.scrollFeed);
  };

  const revealColdSurface = (surface: KeepAliveSurface) => {
    if (surface.settleDone) return;
    const current = surface.key === activeSurfaceKey && untracked(conversationKey) === surface.key && untracked(screen) === "transcript";
    cancelSurfaceSettle(surface);
    if (!current) return;
    surface.settleDone = true;
    batch(() => {
      surface.settled.set(true);
      surface.opacity.set(1);
      presentedSurfaceKey.set(surface.key);
      settledScreen.set("transcript");
    });
    syncCurtain();
  };

  const beginColdSettle = (surface: KeepAliveSurface) => {
    if (surface.settleDone) return;
    if (untracked(reduceMotion)) {
      revealColdSurface(surface);
      return;
    }
    if (surface.settleTimer !== undefined) return;
    surface.settleTimer = setTimeout(() => {
      surface.settleTimer = undefined;
      revealColdSurface(surface);
    }, COLD_SETTLE_MAX_MS);
    surface.settleFrame = requestAnimationFrame(() => {
      surface.settleFrame = undefined;
      if (surface.settleDone) return;
      surface.settleFrame2 = requestAnimationFrame(() => {
        surface.settleFrame2 = undefined;
        if (surface.settleDone) return;
        const targetList = surface.list;
        if (!targetList) {
          revealColdSurface(surface);
          return;
        }
        void Promise.all([targetList.measure(), surface.ending?.measure()]).then(([frame, end]) => {
          if (surface.settleDone) return;
          if (frame && end && frame.bounds.size.height > 0 && surface.key === activeSurfaceKey) {
            const pad = untracked(foot).end;
            const endBottom = end.pagePosition.y - frame.pagePosition.y + end.bounds.size.height;
            if (lastY === undefined || lastY <= 0.5) {
              noteThrowContentExtent(endBottom + pad, frame.bounds.size.height);
            }
            if (untracked(bottomFollowing)) {
              const gap = endBottom + pad - frame.bounds.size.height;
              if (gap > 1) {
                if (lastY !== undefined) targetList.scrollTo({ y: Math.max(0, lastY + gap), animated: false });
                else targetList.scrollToEnd({ animated: false });
              }
            } else if (surface.restoreScroll && surface.lastY !== undefined) {
              targetList.scrollTo({ y: Math.max(0, surface.lastY), animated: false });
            }
          }
          surface.restoreScroll = false;
          revealColdSurface(surface);
        });
      });
    });
  };

  const saveSurfaceScroll = (key: number) => {
    const prev = surfaceMap.get(key);
    if (!prev) return;
    prev.scrollMode.set(untracked(scrollMode));
    prev.distanceFromEnd = untracked(distanceFromEnd);
    prev.lastY = lastY;
    prev.lastDistance = lastDistance;
    prev.lastMax = lastMax;
    prev.topRow = untracked(topRow);
    prev.bottomRow = untracked(bottomRow);
    prev.viewSpan = viewSpan;
    prev.lastFootEnd = untracked(foot).end;
    rememberSurfaceAnchor(prev);
    scheduleSurfaceSlim(prev);
    unregisterThrowScrollValue(prev.scrollFeed);
  };

  const rememberSurfaceAnchor = (surface: KeepAliveSurface) => {
    surfaceAnchors.delete(surface.key);
    surfaceAnchors.set(surface.key, {
      scrollMode: surface.scrollMode(),
      distanceFromEnd: surface.distanceFromEnd,
      lastY: surface.lastY,
      lastDistance: surface.lastDistance,
      lastMax: surface.lastMax,
      topRow: surface.topRow,
      bottomRow: surface.bottomRow,
      viewSpan: surface.viewSpan,
      lastFootEnd: surface.lastFootEnd,
    });
    while (surfaceAnchors.size > SURFACE_SCROLL_ANCHOR_LIMIT) {
      const oldest = surfaceAnchors.keys().next().value;
      if (oldest === undefined) break;
      surfaceAnchors.delete(oldest);
    }
  };

  /** Drops the native list, projected rows and parsed-prose bucket of a pooled surface; its scroll anchor is the only residue. */
  const dropSurface = (key: number): boolean => {
    const surface = surfaceMap.get(key);
    if (!surface) return false;
    rememberSurfaceAnchor(surface);
    surfaceMap.delete(key);
    displays.delete(key);
    chatSurfaceParking.delete(key);
    disposeSurface(surface);
    evictConversation(key);
    return true;
  };

  const scheduleSurfaceSlim = (surface: KeepAliveSurface) => {
    if (surface.slimTimer !== undefined) clearTimeout(surface.slimTimer);
    surface.slimTimer = setTimeout(() => {
      surface.slimTimer = undefined;
      const key = surface.key;
      if (surfaceMap.get(key) !== surface || key === activeSurfaceKey || key === untracked(presentedSurfaceKey)) return;
      if (dropSurface(key)) surfaceKeys.update((prev) => prev.filter((held) => held !== key));
    }, surface.persona ? HIDDEN_SURFACE_EVICT_MS : HIDDEN_CODING_SURFACE_EVICT_MS);
  };

  const cancelSurfaceSlim = (surface: KeepAliveSurface) => {
    if (surface.slimTimer !== undefined) clearTimeout(surface.slimTimer);
    surface.slimTimer = undefined;
  };

  const touchSurfaceLru = (key: number) => {
    const idx = surfaceLru.indexOf(key);
    if (idx >= 0) surfaceLru.splice(idx, 1);
    surfaceLru.push(key);
  };

  const evictSurfacesIfNeeded = (protectKey: number): number[] => {
    const records = surfaceLru
      .map((key, order) => {
        const surface = surfaceMap.get(key);
        return surface ? { key, persona: surface.persona, rowCount: surface.frozenRows.length, order } : undefined;
      })
      .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined);
    const protect = new Set<number>([protectKey]);
    const presentedKey = untracked(presentedSurfaceKey);
    if (presentedKey > 0) protect.add(presentedKey);
    const victims = selectSurfaceEvictions(records, protect, {
      persona: KEEP_ALIVE_PERSONA_LIMIT,
      coding: KEEP_ALIVE_CODING_LIMIT,
      parkedRowBudget: KEEP_ALIVE_PARKED_ROW_BUDGET,
    });
    const evicted: number[] = [];
    for (const victimKey of victims) {
      const idx = surfaceLru.indexOf(victimKey);
      if (idx >= 0) surfaceLru.splice(idx, 1);
      if (dropSurface(victimKey)) evicted.push(victimKey);
    }
    return evicted;
  };

  cleanup(() => {
    for (const surface of surfaceMap.values()) disposeSurface(surface);
    surfaceMap.clear();
    surfaceAnchors.clear();
    displays.clear();
    surfaceLru.length = 0;
  });

  // Drives the single monotonic curtain machine from store switch lifecycle + presentation commits.
  effect(() => {
    isLeavingSession();
    screen();
    settledScreen();
    conversationKey();
    presentedSurfaceKey();
    coldTargetSurface();
    sessionArrivedTick();
    untracked(syncCurtain);
  });

  /** Presence fixed to one pooled surface; hidden surfaces never subscribe to the next conversation's persona identity. */
  const makeSurfacePresence = (key: number, persona: boolean, daemonId: Signal<string | undefined>): PipPresenceScope => {
    const daemon = untracked(headingDaemonSession) ?? untracked(currentDaemonSession);
    daemonId.set(daemon?.id);
    const owner = personaOwnerOfSession(daemon);
    const personaId = owner?.personaId ?? (persona ? untracked(activePersonaId) ?? "default" : undefined);
    const fallbackName = owner?.title ?? daemon?.title ?? (persona ? untracked(personaDisplayName) : "Pip");
    const fallbackAvatar = owner?.avatar ?? (persona ? untracked(personaAvatar) : undefined);
    const fallbackCoat = personaCoatForDaemonSession(daemon) ?? (persona ? untracked(activePersonaCoat) : undefined);
    let lastLiveStatus = untracked(pipLiveStatus);
    const visible = () => presentedSurfaceKey() === key && settledScreen() === "transcript";
    const surfaceIsLiveTarget = () => {
      if (!visible() || conversationKey() !== key) return false;
      if (!pendingSession()) return true;
      const did = daemonId();
      return Boolean(did && headingDaemonSession()?.id === did);
    };
    const liveSession = () => daemonSessionOfId(daemonId());
    const liveOwner = () => {
      const driven = personaOwnerOfSession(liveSession());
      if (driven) return driven;
      if (!persona || personaId === undefined) return undefined;
      return personalAgents().find((item) => (item.personaId ?? "default") === personaId);
    };
    return {
      personaId: () => personaId,
      daemonId,
      isPersona: () => persona,
      personaName: () => liveOwner()?.title ?? liveSession()?.title ?? fallbackName,
      status: () => (surfaceIsLiveTarget() ? (lastLiveStatus = pipLiveStatus()) : lastLiveStatus),
      avatar: () => {
        const ownerNow = liveOwner();
        if (ownerNow) return ownerNow.avatar;
        const sessionNow = liveSession();
        if (sessionNow?.persona) return sessionNow.avatar;
        return fallbackAvatar;
      },
      coat: () => {
        const resolved = personaCoatForDaemonSession(liveSession());
        if (resolved) return resolved;
        const ownerNow = liveOwner();
        return ownerNow ? personaCoatOf(ownerNow) : fallbackCoat;
      },
      mood: () => (surfaceIsLiveTarget() ? pipMood() : "idle"),
      active: () => {
        const session = daemonSessionOfId(daemonId());
        if (daemonSessionHasLiveWork(session) || descendantSessionsOf(daemonId()).some((item) => daemonSessionHasLiveWork(item))) return true;
        return surfaceIsLiveTarget() && pipLiveStatus().active;
      },
      leaving: () => visible() && isLeavingSession(),
      burstPending: () => surfaceIsLiveTarget() && hasPendingPersonaBurst(),
      hasRows: () => {
        const surface = surfaceMap.get(key);
        return key === untracked(conversationKey) ? untracked(transcriptRows).length > 0 : (surface?.frozenRows.length ?? 0) > 0;
      },
      interactive: () => persona,
    };
  };

  // Keeps the LRU pool of native `<List>` surfaces in sync with the target conversation. Presentation is
  // separate: a hot pooled surface flips in the same frame, while a cold one settles underneath the surface
  // still being presented and is revealed atomically.
  let lastEnteredSurfaceKey = -1;
  // A preserved conversation keeps its key across an engine handoff, so the pool
  // effect below may never see a key change. The active surface still changes owner
  // there; track that owner here rather than freezing the process that first mounted it.
  effect(() => {
    const key = conversationKey();
    // While a switch is still heading elsewhere, `conversationKey` can still be
    // the outgoing surface's key. Reading the destination here would rewrite that
    // outgoing surface's identity; once the destination lands, the settled open
    // session is the only owner this key may take.
    if (pendingSession()) return;
    const daemonId = currentDaemonSession()?.id;
    untracked(() => {
      surfaceMap.get(key)?.daemonId.set(daemonId);
    });
  });

  effect(() => {
    const on = screen();
    const key = conversationKey();
    untracked(() => {
      const keyChanged = key !== lastEnteredSurfaceKey;
      if (keyChanged) {
        lastEnteredSurfaceKey = key;
        resetSmsThrows();
        resetPipInteractionChrome();
        resetEditHistories();
        ensureEntered(key);
      }
      if (on !== "transcript") {
        if (activeSurfaceKey !== -1) {
          const prev = surfaceMap.get(activeSurfaceKey);
          if (prev && !prev.settleDone) cancelSurfaceSettle(prev);
          saveSurfaceScroll(activeSurfaceKey);
          activeSurfaceKey = -1;
          list = undefined;
          ending = undefined;
          listKey = -1;
          listReady = false;
        }
        batch(() => {
          presentedSurfaceKey.set(-1);
          settledScreen.set(on);
        });
        syncCurtain();
        return;
      }
      if (activeSurfaceKey === key && surfaceMap.has(key)) return;
      if (activeSurfaceKey !== -1 && activeSurfaceKey !== key) {
        const prev = surfaceMap.get(activeSurfaceKey);
        if (prev && !prev.settleDone) cancelSurfaceSettle(prev);
        saveSurfaceScroll(activeSurfaceKey);
      }

      inputAt = 0;
      lastUpwardInputAt = 0;
      isDragging = false;
      touchScrollActive = false;
      lastScrollDir = 0;
      selected = "";
      endSettleEpoch++;
      endSettlePasses = 0;
      cancelReturnToBottom();
      endSelecting();
      activePromptId.set(undefined);
      horizonNode = undefined;
      checkingHorizon = false;

      const persona = isPersonaSession();
      const existing = surfaceMap.get(key);
      if (existing && existing.persona === persona) {
        // One conversation can outlive its daemon process (an engine handoff keeps
        // the transcript and therefore this key): rebind the surface to the process
        // now carrying it, or the old id would both drive stale presence state and
        // make the cross-persona display guard hold the screen on Waiting forever.
        existing.daemonId.set((untracked(headingDaemonSession) ?? untracked(currentDaemonSession))?.id);
        cancelSurfaceSlim(existing);
        touchSurfaceLru(key);
        activeSurfaceKey = key;
        list = existing.list;
        ending = existing.ending;
        listKey = key;
        listReady = Boolean(existing.list);
        registerThrowScrollValue(existing.scrollFeed);
        scrollMode.set(existing.scrollMode());
        distanceFromEnd.set(existing.distanceFromEnd);
        lastY = existing.lastY;
        lastDistance = existing.lastDistance;
        lastMax = existing.lastMax;
        topRow.set(existing.topRow);
        bottomRow.set(existing.bottomRow);
        viewSpan = existing.viewSpan;
        const liveWidth = Math.round(paneWidth);
        const liveHeight = Math.round(paneHeight);
        if (
          existing.settleDone &&
          liveWidth > 0 &&
          liveHeight > 0 &&
          (Math.abs(existing.lockedWidth - liveWidth) > 1 || Math.abs(existing.lockedHeight - liveHeight) > 1)
        ) {
          existing.settleDone = false;
          existing.settled.set(false);
          void existing.opacity.stop();
          existing.opacity.set(0);
        }
        if (existing.settleDone) {
          void existing.opacity.stop();
          existing.opacity.set(1);
          hotAlignKey.set(key);
          requestAnimationFrame(() => {
            if (untracked(hotAlignKey) === key) hotAlignKey.set(-1);
          });
          const footChanged = Math.abs(existing.lastFootEnd - untracked(foot).end) > 1;
          batch(() => {
            presentedSurfaceKey.set(key);
            settledScreen.set("transcript");
          });
          syncCurtain();
          if (footChanged && existing.scrollMode() === "tail") scheduleEndSettle(1);
        } else {
          queueMicrotask(() => {
            if (activeSurfaceKey === key) beginColdSettle(existing);
          });
        }
        return;
      }

      if (existing) {
        const lruIdx = surfaceLru.indexOf(key);
        if (lruIdx >= 0) surfaceLru.splice(lruIdx, 1);
        dropSurface(key);
      }

      const reduced = reduceMotion();
      const anchor = surfaceAnchors.get(key);
      const anchorScrollMode = anchor?.scrollMode ?? "tail";
      // The first live bubble from an empty Welcome can land immediately; histories and switched sessions
      // mount beneath the held surface until their native list has measured and anchored at the end.
      const instantMount = reduced || (!isSwitching() && transcriptRows().length <= 1);
      const surfaceDaemonId = signal<string | undefined>(undefined);
      const fresh: KeepAliveSurface = {
        key,
        persona,
        daemonId: surfaceDaemonId,
        settled: signal(instantMount),
        settleDone: instantMount,
        opacity: createAnimatedValue(instantMount ? 1 : 0),
        scrollFeed: createAnimatedValue(0),
        frozenRows: shownKey === key ? shown : [],
        lockedWidth: paneWidth,
        lockedHeight: paneHeight,
        lastFootEnd: anchor?.lastFootEnd ?? foot().end,
        scrollMode: signal(anchorScrollMode),
        distanceFromEnd: anchor?.distanceFromEnd ?? 0,
        lastY: anchor?.lastY,
        lastDistance: anchor?.lastDistance ?? 0,
        lastMax: anchor?.lastMax ?? 0,
        topRow: anchor?.topRow ?? -1,
        bottomRow: anchor?.bottomRow ?? -1,
        viewSpan: anchor?.viewSpan ?? -1,
        presence: makeSurfacePresence(key, persona, surfaceDaemonId),
        restoreScroll: Boolean(anchor && (anchor.scrollMode === "free" || anchor.scrollMode === "horizon-held") && anchor.lastY !== undefined),
      };
      surfaceMap.set(key, fresh);
      touchSurfaceLru(key);
      const evicted = evictSurfacesIfNeeded(key);
      activeSurfaceKey = key;
      list = undefined;
      ending = undefined;
      listKey = key;
      listReady = false;
      registerThrowScrollValue(fresh.scrollFeed);
      scrollMode.set(anchorScrollMode);
      fresh.scrollMode.set(anchorScrollMode);
      distanceFromEnd.set(anchor?.distanceFromEnd ?? 0);
      lastY = anchor?.lastY;
      lastDistance = anchor?.lastDistance ?? 0;
      lastMax = anchor?.lastMax ?? 0;
      topRow.set(anchor?.topRow ?? -1);
      bottomRow.set(anchor?.bottomRow ?? -1);
      viewSpan = anchor?.viewSpan ?? -1;
      surfaceKeys.update((prev) => {
        const kept = evicted.length ? prev.filter((k) => !evicted.includes(k)) : prev;
        return kept.includes(key) ? kept : [...kept, key];
      });
      if (instantMount) {
        batch(() => {
          presentedSurfaceKey.set(key);
          settledScreen.set("transcript");
        });
        syncCurtain();
      } else {
        pokeRepaint();
      }
    });
  });

  const primaryVisible = () => (props?.visible?.() ?? true) && currentView().name === "chat";

  const smsSlotOf = (rowId: string) => {
    const rows = displayRows();
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i];
      if (row.kind === "user" && row.id === rowId) return row.sms;
    }
    return undefined;
  };

  const onDroppedFiles = (uris: readonly string[]) => {
    for (const raw of uris) {
      const s = raw.trim();
      const decoded = fileUriToPath(s) ?? (/^file:/i.test(s) ? undefined : s);
      if (decoded) void attachLocalPath(decoded);
    }
  };

  return (
    <LayerActive.Provider value={primaryVisible}>
    <View
      class="relative flex-1"
      onFileDrop={(e) => onDroppedFiles(e.uris)}
      onMouseMove={selecting() ? onSelectMove : undefined}
      onMouseLeave={selecting() ? onSelectLeave : undefined}
      onMouseUp={selecting() ? endSelecting : undefined}
    >
      <PaneVeil docked={!hero()} reading={presentation().readingShell} />
      <View class={`relative flex-1 ${isLeavingSession() ? "pointer-events-none" : ""}`} style={{ opacity: pane }}>
        <If when={hero() && presentation().stage === "welcome"}>
          <StudioMat testID="welcome-studio-mat" radialFade />
        </If>
        <If when={surfaceKeys().length > 0}>
          <MediaStreamContext.Provider
            value={{
              images: () =>
                collectTranscriptImages(untracked(transcriptRows), {
                  cwd: untracked(workspacePath),
                  home: backend().home(),
                  isMissingPath: isKnownMissingPath,
                }),
              isolateGroups: () => isPersonaSession(),
            }}
          >
            <TranscriptScopeContext.Provider value={primaryTranscriptScope}>
            <View
              selectable
              onSelectionChange={platform.desktop ? onSelection : undefined}
              class="absolute inset-0"
              style={{
                visibility: transcriptLayerVisible() ? "visible" : "hidden",
                pointerEvents: presentation().stage === "transcript" ? "auto" : "none",
                maskImage: transcriptMaskImage(),
              }}
            >
              <Each of={surfaceKeys()} key={(k) => k}>
                {(key) => {
                  const currentKey = untracked(key);
                  const surface = surfaceMap.get(currentKey)!;
                  const isActive = () => primaryVisible() && screen() === "transcript" && conversationKey() === currentKey;
                  const isPresented = () => presentation().surfacePresented && presentedSurfaceKey() === currentKey;
                  const surfaceLayerActive = () => primaryVisible() && isPresented();
                  const isPreparing = () => isActive() && !surface.settled();
                  const live = () => isPresented() || isPreparing();
                  const lockedWidth = () => Math.max(1, surface.lockedWidth || paneWidth || 1);
                  const lockedHeight = () => Math.max(1, surface.lockedHeight || paneHeight || 1);
                  const streamForm = () => {
                    if (!surface.persona || !isActive()) return undefined;
                    return personaStreamForm();
                  };
                  const surfaceChannelPersona = () => {
                    if (!surface.persona) return undefined;
                    const session = resolveSurfacePersonaSession(surface);
                    return channelTypeForPreset(session?.presetId) ? session : undefined;
                  };
                  const onChannelFooterGrow = () => {
                    queueMicrotask(() => {
                      if (!untracked(isActive) || !untracked(bottomFollowing) || isDragging) return;
                      inputAt = 0;
                      lastUpwardInputAt = 0;
                      if (reduceMotion()) scheduleEndSettle(2);
                      else glideEndIntoPlace();
                    });
                  };
                  let mountedList: ListRef | undefined;
                  let mountedEnding: ViewRef | undefined;
                  if (motionTraceOn()) traceMotion(() => "list", { scroll: surface.scrollFeed });
                  effect(() => {
                    const isLive = live();
                    if (!isLive) {
                      if (!surface.lockedWidth) surface.lockedWidth = Math.max(1, Math.round(paneWidth || 1));
                      if (!surface.lockedHeight) surface.lockedHeight = Math.max(1, Math.round(paneHeight || 1));
                    }
                    const entry = chatSurfaceParking.get(currentKey) ?? {
                      live: isLive,
                      hidden: !isLive,
                      left: 0,
                      width: 0,
                      height: 0,
                      measuredLeft: 0,
                      measuredWidth: 0,
                      measuredHeight: 0,
                    };
                    entry.live = isLive;
                    entry.hidden = !isLive;
                    entry.left = isLive ? 0 : HIDDEN_SURFACE_LEFT;
                    entry.width = isLive ? 0 : lockedWidth();
                    entry.height = isLive ? 0 : lockedHeight();
                    chatSurfaceParking.set(currentKey, entry);
                  });
                  cleanup(() => {
                    chatSurfaceParking.delete(currentKey);
                    surface.list = undefined;
                    surface.ending = undefined;
                    if (list === mountedList) list = undefined;
                    if (ending === mountedEnding) ending = undefined;
                    if (listKey === currentKey) {
                      listKey = -1;
                      listReady = false;
                    }
                  });
                  return (
                    <LayerActive.Provider value={surfaceLayerActive}>
                    <SurfaceActiveContext.Provider value={{ key: currentKey, active: isPresented }}>
                      <View
                        testID={`chat-surface-${currentKey}`}
                        accessibilityElementsHidden={!isPresented()}
                        class="absolute"
                        onLayout={(e) => {
                          const width = Math.round(e.bounds.size.width);
                          const height = Math.round(e.bounds.size.height);
                          const entry = chatSurfaceParking.get(currentKey);
                          if (entry) {
                            entry.measuredLeft = Math.round(e.bounds.origin.x);
                            entry.measuredWidth = width;
                            entry.measuredHeight = height;
                          }
                          if (width > 0 && height > 0 && live()) {
                            surface.lockedWidth = width;
                            surface.lockedHeight = height;
                          }
                        }}
                        style={{
                          left: live() ? 0 : HIDDEN_SURFACE_LEFT,
                          right: live() ? 0 : "auto",
                          top: 0,
                          bottom: live() ? 0 : "auto",
                          width: live() ? "auto" : lockedWidth(),
                          height: live() ? "auto" : lockedHeight(),
                          visibility: live() ? "visible" : "hidden",
                          pointerEvents: isPresented() ? "auto" : "none",
                          opacity: surface.opacity,
                          zIndex: isPresented() ? 2 : 1,
                        }}
                      >
                        <List
                          accessibilityElementsHidden={!isPresented() || !surface.settled()}
                          ref={(node) => {
                            if (node) {
                              surface.list = mountedList = node;
                              if (activeSurfaceKey === currentKey) {
                                list = node;
                                listKey = currentKey;
                                queueMicrotask(() => {
                                  if (listKey === currentKey && surface.list === node) listReady = true;
                                });
                              }
                              if (!surface.settleDone) beginColdSettle(surface);
                            } else {
                              if (surface.list === mountedList) surface.list = undefined;
                              if (list === mountedList) list = undefined;
                            }
                          }}
                          each={isActive() ? displayRows() : surface.frozenRows}
                          initialScrollAtEnd
                          estimatedItemSize={44}
                          keyExtractor={(row) => row.id}
                          onScroll={(e) => {
                            if (untracked(isActive)) onScroll(e);
                          }}
                          onLoadMoreAtStart={() => {
                            if (untracked(isActive)) loadEarlierAtStart();
                          }}
                          loadMoreAtStartThreshold={1}
                          scrollValue={surface.scrollFeed}
                          scrollEventThrottle={16}
                          keyboardDismissMode={platform.desktop ? undefined : "interactive"}
                          keyboardShouldPersistTaps="handled"
                          onPress={!platform.desktop ? () => Keyboard.dismiss() : undefined}
                          onScrollDragStart={() => {
                            if (untracked(isActive)) onDragStart();
                          }}
                          onScrollDragEnd={() => {
                            if (untracked(isActive)) onDragEnd();
                          }}
                          onMomentumStart={() => {
                            if (untracked(isActive)) onMomentumStart();
                          }}
                          onWheel={(e) => {
                            if (untracked(isActive)) onWheel(e);
                          }}
                          onViewableItemsChange={(info) => {
                            if (!untracked(isActive)) return;
                            const items = info.viewableItems;
                            const first = items[0]?.index ?? -1;
                            const last = items[items.length - 1]?.index ?? -1;
                            noteChatResizeViewable(first);
                            topRow.set(first);
                            bottomRow.set(last);
                            if (first >= 0 && last >= first) viewSpan = last - first;
                          }}
                          maintainVisibleContentPosition={
                            isActive()
                              ? (surface.scrollMode() === "tail" || surface.scrollMode() === "horizon") && !followSuppressed()
                                ? followEndConfig(Boolean(surface.settled()) && !reduceMotion() && hotAlignKey() !== currentKey && !isHydratingTranscript() && !transcriptReconcileSilent() && !resizeBurstActive())
                                : {}
                              : undefined
                          }
                          class="flex-1"
                          contentStyle={{
                            paddingLeft: platform.desktop ? stageInset() : Math.max(24, safeArea().left),
                            paddingRight: platform.desktop ? stageInset() : Math.max(24, safeArea().right),
                            paddingTop: platform.desktop
                              ? topVeilHeight(surface.persona) + (props?.topInset ?? 0)
                              : topBarHeight() + (props?.topInset ?? 0) + (surface.persona ? personaHeaderClearance() : wallpaper() && !HEADER_BAND ? TRANSCRIPT_HEAD_FADE : 12),
                            paddingBottom: isActive() ? foot().end : surface.lastFootEnd,
                          }}
                          accessibilityLabel={isPresented() ? tr("Conversation", "对话") : undefined}
                          footer={
                            <View class="w-full">
                              <If when={surfaceChannelPersona()}>
                                {(cp) => (
                                  <ChannelSetupBubble
                                    persona={cp}
                                    presence={surface.presence}
                                    active={surfaceLayerActive}
                                    rowCount={() => (isActive() ? transcriptRows().length : surface.frozenRows.length)}
                                    onHeightChange={onChannelFooterGrow}
                                  />
                                )}
                              </If>
                              <If when={streamForm()}>
                                {(dialog) => <PersonaQuestionBubble request={dialog()} onAnswer={answerDialog} presence={surface.presence} shortcuts={isActive() && focusedPane() === "primary"} />}
                              </If>
                              <If
                                when={surface.persona}
                                else={
                                  <ActivityLine
                                    active={isPresented}
                                    said={liveRowShown}
                                    hostedByTurn={hasRunningTurn}
                                    anchor={(node) => {
                                      if (node) {
                                        surface.ending = mountedEnding = node;
                                        if (activeSurfaceKey === currentKey) ending = node;
                                      } else {
                                        if (surface.ending === mountedEnding) surface.ending = undefined;
                                        if (ending === mountedEnding) ending = undefined;
                                      }
                                    }}
                                  />
                                }
                              >
                                <PipWorkingFooter
                                  active={isPresented}
                                  suppressed={() => streamForm() !== undefined}
                                  presence={surface.presence}
                                  anchor={(node) => {
                                    if (node) {
                                      surface.ending = mountedEnding = node;
                                      if (activeSurfaceKey === currentKey) ending = node;
                                    } else {
                                      if (surface.ending === mountedEnding) surface.ending = undefined;
                                      if (ending === mountedEnding) ending = undefined;
                                    }
                                  }}
                                  onSpaceOpenChange={() => {
                                    // The send's row insertion often starts its end-pin in this same turn;
                                    // let that coalescing microtask pass so the footer slot's final height is pinned too.
                                    queueMicrotask(() => {
                                      if (untracked(isActive) && bottomFollowing() && !isDragging) glideEndIntoPlace();
                                    });
                                  }}
                                />
                              </If>
                            </View>
                          }
                        >
                          {(row) => <TranscriptRow row={row()} activityMaxHeight={activityMaxHeight()} surfaceKey={currentKey} active={isPresented} presence={surface.presence} />}
                        </List>
                      </View>
                    </SurfaceActiveContext.Provider>
                    </LayerActive.Provider>
                  );
                }}
              </Each>
            </View>
            </TranscriptScopeContext.Provider>
          </MediaStreamContext.Provider>
        </If>
        <If when={presentation().stage === "transcript"}>
          <ScrollToBottomPill
            visible={!bottomFollowing() && distanceFromEnd() > FOLLOW_THRESHOLD}
            bottom={scrollPillBottom(visualFoot().end)}
            waiting={Boolean(pendingDialog()) || (headingDaemonSession() ?? currentDaemonSession())?.status === "blocked"}
            streaming={isRunning()}
            newCount={newMessageCount()}
            onPress={jumpToLatest}
          />
          <If when={!visualPersona()}>
            <PromptJumpPill visible={!find.open() && promptAway() !== undefined} prompt={promptAway} top={horizonInset()} onPress={jumpToPrompt} />
          </If>
        </If>
        {/* On phones and phone-narrow widths the composer stays docked at the bottom; the welcome/starting stage centers cleanly above it. */}
        <If when={(!platform.desktop || compactLayout()) && (presentation().stage === "welcome" || presentation().stage === "starting")}>
          <View
            class="flex-1"
            onPress={() => Keyboard.dismiss()}
            style={{ paddingTop: topBarHeight(), paddingBottom: Math.max(96, visualFoot().edge) }}
          >
            <HeroStage
              around={false}
              mode={() => (presentation().stage === "starting" ? "starting" : "welcome")}
              instant={() => heroInstant()}
              persona={visualPersona}
              personaSession={visualPersonaSession}
              personaName={visualPersonaName}
            />
          </View>
        </If>
        <If when={presentation().stage === "connect"}>
          <Connect />
        </If>
        <If when={presentation().stage === "failed"}>
          <Failure title={failure().title} detail={failure().detail} />
        </If>
      </View>
      <If when={visualPersona()}>
        <PipReplyFocusLayer track={replyFocusTrack} bottomClearance={() => Math.max(0, composerMeasuredHeight() + composerHomeInset() - 12)} />
      </If>
      <Waiting show={presentation().waitingOverlay} />
      <If when={platform.desktop}>
        <HeaderBand show={presentation().readingShell} height={topVeilHeight(visualPersona())} />
      </If>
      <If when={currentView().name !== "doc"}>
        <TopChrome
          pane="primary"
          mode={() => (visualPersona() ? "persona" : "coding")}
          personaReading={() => presentation().readingShell && visualPersona() && stage() === undefined}
          extraHover={personaHeaderHovered}
          headerBandVisible={() => presentation().readingShell}
          holdSessionMeta={() => presentation().holdingOutgoing}
        />
      </If>
      <If when={presentation().readingShell && visualPersona() && stage() === undefined}>
        <PersonaHeader
          reading
          persona={visualPersonaSession}
          working={visualWorking}
          listening={() => !isSplitOpen() || focusedPane() === "primary"}
          focused={() => isSplitOpen() && focusedPane() === "primary"}
          onHoverChange={(on) => personaHeaderHovered.set(on)}
          drawer
        />
      </If>
      <FindBar
        open={find.open}
        focusTick={find.focusTick}
        top={() => findBarTop(visualPersona())}
        query={find.query}
        hasSettledQuery={find.hasSettledQuery}
        activeIndex={find.activeIndex}
        total={find.total}
        onQueryChange={find.setQuery}
        onNext={find.stepNext}
        onPrev={find.stepPrev}
        onClose={() => find.close(true)}
      />
      {/* The composer's column: the spacers over and under it are where it stands (`hero`). */}
      <View
        class="pointer-events-none absolute inset-0 z-10"
        onLayout={(e) => {
          paneWidth = e.bounds.size.width;
          paneHeight = e.bounds.size.height;
          viewHeight.set(Math.round(e.bounds.size.height));
          setThrowPaneSize(e.bounds.size.width, e.bounds.size.height, undefined, stageInset());
          if (!resizeBurstActive() || pipReplyTarget() || pipLongPressTarget() || pipMessageMenu()) bumpReplyFocusTrack();
        }}
      >
        <View class="pointer-events-none" style={{ flexGrow: hero() ? HERO.rise : 1, flexShrink: 1, flexBasis: hero() ? HERO.head : 0 }} />
        <View
          testID={hero() ? "composer-hero" : "composer-docked"}
          class="pointer-events-none relative"
          style={{ marginBottom: composerHomeInset(), transform: [{ translateY: slide }] }}
          onLayout={(e) => {
            const h = Math.round(e.bounds.size.height);
            const persona = untracked(visualPersona);
            composerMeasuredMode = persona ? "persona" : "coding";
            composerMeasuredHeight.set(h);
            const clean = !composerDraft() && composerAttachments().length === 0 && composerDocs().length === 0 && composerFiles().length === 0;
            if (clean && Math.abs(h - exactRestFigure(persona)) <= 8) {
              if (persona) figurePersona.set(h);
              else figureCoding.set(h);
            }
            if (untracked(hero)) heroFigure = h;
            notifyThrowComposerLayout();
          }}
        >
          <View class="pointer-events-none absolute inset-0" style={{ transform: [{ translateY: Animated.subtract(stand, slide) }] }}>
            <If when={stage() !== undefined}>
              {/* The stage is the pane's content: it dims and lands with it, and fades on its own once the composer has left it. */}
              <View class="pointer-events-none absolute inset-0" style={{ opacity: hero() ? pane : stageFade }}>
                <If when={stage() === "welcome" || stage() === "starting"}>
                  <HeroStage
                    mode={() => (stage() === "starting" ? "starting" : "welcome")}
                    fading={() => !hero()}
                    instant={() => heroInstant()}
                    persona={visualPersona}
                    personaSession={visualPersonaSession}
                    personaName={visualPersonaName}
                  />
                </If>
              </View>
            </If>
            <Waiting around show={isLeavingSession() && hero()} />
          </View>
          {platform.desktop ? (
            <Composer
              edgePadding={isSplitOpen() ? "px-5" : undefined}
              personaName={() => (visualPersona() ? visualPersonaName() : undefined)}
              working={visualWorking}
              holdPresentation={() => presentation().holdingOutgoing}
              onAttachImage={props?.onAttachImage}
              onAttachFile={props?.onAttachFile}
              onVoice={props?.onVoice}
              voiceActive={props?.voiceActive}
            />
          ) : (
            <MobileComposer
              personaName={() => (visualPersona() ? visualPersonaName() : undefined)}
              working={visualWorking}
              onAttachImage={props?.onAttachImage}
              onAttachFile={props?.onAttachFile}
              onVoice={props?.onVoice}
              voiceActive={props?.voiceActive}
            />
          )}
        </View>
        <View
          class="pointer-events-none"
          style={{ flexGrow: hero() ? HERO.sink : 0, flexShrink: 1, flexBasis: hero() ? HERO.foot : 0 }}
          onLayout={(e) => {
            if (hero()) drop = e.bounds.size.height;
          }}
        />
      </View>
      <If when={visualPersona()}>
        <PipThrowLayer smsSlotOf={smsSlotOf} />
      </If>
      <If when={visualPersona()}>
        <PipLongPressFocusLayer track={replyFocusTrack} />
      </If>
      <If when={visualPersona()}>
        <PipMessageMenuLayer />
        <MobileBubbleSheetLayer />
      </If>
      <WorkspaceMobileSheet />
      <If when={repaint() % 2 === 0}>
        <View class="pointer-events-none absolute size-0" />
      </If>
    </View>
    </LayerActive.Provider>
  );
}
