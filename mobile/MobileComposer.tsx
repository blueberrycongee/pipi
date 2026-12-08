import { Clipboard, cleanup, computed, createAnimatedValue, effect, fontScale, Image, Keyboard, keyboardFrame, keymap, Overlay, reduceMotion, safeArea, Scroll, signal, Text, untracked, View } from "nsh";
import type { InputRef, JSX, PasteEvent, ViewRef } from "nsh";
import { Button as BaseButton, Input } from "nsh/base";
import type { MenuButtonItem } from "nsh/base";
import { matchDocMentions, readDocMention, removeDocMention, type DocMentionInput } from "../lib/doc-mention";
import { commandSourceLabel, tr, tf } from "../lib/i18n";
import { formatBytes, imageContentSrc, type MediaKind } from "../lib/media";
import { hapticLight, markHorizontalScrollTouch, MOBILE_COMPOSER_PILL_HEIGHT } from "../lib/layout";
import { glassDuringResize } from "../lib/resize";
import { matchCommands, matchOptions, readSlashInput, type ComposerCommand } from "../lib/slash";
import type { ExtensionUiAnswer, ExtensionUiForm } from "../pi/protocol";
import {
  activeAgent,
  addAttachment,
  answerDialog,
  attachLocalPath,
  canStop,
  composerAttachments,
  composerDocs,
  composerDraft,
  composerFiles,
  composerFocusTick,
  currentView,
  detachDoc,
  extensionWidgets,
  focusComposer,
  hasModel,
  hasProbedAgents,
  isAgentNotInstalledFailure,
  isDraftAhead,
  isPersonaSession,
  isRunning,
  isStopping,
  noteComposerComposition,
  openLocalFile,
  pendingDialog,
  personaDisplayName,
  pickComposerFile,
  removeAttachment,
  removeFileAttachment,
  send,
  sessionState,
  setDraft,
  sidecarPhase,
  slashCommands,
  stop,
  toast,
  trackAttachmentRead,
  type Attachment,
} from "../store/app";
import { docAt } from "../store/docs";
import { clearPipReply, pipReplyTarget } from "../store/pip-interactions";
import { sendMode } from "../store/prefs";
import { focusedPane, focusPane, isSplitOpen } from "../store/split";
import { attachDocToCurrentComposer, draftToDoc, mentionableDocs } from "../store/tabs";
import { Icon, type IconName } from "../ui/Icon";
import { EASING, SPRING } from "../ui/motion";
import {
  captureSmsComposerSendSnapshot,
  isSmsThrowLaunching,
  noteSmsComposerInputMetrics,
  notifyThrowComposerLayout,
  primarySmsThrowSurface,
  registerThrowComposerInput,
} from "../ui/pip-throw";
import { FOCUS_RING, GLASS_REGULAR, LIQUID_GLASS_ANDROID, LIQUID_GLASS_IOS, LIQUID_GLASS_STYLE, LIQUID_GLASS_SURFACE, PRESS } from "../ui/styles";
import { mobileComposerFieldMetrics, type ComposerStore } from "../views/Composer";
import { ExtensionPrompt } from "../views/ExtensionDialog";
import { openMediaZoom } from "../views/Media";
import { QuestionForm } from "../views/QuestionForm";
import { chooseActionSheet } from "./ActionMenu";
import { attachFiles, attachImages, attachPastedImageFiles, MOBILE_IMAGE_TYPES } from "./attach";

const LINE_HEIGHT = 22;
const MAX_LINES = 5;
const PASTE_MAX_BYTES = 48 * 1024 * 1024;

interface SlashRow {
  key: string;
  title: string;
  hint?: string;
  description?: string;
  tag?: string;
  completion: string;
}

function useMobileSlashMenu(s: ComposerStore, onComplete: (row: SlashRow) => void) {
  const selected = signal(0);
  const keyed = signal(0, { equals: false });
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
  effect(() => {
    if (!open()) return;
    cleanup(keymap.bind("escape", () => dismissed.set(untracked(input)?.kind), { when: "always" }));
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
  return { input, rows, unmatched, selected, keyed, open, current, dismiss: () => dismissed.set(untracked(input)?.kind) };
}

interface DocMentionRow {
  path: string;
  title: string;
  open?: boolean;
}

function useMobileDocMention(s: ComposerStore, caretPos: () => number, slashOpen: () => boolean, onPick: (row: DocMentionRow, mention: DocMentionInput) => void) {
  const selected = signal(0);
  const keyed = signal(0, { equals: false });
  const dismissedStart = signal<number | undefined>(undefined);
  const input = computed(() => (s.isFocused() && !slashOpen() ? readDocMention(s.draft(), caretPos()) : undefined));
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
  return { input, rows, selected, keyed, open, current, dismiss: () => dismissedStart.set(untracked(input)?.start) };
}

function MobileMenuShell(props: { testID: string; label: string; width: number; anchor?: ViewRef; onPressOutside?: () => void; children?: JSX.Element }) {
  return (
    <If when={props.anchor}>
      {(anchor) => (
        <Overlay anchor={anchor()} placement="top" align="start" offset={8} margin={12} onPressOutside={props.onPressOutside}>
          <View testID={props.testID} class="overflow-hidden rounded-2xl corner-squircle border border-border bg-popover" style={{ ...glassDuringResize(GLASS_REGULAR), width: props.width }} role="menu" accessibilityLabel={props.label}>
            {props.children}
          </View>
        </Overlay>
      )}
    </If>
  );
}

function MobileSlashMenu(props: { menu: ReturnType<typeof useMobileSlashMenu>; agentName: () => string; onChoose: (row: SlashRow) => void; anchor?: ViewRef; width: number }) {
  return (
    <If when={props.menu.open()}>
      <MobileMenuShell testID="composer-slash-menu" label={tr("Commands", "命令")} width={props.width} anchor={props.anchor} onPressOutside={() => props.menu.dismiss()}>
        <Scroll class={keyboardFrame().height > 0 ? "max-h-48" : "max-h-69"} contentClass="p-1" keyboardShouldPersistTaps="handled">
          <If when={props.menu.unmatched()}>
            <View class="min-h-11 flex-row items-center px-3">
              <Text class="min-w-0 flex-1 text-sm text-muted-foreground">
                {tf("No command by that name. Enter sends it to {agentName} as written.", "没有这个命令，回车将原样发给 {agentName}。", { agentName: props.agentName() })}
              </Text>
            </View>
          </If>
          <Each of={props.menu.rows()} key={(row) => row.key}>
            {(row, index) => (
              <View
                role="menuitem"
                focusable={false}
                onPress={() => {
                  hapticLight();
                  props.onChoose(row());
                }}
                class={`min-h-11 flex-col justify-center gap-0.5 rounded-xl px-3 py-2 corner-squircle ${PRESS} active:bg-accent`}
                classList={{ "bg-accent": index() === props.menu.selected() }}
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
              </View>
            )}
          </Each>
        </Scroll>
      </MobileMenuShell>
    </If>
  );
}

function MobileDocMentionMenu(props: { menu: ReturnType<typeof useMobileDocMention>; onChoose: (row: DocMentionRow) => void; anchor?: ViewRef; width: number }) {
  return (
    <If when={props.menu.open()}>
      <MobileMenuShell testID="composer-doc-menu" label={tr("Documents", "文档")} width={props.width} anchor={props.anchor} onPressOutside={() => props.menu.dismiss()}>
        <Scroll class={keyboardFrame().height > 0 ? "max-h-48" : "max-h-69"} contentClass="p-1" keyboardShouldPersistTaps="handled">
          <Each of={props.menu.rows()} key={(row) => row.path}>
            {(row, index) => (
              <View
                role="menuitem"
                focusable={false}
                onPress={() => {
                  hapticLight();
                  props.onChoose(row());
                }}
                class={`min-h-11 flex-row items-center gap-2 rounded-xl px-3 py-2 corner-squircle ${PRESS} active:bg-accent`}
                classList={{ "bg-accent": index() === props.menu.selected() }}
              >
                <Icon name="fileEdit" size={16} tone="muted-foreground" />
                <Text class="min-w-0 flex-1 truncate text-base text-foreground">{row().title}</Text>
                <If when={row().open}>
                  <Text class="shrink-0 text-xs text-subtle">{tr("Open", "已打开")}</Text>
                </If>
              </View>
            )}
          </Each>
        </Scroll>
      </MobileMenuShell>
    </If>
  );
}

function removeBadge(onPress: () => void, label: string, testID?: string) {
  return (
    <BaseButton testID={testID ?? "composer-attachment-remove"} accessibilityLabel={label} hitSlop={6} onPress={onPress} class={`absolute -right-1 -top-1 size-6 items-center justify-center rounded-full border-[0.5px] border-hairline-hover bg-popover shadow-sm ${PRESS}`}>
      <Icon name="x" size={12} tone="foreground" />
    </BaseButton>
  );
}

function MobileAttachments(props: { store: ComposerStore }) {
  const s = props.store;
  const iconFor = (kind: MediaKind): IconName => (kind === "image" ? "image" : kind === "video" ? "video" : kind === "audio" ? "audio" : "file");
  const imageItem = (image: Attachment, index: number) => ({
    id: `mobile-composer-image-${index}`,
    kind: "image" as const,
    title: image.name || tr("Attached image", "附件图片"),
    data: image.data,
    mimeType: image.mimeType,
    path: image.path,
    src: imageContentSrc(image),
  });
  return (
    <View testID="mobile-composer-attachments" accessibilityLabel={tr("Attachments", "附件")} class="px-2 pt-2">
      <Scroll horizontal contentClass="flex-row items-stretch gap-2 pb-1 pr-2" keyboardShouldPersistTaps="always" onScrollDragStart={markHorizontalScrollTouch} onMomentumStart={markHorizontalScrollTouch}>
        <Each of={s.docs()} key={(doc) => doc.path}>
          {(doc) => (
            <View class="relative mt-1 shrink-0">
              <View
                class="h-16 w-48 flex-row items-center gap-2 rounded-xl border border-border/60 bg-background/60 px-2 corner-squircle"
                onPress={() => void openLocalFile(doc().path)}
              >
                <Icon name="fileEdit" size={18} tone="brand-text" />
                <View class="min-w-0 flex-1">
                  <Text class="truncate text-sm font-medium text-foreground">{docAt(doc().path)?.title ?? doc().path.split("/").pop() ?? doc().path}</Text>
                  <Text class="truncate text-xs text-muted-foreground">{tr("Document", "文档")}</Text>
                </View>
              </View>
              {removeBadge(() => s.detachDoc(doc().path), tr("Remove attachment", "移除附件"))}
            </View>
          )}
        </Each>
        <Each of={s.files()} key={(file) => file.path}>
          {(file) => (
            <View class="relative mt-1 shrink-0">
              <View class="h-16 w-48 flex-row items-center gap-2 rounded-xl border border-border/60 bg-background/60 px-2 corner-squircle" onPress={() => void openLocalFile(file().path)}>
                <Icon name={iconFor(file().kind)} size={18} tone="muted-foreground" />
                <View class="min-w-0 flex-1">
                  <Text class="truncate text-sm font-medium text-foreground">{file().name}</Text>
                  <Text class="truncate text-xs text-muted-foreground">{file().size !== undefined ? formatBytes(file().size) : file().kind}</Text>
                </View>
              </View>
              {removeBadge(() => s.removeFileAttachment(file().path), tr("Remove attachment", "移除附件"))}
            </View>
          )}
        </Each>
        <Each of={s.attachments()} key="index">
          {(image, index) => (
            <View class="relative mt-1 size-16 shrink-0">
              <BaseButton testID="composer-image" accessibilityLabel={image().name || tr("Attached image", "附件图片")} class={`size-16 overflow-hidden rounded-xl border border-border/60 bg-muted corner-squircle ${PRESS}`} onPress={() => openMediaZoom(imageItem(image(), index()))}>
                <If when={Boolean(imageContentSrc(image()))}>
                  <Image src={imageContentSrc(image())} class="size-full" style={{ objectFit: "cover" }} accessibilityElementsHidden />
                </If>
              </BaseButton>
              {removeBadge(() => s.removeAttachment(index()), tr("Remove image", "移除图片"))}
            </View>
          )}
        </Each>
      </Scroll>
    </View>
  );
}

function MobileReplyQuote(props: { store: ComposerStore }) {
  const target = () => props.store.replyTarget?.();
  return (
    <If when={target()}>
      {(reply) => (
        <View testID="mobile-composer-reply" class="mx-2 mt-2 flex-row items-center overflow-hidden rounded-xl bg-accent/70 corner-squircle">
          <View class="w-[2.5px] self-stretch bg-brand" />
          <View class="min-w-0 flex-1 px-2.5 py-1.5">
            <Text class="text-xs font-semibold text-brand-text">{reply().author}</Text>
            <Text class="truncate text-sm text-muted-foreground">{reply().excerpt}</Text>
          </View>
          <BaseButton testID="composer-reply-clear" accessibilityLabel={tr("Clear reply", "清除回复")} class="mr-1.5 size-7 items-center justify-center rounded-full" onPress={() => props.store.clearReplyTarget?.()}>
            <Icon name="x" size={12} tone="muted-foreground" />
          </BaseButton>
        </View>
      )}
    </If>
  );
}

function MobileExtensionLines(props: { store: ComposerStore }) {
  const lines = computed(() =>
    Object.values(props.store.extensionWidgets?.() ?? {})
      .filter((widget) => widget.below)
      .flatMap((widget) => widget.lines),
  );
  return (
    <If when={lines().length > 0}>
      <View class="px-3 pb-1">
        <Each of={lines()} key="index">
          {(line) => <Text class="font-mono text-xs text-muted-foreground">{line()}</Text>}
        </Each>
      </View>
    </If>
  );
}

export const mobileComposerStore: ComposerStore = {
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
  extensionWidgets,
  send,
  stop,
  replyTarget: pipReplyTarget,
  clearReplyTarget: clearPipReply,
  autoFocus: true,
  throwSurface: primarySmsThrowSurface,
};

export function MobileComposer(props?: {
  store?: ComposerStore;
  personaName?: () => string | undefined;
  working?: () => boolean;
  onAttachImage?: () => void;
  onAttachFile?: () => void;
  onVoice?: () => void;
  voiceActive?: () => boolean;
}) {
  const s = props?.store ?? mobileComposerStore;
  const throwSurface = s.throwSurface ?? primarySmsThrowSurface;
  const height = signal(LINE_HEIGHT);
  const caretPos = signal(0);
  const selectionCollapsed = signal(true);
  const composing = signal(false);
  const column = signal<ViewRef | undefined>(undefined);
  const columnWidth = signal(0);
  let input: InputRef | undefined;
  let trackedDraft = s.draft();
  let selection = { start: trackedDraft.length, end: trackedDraft.length };

  const inputLineHeight = () => Math.max(LINE_HEIGHT, Math.ceil(LINE_HEIGHT * fontScale()));
  const maxInputHeight = () => inputLineHeight() * MAX_LINES;
  const metrics = () => mobileComposerFieldMetrics(height(), inputLineHeight(), maxInputHeight());
  const inputFrameHeight = () => metrics().inputHeight;
  const inputRestHeight = () => inputLineHeight();

  const hasText = () => s.draft().trim().length > 0 || s.attachments().length > 0 || s.files().length > 0 || s.docs().length > 0;
  const working = () => props?.working?.() ?? s.working();
  const canSend = () => s.canSend() && hasText();
  const personaName = () => props?.personaName?.() ?? s.personaName?.();
  const ready = () => s.ready() && Boolean(sessionState());
  const questionOpen = () => s.pendingDialog()?.method === "form";
  const wireMode = (): "steer" | "followUp" => (questionOpen() ? "followUp" : sendMode() !== "queue" ? "steer" : "followUp");

  const formDrafting = signal<string | undefined>(undefined);
  const formDialog = () => {
    const dialog = s.pendingDialog();
    return dialog?.method === "form" && s.isActive() ? dialog : undefined;
  };
  const formInStream = () => Boolean(formDialog()) && (s.formInStream?.() ?? false);
  const showFormTakeover = () => Boolean(formDialog()) && !formInStream() && formDrafting() !== formDialog()?.id;
  const showFormResume = () => Boolean(formDialog()) && !formInStream() && formDrafting() === formDialog()?.id;
  effect(() => {
    if (!formDialog()?.id && untracked(formDrafting)) formDrafting.set(undefined);
  });

  const completeSlash = (row: SlashRow) => {
    s.setDraft(row.completion);
    caretPos.set(row.completion.length);
    selection = { start: row.completion.length, end: row.completion.length };
    selectionCollapsed.set(true);
    input?.setSelection(row.completion.length, row.completion.length);
    s.requestFocus();
  };
  const slash = useMobileSlashMenu(s, completeSlash);
  const applyDocMention = (row: DocMentionRow, mention: DocMentionInput) => {
    const next = removeDocMention(s.draft(), mention);
    s.setDraft(next.text);
    caretPos.set(next.caret);
    selection = { start: next.caret, end: next.caret };
    selectionCollapsed.set(true);
    input?.setSelection(next.caret, next.caret);
    void s.attachDocPath(row.path);
  };
  const chooseDocMention = (row: DocMentionRow) => {
    const mention = docMention.input();
    if (mention) applyDocMention(row, mention);
    else void s.attachDocPath(row.path);
  };
  const docMention = useMobileDocMention(s, caretPos, slash.open, applyDocMention);
  const dismissMenus = () => {
    slash.dismiss();
    docMention.dismiss();
  };

  const fireSend = (mode?: "steer" | "followUp") => {
    captureSmsComposerSendSnapshot(inputFrameHeight(), inputRestHeight(), throwSurface);
    void s.send(mode ?? wireMode());
  };
  const submit = (mode?: "steer" | "followUp") => {
    if (untracked(composing)) return;
    const row = slash.current();
    if (row) return completeSlash(row);
    const mentioned = docMention.current();
    if (mentioned) return chooseDocMention(mentioned);
    fireSend(mode);
  };

  const paste = ({ text = "", files = [], tooLarge = [], uris = [] }: PasteEvent) => {
    const pending = (async () => {
      const images = files.filter((file) => MOBILE_IMAGE_TYPES.has(file.type));
      const added = await attachPastedImageFiles(images);
      const clipboardMayHoldImage = tooLarge.some((file) => file.type.startsWith("image/")) || (!text.trim() && uris.length === 0);
      if (!added && s.visionSupported() && clipboardMayHoldImage) {
        try {
          const image = await Clipboard.readImage();
          if (image) {
            const bytes = new Uint8Array(await (await fetch(image.url)).arrayBuffer());
            const type = /^data:(image\/[-\w.]+)/.exec(image.url)?.[1] ?? "image/png";
            await attachPastedImageFiles([new File([bytes], tr("Pasted image", "粘贴的图片"), { type })]);
          }
        } catch {}
      }
    })();
    s.trackAttachmentRead?.(pending);
  };

  const placeholder = () => {
    const name = s.agentName();
    if (s.failed()) {
      if (s.notInstalled?.()) return s.agentId?.() === "pi" ? tr("Pi CLI isn't installed", "Pi CLI 未安装") : tf("{name} isn't installed", "{name} 未安装", { name });
      return tf("{name} is not running", "{name} 未运行", { name });
    }
    if (ready() && !s.hasModel()) return tr("Connect a model provider to start", "连接模型服务商以开始使用");
    if (s.docs().length) return tr("Say what to do with it, or just send", "说说要怎么处理，或直接发送");
    if (questionOpen()) return tr("Queue a follow-up…", "排队发送后续消息…");
    if (s.replyTarget?.()) return tr("Reply…", "回复…");
    const persona = personaName();
    if (persona) return tf("Message {persona}…", "给 {persona} 发消息…", { persona });
    if (s.running()) return tf("Steer {name}…", "引导 {name}…", { name });
    return tf("Ask {name}…", "问问 {name}…", { name });
  };

  effect(() => {
    const draft = s.draft();
    if (draft !== trackedDraft) {
      trackedDraft = draft;
      selection = { start: draft.length, end: draft.length };
      selectionCollapsed.set(true);
      caretPos.set(draft.length);
      if (!draft) height.set(inputLineHeight());
    }
  });
  effect(() => {
    s.focusTick();
    if (s.isActive() && s.isFocused() && !showFormTakeover() && s.autoFocus !== false) input?.focus();
    else if (!s.isActive()) input?.blur();
  });
  effect(() => {
    const target = s.replyTarget?.();
    if (!target || !s.isActive()) return;
    s.requestFocus();
    cleanup(keymap.bind("escape", () => s.clearReplyTarget?.(), { when: "always" }));
  });
  effect(() => {
    noteSmsComposerInputMetrics(inputFrameHeight(), inputRestHeight(), throwSurface);
  });
  effect(() => {
    height();
    s.replyTarget?.();
    s.attachments().length;
    s.docs().length;
    s.files().length;
    untracked(() => notifyThrowComposerLayout(throwSurface));
  });
  cleanup(() => registerThrowComposerInput(undefined, throwSurface));

  const actionScale = createAnimatedValue(1);
  const actionOpacity = createAnimatedValue(1);
  let lastAction = "";
  const actionKind = () => {
    if (hasText()) return "send";
    if (working()) return "stop";
    return props?.onVoice ? "voice" : "none";
  };
  effect(() => {
    const now = actionKind();
    if (now === lastAction) return;
    lastAction = now;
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

  const commandLike = () => Boolean(slash.input());
  const showPlaceholder = () => s.draft().length === 0 && !composing() && !isSmsThrowLaunching(throwSurface);
  const sendLabel = () => (wireMode() === "followUp" ? tr("Queue", "排队发送") : s.running() ? tr("Interrupt & send", "打断发送") : tr("Send", "发送"));

  const actionButton = () => (
    <View class="absolute bottom-[6px] right-[6px] z-10" style={{ opacity: actionOpacity, transform: [{ scale: actionScale }] }}>
      <If
        when={actionKind() === "send"}
        else={
          <If
            when={actionKind() === "stop"}
            else={
              <If when={actionKind() === "voice"}>
                <BaseButton
                  testID="voice-dictation"
                  hitSlop={6}
                  accessibilityLabel={props?.voiceActive?.() ? tr("Stop dictation", "停止听写") : tr("Start dictation", "开始听写")}
                  onPress={() => {
                    hapticLight();
                    props?.onVoice?.();
                  }}
                  class={`size-8 items-center justify-center rounded-full ${PRESS} ${FOCUS_RING} active:scale-90 motion-reduce:active:scale-100 ${props?.voiceActive?.() ? "bg-brand" : "bg-transparent"}`}
                >
                  <Icon name="mic" size={17} tone={props?.voiceActive?.() ? "brand-foreground" : "subtle"} />
                </BaseButton>
              </If>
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
              class={`size-8 items-center justify-center rounded-full transition-colors duration-150 ease-out-quint motion-reduce:transition-none ${s.stopping?.() ? "bg-destructive" : "bg-foreground"} ${PRESS} ${FOCUS_RING} active:scale-90 motion-reduce:active:scale-100`}
            >
              <View class={`size-2.5 rounded-[2.5px] ${s.stopping?.() ? "bg-destructive-foreground" : "bg-background"}`} />
            </BaseButton>
          </If>
        }
      >
        <BaseButton
          testID={s.sendTestID ?? "composer-send"}
          hitSlop={6}
          disabled={!canSend()}
          accessibilityLabel={sendLabel()}
          onPress={() => {
            hapticLight();
            submit();
          }}
          class={`size-8 items-center justify-center rounded-full ${PRESS} ${FOCUS_RING} active:scale-90 motion-reduce:active:scale-100 ${canSend() ? "bg-brand shadow-sm" : "bg-muted"}`}
        >
          <Icon name="arrowUp" size={17} tone={canSend() ? "brand-foreground" : "subtle"} />
        </BaseButton>
      </If>
    </View>
  );

  const attachImage = () => (props?.onAttachImage ? props.onAttachImage() : void attachImages());
  const attachFile = () => (props?.onAttachFile ? props.onAttachFile() : void attachFiles());
  const attachItems: MenuButtonItem[] = [
    { id: "image", label: tr("Photo Library", "照片图库"), icon: "image" as const },
    { id: "file", label: tr("Choose File", "选取文件"), icon: "paperclip" as const },
  ];
  const chooseAttachment = (id: string) => {
    dismissMenus();
    if (id === "image") attachImage();
    if (id === "file") attachFile();
  };

  const inputSection = (
    <View class="relative" style={{ paddingTop: metrics().paddingTop, paddingBottom: metrics().paddingBottom }}>
      <Input
        ref={(node) => {
          input = node;
          registerThrowComposerInput(node, throwSurface);
        }}
        testID={s.inputTestID ?? "composer-input"}
        multiline
        value={s.draft()}
        onChange={({ value }) => {
          if (isSmsThrowLaunching(throwSurface)) return;
          const before = trackedDraft.length;
          const start = Math.max(0, Math.min(selection.start, before));
          const end = Math.max(start, Math.min(selection.end, before));
          const inserted = value.length - before + (end - start);
          const caret = Math.max(0, Math.min(value.length, start + inserted));
          trackedDraft = value;
          selection = { start: caret, end: caret };
          selectionCollapsed.set(true);
          caretPos.set(caret);
          s.setDraft(value);
        }}
        onFocus={() => {
          s.onFocusPane?.();
        }}
        onSelectionChange={({ start, end }) => {
          selection = { start, end };
          selectionCollapsed.set(start === end);
          caretPos.set(end);
        }}
        onSubmit={() => submit()}
        onBlur={() => {
          composing.set(false);
          noteComposerComposition(false);
        }}
        onCompositionChange={({ composing: now }) => {
          composing.set(now);
          noteComposerComposition(now);
        }}
        onPaste={paste}
        pasteBehavior="insert"
        pasteMaxSize={PASTE_MAX_BYTES}
        onContentSizeChange={({ size }) => height.set(Math.ceil(Math.min(maxInputHeight(), size.height)))}
        submitBehavior="newline"
        returnKeyType="default"
        autoCapitalize={commandLike() ? "none" : "sentences"}
        autoCorrect={!commandLike()}
        disabled={s.failed()}
        accessibilityLabel={s.inputLabel ?? tr("Message", "消息")}
        class={`ml-3.5 ${actionKind() === "none" ? "mr-3.5" : "mr-11"} text-[16px] leading-[22px] text-foreground caret-brand`}
        style={{ height: inputFrameHeight() }}
      />
      <If when={showPlaceholder()}>
        <View class={`pointer-events-none absolute inset-y-0 left-3.5 ${actionKind() === "none" ? "right-3.5" : "right-11"} justify-center`}>
          <Text testID="composer-placeholder" class="truncate text-[16px] leading-[22px] text-muted-foreground/80">{placeholder()}</Text>
        </View>
      </If>
      {actionButton()}
    </View>
  );

  const capsule = (
    <View
      testID="mobile-composer-field"
      ios={LIQUID_GLASS_IOS}
      android={LIQUID_GLASS_ANDROID}
      class={`min-w-0 flex-1 overflow-hidden rounded-[22px] corner-squircle ${LIQUID_GLASS_SURFACE}`}
      style={LIQUID_GLASS_STYLE}
    >
      <MobileReplyQuote store={s} />
      <If when={s.attachments().length + s.files().length + s.docs().length > 0}>
        <MobileAttachments store={s} />
      </If>
      {inputSection}
    </View>
  );

  const composerRow = (
    <View testID="mobile-composer-row" class="flex-row items-end gap-2">
      <If when={attachItems.length > 0}>
        <View
          testID="composer-add"
          role="button"
          hitSlop={2}
          accessibilityLabel={tr("Add attachment", "添加附件")}
          onPress={() => {
            hapticLight();
            dismissMenus();
            void (async () => {
              const id = await chooseActionSheet(tr("Add to message", "添加到消息"), attachItems);
              if (id) chooseAttachment(id);
            })();
          }}
          ios={LIQUID_GLASS_IOS}
          android={LIQUID_GLASS_ANDROID}
          class={`size-10 shrink-0 items-center justify-center overflow-hidden rounded-full ${LIQUID_GLASS_SURFACE} ${PRESS} ${FOCUS_RING}`}
          style={LIQUID_GLASS_STYLE}
        >
          <Icon name="plus" size={18} tone="foreground" />
        </View>
      </If>
      {capsule}
    </View>
  );

  const formSurface = (dialog: ExtensionUiForm) => (
    <View testID="composer-form-card" class={`overflow-hidden rounded-[22px] corner-squircle ${LIQUID_GLASS_SURFACE}`} ios={LIQUID_GLASS_IOS} android={LIQUID_GLASS_ANDROID} style={LIQUID_GLASS_STYLE}>
      <QuestionForm
        request={dialog}
        onAnswer={(id: string, answer: ExtensionUiAnswer) => s.answerDialog(id, answer)}
        shortcuts={s.isFocused()}
        compact
        footerLeft={
          <BaseButton testID="question-compose-instead" accessibilityLabel={tr("Write a message instead", "改为写消息")} class="h-8 flex-row items-center rounded-full px-2" onPress={() => formDrafting.set(dialog.id)}>
            <Text class="text-sm font-medium text-brand-text">{tr("Message", "写消息")}</Text>
          </BaseButton>
        }
      />
    </View>
  );

  return (
    <View class="pt-2" style={{ paddingLeft: safeArea().left + 12, paddingRight: safeArea().right + 12, paddingBottom: 8 }}>
      <View
        ref={(node) => {
          if (node) column.set(node);
        }}
        onLayout={(e) => {
          columnWidth.set(e.bounds.size.width);
          notifyThrowComposerLayout(throwSurface);
        }}
        testID="composer-column"
        class="pointer-events-auto relative"
      >
        {s.renderExtensionPrompt ? s.renderExtensionPrompt() : <ExtensionPrompt />}
        <If when={showFormResume() ? formDialog() : undefined}>
          {(dialog) => (
            <View testID="composer-form-resume" class="mb-2 flex-row items-center justify-between gap-2 overflow-hidden rounded-2xl corner-squircle border border-border bg-card px-3.5 py-2">
              <View class="min-w-0 flex-1 flex-row items-center gap-2">
                <Icon name="message" size={14} tone="brand-text" />
                <Text class="truncate text-sm text-muted-foreground">
                  {dialog().fields.length > 1
                    ? tf("{agent} is waiting on {fields} questions", "{agent} 正在等待回答 {fields} 个问题", { agent: dialog().agent, fields: dialog().fields.length })
                    : tf("{agent} is waiting for your answer", "{agent} 正在等待你的回答", { agent: dialog().agent })}
                </Text>
              </View>
              <BaseButton testID="question-resume" onPress={() => formDrafting.set(undefined)} class="h-7 shrink-0 flex-row items-center rounded-md corner-squircle bg-brand-soft px-2">
                <Text class="text-xs font-medium text-brand-text">{tr("Answer", "返回回答")}</Text>
              </BaseButton>
            </View>
          )}
        </If>
        <MobileSlashMenu menu={slash} agentName={s.agentName} onChoose={completeSlash} anchor={column()} width={columnWidth()} />
        <MobileDocMentionMenu menu={docMention} onChoose={chooseDocMention} anchor={column()} width={columnWidth()} />
        <If when={showFormTakeover() ? formDialog() : undefined} else={composerRow}>
          {(dialog) => formSurface(dialog())}
        </If>
        <MobileExtensionLines store={s} />
      </View>
    </View>
  );
}
