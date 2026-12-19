import { Animated, cleanup, context, createAnimatedValue, effect, Image, Keyboard, openUrl, platform, reduceMotion, Scroll, signal, Text, untracked, View } from "nsh";
import type { JSX, ScrollEvent, Signal, ViewRef } from "nsh";
import { Button as BaseButton, Collapsible, TextView } from "nsh/base";
import { Menu } from "nsh/desktop";
import { sourceIcon } from "../lib/automation";
import type { AutomationReceipt } from "../lib/automation-receipt";
import { automationOf, automationsReady, openAutomationDetail, openAutomationLink } from "../store/triggers";
import type { FindMatchState } from "../lib/find-in-chat";
import { clip, clockTime, conversationTime, validTimestamp } from "../lib/format";
import { chatProseMeasure, chatStage, CODING_USER_BUBBLE_CAPS, mobileUserBubbleCaps, smsUserBubbleCaps } from "../lib/layout";
import { activeLanguage, tr, tf, tp } from "../lib/i18n";
import { lruGet, lruSet } from "../lib/lru-map";
import { type DocPart, replyExcerpt, splitDocMessage } from "../lib/doc-wire";
import { edgeFadeMask } from "../lib/scroll-mask";
import {
  extractMarkdownMediaPaths,
  extractPresentedMedia,
  extractToolResultMedia,
  imageContentSrc,
  resolveMediaTarget,
  splitFileMessage,
  type FileAttachment,
  type MediaItem,
} from "../lib/media";
import { compactLayout, hapticSelection, isTouchLayout, markHorizontalScrollTouch } from "../lib/layout";
import { hardBreakLines, measuredUserLineCount, noteUserMeasuredLines, roughUserLines, USER_FOLD_LINES, USER_PREFOLD_LINES } from "../lib/user-lines";
import { hasUserMarkdown, userMarkdownExtraFoldLines } from "../lib/user-markdown";
import { userAnchor } from "../lib/pip-anchors";
import { createPipLongPress } from "../lib/pip-long-press";
import type { ImageContent } from "../pi/protocol";
import { type Row, type ToolRow, withoutPreamble, withoutImageNotes } from "../pi/transcript";
import type { TriggerSourceType } from "../pi/triggers";
import {
  type ActivityRow,
  describeActiveStep,
  describeActivity,
  describeToolCall,
  describeToolsSummary,
  describeTurn,
  elapsedSeconds,
  classifyTool,
  type DiffStats,
  type DisplayRow,
  type DisplayUserRow,
  type EventGroupRow,
  type PipRowSlot,
  type TimeDividerRow,
  thinkingLabel,
  type TurnHeaderRow,
} from "../pi/turns";
import type { Mood } from "../mascot/geometry";
import { Pip } from "../mascot/Pip";
import { openMobileBubbleSheet } from "../mobile/BubbleSheet";
import {
  activeAgent,
  activeTranscriptHasEarlier,
  conversationKey,
  copyMessage,
  copyText,
  activePersonaId,
  currentDaemonSession,
  daemonSessionOfId,
  forkFrom,
  isPersonaSession,
  messageQueue,
  openDaemonSession,
  openLocalFile,
  pipMood,
  retryFailedMessage,
  takeQueued,
  transcriptRows,
  earlierHistoryState,
  retryEarlierRows,
  wallpaper,
  workspacePath,
} from "../store/app";
import { backend } from "../store/backend";
import { docTabTitle, titleLine } from "../store/docs";
import { openDocIfThere } from "../store/tabs";
import { DotMatrixSpinner } from "../ui/DotMatrixSpinner";
import { openPipMessageMenu, pipFocusCoveredId, pipMessageMenu } from "../store/pip-interactions";
import { IconButton } from "../ui/Button";
import { Icon, type IconName } from "../ui/Icon";
import { popupMenu } from "../ui/menu";
import { appForeground, DURATION, EASING, isRowSeen, keepLast, Presence, useRowEntrance, useSmsBubbleEntrance } from "../ui/motion";
import { traceMotion } from "../ui/motion-trace";
import { useBubbleLag } from "../ui/bubble-lag";
import { currentSmsBubbleInnerWidth, invalidateSmsThrowTarget, isSmsBubbleFlying, registerThrowBubbleNode, wasSmsBubbleThrown } from "../ui/pip-throw";
import { RollingText } from "../ui/RollingText";
import { FOCUS_RING, HOVER_REVEAL, PRESS, PRESS_SCALE } from "../ui/styles";
import { tip } from "../ui/Tip";
import { bubbleLeading, bubbleLineHeight, bubbleType, readingType, codeType, uiHeight, uiMinHeight, uiType } from "../ui/typography";
import { readingSize, FONT_SIZES } from "../store/prefs";
import { MediaGallery, MediaStreamContext, mediaZoomOptions, openMediaZoom } from "./Media";
import { PersonaCreatedCard } from "./PersonaCreatedCard";
import { PipMessageAdornments, PipMessageHoverActions, PipQuotePreview, pipMenuNode, pipMessageNode, registerPipMenuNode, registerPipMessageNode, SurfaceActiveContext } from "./PipAdornments";
import { BubbleTail, PipAvatarBadge, PipBubbleView, smsOutgoingRadius, useSmsOutgoingBubbleMotion, type PipPresenceScope } from "./PipPresence";
import { beginMeasuredPipLongPressFocus } from "./pip-focus-measure";
import { evictProseConversation, proseClasses, ProseBlock, proseVeilUntil, switchProseConversation, type PipBubbleRow, type ProseRow } from "./Prose";
import { UserMarkdown } from "./UserMarkdown";

/**
 * The rows of the chat. `List` recycles its cells, so every row reads its
 * reactive props inside effects/accessors and keeps expand/collapse state in
 * module-level maps keyed by stable row or fold ID.
 */

/**
 * What the reader folded and unfolded, by conversation and by row. A press is
 * the only thing that writes here, and what it wrote holds: through the run
 * going on and ending, the next message, a change of session and back.
 *
 * The conversation is the one the rows on screen belong to (`conversationKey`,
 * set in the same turn as the rows), never the agent's word on its session,
 * which lags a session change: no conversation is shown under another's folds,
 * and one shown again has its own with the click. Its rows are found again by
 * their ids, which a conversation keeps when it is loaded again (`Transcript.adopt`).
 */
const choices = signal<Record<number, Record<string, boolean>>>({});

/** What the reader said on a fold, if they pressed it. */
const chosen = (id: string): boolean | undefined => choices()[conversationKey()]?.[id];

/**
 * Automatic folds commit once the reply is lit. Only reader-initiated folds
 * use a scoped spring: even a scoped layout animation moves the virtualized
 * list's sibling cells, leaving the finished reply shifted while it settles.
 */
const FOLD_SETTLE_MS = 275;
/** How many conversations' folds are kept: those left longest ago go first. */
const CHOICES_KEPT = 32;
/** Under what a press on the working turn is kept as the reader's say on the work, beside their say on the turn. */
const workOf = (id: string) => `work:${id}`;

/** Isolated per-pane fold controller shared identically by the primary and split transcripts. */
export interface FoldController {
  chosen: (id: string) => boolean | undefined;
  said: (id: string) => boolean | undefined;
  byDefault: (id: string, working: boolean, hasDetails?: boolean) => boolean;
  isOpen: (id: string, fallback: boolean) => boolean;
  toggle: (id: string, fallback: boolean) => void;
  toggleTurn: (id: string, open: boolean, running: boolean) => void;
  isTurnClosing: (id: string) => boolean;
  trackFoldState: () => void;
  foldProjectionToken: () => unknown;
  processTurns: () => ReadonlyMap<string, { turn: string; at: number }>;
  setProcessTurns: (rows: ReadonlyMap<string, { turn: string; at: number }>) => void;
  closingPhase: (turnId: string) => "arming" | "collapsing" | undefined;
  openingPhase: (turnId: string) => "arming" | "expanding" | undefined;
  trackPhases: () => void;
  onFoldToggle: (anchor: () => void) => void;
  onFoldSettled: (fn: () => void) => void;
  enterConversation: (key: number) => void;
  dispose: () => void;
}

/**
 * Creates a pane-scoped fold controller keyed by a monotonic conversation key
 * (never a lagging session id). Primary and split panes each own one so
 * toggling, auto-folding, switching, or closing one pane never perturbs the other.
 */
export function createFoldController(
  keyOf: () => number,
  store?: Signal<Record<number, Record<string, boolean>>>,
  readChosen?: (id: string) => boolean | undefined,
): FoldController {
  const foldChoices = store ?? signal<Record<number, Record<string, boolean>>>({});
  const getChosen = readChosen ?? ((id: string): boolean | undefined => foldChoices()[keyOf()]?.[id]);

  function choose(id: string, open: boolean, also?: string) {
    const key = untracked(keyOf);
    foldChoices.update((all) => ({ ...all, [key]: { ...all[key], [id]: open, ...(also ? { [also]: open } : {}) } }));
  }

  /** Whether a disclosure shows its body: explicit user choice wins, else `fallback`. */
  const isOpen = (id: string, fallback: boolean) => getChosen(id) ?? fallback;

  /**
   * What the chat does before a fold the reader pressed opens or closes: it lets
   * go of the end, so the list keeps its offset and the row pressed stays under
   * the pointer while what follows it moves (the folds). Following, the list
   * would keep its end in place and push the pressed row up instead.
   */
  let anchorFold: () => void = () => {};
  let foldSettled: () => void = () => {};
  let processTurns = new Map<string, { turn: string; at: number }>();

  const closingTurns = signal<Record<string, "arming" | "collapsing">>({});
  const openingTurns = signal<Record<string, "arming" | "expanding">>({});
  const pendingAutoClose = new Set<string>();
  const autoFoldCommit = signal(0);
  const foldTimers = new Map<string, ReturnType<typeof setTimeout>[]>();
  let watched = { key: -1, seen: new Set<string>() };
  let shownKeys: number[] = [];
  let foldToken: { key: number; choices?: Record<string, boolean>; closing: Record<string, "arming" | "collapsing">; commit: number } | undefined;

  function clearTurnTimers(id: string) {
    const timers = foldTimers.get(id);
    if (timers) {
      for (const timer of timers) clearTimeout(timer);
      foldTimers.delete(id);
    }
    pendingAutoClose.delete(id);
  }

  function scheduleAutoFold(id: string) {
    clearTurnTimers(id);
    pendingAutoClose.add(id);
    // Wait for the last word, then remove the process in one layout pass.
    // A Collapsible reveal here interpolates sibling list cells at run settle.
    const collapse = () => {
      clearTurnTimers(id);
      autoFoldCommit.update((n) => n + 1);
      foldSettled();
    };
    const tCollapse = setTimeout(() => {
      const wait = proseVeilUntil() - Date.now();
      if (wait <= 0) {
        collapse();
        return;
      }
      foldTimers.set(id, [setTimeout(collapse, wait)]);
    }, 16);
    foldTimers.set(id, [tCollapse]);
  }

  const toggle = (id: string, fallback: boolean) => {
    anchorFold();
    choose(id, !untracked(() => isOpen(id, fallback)));
  };

  /**
   * Opens or closes a turn's fold (the process fold): opening, its rows mount
   * at 0pt and spring open with staggered opacity/glide; closing, they spring to
   * 0pt and fade out before leaving the list, so nothing pops or blinks out.
   *
   * The press is the reader's say on the turn. On the turn the run is on it is
   * also their say on the work (`said`): folded, the work stays folded as it
   * goes on past a message sent into it. A press on a turn that is over says
   * nothing on the work: a look inside an earlier part opens that part alone.
   */
  function toggleTurn(id: string, open: boolean, running: boolean) {
    anchorFold();
    const wasPendingClose = !running && pendingAutoClose.has(id);
    clearTurnTimers(id);
    // The turn is the reader's from here on: no fold of its own is left to make.
    watched.seen.delete(id);
    const work = running ? workOf(id) : undefined;
    if (reduceMotion() || wasPendingClose) {
      closingTurns.update(({ [id]: _, ...rest }) => rest);
      openingTurns.update(({ [id]: _, ...rest }) => rest);
      choose(id, wasPendingClose ? true : !open, work);
      if (wasPendingClose) foldSettled();
      return;
    }
    if (!open) {
      const wasClosing = closingTurns()[id] !== undefined;
      closingTurns.update(({ [id]: _, ...rest }) => rest);
      if (wasClosing) {
        openingTurns.update((all) => ({ ...all, [id]: "expanding" }));
        choose(id, true, work);
        const tDone = setTimeout(() => {
          clearTurnTimers(id);
          openingTurns.update(({ [id]: _, ...rest }) => rest);
          foldSettled();
        }, FOLD_SETTLE_MS);
        foldTimers.set(id, [tDone]);
        return;
      }
      openingTurns.update((all) => ({ ...all, [id]: "arming" }));
      choose(id, true, work);
      const tExpand = setTimeout(() => {
        openingTurns.update((all) => (all[id] ? { ...all, [id]: "expanding" } : all));
      }, 20);
      const tDone = setTimeout(() => {
        clearTurnTimers(id);
        openingTurns.update(({ [id]: _, ...rest }) => rest);
        foldSettled();
      }, 20 + FOLD_SETTLE_MS);
      foldTimers.set(id, [tExpand, tDone]);
      return;
    }
    openingTurns.update(({ [id]: _, ...rest }) => rest);
    closingTurns.update((all) => ({ ...all, [id]: "collapsing" }));
    choose(id, false, work);
    const tDone = setTimeout(() => {
      clearTurnTimers(id);
      closingTurns.update(({ [id]: _, ...rest }) => rest);
      foldSettled();
    }, FOLD_SETTLE_MS);
    foldTimers.set(id, [tDone]);
  }

  function byDefault(id: string, working: boolean, hasDetails = true): boolean {
    const key = keyOf();
    if (watched.key !== key) watched = { key, seen: new Set() };
    if (working) {
      watched.seen.add(id);
      return true;
    }
    if (!watched.seen.has(id)) return pendingAutoClose.has(id);
    watched.seen.delete(id);
    if (!hasDetails || untracked(reduceMotion)) return false;
    scheduleAutoFold(id);
    // The header holds its open frame until the fold's own pass: head and body
    // fold in one commit — never a folded head over a still-open process.
    return pendingAutoClose.has(id);
  }

  function enter(key: number) {
    for (const id of [...foldTimers.keys()]) clearTurnTimers(id);
    pendingAutoClose.clear();
    if (Object.keys(untracked(closingTurns)).length > 0) closingTurns.set({});
    if (Object.keys(untracked(openingTurns)).length > 0) openingTurns.set({});
    // What was watched in the conversation left is not watched any more (one with no turn to show, an empty
    // chat, asks `turnDefault` nothing and would leave it standing): coming back finds no fold left to play.
    if (watched.key !== key) watched = { key: -1, seen: new Set() };

    shownKeys = [...shownKeys.filter((shown) => shown !== key), key];
    if (shownKeys.length > CHOICES_KEPT) {
      const gone = shownKeys.splice(0, shownKeys.length - CHOICES_KEPT);
      foldChoices.update((all) => {
        const kept = { ...all };
        for (const old of gone) delete kept[old];
        return kept;
      });
    }
  }

  function dispose() {
    for (const id of [...foldTimers.keys()]) clearTurnTimers(id);
    pendingAutoClose.clear();
    watched = { key: -1, seen: new Set() };
    processTurns = new Map();
  }

  return {
    chosen: getChosen,
    said: (id: string) => getChosen(workOf(id)),
    byDefault,
    isOpen,
    toggle,
    toggleTurn,
    isTurnClosing: (id: string) => pendingAutoClose.has(id) || closingTurns()[id] !== undefined,
    trackFoldState: () => {
      closingTurns();
      autoFoldCommit();
    },
    foldProjectionToken: () => {
      const key = keyOf();
      const chosenForConversation = foldChoices()[key];
      const closing = closingTurns();
      const commit = autoFoldCommit();
      if (
        foldToken &&
        foldToken.key === key &&
        foldToken.choices === chosenForConversation &&
        foldToken.closing === closing &&
        foldToken.commit === commit
      ) {
        return foldToken;
      }
      foldToken = { key, choices: chosenForConversation, closing, commit };
      return foldToken;
    },
    processTurns: () => processTurns,
    setProcessTurns: (rows: ReadonlyMap<string, { turn: string; at: number }>) => {
      processTurns = rows as Map<string, { turn: string; at: number }>;
    },
    closingPhase: (turnId: string) => closingTurns()[turnId],
    openingPhase: (turnId: string) => openingTurns()[turnId],
    trackPhases: () => {
      closingTurns();
      openingTurns();
    },
    onFoldToggle: (anchor: () => void) => {
      anchorFold = anchor;
    },
    onFoldSettled: (fn: () => void) => {
      foldSettled = fn;
    },
    enterConversation: enter,
    dispose,
  };
}

const primaryFolds = createFoldController(conversationKey, choices, chosen);

export function onFoldToggle(anchor: () => void) {
  primaryFolds.onFoldToggle(anchor);
}

export function onFoldSettled(fn: () => void) {
  primaryFolds.onFoldSettled(fn);
}

/** The rows each turn's fold shows, by row id, with their place among them: set by the chat with every projection. */
export function setProcessTurns(rows: ReadonlyMap<string, { turn: string; at: number }>) {
  primaryFolds.setProcessTurns(rows);
}

const horizonPromptId = signal<string | undefined>(undefined);
let horizonPromptNodeCallback: (node: ViewRef | undefined) => void = () => {};
let currentHorizon: { id: string; node: ViewRef } | undefined;

function reportHorizon(id: string, node: ViewRef | undefined) {
  if (node) {
    if (currentHorizon?.id === id && currentHorizon?.node === node) return;
    currentHorizon = { id, node };
    horizonPromptNodeCallback(node);
  } else if (currentHorizon?.id === id) {
    currentHorizon = undefined;
    horizonPromptNodeCallback(undefined);
  }
}

/** Registers the active sent user bubble id so the chat can measure when it reaches the reading horizon. */
export function setHorizonPrompt(id: string | undefined, onNode: (node: ViewRef | undefined) => void) {
  horizonPromptNodeCallback = onNode;
  if (!id) currentHorizon = undefined;
  horizonPromptId.set(id);
}

/** Pane-local transcript context so secondary split panes share `TranscriptRow` with zero primary state leakage. */
export interface TranscriptPaneScope {
  folds: FoldController;
  isPersona: () => boolean;
  cwd: () => string;
  mood: () => Mood;
  rows: () => readonly Row[];
  horizonPromptId: () => string | undefined;
  reportHorizon: (id: string, node: ViewRef | undefined) => void;
  codingUserBubbleCaps?: readonly [string, string];
  allowPrimaryActions?: boolean;
  findMatchOf?: (rowId: string) => FindMatchState;
}

export const PRIMARY_TRANSCRIPT_SCOPE: TranscriptPaneScope = {
  folds: primaryFolds,
  isPersona: isPersonaSession,
  cwd: workspacePath,
  mood: pipMood,
  rows: transcriptRows,
  horizonPromptId: () => horizonPromptId(),
  reportHorizon,
  codingUserBubbleCaps: CODING_USER_BUBBLE_CAPS,
  allowPrimaryActions: true,
};

export const TranscriptScopeContext = context<TranscriptPaneScope>(PRIMARY_TRANSCRIPT_SCOPE);

const RECALL_MS = 210;
const recallingUsers = signal<Record<string, { row: Extract<Row, { kind: "user" }>; prevId?: string }>>({});
const recallTimers = new Map<string, ReturnType<typeof setTimeout>>();

/** Read inside `displayRows` so a recalled queued bubble stays mounted while collapsing out. */
export function trackRecallingUsers() {
  recallingUsers();
}

export function recallingUserSnapshots(): Readonly<Record<string, { row: Extract<Row, { kind: "user" }>; prevId?: string }>> {
  return untracked(recallingUsers);
}

function recallQueuedRow(row: Extract<Row, { kind: "user" }>, edit: boolean) {
  if (untracked(reduceMotion)) {
    void takeQueued(row.id, edit);
    return;
  }
  const list = untracked(transcriptRows);
  const idx = list.findIndex((item) => item.id === row.id);
  const prevId = idx > 0 ? list[idx - 1].id : undefined;
  const existing = recallTimers.get(row.id);
  if (existing) clearTimeout(existing);
  recallingUsers.update((all) => ({ ...all, [row.id]: { row, prevId } }));
  recallTimers.set(
    row.id,
    setTimeout(() => {
      recallTimers.delete(row.id);
      recallingUsers.update(({ [row.id]: _, ...rest }) => rest);
    }, RECALL_MS),
  );
  void takeQueued(row.id, edit);
}

/** Read inside `displayRows` so projection re-runs when a turn finishes collapsing. */
export function trackFoldState() {
  primaryFolds.trackFoldState();
}

/** Opaque, identity-stable projection token for every signal-backed fold input. */
export function foldProjectionToken() {
  return primaryFolds.foldProjectionToken();
}

/** Whether `id`'s process rows stay mounted in `displayRows` while collapsing to 0pt. */
export function isTurnClosing(id: string): boolean {
  return primaryFolds.isTurnClosing(id);
}

/**
 * How a row of a turn's process folds open or shut. Recycled `List` cells are
 * keyed by `id()`: rebinding to another row snaps `Collapsible` immediately
 * without animating the recycled cell, while transitions of the bound row's
 * own turn animate height + opacity + `translateY`.
 */
function useProcessFold(id: () => string, folds: FoldController, trackRecall: boolean) {
  const cellOpen = signal(true);
  const reveal = signal(true);
  const opacity = createAnimatedValue(1);
  const translateY = createAnimatedValue(0);
  let trackedId = "";
  let currentOpen = true;
  let rearmSeq = 0;

  const desiredState = (rowId: string): { open: boolean; phase: "steady" | "arming" | "expanding" | "collapsing"; at: number; recall?: boolean } => {
    if (trackRecall && recallingUsers()[rowId]) return { open: false, phase: "collapsing", at: 0, recall: true };
    const place = folds.processTurns().get(rowId);
    if (!place) return { open: true, phase: "steady", at: 0 };
    if (folds.closingPhase(place.turn) === "collapsing") return { open: false, phase: "collapsing", at: place.at };
    const openPhase = folds.openingPhase(place.turn);
    if (openPhase === "arming") return { open: false, phase: "arming", at: place.at };
    if (openPhase === "expanding") return { open: true, phase: "expanding", at: place.at };
    return { open: true, phase: "steady", at: place.at };
  };

  effect(() => {
    const rowId = id();
    if (trackRecall) recallingUsers();
    folds.trackPhases();
    untracked(() => {
      const { open: nextOpen, phase, at, recall } = desiredState(rowId);
      const rebound = rowId !== trackedId;
      trackedId = rowId;

      if (rebound) {
        const seq = ++rearmSeq;
        void opacity.stop();
        void translateY.stop();
        opacity.set(nextOpen ? 1 : 0);
        translateY.set(nextOpen ? 0 : recall ? 6 : -6);
        if (nextOpen !== currentOpen) {
          currentOpen = nextOpen;
          reveal.set(false);
          cellOpen.set(nextOpen);
          queueMicrotask(() => {
            if (rearmSeq === seq) reveal.set(true);
          });
        }
        return;
      }

      if (nextOpen === currentOpen) return;
      currentOpen = nextOpen;
      if (!reveal()) reveal.set(true);
      cellOpen.set(nextOpen);

      void opacity.stop();
      void translateY.stop();
      if (reduceMotion()) {
        opacity.set(nextOpen ? 1 : 0);
        translateY.set(0);
        return;
      }
      if (nextOpen) {
        const delay = phase === "expanding" ? Math.min(at, 6) * 24 : 0;
        opacity.set(0);
        translateY.set(-6);
        void opacity.timing(1, { duration: 200, delay, easing: EASING.entrance });
        void translateY.timing(0, { duration: 240, delay, easing: EASING.signature });
      } else {
        void opacity.timing(0, { duration: 150, easing: EASING.exit });
        void translateY.timing(recall ? 6 : -4, { duration: 180, easing: EASING.exit });
      }
    });
  });

  cleanup(() => {
    rearmSeq++;
    void opacity.stop();
    void translateY.stop();
  });

  return {
    open: cellOpen,
    reveal,
    isFolding: () => {
      if (trackRecall && recallingUsers()[id()]) return true;
      const place = folds.processTurns().get(id());
      if (!place) return false;
      return folds.closingPhase(place.turn) !== undefined || folds.openingPhase(place.turn) !== undefined;
    },
    style: { opacity, transform: [{ translateY }] },
  };
}

/** The reader's own say on a turn's fold, if they pressed its header. */
export const turnChoice = primaryFolds.chosen;

/** What the reader said on the work while the run was on this turn, if they pressed its header then. */
export const turnSay = primaryFolds.said;

/**
 * Whether a turn's process shows when the reader said nothing on it: open
 * while the run is `working` on it, folded once it is over — before a reader
 * following the end and before one reading elsewhere alike.
 */
export function turnDefault(id: string, working: boolean, hasDetails = true): boolean {
  return primaryFolds.byDefault(id, working, hasDetails);
}

/**
 * Another conversation fills the list (`key`). The reader's folds are kept by
 * conversation and need no swap; what is keyed by row id alone — folds in
 * motion, the veil, the prose cache — clears, since those ids mean other rows
 * in another conversation.
 */
export function enterConversation(key: number) {
  for (const timer of recallTimers.values()) clearTimeout(timer);
  recallTimers.clear();
  if (Object.keys(untracked(recallingUsers)).length > 0) recallingUsers.set({});
  currentHorizon = undefined;
  primaryFolds.enterConversation(key);

  replyActionRows.clear();
  heldActionRows.clear();
  switchProseConversation(key);
}

/** Releases row-scoped prose/bubble caches once a conversation's Keep-Alive surface is evicted. */
export function evictConversation(key: number) {
  evictProseConversation(key);
}

function UserImages(props: {
  rowId: string;
  images: readonly ImageContent[];
  missing: number;
  onContextMenu: (e: { pagePosition: { x: number; y: number } }) => void;
}) {
  const scope = TranscriptScopeContext();
  const surfaceActive = SurfaceActiveContext().active;
  const getStream = MediaStreamContext();
  const totalCount = () => props.images.length + props.missing;
  const mediaItems = (): MediaItem[] =>
    props.images.map((img, idx) => {
      const local = img.cachePath ?? img.path;
      const resolved = local ? resolveMediaTarget(local, scope.cwd(), backend().home()) : undefined;
      return {
        id: `${props.rowId}:img:${idx}`,
        kind: "image",
        title:
          totalCount() > 1
            ? tf("Image {idx} of {totalCount}", "图片 {idx} / {totalCount}", {"idx": idx + 1, "totalCount": totalCount()})
            : tr("Image", "图片"),
        mimeType: img.mimeType,
        ...(resolved?.path ? { path: resolved.path } : {}),
        ...(resolved?.src ? { src: resolved.src } : {}),
        ...(img.data ? { data: img.data } : {}),
      };
    });

  return (
    <If
      when={props.images.length > 0}
      else={
        <View
          testID={surfaceActive() ? "message-image-fallback" : undefined}
          onContextMenu={props.onContextMenu}
          class="select-none flex-row items-center gap-1.5 rounded-xl corner-squircle border-[0.5px] border-hairline bg-secondary/70 px-2.5 py-1.5"
        >
          <Icon name="image" size={14} tone="muted-foreground" />
          <Text class={`${uiType("xs")} text-muted-foreground`}>
            {tp(props.missing, "{count} image", "{count} images", "{count} 张图片")}
          </Text>
        </View>
      }
    >
      <View class="max-w-full flex-row flex-wrap justify-end gap-1.5" onContextMenu={props.onContextMenu}>
        <Each of={props.images} key="index">
          {(image, index) => (
            <View
              testID={surfaceActive() ? "message-image" : undefined}
              role="button"
              onPress={() => {
                const local = mediaItems();
                const picked = local[index()];
                if (picked) openMediaZoom(picked, mediaZoomOptions(getStream, local));
              }}
              onContextMenu={props.onContextMenu}
              accessibilityLabel={
                totalCount() > 1
                  ? tf("Preview image {index}", "预览第 {index} 张图片", {"index": index() + 1})
                  : tr("Preview image", "预览图片")
              }
              class={`relative size-18 shrink-0 overflow-hidden rounded-xl corner-squircle bg-secondary ${PRESS} ${PRESS_SCALE} ${FOCUS_RING}`}
            >
              <Image
                src={imageContentSrc(image())}
                class="size-full"
                style={{ objectFit: "cover" }}
                accessibilityLabel={
                  totalCount() > 1
                    ? tf("Sent image {index}", "已发送的图片 {index}", {"index": index() + 1})
                    : tr("Sent image", "已发送的图片")
                }
              />
              {/* The edge is drawn over the pixels, so a white screenshot still has one. */}
              <View class="pointer-events-none absolute inset-0 rounded-xl corner-squircle border-[0.5px] border-hairline-hover" />
            </View>
          )}
        </Each>
        <If when={props.missing > 0}>
          <View
            testID="message-image-fallback"
            class="size-18 shrink-0 select-none items-center justify-center gap-1 rounded-xl corner-squircle border-[0.5px] border-hairline bg-secondary/70"
          >
            <Icon name="image" size={16} tone="muted-foreground" />
            <Text class={`${uiType("xs")} text-muted-foreground`}>+{props.missing}</Text>
          </View>
        </If>
      </View>
    </If>
  );
}

function fileAttachmentToMedia(file: FileAttachment, id: string, cwd = workspacePath()): MediaItem {
  const resolved = resolveMediaTarget(file.path, cwd, backend().home());
  return {
    id,
    kind: file.kind,
    title: file.name,
    path: resolved?.path ?? file.path,
    ...(resolved?.src ? { src: resolved.src } : {}),
    ...(file.mimeType ? { mimeType: file.mimeType } : resolved?.mimeType ? { mimeType: resolved.mimeType } : {}),
    ...(typeof file.size === "number" ? { size: file.size } : {}),
    ...(resolved?.isMarkdown ? { isMarkdown: true } : {}),
  };
}

/** The fixed-slot retry control at an iMessage bubble's left: red failure badge ↔ spinning resend indicator, never layout-affecting. */
function UserDeliveryRetry(props: { row: DisplayUserRow }) {
  const state = () => props.row.deliveryState;
  const count = () => props.row.failCount ?? 0;
  const badgeOpacity = createAnimatedValue(0);
  const badgeScale = createAnimatedValue(0.5);
  const badgeX = createAnimatedValue(0);
  const spinnerOpacity = createAnimatedValue(0);
  const spinnerScale = createAnimatedValue(0.5);
  let trackedId = untracked(() => props.row.id);
  let shakenFailure: string | undefined;

  effect(() => {
    const id = props.row.id;
    const st = state();
    const failures = count();
    const reduced = reduceMotion();
    untracked(() => {
      if (id !== trackedId) {
        trackedId = id;
        shakenFailure = undefined;
        void badgeOpacity.stop();
        void badgeScale.stop();
        void badgeX.stop();
        void spinnerOpacity.stop();
        void spinnerScale.stop();
        badgeOpacity.set(0);
        badgeScale.set(0.5);
        badgeX.set(0);
        spinnerOpacity.set(0);
        spinnerScale.set(0.5);
        return;
      }
      if (st === "failed") {
        void spinnerOpacity.stop();
        void spinnerScale.stop();
        void spinnerOpacity.timing(0, { duration: reduced ? 0 : 120, easing: EASING.exit });
        void spinnerScale.timing(0.5, { duration: reduced ? 0 : 120, easing: EASING.exit });
        const failureKey = `${id}:${failures}`;
        if (reduced) {
          badgeOpacity.set(1);
          badgeScale.set(1);
          badgeX.set(0);
          shakenFailure = failureKey;
        } else if (shakenFailure !== failureKey) {
          shakenFailure = failureKey;
          void badgeOpacity.stop();
          void badgeScale.stop();
          void badgeX.stop();
          badgeOpacity.set(0);
          badgeScale.set(0.55);
          badgeX.set(0);
          void badgeOpacity.timing(1, { duration: 200, easing: EASING.entrance });
          void badgeScale.keyframes([0.55, 1.06, 1], { duration: 200, easing: EASING.entrance });
          void badgeX.keyframes([0, -3, 2.5, -1.5, 0.8, 0], { duration: 240, delay: 190, easing: EASING.inOut });
        } else {
          badgeOpacity.set(1);
          badgeScale.set(1);
        }
      } else if (st === "retrying") {
        shakenFailure = undefined;
        void badgeOpacity.stop();
        void badgeScale.stop();
        void spinnerOpacity.stop();
        void spinnerScale.stop();
        if (reduced) {
          badgeOpacity.set(0);
          spinnerOpacity.set(1);
          spinnerScale.set(1);
        } else {
          void badgeOpacity.timing(0, { duration: 150, easing: EASING.exit });
          void badgeScale.timing(0.5, { duration: 150, easing: EASING.exit });
          void spinnerOpacity.timing(1, { duration: 150, easing: EASING.entrance });
          void spinnerScale.timing(1, { duration: 150, easing: EASING.entrance });
        }
      } else {
        shakenFailure = undefined;
        void badgeOpacity.stop();
        void spinnerOpacity.stop();
        void spinnerScale.stop();
        if (reduced) {
          badgeOpacity.set(0);
          spinnerOpacity.set(0);
        } else {
          void badgeOpacity.timing(0, { duration: 140, easing: EASING.exit });
          void spinnerOpacity.timing(0, { duration: 180, easing: EASING.exit });
          void spinnerScale.timing(0.5, { duration: 180, easing: EASING.exit });
        }
      }
    });
  });
  cleanup(() => {
    void badgeOpacity.stop();
    void badgeScale.stop();
    void badgeX.stop();
    void spinnerOpacity.stop();
    void spinnerScale.stop();
  });

  const active = () => state() === "failed" || state() === "retrying";
  const reason = () => props.row.deliveryError || tr("Message was not delivered", "消息未送达");
  return (
    <View
      testID={active() ? "message-retry" : undefined}
      role={state() === "failed" ? "button" : undefined}
      accessibilityLabel={state() === "failed" ? tr("Retry message", "重发消息") : undefined}
      tooltip={state() === "failed" ? tip(`${reason()} · ${tr("Click to retry", "点击重发")}`) : undefined}
      onPress={state() === "failed" ? () => void retryFailedMessage(props.row.id) : undefined}
      class={`absolute -left-[30px] top-1/2 z-30 size-[22px] -translate-y-1/2 select-none items-center justify-center transition-transform duration-120 ease-out motion-reduce:transition-none ${
        state() === "failed" ? "hover:scale-[1.08] active:scale-[0.90]" : ""
      } ${active() ? "" : "pointer-events-none"}`}
    >
      <If when={active()}>
        <View class="absolute size-5 items-center justify-center rounded-full bg-destructive" style={{ opacity: badgeOpacity, transform: [{ translateX: badgeX }, { scale: badgeScale }] }}>
          <Text class={`${uiType("2xs")} font-bold text-destructive-foreground`}>!</Text>
        </View>
      </If>
      <View class="absolute size-[18px] items-center justify-center" style={{ opacity: spinnerOpacity, transform: [{ scale: spinnerScale }] }}>
        <View class={`size-[18px] rounded-full border-[1.5px] border-input border-t-brand ${appForeground() ? "motion-safe:animate-spin" : ""}`} />
      </View>
    </View>
  );
}

function UserRow(props: { row: DisplayUserRow; presence?: PipPresenceScope }) {
  const scope = TranscriptScopeContext();
  const isPersona = () => (props.presence?.isPersona ? props.presence.isPersona() : scope.isPersona());
  const allowPrimary = () => scope.allowPrimaryActions !== false;
  // The fork command names a message by its stable Pi tree entryId when known,
  // falling back to its screen ordinal only when no unloaded earlier history shifts it.
  const ordinal = () =>
    scope
      .rows()
      .filter((row) => row.kind === "user")
      .findIndex((row) => row.id === props.row.id);
  const canFork = () =>
    allowPrimary() &&
    activeAgent().driver === "pi" &&
    !queued() &&
    (Boolean(props.row.entryId) || (!activeTranscriptHasEarlier() && ordinal() >= 0));
  const triggerFork = () => void forkFrom({ index: ordinal(), entryId: props.row.entryId });
  const sms = () => props.row.sms;
  const isSms = () => Boolean(sms());
  const open = () => scope.folds.isOpen(props.row.id, false);
  /** The message as its words, attached documents, and attached files (`lib/doc-wire.ts`, `lib/media.ts`); read again only when the text is another. */
  let readText: string | undefined;
  let read: { said: string; docs: DocPart[]; files: FileAttachment[] } = { said: "", docs: [], files: [] };
  const parts = () => {
    const text = props.row.text;
    if (text !== readText) {
      readText = text;
      const fileSplit = splitFileMessage(text);
      const docSplit = splitDocMessage(fileSplit.said);
      read = { said: docSplit.said, docs: docSplit.docs, files: fileSplit.files };
    }
    return read;
  };
  const said = () => parts().said;
  const rich = () => hasUserMarkdown(said());
  const fileMedia = () => parts().files.map((file, idx) => fileAttachmentToMedia(file, `${props.row.id}:att:${idx}`, scope.cwd()));
  const applyMeasuredLines = (n: number) => {
    const wasFolded = folded();
    if (noteUserMeasuredLines(said(), readingSize(), n) && isSms() && folded() !== wasFolded) invalidateSmsThrowTarget(props.row.id, props.presence?.throwSurface);
  };
  const foldable = () => {
    const measured = measuredUserLineCount(said(), readingSize());
    if (measured !== undefined) return measured > USER_FOLD_LINES;
    const extra = rich() ? userMarkdownExtraFoldLines(said()) : 0;
    return (
      hardBreakLines(said()) + extra > USER_FOLD_LINES ||
      roughUserLines(said(), currentSmsBubbleInnerWidth(props.presence?.throwSurface), readingSize() / FONT_SIZES.reading.default) + extra >= USER_PREFOLD_LINES
    );
  };
  const folded = () => foldable() && !open();
  const fold = () => scope.folds.toggle(props.row.id, false);
  /** The queue still holds this message: its bubble stands where it was sent, but reads as waiting — not said into the run yet. */
  const queued = () => props.row.queued === true;
  /** The bubble's actions: a menu at the pointer on the desktops, a sheet under a held finger on a touch screen. */
  const bubbleMenu = (at: { x: number; y: number }) =>
    popupMenu(
      [
        { label: tr("Copy", "复制"), onSelect: () => void copyText(props.row.text) },
        // There is nothing in the session to fork at until the agent takes the message.
        ...(allowPrimary()
          ? queued()
            ? [
                { label: tr("Edit", "编辑"), onSelect: () => recallQueuedRow(props.row, true) },
                { label: tr("Remove From Queue", "从队列中移除"), onSelect: () => recallQueuedRow(props.row, false) },
              ]
            : canFork()
              ? [{ label: tr("Fork From Here", "从此处创建分支"), onSelect: triggerFork }]
              : []
          : []),
      ],
      at,
    );
  /** How it will go: into the run at its next step, or after the run is done. The queue keeps wire text; the row's is stripped. */
  const followsUp = () => {
    const said = (wire: string) => withoutPreamble(withoutImageNotes(wire));
    const q = messageQueue();
    return q.followUp.some((wire) => said(wire) === props.row.text) && !q.steering.some((wire) => said(wire) === props.row.text);
  };
  /** The queue's dim: a coding transcript's waiting bubble. An SMS bubble is sent the moment it is sent, queue or not. */
  const dimmed = () => queued() && !isSms();
  const bubbleTargetOpacity = () => (dimmed() ? 0.6 : props.row.deliveryState === "failed" ? 0.86 : 1);
  const bubbleOpacity = createAnimatedValue(untracked(bubbleTargetOpacity));
  const deliveryLift = createAnimatedValue(0);
  let trackedBubbleId = untracked(() => props.row.id);
  let wasOpacity = untracked(bubbleTargetOpacity);
  let liftedRetryId: string | undefined;
  effect(() => {
    const id = props.row.id;
    const targetOpacity = bubbleTargetOpacity();
    const deliveryState = props.row.deliveryState;
    const reduced = reduceMotion();
    untracked(() => {
      if (id !== trackedBubbleId) {
        trackedBubbleId = id;
        wasOpacity = targetOpacity;
        liftedRetryId = undefined;
        void bubbleOpacity.stop();
        void deliveryLift.stop();
        bubbleOpacity.set(targetOpacity);
        deliveryLift.set(0);
        return;
      }
      if (targetOpacity !== wasOpacity) {
        wasOpacity = targetOpacity;
        void bubbleOpacity.stop();
        if (reduced) bubbleOpacity.set(targetOpacity);
        else void bubbleOpacity.timing(targetOpacity, { duration: 180, easing: EASING.inOut });
      }
      if (deliveryState === "retrying" && liftedRetryId !== id) {
        liftedRetryId = id;
        void deliveryLift.stop();
        deliveryLift.set(0);
        if (!reduced) void deliveryLift.keyframes([0, -2.5, 0], { duration: 240, easing: EASING.inOut });
      } else if (deliveryState !== "retrying") liftedRetryId = undefined;
    });
  });
  cleanup(() => {
    void bubbleOpacity.stop();
    void deliveryLift.stop();
  });

  const smsEntrance = useSmsOutgoingBubbleMotion(() => props.row.id, props.presence?.throwSurface, isSms);

  const hostNode = signal<ViewRef | undefined>(undefined);
  effect(() => {
    const rowId = props.row.id;
    const target = scope.horizonPromptId();
    const node = hostNode();
    if (target === rowId && node) {
      untracked(() => scope.reportHorizon(rowId, node));
      cleanup(() => scope.reportHorizon(rowId, undefined));
    }
  });

  const imageBlocks = () => props.row.imageBlocks ?? [];
  const missingImages = () => Math.max(0, props.row.images - imageBlocks().length);
  const hasImages = () => imageBlocks().length > 0 || missingImages() > 0;
  const hasBubble = () => Boolean(said()) || parts().docs.length > 0;

  const smsBubbleRadius = () => {
    const slot = sms();
    return slot ? smsOutgoingRadius(slot.first, slot.last) : "rounded-2xl rounded-br-md";
  };

  const personaScope = () => `${props.presence?.personaId?.() ?? activePersonaId() ?? "default"}:${props.presence?.daemonId?.() ?? currentDaemonSession()?.id ?? "unattached"}`;
  const messageTarget = () => userAnchor(scope.rows(), props.row.id) ?? props.row.id;
  const messageSnapshot = () => ({
    scope: personaScope(),
    target: messageTarget(),
    rowId: props.row.id,
    displayId: props.row.id,
    side: "right" as const,
    author: "You",
    excerpt: replyExcerpt(said() || parts().files.map((file) => file.name).join(" ")),
    images: props.row.images,
    text: said(),
    copyText: props.row.text,
    imageBlocks: props.row.imageBlocks,
    first: sms()?.first ?? true,
    last: sms()?.last ?? true,
    tail: sms()?.last ?? true,
    ...(validTimestamp(props.row.at) !== undefined ? { at: validTimestamp(props.row.at) } : {}),
  });
  const openPersonaMenu = (x: number, y: number, anchor?: { x: number; y: number; width: number; height: number }, tapbackOnly = false) =>
    openPipMessageMenu(messageSnapshot(), x, y, anchor, tapbackOnly);
  const bubbleNode = signal<ViewRef | undefined>(undefined);
  const mediaNode = signal<ViewRef | undefined>(undefined);
  const clusterNode = signal<ViewRef | undefined>(undefined);
  traceMotion(() => props.row.id, { dim: bubbleOpacity }, () => untracked(bubbleNode));
  traceMotion(() => `${props.row.id}#row`, {}, () => untracked(hostNode));
  const surface = SurfaceActiveContext();
  const surfaceActive = surface.active;
  effect(() => {
    if (!surfaceActive()) return;
    const rowId = props.row.id;
    const node = clusterNode() ?? bubbleNode() ?? (!hasBubble() && (hasImages() || fileMedia().length > 0) ? mediaNode() ?? hostNode() : undefined);
    if (!node) return;
    const unregister = registerPipMessageNode(rowId, node, surface.key);
    if (unregister) cleanup(unregister);
  });
  // Menus measure the bubble alone, so a popover on an image-plus-text message
  // seats beside the words instead of flying above the pictures.
  effect(() => {
    if (!surfaceActive()) return;
    const rowId = props.row.id;
    const node = bubbleNode() ?? mediaNode() ?? clusterNode();
    if (!node) return;
    const unregister = registerPipMenuNode(rowId, node, surface.key);
    if (unregister) cleanup(unregister);
  });
  effect(() => {
    if (!surfaceActive()) return;
    const rowId = props.row.id;
    const node = bubbleNode();
    if (!isSms() || !node) return;
    const unregister = registerThrowBubbleNode(rowId, node, props.presence?.throwSurface);
    if (unregister) cleanup(unregister);
  });
  const flying = () => isSms() && isSmsBubbleFlying(props.row.id, props.presence?.throwSurface);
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
  const tapbackHighlighted = () => pipMessageMenu()?.tapbackOnly === true && pipMessageMenu()?.displayId === props.row.id;
  const openMobileActions = () => {
    if (platform.desktop || !isPersona() || !isSms()) return;
    openMobileBubbleSheet(messageSnapshot());
  };
  const tapbackPress = createPipLongPress(() => {
    if (!platform.desktop || !isPersona() || !isSms()) return;
    void beginMeasuredPipLongPressFocus(messageSnapshot());
  });
  cleanup(() => tapbackPress.dispose());
  const onBubblePress = () => {
    tapbackPress.cancel();
    if (!platform.desktop) Keyboard.dismiss();
  };
  const openPersonaActions = () => {
    const node = pipMenuNode(props.row.id) ?? pipMessageNode(props.row.id) ?? bubbleNode() ?? mediaNode() ?? clusterNode() ?? hostNode();
    if (!node) return;
    void node.measure().then((m) => {
      if (!m) return;
      const anchor = { x: m.pagePosition.x, y: m.pagePosition.y, width: m.bounds.size.width, height: m.bounds.size.height };
      openPersonaMenu(anchor.x - 4, anchor.y + anchor.height / 2 - 12, anchor);
    }).catch(() => undefined);
  };

  const contextMenu = (e: { pagePosition: { x: number; y: number } }) => {
    if (isPersona() && isSms()) {
      if (!platform.desktop) {
        openMobileActions();
        return;
      }
      openPersonaMenuAtNode(e.pagePosition.x, e.pagePosition.y, pipMenuNode(props.row.id) ?? pipMessageNode(props.row.id) ?? bubbleNode() ?? mediaNode() ?? clusterNode() ?? hostNode());
      return;
    }
    Menu.popup(
      [
        ...(props.row.text ? [{ label: tr("Copy", "复制"), onSelect: () => void copyText(props.row.text) }] : []),
        // There is nothing in the session to fork at until the agent takes the message.
        ...(allowPrimary()
          ? queued()
            ? [
                { label: tr("Edit", "编辑"), onSelect: () => recallQueuedRow(props.row, true) },
                { label: tr("Remove From Queue", "从队列中移除"), onSelect: () => recallQueuedRow(props.row, false) },
              ]
            : canFork()
              ? [{ label: tr("Fork From Here", "从此处创建分支"), onSelect: triggerFork }]
              : []
          : []),
      ],
      e.pagePosition,
    );
  };

  const caps = () => {
    if (!platform.desktop) return mobileUserBubbleCaps(hasImages() || fileMedia().length > 0);
    return isSms() ? smsUserBubbleCaps() : (scope.codingUserBubbleCaps ?? CODING_USER_BUBBLE_CAPS);
  };
  const textType = () => (isSms() ? bubbleType() : `${readingType()} ${bubbleLeading()}`);

  return (
    <View ref={(node: ViewRef) => hostNode.set(node)} class="group items-end">
      <View
        class={caps()[0]}
        style={isSms() ? smsEntrance : undefined}
      >
        <View class={`${caps()[1]} items-end gap-1.5`} style={{ opacity: bubbleOpacity, transform: [{ translateY: deliveryLift }] }}>
          {isPersona() && props.row.reply ? <PipQuotePreview reply={props.row.reply} side="right" /> : null}
          <View
            ref={(node: ViewRef | undefined) => clusterNode.set(node)}
            class="max-w-full items-end gap-1.5"
            style={{ visibility: pipFocusCoveredId() === props.row.id ? "hidden" : "visible" }}
          >
            <If when={!hasBubble() && (hasImages() || fileMedia().length > 0)}>
              <View ref={(node: ViewRef | undefined) => mediaNode.set(node)} class={`relative max-w-full ${tapbackHighlighted() ? "shadow-sm" : ""}`} onContextMenu={contextMenu} onLongPress={platform.desktop ? undefined : openMobileActions} onPressDown={platform.desktop ? tapbackPress.down : undefined} onMouseMove={platform.desktop ? tapbackPress.move : undefined} onMouseLeave={platform.desktop ? tapbackPress.cancel : undefined} onPressUp={platform.desktop ? tapbackPress.up : undefined} onPress={onBubblePress}>
                {isPersona() && isSms() ? <PipMessageAdornments scope={personaScope()} target={messageTarget()} side="right" /> : null}
                {platform.desktop && isPersona() && isSms() ? <PipMessageHoverActions side="right" onPress={openPersonaActions} /> : null}
                <View class="items-end gap-1.5">
                  <If when={hasImages()}>
                    <UserImages rowId={props.row.id} images={imageBlocks()} missing={missingImages()} onContextMenu={contextMenu} />
                  </If>
                  <If when={fileMedia().length > 0}>
                    <MediaGallery items={fileMedia()} compact align="end" />
                  </If>
                </View>
              </View>
            </If>
            <If when={hasBubble() && hasImages()}>
              <UserImages rowId={props.row.id} images={imageBlocks()} missing={missingImages()} onContextMenu={contextMenu} />
            </If>
            <If when={hasBubble() && fileMedia().length > 0}>
              <MediaGallery items={fileMedia()} compact align="end" />
            </If>
            <If when={hasBubble()}>
              <View
                testID={surfaceActive() ? "message-bubble" : undefined}
                ref={(node: ViewRef | undefined) => bubbleNode.set(node)}
                class={`${isSms()
                  ? `relative max-w-full gap-1.5 ${smsBubbleRadius()} corner-squircle bg-brand px-3.5 py-[7px]`
                  : "max-w-full gap-1.5 rounded-2xl rounded-br-md corner-squircle border-[0.5px] border-hairline bg-secondary px-4 py-2.5"} ${tapbackHighlighted() ? "shadow-sm" : ""}`}
                style={isSms() ? { opacity: flying() ? 0 : 1 } : undefined}
                selectable
                onContextMenu={contextMenu}
                onLongPress={platform.desktop ? undefined : openMobileActions}
                onPressDown={platform.desktop ? tapbackPress.down : undefined}
                onMouseMove={platform.desktop ? tapbackPress.move : undefined}
                onMouseLeave={platform.desktop ? tapbackPress.cancel : undefined}
                onPressUp={platform.desktop ? tapbackPress.up : undefined}
                onPress={onBubblePress}
              >
                {isPersona() && isSms() ? <PipMessageAdornments scope={personaScope()} target={messageTarget()} side="right" /> : null}
                <If when={platform.desktop && isPersona() && isSms() && props.row.deliveryState !== "failed" && props.row.deliveryState !== "retrying"}>
                  <PipMessageHoverActions side="right" onPress={openPersonaActions} />
                </If>
                {isSms() ? <UserDeliveryRetry row={props.row} /> : null}
                <If when={sms()?.last}>
                  <BubbleTail side="right" tone="brand" />
                </If>
                <If when={said()}>
                  {/* While folded the whole message takes the press; while open it is selectable content again. */}
                  <View
                    role={folded() ? "button" : undefined}
                    onPress={folded() ? fold : undefined}
                    accessibilityState={folded() ? { expanded: false } : undefined}
                  >
                    <If
                      when={rich()}
                      else={
                        <Text
                          class={`${textType()} ${isSms() ? "text-brand-foreground" : "text-secondary-foreground"} ${folded() ? "line-clamp-6" : ""}`}
                          style={folded() ? { maskImage: "linear-gradient(to bottom, black 64%, transparent 94%)" } : undefined}
                          onTextLayout={(e) => {
                            const n = e.lines.length;
                            // Fewer lines than the text's own breaks (or a zero-height headless stub box) is not a real layout pass.
                            if (n < hardBreakLines(said()) || (n === 1 && (e.lines[0]?.bounds.size.height ?? 0) === 0)) return;
                            if (folded() && n >= USER_FOLD_LINES) return;
                            applyMeasuredLines(n);
                          }}
                        >
                          {said()}
                        </Text>
                      }
                    >
                      <View
                        style={
                          folded()
                            ? {
                                maxHeight: USER_FOLD_LINES * bubbleLineHeight(),
                                overflow: "hidden",
                                maskImage: "linear-gradient(to bottom, black 64%, transparent 94%)",
                              }
                            : undefined
                        }
                      >
                        <View
                          class="shrink-0"
                          onLayout={(e) => {
                            const height = e.bounds.size.height;
                            if (height <= 0) return;
                            const eqLines = Math.ceil(height / bubbleLineHeight());
                            if (folded() && eqLines >= USER_FOLD_LINES) return;
                            applyMeasuredLines(eqLines);
                          }}
                        >
                          <UserMarkdown
                            text={said()}
                            tone={isSms() ? "brand" : "neutral"}
                            rowId={props.row.id}
                            interactive={!folded()}
                            textClass={textType()}
                            onInteractStart={platform.desktop ? tapbackPress.cancel : undefined}
                          />
                        </View>
                      </View>
                    </If>
                  </View>
                </If>
                {/* A document that rode on the message is named, not printed: its words are in the document, a press away. */}
                <Each of={parts().docs} key="index">
                  {(doc) => (
                    <View
                      testID="message-doc"
                      role="button"
                      onPress={() => void openDocIfThere(doc().path)}
                      accessibilityLabel={tr("Open the document", "打开文档")}
                      class={`group -mx-1 select-none flex-row items-center gap-1.5 self-start rounded-md corner-squircle px-1 py-0.5 ${PRESS} ${PRESS_SCALE} ${FOCUS_RING} ${
                        isSms() ? "hover:bg-brand-foreground/15" : "hover:bg-accent"
                      }`}
                    >
                      <Icon name="file" size={14} tone={isSms() ? "brand-foreground" : "muted-foreground"} />
                      <Text
                        class={`shrink truncate ${uiType("xs")} transition-colors duration-100 ${
                          isSms() ? "text-brand-foreground/85 group-hover:text-brand-foreground" : "text-muted-foreground group-hover:text-foreground"
                        }`}
                      >
                        {(doc().excerpt ? "" : titleLine(doc().text, true)) || docTabTitle(doc().path)}
                        {doc().excerpt ? tr(" · selection", " · 选中的内容") : ""}
                      </Text>
                    </View>
                  )}
                </Each>
                <If when={foldable()}>
                  <View
                    role="button"
                    onPress={fold}
                    accessibilityState={{ expanded: open() }}
                    accessibilityLabel={open() ? tr("Collapse message", "收起消息") : tr("Expand message", "展开消息")}
                    class={`-mx-1 -mb-1 h-5 select-none items-center justify-center rounded-md corner-squircle ${PRESS} ${FOCUS_RING}`}
                  >
                    <View
                      class={`transition-transform duration-200 ease-out-quint motion-reduce:transition-none ${open() ? "rotate-180" : ""}`}
                    >
                      <Icon name="chevronDown" size={12} tone={isSms() ? "brand-foreground" : "muted-foreground"} />
                    </View>
                  </View>
                </If>
              </View>
            </If>
          </View>
        </View>
      </View>
      <If
        when={isSms()}
        else={
          /* Shown while the pointer is on the message (or just after a copy), so the bubbles stay quiet. */
          <View class="h-6 select-none flex-row items-center gap-1.5 pt-0.5">
            <If when={platform.desktop ? validTimestamp(props.row.at) : undefined}>
              {(at) => (
                <Text
                  testID={surfaceActive() ? "user-message-time" : undefined}
                  class={`${uiType("2xs")} tabular-nums text-subtle transition-opacity duration-150 motion-reduce:transition-none ${HOVER_REVEAL}`}
                >
                  {clockTime(at(), Date.now(), activeLanguage())}
                </Text>
              )}
            </If>
            {/* A waiting message is still the reader's: each one is taken back from its own bubble, to write again or to drop. */}
            <If when={queued()}>
              <View
                class="flex-row items-center gap-1 pr-1"
                accessibilityLabel={followsUp() ? tr("Follow-up", "追问") : tr("Steering", "引导")}
                tooltip={tip(followsUp() ? tr("Follow-up: sent when the run is done", "追问：本轮结束后发送") : tr("Steering: sent at the run's next step", "引导：在本轮的下一步发送"))}
              >
                <Icon name={followsUp() ? "queue" : "steer"} size={12} tone="subtle" />
              </View>
              <IconButton
                icon="pencil"
                tone="subtle"
                size="sm"
                tipPlacement="bottom"
                label={tr("Edit queued message", "编辑排队消息")}
                onPress={() => recallQueuedRow(props.row, true)}
              />
              <IconButton
                icon="x"
                tone="subtle"
                size="sm"
                tipPlacement="bottom"
                label={tr("Remove from queue", "从队列中移除")}
                onPress={() => recallQueuedRow(props.row, false)}
              />
            </If>
            <If when={platform.desktop && canFork()}>
              <IconButton
                testID={surfaceActive() ? "user-message-fork" : undefined}
                icon="fork"
                tone="subtle"
                size="sm"
                tipPlacement="bottom"
                label={tr("Fork From Here", "从此处创建分支")}
                onPress={triggerFork}
                class={`transition-opacity duration-150 motion-reduce:transition-none ${HOVER_REVEAL}`}
              />
            </If>
            <If when={platform.desktop && Boolean(props.row.text)}>
              <CopyButton
                id={props.row.id}
                text={props.row.text}
                label={tr("Copy message", "复制消息")}
                class={`-mr-1 transition-opacity duration-150 motion-reduce:transition-none ${HOVER_REVEAL}`}
              />
            </If>
          </View>
        }
      >
        {/* A conversation with Pip has no queue to show: a message the engine
         * holds reads as sent, and only the last of the run wears the receipt
         * (`pi/turns.ts`), so the queue letting go changes nothing on screen. */}
        <If when={sms()?.receipt === "read" || sms()?.receipt === "delivered"}>
          <View class="h-6 select-none flex-row items-center gap-1.5 pt-0.5" style={{ opacity: flying() ? 0 : 1 }}>
            <Text testID="sms-receipt" class={`pr-1 ${uiType("2xs")} font-medium text-subtle`}>
              {sms()?.receipt === "read" ? tr("Read", "已读") : tr("Delivered", "已送达")}
            </Text>
          </View>
        </If>
      </If>
    </View>
  );
}

/** The message whose Copy was just pressed: its button shows a check for a moment. One at a time, by row id (cells are recycled). */
const copiedId = signal<string | undefined>(undefined);
let copiedTimer: ReturnType<typeof setTimeout> | undefined;
const COPIED_MS = 1600;

/** Copies a message's text; the icon turns to a check while it holds. */
function CopyButton(props: { id: string; text: string; label: string; class?: string }) {
  const copied = () => copiedId() === props.id;
  return (
    <IconButton
      icon={copied() ? "check" : "copy"}
      tone={copied() ? "success" : "subtle"}
      size="sm"
      label={copied() ? tr("Copied", "已复制") : props.label}
      tipPlacement="bottom"
      class={copied() ? `${props.class ?? ""} opacity-100` : props.class}
      onPress={() =>
        void copyMessage(props.text).then((ok) => {
          if (!ok) return;
          hapticSelection();
          clearTimeout(copiedTimer);
          copiedId.set(props.id);
          copiedTimer = setTimeout(() => copiedId.set(undefined), COPIED_MS);
        })
      }
    />
  );
}

/** The coding assistant reply row currently hovered, so hovering its prose reveals the exact time in its footer bar. */
const hoveredCodingReplyId = signal<string | undefined>(undefined);

/** The line under a finished reply: its Copy. A row of its own, after the reply's blocks. */
export interface ReplyActionsRow {
  kind: "actions";
  id: string;
  /** The reply (transcript row) it acts on. */
  rowId: string;
  text: string;
  /** Settled reply timestamp when available, revealed on hover. */
  at?: number;
  /** Set while the reply is still written: the row takes the Copy line's height
   * already, so the reply's end fills a seat instead of adding one. */
  held?: boolean;
}

const ACTION_ROW_CACHE_LIMIT = 512;
const replyActionRows = new Map<string, ReplyActionsRow>();
const heldActionRows = new Map<string, ReplyActionsRow>();

/** The actions row of a finished reply: the same object while the reply does not change, so the list leaves it alone. */
export function replyActions(row: { id: string; text: string; at?: number }): ReplyActionsRow {
  const before = lruGet(replyActionRows, row.id);
  const at = validTimestamp(row.at);
  if (before && before.text === row.text && before.at === at) return before;
  const made: ReplyActionsRow = { kind: "actions", id: `${row.id}#actions`, rowId: row.id, text: row.text, ...(at !== undefined ? { at } : {}) };
  lruSet(replyActionRows, row.id, made, ACTION_ROW_CACHE_LIMIT);
  return made;
}

/**
 * The actions row's seat under a reply still being written: the same row id and
 * height it will keep, nothing in it yet. When the reply ends the seat fills
 * where it stood — the reader at its foot is not pushed a line.
 */
export function heldActions(row: { id: string }): ReplyActionsRow {
  let held = lruGet(heldActionRows, row.id);
  if (!held) {
    held = { kind: "actions", id: `${row.id}#actions`, rowId: row.id, text: "", held: true };
    lruSet(heldActionRows, row.id, held, ACTION_ROW_CACHE_LIMIT);
  }
  return held;
}

function ReplyActionsView(props: { row: ReplyActionsRow }) {
  const surface = SurfaceActiveContext();
  const timeRevealed = () => hoveredCodingReplyId() === props.row.rowId;
  return (
    <View class={`group ${platform.desktop ? "h-6" : "h-8"} select-none flex-row items-center gap-1.5`}>
      <Presence show={!props.row.held} scaleFrom={1} class="-ml-1">
        <CopyButton id={props.row.id} text={props.row.text} label={tr("Copy reply", "复制回复")} />
      </Presence>
      <If when={platform.desktop && !props.row.held ? validTimestamp(props.row.at) : undefined}>
        {(at) => (
          <Text
            testID={surface.active() ? "reply-message-time" : undefined}
            class={`${uiType("2xs")} tabular-nums text-subtle transition-opacity duration-150 motion-reduce:transition-none ${timeRevealed() ? "opacity-100" : HOVER_REVEAL}`}
          >
            {clockTime(at(), Date.now(), activeLanguage())}
          </Text>
        )}
      </If>
    </View>
  );
}

/** Shared compact disclosure trigger row for Level-1 & Level-2 folds. */
function Disclosure(props: {
  open: boolean;
  onPress: () => void;
  compact?: boolean;
  alwaysShowChevron?: boolean;
  children?: JSX.Element;
}) {
  return (
    <View
      role="button"
      onPress={props.onPress}
      accessibilityState={{ expanded: props.open }}
      class={`group ${props.compact ? `${uiHeight(26)} px-2` : `-mx-2 ${uiHeight(28)} px-2`} select-none flex-row items-center gap-2 rounded-md corner-squircle ${PRESS} active:scale-[0.995] motion-reduce:active:scale-100 ${FOCUS_RING} hover:bg-accent active:bg-accent`}
    >
      {props.children}
      <View
        class={`shrink-0 transition-all duration-200 ease-out-quint motion-reduce:transition-none ${
          props.open
            ? "rotate-90 opacity-100"
            : props.alwaysShowChevron
              ? "opacity-55 group-hover:opacity-100"
              : "opacity-0 group-hover:opacity-100"
        }`}
      >
        <Icon name="chevronRight" size={12} tone="subtle" />
      </View>
    </View>
  );
}

/**
 * A process line: quiet words with the fold's chevron right after them,
 * no icon, no hover fill. The words carry the state; the row never changes height.
 */
function ProcessLine(props: { open: boolean; onPress?: () => void; children?: JSX.Element }) {
  const touch = () => isTouchLayout();
  return (
    <If
      when={props.onPress}
      else={<View class={`${touch() ? "min-h-9" : uiHeight(28)} min-w-0 max-w-full select-none flex-row items-center gap-1.5`}>{props.children}</View>}
    >
      <View
        role="button"
        onPress={() => {
          hapticSelection();
          props.onPress?.();
        }}
        hitSlop={touch() ? { top: 4, bottom: 4 } : undefined}
        accessibilityState={{ expanded: props.open }}
        class={`group ${touch() ? "min-h-9" : uiHeight(28)} min-w-0 max-w-full select-none flex-row items-center gap-1.5 self-start rounded-md corner-squircle ${FOCUS_RING}`}
      >
        {props.children}
        <View
          class={`shrink-0 transition-all duration-200 ease-out-quint motion-reduce:transition-none ${
            props.open ? "rotate-90 opacity-100" : "opacity-60 group-hover:opacity-100"
          }`}
        >
          <Icon name="chevronRight" size={12} tone="subtle" />
        </View>
      </View>
    </If>
  );
}

/** Unified leading indicator: spinner while active, error mark on failure, or semantic icon when settled.
 * Plays a crisp spring pop only on live running -> settled transitions, never on recycled cells. */
function LeadGlyph(props: {
  id: string;
  running: boolean;
  error: boolean;
  icon: IconName;
  activeTone?: "brand-text" | "muted-foreground" | "subtle";
}) {
  const scale = createAnimatedValue(1);
  const opacity = createAnimatedValue(1);
  let trackedId = "";
  let wasRunning = false;

  effect(() => {
    const id = props.id;
    const settled = !props.running;
    untracked(() => {
      if (id !== trackedId) {
        trackedId = id;
        wasRunning = !settled;
        scale.set(1);
        opacity.set(1);
        return;
      }
      if (wasRunning && settled && !reduceMotion()) {
        wasRunning = false;
        scale.set(0.72);
        opacity.set(0.4);
        void scale.spring(1, { stiffness: 520, damping: 28, mass: 0.9 });
        void opacity.timing(1, { duration: 150, easing: EASING.entrance });
      } else {
        wasRunning = !settled;
      }
    });
  });

  cleanup(() => {
    void scale.stop();
    void opacity.stop();
  });

  return (
    <View class="size-4 shrink-0 items-center justify-center">
      <If
        when={props.running}
        else={
          <View style={{ opacity, scale }}>
            <If
              when={props.error}
              else={<Icon name={props.icon} size={14} tone={props.activeTone ?? "muted-foreground"} />}
            >
              <Icon name="x" size={14} tone="destructive" />
            </If>
          </View>
        }
      >
        <View class={`size-3 rounded-full border-[1.5px] border-input border-t-brand ${appForeground() ? "motion-safe:animate-spin" : ""}`} />
      </If>
    </View>
  );
}

function DiffBadge(props: { stats?: DiffStats }) {
  return (
    <If when={props.stats && (props.stats.added > 0 || props.stats.removed > 0) ? props.stats : undefined}>
      {(stats) => (
        <View class="shrink-0 flex-row items-center gap-1">
          <If when={stats().added > 0}>
            <Text class={`font-mono ${uiType("2xs")} font-medium tabular-nums text-success`}>{`+${stats().added}`}</Text>
          </If>
          <If when={stats().removed > 0}>
            <Text class={`font-mono ${uiType("2xs")} font-medium tabular-nums text-destructive`}>{`-${stats().removed}`}</Text>
          </If>
        </View>
      )}
    </If>
  );
}

function ThinkingRow(props: { row: Extract<Row, { kind: "thinking" }>; defaultOpen?: boolean; compact?: boolean }) {
  const scope = TranscriptScopeContext();
  const fallback = () => Boolean(props.defaultOpen);
  const open = () => scope.folds.isOpen(props.row.id, fallback());
  const label = () => thinkingLabel(props.row, activeLanguage());
  const hasBody = () => Boolean(props.row.text.trim());
  const text = () => `min-w-0 shrink truncate ${uiType("sm")} text-muted-foreground`;

  // Among a run's steps it reads as the tool calls beside it do: a glyph, then the words.
  if (props.compact) {
    return (
      <Collapsible open={open() && hasBody()} reveal content={<ReasoningBody text={props.row.text} />}>
        <Disclosure open={open() && hasBody()} compact onPress={() => hasBody() && scope.folds.toggle(props.row.id, fallback())}>
          <LeadGlyph id={props.row.id} running={props.row.streaming} error={false} icon="thinking" />
          <RollingText id={() => props.row.id} text={label} class={`min-w-0 shrink truncate ${uiType("sm")} text-muted-foreground`} />
        </Disclosure>
      </Collapsible>
    );
  }

  return (
    <Collapsible open={open() && hasBody()} reveal content={<ReasoningBody text={props.row.text} />}>
      <ProcessLine open={open() && hasBody()} onPress={hasBody() ? () => scope.folds.toggle(props.row.id, fallback()) : undefined}>
        <RollingText id={() => props.row.id} text={label} class={text()} />
      </ProcessLine>
    </Collapsible>
  );
}

/** Reasoning, unfolded: quiet prose on a hairline. */
function ReasoningBody(props: { text: string }) {
  return (
    <View class={`mb-1 ${chatProseMeasure()} border-l border-hairline py-1 pl-3.5`} selectable>
      <Text class={`${readingType("sm")} leading-relaxed text-muted-foreground`}>{props.text.trim()}</Text>
    </View>
  );
}

/** Grouped output scrolls with its steps; a standalone shell result owns its scroll. */
function Output(props: { text: string; command?: string; tone?: "error"; insetClass?: string; standalone?: boolean; memoryHiddenLines?: number }) {
  const shown = () => clip(props.text, 400);
  const hidden = () => shown().hidden + (props.memoryHiddenLines ?? 0);
  const body = () => (
    <View class="p-3">
      <If when={props.command}>
        <Text class={`font-mono ${codeType()} leading-relaxed text-subtle ${shown().text ? "pb-2" : ""}`}>{`$ ${props.command}`}</Text>
      </If>
      <If when={!props.command || !!shown().text}>
        <Text class={`font-mono ${codeType()} leading-relaxed ${props.tone === "error" ? "text-destructive" : "text-muted-foreground"}`}>
          {shown().text || tr("No output.", "无输出。")}
        </Text>
      </If>
      <If when={hidden() > 0}>
        <Text class={`pt-2 ${uiType("xs")} text-subtle`}>{tf("{hidden} more lines not shown", "另有 {hidden} 行未显示", {"hidden": hidden()})}</Text>
      </If>
    </View>
  );
  return (
    <View selectable class={`mb-1 mt-0.5 overflow-hidden rounded-lg corner-squircle border border-border bg-sunken ${props.insetClass ?? "ml-6"}`}>
      {props.standalone ? <Scroll class="max-h-72">{body()}</Scroll> : body()}
    </View>
  );
}

/** The diff an edit made, when the tool reports one: highlighted as a diff. */
const diffOf = (row: ToolRow) => {
  const details = row.details as { diff?: unknown } | undefined;
  return typeof details?.diff === "string" && details.diff ? details.diff : undefined;
};

/** What a call did, unfolded: the diff an edit made, media results returned/presented, else its output (a command's under its command line). */
function ToolDetail(props: { row: ToolRow; insetClass?: string }) {
  const scope = TranscriptScopeContext();
  const command = () => (classifyTool(props.row.name).category === "command" ? String(props.row.args?.command ?? props.row.args?.cmd ?? "").trim() : "");
  const presented = () => extractPresentedMedia(props.row, scope.cwd(), backend().home());
  const media = () => presented()?.items ?? extractToolResultMedia(props.row, scope.cwd(), backend().home());
  const suppressPresentDump = () => Boolean(presented()) && props.row.status !== "error";
  const detail = () => {
    if (suppressPresentDump()) return "";
    if (props.row.output) return props.row.output;
    if (props.row.status === "call") return tr("Writing tool arguments…", "正在生成调用参数…");
    if (props.row.status === "queued" || props.row.status === "running") return tr("Running…", "正在运行…");
    if (props.row.images) return media().length > 0 ? "" : tp(props.row.images, "{count} image returned.", "{count} images returned.", "返回了 {count} 张图片。");
    if (command()) return "";
    const rawArgs = JSON.stringify(props.row.args ?? {}, null, 2);
    return rawArgs && rawArgs !== "{}" ? rawArgs : tr("Completed with no output.", "已完成，无额外输出。");
  };
  return (
    <View>
      <If when={media().length > 0}>
        <MediaGallery items={media()} compact class={`mb-1 mt-1 ${props.insetClass ?? "ml-6"}`} />
      </If>
      <If
        when={diffOf(props.row)}
        else={
          <If when={detail() || command()}>
            <Output text={detail()} command={command()} tone={props.row.status === "error" ? "error" : undefined} insetClass={props.insetClass} memoryHiddenLines={props.row.output ? props.row.hiddenLines : undefined} />
          </If>
        }
      >
        {(diff) => (
          <View class={`mb-1 mt-0.5 ${props.insetClass ?? "ml-6"}`}>
            <TextView
              markdown={`\`\`\`diff\n${clip(diff(), 400).text}\n\`\`\``}
              selectable
              codeBlockScrollbar={false}
              classes={{ codeBlock: proseClasses().codeBlock, codeBlockCode: `p-3 ${codeType()}` }}
            />
          </View>
        )}
      </If>
    </View>
  );
}

/** Extracts a navigable daemon session id from a session-tool call (`session_start`, `session_send`, etc.). */
function sessionIdOfTool(row: ToolRow): string | undefined {
  const lower = row.name.replace(/^mcp__[^_]+__/i, "").toLowerCase();
  if (lower === "session_start" && row.output) {
    try {
      const parsed = JSON.parse(row.output) as { id?: unknown };
      if (typeof parsed?.id === "string" && parsed.id && daemonSessionOfId(parsed.id)) return parsed.id;
    } catch {
      // Output may be partial or an error text.
    }
  }
  if (lower === "session_send" || lower === "session_read" || lower === "session_stop") {
    const id = typeof row.args?.session === "string" ? row.args.session : undefined;
    if (id && daemonSessionOfId(id)) return id;
  }
  return undefined;
}

function ToolCallRow(props: { row: ToolRow; compact?: boolean }) {
  const scope = TranscriptScopeContext();
  const open = () => scope.folds.isOpen(props.row.id, false);
  const desc = () => describeToolCall(props.row, activeLanguage());
  const running = () => props.row.status === "call" || props.row.status === "queued" || props.row.status === "running";
  const targetSession = () => sessionIdOfTool(props.row);

  return (
    <Collapsible open={open()} reveal content={<ToolDetail row={props.row} />}>
      <View class="flex-row items-center gap-1">
        <View class="min-w-0 flex-1">
          <Disclosure open={open()} compact={props.compact} onPress={() => scope.folds.toggle(props.row.id, false)}>
            <LeadGlyph
              id={props.row.id}
              running={running()}
              error={props.row.status === "error"}
              icon={desc().icon}
            />
            <RollingText
              id={() => props.row.id}
              text={() => desc().verb}
              class={`shrink-0 ${uiType("sm")} ${props.row.status === "error" ? "font-medium text-destructive" : "text-muted-foreground"}`}
            />
            <If when={desc().target}>
              <Text
                class={`min-w-0 shrink truncate ${
                  desc().monoTarget ? `font-mono ${uiType("xs")} text-foreground` : `${uiType("sm")} text-foreground`
                }`}
              >
                {desc().target}
              </Text>
            </If>
            <If when={desc().meta}>
              <Text class={`shrink-0 truncate ${uiType("xs")} text-subtle`}>{desc().meta}</Text>
            </If>
            <DiffBadge stats={desc().diffStats} />
          </Disclosure>
        </View>
        <If when={targetSession()}>
          {(sid) => (
            <IconButton
              icon="external"
              size="sm"
              label={tr("Open session", "打开会话")}
              onPress={() => openDaemonSession(sid())}
            />
          )}
        </If>
      </View>
    </Collapsible>
  );
}

/**
 * A run of non-prose process steps (reasoning and tool calls):
 * one quiet line, the step under way while it works and what it did once
 * settled. It unfolds to the reasoning or the call's output when it holds one
 * step, else to each step in the order they happened.
 */
function ActivityView(props: { row: ActivityRow; maxHeight: number }) {
  const scope = TranscriptScopeContext();
  const open = () => scope.folds.isOpen(props.row.id, false);
  const title = () => describeActivity(props.row, activeLanguage());
  const only = () => (props.row.steps.length === 1 ? props.row.steps[0] : undefined);
  const onlySession = () => {
    const step = only();
    return step?.kind === "tool" ? sessionIdOfTool(step) : undefined;
  };
  const hasBody = () => {
    const step = only();
    return !step || step.kind === "tool" || Boolean(step.text.trim());
  };

  const aggregateDiff = (): DiffStats | undefined => {
    let added = 0;
    let removed = 0;
    for (const tool of props.row.tools) {
      const stats = describeToolCall(tool, activeLanguage()).diffStats;
      if (stats) {
        added += stats.added;
        removed += stats.removed;
      }
    }
    return added > 0 || removed > 0 ? { added, removed } : undefined;
  };

  const detailsMask = signal<string | undefined>(undefined);
  let detailsY = 0;
  let detailsViewHeight = 0;
  let detailsContentHeight = 0;
  let lastQY = -1;
  let lastQViewH = -1;
  let lastQContentH = -1;
  const syncDetailsMask = () => {
    const qY = Math.round(detailsY);
    const qViewH = Math.round(detailsViewHeight);
    const qContentH = Math.round(detailsContentHeight);
    if (qY === lastQY && qViewH === lastQViewH && qContentH === lastQContentH) return;
    lastQY = qY;
    lastQViewH = qViewH;
    lastQContentH = qContentH;
    const next = edgeFadeMask(qViewH, qY, qContentH - qViewH - qY);
    if (next !== untracked(detailsMask)) detailsMask.set(next);
  };
  const detailsScrolled = (e: ScrollEvent) => {
    detailsY = e.offset.y;
    detailsViewHeight = e.size.height;
    detailsContentHeight = e.contentSize.height;
    syncDetailsMask();
  };

  return (
    <Collapsible
      open={open() && hasBody()}
      reveal
      content={
        <Scroll
          testID="activity-details"
          style={{ maxHeight: props.maxHeight, maskImage: detailsMask() }}
          scrollEventThrottle={16}
          onLayout={(e) => {
            detailsViewHeight = e.bounds.size.height;
            syncDetailsMask();
          }}
          onScroll={detailsScrolled}
        >
          <View
            class="w-full"
            onLayout={(e) => {
              detailsContentHeight = e.bounds.size.height;
              syncDetailsMask();
            }}
          >
            <If
              when={only()}
              else={
                <View class="mb-1 gap-0.5 py-0.5">
                  <Each of={props.row.steps} key={(step) => step.id}>
                    {(step) => (
                      <If
                        when={step().kind === "thinking" ? (step() as Extract<Row, { kind: "thinking" }>) : undefined}
                        else={<ToolCallRow row={step() as ToolRow} compact />}
                      >
                        {(thinking) => <ThinkingRow row={thinking()} compact defaultOpen={props.row.tools.length === 0} />}
                      </If>
                    )}
                  </Each>
                </View>
              }
            >
              {(step) => (
                <If when={step().kind === "thinking" ? (step() as Extract<Row, { kind: "thinking" }>) : undefined} else={<ToolDetail row={step() as ToolRow} insetClass="ml-0" />}>
                  {(thinking) => <ReasoningBody text={thinking().text} />}
                </If>
              )}
            </If>
          </View>
        </Scroll>
      }
    >
      <View class="flex-row items-center gap-1.5">
        <ProcessLine open={open() && hasBody()} onPress={hasBody() ? () => scope.folds.toggle(props.row.id, false) : undefined}>
          <RollingText
            id={() => props.row.id}
            text={title}
            pace
            settled={() => !props.row.running}
            holdSettle={() => props.row.mayGrow === true}
            class={`min-w-0 shrink truncate ${uiType("sm")} text-muted-foreground`}
          />
          <If when={!open()}>
            <DiffBadge stats={aggregateDiff()} />
          </If>
        </ProcessLine>
        <If when={onlySession()}>
          {(sid) => (
            <IconButton
              icon="external"
              size="sm"
              label={tr("Open session", "打开会话")}
              onPress={() => openDaemonSession(sid())}
            />
          )}
        </If>
      </View>
    </Collapsible>
  );
}

/**
 * The line above a turn's work (the process header): "Working" and a timer
 * while it runs, how long it took after. It folds the turn's process rows,
 * which the list shows or leaves out; the header itself never changes height.
 */
/** A working turn's time so far, in whole seconds gone: "7s", "1m 4s". */
function runningFor(ms: number): string {
  const total = elapsedSeconds(ms);
  return total < 60 ? `${total}s` : `${Math.floor(total / 60)}m ${total % 60}s`;
}

function TurnHeaderView(props: { row: TurnHeaderRow }) {
  const scope = TranscriptScopeContext();

  // The timer turns over as each second of the turn completes, not a second
  // after the header happened to mount: an interval of its own phase reads up
  // to a second behind, and the figure the turn ends on ("Finished in 13
  // seconds") would jump ahead of the one it was counting ("Working 12s").
  const now = signal(Date.now());
  effect(() => {
    if (!props.row.running) return;
    const startedAt = props.row.startedAt;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = () => {
      const at = Date.now();
      now.set(at);
      const into = startedAt === undefined ? 0 : Math.max(0, at - startedAt) % 1000;
      timer = setTimeout(tick, 1000 - into + 4);
    };
    tick();
    cleanup(() => clearTimeout(timer));
  });
  const elapsed = () => (props.row.running && props.row.startedAt !== undefined ? Math.max(0, now() - props.row.startedAt) : undefined);
  const preview = () => {
    if (props.row.open) return "";
    const lang = activeLanguage();
    if (props.row.running) return props.row.activeStep ? describeActiveStep(props.row.activeStep, lang) : "";
    if (props.row.backgroundStep) return describeActiveStep(props.row.backgroundStep, lang);
    if (props.row.summaryTools?.length) return describeToolsSummary(props.row.summaryTools, lang);
    return "";
  };
  const shownPreview = keepLast(() => preview() || undefined, "");
  return (
    <View testID="turn-process-header" class="pb-0.5">
      <ProcessLine
        open={props.row.open}
        onPress={props.row.hasDetails ? () => scope.folds.toggleTurn(props.row.id, props.row.open, props.row.running) : undefined}
      >
        <If when={props.row.running}>
          <View class="mr-0.5 size-5 shrink-0 items-center justify-center">
            <Pip size={19} mood={scope.mood()} />
          </View>
        </If>
        <RollingText
          id={() => props.row.id}
          text={() => describeTurn(props.row, activeLanguage())}
          class={`shrink-0 ${uiType("base")} ${props.row.running ? "font-medium text-foreground/85" : "text-subtle"}`}
        />
        <If when={props.row.running}>
          <View testID="turn-timer" class="h-5 min-w-12 shrink-0 items-end justify-center">
            <Text class={`shrink-0 line-clamp-1 font-mono ${uiType("xs")} tabular-nums text-subtle`}>
              {elapsed() !== undefined && (elapsed() ?? 0) >= 1000 ? runningFor(elapsed() ?? 0) : ""}
            </Text>
          </View>
        </If>
        <Presence testID="turn-preview" show={Boolean(preview())} scaleFrom={0.97} class="min-w-0 shrink flex-row items-center gap-1.5">
          <If when={!props.row.running}>
            <Text class={`shrink-0 ${uiType("sm")} text-subtle`}>·</Text>
          </If>
          <RollingText
            id={() => `${props.row.id}:preview`}
            text={() => shownPreview() ?? ""}
            pace
            settled={() => !props.row.running}
            class={`min-w-0 shrink truncate ${uiType("sm")} text-subtle`}
          />
        </Presence>
      </ProcessLine>
    </View>
  );
}

function BashRow(props: { row: Extract<Row, { kind: "bash" }> }) {
  const scope = TranscriptScopeContext();
  const open = () => scope.folds.isOpen(props.row.id, true);
  const running = () => props.row.running;
  const error = () => !props.row.running && (props.row.cancelled || (props.row.exitCode !== undefined && props.row.exitCode !== 0));
  const note = () =>
    props.row.cancelled
      ? tr("cancelled", "已取消")
      : props.row.exitCode
        ? tf("exit {exitCode}", "退出码 {exitCode}", {"exitCode": props.row.exitCode})
        : props.row.truncated
          ? tr("truncated", "已截断")
          : "";
  return (
    <Collapsible open={open()} reveal content={<Output text={props.row.output} standalone />}>
      <Disclosure open={open()} onPress={() => scope.folds.toggle(props.row.id, true)}>
        <LeadGlyph id={props.row.id} running={running()} error={error()} icon="terminal" />
        <RollingText
          id={() => props.row.id}
          text={() => (running() ? tr("Running", "正在运行") : tr("Ran", "运行"))}
          class={`shrink-0 ${uiType("sm")} text-muted-foreground`}
        />
        <Text class={`min-w-0 shrink truncate font-mono ${uiType("xs")} text-foreground`}>{props.row.command}</Text>
        <If when={note()}>
          <Text class={`shrink-0 ${uiType("xs")} tabular-nums text-subtle`}>{note()}</Text>
        </If>
      </Disclosure>
    </Collapsible>
  );
}

function NoticeRow(props: { row: Extract<Row, { kind: "notice" }> }) {
  const scope = TranscriptScopeContext();
  const tone = () => (props.row.tone === "error" ? "destructive" : props.row.tone === "warning" ? "warning" : "muted-foreground");
  if (scope.isPersona()) {
    const detailId = () => `notice-detail:${props.row.id}`;
    const open = () => scope.folds.isOpen(detailId(), false);
    const error = () => props.row.tone === "error";
    return (
      <View class="flex-row max-w-[82%] self-center">
        <View selectable class={`shrink max-w-130 items-center rounded-2xl corner-squircle px-3 py-1.5 ${error() ? "bg-destructive/8" : "bg-muted/70"}`}>
          <View
            role={props.row.text ? "button" : undefined}
            onPress={props.row.text ? () => scope.folds.toggle(detailId(), false) : undefined}
            accessibilityState={props.row.text ? { expanded: open() } : undefined}
            class="max-w-full select-none flex-row items-center gap-1.5"
          >
            <Icon name={props.row.tone === "info" ? "info" : "alert"} size={12} tone={error() ? "destructive" : "subtle"} />
            <Text class={`shrink truncate ${uiType("xs")} ${error() ? "text-destructive" : "text-subtle"}`}>{props.row.title}</Text>
            <If when={props.row.text}>
              <View class={`transition-transform duration-180 ease-out-quint motion-reduce:transition-none ${open() ? "rotate-90" : ""}`}>
                <Icon name="chevronRight" size={10} tone={error() ? "destructive" : "subtle"} />
              </View>
            </If>
          </View>
          <If when={props.row.text}>
            <Collapsible
              open={open()}
              reveal
              content={
                <View class="mt-1 max-w-full">
                  <Text class={`${uiType("xs")} ${error() ? "text-destructive/85" : "text-subtle"}`}>{props.row.text}</Text>
                </View>
              }
            >
              <View class="size-0" />
            </Collapsible>
          </If>
        </View>
      </View>
    );
  }
  return (
    <View selectable class={`flex-row gap-2.5 rounded-lg corner-squircle border px-3 py-2.5 ${props.row.tone === "error" ? "border-destructive/30 bg-destructive/5" : "border-border bg-card"}`}>
      <View class="pt-px">
        <Icon name={props.row.tone === "info" ? "info" : "alert"} tone={tone()} />
      </View>
      <View class="flex-1 gap-0.5">
        <Text class={`${uiType("base")} font-medium text-foreground`}>{props.row.title}</Text>
        <If when={props.row.text}>
          <Text class={`${uiType("sm")} text-muted-foreground`}>{props.row.text}</Text>
        </If>
      </View>
    </View>
  );
}

const detailProse = () => ({ ...proseClasses(), root: `gap-2 ${readingType("sm")} text-muted-foreground` });

/** A mark in the conversation's history: where context was compacted, a branch summarized. */
function SummaryRow(props: { row: Extract<Row, { kind: "summary" }> }) {
  const scope = TranscriptScopeContext();
  const open = () => scope.folds.isOpen(props.row.id, false);
  return (
    <Collapsible
      open={open()}
      reveal
      content={
        <View class="mt-2 rounded-lg corner-squircle border border-border bg-card px-3 py-2.5">
          <TextView markdown={props.row.text} selectable codeBlockScrollbar={false} tableScrollbar={false} classes={detailProse()} />
        </View>
      }
    >
      <View role="button" onPress={() => scope.folds.toggle(props.row.id, false)} accessibilityState={{ expanded: open() }} class={`${isTouchLayout() ? "min-h-11 py-1" : uiHeight(28)} select-none flex-row items-center justify-center gap-3 rounded-md corner-squircle ${FOCUS_RING}`}>
        <Icon name="compact" size={14} tone="subtle" />
        <Text class={`${uiType("xs")} text-muted-foreground`}>{props.row.title}</Text>
      </View>
    </Collapsible>
  );
}

function extractDeliveryMedia(markdown: string, cwd?: string, home?: string, rowId = "del"): MediaItem[] {
  const paths = [...extractMarkdownMediaPaths(markdown, cwd, home)];
  const out: MediaItem[] = [];
  paths.forEach((p, idx) => {
    const resolved = resolveMediaTarget(p, cwd, home);
    if (!resolved) return;
    if (resolved.kind === "image" || resolved.kind === "video" || resolved.kind === "audio" || resolved.kind === "document" || resolved.kind === "archive") {
      out.push({
        id: `${rowId}:m:${idx}`,
        kind: resolved.kind,
        title: resolved.title,
        ...(resolved.path ? { path: resolved.path } : {}),
        ...(resolved.src ? { src: resolved.src } : {}),
        ...(resolved.mimeType ? { mimeType: resolved.mimeType } : {}),
        ...(resolved.isMarkdown ? { isMarkdown: true } : {}),
      });
    }
  });
  return out;
}

/** Pure 24-hour `HH:MM` clock without date prefix; group capsules stay on one calendar day under `TimeDividerView`. */
function shortClock(at: number | undefined): string {
  const ts = validTimestamp(at);
  if (ts === undefined) return "";
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** Clock span for an adjacent same-day group: `"20:25–20:58"`, single `"20:58"`, or `""`. */
function shortClockRange(items: readonly { at?: number }[]): string {
  let firstAt: number | undefined;
  let lastAt: number | undefined;
  for (const item of items) {
    const ts = validTimestamp(item.at);
    if (ts !== undefined) {
      if (firstAt === undefined) firstAt = ts;
      lastAt = ts;
    }
  }
  if (firstAt === undefined || lastAt === undefined) return "";
  const start = shortClock(firstAt);
  const end = shortClock(lastAt);
  if (!start) return end;
  if (!end || start === end) return start;
  return `${start}–${end}`;
}

/** Centered quiet capsule shared by single and grouped system events and cross-session deliveries. */
function QuietFoldCapsule(props: {
  testID: string;
  open: boolean;
  label: string;
  onPress: () => void;
  trailing?: JSX.Element;
  children?: JSX.Element;
}) {
  const surface = () =>
    wallpaper()
      ? "border-hairline bg-popover/72 hover:bg-popover/88 active:bg-popover dark:bg-popover/62 dark:hover:bg-popover/78"
      : "border-hairline/75 bg-secondary/45 hover:bg-secondary/80 active:bg-secondary dark:bg-secondary/35 dark:hover:bg-secondary/65";
  return (
    <View class="w-full flex-row items-center justify-center gap-1.5">
      <View
        testID={props.testID}
        role="button"
        onPress={props.onPress}
        accessibilityState={{ expanded: props.open }}
        accessibilityLabel={props.label}
        class={`${isTouchLayout() ? "min-h-9 py-1" : uiHeight(28)} min-w-0 max-w-full shrink overflow-hidden select-none flex-row items-center gap-2 rounded-full border-[0.5px] px-3 ${surface()} ${PRESS} ${FOCUS_RING}`}
      >
        {props.children}
        <View class={`shrink-0 transition-all duration-200 ease-out-quint motion-reduce:transition-none ${props.open ? "rotate-90 opacity-100" : "opacity-60"}`}>
          <Icon name="chevronRight" size={12} tone="subtle" class="shrink-0" />
        </View>
      </View>
      {props.trailing}
    </View>
  );
}

/** Bounded centered drawer card unfolded beneath a `QuietFoldCapsule`. */
function QuietFoldCard(props: { maxHeight: number; footer?: JSX.Element; children?: JSX.Element }) {
  const detailsMask = signal<string | undefined>(undefined);
  let detailsY = 0;
  let detailsViewHeight = 0;
  let detailsContentHeight = 0;
  let lastQY = -1;
  let lastQViewH = -1;
  let lastQContentH = -1;
  const syncDetailsMask = () => {
    const qY = Math.round(detailsY);
    const qViewH = Math.round(detailsViewHeight);
    const qContentH = Math.round(detailsContentHeight);
    if (qY === lastQY && qViewH === lastQViewH && qContentH === lastQContentH) return;
    lastQY = qY;
    lastQViewH = qViewH;
    lastQContentH = qContentH;
    const next = edgeFadeMask(qViewH, qY, qContentH - qViewH - qY);
    if (next !== untracked(detailsMask)) detailsMask.set(next);
  };
  const detailsScrolled = (e: ScrollEvent) => {
    detailsY = e.offset.y;
    detailsViewHeight = e.size.height;
    detailsContentHeight = e.contentSize.height;
    syncDetailsMask();
  };
  return (
    <View class="mx-auto mt-1.5 w-full max-w-[540px] overflow-hidden rounded-xl corner-squircle border-[0.5px] border-hairline bg-card/92 shadow-sidebar-row dark:shadow-sidebar-row-dark dark:bg-card/88">
      <Scroll
        style={{ maxHeight: Math.min(288, props.maxHeight), maskImage: detailsMask() }}
        scrollEventThrottle={16}
        onLayout={(e) => {
          detailsViewHeight = e.bounds.size.height;
          syncDetailsMask();
        }}
        onScroll={detailsScrolled}
      >
        <View
          class="w-full"
          onLayout={(e) => {
            detailsContentHeight = e.bounds.size.height;
            syncDetailsMask();
          }}
        >
          {props.children}
        </View>
      </Scroll>
      {props.footer}
    </View>
  );
}

type DeliveryItem = Extract<Row, { kind: "delivery" }>;

/** An answer delivered back from another session (`<pipi-message>`): one quiet capsule, its text unfolds. */
function DeliveryRow(props: { row: DeliveryItem }) {
  const scope = TranscriptScopeContext();
  const getStream = MediaStreamContext();
  const open = () => scope.folds.isOpen(props.row.id, false);
  const sourceSession = () => (props.row.from === "external" ? undefined : daemonSessionOfId(props.row.from));
  const presetSetup = () => props.row.fromTitle === "Preset setup" || props.row.fromTitle === "预设初始化";
  const label = () => {
    if (presetSetup() && !sourceSession()) return tr("Preset setup", "预设初始化");
    return props.row.status === "blocked"
      ? tf("{fromTitle} is waiting on you", "「{fromTitle}」在等待你确认", {"fromTitle": props.row.fromTitle})
      : props.row.status === "failed"
        ? tf("{fromTitle} stopped", "「{fromTitle}」已停止", {"fromTitle": props.row.fromTitle})
        : tf("Answer from {fromTitle}", "「{fromTitle}」的回答", {"fromTitle": props.row.fromTitle});
  };
  const media = () => {
    const items = [
      ...extractDeliveryMedia(props.row.text, scope.cwd(), backend().home(), props.row.id),
      ...(props.row.attachments ?? []).map((file, index) => fileAttachmentToMedia(file, `${props.row.id}:att:${index}`, scope.cwd())),
    ];
    const seen = new Set<string>();
    return items.filter((item) => {
      const key = item.path ? `path:${item.path}` : item.src ? `src:${item.src}` : item.remoteUrl ? `url:${item.remoteUrl}` : `id:${item.id}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  };
  return (
    <Collapsible
      open={open()}
      reveal
      content={
        <View class="mx-auto mt-1.5 w-full max-w-[540px] gap-2 rounded-xl corner-squircle border-[0.5px] border-hairline bg-card/92 px-3 py-2.5 shadow-sidebar-row dark:shadow-sidebar-row-dark dark:bg-card/88">
          <TextView
            markdown={props.row.text}
            selectable
            links="report"
            codeBlockScrollbar={false}
            tableScrollbar={false}
            classes={detailProse()}
            onLinkPress={({ url }) => {
              if (openAutomationLink(url)) return;
              const resolved = resolveMediaTarget(url, scope.cwd(), backend().home());
              if (resolved?.path) void openLocalFile(resolved.path);
              else void openUrl(url);
            }}
            onImagePress={({ image }) => {
              const resolved = resolveMediaTarget(image.src, scope.cwd(), backend().home());
              openMediaZoom(
                {
                  id: `del-img:${image.src}`,
                  kind: "image",
                  title: image.title || image.alt || resolved?.title || "image",
                  ...(resolved?.path ? { path: resolved.path } : {}),
                  src: resolved?.src ?? image.src,
                  ...(resolved?.remoteUrl ? { remoteUrl: resolved.remoteUrl } : {}),
                  ...(resolved?.mimeType ? { mimeType: resolved.mimeType } : {}),
                  ...(resolved?.data ? { data: resolved.data } : {}),
                },
                mediaZoomOptions(getStream, media()),
              );
            }}
          />
          <If when={media().length > 0}>
            <MediaGallery items={media()} compact />
          </If>
        </View>
      }
    >
      <QuietFoldCapsule
        testID="delivery-row"
        open={open()}
        label={label()}
        onPress={() => scope.folds.toggle(props.row.id, false)}
        trailing={
          <If when={Boolean(sourceSession())}>
            <IconButton
              icon="external"
              size="sm"
              label={tf("Open {fromTitle}", "打开「{fromTitle}」", {"fromTitle": props.row.fromTitle})}
              onPress={() => openDaemonSession(props.row.from)}
            />
          </If>
        }
      >
        <Icon name="agents" size={13} tone="brand-text" class="shrink-0" />
        <Text class={`min-w-0 max-w-96 shrink truncate ${uiType("xs")} text-muted-foreground`}>{label()}</Text>
        <If when={props.row.status === "blocked"}>
          <View class="size-1.5 shrink-0 rounded-full bg-warning" />
        </If>
      </QuietFoldCapsule>
    </Collapsible>
  );
}

type EventItem = Extract<Row, { kind: "event" }>;

interface EventTriggerSummary {
  key: string;
  trigger: string;
  name: string;
  source: TriggerSourceType;
}

/** Unique triggers inside an adjacent event run, in first-appearance order. */
function eventTriggers(items: readonly EventItem[]): EventTriggerSummary[] {
  const byKey = new Map<string, EventTriggerSummary>();
  for (const item of items) {
    const key = item.trigger || item.name;
    const existing = byKey.get(key);
    if (existing) {
      if (!existing.name && item.name) existing.name = item.name;
    } else {
      byKey.set(key, {
        key,
        trigger: item.trigger,
        name: item.name || item.trigger,
        source: item.source as TriggerSourceType,
      });
    }
  }
  return [...byKey.values()];
}

/** One-line summary for an event item: explicit summary first, else first non-empty line of payload text. */
function eventItemSummary(item: EventItem): string {
  if (item.summary?.trim()) return item.summary.trim();
  for (const line of item.text.trim().split(/\r?\n/)) {
    const collapsed = line.replace(/\s+/g, " ").trim();
    if (collapsed) return collapsed;
  }
  return "";
}

/**
 * What a trigger saw and woke this session with (`<pipi-event>`): one quiet
 * capsule — where it came from, the trigger's name, when — and what it carried
 * unfolds. The envelope is never shown; what it carried is from outside, so it
 * reads as plain text: no link, image or markup of its own is made of it.
 */
function EventRow(props: { row: EventItem }) {
  const scope = TranscriptScopeContext();
  const open = () => scope.folds.isOpen(props.row.id, false);
  const title = () => (props.row.test ? tf("{name} (test)", "{name}（测试）", { name: props.row.name }) : props.row.name);
  const when = () => shortClock(props.row.at);
  const label = () => [title(), props.row.summary, when()].filter(Boolean).join(" · ");
  const media = () => (props.row.attachments ?? []).map((file, index) => fileAttachmentToMedia(file, `${props.row.id}:att:${index}`, scope.cwd()));
  return (
    <Collapsible
      open={open()}
      reveal
      content={
        <View testID="event-payload" selectable class="mx-auto mt-1.5 w-full max-w-[540px] gap-2 rounded-xl corner-squircle border-[0.5px] border-hairline bg-card/92 px-3 py-2.5 shadow-sidebar-row dark:shadow-sidebar-row-dark dark:bg-card/88">
          <Text class={`font-mono ${codeType()} leading-relaxed text-muted-foreground`}>
            {clip(props.row.text, 80).text}
          </Text>
          <If when={media().length > 0}>
            <MediaGallery items={media()} compact />
          </If>
          <If when={automationOf(props.row.trigger)}>
            <BaseButton
              testID="event-open-automation"
              onPress={() => openAutomationDetail(props.row.trigger)}
              class={`${uiHeight(22)} flex-row items-center gap-1 self-end rounded-md corner-squircle px-1.5 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
            >
              <Text class={`${uiType("xs")} text-muted-foreground`}>{tr("View Automation", "查看自动化")}</Text>
              <Icon name="external" size={11} tone="muted-foreground" class="shrink-0" />
            </BaseButton>
          </If>
        </View>
      }
    >
      <QuietFoldCapsule
        testID="event-row"
        open={open()}
        label={label()}
        onPress={() => scope.folds.toggle(props.row.id, false)}
      >
        <Icon name={sourceIcon(props.row.source as TriggerSourceType)} size={13} tone="brand-text" class="shrink-0" />
        <Text testID="event-name" class={`min-w-0 max-w-52 shrink truncate ${uiType("xs")} font-medium text-foreground/80`}>
          {title()}
        </Text>
        <If when={props.row.summary}>
          <Text testID="event-summary" class={`min-w-0 max-w-80 shrink truncate ${uiType("xs")} text-muted-foreground`}>
            {props.row.summary}
          </Text>
        </If>
        <If when={when()}>
          <Text class={`shrink-0 ${uiType("2xs")} tabular-nums text-subtle`}>{when()}</Text>
        </If>
      </QuietFoldCapsule>
    </Collapsible>
  );
}

/** Adjacent trigger events on the same local day folded into one quiet capsule with a bounded drill-down drawer. */
function EventGroupRowView(props: { row: EventGroupRow; maxHeight: number }) {
  const scope = TranscriptScopeContext();
  const open = () => scope.folds.isOpen(props.row.id, false);
  const triggers = () => eventTriggers(props.row.items);
  const singleTrigger = () => (triggers().length === 1 ? triggers()[0] : undefined);
  const totalRuns = () => props.row.items.reduce((sum, item) => sum + Math.max(1, item.count ?? 1), 0);
  const when = () => shortClockRange(props.row.items);
  const runsLabel = () => tp(totalRuns(), "{count} run", "{count} runs", "{count} 次触发");
  const multiLabel = () =>
    tf("{count} runs across {triggers} automations", "{triggers} 个自动化 · {count} 次触发", {
      count: totalRuns(),
      triggers: triggers().length,
    });
  const label = () => {
    const one = singleTrigger();
    const head = one ? `${one.name} · ${runsLabel()}` : multiLabel();
    return [head, when()].filter(Boolean).join(" · ");
  };
  const singleAutomation = () => {
    const one = singleTrigger();
    return one && automationOf(one.trigger) ? one.trigger : undefined;
  };
  const footerSummary = () => {
    const itemCount = props.row.items.length;
    const base = tp(itemCount, "{count} event", "{count} events", "共 {count} 条记录");
    return totalRuns() > itemCount ? `${base} · ${runsLabel()}` : base;
  };
  return (
    <Collapsible
      open={open()}
      reveal
      content={
        <QuietFoldCard
          maxHeight={props.maxHeight}
          footer={
            <If when={singleAutomation()}>
              {(triggerId) => (
                <View class="flex-row items-center justify-between border-t border-hairline/60 bg-sunken/40 px-3 py-1.5">
                  <Text class={`min-w-0 shrink truncate ${uiType("2xs")} tabular-nums text-subtle`}>{footerSummary()}</Text>
                  <BaseButton
                    testID="event-open-automation"
                    onPress={() => openAutomationDetail(triggerId())}
                    class={`${uiHeight(22)} shrink-0 flex-row items-center gap-1 rounded-md corner-squircle px-1.5 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
                  >
                    <Text class={`${uiType("xs")} text-muted-foreground`}>{tr("View Automation", "查看自动化")}</Text>
                    <Icon name="external" size={11} tone="muted-foreground" class="shrink-0" />
                  </BaseButton>
                </View>
              )}
            </If>
          }
        >
          <Each of={props.row.items} key={(item) => item.id}>
            {(item, index) => {
              const itemChoiceId = () => `event-item:${item().id}`;
              const itemOpen = () => scope.folds.isOpen(itemChoiceId(), false);
              const isMulti = () => triggers().length > 1;
              const summary = () => eventItemSummary(item());
              const itemWhen = () => shortClock(item().at);
              const media = () => (item().attachments ?? []).map((file, i) => fileAttachmentToMedia(file, `${item().id}:att:${i}`, scope.cwd()));
              const itemLabel = () => [isMulti() ? item().name : "", summary() || item().name, itemWhen()].filter(Boolean).join(" · ");
              return (
                <View class={index() > 0 ? "border-t border-hairline/40" : undefined}>
                  <Collapsible
                    open={itemOpen()}
                    reveal
                    content={
                      <View testID="event-payload" selectable class="mx-2.5 mb-2 gap-2 rounded-lg corner-squircle border-[0.5px] border-hairline bg-sunken px-2.5 py-2">
                        <Text class={`font-mono ${codeType()} leading-relaxed text-muted-foreground`}>
                          {clip(item().text, 80).text}
                        </Text>
                        <If when={media().length > 0}>
                          <MediaGallery items={media()} compact />
                        </If>
                        <If when={isMulti() && automationOf(item().trigger)}>
                          <BaseButton
                            testID="event-open-automation"
                            onPress={() => openAutomationDetail(item().trigger)}
                            class={`${uiHeight(22)} flex-row items-center gap-1 self-end rounded-md corner-squircle px-1.5 ${PRESS} ${FOCUS_RING} hover:bg-accent`}
                          >
                            <Text class={`${uiType("xs")} text-muted-foreground`}>{tr("View Automation", "查看自动化")}</Text>
                            <Icon name="external" size={11} tone="muted-foreground" class="shrink-0" />
                          </BaseButton>
                        </If>
                      </View>
                    }
                  >
                    <View
                      testID={`event-group-item-${item().id}`}
                      role="button"
                      onPress={() => scope.folds.toggle(itemChoiceId(), false)}
                      accessibilityState={{ expanded: itemOpen() }}
                      accessibilityLabel={itemLabel()}
                      class={`${isTouchLayout() ? "min-h-10" : uiMinHeight(30)} select-none flex-row items-center gap-2 px-3 py-1 transition-colors hover:bg-accent/55 active:bg-accent/70 ${FOCUS_RING}`}
                    >
                      <Icon name={sourceIcon(item().source as TriggerSourceType)} size={12} tone="subtle" class="shrink-0" />
                      <If when={isMulti()}>
                        <Text class={`min-w-0 max-w-36 shrink-0 truncate ${uiType("xs")} font-medium text-foreground/80`}>
                          {item().name}
                        </Text>
                      </If>
                      <Text class={`min-w-0 flex-1 truncate ${uiType("xs")} text-muted-foreground`}>
                        {summary() || item().name}
                      </Text>
                      <If when={(item().count ?? 1) > 1}>
                        <Text class={`shrink-0 ${uiType("2xs")} tabular-nums text-subtle`}>{`×${item().count}`}</Text>
                      </If>
                      <If when={item().test}>
                        <Text class={`shrink-0 rounded bg-secondary/80 px-1.5 py-0.5 ${uiType("2xs")} text-muted-foreground`}>
                          {tr("Test", "测试")}
                        </Text>
                      </If>
                      <If when={itemWhen()}>
                        <Text class={`shrink-0 ${uiType("2xs")} tabular-nums text-subtle`}>{itemWhen()}</Text>
                      </If>
                      <View class={`shrink-0 transition-all duration-200 ease-out-quint motion-reduce:transition-none ${itemOpen() ? "rotate-90 opacity-100" : "opacity-55"}`}>
                        <Icon name="chevronRight" size={11} tone="subtle" class="shrink-0" />
                      </View>
                    </View>
                  </Collapsible>
                </View>
              );
            }}
          </Each>
        </QuietFoldCard>
      }
    >
      <QuietFoldCapsule
        testID="event-group"
        open={open()}
        label={label()}
        onPress={() => scope.folds.toggle(props.row.id, false)}
      >
        <If
          when={singleTrigger()}
          else={
            <>
              <Icon name="bolt" size={13} tone="brand-text" class="shrink-0" />
              <Text class={`min-w-0 shrink truncate ${uiType("xs")} tabular-nums text-muted-foreground`}>{multiLabel()}</Text>
            </>
          }
        >
          {(one) => (
            <>
              <Icon name={sourceIcon(one().source)} size={13} tone="brand-text" class="shrink-0" />
              <Text class={`min-w-0 max-w-52 shrink truncate ${uiType("xs")} font-medium text-foreground/80`}>{one().name}</Text>
              <Text class={`shrink-0 ${uiType("xs")} tabular-nums text-muted-foreground`}>{`· ${runsLabel()}`}</Text>
            </>
          )}
        </If>
        <If when={when()}>
          <Text class={`shrink-0 ${uiType("2xs")} tabular-nums text-subtle`}>{when()}</Text>
        </If>
      </QuietFoldCapsule>
    </Collapsible>
  );
}

/**
 * An automation an agent made or changed, as the chat says it: one quiet
 * centered line of text, no frame — the verb, a bolt, the trigger's name as it is
 * now — that opens the trigger in the window's automation layer. Once the
 * trigger is gone it stays, greyed and marked deleted, and opens nothing.
 */
function AutomationReceiptRow(props: { receipt: AutomationReceipt }) {
  const live = () => automationOf(props.receipt.triggerId);
  const gone = () => automationsReady() && !live();
  const name = () => live()?.name ?? props.receipt.name;
  const verb = () => (props.receipt.action === "updated" ? tr("Updated automation", "已更新自动化") : tr("Created automation", "已创建自动化"));
  return (
    <View class="w-full flex-row items-center justify-center">
      <BaseButton
        testID={`automation-receipt-${props.receipt.triggerId}`}
        disabled={gone()}
        accessibilityLabel={`${verb()} ${name()}`}
        onPress={() => openAutomationDetail(props.receipt.triggerId)}
        class={`group max-w-full flex-row items-center gap-1 rounded-md px-1 py-0.5 ${FOCUS_RING} active:opacity-70 disabled:opacity-55`}
      >
        <Text class={`shrink-0 ${uiType("sm")} text-subtle`}>{verb()}</Text>
        <View class="ml-1.5 shrink-0">
          <Icon name="bolt" size={13} tone="muted-foreground" />
        </View>
        <Text testID="automation-receipt-name" class={`min-w-0 max-w-64 shrink truncate ${uiType("sm")} text-muted-foreground transition-colors group-hover:text-foreground`}>
          {name()}
        </Text>
        <If when={gone()}>
          <Text class={`shrink-0 ${uiType("sm")} text-subtle`}>{tr("(deleted)", "（已删除）")}</Text>
        </If>
      </BaseButton>
    </View>
  );
}

interface DeliverySessionSummary {
  from: string;
  title: string;
  agent: string;
  count: number;
  blocked: boolean;
}

/** The sessions inside one adjacent delivery run, deduplicated in first-arrival order. */
function deliverySessions(items: readonly DeliveryItem[]): DeliverySessionSummary[] {
  const byId = new Map<string, DeliverySessionSummary>();
  for (const item of items) {
    const existing = byId.get(item.from);
    if (existing) {
      existing.count++;
      existing.title = item.fromTitle || existing.title;
      existing.agent = item.agent || existing.agent;
      existing.blocked ||= item.status === "blocked";
    } else {
      byId.set(item.from, {
        from: item.from,
        title: item.fromTitle || tr("Child session", "子会话"),
        agent: item.agent,
        count: 1,
        blocked: item.status === "blocked",
      });
    }
  }
  return [...byId.values()];
}

/** Adjacent deliveries folded into one quiet capsule; its drawer names the sessions cleanly. */
function DeliveryGroupRowView(props: { row: Extract<DisplayRow, { kind: "delivery-group" }>; maxHeight: number }) {
  const scope = TranscriptScopeContext();
  const choiceId = () => props.row.id;
  const open = () => scope.folds.isOpen(choiceId(), false);
  const sessions = () => deliverySessions(props.row.items);
  const single = () => (sessions().length === 1 ? sessions()[0] : undefined);
  const when = () => shortClockRange(props.row.items);
  const label = () => {
    const count = props.row.items.length;
    const one = single();
    if (one) return tf("{count} replies from “{title}”", "「{title}」的 {count} 条回答", {"count": count, "title": one.title});
    return tf("{count} replies from {sessions} sessions", "收到 {sessions} 个会话的 {count} 条回答", {"count": count, "sessions": sessions().length});
  };
  return (
    <Collapsible
      open={open()}
      reveal
      content={
        <QuietFoldCard maxHeight={props.maxHeight}>
          <Each of={sessions()} key={(session) => session.from}>
            {(session, index) => (
              <View class={index() > 0 ? "border-t border-hairline/40" : undefined}>
                <View
                  testID={`delivery-group-open-${session().from}`}
                  role="button"
                  onPress={() => openDaemonSession(session().from)}
                  accessibilityLabel={tf("Open {title}", "打开「{title}」", {"title": session().title})}
                  class={`${isTouchLayout() ? "min-h-10" : uiMinHeight(30)} select-none flex-row items-center gap-2 px-3 py-1 transition-colors hover:bg-accent/55 active:bg-accent/70 ${PRESS} ${FOCUS_RING}`}
                >
                  <Icon name="agents" size={12} tone="subtle" class="shrink-0" />
                  <Text class={`min-w-0 flex-1 truncate ${uiType("xs")} text-muted-foreground`}>{session().title}</Text>
                  <If when={session().count > 1}>
                    <Text class={`shrink-0 ${uiType("2xs")} tabular-nums text-subtle`}>×{session().count}</Text>
                  </If>
                  <If when={session().blocked}>
                    <View class="size-1.5 shrink-0 rounded-full bg-warning" />
                  </If>
                  <Icon name="external" size={12} tone="subtle" class="shrink-0" />
                </View>
              </View>
            )}
          </Each>
        </QuietFoldCard>
      }
    >
      <QuietFoldCapsule
        testID="delivery-group"
        open={open()}
        label={[label(), when()].filter(Boolean).join(" · ")}
        onPress={() => scope.folds.toggle(choiceId(), false)}
        trailing={
          <If when={single()}>
            {(session) => (
              <IconButton
                icon="external"
                size="sm"
                label={tf("Open {title}", "打开「{title}」", {"title": session().title})}
                onPress={() => openDaemonSession(session().from)}
              />
            )}
          </If>
        }
      >
        <Icon name="agents" size={13} tone="brand-text" class="shrink-0" />
        <Text class={`min-w-0 max-w-96 shrink truncate ${uiType("xs")} tabular-nums text-muted-foreground`}>{label()}</Text>
        <If when={when()}>
          <Text class={`shrink-0 ${uiType("2xs")} tabular-nums text-subtle`}>{when()}</Text>
        </If>
      </QuietFoldCapsule>
    </Collapsible>
  );
}

function TimeDividerView(props: { row: TimeDividerRow }) {
  const surface = SurfaceActiveContext();
  return (
    <View testID={surface.active() ? "conversation-time-divider" : undefined} class="w-full items-center">
      <Text class={`${uiType("2xs")} font-medium tabular-nums text-subtle select-none text-center`}>
        {conversationTime(props.row.at, Date.now(), activeLanguage(), props.row.sameDayOmitDay)}
      </Text>
    </View>
  );
}

function EarlierRow() {
  return (
    <View class="items-center">
      <If when={earlierHistoryState() === "loading"}>
        <View
          testID="earlier-history-loading"
          accessibilityLabel={tr("Loading earlier messages", "正在加载更早的消息")}
          class="items-center justify-center py-1.5"
        >
          <DotMatrixSpinner size={11} />
        </View>
      </If>
      <If when={earlierHistoryState() === "error"}>
        <View
          testID="earlier-history-retry"
          role="button"
          onPress={() => void retryEarlierRows()}
          accessibilityLabel={tr("Couldn't load earlier messages · Retry", "无法加载更早的消息 · 重试")}
          class={`my-1 rounded-full px-2.5 py-1 ${PRESS} ${FOCUS_RING} hover:bg-secondary`}
        >
          <Text class={`${uiType("xs")} text-muted-foreground`}>{tr("Couldn't load earlier messages · Retry", "无法加载更早的消息 · 重试")}</Text>
        </View>
      </If>
    </View>
  );
}

/** A row of the chat's list: the projection's, with each reply as a row per block (or per SMS bubble in Pip mode). */
export type ChatRow = Exclude<DisplayRow, { kind: "text" }> | ProseRow | PipBubbleRow | ReplyActionsRow | { kind: "earlier"; id: string };

/** The room around a row: turns are set apart, a turn's steps sit close, a reply's blocks a line apart. */
const SPACING: Record<ChatRow["kind"], string> = {
  user: "pt-7",
  time: "pt-5 pb-0.5",
  turn: "pt-2 pb-1",
  // Selection drops target line boxes only, so room between a reply's blocks is
  // where a drag dead-ends back to the block before; keep it thin.
  prose: "py-0.5",
  "pip-bubble": platform.desktop ? "py-0.5" : "py-[1.5px]",
  actions: "pb-1",
  media: "py-2",
  "persona-card": "py-2",
  "automation-receipt": "py-2",
  thinking: "py-0.5",
  activity: "py-0.5",
  bash: "py-0.5",
  notice: "py-2",
  summary: "py-3",
  delivery: "py-2.5",
  "delivery-group": "py-2.5",
  event: "py-2.5",
  "event-group": "py-2.5",
  earlier: "py-0",
};

const ALWAYS_ACTIVE = () => true;

/** One row of the transcript, wrapped in `SurfaceActiveContext` so hidden Keep-Alive cells suppress active-only testIDs and node anchors. */
export function TranscriptRow(props: { row: ChatRow; activityMaxHeight: number; surfaceKey?: number; active?: () => boolean; presence?: PipPresenceScope; scope?: TranscriptPaneScope }) {
  const inner = (
    <SurfaceActiveContext.Provider value={{ key: props.surfaceKey ?? 0, active: props.active ?? ALWAYS_ACTIVE }}>
      <TranscriptRowInner row={props.row} activityMaxHeight={props.activityMaxHeight} presence={props.presence} />
    </SurfaceActiveContext.Provider>
  );
  if (!props.scope) return inner;
  return <TranscriptScopeContext.Provider value={props.scope}>{inner}</TranscriptScopeContext.Provider>;
}

function TranscriptRowInner(props: { row: ChatRow; activityMaxHeight: number; presence?: PipPresenceScope }) {
  const scope = TranscriptScopeContext();
  const surface = SurfaceActiveContext();
  const findMatch = (): FindMatchState => scope.findMatchOf?.(props.row.id) ?? "none";
  const findHighlightClass = () => {
    const match = findMatch();
    if (match === "current") return "rounded-xl bg-brand/[0.08] inset-ring-1 inset-ring-brand/30";
    if (match === "match") return "rounded-xl bg-brand/[0.03]";
    return "";
  };
  const pipSlot = (): PipRowSlot | undefined => ("pip" in props.row ? props.row.pip : undefined);
  const isPipProcess = () => scope.isPersona() && scope.folds.processTurns().has(props.row.id);
  const isStreamingRow = () =>
    (props.row.kind === "turn" && props.row.running) ||
    (props.row.kind === "thinking" && props.row.streaming) ||
    (props.row.kind === "activity" && props.row.running);
  const fold = useProcessFold(() => props.row.id, scope.folds, scope.allowPrimaryActions !== false);
  /** A row of a turn's process sits one indent in, its words aligned under the running header's own — the grouping is the indent and the quieter face, never a drawn line. */
  const indentedProcess = () =>
    (props.row.kind === "activity" || props.row.kind === "thinking" || props.row.kind === "bash") && scope.folds.processTurns().has(props.row.id);
  const entrance = useRowEntrance(
    () => props.row.id,
    isStreamingRow,
    () => {
      if (fold.isFolding()) return true;
      // SMS bubbles (Pip incoming bubbles and outgoing user SMS bubbles) run their own
      // corner-anchored iMessage pop-in animation (`useSmsBubbleEntrance`).
      if (props.row.kind === "pip-bubble") return "delegate";
      if (props.row.kind === "user" && props.row.sms) return "delegate";
      if (props.row.kind === "prose") {
        return !props.row.pip || isRowSeen(props.row.rowId);
      }
      return false;
    },
    () => props.row.kind === "user" || Boolean(pipSlot()),
  );
  const of = <K extends ChatRow["kind"]>(kind: K) => (props.row.kind === kind ? (props.row as Extract<ChatRow, { kind: K }>) : undefined);
  const afterTime = () => ("afterTime" in props.row && props.row.afterTime === true) || Boolean(pipSlot()?.afterTime);
  const spacing = () => {
    if (props.row.kind === "time") {
      return isSmsStage() ? "pt-4 pb-1" : "pt-5 pb-0.5";
    }
    const bubble = props.row.kind === "pip-bubble" || (props.row.kind === "user" && props.row.sms);
    if (bubble) {
      const first = props.row.kind === "user" ? props.row.sms?.first : pipSlot()?.lead;
      if (!first) return SPACING["pip-bubble"];
      if (!platform.desktop) return afterTime() ? "pt-1.5 pb-[1.5px]" : "pt-3.5 pb-[1.5px]";
    }
    const delivery = props.row.kind === "delivery" || props.row.kind === "delivery-group";
    if (bubble || pipSlot()?.lead || (platform.desktop && delivery && isSmsStage())) return afterTime() ? "pt-1.5 pb-0.5" : "pt-3.5 pb-0.5";
    if (props.row.kind === "user" && afterTime()) return "pt-2";
    if (props.row.kind === "turn" && afterTime()) return "pt-1 pb-1";
    if ((delivery || props.row.kind === "event" || props.row.kind === "event-group") && afterTime()) {
      return "pt-1.5 pb-2.5";
    }
    return SPACING[props.row.kind];
  };
  const renderBody = () => (
    <>
      <If when={of("time")}>{(row) => <TimeDividerView row={row()} />}</If>
      <If when={of("user")}>{(row) => <UserRow row={row()} presence={props.presence} />}</If>
      <If when={of("turn")}>{(row) => <TurnHeaderView row={row()} />}</If>
      <If when={of("activity")}>{(row) => <ActivityView row={row()} maxHeight={props.activityMaxHeight} />}</If>
      <If when={of("prose")}>{(row) => <ProseBlock row={row()} />}</If>
      <If when={of("pip-bubble")}>
        {(row) => (
          <PipBubbleView
            row={row()}
            presence={props.presence}
            processOpen={(id) => {
              const turnId = id ?? row().pip.meta?.turnId;
              return turnId ? (scope.folds.chosen(turnId) ?? false) : false;
            }}
            onToggleProcess={(id) => {
              const turnId = id ?? row().pip.meta?.turnId;
              if (turnId) scope.folds.toggleTurn(turnId, scope.folds.chosen(turnId) ?? false, false);
            }}
            renderCopy={(id, text, cls) => <CopyButton id={id} text={text} label={tr("Copy reply", "复制回复")} class={cls} />}
          />
        )}
      </If>
      <If when={of("media")}>{(row) => <MediaGallery title={row().title} items={row().items} />}</If>
      <If when={of("persona-card")}>{(row) => <PersonaCreatedCard card={row().card} />}</If>
      <If when={of("automation-receipt")}>{(row) => <AutomationReceiptRow receipt={row().receipt} />}</If>
      <If when={of("actions")}>{(row) => <ReplyActionsView row={row()} />}</If>
      <If when={of("thinking")}>{(row) => <ThinkingRow row={row()} />}</If>
      <If when={of("bash")}>{(row) => <BashRow row={row()} />}</If>
      <If when={of("earlier")}>{() => <EarlierRow />}</If>
      <If when={of("notice")}>{(row) => <NoticeRow row={row()} />}</If>
      <If when={of("summary")}>{(row) => <SummaryRow row={row()} />}</If>
      <If when={of("delivery")}>{(row) => <DeliveryRow row={row()} />}</If>
      <If when={of("event")}>{(row) => <EventRow row={row()} />}</If>
      <If when={of("delivery-group")}>{(row) => <DeliveryGroupRowView row={row()} maxHeight={props.activityMaxHeight} />}</If>
      <If when={of("event-group")}>{(row) => <EventGroupRowView row={row()} maxHeight={props.activityMaxHeight} />}</If>
    </>
  );

  // `pip-bubble` owns its own bottom-left avatar gutter when `showBubbleAvatar` is enabled
  // (group chats); 1:1 personal agent rows align directly to the left stream edge.
  const showBubbleAvatar = () => Boolean(props.presence?.showBubbleAvatar);
  const needsOuterPipAvatar = () => showBubbleAvatar() && props.row.kind !== "pip-bubble" && Boolean(pipSlot()?.tail);
  const needsOuterPipIndent = () => showBubbleAvatar() && props.row.kind !== "pip-bubble" && Boolean(pipSlot()?.indent);

  const lag = useBubbleLag(
    () => props.row.id,
    props.presence?.throwSurface,
    () => (props.presence?.isPersona ? props.presence.isPersona() : scope.isPersona()),
  );
  let cellNode: ViewRef | undefined;
  traceMotion(() => `${props.row.kind}:${props.row.id}`, { lag }, () => cellNode);
  const rowStyle = { opacity: entrance.opacity, transform: [{ translateY: Animated.add(entrance.transform[0].translateY, lag) }] };

  // Only process-fold rows and non-SMS recalled queued bubbles use Collapsible;
  // sent/incoming chat bubbles render directly at full height with zero clipping.
  const canFold = () =>
    scope.folds.processTurns().has(props.row.id) ||
    (scope.allowPrimaryActions !== false && Boolean(recallingUsers()[props.row.id])) ||
    (props.row.kind === "user" && !props.row.sms && props.row.queued === true);

  const isSmsStage = () =>
    (props.presence?.isPersona ? props.presence.isPersona() : scope.isPersona()) ||
    props.row.kind === "pip-bubble" ||
    (props.row.kind === "user" && Boolean(props.row.sms));

  const codingProseRowId = () => (props.row.kind === "prose" && !isSmsStage() ? props.row.rowId : undefined);
  const rowContent = () => (
    <View
      ref={(node: ViewRef) => (cellNode = node)}
      class={`${chatStage(isSmsStage())} ${spacing()}${fold.open() ? "" : " pointer-events-none"}`}
      style={rowStyle}
      onMouseEnter={() => {
        const id = codingProseRowId();
        if (id) hoveredCodingReplyId.set(id);
      }}
      onMouseLeave={() => {
        const id = codingProseRowId();
        if (id && hoveredCodingReplyId() === id) hoveredCodingReplyId.set(undefined);
      }}
    >
      <View
        testID={surface.active() && findMatch() === "current" ? "find-current-match" : undefined}
        style={fold.style}
        class={[!isPipProcess() && indentedProcess() ? "pl-7" : "", findHighlightClass()].filter(Boolean).join(" ") || undefined}
      >
        <If
          when={needsOuterPipAvatar()}
          else={
            <If
              when={needsOuterPipIndent()}
              else={
                <If when={isPipProcess()} else={renderBody()}>
                  <View class={`border-l border-hairline ${isTouchLayout() ? "pl-2.5" : "pl-3"}`}>{renderBody()}</View>
                </If>
              }
            >
              <View class="pl-10">{renderBody()}</View>
            </If>
          }
        >
          <View class="flex-row items-end gap-3">
            <View class="w-7 shrink-0 pb-0.5">
              <PipAvatarBadge
                presence={props.presence}
                rowId={() => props.row.id}
                turnMeta={() => pipSlot()?.meta}
                processOpen={() => {
                  const turnId = pipSlot()?.meta?.turnId;
                  return turnId ? (scope.folds.chosen(turnId) ?? false) : false;
                }}
                onToggleProcess={() => {
                  const turnId = pipSlot()?.meta?.turnId;
                  if (turnId) scope.folds.toggleTurn(turnId, scope.folds.chosen(turnId) ?? false, false);
                }}
              />
            </View>
            <View class="min-w-0 flex-1">{renderBody()}</View>
          </View>
        </If>
      </View>
    </View>
  );

  return (
    <If when={canFold()} else={rowContent()}>
      <Collapsible open={fold.open()} reveal={fold.reveal()} content={rowContent()} />
    </If>
  );
}
