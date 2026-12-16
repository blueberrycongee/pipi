import { readFile } from "fs/promises";
import { Canvas, cleanup, Clipboard, computed, createAnimatedValue, Easing, effect, fontScale, Image, Keyboard, keyboardFrame, keymap, lifecycle, Overlay, platform, reduceMotion, safeArea, Scroll, signal, Text, token, untracked, View } from "nsh";
import type { Bounds, InputRef, JSX, PasteEvent, ScrollRef, ViewRef } from "nsh";
import { Button as BaseButton, Input, Popover } from "nsh/base";
import { money, tildePath } from "../lib/format";
import { chatStage, chatStagePadding } from "../lib/layout";
import { matchDocMentions, readDocMention, removeDocMention, type DocMentionInput } from "../lib/doc-mention";
import { commandSourceLabel, tr, tf } from "../lib/i18n";
import { extensionLabel, fileUriToPath, formatBytes, imageContentSrc, isRichPasteFile, type FileAttachment } from "../lib/media";
import { glassDuringResize } from "../lib/resize";
import type { ExtensionUiAnswer, ExtensionUiDialog, SessionStats } from "../pi/protocol";
import { compactLayout, hapticLight, isTouchLayout, markHorizontalScrollTouch, MOBILE_COMPOSER_PILL_HEIGHT, shortChatKeyboardViewport } from "../lib/layout";
import { matchCommands, matchOptions, readSlashInput, type ComposerCommand } from "../lib/slash";
import { compactNumber } from "../pi/transcript";
import {
  activeAgent,
  addAttachment,
  answerDialog,
  attachLocalPath,
  type Attachment,
  availableAgents,
  composerAttachments,
  composerDocs,
  composerDraft,
  composerFiles,
  composerFocusTick,
  currentView,
  detachDoc,
  type DocRef,
  extensionStatuses,
  extensionWidgets,
  focusComposer,
  hasModel,
  hasProbedAgents,
  canStop,
  isAgentNotInstalledFailure,
  isDraftAhead,
  isPersonaSession,
  isRunning,
  isStopping,
  modelPickerTick,
  noteComposerComposition,
  openLocalFile,
  pendingDialog,
  personaDisplayName,
  pickComposerFile,
  removeAttachment,
  removeFileAttachment,
  send,
  sessionState,
  sessionStats,
  setDraft,
  sidecarPhase,
  slashCommands,
  stop,
  toast,
  trackAttachmentRead,
  transcriptRows,
  underlyingView,
} from "../store/app";
import { backend } from "../store/backend";
import { docAt } from "../store/docs";
import { clearPipReply, pipReplyTarget, type PipReplyTarget } from "../store/pip-interactions";
import { readingSize, FONT_SIZES, sendMode } from "../store/prefs";
import { focusedPane, focusPane, isSplitOpen, registerPaneFocus } from "../store/split";
import { attachDocToCurrentComposer, draftToDoc, mentionableDocs, openDocTab } from "../store/tabs";
import { AgentLogo } from "../ui/AgentLogo";
import { IconButton } from "../ui/Button";
import { Icon, type IconName } from "../ui/Icon";
import { appForeground, EASING, enter, keepLast, LayerActive, popupHiddenStyle, popupLeavingStyle, popupStyle, Presence, Reveal, SPRING } from "../ui/motion";
import { captureSmsComposerSendSnapshot, isSmsThrowLaunching, noteSmsComposerInputMetrics, notifyThrowComposerLayout, primarySmsThrowSurface, registerThrowComposerInput, type SmsThrowSurface } from "../ui/pip-throw";
import { COMPOSER_SURFACE, COMPOSER_TRAY_SURFACE, FOCUS_RING, GLASS_ISLAND_INTERACTIVE, GLASS_ISLAND_STYLE, GLASS_ISLAND_SURFACE, GLASS_REGULAR, HOVER_REVEAL, isMacos26OrNewer, LIQUID_GLASS_ANDROID, LIQUID_GLASS_IOS, LIQUID_GLASS_STYLE, LIQUID_GLASS_SURFACE, POPUP, PRESS, PRESS_SCALE } from "../ui/styles";
import { tip } from "../ui/Tip";
import { bubbleLeading, bubbleLineHeight, readingType, readingTypeLineHeight, uiHeight, uiType } from "../ui/typography";
import { AgentPicker, PermissionPicker } from "./AgentPicker";
import { openMediaZoom } from "./Media";
import { ExtensionPrompt } from "./ExtensionDialog";
import { ModelConfigPickers, ModelPicker, ThinkingPicker } from "./ModelPicker";
import { MobileComposerOptions, type ComposerOptionsPage } from "./MobileComposerOptions";
import {
  compactModelLabel,
  defaultPersonaEngineAdapter,
  personaAdapterRunSummary,
  PersonaRunPanel,
  type PersonaEngineAdapter,
} from "./PersonaEnginePanel";
import { QuestionForm } from "./QuestionForm";

const MIN_HEIGHT = 32;
/** Multiline desktop capsule ceiling (~5–6 lines); drafts past this scroll internally. */
const MAX_HEIGHT = 144;
const MESSAGE_BAR_ISLAND_HEIGHT = 36;
const MESSAGE_BAR_CAPSULE_RADIUS = 18;
/** Per-column breakpoints for progressive trailing-control collapse in the unified desktop bar. */
const ENGINE_LABEL_MIN_WIDTH = 520;
const CONTEXT_METER_MIN_WIDTH = 400;
export const usesMobileComposerRow = () => platform.os === "ios" && !platform.desktop;
/** Symmetric vertical breathing room (pt) for the iOS multiline capsule so text never jams into the rounded edge. */
export const MOBILE_COMPOSER_MIN_INSET = 10;

/**
 * Vertical geometry for the iOS 26 iMessage capsule: keeps a 44pt single-line
 * pill with optically centered text and symmetric 10pt top/bottom breathing
 * room on 2+ lines, with zero vertical padding inside UITextView so native
 * content-size reporting never feeds back into the height.
 */
export function mobileComposerFieldMetrics(contentHeight: number, lineHeight: number, maxHeight: number) {
  const inputHeight = Math.max(lineHeight, Math.min(maxHeight, Math.ceil(contentHeight)));
  const inset = Math.max(MOBILE_COMPOSER_MIN_INSET, (MOBILE_COMPOSER_PILL_HEIGHT - 1 - inputHeight) / 2);
  return {
    inputHeight,
    paddingTop: inset,
    paddingBottom: inset,
    fieldHeight: inputHeight + 2 * inset + 1,
  };
}
/** The field's height from its third line on: a draft that long is offered a document to go on in. */
const LONG_DRAFT_HEIGHT = 66;
const inputLineHeight = (bubble = false) => (bubble ? bubbleLineHeight() : Math.ceil(readingTypeLineHeight()));

/** Width of the app-drawn message caret: always a hairline, never the width TextKit reports for a marked/line-end rect. */
export const COMPOSER_CARET_WIDTH = 1.5;
/** Caret cadence: one full visible/hidden turn every 1.06s, as the platform caret. */
export const COMPOSER_CARET_BLINK_MS = 530;
/** The host caret stays on phones (touch caret drag/selection); only the desktop message bar replaces it. */
export const composerUsesNativeCaret = (desktop: boolean, messageBar: boolean, hasCaretBounds: boolean) =>
  desktop ? (!messageBar || !hasCaretBounds) : true;
/** The loop the caret blinks on: two states, one turn per `COMPOSER_CARET_BLINK_MS`
 * pair, and only two frames a second asked of the compositor. */
export const COMPOSER_CARET_BLINK = {
  duration: 2 * COMPOSER_CARET_BLINK_MS,
  /** `jump-none` is exactly the caret's two states; `jump-end` would leave a
   * half-faded caret for the second half of every turn. */
  easing: Easing.steps(2, "jump-none"),
  iterations: "infinite" as const,
  frameRate: 2,
};
/** The composer's glass as last evaluated, exported for headless resize tests. */
export const composerGlassProbe = {
  glassEffect: "",
  backdropFilter: "",
  islands: {
    add: { glassEffect: "", backdropFilter: "" },
    capsule: { glassEffect: "", backdropFilter: "" },
    trailing: { glassEffect: "", backdropFilter: "" },
  },
};

function composerSurfaceGlass(island = true, islandProbe?: keyof typeof composerGlassProbe.islands) {
  const base = island && isMacos26OrNewer() ? GLASS_REGULAR : island ? GLASS_ISLAND_STYLE : GLASS_REGULAR;
  const style = glassDuringResize(base);
  composerGlassProbe.glassEffect = style?.glassEffect ?? "";
  composerGlassProbe.backdropFilter = style?.backdropFilter ?? "";
  if (islandProbe) {
    composerGlassProbe.islands[islandProbe].glassEffect = style?.glassEffect ?? "";
    composerGlassProbe.islands[islandProbe].backdropFilter = style?.backdropFilter ?? "";
  }
  return style;
}

/** Test-only instrumentation proving the custom caret blinks on the compositor, with no JS interval. */
export const composerCaretProbe = {
  keyframesStarted: 0,
  activeKeyframes: 0,
  intervalsStarted: 0,
  activeIntervals: 0,
  /** The shape of the last loop started, so a test can hold it to two states a second. */
  blink: undefined as { duration?: number; steps?: number; frameRate?: number; iterations?: string } | undefined,
};

/** Horizontal caret position from TextKit's caret rect; wide IME/line-end rects locate their right edge, clamped inside the visible input. */
export function composerCaretLeft(bounds: Bounds, inputWidth: number) {
  const raw = bounds.size.width > 4 ? bounds.origin.x + bounds.size.width : bounds.origin.x;
  if (inputWidth <= 0) return Math.max(0, raw);
  return Math.min(Math.max(0, raw), Math.max(0, inputWidth - COMPOSER_CARET_WIDTH));
}

/** The image types Pi's providers take; past its bound a paste stays a path instead. */
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/jpg", "image/gif", "image/webp"]);
const IMAGE_EXTENSIONS: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

/** What the bytes say they are: a pasted File's `type` and a copied file's name can both lie. */
const sniffImageType = (bytes: Uint8Array): string | undefined => {
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return "image/gif";
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[8] === 0x57 && bytes[9] === 0x45) return "image/webp";
  return undefined;
};

/** A local file copied in a file manager arrives as a `file:` URL, not pasted bytes. */
const fileUriPath = fileUriToPath;

/** One line of the slash menu: a command, or a value for a command's first argument. */
interface SlashRow {
  key: string;
  /** In mono: the command with its slash, or the argument's value. */
  title: string;
  /** What follows the command, dimmed after it: `<agent> <task>`. */
  hint?: string;
  description?: string;
  /** Whose command it is. */
  tag?: string;
  /** The draft confirming the row leaves: the row filled in, the caret where the next word goes. */
  completion: string;
}

/**
 * The slash menu's state: what the draft finds, which row is marked, and the
 * keys that are the menu's while it shows. Choosing a row (Enter, Tab, or a
 * press) confirms it into the draft so arguments can follow — or a second
 * Enter sends it; Escape closes the menu and leaves the draft, which then
 * sends as written. The commands are the shell's own and the active engine's
 * (`slashCommands`), so the list changes with the agent and the shell's part
 * of it does not.
 */
/**
 * State and actions that drive a `Composer` instance. Every chat surface —
 * primary pane and split panes alike — mounts the exact same `Composer`
 * component backed by its own `ComposerStore`.
 */
export interface ComposerStore {
  isActive: () => boolean;
  isFocused: () => boolean;
  onFocusPane?: () => void;
  onCompositionChange?: (composing: boolean) => void;
  onCaretChange?: (caret: number) => void;
  consumePendingCaret?: () => number | undefined;
  draft: () => string;
  setDraft: (value: string) => void;
  attachments: () => Attachment[];
  addAttachment: (att: Attachment) => void;
  removeAttachment: (index: number) => void;
  files: () => FileAttachment[];
  attachLocalPath: (path: string) => Promise<boolean>;
  removeFileAttachment: (path: string) => void;
  pickFile: () => Promise<void>;
  docs: () => DocRef[];
  attachDocPath: (path: string) => Promise<void>;
  detachDoc: (path: string) => void;
  draftToDoc?: () => Promise<void>;
  trackAttachmentRead?: (pending: Promise<void>) => void;
  focusTick: () => number;
  requestFocus: () => void;
  ready: () => boolean;
  canSend: () => boolean;
  failed: () => boolean;
  notInstalled?: () => boolean;
  hasModel: () => boolean;
  visionSupported: () => boolean;
  running: () => boolean;
  working: () => boolean;
  /** A graceful stop is in flight; the next press is force. */
  stopping?: () => boolean;
  agentId?: () => string;
  agentName: () => string;
  personaName?: () => string | undefined;
  slashCommands: () => ComposerCommand[];
  pendingDialog: () => ExtensionUiDialog | undefined;
  answerDialog: (id: string, answer: ExtensionUiAnswer) => void;
  /** A persona session carries its form in the conversation stream instead of surrendering this composer to it. */
  formInStream?: () => boolean;
  extensionStatuses?: () => Record<string, string>;
  extensionWidgets?: () => Record<string, { lines: string[]; below: boolean }>;
  contextUsage?: () => { stats: SessionStats | undefined; hasRows: boolean };
  send: (mode?: "steer" | "followUp") => Promise<unknown>;
  stop: () => Promise<unknown>;
  /** Engine/model/thinking adapter for the unified capsule-trailing picker (`PersonaRunPanel`). Omit/null for multi-agent group chats. */
  engineAdapter?: () => PersonaEngineAdapter | null;
  engineTriggerTestID?: string;
  engineTestIDPrefix?: string;
  renderLeftPickers?: (dismissMenus: () => void) => JSX.Element;
  renderPermissionPicker?: (dismissMenus: () => void) => JSX.Element | null;
  renderExtensionPrompt?: () => JSX.Element;
  placeholder?: () => string;
  disableDocMention?: boolean;
  replyTarget?: () => PipReplyTarget | undefined;
  clearReplyTarget?: () => void;
  inputTestID?: string;
  inputLabel?: string;
  sendTestID?: string;
  stopTestID?: string;
  autoFocus?: boolean;
  throwSurface?: SmsThrowSurface;
}

const primaryComposerStore: ComposerStore = {
  isActive: () => currentView().name === "chat",
  isFocused: () => currentView().name === "chat" && (!isSplitOpen() || focusedPane() === "primary"),
  onFocusPane: () => {
    if (isSplitOpen()) focusPane("primary");
  },
  draft: composerDraft,
  setDraft,
  attachments: composerAttachments,
  addAttachment,
  removeAttachment,
  files: composerFiles,
  attachLocalPath,
  removeFileAttachment,
  pickFile: pickComposerFile,
  docs: composerDocs,
  attachDocPath: async (path) => {
    await attachDocToCurrentComposer(path);
  },
  detachDoc,
  draftToDoc,
  trackAttachmentRead,
  focusTick: composerFocusTick,
  requestFocus: focusComposer,
  ready: () => sidecarPhase().name === "ready",
  canSend: () => sidecarPhase().name === "ready" || isDraftAhead(),
  failed: () => sidecarPhase().name === "failed",
  notInstalled: () => {
    const phase = sidecarPhase();
    return phase.name === "failed" && isAgentNotInstalledFailure(activeAgent(), phase.detail, hasProbedAgents());
  },
  hasModel,
  visionSupported: () => Boolean(sessionState()?.model?.input?.includes("image")),
  running: isRunning,
  working: () => canStop(),
  stopping: isStopping,
  agentId: () => activeAgent().id,
  agentName: () => activeAgent().name,
  personaName: () => (isPersonaSession() ? personaDisplayName() : undefined),
  slashCommands,
  pendingDialog,
  answerDialog,
  formInStream: isPersonaSession,
  extensionStatuses,
  extensionWidgets,
  contextUsage: () => ({ stats: sessionStats(), hasRows: transcriptRows().length > 0 }),
  send,
  stop,
  engineAdapter: () => defaultPersonaEngineAdapter(),
  engineTriggerTestID: "composer-engine",
  engineTestIDPrefix: "composer-run",
  replyTarget: pipReplyTarget,
  clearReplyTarget: clearPipReply,
  autoFocus: true,
  throwSurface: primarySmsThrowSurface,
};

function useSlashMenu(s: ComposerStore, onComplete: (row: SlashRow) => void) {
  const selected = signal(0);
  /** Ticks when an arrow key moves the mark: the list scrolls after the keys, not after the pointer. */
  const keyed = signal(0, { equals: false });
  /** The kind of input Escape closed the menu on; it stays closed while the draft is still that. */
  const dismissed = signal<"command" | "argument" | undefined>(undefined);
  const input = computed(() => (s.isFocused() ? readSlashInput(s.draft()) : undefined));
  const rows = computed<SlashRow[]>(() => {
    const asked = input();
    if (!asked || asked.kind === dismissed()) return [];
    if (asked.kind === "command") {
      const agentName = s.agentName();
      return matchCommands(s.slashCommands(), asked.query).map((command) => ({
        key: command.name,
        title: `/${command.name}`,
        hint: command.argumentHint,
        description: command.description,
        tag: commandSourceLabel(command.source, agentName),
        completion: `/${command.name} `,
      }));
    }
    const command = s.slashCommands().find((known) => known.name === asked.name);
    return matchOptions(command?.options ?? [], asked.query).map((option) => ({
      key: `${asked.name} ${option.value}`,
      title: option.value,
      description: option.description,
      completion: `/${asked.name} ${option.value} `,
    }));
  });
  /**
   * A command is being typed that nothing here answers to. Each engine has its
   * own commands, and a name known from one engine's own tool may not exist on
   * this one: the menu says so rather than closing, since the line then goes to
   * the agent as written.
   */
  const unmatched = computed(() => {
    const asked = input();
    return asked?.kind === "command" && asked.query !== "" && asked.kind !== dismissed() && rows().length === 0;
  });
  const open = () => rows().length > 0 || unmatched();
  const current = () => rows()[Math.min(selected(), rows().length - 1)] as SlashRow | undefined;
  effect(() => {
    rows();
    selected.set(0);
  });
  effect(() => {
    if (input()?.kind !== dismissed()) dismissed.set(undefined);
  });
  // These keys are the menu's only while it shows. Escape's newest binding is this one, so it closes the menu before it stops a run.
  effect(() => {
    if (!open()) return;
    cleanup(keymap.bind("escape", () => dismissed.set(untracked(input)?.kind), { when: "always" }));
    // With no row to mark, the arrows and Tab stay the input's.
    if (!rows().length) return;
    const move = (by: number) => {
      selected.update((at) => (Math.min(at, rows().length - 1) + by + rows().length) % rows().length);
      keyed.set(0);
    };
    cleanup(keymap.bind({ up: () => move(-1), down: () => move(1) }, { when: "always", repeat: true }));
    cleanup(
      keymap.bind(
        "tab",
        () => {
          const row = current();
          if (row) onComplete(row);
        },
        { when: "always" },
      ),
    );
  });
  /** Closes the menu as Escape does, the draft left as it was until a new slash. */
  const dismiss = () => dismissed.set(untracked(input)?.kind);
  return { rows, unmatched, selected, keyed, open, current, dismiss };
}

/**
 * The menu over the composer: eight and a half rows show at most — the half
 * row says the list goes on — and the rest scroll. The mark follows the
 * pointer once it moves, so there is one marked row and never a hovered one
 * beside it; a row scrolled under a resting pointer does not take it.
 *
 * It is an `Overlay` anchored to the composer's column, so a press anywhere
 * else — the transcript, the sidebar, the composer's own chips — closes it as
 * Escape does, and still reaches what it landed on. A press inside the column
 * (the input, the tray, the chip row) is not an outside press: the draft is
 * still being written there.
 */
function SlashMenu(props: {
  menu: ReturnType<typeof useSlashMenu>;
  agentName: () => string;
  onChoose: (row: SlashRow) => void;
  anchor?: ViewRef;
  width: number;
}) {
  const mounted = signal(false);
  const opacity = createAnimatedValue(0);
  const translateY = createAnimatedValue(6);
  const scale = createAnimatedValue(0.97);
  // What the menu holds, kept while it fades out: its rows, or the line that says nothing matches.
  const shown = keepLast(
    () => {
      const list = props.menu.rows();
      if (list.length > 0) return { rows: list, unmatched: false };
      return props.menu.unmatched() ? { rows: [] as SlashRow[], unmatched: true } : undefined;
    },
    { rows: [] as SlashRow[], unmatched: false },
  );
  const rowViews = new Map<string, ViewRef>();
  let list: ScrollRef | undefined;
  let exitTimer: ReturnType<typeof setTimeout> | undefined;

  // The marked row stays in view: the arrow keys take the list with them.
  effect(() => {
    props.menu.keyed();
    const row = untracked(props.menu.current);
    if (row) rowViews.get(row.key)?.reveal({ vertical: "nearest", animated: false });
  });
  // A list that changes while it shows marks its first row again: back to the top with it.
  let showing = false;
  effect(() => {
    const now = props.menu.rows().length > 0;
    if (now && showing) list?.scrollTo({ y: 0, animated: false });
    showing = now;
  });

  effect(() => {
    const open = props.menu.open();
    const reduced = reduceMotion();
    untracked(() => {
      clearTimeout(exitTimer);
      void opacity.stop();
      void translateY.stop();
      void scale.stop();
      if (open) {
        mounted.set(true);
        if (reduced) {
          opacity.set(1);
          translateY.set(0);
          scale.set(1);
        } else {
          opacity.set(0);
          translateY.set(6);
          scale.set(0.97);
          void opacity.timing(1, { duration: 160, easing: EASING.entrance });
          void translateY.spring(0, SPRING.snappy);
          void scale.spring(1, SPRING.snappy);
        }
      } else if (mounted()) {
        if (reduced) {
          opacity.set(0);
          mounted.set(false);
        } else {
          void opacity.timing(0, { duration: 130, easing: EASING.exit });
          void translateY.timing(4, { duration: 130, easing: EASING.exit });
          void scale.timing(0.98, { duration: 130, easing: EASING.exit });
          exitTimer = setTimeout(() => mounted.set(false), 135);
        }
      }
    });
  });

  cleanup(() => {
    clearTimeout(exitTimer);
    void opacity.stop();
    void translateY.stop();
    void scale.stop();
  });

  return (
    <If when={mounted()}>
      <If when={props.anchor}>
        {(anchor) => (
      <Overlay
        anchor={anchor()}
        placement="top"
        align="start"
        offset={8}
        margin={12}
        onPressOutside={props.menu.open() ? () => props.menu.dismiss() : undefined}
        onCancel={props.menu.open() ? () => props.menu.dismiss() : undefined}
      >
      <View
        class={`overflow-hidden ${POPUP}${props.menu.open() ? "" : " pointer-events-none"}`}
        style={{ ...glassDuringResize(GLASS_REGULAR), width: props.width, opacity, transform: [{ translateY }, { scale }] }}
        role="menu"
        accessibilityLabel={tr("Commands", "命令")}
      >
        <Scroll ref={list} class={!platform.desktop && keyboardFrame().height > 0 ? "max-h-48" : "max-h-69"} contentClass="p-1" keyboardShouldPersistTaps="handled">
          <If when={shown()?.unmatched === true}>
            <View class={`${uiHeight(32)} flex-row items-center px-2`}>
              <Text class={`min-w-0 flex-1 truncate ${uiType("sm")} text-muted-foreground`}>
                {tf("No command by that name. Enter sends it to {agentName} as written.", "没有这个命令，回车将原样发给 {agentName}。", {"agentName": props.agentName()})}
              </Text>
            </View>
          </If>
          <Each of={shown()?.rows ?? []} key={(row) => row.key}>
            {(row, index) => (
              <View
                ref={(view: ViewRef) => rowViews.set(row().key, view)}
                role="menuitem"
                focusable={false}
                onPress={() => {
                  hapticLight();
                  props.onChoose(row());
                }}
                onMouseMove={() => {
                  if (props.menu.selected() !== index()) props.menu.selected.set(index());
                }}
                class={`${
                  isTouchLayout()
                    ? "min-h-12 flex-col justify-center gap-0.5 rounded-xl px-3 py-2"
                    : `${uiHeight(32)} flex-row items-center gap-2 rounded-md px-2`
                } corner-squircle ${PRESS} active:bg-accent`}
                classList={{ "bg-accent": index() === props.menu.selected() }}
              >
                <If
                  when={isTouchLayout()}
                  else={
                    <>
                      <Text class={`shrink-0 font-mono ${uiType("sm")} text-foreground`}>{row().title}</Text>
                      <If when={Boolean(row().hint)}>
                        <Text class={`shrink-0 font-mono ${uiType("sm")} text-subtle`}>{row().hint ?? ""}</Text>
                      </If>
                      <Text class={`min-w-0 flex-1 truncate ${uiType("sm")} text-muted-foreground`}>{row().description ?? ""}</Text>
                      <Text class={`shrink-0 ${uiType("xs")} text-subtle`}>{row().tag ?? ""}</Text>
                    </>
                  }
                >
                  <View class="min-w-0 flex-row items-center gap-2">
                    <Text class="shrink-0 font-mono text-base font-medium text-foreground">{row().title}</Text>
                    <If when={Boolean(row().hint)}>
                      <Text class="min-w-0 shrink truncate font-mono text-sm text-subtle">{row().hint ?? ""}</Text>
                    </If>
                    <View class="flex-1" />
                    <If when={Boolean(row().tag)}>
                      <Text class="shrink-0 text-xs text-subtle">{row().tag ?? ""}</Text>
                    </If>
                  </View>
                  <If when={Boolean(row().description)}>
                    <Text class="truncate text-sm text-muted-foreground">{row().description ?? ""}</Text>
                  </If>
                </If>
              </View>
            )}
          </Each>
        </Scroll>
      </View>
      </Overlay>
        )}
      </If>
    </If>
  );
}

interface DocMentionRow {
  path: string;
  title: string;
  open: boolean;
}

/**
 * `@` document mention state in the composer: pulls an open or saved Markdown
 * document straight into the active session's attachment tray without leaving
 * the conversation. Closes automatically when nothing matches so typing
 * decorators or scoped package names (`@scope/pkg`) never traps Enter or Tab.
 */
function useDocMention(
  s: ComposerStore,
  caretPos: () => number,
  slashOpen: () => boolean,
  onPick: (row: DocMentionRow, mention: DocMentionInput) => void,
) {
  const selected = signal(0);
  const keyed = signal(0, { equals: false });
  const dismissedStart = signal<number | undefined>(undefined);
  const input = computed(() => (!s.disableDocMention && s.isFocused() && !slashOpen() ? readDocMention(s.draft(), caretPos()) : undefined));
  const rows = computed<DocMentionRow[]>(() => {
    const asked = input();
    if (!asked || asked.start === dismissedStart()) return [];
    return matchDocMentions(mentionableDocs(), asked.query);
  });
  const open = () => rows().length > 0;
  const current = () => rows()[Math.min(selected(), rows().length - 1)] as DocMentionRow | undefined;

  effect(() => {
    rows();
    selected.set(0);
  });
  effect(() => {
    if (input()?.start !== dismissedStart()) dismissedStart.set(undefined);
  });
  effect(() => {
    if (!open()) return;
    cleanup(keymap.bind("escape", () => dismissedStart.set(untracked(input)?.start), { when: "always" }));
    const move = (by: number) => {
      selected.update((at) => (Math.min(at, rows().length - 1) + by + rows().length) % rows().length);
      keyed.set(0);
    };
    cleanup(keymap.bind({ up: () => move(-1), down: () => move(1) }, { when: "always", repeat: true }));
    cleanup(
      keymap.bind(
        "tab",
        () => {
          const row = current();
          const mention = untracked(input);
          if (row && mention) onPick(row, mention);
        },
        { when: "always" },
      ),
    );
  });
  const dismiss = () => {
    const start = untracked(input)?.start;
    if (start !== undefined) dismissedStart.set(start);
  };
  return { input, rows, selected, keyed, open, current, dismiss };
}

/** The `@` document mention popup anchored above the composer column, matching `SlashMenu`. */
function DocMentionMenu(props: {
  menu: ReturnType<typeof useDocMention>;
  onChoose: (row: DocMentionRow) => void;
  anchor?: ViewRef;
  width: number;
}) {
  const mounted = signal(false);
  const opacity = createAnimatedValue(0);
  const translateY = createAnimatedValue(6);
  const scale = createAnimatedValue(0.97);
  const shown = keepLast(() => {
    const list = props.menu.rows();
    return list.length > 0 ? list : undefined;
  }, [] as DocMentionRow[]);
  const rowViews = new Map<string, ViewRef>();
  let list: ScrollRef | undefined;
  let exitTimer: ReturnType<typeof setTimeout> | undefined;

  effect(() => {
    props.menu.keyed();
    const row = untracked(props.menu.current);
    if (row) rowViews.get(row.path)?.reveal({ vertical: "nearest", animated: false });
  });
  let showing = false;
  effect(() => {
    const now = props.menu.rows().length > 0;
    if (now && showing) list?.scrollTo({ y: 0, animated: false });
    showing = now;
  });

  effect(() => {
    const open = props.menu.open();
    const reduced = reduceMotion();
    untracked(() => {
      clearTimeout(exitTimer);
      void opacity.stop();
      void translateY.stop();
      void scale.stop();
      if (open) {
        mounted.set(true);
        if (reduced) {
          opacity.set(1);
          translateY.set(0);
          scale.set(1);
        } else {
          opacity.set(0);
          translateY.set(6);
          scale.set(0.97);
          void opacity.timing(1, { duration: 160, easing: EASING.entrance });
          void translateY.spring(0, SPRING.snappy);
          void scale.spring(1, SPRING.snappy);
        }
      } else if (mounted()) {
        if (reduced) {
          opacity.set(0);
          mounted.set(false);
        } else {
          void opacity.timing(0, { duration: 130, easing: EASING.exit });
          void translateY.timing(4, { duration: 130, easing: EASING.exit });
          void scale.timing(0.98, { duration: 130, easing: EASING.exit });
          exitTimer = setTimeout(() => mounted.set(false), 135);
        }
      }
    });
  });

  cleanup(() => {
    clearTimeout(exitTimer);
    void opacity.stop();
    void translateY.stop();
    void scale.stop();
  });

  return (
    <If when={mounted()}>
      <If when={props.anchor}>
        {(anchor) => (
          <Overlay
            anchor={anchor()}
            placement="top"
            align="start"
            offset={8}
            margin={12}
            onPressOutside={props.menu.open() ? () => props.menu.dismiss() : undefined}
            onCancel={props.menu.open() ? () => props.menu.dismiss() : undefined}
          >
            <View
              testID="composer-doc-menu"
              class={`overflow-hidden ${POPUP}${props.menu.open() ? "" : " pointer-events-none"}`}
              style={{ ...glassDuringResize(GLASS_REGULAR), width: props.width, opacity, transform: [{ translateY }, { scale }] }}
              role="menu"
              accessibilityLabel={tr("Documents", "文档")}
            >
              <Scroll ref={list} class="max-h-60" contentClass="p-1">
                <Each of={shown() ?? []} key={(row) => row.path}>
                  {(row, index) => (
                    <View
                      ref={(view: ViewRef) => rowViews.set(row().path, view)}
                      role="menuitem"
                      focusable={false}
                      onPress={() => props.onChoose(row())}
                      onMouseMove={() => {
                        if (props.menu.selected() !== index()) props.menu.selected.set(index());
                      }}
                      class={`${uiHeight(32)} flex-row items-center gap-2 rounded-md corner-squircle px-2 ${PRESS}`}
                      classList={{ "bg-accent": index() === props.menu.selected() }}
                    >
                      <Icon name="file" size={14} tone="muted-foreground" class="shrink-0" />
                      <Text class={`min-w-0 flex-1 truncate ${uiType("sm")} font-medium text-foreground`}>{row().title}</Text>
                      <If when={row().open}>
                        <Text class={`shrink-0 ${uiType("xs")} text-subtle`}>{tr("Open", "已打开")}</Text>
                      </If>
                    </View>
                  )}
                </Each>
              </Scroll>
            </View>
          </Overlay>
        )}
      </If>
    </If>
  );
}

/** Quiet toolbar button for mouse users to attach an existing document to this session. */
/**
 * A document riding on the message: a card naming it, and whether all of it
 * goes or a passage. A press goes back to the document — the words are still
 * written there, not here.
 */
function DocCard(props: { doc: DocRef; onRemove: (path: string) => void }) {
  const title = () => docAt(props.doc.path)?.title() ?? props.doc.title;
  return (
    <View testID="composer-doc" class={`group relative ${uiHeight(56)} w-52 shrink-0`} style={enter("zoomIn")}>
      <BaseButton
        onPress={() => openDocTab(props.doc.path, { newTab: true })}
        accessibilityLabel={title()}
        class={`size-full flex-row items-center gap-2.5 rounded-lg corner-squircle border-[0.5px] border-hairline-hover bg-background/70 pl-2 pr-3 ${PRESS} ${PRESS_SCALE} ${FOCUS_RING} hover:border-hairline-focus hover:bg-accent`}
      >
        <View class={`size-9 shrink-0 items-center justify-center rounded-md corner-squircle ${props.doc.excerpt ? "bg-brand-soft" : "bg-muted"}`}>
          <Icon name="file" size={16} tone={props.doc.excerpt ? "brand-text" : "muted-foreground"} />
        </View>
        <View class="min-w-0 flex-1">
          <Text class={`truncate ${uiType("sm")} font-medium text-foreground`}>{title()}</Text>
          <Text class={`truncate ${uiType("xs")} text-subtle`}>{props.doc.excerpt ? tr("Selection", "选中的内容") : tr("Document", "文档")}</Text>
        </View>
      </BaseButton>
      <BaseButton
        onPress={() => props.onRemove(props.doc.path)}
        accessibilityLabel={tr("Remove document", "移除文档")}
        hitSlop={platform.desktop ? undefined : 6}
        class={`absolute right-1 top-1 ${platform.desktop ? `size-5 ${HOVER_REVEAL}` : "size-6 opacity-95"} items-center justify-center rounded-full border-[0.5px] border-hairline-hover bg-popover shadow-sm ${PRESS} ${FOCUS_RING} hover:bg-secondary active:scale-90`}
      >
        <Icon name="x" size={12} tone="foreground" />
      </BaseButton>
    </View>
  );
}

function fileCardIcon(kind: FileAttachment["kind"]): IconName {
  if (kind === "video") return "video";
  if (kind === "audio") return "audio";
  if (kind === "image") return "image";
  if (kind === "archive") return "archive";
  return "file";
}

function pastedImageItem(image: Attachment, index: number) {
  return {
    id: `paste:${index}:${image.name}`,
    kind: "image" as const,
    title: image.name,
    mimeType: image.mimeType,
    data: image.data,
  };
}

function composerImageGallery(store: ComposerStore) {
  const fromFiles = store
    .files()
    .filter((f) => f.kind === "image")
    .map((f) => ({
      id: `att:${f.path}`,
      kind: "image" as const,
      title: f.name,
      path: f.path,
      src: f.path,
      mimeType: f.mimeType,
      size: f.size,
    }));
  const fromPasted = store.attachments().map((img, idx) => pastedImageItem(img, idx));
  return [...fromFiles, ...fromPasted];
}

function FileCard(props: { file: FileAttachment; onRemove: (path: string) => void; gallery: () => ReturnType<typeof composerImageGallery> }) {
  const meta = () => [extensionLabel(props.file.path, props.file.mimeType), formatBytes(props.file.size)].filter(Boolean).join(" · ");
  const preview = () => {
    if (props.file.kind === "image" || props.file.kind === "video") {
      openMediaZoom(
        {
          id: `att:${props.file.path}`,
          kind: props.file.kind,
          title: props.file.name,
          path: props.file.path,
          src: props.file.path,
          mimeType: props.file.mimeType,
          size: props.file.size,
        },
        props.file.kind === "image" ? { gallery: props.gallery() } : undefined,
      );
    } else {
      void openLocalFile(props.file.path);
    }
  };
  return (
    <View testID="composer-file" class={`group relative ${uiHeight(56)} w-52 shrink-0`} style={enter("zoomIn")}>
      <BaseButton
        onPress={preview}
        accessibilityLabel={props.file.name}
        tooltip={tip(tildePath(props.file.path, backend().home()), undefined, "top")}
        class={`size-full flex-row items-center gap-2.5 rounded-lg corner-squircle border-[0.5px] border-hairline-hover bg-background/70 pl-2 pr-3 ${PRESS} ${PRESS_SCALE} ${FOCUS_RING} hover:border-hairline-focus hover:bg-accent`}
      >
        <View class="size-9 shrink-0 items-center justify-center rounded-md corner-squircle bg-muted">
          <Icon name={fileCardIcon(props.file.kind)} size={16} tone="muted-foreground" />
        </View>
        <View class="min-w-0 flex-1">
          <Text class={`truncate ${uiType("sm")} font-medium text-foreground`}>{props.file.name}</Text>
          <Text class={`truncate ${uiType("xs")} text-subtle`}>{meta()}</Text>
        </View>
      </BaseButton>
      <BaseButton
        onPress={() => props.onRemove(props.file.path)}
        accessibilityLabel={tr("Remove file", "移除文件")}
        class={`absolute right-1 top-1 size-5 items-center justify-center rounded-full border-[0.5px] border-hairline-hover bg-popover shadow-sm ${PRESS} ${FOCUS_RING} hover:bg-secondary ${HOVER_REVEAL}`}
      >
        <Icon name="x" size={12} tone="foreground" />
      </BaseButton>
    </View>
  );
}

/**
 * What rides on the message waits in a tray that rises from behind the
 * composer's top edge: a little narrower than the composer, its lower edge
 * tucked under it, so adding to it never changes the input's own size.
 * Documents come first, then attached files, then pasted images — each one's
 * remove button shows on hover or focus.
 */
function AttachmentTray(props: { store: ComposerStore }) {
  const s = props.store;
  const desktop = platform.desktop && !usesMobileComposerRow();
  const held = () => s.attachments().length > 0 || s.docs().length > 0 || s.files().length > 0;
  const shown = keepLast(() => (held() ? { docs: s.docs(), files: s.files(), images: s.attachments() } : undefined), {
    docs: s.docs(),
    files: s.files(),
    images: s.attachments(),
  });
  return (
    <Reveal open={held()} offset={6}>
      <View
        testID="composer-attachment-tray"
        class={
          desktop
            ? `relative mb-2 overflow-hidden rounded-[18px] ${GLASS_ISLAND_SURFACE}`
            : `relative mx-4 -mb-2 overflow-hidden rounded-t-2xl corner-squircle ${COMPOSER_TRAY_SURFACE} pb-2`
        }
        style={desktop ? composerSurfaceGlass(true) : glassDuringResize(GLASS_REGULAR)}
        accessibilityLabel={tr("Attachments", "附件")}
      >
        <Scroll horizontal contentClass="flex-row gap-2 p-2" onTouchStartCapture={markHorizontalScrollTouch}>
          <Each of={shown()?.docs ?? []} key={(doc) => doc.path}>
            {(doc) => <DocCard doc={doc()} onRemove={s.detachDoc} />}
          </Each>
          <Each of={shown()?.files ?? []} key={(file) => file.path}>
            {(file) => <FileCard file={file()} onRemove={s.removeFileAttachment} gallery={() => composerImageGallery(s)} />}
          </Each>
          <Each of={shown()?.images ?? []} key="index">
            {(image, index) => (
              <View class="group relative size-14 shrink-0 overflow-hidden rounded-lg corner-squircle bg-muted" style={enter("zoomIn")}>
                <BaseButton
                  testID="composer-image"
                  onPress={() => openMediaZoom(pastedImageItem(image(), index()), { gallery: composerImageGallery(s) })}
                  accessibilityLabel={image().name}
                  class={`size-full rounded-lg corner-squircle ${PRESS} ${PRESS_SCALE} ${FOCUS_RING}`}
                >
                  <Image
                    src={imageContentSrc(image())}
                    class="size-full"
                    style={{ objectFit: "cover" }}
                    accessibilityElementsHidden
                  />
                </BaseButton>
                {/* The edge is drawn over the pixels, so a white screenshot still has one. */}
                <View class="pointer-events-none absolute inset-0 rounded-lg corner-squircle border-[0.5px] border-hairline-hover" />
                <BaseButton
                  onPress={() => s.removeAttachment(index())}
                  accessibilityLabel={tr("Remove image", "移除图片")}
                  hitSlop={isTouchLayout() ? 6 : undefined}
                  class={`absolute right-1 top-1 ${isTouchLayout() ? "size-6" : "size-5"} items-center justify-center rounded-full border-[0.5px] border-hairline-hover bg-popover shadow-sm ${PRESS} ${FOCUS_RING} hover:bg-secondary ${isTouchLayout() ? "" : HOVER_REVEAL}`}
                >
                  <Icon name="x" size={12} tone="foreground" />
                </BaseButton>
              </View>
            )}
          </Each>
        </Scroll>
      </View>
    </Reveal>
  );
}

/** Lines an extension shows beside the editor (`setWidget`), and its statuses (`setStatus`). */
function ExtensionLines(props: { store: ComposerStore; below: boolean }) {
  const lines = computed(() =>
    Object.values(props.store.extensionWidgets?.() ?? {})
      .filter((widget) => widget.below === props.below)
      .flatMap((widget) => widget.lines),
  );
  const shown = keepLast(() => {
    const list = lines();
    return list.length > 0 ? list : undefined;
  }, [] as string[]);
  return (
    <Reveal open={lines().length > 0}>
      <View class="px-3 py-1">
        <Each of={shown() ?? []} key="index">
          {(line) => <Text class={`font-mono ${uiType("xs")} text-muted-foreground`}>{line()}</Text>}
        </Each>
      </View>
    </Reveal>
  );
}

function contextUsageInfo(store: ComposerStore) {
  const info = store.contextUsage?.() ?? { stats: undefined, hasRows: false };
  const stats = info.stats;
  const context = stats?.contextUsage;
  const percent = context?.percent ?? null;
  const hasData = Boolean(context && info.hasRows && (percent === null ? (context.tokens ?? 0) > 0 : percent > 0));
  const ringVisible = Boolean(context && info.hasRows && (percent === null ? (context.tokens ?? 0) > 0 : percent >= 50));
  let detail = tr("Context", "上下文");
  if (stats && context) {
    const used = context.tokens === null ? "—" : compactNumber(context.tokens);
    const tokens =
      context.contextWindow === null
        ? tf("{used} tokens in context", "上下文已用 {used} tokens", { used })
        : tf("{used} of {contextWindow} tokens in context", "上下文已用 {used} / {contextWindow} tokens", {
            used,
            contextWindow: compactNumber(context.contextWindow),
          });
    // An engine that names no cost gets none: the tokens it did report, instead.
    if (stats.costReported === false) {
      const spent = compactNumber(stats.tokens.total);
      detail = `${tokens} · ${tf("{spent} tokens this session", "本会话 {spent} tokens", { spent })}`;
    } else {
      detail = `${tokens} · ${tf("{cost} this session", "本会话 {cost}", { cost: money(stats.cost) })}`;
    }
  }
  return { percent, hasData, ringVisible, detail };
}

function ContextRingCanvas(props: { percent: () => number | null }) {
  return (
    <Canvas
      style={{ width: 14, height: 14 }}
      draw={(cx, { width }) => {
        const middle = width / 2;
        const share = Math.min(1, (props.percent() ?? 0) / 100);
        cx.lineWidth = 2;
        cx.lineCap = "round";
        cx.strokeStyle = token("input");
        cx.beginPath();
        cx.arc(middle, middle, middle - 1.5, 0, Math.PI * 2);
        cx.stroke();
        if (share > 0) {
          cx.strokeStyle = token(share > 0.85 ? "warning" : "muted-foreground");
          cx.beginPath();
          cx.arc(middle, middle, middle - 1.5, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * share);
          cx.stroke();
        }
      }}
    />
  );
}

/** How full the model's context window is: a ring and a percentage. An engine
 * that reports no window still gets its used count in the tooltip, with the
 * ring left unfilled rather than a made-up share. */
function ContextMeter(props: { store: ComposerStore }) {
  const usage = () => contextUsageInfo(props.store);
  return (
    <Presence show={usage().ringVisible} scaleFrom={0.85}>
      <View
        testID="composer-context"
        class="h-6 flex-row items-center gap-1.5 rounded-md corner-squircle px-1.5"
        tooltip={tip(usage().detail, undefined, "top")}
        accessibilityLabel={usage().detail}
      >
        <ContextRingCanvas percent={() => usage().percent} />
      </View>
    </Presence>
  );
}

/**
 * Capsule-trailing engine/model/thinking trigger opening the unified left-rail
 * `PersonaRunPanel`. Wide & idle (`≥ 520px`, empty draft) displays `[icon] shortModel`
 * (capped at 120px); the first character typed or narrower columns immediately collapse
 * to a compact 24×24 icon circle so line wrapping never oscillates.
 */
function ComposerEngineTrigger(props: {
  adapter: PersonaEngineAdapter;
  open: () => boolean;
  onOpenChange: (open: boolean) => void;
  showLabel: () => boolean;
  holdPresentation?: () => boolean;
  onClose: () => void;
  triggerTestID: string;
  panelTestIDPrefix: string;
}) {
  let heldAgentId = untracked(props.adapter.activeAgentId);
  let heldShortModel = "";
  let heldSummary = "";
  const displayedAgentId = () => {
    if (props.holdPresentation?.()) return heldAgentId;
    return (heldAgentId = props.adapter.activeAgentId());
  };
  const agentName = () => availableAgents().find((a) => a.id === displayedAgentId())?.name ?? displayedAgentId();
  const shortModel = () => {
    if (props.holdPresentation?.() && heldShortModel) return heldShortModel;
    const model = props.adapter.currentModel?.();
    if (!model && heldShortModel && sidecarPhase().name === "starting") return heldShortModel;
    const raw = model && model.provider !== "unknown" ? model.name || model.id : tr("No model", "无模型");
    return (heldShortModel = compactModelLabel(raw, agentName()));
  };
  const fullSummary = () => {
    if (props.holdPresentation?.() && heldSummary) return heldSummary;
    const summary = personaAdapterRunSummary(props.adapter);
    if (summary) heldSummary = summary;
    return summary || agentName();
  };

  return (
    <Popover
      open={props.open()}
      onOpenChange={(e) => props.onOpenChange(e.open)}
      placement="top"
      align="end"
      offset={8}
      margin={12}
      closeOnEscape
      closeOnPressOutside
      popupClass={`overflow-hidden ${POPUP}`}
      popupStyle={popupStyle("top", "end")}
      popupStartingStyle={popupHiddenStyle("top", "end")}
      popupEndingStyle={popupLeavingStyle("top", "end")}
      trigger={
        <BaseButton
          testID={props.triggerTestID}
          accessibilityLabel={fullSummary()}
          tooltip={props.open() ? undefined : tip(fullSummary(), undefined, "top")}
          class={`shrink-0 flex-row items-center justify-center rounded-full ${PRESS} ${PRESS_SCALE} ${FOCUS_RING} ${
            props.showLabel() ? "h-6 gap-1.5 px-2" : "size-6"
          } ${props.open() ? "bg-accent" : "hover:bg-accent active:bg-accent"}`}
        >
          <AgentLogo id={displayedAgentId()} size={14} />
          <If when={props.showLabel()}>
            <Text
              testID={`${props.triggerTestID}-label`}
              class={`max-w-[120px] truncate ${uiType("xs")} font-medium text-muted-foreground`}
            >
              {shortModel()}
            </Text>
          </If>
        </BaseButton>
      }
    >
      <PersonaRunPanel
        testIDPrefix={props.panelTestIDPrefix}
        adapter={props.adapter}
        active={props.open}
        onClose={props.onClose}
      />
    </Popover>
  );
}

/** Where the user writes to the active agent: shared across the primary chat and every split pane. */
/** `edgePadding`: the pane's stage margin — 24pt (`px-6`), or a split pane's 20 (`px-5`) — so the composer's edges are the transcript's. */
export function Composer(props?: {
  store?: ComposerStore;
  personaName?: () => string | undefined;
  working?: () => boolean;
  holdPresentation?: () => boolean;
  edgePadding?: "px-6" | "px-5";
  onAttachImage?: () => void;
  onAttachFile?: () => void;
  onVoice?: () => void;
  voiceActive?: () => boolean;
}) {
  const s = props?.store ?? primaryComposerStore;
  const isPrimary = s === primaryComposerStore;
  const throwSurface = s.throwSurface ?? primarySmsThrowSurface;
  const personaName = () => (props?.personaName ? props.personaName() : s.personaName?.());
  let heldAgentName = untracked(s.agentName);
  const displayedAgentName = () => {
    if (props?.holdPresentation?.()) return heldAgentName;
    return (heldAgentName = s.agentName());
  };
  const mobileRow = usesMobileComposerRow();
  /** Personal-agent (Super Agent / group) session flag: governs SMS throw, stage measure and always-steer semantics. */
  const isPersonaBar = () => Boolean(personaName());
  /** All desktop sessions — Super Agent, coding, group chat, split panes, welcome Hero — share one unified three-island bar. */
  const desktopUnified = () => platform.desktop && !mobileRow;
  /** True whenever the composer uses the single-row capsule bar (all desktop sessions, plus non-desktop persona bars). */
  const messageBar = () => desktopUnified() || isPersonaBar();
  const composerInputLineHeight = () => inputLineHeight(desktopUnified());
  const composerInputType = () => (desktopUnified() ? `${readingType()} ${bubbleLeading()}` : readingType());
  let input: InputRef | undefined;
  let selection = { start: 0, end: 0 };
  const caretPos = signal(0);
  const selectionCollapsed = signal(true);
  const inputFocused = signal(Boolean((s.autoFocus ?? true) && s.isActive() && s.isFocused() && !s.failed()));
  const caretBounds = signal<Bounds | undefined>(undefined);
  let trackedDraft = untracked(s.draft);
  const height = signal(composerInputLineHeight());
  const inputWidth = signal(0);
  /** An input method's marked text shows in the field while `draft` is still empty; the hint stays away for it. */
  const composing = signal(false);
  const attachMenuOpen = signal(false);
  const engineOpen = signal(false);
  /** Confirming a menu row fills it into the draft with the caret at the end so arguments or a second Enter can follow. */
  const completeSlash = (row: SlashRow) => {
    const next = row.completion;
    composing.set(false);
    trackedDraft = next;
    selection = { start: next.length, end: next.length };
    selectionCollapsed.set(true);
    caretPos.set(next.length);
    s.setDraft(next);
    input?.setSelection(next.length, next.length);
    s.requestFocus();
  };
  const slash = useSlashMenu(s, completeSlash);
  const applyDocMention = (row: DocMentionRow, mention: DocMentionInput) => {
    const next = removeDocMention(s.draft(), mention);
    trackedDraft = next.text;
    selection = { start: next.caret, end: next.caret };
    selectionCollapsed.set(true);
    caretPos.set(next.caret);
    s.setDraft(next.text);
    input?.setSelection(next.caret, next.caret);
    void s.attachDocPath(row.path);
    s.requestFocus();
  };
  const docMention = useDocMention(s, caretPos, slash.open, applyDocMention);
  const dismissMenus = () => {
    slash.dismiss();
    docMention.dismiss();
    attachMenuOpen.set(false);
    engineOpen.set(false);
  };
  /** The composer's column, which the slash menu stands on and whose width it takes. */
  const column = signal<ViewRef | undefined>(undefined);
  const columnWidth = signal(0);
  const effectiveColumnWidth = () => (columnWidth() > 0 ? columnWidth() : compactLayout() ? 360 : 600);
  const isTyping = () => s.draft().length > 0 || composing();
  const showEngineLabel = () => effectiveColumnWidth() >= ENGINE_LABEL_MIN_WIDTH && !isTyping() && !isSmsThrowLaunching(throwSurface);
  const showContextMeter = () => effectiveColumnWidth() >= CONTEXT_METER_MIN_WIDTH;
  const engineAdapter = () => s.engineAdapter?.() ?? null;
  const ready = () => s.ready();
  const canSend = () => s.canSend();
  const working = () => (props?.working ? props.working() : s.working());
  const displayedRunning = () => (props?.holdPresentation?.() && props?.working ? working() : s.running());
  const hasText = computed(() => s.draft().trim().length > 0 || s.attachments().length > 0 || s.docs().length > 0 || s.files().length > 0);
  const showPlaceholder = computed(
    () => s.draft().length === 0 && !composing() && !isSmsThrowLaunching(throwSurface),
  );
  const statusLine = () => Object.values(s.extensionStatuses?.() ?? {}).join("  ·  ");
  const shownStatus = keepLast(() => statusLine() || undefined, "");
  const showStop = () => working() && (!hasText() || s.stopping?.() === true);
  const mobileEmbeddedAction = () => mobileRow && (showStop() || hasText());
  const inputRestHeight = () =>
    desktopUnified()
      ? Math.max(MESSAGE_BAR_ISLAND_HEIGHT, composerInputLineHeight() + 14)
      : Math.max(MIN_HEIGHT, Math.ceil((MIN_HEIGHT * readingSize()) / FONT_SIZES.reading.default));
  const messageBarRadius = () => (desktopUnified() ? MESSAGE_BAR_CAPSULE_RADIUS : Math.round(inputRestHeight() / 2 + 8));
  const messageBarActionInset = () => inputRestHeight() / 2 - 6;
  const inputVerticalPadding = () => (messageBar() ? Math.max(0, (inputRestHeight() - composerInputLineHeight()) / 2) : 0);
  const inputOptions = signal<ComposerOptionsPage | undefined>(undefined);
  const openInputOptions = (page: ComposerOptionsPage) => {
    dismissMenus();
    Keyboard.dismiss();
    inputOptions.set(page);
  };
  if (mobileRow) {
    let asked = false;
    effect(() => {
      modelPickerTick();
      if (asked) untracked(() => openInputOptions("model"));
      asked = true;
    });
  } else if (desktopUnified() && isPrimary) {
    let asked = false;
    effect(() => {
      modelPickerTick();
      if (asked) {
        untracked(() => {
          slash.dismiss();
          docMention.dismiss();
          attachMenuOpen.set(false);
          if (engineAdapter()) engineOpen.set(true);
        });
      }
      asked = true;
    });
  }
  const maxInputHeight = () => (platform.desktop ? MAX_HEIGHT
    : shortChatKeyboardViewport() ? (mobileRow ? 2 * Math.ceil(readingTypeLineHeight() * fontScale()) : inputRestHeight())
    : keyboardFrame().height > 0 ? 140 : 180);
  const mobileFieldMetrics = () => mobileComposerFieldMetrics(height(), composerInputLineHeight(), maxInputHeight());
  const inputFrameHeight = () => {
    if (mobileRow) return mobileFieldMetrics().inputHeight;
    const content = Math.ceil(height());
    // A phone keeps the measured text height exact and puts the capsule's breathing
    // room outside the native input, so host-reported content insets can never be
    // counted a second time inside the editor. Its lane still grows from the same
    // 32pt rest field by whole lines.
    if (messageBar() && !platform.desktop) {
      return Math.max(composerInputLineHeight(), Math.min(maxInputHeight() - 2 * inputVerticalPadding(), content));
    }
    return Math.max(inputRestHeight(), Math.min(maxInputHeight(), content + 2 * inputVerticalPadding()));
  };
  const inputLaneClass = () =>
    mobileRow
      ? `relative min-w-0 flex-1 justify-center overflow-hidden rounded-[22px] ${LIQUID_GLASS_SURFACE}`
      : messageBar()
      ? platform.desktop
        ? "relative min-w-0 flex-1"
        : "relative min-w-0 flex-1 flex-col justify-center"
      : "relative";
  const inputLaneStyle = () =>
    mobileRow
      ? {
          ...glassDuringResize(LIQUID_GLASS_STYLE),
          paddingTop: mobileFieldMetrics().paddingTop,
          paddingBottom: mobileFieldMetrics().paddingBottom,
        }
      : messageBar() && !platform.desktop ? { paddingTop: inputVerticalPadding(), paddingBottom: inputVerticalPadding() } : undefined;
  const placeholderClass = () => {
    if (mobileRow) return "bottom-0 left-3.5 top-0 justify-center";
    if (messageBar()) return "bottom-0 left-0.5 top-0 justify-center";
    if (compactLayout() && !platform.desktop) return "left-3.5 top-3";
    return "left-4 top-4";
  };
  const commandLike = () => {
    const trimmed = s.draft().trimStart();
    return trimmed.startsWith("/") || trimmed.startsWith("!");
  };
  const actionScale = createAnimatedValue(1);
  const actionOpacity = createAnimatedValue(1);
  let lastShowStop = untracked(showStop);

  effect(() => {
    if (desktopUnified()) return;
    const stopNow = showStop();
    if (stopNow === lastShowStop) return;
    lastShowStop = stopNow;
    untracked(() => {
      void actionScale.stop();
      void actionOpacity.stop();
      if (reduceMotion()) {
        actionScale.set(1);
        actionOpacity.set(1);
        return;
      }
      actionScale.set(0.84);
      actionOpacity.set(0.55);
      void actionScale.spring(1, SPRING.snappy);
      void actionOpacity.timing(1, { duration: 140, easing: EASING.entrance });
    });
  });
  cleanup(() => {
    void actionScale.stop();
    void actionOpacity.stop();
  });

  const layerActive = LayerActive();
  const showMessageCaret = computed(() => {
    const bounds = caretBounds();
    return (
      messageBar() &&
      platform.desktop &&
      inputFocused() &&
      lifecycle() === "active" &&
      appForeground() &&
      layerActive() &&
      s.isActive() &&
      s.isFocused() &&
      s.hasModel() &&
      !s.failed() &&
      selectionCollapsed() &&
      (s.draft().length === 0 || (bounds !== undefined && bounds.size.height > 0))
    );
  });
  const messageCaretRect = computed(() => {
    if (!showMessageCaret()) return undefined;
    const bounds = caretBounds();
    const caretHeight = Math.min(readingSize(), composerInputLineHeight());
    if (!bounds) {
      return {
        left: 2,
        top: inputVerticalPadding() + (composerInputLineHeight() - caretHeight) / 2,
        width: COMPOSER_CARET_WIDTH,
        height: caretHeight,
      };
    }
    const top = bounds.origin.y + (bounds.size.height - caretHeight) / 2;
    const clippedTop = Math.max(0, top);
    const clippedHeight = Math.min(inputFrameHeight(), top + caretHeight) - clippedTop;
    if (clippedHeight <= 0) return undefined;
    return {
      left: composerCaretLeft(bounds, inputWidth()),
      top: clippedTop,
      width: COMPOSER_CARET_WIDTH,
      height: clippedHeight,
    };
  });
  const hasVisibleMessageCaret = computed(() => messageCaretRect() !== undefined);
  const caretOpacity = createAnimatedValue(1);
  let caretBlinking = false;
  const stopCaretBlink = () => {
    void caretOpacity.stop();
    caretOpacity.set(1);
    if (caretBlinking) composerCaretProbe.activeKeyframes = Math.max(0, composerCaretProbe.activeKeyframes - 1);
    caretBlinking = false;
  };
  effect(() => {
    if (!hasVisibleMessageCaret() || reduceMotion()) {
      stopCaretBlink();
      return;
    }
    caretBounds();
    caretPos();
    s.draft();
    inputFocused();
    const isComposing = composing();
    // Every edit, caret move and IME change lands here: the caret restarts lit
    // and stays solid while marked text is being composed.
    stopCaretBlink();
    if (isComposing) return;
    // A caret blink is two discrete states on the compositor: a stepped loop
    // that asks for only two frames a second and wakes no JS timer while idle.
    caretBlinking = true;
    composerCaretProbe.keyframesStarted++;
    composerCaretProbe.activeKeyframes++;
    composerCaretProbe.blink = {
      duration: COMPOSER_CARET_BLINK.duration,
      steps: COMPOSER_CARET_BLINK.easing.steps,
      frameRate: COMPOSER_CARET_BLINK.frameRate,
      iterations: COMPOSER_CARET_BLINK.iterations,
    };
    void caretOpacity.keyframes([1, 0], COMPOSER_CARET_BLINK);
  });
  cleanup(stopCaretBlink);

  effect(() => {
    const draft = s.draft();
    if (draft !== trackedDraft) {
      const requested = s.consumePendingCaret?.();
      const nextCaret = requested === undefined ? draft.length : Math.max(0, Math.min(requested, draft.length));
      trackedDraft = draft;
      selection = { start: nextCaret, end: nextCaret };
      selectionCollapsed.set(true);
      caretPos.set(nextCaret);
      s.onCaretChange?.(nextCaret);
      if (requested !== undefined) input?.setSelection(nextCaret, nextCaret);
      if (!draft) {
        height.set(composerInputLineHeight());
        caretBounds.set(undefined);
      }
    }
  });

  /** When the user temporarily steps out of a question card to queue a chat message. */
  const composeDuringForm = signal<string | undefined>(undefined);
  const formDialog = () => {
    const dialog = s.pendingDialog();
    return dialog?.method === "form" && s.isActive() ? dialog : undefined;
  };
  const formInStream = () => Boolean(formDialog()) && (s.formInStream?.() ?? false);
  /** Coding sessions let `QuestionForm` take over the bottom dock in place until the user explicitly steps out to queue a draft. */
  const showFormTakeover = () => Boolean(formDialog()) && !formInStream() && composeDuringForm() !== formDialog()?.id;
  const showFormResume = () => Boolean(formDialog()) && !formInStream() && composeDuringForm() === formDialog()?.id;
  const shownFormResume = keepLast(() => (showFormResume() ? formDialog() : undefined));

  effect(() => {
    const id = formDialog()?.id;
    if (!id && untracked(composeDuringForm)) composeDuringForm.set(undefined);
  });

  const replyTarget = () => s.replyTarget?.();

  // Entering reply focus is a composer focus request; Escape is the quiet way back out.
  effect(() => {
    const target = replyTarget();
    if (!target || !s.isActive()) return;
    s.requestFocus();
    cleanup(keymap.bind("escape", () => s.clearReplyTarget?.(), { when: "always" }));
  });

  effect(() => {
    if (!isPrimary || underlyingView().name !== "chat") return;
    cleanup(registerPaneFocus("primary", focusComposer));
  });

  effect(() => {
    s.focusTick();
    // The keyboard is the composer's only while this surface is active & focused
    // and no question card currently owns the bottom dock.
    if (s.isActive() && s.isFocused() && !showFormTakeover()) input?.focus();
    else if (!s.isActive() || showFormTakeover()) input?.blur();
  });

  // Escape while temporarily drafting a queued message returns to the waiting question card.
  effect(() => {
    if (!showFormResume() || !s.isFocused()) return;
    cleanup(keymap.bind("escape", () => composeDuringForm.set(undefined), { when: "always" }));
  });

  const questionOpen = () => s.pendingDialog()?.method === "form";
  const wireMode = (): "steer" | "followUp" => (questionOpen() ? "followUp" : isPersonaBar() || sendMode() !== "queue" ? "steer" : "followUp");
  /** A send press: an explicit mode wins; otherwise the global Settings preference decides. */
  const fireSend = (mode?: "steer" | "followUp") => {
    if (isPersonaBar()) captureSmsComposerSendSnapshot(inputFrameHeight(), inputRestHeight(), throwSurface);
    void s.send(mode ?? wireMode());
  };
  const chooseDocMention = (row: DocMentionRow) => {
    const mention = docMention.input();
    if (mention) applyDocMention(row, mention);
    else void s.attachDocPath(row.path);
  };
  const submit = (mode?: "steer" | "followUp") => {
    if (untracked(composing)) return;
    const row = slash.current();
    if (row) return completeSlash(row);
    const mentioned = docMention.current();
    if (mentioned) return chooseDocMention(mentioned);
    fireSend(mode);
  };
  cleanup(
    keymap.bind(
      "mod+enter",
      () => {
        if (s.isActive() && s.isFocused()) submit(isPersonaBar() ? undefined : "followUp");
      },
      { when: "always" },
    ),
  );

  // Queue wording only makes sense while a run is in flight — an idle
  // composer always sends now, whatever the sendMode preference says.
  const sendLabel = () =>
    displayedRunning()
      ? wireMode() === "followUp"
        ? tr("Queue", "排队发送")
        : tr("Interrupt & send", "打断发送")
      : tr("Send", "发送");
  const sendTipText = () =>
    displayedRunning()
      ? wireMode() === "followUp"
        ? tr("Queue — sends after the run finishes", "排队发送 — 本轮结束后发送")
        : tr("Interrupt & send — sent at the run's next step", "打断发送 — 在本轮的下一步发送")
      : isPersonaBar()
        ? tr("Send", "发送")
        : tf("Send — {enter} queues a follow-up", "发送 — {enter} 排队追问", {"enter": keymap.label("mod+enter")});
  /** A keyboardless compact layout exposes the run-time choice as two explicit buttons. */
  const compactSendLabel = () => (displayedRunning() ? tr("Queue", "排队发送") : tr("Send", "发送"));
  const compactSteerLabel = () => tr("Interrupt at the next step", "在下一步打断并发送");

  const paste = ({ text, files = [], uris = [] }: PasteEvent) => {
    const pending = (async () => {
      const vision = s.visionSupported();
      let rejected = false;
      let oversized = false;
      let attached = 0;
      const references: string[] = [];
      /** Image files the paste named but whose bytes we could not use. */
      const unreadImages: string[] = [];
      let unusableImage = false;
      const attach = (name: string, declared: string, bytes: Uint8Array, path?: string) => {
        const mimeType = sniffImageType(bytes) ?? (IMAGE_TYPES.has(declared) ? (declared === "image/jpg" ? "image/jpeg" : declared) : undefined);
        if (!mimeType || !vision || bytes.length > MAX_IMAGE_BYTES) {
          if (mimeType) (!vision ? (rejected = true) : (oversized = true));
          else if (declared.startsWith("image/") || !!IMAGE_EXTENSIONS[name.split(".").pop()?.toLowerCase() ?? ""]) unusableImage = true;
          if (path) references.push(path);
          return;
        }
        s.addAttachment({ type: "image", data: Buffer.from(bytes).toString("base64"), mimeType, name });
        attached++;
      };
      for (const file of files) {
        try {
          attach(file.name || tr("Pasted image", "粘贴的图片"), file.type, new Uint8Array(await file.arrayBuffer()));
        } catch {} // A file that won't read shouldn't sink the rest of the paste.
      }
      const paths = uris.map(fileUriPath).filter((path): path is string => !!path);
      for (const path of paths) {
        const name = path.split("/").pop() ?? path;
        const ext = name.split(".").pop()?.toLowerCase() ?? "";
        const declared = IMAGE_EXTENSIONS[ext] ?? "";
        if (!declared && isRichPasteFile(path)) {
          const ok = await s.attachLocalPath(path);
          if (ok) {
            attached++;
            continue;
          }
        }
        try {
          const bytes = await readFile(path);
          const mimeType = sniffImageType(bytes) ?? (IMAGE_TYPES.has(declared) ? (declared === "image/jpg" ? "image/jpeg" : declared) : undefined);
          if (mimeType && (!vision || bytes.length > MAX_IMAGE_BYTES)) {
            if (await s.attachLocalPath(path)) {
              attached++;
              continue;
            }
          }
          attach(name, declared, bytes, path);
        } catch {
          // A folder, a file gone between copy and paste, or one we may not read.
          if (isRichPasteFile(path)) {
            const ok = await s.attachLocalPath(path);
            if (ok) {
              attached++;
              continue;
            }
          }
          (declared ? unreadImages : references).push(path);
        }
      }
      if (!attached && vision && (unusableImage || unreadImages.length)) {
        try {
          const image = await Clipboard.readImage();
          if (image) {
            const bytes = new Uint8Array(await (await fetch(image.url)).arrayBuffer());
            const name = unreadImages[0]?.split("/").pop() ?? tr("Pasted image", "粘贴的图片");
            attach(name, "", bytes);
          }
        } catch {} // Falls back to the path below.
      }
      if (!attached) references.push(...unreadImages);
      if (rejected) toast("warning", tr("This model does not take images.", "当前模型不支持图片输入。"));
      if (oversized) toast("warning", tr("Images over 20 MB can't be attached.", "超过 20 MB 的图片无法作为附件。"));
      // Copying a file makes the paste's text its own path or `file:` URL:
      // drop the text when it is only that echo, keep it verbatim otherwise.
      const echo = new Set([...uris, ...paths, ...paths.map((path) => path.split("/").pop() ?? "")]);
      const isFileEcho = !!text.trim() && text.split(/\s+/).every((word) => echo.has(word));
      const insertion = [...references, ...(isFileEcho || !text.trim() ? [] : [text])].join(" ");
      if (insertion) {
        const current = s.draft();
        const start = Math.max(0, Math.min(selection.start, current.length));
        const end = Math.max(start, Math.min(selection.end, current.length));
        const next = `${current.slice(0, start)}${insertion}${current.slice(end)}`;
        const caret = start + insertion.length;
        trackedDraft = next;
        selection = { start: caret, end: caret };
        selectionCollapsed.set(true);
        s.setDraft(next);
        input?.setSelection(caret, caret);
      }
    })();
    s.trackAttachmentRead?.(pending);
  };

  const placeholder = () => {
    const name = displayedAgentName();
    // While the agent starts (a session switch), the field keeps its usual words rather than passing through others.
    if (s.failed()) {
      if (s.notInstalled?.()) {
        return s.agentId?.() === "pi"
          ? tr("Pi CLI isn't installed", "Pi CLI 未安装")
          : tf("{name} isn't installed", "{name} 未安装", { name });
      }
      return tf("{name} is not running", "{name} 未运行", { name });
    }
    if (ready() && !s.hasModel()) return tr("Connect a model provider to start", "连接模型服务商以开始使用");
    // A document rides on the message: words are what to do with it, and none sends it as it is.
    if (s.docs().length) return tr("Say what to do with it, or just send", "说说要怎么处理，或直接发送");
    if (questionOpen()) return tr("Queue a follow-up…", "排队发送后续消息…");
    if (replyTarget()) return tr("Reply…", "回复…");
    if (s.placeholder) return s.placeholder();
    const persona = personaName();
    if (persona) return tf("Message {persona}…", "给 {persona} 发消息…", {"persona": persona});
    if (displayedRunning()) {
      return wireMode() === "followUp" ? tr("Queue a follow-up…", "排队发送后续消息…") : tf("Steer {name}…", "引导 {name}…", {"name": name});
    }
    return tf("Ask {name}…", "问问 {name}…", {"name": name});
  };

  effect(() => {
    noteSmsComposerInputMetrics(inputFrameHeight(), inputRestHeight(), throwSurface);
  });
  effect(() => {
    height();
    replyTarget();
    s.attachments().length;
    s.docs().length;
    s.files().length;
    untracked(() => notifyThrowComposerLayout(throwSurface));
  });
  cleanup(() => {
    registerThrowComposerInput(undefined, throwSurface);
  });

  const pickImageFile = async () => {
    if (props?.onAttachImage) {
      props.onAttachImage();
      return;
    }
    const pick = backend().pickFile;
    if (!pick) return;
    try {
      const picked = await pick(tr("Add photo", "添加照片"), ["png", "jpg", "jpeg", "webp", "gif"]);
      if (picked) await s.attachLocalPath(picked);
    } catch {}
  };

  const triggerDocMention = () => {
    const docs = mentionableDocs();
    if (docs.length === 0) {
      toast(
        "info",
        tf("No documents yet — press {keys} or create one in the sidebar.", "还没有文档，可按 {keys} 或在侧边栏新建。", {
          keys: keymap.label("mod+e"),
        }),
      );
      return;
    }
    const current = s.draft();
    const pos = Math.max(0, Math.min(selection.end, current.length));
    const before = current.slice(0, pos);
    const needSpace = before.length > 0 && !/\s$/.test(before);
    const inserted = needSpace ? " @" : "@";
    const next = `${before}${inserted}${current.slice(pos)}`;
    const nextCaret = before.length + inserted.length;
    trackedDraft = next;
    selection = { start: nextCaret, end: nextCaret };
    selectionCollapsed.set(true);
    caretPos.set(nextCaret);
    s.setDraft(next);
    input?.setSelection(nextCaret, nextCaret);
    s.requestFocus();
  };

  /**
   * Non-desktop fallback actions (tablet / Android when not using `MobileComposer`).
   * Desktop always uses the unified three-island bar (`renderDesktopTrailing`).
   */
  const fieldActions = (paperclip: boolean) => (
    <View class="shrink-0 flex-row items-center gap-1.5">
      <If when={ready()}>
        <ContextMeter store={s} />
      </If>
      <If when={paperclip}>
        <IconButton
          icon="paperclip"
          size="sm"
          tone="subtle"
          label={tr("Attach file", "添加文件")}
          tipPlacement="top"
          onPress={() => void s.pickFile()}
        />
      </If>
      {s.renderPermissionPicker ? s.renderPermissionPicker(dismissMenus) : <PermissionPicker testID="composer-permission" onOpen={dismissMenus} />}
      <View style={{ opacity: actionOpacity, transform: [{ scale: actionScale }] }}>
        <If
          when={showStop()}
          else={
            messageBar() ? (
              <BaseButton
                testID={s.sendTestID ?? "composer-send"}
                onPress={() => {
                  hapticLight();
                  submit();
                }}
                disabled={!canSend() || !hasText()}
                accessibilityLabel={sendLabel()}
                class={`size-7 shrink-0 items-center justify-center rounded-full ${PRESS} ${FOCUS_RING} active:scale-92 motion-reduce:active:scale-100 ${canSend() && hasText() ? "bg-primary shadow-sm hover:bg-primary/90" : "bg-muted shadow-none"}`}
              >
                <Icon name="arrowUp" tone={canSend() && hasText() ? "brand-foreground" : "subtle"} />
              </BaseButton>
            ) : (
              <View class="shrink-0 flex-row items-center gap-1.5">
                <If when={s.running() && hasText() && !questionOpen()}>
                  <BaseButton
                    testID="composer-steer"
                    hitSlop={4}
                    onPress={() => {
                      hapticLight();
                      submit("steer");
                    }}
                    disabled={!canSend() || !hasText()}
                    accessibilityLabel={compactSteerLabel()}
                    class={`size-10 shrink-0 items-center justify-center rounded-full ${PRESS} ${FOCUS_RING} active:scale-92 motion-reduce:active:scale-100 ${canSend() && hasText() ? "bg-accent shadow-sm hover:bg-accent/80" : "bg-muted shadow-none"}`}
                  >
                    <Icon name="steer" tone={canSend() && hasText() ? "foreground" : "subtle"} />
                  </BaseButton>
                </If>
                <BaseButton
                  testID={s.sendTestID ?? "composer-send"}
                  hitSlop={4}
                  onPress={() => {
                    hapticLight();
                    submit(s.running() ? "followUp" : undefined);
                  }}
                  disabled={!canSend() || !hasText()}
                  accessibilityLabel={compactSendLabel()}
                  class={`size-10 shrink-0 items-center justify-center rounded-full ${PRESS} ${FOCUS_RING} active:scale-92 motion-reduce:active:scale-100 ${canSend() && hasText() ? "bg-primary shadow-sm hover:bg-primary/90" : "bg-muted shadow-none"}`}
                >
                  <Icon name="arrowUp" tone={canSend() && hasText() ? "brand-foreground" : "subtle"} />
                </BaseButton>
              </View>
            )
          }
        >
          <BaseButton
            testID={s.stopTestID ?? "composer-stop"}
            hitSlop={compactLayout() ? 4 : undefined}
            onPress={() => {
              hapticLight();
              void s.stop();
            }}
            accessibilityLabel={s.stopping?.() ? tr("Force stop", "强制终止") : tr("Stop", "停止")}
            class={`${!messageBar() && compactLayout() ? "size-10" : "size-7"} shrink-0 items-center justify-center rounded-full transition-colors duration-150 ease-out-quint motion-reduce:transition-none ${
              s.stopping?.() ? "bg-destructive hover:bg-destructive/85" : "bg-foreground hover:bg-foreground/85"
            } ${PRESS} ${FOCUS_RING} active:scale-92 motion-reduce:active:scale-100`}
          >
            <View class={`size-[8.5px] rounded-[2px] ${s.stopping?.() ? "bg-destructive-foreground" : "bg-background"}`} />
          </BaseButton>
        </If>
      </View>
    </View>
  );

  /** Unified left circular `+` island opening a lightweight attachment & context menu. */
  const renderDesktopAttach = () => {
    const contextInfo = () => contextUsageInfo(s);
    return (
      <Popover
        open={attachMenuOpen()}
        onOpenChange={(e) => {
          if (e.open) {
            slash.dismiss();
            docMention.dismiss();
            engineOpen.set(false);
            s.onFocusPane?.();
          }
          attachMenuOpen.set(e.open);
        }}
        placement="top"
        align="start"
        offset={8}
        margin={12}
        closeOnEscape
        closeOnPressOutside
        popupClass={`w-52 p-1 ${POPUP}`}
        popupStyle={popupStyle("top", "start")}
        popupStartingStyle={popupHiddenStyle("top", "start")}
        popupEndingStyle={popupLeavingStyle("top", "start")}
        trigger={
          <BaseButton
            testID="composer-add"
            accessibilityLabel={tr("Attach file", "添加文件")}
            tooltip={attachMenuOpen() ? undefined : tip(tr("Attach file", "添加文件"), undefined, "top")}
            class={`size-9 shrink-0 items-center justify-center rounded-full ${GLASS_ISLAND_SURFACE} ${GLASS_ISLAND_INTERACTIVE} ${PRESS} ${FOCUS_RING} active:scale-92 motion-reduce:active:scale-100`}
            style={composerSurfaceGlass(true, "add")}
          >
            <Icon name="plus" size={16} tone="foreground" />
          </BaseButton>
        }
      >
        <BaseButton
          testID="attach-file"
          onPress={() => {
            attachMenuOpen.set(false);
            if (props?.onAttachFile) props.onAttachFile();
            else void s.pickFile();
          }}
          class={`${uiHeight(32)} flex-row items-center gap-2 rounded-md corner-squircle px-2 ${PRESS} hover:bg-accent focus-visible:bg-accent active:bg-accent`}
        >
          <Icon name="paperclip" size={14} tone="muted-foreground" />
          <Text class={`${uiType("sm")} text-foreground`}>{tr("Add file", "添加文件")}</Text>
        </BaseButton>
        <BaseButton
          testID="attach-image"
          onPress={() => {
            attachMenuOpen.set(false);
            void pickImageFile();
          }}
          class={`${uiHeight(32)} flex-row items-center gap-2 rounded-md corner-squircle px-2 ${PRESS} hover:bg-accent focus-visible:bg-accent active:bg-accent`}
        >
          <Icon name="image" size={14} tone="muted-foreground" />
          <Text class={`${uiType("sm")} text-foreground`}>{tr("Add photo", "添加照片")}</Text>
        </BaseButton>
        <If when={!s.disableDocMention}>
          <BaseButton
            testID="attach-doc"
            onPress={() => {
              attachMenuOpen.set(false);
              triggerDocMention();
            }}
            class={`${uiHeight(32)} flex-row items-center gap-2 rounded-md corner-squircle px-2 ${PRESS} hover:bg-accent focus-visible:bg-accent active:bg-accent`}
          >
            <Icon name="file" size={14} tone="muted-foreground" />
            <Text class={`${uiType("sm")} text-foreground`}>{tr("Attach a document", "引用文档")}</Text>
          </BaseButton>
        </If>
        <If when={Boolean(props?.onVoice)}>
          <BaseButton
            testID="voice-dictation"
            onPress={() => {
              attachMenuOpen.set(false);
              props?.onVoice?.();
            }}
            class={`${uiHeight(32)} flex-row items-center gap-2 rounded-md corner-squircle px-2 ${PRESS} hover:bg-accent focus-visible:bg-accent active:bg-accent`}
          >
            <Icon name="mic" size={14} tone={props?.voiceActive?.() ? "brand-text" : "muted-foreground"} />
            <Text class={`${uiType("sm")} text-foreground`}>
              {props?.voiceActive?.() ? tr("Stop voice input", "停止语音输入") : tr("Start voice input", "开始语音输入")}
            </Text>
          </BaseButton>
        </If>
        <If when={ready() && !showContextMeter() && contextInfo().hasData}>
          <View class="my-1 h-[0.5px] bg-border/80" />
          <View testID="composer-attach-context" class="flex-row items-center gap-2 px-2 py-1.5">
            <ContextRingCanvas percent={() => contextInfo().percent} />
            <Text class={`min-w-0 flex-1 ${uiType("xs")} text-subtle`}>{contextInfo().detail}</Text>
          </View>
        </If>
      </Popover>
    );
  };

  /**
   * Unified right circular action zone (4 explicit states):
   * 1. Idle + empty: disabled glass `↑`
   * 2. Idle + draft/attachments: brand-highlighted `↑`
   * 3. Working + empty: dark `⏹` (second click turns red for Force Stop)
   * 4. Working + draft/attachments: side-by-side `[⏹]` + 6px gap + `[↑]`
   */
  const renderDesktopTrailing = () => {
    const showStopCircle = () => working();
    const showSendCircle = () => !working() || hasText();
    const sendActive = () => canSend() && hasText() && !s.stopping?.();
    return (
      <View testID="composer-trailing-actions" class="shrink-0 flex-row items-center gap-[6px]">
        <If when={showStopCircle()}>
          <View style={enter("zoomIn")}>
            <BaseButton
              testID={s.stopTestID ?? "composer-stop"}
              onPress={() => {
                hapticLight();
                void s.stop();
              }}
              accessibilityLabel={s.stopping?.() ? tr("Force stop", "强制终止") : tr("Stop", "停止")}
              tooltip={s.stopping?.() ? tip(tr("Force stop", "再次点击强制终止"), "mod+.", "top", "end") : tip(tr("Stop", "停止"), "mod+.", "top", "end")}
              class={`size-9 shrink-0 items-center justify-center rounded-full shadow-glass transition-colors duration-150 ease-out-quint motion-reduce:transition-none dark:shadow-glass-dark ${
                s.stopping?.() ? "bg-destructive hover:bg-destructive/85" : "bg-foreground hover:bg-foreground/85"
              } ${PRESS} ${FOCUS_RING} active:scale-92 motion-reduce:active:scale-100`}
            >
              <View class={`size-[10px] rounded-[2.5px] ${s.stopping?.() ? "bg-destructive-foreground" : "bg-background"}`} />
            </BaseButton>
          </View>
        </If>
        <If when={showSendCircle()}>
          <View style={enter("zoomIn")}>
            <BaseButton
              testID={s.sendTestID ?? "composer-send"}
              onPress={() => {
                hapticLight();
                submit();
              }}
              disabled={!sendActive()}
              accessibilityLabel={sendLabel()}
              tooltip={sendActive() ? tip(sendTipText(), "enter", "top") : undefined}
              class={`size-9 shrink-0 items-center justify-center rounded-full ${PRESS} ${FOCUS_RING} active:scale-92 motion-reduce:active:scale-100 ${
                sendActive()
                  ? "bg-primary shadow-glass hover:bg-primary/90 dark:shadow-glass-dark"
                  : GLASS_ISLAND_SURFACE
              }`}
              style={sendActive() ? undefined : composerSurfaceGlass(true, "trailing")}
            >
              <Icon name="arrowUp" size={16} tone={sendActive() ? "brand-foreground" : "subtle"} />
            </BaseButton>
          </View>
        </If>
      </View>
    );
  };

  const renderInputLane = () => (
    <View
      testID={mobileRow ? "mobile-composer-field" : undefined}
      ios={mobileRow ? LIQUID_GLASS_IOS : undefined}
      android={mobileRow ? LIQUID_GLASS_ANDROID : undefined}
      class={inputLaneClass()}
      style={inputLaneStyle()}
    >
      <Input
        testID={s.inputTestID ?? "composer-input"}
        ref={(node) => {
          input = node;
          registerThrowComposerInput(node, throwSurface);
          if (node && platform.desktop && (s.autoFocus ?? true) && untracked(s.isActive) && untracked(s.isFocused)) {
            queueMicrotask(() => {
              if (input === node && untracked(s.isActive) && untracked(s.isFocused)) node.focus();
            });
          }
        }}
        onLayout={(e) => {
          inputWidth.set(e.bounds.size.width);
          notifyThrowComposerLayout(throwSurface);
        }}
        multiline
        autoFocus={platform.desktop && (s.autoFocus ?? true)}
        scrollbar={false}
        value={s.draft()}
        onFocus={() => {
          inputFocused.set(true);
          s.onFocusPane?.();
        }}
        // A field keeps its own clicks (no pane's `onPressDown` hears them), and one
        // that already holds the keyboard gets no second `onFocus`: the press itself
        // is what claims this pane when the focused pane drifted to the other side —
        // on the way down too, so a drag that selects in the field claims it.
        onPressDown={() => s.onFocusPane?.()}
        onPress={() => s.onFocusPane?.()}
        onChange={({ value }) => {
          const before = trackedDraft.length;
          const start = Math.max(0, Math.min(selection.start, before));
          const end = Math.max(start, Math.min(selection.end, before));
          const inserted = value.length - before + (end - start);
          const caret = Math.max(0, Math.min(value.length, start + inserted));
          trackedDraft = value;
          selection = { start: caret, end: caret };
          selectionCollapsed.set(true);
          caretPos.set(caret);
          s.onCaretChange?.(caret);
          s.setDraft(value);
        }}
        onSelectionChange={({ start, end }) => {
          selection = { start, end };
          selectionCollapsed.set(start === end);
          caretPos.set(end);
          s.onCaretChange?.(end);
        }}
        onCaretMove={({ bounds }) => caretBounds.set(bounds)}
        onSubmit={() => submit()}
        onBlur={() => {
          inputFocused.set(false);
          composing.set(false);
          s.onCompositionChange?.(false);
          if (isPrimary) noteComposerComposition(false);
        }}
        onCompositionChange={({ composing: now }) => {
          composing.set(now);
          s.onCompositionChange?.(now);
          if (isPrimary) noteComposerComposition(now);
        }}
        onPaste={paste}
        pasteBehavior="report"
        onContentSizeChange={({ size }) => height.set(Math.ceil(mobileRow ? size.height : Math.min(maxInputHeight(), size.height)))}
        submitBehavior={platform.desktop || mobileRow ? "submit" : "newline"}
        returnKeyType={mobileRow ? "send" : "default"}
        autoCapitalize={platform.desktop || commandLike() ? "none" : "sentences"}
        autoCorrect={!platform.desktop && !commandLike()}
        disabled={s.failed()}
        accessibilityLabel={s.inputLabel ?? tr("Message", "消息")}
        caret={composerUsesNativeCaret(platform.desktop, desktopUnified(), caretBounds() !== undefined)}
        class={`${mobileRow ? "ml-3.5 mr-11" : desktopUnified() ? "pl-0.5 pr-1" : messageBar() ? "mr-8 pl-0.5" : compactLayout() ? "mx-3.5 mt-3" : "ml-4 mr-9 mt-4"} ${composerInputType()} text-foreground caret-brand`}
        style={{ height: inputFrameHeight(), ...(desktopUnified() ? { paddingTop: inputVerticalPadding(), paddingBottom: inputVerticalPadding() } : {}) }}
      />
      {/* The host's insertion-point rect is already in the scrolled input's space;
          center a glyph-height caret in it and clip the result to the input frame. */}
      <If when={messageCaretRect()}>{(rect) => <View testID="composer-caret" class="pointer-events-none absolute rounded-full bg-brand" style={{ ...rect(), opacity: caretOpacity }} />}</If>
      {/* The hint is app-drawn, not the host's placeholder: host text re-rasterizes at
          integer offsets under the dock's transform and visibly steps a frame late. */}
      <If when={showPlaceholder()}>
        <View class={`pointer-events-none absolute ${mobileRow ? (mobileEmbeddedAction() ? "right-11" : "right-3.5") : desktopUnified() ? "right-1" : "right-9"} ${placeholderClass()}`}>
          <Text testID={messageBar() ? "composer-placeholder" : undefined} class={`truncate ${composerInputType()} text-muted-foreground/80`}>{placeholder()}</Text>
        </View>
      </If>
      <If when={mobileEmbeddedAction()}>
        <View
          class="absolute bottom-[5.5px] right-[5.5px] z-10"
          style={{ opacity: actionOpacity, transform: [{ scale: actionScale }] }}
        >
          <If
            when={showStop()}
            else={
              <BaseButton
                testID={s.sendTestID ?? "composer-send"}
                hitSlop={6}
                disabled={!canSend()}
                accessibilityLabel={isPersonaBar() ? tr("Send", "发送") : sendLabel()}
                onPress={() => {
                  hapticLight();
                  submit();
                }}
                class={`size-8 items-center justify-center rounded-full ${PRESS} ${FOCUS_RING} active:scale-90 motion-reduce:active:scale-100 ${
                  canSend() ? "bg-primary shadow-sm" : "bg-muted"
                }`}
              >
                <Icon name="arrowUp" size={17} tone={canSend() ? "brand-foreground" : "subtle"} />
              </BaseButton>
            }
          >
            <BaseButton
              testID={s.stopTestID ?? "composer-stop"}
              hitSlop={6}
              accessibilityLabel={s.stopping?.() ? tr("Force stop", "强制终止") : tr("Stop", "停止")}
              onPress={() => {
                hapticLight();
                void s.stop();
              }}
              class={`size-8 items-center justify-center rounded-full transition-colors duration-150 ease-out-quint motion-reduce:transition-none ${
                s.stopping?.() ? "bg-destructive" : "bg-foreground"
              } ${PRESS} ${FOCUS_RING} active:scale-90 motion-reduce:active:scale-100`}
            >
              <View class={`size-2.5 rounded-[2.5px] ${s.stopping?.() ? "bg-destructive-foreground" : "bg-background"}`} />
            </BaseButton>
          </If>
        </View>
      </If>
    </View>
  );

  const mobilePadStyle = () =>
    platform.desktop
      ? undefined
      : {
          paddingBottom: 8,
          ...(mobileRow ? { paddingLeft: safeArea().left + 12, paddingRight: safeArea().right + 12 } : {}),
        };

  const outerPadClass = () => {
    if (!platform.desktop) return "px-2 pt-2";
    if (props?.edgePadding) return `${props.edgePadding} pb-3 pt-2`;
    return `${compactLayout() ? "px-3" : chatStagePadding(false)} pb-3 pt-2`;
  };

  return (
    <View
      class={`pointer-events-none ${outerPadClass()}`}
      style={mobilePadStyle()}
    >
      <View
        ref={(node) => {
          if (node) column.set(node);
        }}
        onLayout={(e) => {
          columnWidth.set(e.bounds.size.width);
          notifyThrowComposerLayout(throwSurface);
        }}
        testID="composer-column"
        class={`pointer-events-auto relative ${chatStage(isPersonaBar())}`}
      >
        {s.renderExtensionPrompt ? s.renderExtensionPrompt() : <ExtensionPrompt />}
        <Presence show={showFormResume()} scaleFrom={0.98}>
          <If when={shownFormResume()}>
            {(dialog) => (
              <View
                testID="composer-form-resume"
                class="mx-auto mb-2.5 w-full max-w-[680px] flex-row items-center justify-between gap-2 rounded-2xl corner-squircle border-[0.5px] border-hairline bg-card px-3.5 py-2 shadow-field dark:bg-card/95 dark:shadow-field-dark"
              >
                <View class="min-w-0 flex-1 flex-row items-center gap-2">
                  <Icon name="message" size={14} tone="brand-text" />
                  <Text class={`truncate ${uiType("sm")} text-muted-foreground`}>
                    {dialog().fields.length > 1
                      ? tf("{agent} is waiting on {fields} questions", "{agent} 正在等待回答 {fields} 个问题", { agent: dialog().agent, fields: dialog().fields.length })
                      : tf("{agent} is waiting for your answer", "{agent} 正在等待你的回答", { agent: dialog().agent })}
                  </Text>
                </View>
                <BaseButton
                  testID="question-resume"
                  onPress={() => composeDuringForm.set(undefined)}
                  class={`${uiHeight(24)} shrink-0 flex-row items-center gap-1 rounded-md corner-squircle bg-brand-soft px-2 ${uiType("xs")} font-medium text-brand-text ${PRESS} ${FOCUS_RING} hover:bg-brand/15`}
                >
                  <Text>{tr("Answer", "返回回答")}</Text>
                </BaseButton>
              </View>
            )}
          </If>
        </Presence>
        <SlashMenu menu={slash} agentName={s.agentName} onChoose={completeSlash} anchor={column()} width={columnWidth()} />
        <DocMentionMenu menu={docMention} onChoose={chooseDocMention} anchor={column()} width={columnWidth()} />
        <If
          when={showFormTakeover() ? formDialog() : undefined}
          else={
            <>
              <AttachmentTray store={s} />
              <View>
                <ExtensionLines store={s} below={false} />
                <View
                  testID={desktopUnified() ? "composer-message-bar-islands" : undefined}
                  class={
                    desktopUnified()
                      ? `flex-row items-end gap-2 transition-opacity duration-150 motion-reduce:transition-none ${isSplitOpen() && s.isActive() && !s.isFocused() ? "opacity-65" : "opacity-100"}`
                      : undefined
                  }
                >
            <If when={desktopUnified()}>
              {renderDesktopAttach()}
            </If>
            <View
              testID={messageBar() ? "composer-message-bar" : undefined}
              class={`relative ${
                desktopUnified()
                  ? `min-h-9 min-w-0 flex-1 ${GLASS_ISLAND_SURFACE}`
                  : mobileRow
                    ? ""
                    : `${messageBar() ? "" : "rounded-[22px] corner-squircle"} ${COMPOSER_SURFACE}`
              }`}
              style={
                desktopUnified()
                  ? { ...composerSurfaceGlass(true, "capsule"), borderRadius: MESSAGE_BAR_CAPSULE_RADIUS }
                  : mobileRow
                    ? undefined
                    : messageBar()
                      ? { ...composerSurfaceGlass(false), borderRadius: messageBarRadius() }
                      : composerSurfaceGlass(false)
              }
            >
              <View class="relative">
                {/* The message bar's round `+` makes the tray: files, photos and documents all arrive through it. */}
                <View
                  testID={mobileRow ? "mobile-composer-row" : undefined}
                  class={
                    mobileRow
                      ? "flex-row items-end gap-2"
                      : desktopUnified()
                        ? "flex-row items-stretch gap-1 pl-3.5 pr-1.5"
                        : messageBar()
                          ? "flex-row items-stretch gap-1.5 py-2"
                          : "relative"
                  }
                  style={!mobileRow && !desktopUnified() && messageBar() ? { paddingLeft: messageBarActionInset(), paddingRight: messageBarActionInset() } : undefined}
                >
                  <If when={mobileRow}>
                    <View
                      testID="composer-add"
                      role="button"
                      accessibilityLabel={tr("Composer options", "输入选项")}
                      onPress={() => { hapticLight(); openInputOptions("options"); }}
                      ios={LIQUID_GLASS_IOS}
                      android={LIQUID_GLASS_ANDROID}
                      class={`size-11 shrink-0 items-center justify-center overflow-hidden rounded-full ${LIQUID_GLASS_SURFACE} ${PRESS} ${FOCUS_RING} active:scale-[0.92] motion-reduce:active:scale-100`}
                      style={glassDuringResize(LIQUID_GLASS_STYLE)}
                    >
                      <Icon name="plus" size={21} tone="foreground" />
                    </View>
                  </If>
                  <If when={!mobileRow && !desktopUnified() && messageBar()}>
                    <View class="shrink-0 flex-col justify-end">
                      <View class="flex-row items-center" style={{ height: inputRestHeight() }}>
                        <BaseButton
                          testID="composer-add"
                          onPress={() => (props?.onAttachFile ? props.onAttachFile() : void s.pickFile())}
                          accessibilityLabel={tr("Attach file", "添加文件")}
                          tooltip={tip(tr("Attach file", "添加文件"), undefined, "top")}
                          class={`size-7 shrink-0 items-center justify-center rounded-full text-muted-foreground ${PRESS} ${FOCUS_RING} hover:bg-accent hover:text-foreground active:bg-accent`}
                        >
                          <Icon name="plus" size={16} tone="muted-foreground" />
                        </BaseButton>
                      </View>
                    </View>
                  </If>
                  {renderInputLane()}
                  <If when={desktopUnified()}>
                    <View class="shrink-0 flex-col justify-end">
                      <View class="flex-row items-center gap-1" style={{ height: inputRestHeight() }}>
                        <If when={engineAdapter()}>
                          {(adapter) => (
                            <ComposerEngineTrigger
                              adapter={adapter()}
                              open={engineOpen}
                              onOpenChange={(next) => {
                                if (next) {
                                  slash.dismiss();
                                  docMention.dismiss();
                                  attachMenuOpen.set(false);
                                  s.onFocusPane?.();
                                }
                                engineOpen.set(next);
                              }}
                              showLabel={showEngineLabel}
                              holdPresentation={props?.holdPresentation}
                              onClose={() => {
                                engineOpen.set(false);
                                s.requestFocus();
                              }}
                              triggerTestID={s.engineTriggerTestID ?? "composer-engine"}
                              panelTestIDPrefix={s.engineTestIDPrefix ?? "composer-run"}
                            />
                          )}
                        </If>
                        <If when={ready() && showContextMeter()}>
                          <ContextMeter store={s} />
                        </If>
                        {s.renderPermissionPicker ? s.renderPermissionPicker(dismissMenus) : <PermissionPicker testID="composer-permission" onOpen={dismissMenus} />}
                      </View>
                    </View>
                  </If>
                  <If when={!mobileRow && !desktopUnified() && messageBar()}>
                    <View class="shrink-0 flex-col justify-end">
                      <View class="flex-row items-center" style={{ height: inputRestHeight() }}>
                        <If when={Boolean(props?.onVoice)}>
                          <IconButton testID="voice-dictation" icon="mic" size="sm" tone={props?.voiceActive?.() ? "brand-text" : "subtle"} label={props?.voiceActive?.() ? tr("Stop voice input", "停止语音输入") : tr("Start voice input", "开始语音输入")} tipPlacement="top" onPress={() => props?.onVoice?.()} />
                        </If>
                        {fieldActions(false)}
                      </View>
                    </View>
                  </If>
                </View>
                <If when={!mobileRow && !messageBar()}>
                  <View class={`flex-row items-center justify-between gap-1.5 ${compactLayout() ? "pb-2 pl-2 pr-2 pt-1.5" : "items-end gap-2 pb-2 pl-2.5 pr-2 pt-2"}`}>
                    <View class={`min-w-0 flex-1 flex-row items-center gap-0.5 overflow-hidden ${compactLayout() ? "flex-nowrap" : "gap-1"}`}>
                      {s.renderLeftPickers ? (
                        s.renderLeftPickers(dismissMenus)
                      ) : (
                        <>
                          <If when={Boolean(props?.onAttachImage)}>
                            <IconButton testID="attach-image" icon="image" size="sm" tone="subtle" label={tr("Add photo", "添加照片")} tipPlacement="top" onPress={() => props?.onAttachImage?.()} />
                          </If>
                          <If when={Boolean(props?.onAttachFile)}>
                            <IconButton testID="attach-file" icon="paperclip" size="sm" tone="subtle" label={tr("Add file", "添加文件")} tipPlacement="top" onPress={() => props?.onAttachFile?.()} />
                          </If>
                          <If when={Boolean(props?.onVoice)}>
                            <IconButton testID="voice-dictation" icon="mic" size="sm" tone={props?.voiceActive?.() ? "brand-text" : "subtle"} label={props?.voiceActive?.() ? tr("Stop voice input", "停止语音输入") : tr("Start voice input", "开始语音输入")} tipPlacement="top" onPress={() => props?.onVoice?.()} />
                          </If>
                          <AgentPicker onOpen={dismissMenus} holdPresentation={props?.holdPresentation} iconOnly={compactLayout() && displayedRunning() && hasText()} />
                          <View class="mx-0.5 h-3 w-[0.5px] bg-hairline-hover" />
                          <ModelPicker agentName={displayedAgentName()} holdPresentation={props?.holdPresentation} onOpen={dismissMenus} />
                          <ModelConfigPickers holdPresentation={props?.holdPresentation} onOpen={dismissMenus} />
                          <If when={!compactLayout()}>
                            <ThinkingPicker holdPresentation={props?.holdPresentation} onOpen={dismissMenus} />
                          </If>
                        </>
                      )}
                    </View>
                    {fieldActions(!props?.onAttachFile)}
                  </View>
                </If>
                {/* A multiline draft is offered a document to go on in, seated in the open top-right corner above the bottom-pinned controls. */}
                <If when={desktopUnified() && Boolean(s.draftToDoc)}>
                  <Presence
                    show={height() >= Math.round((LONG_DRAFT_HEIGHT * readingSize()) / FONT_SIZES.reading.default)}
                    scaleFrom={0.85}
                    class="absolute right-1.5 top-1.5 z-10"
                  >
                    <IconButton
                      testID="composer-to-doc"
                      icon="expand"
                      size="sm"
                      tone="subtle"
                      label={tr("Continue in a document", "在文档中继续写")}
                      shortcut="mod+e"
                      tipPlacement="top"
                      onPress={() => void s.draftToDoc?.()}
                    />
                  </Presence>
                </If>
              </View>
            </View>
            <If when={desktopUnified()}>
              {renderDesktopTrailing()}
            </If>
          </View>
          <ExtensionLines store={s} below />
        </View>
            </>
          }
        >
          {(dialog) => (
            <View
              testID="composer-question-card"
              class="mx-auto w-full max-w-[680px] rounded-[20px] corner-squircle border-[0.5px] border-hairline bg-card px-4 pb-3 pt-3.5 shadow-raised dark:bg-card/95"
              style={enter("fadeInUp")}
            >
              <QuestionForm
                request={dialog()}
                onAnswer={s.answerDialog}
                shortcuts={s.isFocused()}
                footerLeft={
                  <BaseButton
                    testID="question-to-draft"
                    onPress={() => {
                      composeDuringForm.set(dialog().id);
                      queueMicrotask(() => input?.focus());
                    }}
                    class={`-ml-2 ${uiHeight(24)} flex-row items-center gap-1.5 rounded-md corner-squircle px-2 text-subtle ${PRESS} ${FOCUS_RING} hover:bg-accent hover:text-foreground`}
                  >
                    <Icon name="queue" size={12} tone="subtle" />
                    <Text class={`${uiType("xs")}`}>
                      {s.draft().trim() ? tr("Draft", "草稿") : tr("Queue message", "排队消息")}
                    </Text>
                    <If when={s.draft().trim()}>
                      <View class="size-1.5 rounded-full bg-brand" />
                    </If>
                  </BaseButton>
                }
              />
            </View>
          )}
        </If>
        <If when={mobileRow}>
          <MobileComposerOptions
            page={inputOptions()}
            onPage={inputOptions.set}
            persona={isPersonaBar()}
            onPhoto={props?.onAttachImage}
            onFile={props?.onAttachFile ?? (() => void s.pickFile())}
            onVoice={props?.onVoice}
            voiceActive={props?.voiceActive?.()}
          />
        </If>
      </View>
      <Reveal open={Boolean(statusLine())}>
        <Text class={`${chatStage(isPersonaBar())} truncate px-3 pt-2 text-center ${uiType("xs")} text-subtle`}>{shownStatus()}</Text>
      </Reveal>
    </View>
  );
}
