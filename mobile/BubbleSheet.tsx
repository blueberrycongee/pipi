import { platform, safeArea, Scroll, signal, Text, View } from "nsh";
import { Dialog } from "nsh/base";
import { activeLanguage, tr, tf } from "../lib/i18n";
import { hapticMedium, hapticSelection } from "../lib/layout";
import { formatPipTurnSummary } from "../lib/pip-status";
import { copyText } from "../store/app";
import {
  beginPipReply,
  messageInteraction,
  TAPBACKS,
  toggleTapback,
  type PipMessageSnapshot,
} from "../store/pip-interactions";
import { GlassButton } from "../ui/Glass";
import { Icon, type IconName } from "../ui/Icon";
import { FOCUS_RING, PRESS, PRESS_SCALE } from "../ui/styles";
import { bubbleReadingType, uiType } from "../ui/typography";

type MobileBubbleSheetMode = "actions" | "select";

interface MobileBubbleSheetState {
  message: PipMessageSnapshot;
  mode: MobileBubbleSheetMode;
}

const sheet = signal<MobileBubbleSheetState | undefined>(undefined);

/** The phone's active bubble action sheet; desktop never has one. */
export const mobileBubbleSheet = () => sheet();

/** Opens the touch-first bubble actions with the deliberate-press haptic. */
export function openMobileBubbleSheet(message: PipMessageSnapshot) {
  if (platform.desktop || sheet()?.message.displayId === message.displayId) return;
  hapticMedium();
  sheet.set({ message, mode: "actions" });
}

export function closeMobileBubbleSheet() {
  sheet.set(undefined);
}

function showTextSelection() {
  sheet.update((current) => (current ? { ...current, mode: "select" } : current));
}

function MobileBubbleActionRow(props: { icon?: IconName; label: string; testID: string; onPress: () => void }) {
  return (
    <View
      testID={props.testID}
      role="button"
      accessibilityLabel={props.label}
      onPress={props.onPress}
      class={`min-h-12 select-none flex-row items-center gap-3 rounded-2xl corner-squircle px-4 ${PRESS} ${PRESS_SCALE} ${FOCUS_RING} active:bg-accent`}
    >
      {props.icon ? <Icon name={props.icon} size={18} tone="muted-foreground" /> : null}
      <Text class="min-w-0 flex-1 text-[17px]/[22px] text-foreground">{props.label}</Text>
    </View>
  );
}

function MobileTapbackRow(props: { message: PipMessageSnapshot }) {
  const current = () => messageInteraction(props.message.scope, props.message.target)?.tapback;
  return (
    <View testID="mobile-bubble-tapback-row" class="flex-row items-center justify-between rounded-full border-[0.5px] border-hairline bg-secondary px-2 py-1.5">
      <Each of={TAPBACKS} key={(tapback) => tapback}>
        {(tapback) => (
          <View
            testID={`mobile-bubble-tapback-${tapback()}`}
            role="button"
            accessibilityLabel={tf("React {tapback}", "用 {tapback} 回应", { tapback: tapback() })}
            onPress={() => {
              hapticSelection();
              toggleTapback(props.message.scope, props.message.target, tapback());
              closeMobileBubbleSheet();
            }}
            class={`size-11 select-none items-center justify-center rounded-full ${PRESS} ${PRESS_SCALE} ${FOCUS_RING} ${current() === tapback() ? "bg-accent" : "active:bg-accent/70"}`}
          >
            <Text style={{ fontSize: 21, lineHeight: 25 }}>{tapback()}</Text>
          </View>
        )}
      </Each>
    </View>
  );
}

function MobileBubbleActions(props: { message: PipMessageSnapshot; text: string; onCopy: () => void; onReply: () => void }) {
  return (
    <View testID="mobile-bubble-actions" class="gap-4 px-4 pb-6 pt-1">
      <MobileTapbackRow message={props.message} />
      <View class="gap-1">
        <If when={Boolean(props.text)}>
          <MobileBubbleActionRow testID="mobile-bubble-copy" icon="copy" label={tr("Copy", "拷贝")} onPress={props.onCopy} />
        </If>
        <MobileBubbleActionRow testID="mobile-bubble-reply" icon="quote" label={tr("Reply", "回复")} onPress={props.onReply} />
        <If when={Boolean(props.message.turnMeta?.hasDetails && props.message.onToggleProcess)}>
          <MobileBubbleActionRow
            testID="pip-process-toggle"
            icon="thinking"
            label={(props.message.processOpen?.() ?? false) ? tr("Hide process", "收起过程") : tr("Show process", "查看过程")}
            onPress={() => {
              props.message.onToggleProcess?.();
              closeMobileBubbleSheet();
            }}
          />
        </If>
        <If when={Boolean(props.text)}>
          <MobileBubbleActionRow testID="mobile-bubble-select" label={tr("Select Text", "选择文本")} onPress={showTextSelection} />
        </If>
      </View>
    </View>
  );
}

function MobileBubbleTextSelection(props: { text: string }) {
  return (
    <Scroll testID="mobile-bubble-select-scroll" class="min-h-0 flex-1" contentClass="px-4 pb-8 pt-1" keyboardShouldPersistTaps="handled">
      <View testID="mobile-bubble-select-text" selectable class="rounded-2xl corner-squircle bg-secondary px-4 py-3">
        <Text class={`${bubbleReadingType()} text-foreground`}>{props.text}</Text>
      </View>
    </Scroll>
  );
}

/**
 * The phone's bubble menu: a native page sheet with the six tapbacks and only
 * the three thumb-frequency message actions. It is deliberately independent
 * from the desktop hover menu and sticker drawer.
 */
export function MobileBubbleSheetLayer() {
  if (platform.desktop) return null;
  const state = () => sheet();
  const message = () => state()?.message;
  const text = () => message()?.copyText || message()?.text || "";
  const turnSummary = () => formatPipTurnSummary(message()?.turnMeta, activeLanguage());
  const selecting = () => state()?.mode === "select";
  const close = () => closeMobileBubbleSheet();

  const copy = () => {
    const value = text();
    close();
    if (value) void copyText(value);
  };
  const reply = () => {
    const target = message();
    close();
    if (target) beginPipReply(target);
  };

  return (
    <Dialog
      open={state() !== undefined}
      onOpenChange={({ open }) => {
        if (!open) close();
      }}
      accessibilityLabel={selecting() ? tr("Select Text", "选择文本") : tr("Message actions", "消息操作")}
      presentation="pageSheet"
      detents={selecting() ? ["medium", "large"] : ["medium"]}
      grabber
      class="flex-1"
    >
      <View testID="mobile-bubble-sheet" class="min-h-0 flex-1" style={{ paddingLeft: safeArea().left, paddingRight: safeArea().right }}>
        <View class="flex-row items-center gap-2 px-4 pb-2 pt-5">
          <View class="min-w-0 flex-1">
            <Text class="text-lg font-semibold text-foreground" role="header">
              {selecting() ? tr("Select Text", "选择文本") : tr("Message actions", "消息操作")}
            </Text>
            <If when={!selecting() && Boolean(message()?.author)}>
              <Text class={`line-clamp-1 ${uiType("sm")} text-muted-foreground`}>{message()?.author ?? ""}</Text>
            </If>
            <If when={!selecting() && Boolean(turnSummary())}>
              <Text testID="pip-menu-turn-summary" class={`line-clamp-1 ${uiType("xs")} text-subtle`}>{turnSummary()}</Text>
            </If>
          </View>
          <GlassButton icon="x" size="sm" label={tr("Close", "关闭")} onPress={close} />
        </View>
        {message()
          ? selecting()
            ? <MobileBubbleTextSelection text={text()} />
            : <MobileBubbleActions message={message()!} text={text()} onCopy={copy} onReply={reply} />
          : null}
      </View>
    </Dialog>
  );
}
