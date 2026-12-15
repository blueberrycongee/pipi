import { cleanup, colorScheme, createAnimatedValue, effect, Image, keymap, Overlay, platform, reduceMotion, safeArea, Scroll, signal, Text, untracked, View, windowSize } from "nsh";
import type { JSX, ScrollEvent, ScrollRef, ViewRef } from "nsh";
import { conversationTime, validTimestamp } from "../lib/format";
import { activeLanguage, tr, tf } from "../lib/i18n";
import { chatStage, chatStagePadding, mobileUserBubbleCaps, pipBubbleCaps, SMS_USER_BUBBLE_CAPS, topBarHeight } from "../lib/layout";
import { computePipFocusCorridor, PIP_FOCUS_TAPBACK_WIDTH, type PipFocusCorridorGeometry } from "../lib/pip-focus-corridor";
import { edgeFadeMask } from "../lib/scroll-mask";
import { choosePipMenuPlacement, PIP_MENU_GAP, PIP_MENU_MARGIN } from "../lib/pip-menu-position";
import { formatPipTurnSummary } from "../lib/pip-status";
import { hasUserMarkdown } from "../lib/user-markdown";
import { Pip } from "../mascot/Pip";
import type { Mood } from "../mascot/geometry";
import { copyMessage, toast } from "../store/app";
import {
  addCustomStickerImage,
  addSticker,
  beginPipReply,
  clearPipLongPressFocus,
  clearPipReply,
  closePipMessageMenu,
  coverPipReplyOriginal,
  customStickers,
  messageInteraction,
  pipMessageMenu,
  pipLongPressTarget,
  pipReplyTarget,
  TAPBACKS,
  uncoverPipReplyOriginal,
  toggleTapback,
  type PipMessageMenuState,
  type PipLongPressTarget,
  type PipReplyTarget,
  type MessageStickerDraft,
} from "../store/pip-interactions";
import { Icon } from "../ui/Icon";
import { EASING } from "../ui/motion";
import { FOCUS_RING, GLASS_REGULAR, POPUP, PRESS, PRESS_SCALE, ROW } from "../ui/styles";

const TAPBACK_POPUP = POPUP.replace("rounded-xl", "rounded-full");
import { bubbleType, uiType } from "../ui/typography";
import { PipMessageAdornments, pipMenuNode, pipMessageNode } from "./PipAdornments";
import { personaHeaderClearance } from "./PersonaHeader";
import { BubbleTail } from "./PipPresence";
import { PipBubbleBlocks, type PipBubbleRow } from "./Prose";
import { UserMarkdown } from "./UserMarkdown";
import { beginMeasuredPipReply, faithfulFocusReplica, measurePipFocusFrame, primePipFocusMeasurement, registerPipFocusRoot } from "./pip-focus-measure";
export { beginMeasuredPipLongPressFocus, beginMeasuredPipReply } from "./pip-focus-measure";

function MenuItem(props: { icon?: "quote" | "image" | "copy" | "thinking"; label: string; testID: string; onPress: () => void; chevron?: boolean }) {
  return (
    <View
      testID={props.testID}
      role="button"
      accessibilityLabel={props.label}
      onPress={props.onPress}
      class={`${ROW} ${PRESS_SCALE} ${FOCUS_RING} select-none`}
    >
      {props.icon ? <Icon name={props.icon} size={14} tone="muted-foreground" /> : null}
      <Text class={`min-w-0 flex-1 truncate ${uiType("sm")} text-foreground`}>{props.label}</Text>
      {props.chevron ? <Icon name="chevronRight" size={12} tone="subtle" /> : null}
    </View>
  );
}

function TapbackRow(props: { menu: PipMessageMenuState; bare?: boolean }) {
  const current = () => messageInteraction(props.menu.scope, props.menu.target)?.tapback;
  return (
    <View testID="pip-tapback-row" class={`flex-row items-center justify-between gap-1 ${props.bare ? "" : "rounded-lg bg-background/28 px-1.5 py-1"}`}>
      <Each of={TAPBACKS} key={(tapback) => tapback}>
        {(tapback) => (
          <View
            testID={`pip-tapback-${tapback()}`}
            role="button"
            accessibilityLabel={tf("React {tapback}", "用 {tapback} 回应", {"tapback": tapback()})}
            onPress={() => {
              toggleTapback(props.menu.scope, props.menu.target, tapback());
              closePipMessageMenu();
            }}
            class={`size-8 select-none items-center justify-center rounded-full ${PRESS} ${PRESS_SCALE} ${FOCUS_RING} ${current() === tapback() ? "bg-accent" : "hover:bg-accent/70"}`}
          >
            <Text style={{ fontSize: 17, lineHeight: 20 }}>{tapback()}</Text>
          </View>
        )}
      </Each>
    </View>
  );
}

const PIP_STICKER_MOODS: Mood[] = ["happy", "idle", "think", "write", "work", "sleep", "error"];
const EMOJI_STICKERS = ["😀", "😂", "😍", "😘", "😎", "🥹", "😭", "😡", "🎉", "🔥", "✨", "👻", "💯", "🫶", "🙌", "👀"];

function StickerPanel(props: { menu: PipMessageMenuState; maxHeight?: number }) {
  const attach = (sticker: MessageStickerDraft) => {
    addSticker(props.menu.scope, props.menu.target, sticker);
    closePipMessageMenu();
  };
  const pickCustom = () => {
    void addCustomStickerImage()
      .then((sticker) => {
        if (sticker) attach({ kind: "image", path: sticker.path, ...(sticker.mimeType ? { mimeType: sticker.mimeType } : {}) });
      })
      .catch(() => toast("warning", tr("No image picker is available on this system.", "此系统没有可用的图片选择器。")));
  };
  return (
    <View testID="pip-sticker-panel" class="w-68 p-2">
      <Scroll class="w-full" style={props.maxHeight ? { maxHeight: props.maxHeight } : undefined}>
        <View class="gap-2">
          <Text class={`${uiType("2xs")} font-medium uppercase tracking-wide text-subtle`}>{tr("Pip", "Pip")}</Text>
          <View class="flex-row flex-wrap gap-1">
            <Each of={PIP_STICKER_MOODS} key={(mood) => mood}>
              {(mood) => (
                <View
                  testID={`pip-sticker-mood-${mood()}`}
                  role="button"
                  accessibilityLabel={tf("Add Pip {mood} sticker", "添加 Pip {mood} 贴纸", {"mood": mood()})}
                  onPress={() => attach({ kind: "pip", mood: mood() })}
                  class={`size-11 select-none items-center justify-center rounded-xl corner-squircle ${PRESS} ${PRESS_SCALE} ${FOCUS_RING} hover:bg-accent`}
                >
                  <Pip size={36} mood={mood()} still />
                </View>
              )}
            </Each>
          </View>
          <Text class={`${uiType("2xs")} font-medium uppercase tracking-wide text-subtle`}>{tr("Emoji", "表情")}</Text>
          <View class="flex-row flex-wrap gap-0.5">
            <Each of={EMOJI_STICKERS} key={(emoji) => emoji}>
              {(emoji) => (
                <View
                  testID={`pip-sticker-emoji-${emoji()}`}
                  role="button"
                  accessibilityLabel={tf("Add {emoji} sticker", "添加 {emoji} 贴纸", {"emoji": emoji()})}
                  onPress={() => attach({ kind: "emoji", emoji: emoji() })}
                  class={`size-9 select-none items-center justify-center rounded-lg corner-squircle ${PRESS} ${PRESS_SCALE} ${FOCUS_RING} hover:bg-accent`}
                >
                  <Text style={{ fontSize: 24, lineHeight: 28 }}>{emoji()}</Text>
                </View>
              )}
            </Each>
          </View>
          <View class="flex-row items-center justify-between gap-2 pt-0.5">
            <Text class={`${uiType("2xs")} font-medium uppercase tracking-wide text-subtle`}>{tr("Custom", "自定义")}</Text>
            <View
              testID="pip-sticker-add-custom"
              role="button"
              accessibilityLabel={tr("Add image sticker", "添加图片贴纸")}
              onPress={pickCustom}
              class={`h-7 select-none flex-row items-center gap-1 rounded-md corner-squircle px-2 ${PRESS} ${PRESS_SCALE} ${FOCUS_RING} hover:bg-accent`}
            >
              <Icon name="plus" size={12} tone="muted-foreground" />
              <Text class={`${uiType("xs")} text-muted-foreground`}>{tr("Add…", "添加…")}</Text>
            </View>
          </View>
          <If when={customStickers().length > 0}>
            <View class="flex-row flex-wrap gap-1.5">
              <Each of={customStickers()} key={(sticker) => sticker.id}>
                {(sticker) => (
                  <View
                    testID="pip-custom-sticker-choice"
                    role="button"
                    accessibilityLabel={sticker().name}
                    onPress={() => attach({ kind: "image", path: sticker().path, ...(sticker().mimeType ? { mimeType: sticker().mimeType } : {}) })}
                    class={`size-11 select-none overflow-hidden rounded-xl corner-squircle border-[0.5px] border-hairline ${PRESS} ${PRESS_SCALE} ${FOCUS_RING}`}
                  >
                    <Image src={sticker().path} class="size-full" style={{ objectFit: "cover" }} />
                  </View>
                )}
              </Each>
            </View>
          </If>
        </View>
      </Scroll>
    </View>
  );
}

/** The persona bubble menu: Liquid Glass, neutral selection, tapbacks on top. */
export function PipMessageMenuLayer() {
  const panel = signal<"menu" | "stickers">("menu");
  const opacity = createAnimatedValue(0);
  const scale = createAnimatedValue(0.96);
  const root = signal<ViewRef | undefined>(undefined);
  const frame = signal<{ x: number; y: number; width: number; height: number } | undefined>(undefined);
  const overlayRoom = signal<number | undefined>(undefined);
  let exitTimer: ReturnType<typeof setTimeout> | undefined;
  const shown = signal<PipMessageMenuState | undefined>(undefined);

  const measure = async () => {
    const node = untracked(root);
    if (!node) return;
    const m = await node.measure().catch(() => undefined);
    if (m) frame.set({ x: m.pagePosition.x, y: m.pagePosition.y, width: m.bounds.size.width, height: m.bounds.size.height });
  };

  effect(() => {
    windowSize();
    if (!root()) return;
    void measure();
  });

  effect(() => {
    const open = pipMessageMenu();
    untracked(() => {
      clearTimeout(exitTimer);
      if (open) {
        const alreadyShown = shown() !== undefined;
        shown.set(open);
        panel.set("menu");
        overlayRoom.set(undefined);
        void measure();
        void primePipFocusMeasurement(open, "reply");
        void opacity.stop();
        void scale.stop();
        if (reduceMotion()) {
          opacity.set(1);
          scale.set(1);
        } else {
          if (!alreadyShown) {
            opacity.set(0);
            scale.set(0.96);
          }
          void opacity.timing(1, { duration: 140, easing: EASING.entrance });
          void scale.spring(1, { stiffness: 420, damping: 30, mass: 0.9 });
        }
      } else {
        void opacity.stop();
        void scale.stop();
        if (reduceMotion()) {
          opacity.set(0);
          scale.set(0.96);
          shown.set(undefined);
          panel.set("menu");
          return;
        }
        void opacity.timing(0, { duration: 110, easing: EASING.exit });
        exitTimer = setTimeout(() => {
          shown.set(undefined);
          panel.set("menu");
        }, 126);
      }
    });
  });
  effect(() => {
    if (!pipMessageMenu()) return;
    cleanup(keymap.bind("escape", closePipMessageMenu, { when: "always" }));
  });
  cleanup(() => {
    clearTimeout(exitTimer);
    void opacity.stop();
    void scale.stop();
  });

  const pane = () => frame() ?? { x: 0, y: 0, width: windowSize().width, height: windowSize().height };
  const placement = () => {
    const menu = shown();
    if (!menu) return "right" as const;
    if (!menu.anchor) return menu.side === "right" ? ("left" as const) : ("right" as const);
    if (menu.tapbackOnly) {
      const height = 52;
      const topRoom = menu.anchor.y - pane().y;
      const bottomRoom = pane().y + pane().height - (menu.anchor.y + menu.anchor.height);
      const topFits = menu.anchor.y - PIP_MENU_GAP - height >= pane().y + topBarHeight() + personaHeaderClearance();
      const bottomFits = menu.anchor.y + menu.anchor.height + PIP_MENU_GAP + height <= pane().y + pane().height - PIP_MENU_MARGIN;
      if (topFits) return "top" as const;
      if (bottomFits) return "bottom" as const;
      return topRoom >= bottomRoom ? ("top" as const) : ("bottom" as const);
    }
    return choosePipMenuPlacement({ bubble: menu.anchor, pane: pane(), side: menu.side });
  };
  const anchor = () => {
    const menu = shown();
    if (!menu) return undefined;
    const node = pipMenuNode(menu.displayId) ?? pipMessageNode(menu.displayId);
    if (node) return node;
    if (!menu.anchor) return { x: menu.x, y: menu.y };
    return {
      origin: { x: menu.anchor.x, y: menu.anchor.y },
      size: { width: menu.anchor.width, height: menu.anchor.height },
    };
  };
  const transformOrigin = () =>
    ({
      top: "center bottom",
      bottom: "center top",
      left: "right center",
      right: "left center",
    })[placement()];
  const stickerScrollHeight = () => {
    const room = overlayRoom();
    return room === undefined ? undefined : Math.max(32, Math.floor(room - 30));
  };
  const menuTime = () => {
    const ts = validTimestamp(shown()?.at);
    return ts !== undefined ? conversationTime(ts, Date.now(), activeLanguage()) : "";
  };
  const turnSummary = () => formatPipTurnSummary(shown()?.turnMeta, activeLanguage());

  return (
    <View ref={(node: ViewRef | undefined) => root.set(node)} class="pointer-events-none absolute inset-0 z-40">
      {shown() ? (
        <Overlay
          anchor={anchor()}
          placement={placement()}
          align="center"
          offset={PIP_MENU_GAP}
          margin={PIP_MENU_MARGIN}
          onPressOutside={closePipMessageMenu}
          onCancel={closePipMessageMenu}
          onPosition={(e) => overlayRoom.set(e.available.height)}
        >
          <View
            testID="pip-message-menu"
            class={`${pipMessageMenu() ? "pointer-events-auto" : "pointer-events-none"} ${shown()?.tapbackOnly ? `${TAPBACK_POPUP} p-1` : `${POPUP} p-1.5`}`}
            style={{ ...GLASS_REGULAR, opacity, transform: [{ scale }], transformOrigin: transformOrigin() }}
          >
            {shown()!.tapbackOnly ? (
              <View testID="pip-tapback-capsule">
                <TapbackRow menu={shown()!} bare />
              </View>
            ) : panel() === "stickers" ? (
              <StickerPanel menu={shown()!} maxHeight={stickerScrollHeight()} />
            ) : (
              <View class="w-60 gap-1">
                <TapbackRow menu={shown()!} />
                <MenuItem testID="pip-menu-reply" icon="quote" label={tr("Reply…", "回复…")} onPress={() => void beginMeasuredPipReply(shown()!)} />
                <MenuItem testID="pip-menu-stickers" icon="image" label={tr("Add Sticker…", "附加贴纸…")} chevron onPress={() => panel.set("stickers")} />
                <MenuItem
                  testID="pip-menu-copy"
                  icon="copy"
                  label={tr("Copy", "拷贝")}
                  onPress={() => {
                    void copyMessage(shown()!.copyText || shown()!.text);
                    closePipMessageMenu();
                  }}
                />
                <If when={Boolean(shown()!.turnMeta?.hasDetails && shown()!.onToggleProcess)}>
                  <MenuItem
                    testID="pip-process-toggle"
                    icon="thinking"
                    label={(shown()!.processOpen?.() ?? false) ? tr("Hide process", "收起过程") : tr("Show process", "查看过程")}
                    onPress={() => {
                      shown()!.onToggleProcess?.();
                      closePipMessageMenu();
                    }}
                  />
                </If>
                <If when={Boolean(menuTime() || turnSummary())}>
                  <View class="mt-0.5 gap-0.5 border-t-[0.5px] border-hairline px-2 pb-0.5 pt-1.5">
                    <If when={menuTime()}>
                      {(time) => (
                        <Text testID="pip-menu-time" class={`${uiType("2xs")} tabular-nums text-subtle`}>
                          {time()}
                        </Text>
                      )}
                    </If>
                    <If when={turnSummary()}>
                      {(summary) => (
                        <Text testID="pip-menu-turn-summary" class={`truncate ${uiType("2xs")} text-subtle`}>
                          {summary()}
                        </Text>
                      )}
                    </If>
                  </View>
                </If>
              </View>
            )}
          </View>
        </Overlay>
      ) : null}
    </View>
  );
}

function FocusUserImages(props: { target: PipFocusTarget }) {
  const images = props.target.imageBlocks ?? [];
  const missing = Math.max(0, props.target.images - images.length);
  if (!images.length && !missing) return null;
  return (
    <View class="max-w-full flex-row flex-wrap justify-end gap-1.5">
      {images.map((image) => (
        <View class="relative size-18 shrink-0 overflow-hidden rounded-xl corner-squircle bg-secondary">
          <Image src={`data:${image.mimeType};base64,${image.data}`} class="size-full" style={{ objectFit: "cover" }} />
          <View class="pointer-events-none absolute inset-0 rounded-xl corner-squircle border-[0.5px] border-hairline-hover" />
        </View>
      ))}
      {missing > 0 ? (
        <View class="size-18 shrink-0 items-center justify-center gap-1 rounded-xl corner-squircle border-[0.5px] border-hairline bg-secondary/70">
          <Icon name="image" size={16} tone="muted-foreground" />
          <Text class={`${uiType("xs")} text-muted-foreground`}>+{missing}</Text>
        </View>
      ) : null}
    </View>
  );
}

type PipFocusTarget = PipReplyTarget | PipLongPressTarget;

interface FocusScrollProps {
  active: () => boolean;
  height: () => number;
  maskImage: () => string | undefined;
  initialScrollY: () => number;
  scrollTestID: string;
  registerScroll: (ref: ScrollRef | undefined) => void;
  onScroll: (e: ScrollEvent) => void;
  onContentLayout: (part: string, height: number) => void;
}

interface FocusIds {
  bubble: string;
  textBubble: string;
}

function focusPipRow(target: PipFocusTarget): PipBubbleRow {
  return {
    kind: "pip-bubble",
    id: `focus:${target.displayId}`,
    rowId: target.rowId,
    bubbleIndex: 0,
    first: target.first ?? true,
    last: target.last ?? true,
    blocks: target.blocks ?? [],
    ...(target.footnotes?.length ? { footnotes: target.footnotes } : {}),
    copyText: target.copyText ?? target.text,
    fullText: target.fullText ?? target.copyText ?? target.text,
    wide: Boolean(target.wide),
    ...(target.mediaOnly ? { mediaOnly: true } : {}),
    pip: { lead: target.first ?? true, tail: target.last ?? true, indent: true, fullText: target.fullText ?? target.copyText ?? target.text },
  };
}

function pipRadius(target: PipFocusTarget) {
  const first = target.first ?? true;
  const last = target.last ?? true;
  if (first && last) return "rounded-[18px] rounded-bl-[5px]";
  if (first) return "rounded-[18px] rounded-bl-[6px]";
  if (last) return "rounded-[18px] rounded-tl-[6px] rounded-bl-[5px]";
  return "rounded-[18px] rounded-l-[6px]";
}

function userRadius(target: PipFocusTarget) {
  const first = target.first ?? true;
  const last = target.last ?? true;
  if (first && last) return "rounded-[18px] rounded-br-[5px]";
  if (first) return "rounded-[18px] rounded-br-[6px]";
  if (last) return "rounded-[18px] rounded-tr-[6px] rounded-br-[5px]";
  return "rounded-[18px] rounded-r-[6px]";
}

/** The deepening contact shadow is the lift's mass cue; its opacity is the shared lift clock. */
function FocusLiftShadow(props: { radius: string; tone: "brand" | "sms-incoming"; lift: ReturnType<typeof createAnimatedValue>; testID?: string }) {
  const shadow = () =>
    colorScheme() === "dark"
      ? "0 14px 34px rgb(0 0 0 / 0.52), 0 3px 10px rgb(0 0 0 / 0.34)"
      : "0 12px 30px rgb(0 0 0 / 0.18), 0 3px 9px rgb(0 0 0 / 0.10)";
  return (
    <View
      testID={props.testID}
      class={`pointer-events-none absolute inset-0 ${props.radius} corner-squircle ${props.tone === "brand" ? "bg-brand" : "bg-sms-incoming"}`}
      style={{ opacity: props.lift, boxShadow: shadow() }}
    />
  );
}

function FocusScrolledContent(props: {
  clipClass: string;
  contentClass: string;
  part: string;
  scroll: FocusScrollProps;
  children: JSX.Element;
}) {
  const layout = (e: { bounds: { size: { height: number } } }) => props.scroll.onContentLayout(props.part, e.bounds.size.height);
  const direct = (
    <View class={props.contentClass} onLayout={layout}>
      {props.children}
    </View>
  );
  return (
    <If when={props.scroll.active()} else={direct}>
      <View
        testID={`${props.scroll.scrollTestID}-clip`}
        class={`overflow-hidden ${props.clipClass}`}
        style={{ height: props.scroll.height(), maskImage: props.scroll.maskImage() }}
      >
        <Scroll
          ref={(ref: ScrollRef | undefined) => props.scroll.registerScroll(ref)}
          testID={props.scroll.scrollTestID}
          class="w-full"
          style={{ height: props.scroll.height() }}
          scrollEventThrottle={16}
          smoothWheel
          bounces
          contentOffset={{ y: props.scroll.initialScrollY() }}
          onScroll={props.scroll.onScroll}
        >
          <View class={props.contentClass} onLayout={layout}>
            {props.children}
          </View>
        </Scroll>
      </View>
    </If>
  );
}

function FocusPipBubble(props: { target: PipFocusTarget; lift: ReturnType<typeof createAnimatedValue>; scroll: FocusScrollProps; ids: FocusIds }) {
  const row = focusPipRow(props.target);
  // The live bubble's two caps (`PipBubbleView`), so the replica stands exactly over it.
  const caps = pipBubbleCaps(Boolean(props.target.wide || props.target.mediaOnly));
  if (props.target.mediaOnly) {
    return (
      <View class={`pointer-events-none ${caps[0]}`}>
        <View testID={props.ids.bubble} class={`pointer-events-auto relative ${caps[1]}`}>
          <PipMessageAdornments scope={props.target.scope} target={props.target.target} side="left" />
          <FocusScrolledContent clipClass="" contentClass="" part="body" scroll={props.scroll}>
            <PipBubbleBlocks row={row} />
          </FocusScrolledContent>
        </View>
      </View>
    );
  }
  const radius = pipRadius(props.target);
  const pad = (props.target.blocks?.length ?? 0) > 1 || props.target.wide ? "px-3.5 py-2.5" : "px-3.5 py-[7px]";
  return (
    <View class={`pointer-events-none ${caps[0]}`}>
      <View testID={props.ids.bubble} class={`pointer-events-auto relative ${caps[1]} ${radius} corner-squircle bg-sms-incoming`} selectable>
        <FocusLiftShadow testID={props.ids.textBubble} radius={radius} tone="sms-incoming" lift={props.lift} />
        <PipMessageAdornments scope={props.target.scope} target={props.target.target} side="left" />
        {(props.target.tail ?? props.target.last ?? true) ? <BubbleTail side="left" tone="sms-incoming" /> : null}
        <FocusScrolledContent clipClass={`${radius} corner-squircle`} contentClass={pad} part="body" scroll={props.scroll}>
          <PipBubbleBlocks row={row} />
        </FocusScrolledContent>
      </View>
    </View>
  );
}

function FocusUserBubble(props: { target: PipFocusTarget; lift: ReturnType<typeof createAnimatedValue>; scroll: FocusScrollProps; ids: FocusIds }) {
  const radius = userRadius(props.target);
  const images = () => (props.target.imageBlocks?.length ?? 0) > 0 || props.target.images > 0;
  const rich = () => Boolean(props.target.text && hasUserMarkdown(props.target.text));
  return (
    <View testID={props.ids.bubble} class="pointer-events-none max-w-full items-end gap-1.5">
      <If when={images()}>
        <View class="pointer-events-auto" onLayout={(e) => props.scroll.onContentLayout("images", e.bounds.size.height)}>
          <FocusUserImages target={props.target} />
        </View>
      </If>
      {props.target.text ? (
        <View testID={props.ids.textBubble} class={`pointer-events-auto relative max-w-full ${radius} corner-squircle bg-brand`} selectable>
          <FocusLiftShadow radius={radius} tone="brand" lift={props.lift} />
          <PipMessageAdornments scope={props.target.scope} target={props.target.target} side="right" />
          {(props.target.tail ?? props.target.last ?? true) ? <BubbleTail side="right" tone="brand" /> : null}
          <FocusScrolledContent clipClass={`${radius} corner-squircle`} contentClass="gap-1.5 px-3.5 py-[7px]" part="text" scroll={props.scroll}>
            <View>
              <If
                when={rich()}
                else={<Text class={`${bubbleType()} text-brand-foreground`}>{props.target.text}</Text>}
              >
                <UserMarkdown text={props.target.text} tone="brand" rowId={props.target.rowId} interactive={false} />
              </If>
            </View>
          </FocusScrolledContent>
        </View>
      ) : null}
    </View>
  );
}

function FocusReplyLayout(props: { target: PipFocusTarget; lift: ReturnType<typeof createAnimatedValue>; frame?: ReplyFrame; scroll: FocusScrollProps; ids: FocusIds }) {
  const pad = () => {
    const box = props.frame;
    if (!box) return undefined;
    return props.target.side === "left"
      ? Math.max(0, Math.round(box.x))
      : Math.max(0, Math.round(box.paneWidth - (box.x + box.width)));
  };
  const outerClass = () => `pointer-events-none ${pad() === undefined ? chatStagePadding(true) : ""}`.trim();
  const outerStyle = () => {
    const p = pad();
    return p === undefined ? undefined : { paddingLeft: p, paddingRight: p };
  };
  if (props.target.side === "left") {
    return (
      <View class={outerClass()} style={outerStyle()}>
        <View class={`pointer-events-none ${chatStage(true)}`}>
          <View class="pointer-events-none min-w-0 items-start">
            <FocusPipBubble target={props.target} lift={props.lift} scroll={props.scroll} ids={props.ids} />
          </View>
        </View>
      </View>
    );
  }
  const userCaps = () =>
    platform.desktop ? SMS_USER_BUBBLE_CAPS : mobileUserBubbleCaps(Boolean(props.target.images || props.target.imageBlocks?.length));
  return (
    <View class={outerClass()} style={outerStyle()}>
      <View class={`pointer-events-none ${chatStage(true)}`}>
        <View class="pointer-events-none">
          <View class="pointer-events-none items-end">
            <View class={`pointer-events-none ${userCaps()[0]}`}>
              <View class={`pointer-events-none ${userCaps()[1]} items-end gap-1.5`}>
                <FocusUserBubble target={props.target} lift={props.lift} scroll={props.scroll} ids={props.ids} />
              </View>
            </View>
          </View>
        </View>
      </View>
    </View>
  );
}

interface ReplyFrame {
  x: number;
  y: number;
  width: number;
  height: number;
  paneWidth: number;
  paneHeight?: number;
}

const FOCUS_SPRING = { stiffness: 360, damping: 32, mass: 0.92 };
const FOCUS_TAPBACK_SPRING = { stiffness: 440, damping: 28, mass: 0.85 };
const FOCUS_FROST_MS = 200;
const FOCUS_HOME_MS = 280;
const FOCUS_EXIT_FROST_DELAY_MS = 100;
const FOCUS_EXIT_FROST_MS = 180;
const FOCUS_OVERFLOW_FADE_MS = 160;
const FOCUS_TAPBACK_DELAY_MS = 40;
const FOCUS_SCROLL_PART_GAP = 6;

function focusModeConfig(mode: "reply" | "longPress") {
  return mode === "reply"
    ? {
        target: pipReplyTarget,
        clear: clearPipReply,
        zClass: "z-[6]",
        prefix: "pip-reply",
      }
    : {
        target: pipLongPressTarget,
        clear: clearPipLongPressFocus,
        zClass: "z-[35]",
        prefix: "pip-longpress",
      };
}

function FocusTapbackCapsule(props: {
  target: PipFocusTarget;
  geometry: () => PipFocusCorridorGeometry | undefined;
  opacity: ReturnType<typeof createAnimatedValue>;
  scale: ReturnType<typeof createAnimatedValue>;
  translateY: ReturnType<typeof createAnimatedValue>;
  onWidth: (width: number) => void;
}) {
  const current = () => messageInteraction(props.target.scope, props.target.target)?.tapback;
  return (
    <View
      testID="pip-tapback-capsule"
      class={`absolute ${TAPBACK_POPUP} p-1`}
      style={{
        left: props.geometry()?.tapbackX ?? 0,
        top: props.geometry()?.tapbackTop ?? 0,
        ...GLASS_REGULAR,
        opacity: props.opacity,
        transformOrigin: "center bottom",
        transform: [{ translateY: props.translateY }, { scale: props.scale }],
      }}
      onLayout={(e) => props.onWidth(e.bounds.size.width)}
    >
      <View testID="pip-focus-tapback-row" class="flex-row items-center justify-between gap-1">
        <Each of={TAPBACKS} key={(tapback) => tapback}>
          {(tapback) => (
            <View
              testID={`pip-tapback-${tapback()}`}
              role="button"
              accessibilityLabel={tf("React {tapback}", "用 {tapback} 回应", {"tapback": tapback()})}
              onPress={() => {
                toggleTapback(props.target.scope, props.target.target, tapback());
                clearPipLongPressFocus();
              }}
              class={`size-8 select-none items-center justify-center rounded-full ${PRESS} ${PRESS_SCALE} ${FOCUS_RING} ${current() === tapback() ? "bg-accent" : "hover:bg-accent/70"}`}
            >
              <Text style={{ fontSize: 17, lineHeight: 20 }}>{tapback()}</Text>
            </View>
          )}
        </Each>
      </View>
    </View>
  );
}

/** Shared Apple Messages focus stage for reply and long-press: corridor clamping, lift, internal scrolling, and frost. */
export function PipMessageFocusLayer(props: { mode: "reply" | "longPress"; track?: () => number; bottomClearance?: () => number }) {
  const config = focusModeConfig(props.mode);
  const shown = signal<PipFocusTarget | undefined>(undefined);
  const frame = signal<ReplyFrame | undefined>(undefined);
  const naturalParts = signal<Record<string, number>>({});
  const scrollY = signal(0);
  const innerScroll = signal<ScrollRef | undefined>(undefined);
  const tapbackWidth = signal<number | undefined>(undefined);
  const frost = createAnimatedValue(0);
  const lift = createAnimatedValue(0);
  const shift = createAnimatedValue(0);
  const scale = createAnimatedValue(1);
  const departOpacity = createAnimatedValue(1);
  const tapbackOpacity = createAnimatedValue(0);
  const tapbackScale = createAnimatedValue(0.86);
  const tapbackY = createAnimatedValue(6);
  const root = signal<ViewRef | undefined>(undefined);
  let exitTimer: ReturnType<typeof setTimeout> | undefined;
  let tapbackTimer: ReturnType<typeof setTimeout> | undefined;
  let measuring = false;
  let measureDirty = false;
  let geometryKey = "";
  let scrollAnchorKey = "";
  let shiftOffset = 0;
  let shiftRun = 0;
  let shiftNaturalY: number | undefined;
  let shiftRawY: number | undefined;

  const currentTarget = () => shown() ?? config.target();

  const measuredNaturalHeight = () => {
    const parts = naturalParts();
    const values = Object.values(parts).filter((height) => height > 0);
    if (!values.length) return undefined;
    const gaps = Math.max(0, values.length - 1) * FOCUS_SCROLL_PART_GAP;
    return values.reduce((sum, height) => sum + height, 0) + gaps;
  };

  const geometry = () => {
    const box = frame();
    const target = shown();
    if (!box || !target) return undefined;
    return computePipFocusCorridor({
      mode: props.mode,
      paneWidth: box.paneWidth,
      paneHeight: box.paneHeight ?? windowSize().height,
      rawX: box.x,
      rawY: box.y,
      rawWidth: box.width,
      rawHeight: box.height,
      naturalHeight: measuredNaturalHeight() ?? box.height,
      topChromeBottom: topBarHeight(),
      safeAreaTop: safeArea().top,
      composerFootHeight: props.bottomClearance?.() ?? 0,
      bottomSafeArea: safeArea().bottom,
      desktop: platform.desktop,
      side: target.side,
      tapbackWidth: tapbackWidth() ?? PIP_FOCUS_TAPBACK_WIDTH,
    });
  };

  const noteNaturalPart = (part: string, height: number) => {
    if (!Number.isFinite(height) || height <= 0) return;
    const parts = untracked(naturalParts);
    if (Math.abs((parts[part] ?? 0) - height) <= 0.5) return;
    naturalParts.set({ ...parts, [part]: height });
  };

  const requestMeasure = (target: PipFocusTarget) => {
    if (measuring) {
      measureDirty = true;
      return;
    }
    measuring = true;
    void measurePipFocusFrame(target, props.mode).then((next) => {
      measuring = false;
      const current = currentTarget();
      if (next && current?.displayId === target.displayId) {
        frame.set(next);
        if (faithfulFocusReplica(target)) coverPipReplyOriginal(target.displayId);
      }
      if (measureDirty) {
        measureDirty = false;
        if (current) requestMeasure(current);
      }
    });
  };

  const runShiftTo = (total: number) => {
    const mine = ++shiftRun;
    if (reduceMotion()) {
      shiftOffset = 0;
      shift.setOffset(0);
      shift.set(total);
      return;
    }
    void shift.spring(total - shiftOffset, FOCUS_SPRING).then(({ finished }) => {
      if (!finished || mine !== shiftRun || !shiftOffset) return;
      shift.flattenOffset();
      shiftOffset = 0;
    });
  };

  const stopMotion = () => {
    shiftRun++;
    void frost.stop();
    void lift.stop();
    void shift.stop();
    void scale.stop();
    void departOpacity.stop();
    void tapbackOpacity.stop();
    void tapbackScale.stop();
    void tapbackY.stop();
  };

  const finishExit = (leaving: PipFocusTarget) => {
    uncoverPipReplyOriginal(leaving.displayId);
    shown.set(undefined);
    frame.set(undefined);
    naturalParts.set({});
    innerScroll.set(undefined);
    scrollY.set(0);
    tapbackWidth.set(undefined);
    geometryKey = "";
    scrollAnchorKey = "";
    shiftOffset = 0;
    shiftNaturalY = undefined;
    shiftRawY = undefined;
    shift.setOffset(0);
    shift.set(0);
  };

  const driveGeometry = (next: PipFocusCorridorGeometry) => {
    if (!next.overflowing) {
      const key = `direct:${next.deltaY.toFixed(2)}:${next.liftScale.toFixed(3)}`;
      if (key === geometryKey) return;
      geometryKey = key;
      shiftOffset = 0;
      shiftNaturalY = undefined;
      shiftRawY = undefined;
      shift.setOffset(0);
      if (reduceMotion()) {
        shift.set(next.deltaY);
        scale.set(next.liftScale);
        lift.set(1);
        return;
      }
      void shift.spring(next.deltaY, FOCUS_SPRING);
      void scale.spring(next.liftScale, FOCUS_SPRING);
      void lift.spring(1, FOCUS_SPRING);
      return;
    }
    const rawY = frame()?.y ?? next.targetY - next.deltaY;
    const key = `flip:${next.targetY.toFixed(2)}:${rawY.toFixed(2)}:${next.liftScale.toFixed(3)}`;
    const first = shiftNaturalY === undefined || shiftRawY === undefined;
    if (!first && key === geometryKey) return;
    const targetMoved = first ? 0 : next.targetY - (shiftNaturalY ?? next.targetY);
    const rawMoved = first ? 0 : rawY - (shiftRawY ?? rawY);
    const inheritedMoved = Math.abs(targetMoved - rawMoved) <= 0.5 ? targetMoved : 0;
    const retargetMoved = targetMoved - inheritedMoved;
    geometryKey = key;
    shiftNaturalY = next.targetY;
    shiftRawY = rawY;
    if (reduceMotion()) {
      shiftOffset = 0;
      shift.setOffset(0);
      shift.set(0);
      scale.set(next.liftScale);
      lift.set(1);
      return;
    }
    if (first) {
      shift.set(0);
      shiftOffset = -next.deltaY;
      shift.setOffset(shiftOffset);
      runShiftTo(0);
    } else if (Math.abs(retargetMoved) > 0.5) {
      shiftOffset -= retargetMoved;
      shift.setOffset(shiftOffset);
      runShiftTo(0);
    }
    void scale.spring(next.liftScale, FOCUS_SPRING);
    void lift.spring(1, FOCUS_SPRING);
  };

  const armTapbackEntrance = (alreadyMounted: boolean) => {
    clearTimeout(tapbackTimer);
    if (props.mode !== "longPress") return;
    void tapbackOpacity.stop();
    void tapbackScale.stop();
    void tapbackY.stop();
    if (reduceMotion()) {
      tapbackOpacity.set(1);
      tapbackScale.set(1);
      tapbackY.set(0);
      return;
    }
    if (!alreadyMounted) {
      tapbackOpacity.set(0);
      tapbackScale.set(0.86);
      tapbackY.set(6);
    }
    tapbackTimer = setTimeout(() => {
      tapbackTimer = undefined;
      void tapbackOpacity.timing(1, { duration: 130, easing: EASING.entrance });
      void tapbackScale.spring(1, FOCUS_TAPBACK_SPRING);
      void tapbackY.spring(0, FOCUS_TAPBACK_SPRING);
    }, FOCUS_TAPBACK_DELAY_MS);
  };

  effect(() => {
    const target = config.target();
    untracked(() => {
      clearTimeout(exitTimer);
      clearTimeout(tapbackTimer);
      if (target) {
        const prior = shown();
        if (prior && prior.displayId !== target.displayId) uncoverPipReplyOriginal(prior.displayId);
        const alreadyMounted = prior !== undefined;
        shown.set(target);
        frame.set(target.initialFrame);
        naturalParts.set({});
        innerScroll.set(undefined);
        scrollY.set(0);
        tapbackWidth.set(undefined);
        geometryKey = "";
        scrollAnchorKey = "";
        shiftOffset = 0;
        shiftNaturalY = undefined;
        shiftRawY = undefined;
        shift.setOffset(0);
        shift.set(0);
        departOpacity.set(1);
        requestMeasure(target);
        stopMotion();
        if (reduceMotion()) {
          frost.set(1);
          lift.set(1);
        } else {
          if (!alreadyMounted) {
            frost.set(0);
            lift.set(0);
            scale.set(1);
          }
          void frost.timing(1, { duration: FOCUS_FROST_MS, easing: EASING.entrance });
        }
        armTapbackEntrance(alreadyMounted);
      } else if (shown()) {
        const leaving = shown()!;
        const exitGeometry = geometry();
        stopMotion();
        if (reduceMotion()) {
          frost.set(0);
          lift.set(0);
          shift.set(0);
          scale.set(1);
          departOpacity.set(1);
          finishExit(leaving);
        } else if (exitGeometry?.overflowing) {
          const unmoved = Math.abs(scrollY() - exitGeometry.initialScrollY) <= 4;
          if (unmoved) {
            void lift.timing(0, { duration: FOCUS_FROST_MS, easing: EASING.exit });
            void frost.timing(0, { duration: FOCUS_FROST_MS, easing: EASING.exit });
            exitTimer = setTimeout(() => finishExit(leaving), FOCUS_FROST_MS + 16);
          } else {
            void scale.timing(0.985, { duration: FOCUS_OVERFLOW_FADE_MS, easing: EASING.exit });
            void departOpacity.timing(0, { duration: FOCUS_OVERFLOW_FADE_MS, easing: EASING.exit });
            void lift.timing(0, { duration: FOCUS_OVERFLOW_FADE_MS, easing: EASING.exit });
            void frost.timing(0, { duration: FOCUS_OVERFLOW_FADE_MS + 20, easing: EASING.exit });
            exitTimer = setTimeout(() => finishExit(leaving), FOCUS_OVERFLOW_FADE_MS + 20);
          }
        } else {
          // The reverse relay: the mass comes home first; only then does the frost lift.
          void shift.spring(0, FOCUS_SPRING);
          void scale.spring(1, FOCUS_SPRING);
          void lift.spring(0, FOCUS_SPRING);
          void frost.timing(0, { duration: FOCUS_EXIT_FROST_MS, delay: FOCUS_EXIT_FROST_DELAY_MS, easing: EASING.exit });
          exitTimer = setTimeout(() => finishExit(leaving), FOCUS_HOME_MS + 16);
        }
      }
    });
  });

  // Scroll, streaming growth, folding, and pane resizing all re-read the original's frame;
  // one in flight at a time, with the latest event replayed — a tracker, not a retry ladder.
  effect(() => {
    props.track?.();
    const target = shown();
    if (!target) return;
    untracked(() => requestMeasure(target));
  });

  // Corridor movement is reactive: composer growth, pane resizing, and the replica's
  // measured natural height retarget the same spring rather than restarting the stage.
  effect(() => {
    const next = geometry();
    const active = shown();
    if (!next || !active || !config.target()) return;
    untracked(() => driveGeometry(next));
  });

  // Anchor the inner scroll once the expanded natural height is known. This is the
  // zero-eye-travel step: the lines visible in the original row remain visible here.
  effect(() => {
    const next = geometry();
    const scroller = innerScroll();
    const active = shown();
    const natural = measuredNaturalHeight();
    if (!next?.overflowing || !scroller || !active || natural === undefined) return;
    untracked(() => {
      const key = `${active.displayId}:${Math.round(natural)}`;
      if (scrollAnchorKey === key) return;
      scrollAnchorKey = key;
      scrollY.set(next.initialScrollY);
      scroller.scrollTo({ y: next.initialScrollY, animated: false });
    });
  });

  effect(() => {
    if (!config.target()) return;
    cleanup(keymap.bind("escape", config.clear, { when: "always" }));
  });
  cleanup(() => {
    clearTimeout(exitTimer);
    clearTimeout(tapbackTimer);
    registerPipFocusRoot(props.mode, undefined);
    stopMotion();
  });

  const target = () => shown();
  const scrollProps = () => ({
    active: () => Boolean(geometry()?.overflowing),
    height: () => geometry()?.targetHeight ?? 0,
    maskImage: () => {
      const next = geometry();
      if (!next?.overflowing) return undefined;
      const natural = measuredNaturalHeight() ?? next.targetHeight;
      const maxScroll = Math.max(0, natural - next.corridorHeight);
      return edgeFadeMask(next.corridorHeight, scrollY(), maxScroll - scrollY(), { depth: 18, gain: 14 });
    },
    initialScrollY: () => geometry()?.initialScrollY ?? 0,
    scrollTestID: `${config.prefix}-focus-scroll`,
    registerScroll: (ref: ScrollRef | undefined) => innerScroll.set(ref),
    onScroll: (e: ScrollEvent) => scrollY.set(e.offset.y),
    onContentLayout: noteNaturalPart,
  });
  const ids = () => ({ bubble: `${config.prefix}-focus-bubble`, textBubble: `${config.prefix}-focus-text-bubble` });
  const bubbleStyle = () => {
    const box = frame();
    const current = target();
    const next = geometry();
    if (!current || !box) return { opacity: 0 };
    return {
      position: "absolute" as const,
      left: 0,
      top: next?.overflowing ? next.targetY : box.y,
      width: box.paneWidth,
      height: next?.overflowing ? next.targetHeight : undefined,
      zIndex: 2,
      opacity: departOpacity,
      transformOrigin: [box.x + box.width / 2, (next?.targetHeight ?? box.height) / 2],
      transform: [{ translateY: shift }, { scale }],
    };
  };

  return (
    <View
      ref={(node: ViewRef | undefined) => {
        root.set(node);
        registerPipFocusRoot(props.mode, node);
      }}
      class={`pointer-events-none absolute inset-0 ${config.zClass}`}
    >
      {target() ? (
        <View testID={`${config.prefix}-focus-layer`} class={`${config.target() ? "pointer-events-auto" : "pointer-events-none"} absolute inset-0`}>
          <View
            testID={`${config.prefix}-focus-backdrop`}
            class="absolute inset-0 bg-background/34 dark:bg-black/24"
            style={{ backdropFilter: "blur(22px) saturate(165%)", opacity: frost }}
            onPress={config.clear}
          />
          <View class="pointer-events-none" style={bubbleStyle()}>
            <FocusReplyLayout target={target()!} lift={lift} frame={frame()} scroll={scrollProps()} ids={ids()} />
          </View>
          {props.mode === "longPress" ? (
            <FocusTapbackCapsule
              target={target()!}
              geometry={geometry}
              opacity={tapbackOpacity}
              scale={tapbackScale}
              translateY={tapbackY}
              onWidth={(width) => {
                if (Math.abs((tapbackWidth() ?? 0) - width) > 0.5) tapbackWidth.set(width);
              }}
            />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

/** Backward-compatible reply layer export; the implementation is the shared focus stage. */
export function PipReplyFocusLayer(props: { track?: () => number; bottomClearance?: () => number }) {
  return <PipMessageFocusLayer mode="reply" track={props.track} bottomClearance={props.bottomClearance} />;
}

export function PipLongPressFocusLayer(props: { track?: () => number; bottomClearance?: () => number }) {
  return <PipMessageFocusLayer mode="longPress" track={props.track} bottomClearance={props.bottomClearance} />;
}
