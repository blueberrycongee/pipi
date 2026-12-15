// Native streaming Markdown & Prose renderer.
//
// Architecture:
// 1. A reply is one row of the chat's list per Markdown block (`proseRows`),
//    with an O(tail) stable-prefix boundary cache so settled top-level blocks
//    are neither re-parsed nor re-stringified on subsequent stream deltas.
// 2. While streaming, `mendStreamingMarkdown` repairs unclosed inline emphasis,
//    code spans, links, setext underlines, math shielding, and open code fences
//    on the display parse so blocks never jitter or flip raw syntax mid-word.
// 3. `RowVeil` tracks each rendered element (`p:i`, `h:i`, `li:i:j:k`, `bq:i:k`,
//    `code:i`, `th:i:c`, `td:i:r:c`) independently in a single pass per parse.
//    Text lands in layout at once (zero positional offset, no trailing width-shifting
//    caret); each appended chunk's foreground, background wash, and text-decoration
//    alpha then runs smoothly from 0 to 1, safe across recycled `List` cells.
// 4. The fade is recolored once per frame while any
//    chunk is fading (`veilClock`). A span inside a `<Text>` is a run of its
//    attributed string, not a view, so it takes no native animated color.

import { colorScheme, computed, createAnimatedValue, Image, openUrl, platform, reduceMotion, Scroll, signal, Text, token, View } from "nsh";
import type { AnimatedValue, JSX, TextStyle, ViewStyle } from "nsh";
import { Button as BaseButton, TextView } from "nsh/base";
import type { TextViewBlock, TextViewDocument, TextViewImage, TextViewInline, TextViewListItem } from "nsh/base";
import { tr } from "../lib/i18n";
import { chatProseMeasure } from "../lib/layout";
import { extractBlockMedia, resolveMediaTarget, type MediaItem } from "../lib/media";
import { type FenceScan, freshFenceScan, mendSettledStrongEmphasis, mendStreamingMarkdown, mendTableBlockBoundaries, PENDING_LINK_URL } from "../lib/mend";
import { groupPipMessageBlocks } from "../lib/pip-bubbles";
import { clearPacers, evictPacerRows, pacedStreamText } from "../lib/stream-pacer";
import { markHorizontalScrollTouch } from "../lib/layout";
import {
  advanceElemVeil,
  beginVeilPass,
  chunkAlpha,
  chunksHaveActiveMist,
  chunkSplit,
  clearVeils,
  evictVeilRows,
  finishVeilPass,
  keepRowVeil,
  peekRowVeil,
  pruneSettledChunks,
  rowVeil,
  scheduleRowVeilRelease,
  settleVeil,
  sliceChunks,
  VEIL_MIST_EPSILON,
  VEIL_MIST_MAX_BLOCK_CHARS,
  veilEnd,
  veilIsFading,
  type RowVeil,
  type VeilChunk,
} from "../lib/veil";
import { isHydratingTranscript, openLocalFile, workspacePath } from "../store/app";
import { structuralRowMaterializer } from "../lib/structural-rows";
import { displayRowsChangeIndex, type DisplayRow, type PipRowSlot } from "../pi/turns";
import type { MessageVersion } from "../pi/protocol";
import { backend } from "../store/backend";
import { openAutomationLink } from "../store/triggers";
import { Icon } from "../ui/Icon";
import { EASING } from "../ui/motion";
import { FOCUS_RING, HOVER_REVEAL, PRESS } from "../ui/styles";
import { tip } from "../ui/Tip";
import {
  bubbleLeading,
  bubbleLineHeight,
  bubbleType,
  codeType,
  inlineCodeSize,
  readingFontSize,
  readingType,
  readingLineHeight,
  readingLeading,
  type FontToken,
} from "../ui/typography";
import { readingSize, FONT_SIZES } from "../store/prefs";
import { openZoom } from "../ui/Zoom";
import { MediaGallery, MediaStreamContext, mediaZoomOptions, openMediaZoom, type MediaStreamScope } from "./Media";

/** Shared typography classes for `TextView` fallback blocks (alerts, math, settled code). */
export const proseClasses = computed(() => ({
  root: `gap-3 ${readingType()} ${readingLeading()} text-foreground`,
  heading: "text-foreground font-semibold tracking-tight",
  heading1: `mt-2 ${readingType("xl")}`,
  heading2: `mt-2 ${readingType("lg")}`,
  heading3: `mt-1.5 ${readingType()}`,
  heading4: `mt-1 ${readingType()}`,
  code: `rounded-[4px] bg-muted/85 px-1 text-[${inlineCodeSize()}px] ${readingLeading()} text-foreground`,
  codeBlock: "rounded-xl corner-squircle border-[0.5px] border-border bg-sunken",
  codeBlockCode: `p-3.5 ${codeType()} leading-relaxed`,
  link: "text-brand-text",
  blockquote: "border-l-2 border-border pl-3.5 text-muted-foreground",
  table: "rounded-lg corner-squircle border border-border",
  tableHead: "bg-muted",
  tableCell: `px-3 py-1.5 ${readingType("sm")} ${readingLeading("sm")}`,
  tableHeaderCell: `${readingType("xs")} ${readingLeading("xs")} font-semibold text-muted-foreground`,
  rule: "border-hairline",
  listMarker: "text-subtle",
}));

/** Typography classes for Markdown rendered inside Pip's incoming SMS bubble. */
const bubbleProseClasses = computed(() => ({
  ...proseClasses(),
  root: `gap-2 ${bubbleType()} text-foreground`,
  code: `rounded-[4px] bg-sms-incoming-code px-1 text-[${inlineCodeSize()}px] ${bubbleLeading()} text-foreground`,
  codeBlock: "rounded-xl corner-squircle border-[0.5px] border-hairline bg-background/85",
  codeBlockCode: `p-3 ${codeType()} leading-relaxed`,
  table: "rounded-lg corner-squircle border-[0.5px] border-hairline bg-background/70",
  tableHead: "bg-background/90",
  tableCell: `px-3 py-1.5 ${bubbleType("sm")}`,
  tableHeaderCell: `${bubbleType("xs")} font-semibold text-muted-foreground`,
}));

/** Gentle opacity entrance for newly created structural blocks (tables, rules, code cards). */
const BLOCK_FADE_MS = 220;

const VEIL_BLUR_SUPPORTED =
  platform.os === "macos" ||
  platform.os === "windows" ||
  platform.os === "linux" ||
  platform.os === "web";

/**
 * macOS `nsh-platform-macos/src/visual.rs:1236` passes raw `radius.0` to
 * `CIGaussianBlur.inputRadius` (backing pixels on 2x Retina), so `1.6` yields
 * ~0.8pt logical Gaussian sigma — matching `0.8–0.9px` CSS blur on Win/Linux/Web.
 */
const VEIL_BLUR_RADIUS_PX = platform.os === "macos" ? 1.6 : 0.9;
const VEIL_BLUR_FILTER = `blur(${VEIL_BLUR_RADIUS_PX}px)`;

const VEIL_MIST_ACTIVE_STYLE: TextStyle = {
  position: "absolute",
  top: 0,
  left: 0,
  right: 0,
  pointerEvents: "none",
  opacity: 1,
  filter: VEIL_BLUR_FILTER,
  userSelect: "none",
};

const VEIL_MIST_IDLE_STYLE: TextStyle = {
  position: "absolute",
  top: 0,
  left: 0,
  right: 0,
  pointerEvents: "none",
  opacity: 0,
  userSelect: "none",
};

/** Overlay style for `VeiledText`'s keep-alive mist layer: active `CIGaussianBlur` vs. idle `opacity: 0` with no blur filter. */
export function veilMistOverlayStyle(active: boolean): TextStyle {
  return active ? VEIL_MIST_ACTIVE_STYLE : VEIL_MIST_IDLE_STYLE;
}

/** The table's typography inside the zoom layer: the same recipe, a step roomier. */
const zoomTableClasses = computed(() => ({
  ...proseClasses(),
  code: `rounded-[4px] bg-muted/85 text-[${inlineCodeSize()}px] ${readingLeading()} text-foreground`,
  tableCell: `px-3.5 py-2 ${readingType("base")}`,
  tableHeaderCell: `${readingType("sm")} font-semibold text-muted-foreground`,
}));

function openProseLink(url: string) {
  if (openAutomationLink(url)) return;
  const resolved = resolveMediaTarget(url, workspacePath(), backend().home());
  if (resolved?.path) {
    void openLocalFile(resolved.path);
    return;
  }
  void openUrl(url);
}

/** Opens a table in the window's zoom layer: a snapshot rendered through `TextView`, wide tables scroll inside it. */
function zoomTable(block: Extract<TextViewBlock, { type: "table" }>) {
  openZoom({
    render: () => <TextView document={{ blocks: [block] }} classes={zoomTableClasses()} selectable links="report" onLinkPress={({ url }) => openProseLink(url)} />,
  });
}

/** Opens an image in the same zoom layer (`TextView`'s `onImagePress`). */
function zoomImage(image: TextViewImage, stream?: MediaStreamScope) {
  const resolved = resolveMediaTarget(image.src, workspacePath(), backend().home());
  const item: MediaItem = resolved
    ? {
        id: `tv-img:${image.src}`,
        kind: "image",
        title: image.title || image.alt || resolved.title,
        ...(resolved.path ? { path: resolved.path } : {}),
        ...(resolved.src ? { src: resolved.src } : {}),
        ...(resolved.remoteUrl ? { remoteUrl: resolved.remoteUrl } : {}),
        ...(resolved.mimeType ? { mimeType: resolved.mimeType } : {}),
        ...(resolved.data ? { data: resolved.data } : {}),
      }
    : {
        id: `tv-img:${image.src}`,
        kind: "image",
        title: image.title || image.alt || "image",
        src: image.src,
      };
  openMediaZoom(item, mediaZoomOptions(stream, [item]));
}

/** A block's expand button: hover-revealed on desktop, always quietly visible on touch screens so wide tables open in the zoom layer. */
function ExpandButton(props: { onPress: () => void }) {
  return (
    <BaseButton
      onPress={props.onPress}
      accessibilityLabel={tr("Expand", "放大")}
      tooltip={tip(tr("Expand", "放大"))}
      hitSlop={platform.desktop ? undefined : 6}
      class={`absolute right-1 top-1 ${platform.desktop ? `size-6 ${HOVER_REVEAL}` : "size-7 opacity-85 active:opacity-100"} items-center justify-center rounded-full border-[0.5px] border-hairline-hover bg-popover shadow-sm ${PRESS} ${FOCUS_RING} hover:bg-secondary`}
    >
      <Icon name="expand" size={13} tone="foreground" />
    </BaseButton>
  );
}

/* ── Inline Tree Inspection & Flattening ─────────────────────────────────── */

const SIMPLE_INLINE = new Set([
  "text",
  "strong",
  "emphasis",
  "strikethrough",
  "underline",
  "highlight",
  "small",
  "superscript",
  "subscript",
  "code",
  "keyboard",
  "link",
  "break",
]);

function isSimpleInline(content: readonly TextViewInline[]): boolean {
  return content.every(
    (n) => SIMPLE_INLINE.has(n.type) && (!("content" in n) || !n.content || isSimpleInline(n.content)),
  );
}

function isSimpleList(items: readonly TextViewListItem[]): boolean {
  return items.every((item) =>
    item.children.every(
      (child) =>
        (child.type === "paragraph" && isSimpleInline(child.content)) ||
        (child.type === "list" && isSimpleList(child.items)),
    ),
  );
}

function isSimpleBlockquote(block: Extract<TextViewBlock, { type: "blockquote" }>): boolean {
  if (block.alert) return false;
  return block.children.every(
    (child) =>
      (child.type === "paragraph" && isSimpleInline(child.content)) ||
      (child.type === "list" && isSimpleList(child.items)),
  );
}

function isSimpleTable(block: Extract<TextViewBlock, { type: "table" }>): boolean {
  const headOk = block.head.every((cell) => !cell.colspan && isSimpleInline(cell.content));
  if (!headOk) return false;
  return (block.rows ?? []).every((row) => row.every((cell) => !cell.colspan && isSimpleInline(cell.content)));
}

export function flatInlineText(content: readonly TextViewInline[]): string {
  let s = "";
  for (const n of content) {
    if (n.type === "text") s += n.text;
    else if (n.type === "code") s += n.code;
    else if (n.type === "keyboard") s += n.text;
    else if (n.type === "break") s += "\n";
    else if (n.type === "math") s += n.tex;
    else if ("content" in n && n.content) s += flatInlineText(n.content);
    else if (n.type === "custom" && n.text) s += n.text;
  }
  return s;
}

function flatInlineTextLength(content: readonly TextViewInline[]): number {
  let len = 0;
  for (const n of content) {
    if (n.type === "text") len += n.text.length;
    else if (n.type === "code") len += n.code.length;
    else if (n.type === "keyboard") len += n.text.length;
    else if (n.type === "break") len += 1;
    else if (n.type === "math") len += n.tex.length;
    else if ("content" in n && n.content) len += flatInlineTextLength(n.content);
    else if (n.type === "custom" && n.text) len += n.text.length;
  }
  return len;
}

type ToneRole = "fg" | "muted" | "brand";
type BgRole = "muted" | "brand-soft" | "sms-code";

interface InlineMarks {
  cls: string;
  fontSize?: number;
  lineHeight?: number;
  tone: ToneRole;
  bg?: BgRole;
  underline?: boolean;
  strikethrough?: boolean;
  url?: string;
}

interface InlineRun extends InlineMarks {
  text: string;
}

function collectRuns(
  content: readonly TextViewInline[],
  marks: InlineMarks,
  out: InlineRun[],
  inBubble = false,
  token: FontToken = "md",
  inTable = false,
) {
  for (const n of content) {
    switch (n.type) {
      case "text":
        if (n.text) out.push({ ...marks, text: n.text });
        break;
      case "strong":
        collectRuns(
          n.content,
          { ...marks, cls: `${marks.cls} font-semibold`, tone: marks.tone === "muted" ? "fg" : marks.tone },
          out,
          inBubble,
          token,
          inTable,
        );
        break;
      case "emphasis":
        collectRuns(n.content, { ...marks, cls: `${marks.cls} italic` }, out, inBubble, token, inTable);
        break;
      case "strikethrough":
        collectRuns(n.content, { ...marks, strikethrough: true }, out, inBubble, token, inTable);
        break;
      case "underline":
        collectRuns(n.content, { ...marks, underline: true }, out, inBubble, token, inTable);
        break;
      case "highlight":
        collectRuns(n.content, { ...marks, cls: `${marks.cls} rounded-xs corner-squircle`, bg: "brand-soft" }, out, inBubble, token, inTable);
        break;
      case "small":
      case "subscript":
      case "superscript":
        collectRuns(n.content, { ...marks, fontSize: readingFontSize("xs"), lineHeight: undefined }, out, inBubble, token, inTable);
        break;
      case "code":
        if (n.code) {
          // Omit horizontal inline padding (`px-1`) inside table cells: nsh represents
          // span padding as U+FFFC attachment spacers (UAX #14 class CB), which CoreText
          // breaks after when a long identifier wraps in a narrow cell, stranding an empty
          // first line above the code text.
          out.push({
            ...marks,
            text: n.code,
            cls: `${marks.cls} font-mono rounded-sm corner-squircle${inTable ? "" : " px-1"}`,
            fontSize: inlineCodeSize(token),
            lineHeight: inBubble ? bubbleLineHeight(token) : readingLineHeight(token),
            tone: marks.tone === "brand" ? "brand" : "fg",
            bg: inBubble ? "sms-code" : "muted",
          });
        }
        break;
      case "keyboard":
        if (n.text) {
          out.push({
            ...marks,
            text: n.text,
            cls: `${marks.cls} font-mono rounded-sm corner-squircle${inTable ? "" : " px-1"}`,
            fontSize: readingFontSize("xs"),
            lineHeight: undefined,
            bg: inBubble ? "sms-code" : "muted",
          });
        }
        break;
      case "link":
        collectRuns(n.content, { ...marks, tone: "brand", underline: true, url: n.url }, out, inBubble, token, inTable);
        break;
      case "break":
        out.push({ ...marks, text: "\n", bg: undefined });
        break;
      default:
        break;
    }
  }
}

/* ── Compositor Color Interpolation for Veiled Spans ─────────────────────── */

function resolvedToneHex(role: ToneRole): string {
  if (role === "brand") return token("brand-text");
  if (role === "muted") return token("muted-foreground");
  return token("foreground");
}

function resolvedBgHex(role: BgRole): string {
  if (role === "brand-soft") return token("brand-soft");
  if (role === "sms-code") return token("sms-incoming-code");
  return token("muted");
}

/** A resolved theme color (`#rgb`, `#rrggbb`, `#rrggbbaa`) at `alpha` (0..1) of its own. */
function withAlpha(color: string, alpha: number): string {
  let c = color.trim();
  if (c.length === 4) c = `#${c[1]}${c[1]}${c[2]}${c[2]}${c[3]}${c[3]}`;
  if (!c.startsWith("#") || c.length < 7) return color;
  const own = c.length >= 9 ? parseInt(c.slice(7, 9), 16) : 255;
  return `${c.slice(0, 7)}${Math.round(own * alpha).toString(16).padStart(2, "0")}`;
}

/** The frame clock of the veil: bumped once per frame while any chunk is fading, still otherwise. */
const veilClock = signal(0);
let veilUntil = 0;
let veilTicking = false;

function tickVeil() {
  const now = Date.now();
  veilClock.set(now);
  // One frame past the end, so the last one drawn is the settled color.
  if (now < veilUntil + 32) requestAnimationFrame(tickVeil);
  else veilTicking = false;
}

/** Keeps the veil's clock running until `until` (ms). */
function runVeilClock(until: number) {
  if (until <= veilUntil) return;
  veilUntil = until;
  if (!veilTicking && until > Date.now()) {
    veilTicking = true;
    requestAnimationFrame(tickVeil);
  }
}

/** When the last word under the veil is lit (ms epoch; in the past once nothing fades). */
export function proseVeilUntil(): number {
  return veilUntil;
}

/** Samples one timestamp per frame for `chunks`, subscribing to `veilClock` while active and pruning once. */
function sampleVeilFrameNow(chunks: VeilChunk[]): number {
  if (chunks.length === 0) return 0;
  const clockNow = veilClock();
  const now = veilTicking && clockNow >= chunks[chunks.length - 1].startedAt ? clockNow : Date.now();
  pruneSettledChunks(chunks, now);
  return now;
}

type VeilRenderMode = "single" | "crisp" | "mist";

function decorationLine(run: InlineRun): TextStyle["textDecorationLine"] {
  if (run.underline && run.strikethrough) return "underline line-through";
  if (run.underline) return "underline";
  if (run.strikethrough) return "line-through";
  return undefined;
}

/** Builds a paint-only `TextStyle` for `run` on the crisp/single layer: foreground and
 * decorations use `split.crisp` (when paired with the mist layer) or `split.target`, while
 * inline-code/highlight backgrounds always follow `split.target` so pills fade without lag. */
function runVeiledStyle(
  run: InlineRun,
  chunks: VeilChunk[] | undefined,
  hit: VeilChunk | undefined,
  now: number,
  mode: "single" | "crisp",
  dark: boolean,
  offset?: number,
  paintBackground = true,
): TextStyle {
  const fgHex = resolvedToneHex(run.tone);
  const bgHex = run.bg ? resolvedBgHex(run.bg) : undefined;
  const decLine = decorationLine(run);
  const split = chunks && hit ? chunkSplit(chunks, hit, now, offset, dark) : undefined;
  const fgAlpha = split ? (mode === "crisp" ? split.crisp : split.target) : 1;
  const bgAlpha = split ? split.target : 1;

  const color = fgAlpha >= 1 ? fgHex : withAlpha(fgHex, fgAlpha);
  const backgroundColor =
    paintBackground && bgHex
      ? bgAlpha >= 1
        ? bgHex
        : withAlpha(bgHex, bgAlpha)
      : undefined;
  return {
    color,
    backgroundColor,
    textDecorationLine: decLine,
    textDecorationColor: decLine ? color : undefined,
  };
}

/**
 * Where a run of `length` characters starting at `runStart` in its element is cut into spans: at the
 * edges of what is fading (`local`, in the run's own offsets), and at each word inside it — a span is
 * one color, and the fade travels word by word (`waveOf`). Text at rest is one span, as before.
 */
function veilCuts(local: readonly { start: number; end: number; chunk: VeilChunk }[], runStart: number, length: number): number[] {
  const cuts = new Set<number>([0, length]);
  for (const c of local) {
    if (c.start > 0 && c.start < length) cuts.add(c.start);
    if (c.end > 0 && c.end < length) cuts.add(c.end);
    const wave = c.chunk.wave;
    if (!wave) continue;
    for (const word of wave.at.keys()) {
      const at = c.chunk.start + word - runStart;
      if (at > c.start && at < c.end) cuts.add(at);
    }
  }
  return [...cuts].sort((a, b) => a - b);
}

/** Renders an array of `TextViewInline` nodes with per-chunk opacity veil spans (zero width shift). */
export function renderVeiledInlines(
  content: readonly TextViewInline[],
  chunks: VeilChunk[],
  baseTone: ToneRole,
  inBubble = false,
  token: FontToken = "md",
  inTable = false,
  now?: number,
  mode: VeilRenderMode = "single",
  dark = false,
): JSX.Element[] {
  const frameNow = now !== undefined ? now : sampleVeilFrameNow(chunks);
  const runs: InlineRun[] = [];
  collectRuns(content, { cls: "", tone: baseTone }, runs, inBubble, token, inTable);
  const out: JSX.Element[] = [];
  let offset = 0;

  for (const run of runs) {
    const start = offset;
    const end = start + run.text.length;
    offset = end;
    const local = sliceChunks(chunks, start, end);
    const clickableUrl = run.url && run.url !== PENDING_LINK_URL ? run.url : undefined;
    const cls = run.cls.trim() || undefined;
    const size =
      run.fontSize !== undefined || run.lineHeight !== undefined
        ? ({
            ...(run.fontSize !== undefined ? { fontSize: run.fontSize } : {}),
            ...(run.lineHeight !== undefined ? { lineHeight: run.lineHeight } : {}),
          } as const)
        : undefined;

    if (mode === "mist") {
      if (local.length === 0) {
        out.push(
          <Text
            class={cls}
            style={[{ visibility: "hidden", color: "transparent" }, size]}
          >
            {run.text}
          </Text>,
        );
        continue;
      }

      const cuts = veilCuts(local, start, run.text.length);
      const pieces: { a: number; b: number; hit: (typeof local)[number] | undefined }[] = [];
      for (let i = 0; i + 1 < cuts.length; i++) {
        const a = cuts[i];
        const b = cuts[i + 1];
        if (a >= b) continue;
        pieces.push({ a, b, hit: local.find((c) => a >= c.start && a < c.end) });
      }

      const fgHex = resolvedToneHex(run.tone);
      // Outer shell must NEVER set `visibility: "hidden"` (nsh-core latches hidden onto all descendant spans)
      // and must never paint `backgroundColor`, decorations, or `onPress`.
      out.push(
        <Text
          class={cls}
          style={[{ color: "transparent" }, size]}
        >
          {pieces.map(({ a, b, hit }) => {
            const mist = hit ? chunkSplit(chunks, hit.chunk, frameNow, start + a - hit.chunk.start, dark).mist : 0;
            return (
              <Text
                style={
                  mist > VEIL_MIST_EPSILON
                    ? { color: withAlpha(fgHex, mist) }
                    : { visibility: "hidden", color: "transparent" }
                }
              >
                {run.text.slice(a, b)}
              </Text>
            );
          })}
        </Text>,
      );
      continue;
    }

    if (local.length === 0) {
      out.push(
        <Text
          class={cls}
          style={[runVeiledStyle(run, undefined, undefined, frameNow, mode, dark), size]}
          onPress={clickableUrl ? () => openProseLink(clickableUrl) : undefined}
        >
          {run.text}
        </Text>,
      );
      continue;
    }

    const cuts = veilCuts(local, start, run.text.length);
    const pieces: { a: number; b: number; hit: (typeof local)[number] | undefined }[] = [];
    for (let i = 0; i + 1 < cuts.length; i++) {
      const a = cuts[i];
      const b = cuts[i + 1];
      if (a >= b) continue;
      pieces.push({ a, b, hit: local.find((c) => a >= c.start && a < c.end) });
    }

    const shell = pieces[0];
    const shellHit = shell?.hit;
    out.push(
      <Text
        class={cls}
        style={[runVeiledStyle(run, chunks, shellHit?.chunk, frameNow, mode, dark, shell && shellHit ? start + shell.a - shellHit.chunk.start : undefined), size]}
        onPress={clickableUrl ? () => openProseLink(clickableUrl) : undefined}
      >
        {pieces.map(({ a, b, hit }) => (
          <Text style={runVeiledStyle(run, chunks, hit?.chunk, frameNow, mode, dark, hit ? start + a - hit.chunk.start : undefined, false)}>
            {run.text.slice(a, b)}
          </Text>
        ))}
      </Text>,
    );
  }

  return out;
}

/**
 * Dual-layer blur-in prose text: a permanent `<View class="relative">` keeps the base `<Text>`
 * mounted (preserving selection) while an optional blurred mist `<Text>` stays keep-alive mounted
 * during active streaming (switching to idle `opacity: 0` with no blur filter and empty spans
 * outside the active mist window, avoiding AppKit subview mount/unmount and TrackingArea storms
 * across streaming pauses) and unmounts completely once streaming ends and all chunks settle.
 * Blocks exceeding `VEIL_MIST_MAX_BLOCK_CHARS`, bubbles, mobile platforms, reduced motion, and
 * settled text stay strictly single-layer.
 */
function VeiledText(props: {
  selectable?: boolean;
  outerClass?: string;
  role?: "header";
  accessibilityLevel?: number;
  textClass: string;
  content: readonly TextViewInline[];
  chunks: VeilChunk[];
  baseTone: ToneRole;
  inBubble?: boolean;
  token?: FontToken;
  streaming?: boolean;
}) {
  const charLen = computed(() => flatInlineTextLength(props.content));
  const frame = computed(() => {
    const rawChunks = props.chunks;
    const now = sampleVeilFrameNow(rawChunks);
    const canMist =
      VEIL_BLUR_SUPPORTED &&
      !props.inBubble &&
      !reduceMotion() &&
      charLen() <= VEIL_MIST_MAX_BLOCK_CHARS;
    const dark = canMist ? colorScheme() === "dark" : false;
    const hasChunks = rawChunks.length > 0;
    const useMist = canMist && hasChunks && chunksHaveActiveMist(rawChunks, now, dark);
    const mountMist = canMist && (Boolean(props.streaming) || hasChunks);
    return { chunks: rawChunks, now, dark, useMist, mountMist };
  });
  const mountMist = computed(() => frame().mountMist);
  const useMist = computed(() => frame().useMist);

  return (
    <View selectable={props.selectable} class={props.outerClass ? `relative ${props.outerClass}` : "relative"}>
      <Text
        role={props.role}
        accessibilityLevel={props.accessibilityLevel}
        class={props.textClass}
      >
        {(() => {
          const { chunks, now, dark, useMist: activeMist } = frame();
          return renderVeiledInlines(
            props.content,
            chunks,
            props.baseTone,
            props.inBubble,
            props.token,
            false,
            now,
            activeMist ? "crisp" : "single",
            dark,
          );
        })()}
      </Text>
      <If when={mountMist()}>
        <Text
          testID="prose-mist-overlay"
          importantForAccessibility="no-hide-descendants"
          accessibilityElementsHidden
          class={props.textClass}
          style={veilMistOverlayStyle(useMist())}
        >
          {(() => {
            if (!useMist()) return null;
            const { chunks, now, dark } = frame();
            return renderVeiledInlines(
              props.content,
              chunks,
              props.baseTone,
              props.inBubble,
              props.token,
              false,
              now,
              "mist",
              dark,
            );
          })()}
        </Text>
      </If>
    </View>
  );
}

/* ── Single-Pass Document Veil Collector ─────────────────────────────────── */

function advanceListVeils(
  veil: RowVeil,
  items: readonly TextViewListItem[],
  prefix: string,
  now: number,
  chunks: Map<string, VeilChunk[]>,
): void {
  items.forEach((item, j) => {
    item.children.forEach((child, k) => {
      if (child.type === "paragraph" && isSimpleInline(child.content)) {
        const key = `${prefix}:${j}:${k}`;
        chunks.set(key, advanceElemVeil(veil, key, flatInlineText(child.content), now));
      } else if (child.type === "list" && isSimpleList(child.items)) {
        advanceListVeils(veil, child.items, `${prefix}:${j}:L${k}`, now, chunks);
      }
    });
  });
}

function advanceTableVeils(
  veil: RowVeil,
  block: Extract<TextViewBlock, { type: "table" }>,
  blockIdx: number,
  now: number,
  chunks: Map<string, VeilChunk[]>,
): void {
  block.head.forEach((cell, c) => {
    const key = `th:${blockIdx}:${c}`;
    chunks.set(key, advanceElemVeil(veil, key, flatInlineText(cell.content), now));
  });
  (block.rows ?? []).forEach((row, r) => {
    row.forEach((cell, c) => {
      const key = `td:${blockIdx}:${r}:${c}`;
      chunks.set(key, advanceElemVeil(veil, key, flatInlineText(cell.content), now));
    });
  });
}

function measureDocChars(blocks: readonly TextViewBlock[]): number {
  let total = 0;
  for (const b of blocks) {
    if (b.type === "paragraph" || b.type === "heading") total += flatInlineText(b.content).length;
    else if (b.type === "codeBlock") total += b.code.length;
    else if (b.type === "blockquote") total += measureDocChars(b.children);
    else if (b.type === "list") {
      for (const it of b.items) total += measureDocChars(it.children);
    } else if (b.type === "table") {
      for (const cell of b.head) total += flatInlineText(cell.content).length;
      for (const row of b.rows ?? []) {
        for (const cell of row) total += flatInlineText(cell.content).length;
      }
    }
  }
  return total;
}

function blockFadeNode(v: RowVeil, index: number): { opacity: AnimatedValue } | undefined {
  let node = v.blockNodes.get(index) as AnimatedValue | undefined;
  if (!node) {
    node = createAnimatedValue(0);
    v.blockNodes.set(index, node);
    void node.timing(1, { duration: BLOCK_FADE_MS, easing: EASING.entrance });
  }
  return { opacity: node };
}

/* ── Block Components ────────────────────────────────────────────────────── */

const HEADING_TOKENS: Record<number, FontToken> = {
  1: "xl",
  2: "lg",
  3: "md",
  4: "base",
  5: "sm",
  6: "sm",
};

function headingMarginClass(level: number, index: number, inBubble = false): string {
  return inBubble ? (index === 0 ? "mt-0" : "mt-1") : level <= 2 ? "mt-2" : level === 3 ? "mt-1.5" : "mt-1";
}

function headingTextClass(level: number, inBubble = false): string {
  const token = HEADING_TOKENS[level] ?? "md";
  const type = inBubble ? bubbleType(token) : `${readingType(token)} leading-snug`;
  const weight = level === 6 ? "font-medium" : "font-semibold";
  const tracking = level <= 2 ? "tracking-tight" : "";
  return `${type} ${weight} ${tracking}`.replace(/\s+/g, " ").trim();
}

function StreamingCodeCard(props: { code: string; chunks: VeilChunk[] }) {
  const codeSpans = () => {
    const text = props.code;
    if (!text) return [];
    const chunks = props.chunks;
    const now = sampleVeilFrameNow(chunks);
    const local = sliceChunks(chunks, 0, text.length);
    const hex = token("foreground");
    if (local.length === 0) {
      return [<Text class={`font-mono ${codeType()} leading-relaxed`} style={{ color: hex }}>{text}</Text>];
    }
    const cuts = veilCuts(local, 0, text.length);
    const out: JSX.Element[] = [];
    for (let i = 0; i + 1 < cuts.length; i++) {
      const a = cuts[i];
      const b = cuts[i + 1];
      if (a >= b) continue;
      const hit = local.find((c) => a >= c.start && a < c.end);
      const alpha = hit ? chunkAlpha(chunks, hit.chunk, now, a - hit.chunk.start) : 1;
      out.push(
        <Text
          class={`font-mono ${codeType()} leading-relaxed`}
          style={{ color: alpha >= 1 ? hex : withAlpha(hex, alpha) }}
        >
          {text.slice(a, b)}
        </Text>,
      );
    }
    return out;
  };

  // Identical box and metrics to the settled code block (`proseClasses`), so the
  // card does not change size when highlighting takes over once its veil finishes.
  return (
    <View selectable class="overflow-hidden rounded-xl corner-squircle border border-border bg-sunken">
      <Scroll horizontal class="w-full" contentClass="p-3.5" onTouchStartCapture={markHorizontalScrollTouch}>
        <View>
          <Text class={`font-mono ${codeType()} leading-relaxed`}>{codeSpans()}</Text>
        </View>
      </Scroll>
    </View>
  );
}

/** A list marker column: `w-4` at least, wider for numbers past one digit (text-md, tabular). */
const MARKER_MIN_WIDTH = 16;
const MARKER_DIGIT_WIDTH = 9.5;
const MARKER_DOT_WIDTH = 5;

function VeiledListView(props: {
  block: Extract<TextViewBlock, { type: "list" }>;
  prefix: string;
  depth: number;
  baseTone: ToneRole;
  chunks: () => ReadonlyMap<string, VeilChunk[]>;
  inBubble?: boolean;
  streaming?: boolean;
}) {
  const bullets = ["•", "◦", "▪"];
  // The marker column is one width for the whole list, sized for its widest
  // number: a fixed column breaks "10." over two lines ("1" / "0."). It is a
  // minimum, so a marker wider than the estimate widens its row, never wraps.
  const markerWidth = () => {
    if (!props.block.ordered) return MARKER_MIN_WIDTH;
    const last = (props.block.start ?? 1) + Math.max(0, props.block.items.length - 1);
    const digits = String(last).length;
    return Math.max(MARKER_MIN_WIDTH, Math.ceil((digits * MARKER_DIGIT_WIDTH + MARKER_DOT_WIDTH) * readingSize() / FONT_SIZES.reading.default));
  };

  const typeClass = () => (props.inBubble ? bubbleType() : `${readingType()} ${readingLeading()}`);
  const lineHeight = () => (props.inBubble ? bubbleLineHeight() : readingLineHeight());

  // Loose items sit a little farther apart — still thin: a selection dropped
  // between items targets only line boxes, and a wide gap dead-ends the drag.
  return (
    <View class={props.block.loose ? "gap-1.5" : "gap-1"} selectable={props.depth === 0 ? true : undefined}>
      <Each of={props.block.items} key="index">
        {(item, j) => {
          const markerText = () =>
            props.block.ordered ? `${(props.block.start ?? 1) + j()}.` : bullets[Math.min(props.depth, bullets.length - 1)];
          const isTask = () => typeof item().checked === "boolean";

          return (
            // Markers and first paragraphs share one explicit point line height, so
            // top alignment is also first-baseline alignment. `items-baseline` is not
            // safe here: a composite content column has no reliable first baseline in
            // nsh, and the fallback is its bottom edge (with worse nested measurement).
            <View class={`flex-row items-start ${props.inBubble ? "gap-2" : "gap-2.5"}`}>
              <If
                when={isTask()}
                else={
                  <View class="shrink-0 items-end" style={{ minWidth: markerWidth() }}>
                    <Text class={`${typeClass()} tabular-nums text-subtle`}>{markerText()}</Text>
                  </View>
                }
              >
                <View
                  class={`size-3.5 shrink-0 items-center justify-center rounded-xs corner-squircle border ${
                    item().checked ? "border-brand bg-brand" : "border-hairline-focus bg-card"
                  }`}
                  style={{ marginTop: Math.max(0, Math.round((lineHeight() - 14) / 2)) }}
                >
                  <If when={item().checked}>
                    <Icon name="check" size={10} tone="brand-foreground" />
                  </If>
                </View>
              </If>
              <View class="min-w-0 flex-1 gap-1">
                <Each of={item().children} key="index">
                  {(child, k) => {
                    const key = () => `${props.prefix}:${j()}:${k()}`;
                    const isTailChild = () =>
                      Boolean(props.streaming) &&
                      j() === props.block.items.length - 1 &&
                      k() === item().children.length - 1;
                    return (
                      <View>
                        <If when={child().type === "paragraph" ? (child() as Extract<TextViewBlock, { type: "paragraph" }>) : undefined}>
                          {(para) => (
                            <VeiledText
                              textClass={typeClass()}
                              content={para().content}
                              chunks={props.chunks().get(key()) ?? []}
                              baseTone={props.baseTone}
                              inBubble={props.inBubble}
                              streaming={isTailChild()}
                            />
                          )}
                        </If>
                        <If when={child().type === "list" ? (child() as Extract<TextViewBlock, { type: "list" }>) : undefined}>
                          {(sub) => (
                            <VeiledListView
                              block={sub()}
                              prefix={`${props.prefix}:${j()}:L${k()}`}
                              depth={props.depth + 1}
                              baseTone={props.baseTone}
                              chunks={props.chunks}
                              inBubble={props.inBubble}
                              streaming={isTailChild()}
                            />
                          )}
                        </If>
                      </View>
                    );
                  }}
                </Each>
              </View>
            </View>
          );
        }}
      </Each>
    </View>
  );
}

export interface TableColumnSpec {
  minWidth: number;
  grow: number;
}

const TABLE_CELL_CHROME_PX = 30; // px-3 (24px) + 6px optical metric cushion
const TABLE_MIN_COL_BASE_PX = 52;
const TABLE_MAX_COL_BASE_PX = 240;
const TABLE_BUBBLE_MAX_COL_BASE_PX = 200;

function isWideGlyph(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    cp >= 0x1f300
  );
}

function measureTextSpanWidth(text: string, fontSize: number, mono: boolean, bold: boolean): number {
  let width = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (isWideGlyph(cp)) {
      width += fontSize * (mono ? 1.05 : 1.02);
    } else if (mono) {
      width += fontSize * 0.63;
    } else if (cp === 0x20) {
      width += fontSize * 0.28;
    } else if ("ilI1.,:;!|'\"()[]/-".includes(ch)) {
      width += fontSize * 0.36;
    } else if ((cp >= 0x41 && cp <= 0x5a) || ch === "m" || ch === "w" || ch === "@" || ch === "#" || ch === "%") {
      width += fontSize * 0.72;
    } else {
      width += fontSize * 0.57;
    }
  }
  return bold && !mono ? width * 1.05 : width;
}

function measureCellLineWidth(
  content: readonly TextViewInline[],
  fontSize: number,
  codeFontSize: number,
  bold: boolean,
): number {
  let maxLine = 0;
  let current = 0;
  const walk = (nodes: readonly TextViewInline[], isBold: boolean) => {
    for (const n of nodes) {
      if (n.type === "text") {
        const parts = n.text.split("\n");
        for (let i = 0; i < parts.length; i++) {
          if (i > 0) {
            if (current > maxLine) maxLine = current;
            current = 0;
          }
          current += measureTextSpanWidth(parts[i], fontSize, false, isBold);
        }
      } else if (n.type === "code") {
        current += measureTextSpanWidth(n.code, codeFontSize, true, false);
      } else if (n.type === "keyboard") {
        current += measureTextSpanWidth(n.text, codeFontSize, true, false);
      } else if (n.type === "break") {
        if (current > maxLine) maxLine = current;
        current = 0;
      } else if (n.type === "strong") {
        walk(n.content, true);
      } else if (n.type === "small" || n.type === "subscript" || n.type === "superscript") {
        current += measureCellLineWidth(n.content, Math.max(9, Math.round(fontSize * 0.85)), codeFontSize, isBold);
      } else if ("content" in n && n.content) {
        walk(n.content, isBold);
      }
    }
  };
  walk(content, bold);
  return Math.max(maxLine, current);
}

/**
 * Computes content-proportional column widths for `VeiledTableView` so compact
 * numeric columns stay tight, monospace identifiers do not get crushed mid-word,
 * and long prose columns wrap cleanly without blowing out horizontal scroll.
 */
export function tableColumnSpecs(
  block: Extract<TextViewBlock, { type: "table" }>,
  inBubble = false,
): TableColumnSpec[] {
  const rows = block.rows ?? [];
  let colCount = block.head.length;
  for (const row of rows) {
    if (row.length > colCount) colCount = row.length;
  }
  if (colCount === 0) return [];

  const mobileBoost = inBubble && !platform.desktop ? 16 / 14 : 1;
  const scale = (readingSize() / FONT_SIZES.reading.default) * mobileBoost;
  const headFont = Math.round(readingFontSize("xs") * mobileBoost);
  const headCodeFont = Math.round(inlineCodeSize("xs") * mobileBoost);
  const bodyFont = Math.round(readingFontSize("sm") * mobileBoost);
  const bodyCodeFont = Math.round(inlineCodeSize("sm") * mobileBoost);
  const minFloor = Math.round(TABLE_MIN_COL_BASE_PX * scale);
  const maxCap = Math.round((inBubble ? TABLE_BUBBLE_MAX_COL_BASE_PX : TABLE_MAX_COL_BASE_PX) * scale);

  const specs: TableColumnSpec[] = new Array(colCount);
  for (let c = 0; c < colCount; c++) {
    let maxText = 0;
    const headCell = block.head[c];
    if (headCell) {
      maxText = Math.max(maxText, measureCellLineWidth(headCell.content, headFont, headCodeFont, true));
    }
    for (const row of rows) {
      const cell = row[c];
      if (!cell) continue;
      maxText = Math.max(maxText, measureCellLineWidth(cell.content, bodyFont, bodyCodeFont, false));
    }
    const natural = Math.ceil(maxText) + TABLE_CELL_CHROME_PX;
    const minWidth = Math.max(minFloor, Math.min(maxCap, natural));
    const overflow = Math.max(0, Math.min(maxCap * 2, natural) - minWidth);
    const grow = Math.max(1, Math.round(minWidth * 0.5 + overflow * 2));
    specs[c] = { minWidth, grow };
  }
  return specs;
}

const FALLBACK_COL_SPEC: TableColumnSpec = { minWidth: 96, grow: 48 };

function VeiledTableView(props: {
  block: Extract<TextViewBlock, { type: "table" }>;
  blockIdx: () => number;
  settled: boolean;
  chunks: () => ReadonlyMap<string, VeilChunk[]>;
  inBubble?: boolean;
}) {
  const columns = computed(() => tableColumnSpecs(props.block, props.inBubble));
  const totalMinWidth = computed(() => columns().reduce((sum, spec) => sum + spec.minWidth, 0));
  const cellStyle = (col: number): ViewStyle => {
    const spec = columns()[col] ?? FALLBACK_COL_SPEC;
    return {
      minWidth: spec.minWidth,
      flexBasis: spec.minWidth,
      flexGrow: spec.grow,
      flexShrink: 0,
    };
  };
  const alignClass = (col: number) => {
    const a = props.block.align?.[col];
    if (a === "right") return "text-right";
    if (a === "center") return "text-center";
    return "text-left";
  };

  return (
    <View class="group relative">
      <View
        selectable
        class={`overflow-hidden rounded-lg corner-squircle border ${
          props.inBubble ? "border-hairline bg-background/70" : "border-border"
        }`}
      >
        <Scroll horizontal class="w-full" onTouchStartCapture={markHorizontalScrollTouch}>
          <View class="min-w-full" style={totalMinWidth() > 0 ? { width: totalMinWidth() } : undefined}>
            <View class={`flex-row border-b ${props.inBubble ? "border-hairline bg-background/90" : "border-border bg-muted"}`}>
              <Each of={props.block.head} key="index">
                {(cell, c) => (
                  <View class="px-3 py-1.5" style={cellStyle(c())}>
                    <Text class={`${props.inBubble ? bubbleType("xs") : `${readingType("xs")} ${readingLeading("xs")}`} font-semibold ${alignClass(c())}`}>
                      {renderVeiledInlines(cell().content, props.chunks().get(`th:${props.blockIdx()}:${c()}`) ?? [], "muted", props.inBubble, "xs", true)}
                    </Text>
                  </View>
                )}
              </Each>
            </View>
            <Each of={props.block.rows ?? []} key="index">
              {(row, r) => (
                <View class={`flex-row ${r() > 0 ? "border-t border-hairline" : ""}`}>
                  <Each of={row()} key="index">
                    {(cell, c) => (
                      <View class="px-3 py-1.5" style={cellStyle(c())}>
                        <Text class={`${props.inBubble ? bubbleType("sm") : `${readingType("sm")} ${readingLeading("sm")}`} ${alignClass(c())}`}>
                          {renderVeiledInlines(cell().content, props.chunks().get(`td:${props.blockIdx()}:${r()}:${c()}`) ?? [], "fg", props.inBubble, "sm", true)}
                        </Text>
                      </View>
                    )}
                  </Each>
                </View>
              )}
            </Each>
          </View>
        </Scroll>
      </View>
      <If when={props.settled}>
        <ExpandButton onPress={() => zoomTable(props.block)} />
      </If>
    </View>
  );
}

function FallbackTextViewBlock(props: { block: TextViewBlock; settled: boolean; inBubble?: boolean }) {
  const getStream = MediaStreamContext();
  const scrollable = props.block.type === "codeBlock" || props.block.type === "table";
  const classes = () => {
    const base = props.inBubble ? bubbleProseClasses() : proseClasses();
    if (props.block.type !== "table") return base;
    return { ...base, code: base.code.replace(/\bpx-1\b/g, "").replace(/\s+/g, " ").trim() };
  };
  const view = (
    <TextView
      document={{ blocks: [props.block] }}
      classes={classes()}
      selectable
      links="report"
      onLinkPress={({ url }) => openProseLink(url)}
      codeBlockScrollbar={false}
      tableScrollbar={false}
      codeBlockActions={props.settled ? [{ id: "copy", label: tr("Copy code", "复制代码") }] : undefined}
      onImagePress={({ image }) => zoomImage(image, getStream)}
    />
  );
  return scrollable ? <View onTouchStartCapture={markHorizontalScrollTouch}>{view}</View> : view;
}

/**
 * One block of a reply, a row of the chat's list of its own. A reply is not
 * one row: a row that outgrows the viewport makes the list lay everything out
 * again with every delta (and show a blank frame doing it), and a finished
 * long reply could not be recycled. As rows, only the block being written
 * changes while a reply streams.
 */
export interface ProseRow {
  kind: "prose";
  id: string;
  /** The transcript row (the reply) this is a block of. */
  rowId: string;
  index: number;
  /** The block; absent on the row of the reply's footnotes. */
  block?: TextViewBlock;
  footnotes?: TextViewDocument["footnotes"];
  /** The last block of a reply that is still streaming: the one that grows. */
  tail: boolean;
  /** What is fading in this reply, by element key, as of when this block last changed. */
  chunks: ReadonlyMap<string, VeilChunk[]>;
  /** Present in Pip persona IM mode: carries the lead avatar slot and turn metadata. */
  pip?: PipRowSlot;
}

interface ProseEntry {
  /** The exact display-row object that produced these blocks; settled rows can hit without re-reading stream/pacer state. */
  source?: object;
  text: string;
  streaming: boolean;
  reduced: boolean;
  pipKey: string;
  rows: ProseRow[];
  /** Each streaming block as JSON: what tells a block that changed from one that did not. Settled entries never retain these copies. */
  shapes?: string[];
  /** Parsed blocks cached so incremental tail updates reuse settled prefix blocks in O(tail). */
  blocks: TextViewBlock[];
  /** Character offset in `text` where the incremental reparse window starts (`stableCount` blocks before it). */
  stableOffset: number;
  /** Number of leading blocks before `stableOffset` guaranteed untouched by appends. */
  stableCount: number;
  /** Whether `text` contains reference-style link definitions (`[id]: url`), requiring full parse. */
  hasRefDefs: boolean;
  /** A streaming reply's boundary scan over `text`, carried while it only grows. */
  scan?: BoundaryScan;
  /** A streaming reply's fence scan over `text.slice(fencesAt)`, the tail the mender reads. */
  fences?: FenceScan;
  fencesAt?: number;
  /** `text.length` when the anchor last refused to advance past a block the next text still continues. */
  heldAt?: number;
  /** Upper bound on when the fades `rows` reference finish (`Infinity` until first measured). */
  veilEnd: number;
}

/** One iMessage-style incoming SMS bubble projected from a settled Pip reply. */
export interface PipBubbleRow {
  kind: "pip-bubble";
  versions?: MessageVersion[];
  edited?: boolean;
  /** Transient runtime marker while the daemon is editing this answer in place. */
  editing?: boolean;
  id: string;
  /** The underlying transcript text row id (used to skip pop-in animation on loaded history). */
  rowId: string;
  /** Settled message epoch-ms timestamp when present. */
  at?: number;
  /** Position inside this message's bubble cluster (0-based, drives staggered pop-in). */
  bubbleIndex: number;
  /** First bubble of the message cluster (tight top corners on subsequent bubbles). */
  first: boolean;
  /** Last bubble of the message cluster (carries curved tail + bottom-left Pip avatar when `pip.tail`). */
  last: boolean;
  /** Parsed Markdown blocks rendered inside this bubble. */
  blocks: TextViewBlock[];
  /** Footnotes attached to the last bubble when present. */
  footnotes?: TextViewDocument["footnotes"];
  /** Plain text for copying this single bubble. */
  copyText: string;
  /** Full reply text across all bubbles in this turn (for "Copy full reply"). */
  fullText: string;
  /** True when the bubble contains wide structured content (code block / table). */
  wide: boolean;
  /** True when the bubble is purely media (renders borderless rounded media like an iMessage photo). */
  mediaOnly?: boolean;
  /** Pip turn slot metadata (`lead` on first bubble, `tail` on final bubble). */
  pip: PipRowSlot;
}

interface PipBubbleEntry {
  text: string;
  pipKey: string;
  rows: PipBubbleRow[];
}

const pipBubbleByConversation = new Map<number, Map<string, PipBubbleEntry>>();
const proseByConversation = new Map<number, Map<string, ProseEntry>>();
let activeProseConversation = 0;
let auxiliaryProseConversation = 0;

/**
 * Allocates a negative prose bucket for an auxiliary surface (a split pane or
 * document orb). Positive keys belong to real chat conversations; zero is the
 * headless/test default. The bucket is the caller's until it evicts it.
 */
export function allocateProseConversation(): number {
  return --auxiliaryProseConversation;
}

function pipBubbleEntriesFor(key: number): Map<string, PipBubbleEntry> {
  let map = pipBubbleByConversation.get(key);
  if (!map) pipBubbleByConversation.set(key, (map = new Map()));
  return map;
}

function proseEntriesFor(key: number): Map<string, ProseEntry> {
  let map = proseByConversation.get(key);
  if (!map) proseByConversation.set(key, (map = new Map()));
  return map;
}

function activePipBubbleEntries(): Map<string, PipBubbleEntry> {
  return pipBubbleEntriesFor(activeProseConversation);
}

function activeProseEntries(): Map<string, ProseEntry> {
  return proseEntriesFor(activeProseConversation);
}

/** Diagnostic cache shape used by long-session memory tests. */
export function proseCacheStats(): { conversations: number; proseEntries: number; pipBubbleEntries: number } {
  let proseEntries = 0;
  let pipBubbleEntries = 0;
  for (const entries of proseByConversation.values()) proseEntries += entries.size;
  for (const entries of pipBubbleByConversation.values()) pipBubbleEntries += entries.size;
  return { conversations: new Set([...proseByConversation.keys(), ...pipBubbleByConversation.keys()]).size, proseEntries, pipBubbleEntries };
}

/** Latest finish time of any fade still referenced by cached `rows` (0 when they are all settled). */
function rowsVeilEnd(rows: readonly ProseRow[]): number {
  let until = 0;
  const seen = new Set<ReadonlyMap<string, VeilChunk[]>>();
  for (const row of rows) {
    if (seen.has(row.chunks)) continue;
    seen.add(row.chunks);
    for (const list of row.chunks.values()) until = Math.max(until, veilEnd(list));
  }
  return until;
}

/**
 * When the fades cached rows reference finish. Cached rows never advance their
 * veil again, so their fades only run out: a bound already past is the answer
 * without walking the rows again (settled history stays at 0).
 */
function cachedVeilEnd(cache: { rows: readonly ProseRow[]; veilEnd: number }, now: number): number {
  if (cache.veilEnd > now) cache.veilEnd = rowsVeilEnd(cache.rows);
  if (cache.veilEnd <= now) cache.veilEnd = 0;
  return cache.veilEnd;
}

/** Cached rows do not advance their veil again, but returning to them must restart the frame clock they depend on. */
function resumeVeilClockForRows(cache: { rows: readonly ProseRow[]; veilEnd: number }): void {
  if (!cache.veilEnd) return;
  const until = cachedVeilEnd(cache, Date.now());
  if (until) runVeilClock(until);
}

function resumeVeilClockForConversation(key: number): void {
  const entries = proseByConversation.get(key);
  if (!entries) return;
  const now = Date.now();
  let until = 0;
  for (const entry of entries.values()) if (entry.veilEnd) until = Math.max(until, cachedVeilEnd(entry, now));
  if (until > now) runVeilClock(until);
}

const cachedProseRowsByObject = new WeakMap<object, { conversation: number; reduced: boolean; rows: ProseRow[]; veilEnd: number }>();

/** Object-identity hit for immutable settled text rows; streaming rows still flow through the pacer/veil path. */
export function cachedProseRows(row: { id: string; text: string; streaming: boolean; pip?: PipRowSlot }): ProseRow[] {
  if (!row.streaming) {
    const hit = cachedProseRowsByObject.get(row as object);
    if (hit && hit.conversation === activeProseConversation && hit.reduced === reduceMotion()) {
      resumeVeilClockForRows(hit);
      return hit.rows;
    }
  }
  const rows = proseRows(row);
  if (!row.streaming) cachedProseRowsByObject.set(row as object, { conversation: activeProseConversation, reduced: reduceMotion(), rows, veilEnd: Infinity });
  return rows;
}

/**
 * Expands display rows into prose rows with per-row object reuse. Streaming
 * frames copy object references but do not revisit any settled reply's parser,
 * pacer, bubble key, or block expansion.
 */
export function proseExpansion<T extends object & { kind: string; id: string; text: string; streaming: boolean; pip?: PipRowSlot }>(): (rows: readonly T[]) => (T | ProseRow)[] {
  const partsByRow = new WeakMap<object, readonly (T | ProseRow)[]>();
  const materialize = structuralRowMaterializer<T | ProseRow>();
  let lastInput: readonly T[] | undefined;
  let lastOutput: (T | ProseRow)[] = [];
  let cumulative: number[] = [];
  let lastKey = "";
  const partFor = (row: T) => {
    let part = partsByRow.get(row);
    if (!part) {
      part = row.kind === "text" ? cachedProseRows(row) : [row];
      partsByRow.set(row, part);
    }
    return part;
  };
  return (rows) => {
    const key = `${activeProseConversation}:${reduceMotion() ? 1 : 0}`;
    if (rows === lastInput && key === lastKey && displayRowsChangeIndex(rows as unknown as readonly DisplayRow[]) === undefined) return lastOutput;
    let prefix = key === lastKey ? 0 : -1;
    const shared = Math.min(rows.length, lastInput?.length ?? 0);
    const hintedPrefix = displayRowsChangeIndex(rows as unknown as readonly DisplayRow[]);
    if (prefix === -1) prefix = 0;
    else if (hintedPrefix !== undefined && hintedPrefix <= shared) prefix = hintedPrefix;
    else while (prefix < shared && rows[prefix] === lastInput![prefix]) prefix++;
    const prefixOut = prefix > 0 && cumulative.length >= prefix ? cumulative[prefix - 1] : 0;
    const parts: (readonly (T | ProseRow)[])[] = [];
    const nextCumulative = cumulative;
    nextCumulative.length = prefix;
    let count = prefixOut;
    for (let i = prefix; i < rows.length; i++) {
      const part = partFor(rows[i]);
      parts.push(part);
      count += part.length;
      nextCumulative[i] = count;
    }
    const out = materialize(prefixOut, lastOutput, count);
    let outAt = prefixOut;
    for (const part of parts) for (const row of part) out[outAt++] = row;
    lastInput = rows;
    lastOutput = out;
    cumulative = nextCumulative;
    lastKey = key;
    return out;
  };
}

/** Switches the active row-scoped prose/bubble cache bucket without discarding Keep-Alive conversations. */
export function switchProseConversation(key: number) {
  activeProseConversation = key;
  veilUntil = 0;
  resumeVeilClockForConversation(key);
}

/** Evicts a conversation's cached prose/bubble rows once its Keep-Alive surface is evicted. */
export function evictProseConversation(key: number) {
  const prose = proseByConversation.get(key);
  const bubbles = pipBubbleByConversation.get(key);
  const evictedRowIds = new Set<string>([...(prose?.keys() ?? []), ...(bubbles?.keys() ?? [])]);
  proseByConversation.delete(key);
  pipBubbleByConversation.delete(key);
  if (evictedRowIds.size === 0) return;
  for (const entries of proseByConversation.values()) {
    for (const id of entries.keys()) evictedRowIds.delete(id);
  }
  for (const entries of pipBubbleByConversation.values()) {
    for (const id of entries.keys()) evictedRowIds.delete(id);
  }
  if (evictedRowIds.size > 0) {
    evictVeilRows(evictedRowIds);
    evictPacerRows(evictedRowIds);
  }
}

interface SettledMarkdownParse {
  blocks: TextViewBlock[];
  footnotes?: TextViewDocument["footnotes"];
  chars: number;
}

/**
 * Settled Markdown parsing is pure: the same source always produces the same
 * blocks. Keep a bounded LRU across conversation switches (whose row-scoped
 * prose cache intentionally clears) so revisiting a large conversation does
 * not parse every settled reply again. The cached blocks are treated as
 * immutable, exactly as `TextView.parse` hands them out.
 */
const SETTLED_MARKDOWN_CACHE_ENTRIES = 300;
const SETTLED_MARKDOWN_CACHE_CHARS = 350_000;
const settledMarkdownParses = new Map<string, SettledMarkdownParse>();
let settledMarkdownParseChars = 0;

function parseSettledMarkdown(source: string): SettledMarkdownParse {
  const hit = settledMarkdownParses.get(source);
  if (hit) {
    settledMarkdownParses.delete(source);
    settledMarkdownParses.set(source, hit);
    return hit;
  }
  const doc = TextView.parse(mendTableBlockBoundaries(source), { streaming: false });
  const entry: SettledMarkdownParse = {
    blocks: doc.blocks,
    ...(doc.footnotes ? { footnotes: doc.footnotes } : {}),
    chars: source.length,
  };
  settledMarkdownParses.set(source, entry);
  settledMarkdownParseChars += source.length;
  while (
    settledMarkdownParses.size > SETTLED_MARKDOWN_CACHE_ENTRIES ||
    (settledMarkdownParseChars > SETTLED_MARKDOWN_CACHE_CHARS && settledMarkdownParses.size > 1)
  ) {
    const oldest = settledMarkdownParses.keys().next().value;
    if (oldest === undefined) break;
    const gone = settledMarkdownParses.get(oldest);
    settledMarkdownParses.delete(oldest);
    settledMarkdownParseChars -= gone?.chars ?? 0;
  }
  return entry;
}

/** Clears all row-scoped cached blocks, pacers and veils; the pure settled-Markdown parse cache intentionally survives. */
export function clearProseState() {
  proseByConversation.clear();
  pipBubbleByConversation.clear();
  clearPacers();
  clearVeils();
  veilUntil = 0;
}

/** Reference link or footnote definitions (`[label]: url` / `[^1]: note`) act at a distance across blocks. */
const REF_DEF_RE = /(?:^|\n)[ ]{0,3}\[[^\]]+\]:[ \t]/;

/** `findIncrementalBoundary`'s state over the finished lines of a growing text. */
interface BoundaryScan {
  /** Start of the first line not folded in yet (the unfinished last line). */
  pos: number;
  inFence: { ch: "`" | "~"; len: number } | null;
  prevBlankEnd: number;
  /** The last three boundaries found, oldest first. */
  boundaries: number[];
}

const freshBoundaryScan = (): BoundaryScan => ({ pos: 0, inFence: null, prevBlankEnd: -1, boundaries: [] });

/** Folds the line of `source` starting at `pos` (ending at `nl`, -1 for the end) into `scan`; the boundary it starts, or -1. */
function boundaryLine(scan: BoundaryScan, source: string, pos: number, nl: number): number {
  const lineEnd = nl === -1 ? source.length : nl;
  const rawEnd = lineEnd > pos && source[lineEnd - 1] === "\r" ? lineEnd - 1 : lineEnd;

  let indent = pos;
  while (indent < rawEnd && indent - pos < 3 && source[indent] === " ") indent++;
  const first = source[indent];
  const inFence = scan.inFence;

  if (!inFence) {
    if (first === "`" || first === "~") {
      let fEnd = indent + 1;
      while (fEnd < rawEnd && source[fEnd] === first) fEnd++;
      const fLen = fEnd - indent;
      if (fLen >= 3 && (first !== "`" || !source.slice(fEnd, rawEnd).includes("`"))) {
        scan.inFence = { ch: first, len: fLen };
      }
    } else {
      // Check if this line is completely blank
      let onlySpace = true;
      for (let k = pos; k < rawEnd; k++) {
        if (source[k] !== " " && source[k] !== "\t") {
          onlySpace = false;
          break;
        }
      }
      if (onlySpace && nl !== -1) {
        scan.prevBlankEnd = nl + 1;
      } else if (!onlySpace && scan.prevBlankEnd > 0) {
        // A top-level non-indented paragraph/heading/fence starting after a blank line!
        const boundary = indent - pos === 0 ? scan.prevBlankEnd : -1;
        scan.prevBlankEnd = -1;
        return boundary;
      }
    }
  } else if (first === inFence.ch) {
    let fEnd = indent + 1;
    while (fEnd < rawEnd && source[fEnd] === first) fEnd++;
    if (fEnd - indent >= inFence.len && /^[ \t]*$/.test(source.slice(fEnd, rawEnd))) {
      scan.inFence = null;
      scan.prevBlankEnd = -1;
    }
  }
  return -1;
}

/**
 * Finds a safe byte/char boundary in `source` at least 2 blank-line-separated
 * top-level blocks back from the end (outside any fenced code blocks),
 * so appends only parse O(tail). `scan` carries the finished lines from the
 * previous frame (`source` must extend what it read), so each line is read once.
 */
function findIncrementalBoundary(source: string, scan: BoundaryScan): number {
  let pos = scan.pos;
  for (let nl = source.indexOf("\n", pos); nl !== -1; nl = source.indexOf("\n", pos)) {
    const boundary = boundaryLine(scan, source, pos, nl);
    if (boundary >= 0) {
      scan.boundaries.push(boundary);
      if (scan.boundaries.length > 3) scan.boundaries.shift();
    }
    pos = nl + 1;
  }
  scan.pos = pos;
  // The unfinished last line counts for this text but may still change: read it on a copy.
  const trailing = boundaryLine({ ...scan }, source, pos, -1);
  const boundaries = trailing >= 0 ? [...scan.boundaries, trailing] : scan.boundaries;
  // Keep at least the last 3 blank-line-separated regions in the live tail window so lazy
  // list/quote continuations never cross the boundary.
  return boundaries.length >= 3 ? boundaries[boundaries.length - 3] : 0;
}

/**
 * Whether the live parse from the old anchor is exactly the blocks settled
 * before the new anchor followed by the live parse from the new one. A block
 * the text past the new anchor still continues (a loose list's next item, an
 * open HTML comment) fails this, and the anchor waits instead of splitting it.
 */
function splitAgrees(settled: readonly TextViewBlock[], rest: readonly TextViewBlock[], live: readonly TextViewBlock[]): boolean {
  if (settled.length + rest.length !== live.length) return false;
  for (let index = 0; index < live.length; index++) {
    const part = index < settled.length ? settled[index] : rest[index - settled.length];
    if (JSON.stringify(part, withoutHeadingAnchor) !== JSON.stringify(live[index], withoutHeadingAnchor)) return false;
  }
  return true;
}

/**
 * A heading's anchor slug is numbered against the headings parsed before it
 * (`result`, `result-1`), so a tail parsed on its own restarts that count. The
 * slug is never drawn; while a reply streams its tail keeps that local count,
 * and the settled parse numbers the whole reply.
 */
function withoutHeadingAnchor(this: unknown, key: string, value: unknown): unknown {
  return key === "anchor" && (this as { type?: string }).type === "heading" ? undefined : value;
}

const EMPTY_CHUNKS: Map<string, VeilChunk[]> = new Map();

/** Advances the reply's veil from `startIndex` in one pass, reusing settled prefix chunks in O(tail). */
function advanceDocVeil(
  id: string,
  blocks: readonly TextViewBlock[],
  streaming: boolean,
  startIndex: number,
  prevChunks?: ReadonlyMap<string, VeilChunk[]>,
): Map<string, VeilChunk[]> {
  // Settled history is the common case in a long conversation: it must never
  // allocate a RowVeil, an element map, or native block-fade values at all.
  if (!streaming && !peekRowVeil(id)) return EMPTY_CHUNKS;
  if (streaming) keepRowVeil(id);
  const veil = rowVeil(id);
  if (reduceMotion()) {
    settleVeil(veil);
    veil.seenBlocks = Math.max(veil.seenBlocks, blocks.length);
    if (!streaming) scheduleRowVeilRelease(id, 0);
    return EMPTY_CHUNKS;
  }
  if (isHydratingTranscript()) {
    veil.seeding = true;
    for (const el of veil.elems.values()) el.chunks.length = 0;
  }
  const now = Date.now();
  if (!veil.initialized) {
    beginVeilPass(veil, measureDocChars(blocks), streaming);
    startIndex = 0;
  }

  const chunks = new Map<string, VeilChunk[]>();
  if (startIndex > 0 && prevChunks) {
    for (const [k, list] of prevChunks) {
      if (list.length > 0) chunks.set(k, list);
    }
  }

  for (let i = startIndex; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.type === "paragraph" && isSimpleInline(b.content)) {
      const key = `p:${i}`;
      chunks.set(key, advanceElemVeil(veil, key, flatInlineText(b.content), now));
    } else if (b.type === "heading" && isSimpleInline(b.content)) {
      const key = `h:${i}`;
      chunks.set(key, advanceElemVeil(veil, key, flatInlineText(b.content), now));
    } else if (b.type === "list" && isSimpleList(b.items)) {
      advanceListVeils(veil, b.items, `li:${i}`, now, chunks);
    } else if (b.type === "blockquote" && isSimpleBlockquote(b)) {
      b.children.forEach((qChild, k) => {
        if (qChild.type === "paragraph") {
          const key = `bq:${i}:${k}`;
          chunks.set(key, advanceElemVeil(veil, key, flatInlineText(qChild.content), now));
        } else if (qChild.type === "list" && isSimpleList(qChild.items)) {
          advanceListVeils(veil, qChild.items, `bq:${i}:L${k}`, now, chunks);
        }
      });
    } else if (b.type === "table" && isSimpleTable(b)) {
      advanceTableVeils(veil, b, i, now, chunks);
    } else if (b.type === "codeBlock") {
      const key = `code:${i}`;
      if ((streaming && i === blocks.length - 1) || veil.elems.has(key)) {
        chunks.set(key, advanceElemVeil(veil, key, b.code, now));
      } else if (!veil.seeding && i >= veil.seenBlocks) {
        blockFadeNode(veil, i);
      }
    } else if (!veil.seeding && i >= veil.seenBlocks) {
      blockFadeNode(veil, i);
    }
    veil.seenBlocks = Math.max(veil.seenBlocks, i + 1);
  }

  finishVeilPass(veil);
  let until = 0;
  for (const list of chunks.values()) until = Math.max(until, veilEnd(list));
  runVeilClock(until);
  if (!streaming) {
    // A veil is streaming machinery, not row state. Once the final pass has
    // faded its text chunks and any structural block nodes, dispose the whole
    // RowVeil; the settled ProseRow objects remain the immutable render cache.
    const textWait = Math.max(0, until - now);
    const blockWait = veil.blockNodes.size ? BLOCK_FADE_MS + 48 : 0;
    const delay = veilIsFading(veil) || veil.blockNodes.size ? Math.max(32, textWait, blockWait) : 0;
    scheduleRowVeilRelease(id, delay);
  }
  return chunks;
}

/**
 * The rows of a reply: one per block of its Markdown. While it streams the
 * display parse is mended, and appends past settled blocks
 * parse only the trailing window (`O(tail)`). A block that did not change keeps
 * its exact `ProseRow` object so the virtualized list leaves it untouched.
 */
function pipSlotKey(pip?: PipRowSlot): string {
  if (!pip) return "";
  return `${pip.lead ? 1 : 0}:${pip.tail ? 1 : 0}:${pip.indent ? 1 : 0}:${pip.afterTime ? 1 : 0}:${pip.meta?.turnId ?? ""}:${pip.meta?.durationMs ?? ""}:${pip.meta?.at ?? ""}:${pip.meta?.hasDetails ? 1 : 0}:${pip.meta?.summary ?? ""}`;
}

/**
 * Projects a settled Pip reply into 1..N iMessage-style SMS bubble rows,
 * cached per transcript row id so unchanged bubbles keep exact object identity.
 */
export function pipBubbleRows(row: { id: string; text: string; at?: number; pip?: PipRowSlot; versions?: MessageVersion[]; editing?: boolean }, bucketKey?: number): PipBubbleRow[] {
  const pipBubbleEntries = pipBubbleEntriesFor(bucketKey ?? activeProseConversation);
  const pipKey = `${pipSlotKey(row.pip)}:${row.at ?? ""}:${row.versions?.length ?? 0}:${row.editing ? 1 : 0}`;
  const before = pipBubbleEntries.get(row.id);
  if (before && before.text === row.text && before.pipKey === pipKey) {
    return before.rows;
  }

  const doc = parseSettledMarkdown(mendSettledStrongEmphasis(row.text));
  const groups = groupPipMessageBlocks(doc.blocks, row.text.trim());
  const basePip: PipRowSlot = row.pip ?? { lead: true, tail: true, indent: true };
  const fullText = basePip.fullText || row.text;
  const cwd = workspacePath();
  const home = backend().home();

  const rows: PipBubbleRow[] = groups.map((group, idx) => {
    const isFirst = idx === 0;
    const isLast = idx === groups.length - 1;
    let mediaOnly = false;
    if (group.blocks.length === 1 && group.blocks[0].type === "paragraph") {
      const res = extractBlockMedia(group.blocks[0], cwd, home, `pip-m:${row.id}:${idx}`);
      if (res.mode === "pure") mediaOnly = true;
    }
    const slot: PipRowSlot = {
      ...basePip,
      lead: Boolean(basePip.lead && isFirst),
      tail: Boolean(basePip.tail && isLast),
      indent: true,
      ...(basePip.afterTime && isFirst ? { afterTime: true } : { afterTime: undefined }),
      fullText,
    };
    return {
      kind: "pip-bubble",
      id: `${row.id}#b${idx}`,
      rowId: row.id,
      ...(row.at !== undefined ? { at: row.at } : {}),
      ...(row.versions ? { edited: true, ...(isLast ? { versions: row.versions } : {}) } : {}),
      ...(row.editing ? { editing: true } : {}),
      bubbleIndex: idx,
      first: isFirst,
      last: isLast,
      blocks: group.blocks,
      ...(isLast && doc.footnotes?.length ? { footnotes: doc.footnotes } : {}),
      copyText: group.copyText,
      fullText,
      wide: group.wide,
      ...(mediaOnly ? { mediaOnly: true } : {}),
      pip: slot,
    };
  });

  pipBubbleEntries.set(row.id, { text: row.text, pipKey, rows });
  return rows;
}

export function proseRows(row: { id: string; text: string; streaming: boolean; pip?: PipRowSlot }, bucketKey?: number): ProseRow[] {
  const proseEntries = proseEntriesFor(bucketKey ?? activeProseConversation);
  const reduced = reduceMotion();
  const before = proseEntries.get(row.id);
  if (!row.streaming && before?.source === row && before.reduced === reduced) {
    resumeVeilClockForRows(before);
    return before.rows;
  }
  const hydrating = isHydratingTranscript();
  const text = pacedStreamText(row.id, row.text, row.streaming, reduced, hydrating);
  const pipKey = pipSlotKey(row.pip);
  if (before && before.text === text && before.streaming === row.streaming && before.reduced === reduced && before.pipKey === pipKey) {
    resumeVeilClockForRows(before);
    return before.rows;
  }

  const appended = before !== undefined && text.length >= before.text.length && text.startsWith(before.text);
  const canIncremental =
    row.streaming &&
    before !== undefined &&
    before.streaming &&
    before.reduced === reduced &&
    !before.hasRefDefs &&
    appended &&
    !REF_DEF_RE.test(text.slice(Math.max(0, before.text.lastIndexOf("\n"))));

  let blocks: TextViewBlock[];
  let footnotes: TextViewDocument["footnotes"];
  let settledParse: SettledMarkdownParse | undefined;
  let startIndex = 0;
  let stableOffset = 0;
  let stableCount = 0;
  const hasRefDefs = canIncremental ? false : REF_DEF_RE.test(text);
  // Scans read each finished line once while the reply only grows.
  const scan = row.streaming ? (appended && before.scan) || freshBoundaryScan() : undefined;
  let fences: FenceScan | undefined;
  let fencesAt = 0;
  let heldAt = appended ? before.heldAt : undefined;
  // The anchor moves on only past blocks the live parse agrees are finished: the settled
  // span alone is parsed (never the whole prefix again) and its blocks join the prefix.
  const advance = (from: number, count: number, live: readonly TextViewBlock[]) => {
    if (!scan || text.length - from <= 1200 || (heldAt !== undefined && text.length - heldAt <= 1200)) return;
    const nextBoundary = findIncrementalBoundary(text, scan);
    if (nextBoundary <= from) return;
    const settled = TextView.parse(mendTableBlockBoundaries(text.slice(from, nextBoundary)), { streaming: false }).blocks;
    const rest = TextView.parse(mendStreamingMarkdown(text.slice(nextBoundary)).source, { streaming: true }).blocks;
    if (!splitAgrees(settled, rest, live)) {
      heldAt = text.length;
      return;
    }
    heldAt = undefined;
    stableOffset = nextBoundary;
    stableCount = count + settled.length;
  };

  if (canIncremental && before.stableOffset > 0 && before.stableCount > 0) {
    stableOffset = before.stableOffset;
    stableCount = before.stableCount;
    startIndex = stableCount;
    fencesAt = stableOffset;
    fences = before.fences && before.fencesAt === fencesAt ? before.fences : freshFenceScan();
    const tailMended = mendStreamingMarkdown(text.slice(stableOffset), fences).source;
    const tailDoc = TextView.parse(tailMended, { streaming: true });
    blocks = [...before.blocks.slice(0, stableCount), ...tailDoc.blocks];
    footnotes = tailDoc.footnotes;

    // Advance the incremental anchor forward as the reply grows past ~1200 chars beyond it
    advance(stableOffset, stableCount, tailDoc.blocks);
  } else {
    if (row.streaming) {
      fences = appended && before.fences && before.fencesAt === 0 ? before.fences : freshFenceScan();
      const doc = TextView.parse(mendStreamingMarkdown(text, fences).source, { streaming: true });
      blocks = doc.blocks;
      footnotes = doc.footnotes;
    } else {
      settledParse = parseSettledMarkdown(text);
      blocks = settledParse.blocks;
      footnotes = settledParse.footnotes;
    }

    if (row.streaming && !hasRefDefs) advance(0, 0, blocks);
  }

  const prevChunks = before?.rows[before.rows.length - 1]?.chunks;
  const chunks = advanceDocVeil(row.id, blocks, row.streaming, startIndex, prevChunks);

  const prevShapeCount = before?.shapes?.length ?? 0;
  const prevBlockCount = before?.blocks?.length ?? 0;
  const shapes = row.streaming ? new Array<string>(blocks.length) : undefined;
  const rows: ProseRow[] = new Array(blocks.length);

  // Settled prefix blocks skip JSON.stringify and reuse their exact ProseRow objects!
  if (shapes) {
    for (let i = 0; i < startIndex; i++) {
      shapes[i] = before!.shapes?.[i] ?? JSON.stringify(blocks[i]);
      rows[i] = before!.rows[i];
    }
  }

  for (let index = startIndex; index < blocks.length; index++) {
    const block = blocks[index];
    const tail = row.streaming && index === blocks.length - 1;
    // During streaming only the last block grows between deltas; when the block
    // count is unchanged the non-tail shapes are carried forward verbatim,
    // avoiding one JSON.stringify per interior block per delta.
    const shape = (!tail && blocks.length === prevBlockCount && before?.shapes?.[index])
      ? before.shapes[index]
      : JSON.stringify(block);
    if (shapes) shapes[index] = shape;
    const old = before?.rows[index];
    const pip: PipRowSlot | undefined = row.pip
      ? index === 0
        ? row.pip
        : { lead: false, indent: true, meta: row.pip.meta }
      : undefined;
    if (old?.block && before?.shapes?.[index] === shape && old.tail === tail && before?.pipKey === pipKey) {
      rows[index] = old;
      continue;
    }
    // Block identity is structural, not a stream-phase identity. Replacing a
    // tail key at the exact moment a reply settles makes a virtualized list
    // delete and insert the same paragraph, which is the source of the final
    // one-frame jump. The row keeps its key; its measured height is allowed to
    // settle in place.
    rows[index] = {
      kind: "prose",
      id: `${row.id}#${index}`,
      rowId: row.id,
      index,
      block,
      tail,
      chunks,
      ...(pip ? { pip } : {}),
    };
  }

  if (footnotes?.length) {
    const shape = JSON.stringify(footnotes);
    const old = before?.rows[rows.length];
    const footPip: PipRowSlot | undefined = row.pip ? { lead: false, indent: true, meta: row.pip.meta } : undefined;
    if (shapes) shapes.push(shape);
    rows.push(
      old?.footnotes && before?.shapes?.[rows.length] === shape && before?.pipKey === pipKey
        ? old
        : { kind: "prose", id: `${row.id}#notes`, rowId: row.id, index: rows.length, footnotes, tail: false, chunks, ...(footPip ? { pip: footPip } : {}) },
    );
  }

  proseEntries.set(row.id, {
    source: row,
    text,
    streaming: row.streaming,
    reduced,
    pipKey,
    rows,
    ...(shapes ? { shapes } : {}),
    blocks,
    stableOffset,
    stableCount,
    hasRefDefs,
    ...(scan ? { scan, fences, fencesAt, heldAt } : {}),
    veilEnd: Infinity,
  });
  return rows;
}

/** A block of a reply: veiled text for what streams, `TextView` for the rest. */
export function ProseBlock(props: { row: ProseRow; inBubble?: boolean }) {
  const item = (): TextViewBlock => props.row.block ?? { type: "paragraph", content: [] };
  const index = () => props.row.index;
  const chunksOf = (key: string): VeilChunk[] => (props.row.chunks.get(key) as VeilChunk[] | undefined) ?? [];
  const chunksMap = () => props.row.chunks;

  const fadeStyle = () => {
    const node = peekRowVeil(props.row.rowId)?.blockNodes.get(index()) as AnimatedValue | undefined;
    return node ? { opacity: node } : undefined;
  };

  // Read up to five times a render: extract a paragraph's media once per change.
  const paraMedia = computed(() => {
    const b = item();
    if (!props.row.block || b.type !== "paragraph") return undefined;
    const res = extractBlockMedia(b, workspacePath(), backend().home(), `md:${props.row.rowId}:${index()}`);
    return res.mode === "none" ? undefined : res;
  });
  const asMediaOnly = () => {
    const res = paraMedia();
    return res?.mode === "pure" ? res.items : undefined;
  };
  const asPara = () => {
    const b = item();
    if (!props.row.block || b.type !== "paragraph") return undefined;
    const res = paraMedia();
    if (res?.mode === "pure") return undefined;
    const target = res?.strippedBlock ?? b;
    return isSimpleInline(target.content) ? { block: target, media: res?.items ?? [] } : undefined;
  };
  const asHeading = () => {
    const b = item();
    return b.type === "heading" && isSimpleInline(b.content) ? b : undefined;
  };
  const asList = () => {
    const b = item();
    return b.type === "list" && isSimpleList(b.items) ? b : undefined;
  };
  const asQuote = () => {
    const b = item();
    return b.type === "blockquote" && isSimpleBlockquote(b) ? b : undefined;
  };
  const asTable = () => {
    const b = item();
    return b.type === "table" && isSimpleTable(b) ? b : undefined;
  };
  /** A table the veiled path cannot render (a colspan or a nested block) still gets its expand affordance. */
  const asFallbackTable = () => {
    const b = item();
    return b.type === "table" && !isSimpleTable(b) ? b : undefined;
  };
  // Keep `StreamingCodeCard` mounted not only while it is the tail block, but also while
  // its trailing chunks finish dissolving — once the last chunk reaches alpha 1, hand off
  // seamlessly to `TextView` syntax highlighting + Copy button without snapping mid-fade!
  // (That last frame ends this condition and runs the card once more, in either order: the
  // card reads its block null-safe, as by then there may be none to read.)
  const asStreamingCode = () => {
    const b = item();
    if (b.type !== "codeBlock") return undefined;
    if (props.row.tail) return b;
    const codeChunks = chunksOf(`code:${index()}`);
    if (codeChunks.length === 0) return undefined;
    const now = sampleVeilFrameNow(codeChunks);
    const stillFading = codeChunks.some((c) => chunkAlpha(codeChunks, c, now) < 1);
    return stillFading ? b : undefined;
  };
  // A coding reply's words keep a reading measure; its code and tables take the whole stage.
  const measure = () => {
    if (props.inBubble) return undefined;
    const type = props.row.block?.type;
    return type === "codeBlock" || type === "table" ? undefined : chatProseMeasure();
  };

  return (
    <If
      when={props.row.block}
      else={
        <TextView
          class={measure()}
          document={{ blocks: [], footnotes: props.row.footnotes ?? [] }}
          classes={props.inBubble ? bubbleProseClasses() : proseClasses()}
          selectable
          links="report"
          onLinkPress={({ url }) => openProseLink(url)}
          codeBlockScrollbar={false}
          tableScrollbar={false}
        />
      }
    >
      <View class={measure()} style={fadeStyle()}>
        <If
          when={asMediaOnly()}
          else={
            <If
              when={asPara()}
              else={
                <If
                  when={asHeading()}
                  else={
                    <If
                      when={asList()}
                      else={
                        <If
                          when={asQuote()}
                          else={
                            <If
                              when={asTable()}
                              else={
                                <If
                                  when={asFallbackTable()}
                                  else={
                                    <If
                                      when={asStreamingCode()}
                                      else={
                                        <View class="gap-2">
                                          <FallbackTextViewBlock block={paraMedia()?.strippedBlock ?? item()} settled={!props.row.tail} inBubble={props.inBubble} />
                                          <If when={paraMedia()?.mode === "mixed"}>
                                            <MediaGallery items={paraMedia()!.items} />
                                          </If>
                                        </View>
                                      }
                                    >
                                      {(codeBlock) => <StreamingCodeCard code={codeBlock()?.code ?? ""} chunks={chunksOf(`code:${index()}`)} />}
                                    </If>
                                  }
                                >
                                  {(tableBlock) => (
                                    <View class="group relative">
                                      <FallbackTextViewBlock block={tableBlock()} settled={!props.row.tail} inBubble={props.inBubble} />
                                      <If when={!props.row.tail}>
                                        <ExpandButton onPress={() => zoomTable(tableBlock())} />
                                      </If>
                                    </View>
                                  )}
                                </If>
                              }
                            >
                              {(tableBlock) => <VeiledTableView block={tableBlock()} blockIdx={index} settled={!props.row.tail} chunks={chunksMap} inBubble={props.inBubble} />}
                            </If>
                          }
                        >
                          {(quote) => (
                            <View class={props.inBubble ? "gap-1 border-l-2 border-brand/35 pl-3" : "gap-1.5 border-l-2 border-brand/35 pl-3.5"} selectable>
                              <Each of={quote().children} key="index">
                                {(qChild, k) => {
                                  const isTailChild = () => props.row.tail && k() === quote().children.length - 1;
                                  return (
                                    <View>
                                      <If when={qChild().type === "paragraph" ? (qChild() as Extract<TextViewBlock, { type: "paragraph" }>) : undefined}>
                                        {(qp) => (
                                          <VeiledText
                                            textClass={`${props.inBubble ? bubbleType() : `${readingType()} ${readingLeading()}`} italic`}
                                            content={qp().content}
                                            chunks={chunksOf(`bq:${index()}:${k()}`)}
                                            baseTone="muted"
                                            inBubble={props.inBubble}
                                            streaming={isTailChild()}
                                          />
                                        )}
                                      </If>
                                      <If when={qChild().type === "list" ? (qChild() as Extract<TextViewBlock, { type: "list" }>) : undefined}>
                                        {(qList) => (
                                          <VeiledListView
                                            block={qList()}
                                            prefix={`bq:${index()}:L${k()}`}
                                            depth={0}
                                            baseTone="muted"
                                            chunks={chunksMap}
                                            inBubble={props.inBubble}
                                            streaming={isTailChild()}
                                          />
                                        )}
                                      </If>
                                    </View>
                                  );
                                }}
                              </Each>
                            </View>
                          )}
                        </If>
                      }
                    >
                      {(listBlock) => (
                        <VeiledListView
                          block={listBlock()}
                          prefix={`li:${index()}`}
                          depth={0}
                          baseTone="fg"
                          chunks={chunksMap}
                          inBubble={props.inBubble}
                          streaming={props.row.tail}
                        />
                      )}
                    </If>
                  }
                >
                  {(heading) => {
                    const key = () => `h:${index()}`;
                    return (
                      <VeiledText
                        selectable
                        outerClass={headingMarginClass(heading().level, index(), props.inBubble)}
                        role="header"
                        accessibilityLevel={heading().level}
                        textClass={headingTextClass(heading().level, props.inBubble)}
                        content={heading().content}
                        chunks={chunksOf(key())}
                        baseTone="fg"
                        inBubble={props.inBubble}
                        token={HEADING_TOKENS[heading().level] ?? "md"}
                        streaming={props.row.tail}
                      />
                    );
                  }}
                </If>
              }
            >
              {(para) => {
                const key = () => `p:${index()}`;
                return (
                  <View class="gap-2">
                    <VeiledText
                      selectable
                      textClass={props.inBubble ? bubbleType() : `${readingType()} ${readingLeading()}`}
                      content={para().block.content}
                      chunks={chunksOf(key())}
                      baseTone="fg"
                      inBubble={props.inBubble}
                      streaming={props.row.tail}
                    />
                    <If when={para().media.length > 0}>
                      <MediaGallery items={para().media} />
                    </If>
                  </View>
                );
              }}
            </If>
          }
        >
          {(items) => <MediaGallery items={items()} class={props.inBubble ? "" : "py-1.5"} />}
        </If>
      </View>
    </If>
  );
}

/** Renders the Markdown blocks of a single settled Pip SMS bubble using bubble-tuned styling. */
export function PipBubbleBlocks(props: { row: PipBubbleRow; style?: ViewStyle }) {
  return (
    <View class="min-w-0 max-w-full gap-2" style={props.style}>
      <Each of={props.row.blocks} key="index">
        {(block, i) => (
          <ProseBlock
            inBubble
            row={{
              kind: "prose",
              id: `${props.row.id}:${i()}`,
              rowId: props.row.rowId,
              index: i(),
              block: block(),
              tail: false,
              chunks: EMPTY_CHUNKS,
            }}
          />
        )}
      </Each>
      <If when={props.row.footnotes?.length}>
        <ProseBlock
          inBubble
          row={{
            kind: "prose",
            id: `${props.row.id}:notes`,
            rowId: props.row.rowId,
            index: props.row.blocks.length,
            footnotes: props.row.footnotes,
            tail: false,
            chunks: EMPTY_CHUNKS,
          }}
        />
      </If>
    </View>
  );
}
