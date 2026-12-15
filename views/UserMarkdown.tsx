import { cleanup, computed, openUrl, Scroll, signal, Text, untracked, View } from "nsh";
import type { JSX } from "nsh";
import { tr } from "../lib/i18n";
import { hapticSelection, markHorizontalScrollTouch } from "../lib/layout";
import { isSafeUserLinkUrl, parseUserMarkdown, type UserMdBlock, type UserMdInline } from "../lib/user-markdown";
import { copyMessage } from "../store/app";
import { FONT_SIZES, readingSize } from "../store/prefs";
import { IconButton } from "../ui/Button";
import { bubbleLeading, bubbleLineHeight, bubbleType, codeType, inlineCodeSize, readingType, uiType } from "../ui/typography";

export type UserMarkdownTone = "neutral" | "brand";

export interface MentionSegment {
  text: string;
  mention: boolean;
}

/**
 * Module-level copy state keyed by `${rowId}:code:${blockIndex}` so recycled
 * `<List>` cells never show a stale checkmark from a different message.
 */
const copiedBlockKey = signal<string | undefined>(undefined);
let copiedBlockTimer: ReturnType<typeof setTimeout> | undefined;
const COPIED_BLOCK_MS = 1600;

function markBlockCopied(key: string) {
  clearTimeout(copiedBlockTimer);
  copiedBlockKey.set(key);
  copiedBlockTimer = setTimeout(() => {
    copiedBlockTimer = undefined;
    if (untracked(copiedBlockKey) === key) copiedBlockKey.set(undefined);
  }, COPIED_BLOCK_MS);
}

function openSafeUserUrl(url: string) {
  if (!isSafeUserLinkUrl(url)) return;
  void openUrl(url);
}

function renderProseText(text: string, splitMentions?: (text: string) => readonly MentionSegment[]): JSX.Element | string | Array<JSX.Element | string> {
  if (!splitMentions || !text.includes("@")) return text;
  const parts = splitMentions(text);
  if (!parts.some((p) => p.mention)) return text;
  return parts.map((part) => (part.mention ? <Text class="font-semibold">{part.text}</Text> : part.text));
}

function renderInlines(
  inlines: readonly UserMdInline[],
  tone: UserMarkdownTone,
  interactive: boolean,
  onInteractStart?: () => void,
  splitMentions?: (text: string) => readonly MentionSegment[],
  insideLink = false,
): Array<JSX.Element | string> {
  const out: Array<JSX.Element | string> = [];
  const inlineCodeClass =
    tone === "brand"
      ? "font-mono rounded-sm corner-squircle px-1 bg-sms-outgoing-code text-brand-foreground"
      : "font-mono rounded-sm corner-squircle px-1 bg-foreground/[0.07] dark:bg-foreground/[0.12] text-secondary-foreground";
  const linkClass = tone === "brand" ? "underline text-brand-foreground" : "underline text-brand-text";

  for (const node of inlines) {
    switch (node.type) {
      case "text":
        if (node.text) {
          const rendered = insideLink ? node.text : renderProseText(node.text, splitMentions);
          if (Array.isArray(rendered)) out.push(...rendered);
          else out.push(rendered);
        }
        break;
      case "break":
        out.push("\n");
        break;
      case "inlineCode":
        out.push(
          <Text
            class={inlineCodeClass}
            style={{ fontSize: inlineCodeSize(), lineHeight: bubbleLineHeight() }}
          >
            {node.code}
          </Text>,
        );
        break;
      case "strong":
        out.push(
          <Text class="font-semibold">
            {renderInlines(node.inlines, tone, interactive, onInteractStart, splitMentions, insideLink)}
          </Text>,
        );
        break;
      case "strike":
        out.push(
          <Text class="line-through" style={{ textDecorationLine: "line-through" }}>
            {renderInlines(node.inlines, tone, interactive, onInteractStart, splitMentions, insideLink)}
          </Text>,
        );
        break;
      case "link":
        out.push(
          <Text
            class={linkClass}
            style={{ textDecorationLine: "underline" }}
            onPressDown={interactive && onInteractStart ? () => onInteractStart() : undefined}
            onPress={interactive ? () => openSafeUserUrl(node.url) : undefined}
          >
            {renderInlines(node.inlines, tone, false, undefined, undefined, true)}
          </Text>,
        );
        break;
    }
  }
  return out;
}

function UserCodeBlock(props: {
  block: Extract<UserMdBlock, { type: "codeBlock" }>;
  blockKey: string;
  tone: UserMarkdownTone;
  interactive: boolean;
  onInteractStart?: () => void;
}) {
  const isBrand = () => props.tone === "brand";
  const copied = () => copiedBlockKey() === props.blockKey;
  const showHeader = () => Boolean(props.block.lang) || props.interactive;

  cleanup(() => {
    if (untracked(copiedBlockKey) === props.blockKey) {
      clearTimeout(copiedBlockTimer);
      copiedBlockTimer = undefined;
      copiedBlockKey.set(undefined);
    }
  });

  const handleCopy = () => {
    void copyMessage(props.block.code).then((ok) => {
      if (!ok) return;
      hapticSelection();
      markBlockCopied(props.blockKey);
    });
  };

  return (
    <View
      class={
        isBrand()
          ? "w-full overflow-hidden rounded-lg corner-squircle border-[0.5px] border-brand-foreground/15 bg-sms-outgoing-code-block text-brand-foreground"
          : "w-full overflow-hidden rounded-lg corner-squircle border-[0.5px] border-hairline bg-background/85 dark:bg-sunken/80"
      }
      onPressDown={props.interactive && props.onInteractStart ? () => props.onInteractStart?.() : undefined}
    >
      {showHeader() ? (
        <View
          class={`select-none flex-row items-center justify-between gap-2 px-2.5 py-1 ${
            isBrand() ? "border-b border-brand-foreground/15" : "border-b border-hairline"
          }`}
        >
          <Text class={`font-mono ${uiType("2xs")} ${isBrand() ? "text-brand-foreground/80" : "text-muted-foreground"}`}>
            {props.block.lang}
          </Text>
          {props.interactive ? (
            <View onPressDown={() => props.onInteractStart?.()}>
              <IconButton
                icon={copied() ? "check" : "copy"}
                tone={isBrand() ? "brand-foreground" : copied() ? "success" : "muted-foreground"}
                size="sm"
                tipPlacement="top"
                label={copied() ? tr("Copied", "已复制") : tr("Copy code", "复制代码")}
                class={isBrand() ? "hover:bg-brand-foreground/15 active:bg-brand-foreground/20" : undefined}
                onPress={handleCopy}
              />
            </View>
          ) : null}
        </View>
      ) : null}
      <Scroll
        horizontal
        class="w-full"
        contentClass="px-2.5 py-2"
        onTouchStartCapture={markHorizontalScrollTouch}
      >
        <View selectable>
          <Text class={`font-mono ${codeType()} leading-relaxed ${isBrand() ? "text-brand-foreground" : "text-foreground"}`}>
            {props.block.code}
          </Text>
        </View>
      </Scroll>
    </View>
  );
}

/**
 * Lightweight, high-contrast Markdown renderer for sent user bubbles.
 * Supports both coding neutral (`tone="neutral"`) and SMS brand (`tone="brand"`)
 * surfaces, with fold-safe non-interactive mode and AST-first mention splitting.
 */
export function UserMarkdown(props: {
  text: string;
  tone: UserMarkdownTone;
  rowId?: string;
  interactive?: boolean;
  textClass?: string;
  onInteractStart?: () => void;
  splitMentions?: (text: string) => readonly MentionSegment[];
}) {
  const doc = computed(() => parseUserMarkdown(props.text));
  const interactive = () => props.interactive !== false;
  const textClass = () => props.textClass ?? (props.tone === "brand" ? bubbleType() : `${readingType()} ${bubbleLeading()}`);
  const baseInk = () => (props.tone === "brand" ? "text-brand-foreground" : "text-secondary-foreground");
  const markerInk = () => (props.tone === "brand" ? "text-brand-foreground/85" : "text-muted-foreground");

  return (
    <View class="gap-1.5" style={interactive() ? undefined : { pointerEvents: "none" }}>
      {(() => {
        const blocks = doc().blocks;
        const rowKey = props.rowId ?? "bubble";
        const tone = props.tone;
        const canInteract = interactive();
        const typeCls = textClass();
        const inkCls = baseInk();
        const markerCls = markerInk();
        const onInteractStart = props.onInteractStart;
        const splitMentions = props.splitMentions;
        const out: JSX.Element[] = [];

        let codeIdx = 0;
        for (let b = 0; b < blocks.length; b++) {
          const block = blocks[b]!;
          if (block.type === "paragraph") {
            out.push(
              <Text class={`${typeCls} ${inkCls}`}>
                {renderInlines(block.inlines, tone, canInteract, onInteractStart, splitMentions)}
              </Text>,
            );
          } else if (block.type === "codeBlock") {
            const idx = codeIdx++;
            out.push(
              <UserCodeBlock
                block={block}
                blockKey={`${rowKey}:code:${idx}`}
                tone={tone}
                interactive={canInteract}
                onInteractStart={onInteractStart}
              />,
            );
          } else if (block.type === "list") {
            const maxDigits = block.ordered
              ? block.items.reduce((max, item) => Math.max(max, Math.max(1, item.marker.length - 1)), 1)
              : 1;
            const markerWidth = block.ordered
              ? Math.max(16, Math.ceil(((maxDigits * 8.5 + 5) * readingSize()) / FONT_SIZES.reading.default))
              : 12;
            out.push(
              <View class="gap-1">
                {block.items.map((item) => (
                  <View class="flex-row items-start gap-1.5">
                    <Text class={`shrink-0 tabular-nums ${typeCls} ${markerCls}`} style={{ minWidth: markerWidth }}>
                      {item.marker}
                    </Text>
                    <View class="min-w-0 flex-1">
                      <Text class={`${typeCls} ${inkCls}`}>
                        {renderInlines(item.inlines, tone, canInteract, onInteractStart, splitMentions)}
                      </Text>
                    </View>
                  </View>
                ))}
              </View>,
            );
          }
        }
        return out;
      })()}
    </View>
  );
}
