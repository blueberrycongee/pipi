import { TextView } from "nsh/base";
import type { TextViewBlock, TextViewInline } from "nsh/base";
import { tf, tr } from "../lib/i18n";
import { closeHangingInline } from "../lib/mend";
import { previewMarkdownSource, stripUnclosedPreviewInlineMarkers } from "../sidecar/preview-text.mjs";

/**
 * The home list is one row per Super Agent, never one per conversation: the
 * conversations a Super Agent started are aggregated onto it, so the reader
 * only sees "this one is working for me", "this one waits on me", "this one
 * has news". Pure so the ordering and the wording can be checked without a
 * computer behind them.
 */

export type AgentKind = "blocked" | "failed" | "working" | "unread" | "idle";

/** How strongly the row's one subtitle line is said. Never a colour by name. */
export type SubtitleEmphasis = "warning" | "destructive" | "working" | "subtle" | "muted";

export interface AgentRowSummary {
  key: string;
  title: string;
  personaId?: string;
  /** One of the other computers: its state is only what it reports. */
  remote: boolean;
  /** The computer that holds it is not reachable now. */
  offline: boolean;
  blocked: boolean;
  failed: boolean;
  working: boolean;
  /** Messages not read yet, on the Super Agent or on the sessions it started. */
  unread: number;
  /** Sessions it started that are still at work. */
  workingSubtasks: number;
  time: number;
  /** A quiet line the Super Agent was given when it was made. */
  preview?: string;
  hostName?: string;
}

export interface PreviewMarkdownSpan {
  text: string;
  bold?: boolean;
  italic?: boolean;
  code?: boolean;
  strike?: boolean;
}

type PreviewSpanFlags = Pick<PreviewMarkdownSpan, "bold" | "italic" | "code" | "strike">;

function pushPreviewSpan(out: PreviewMarkdownSpan[], text: string, flags: PreviewSpanFlags = {}) {
  if (!text) return;
  const last = out.at(-1);
  if (last && last.bold === flags.bold && last.italic === flags.italic && last.code === flags.code && last.strike === flags.strike) {
    last.text += text;
    return;
  }
  out.push({
    text,
    ...(flags.bold ? { bold: true } : {}),
    ...(flags.italic ? { italic: true } : {}),
    ...(flags.code ? { code: true } : {}),
    ...(flags.strike ? { strike: true } : {}),
  });
}

function collectPreviewInlines(content: readonly TextViewInline[], flags: PreviewSpanFlags, out: PreviewMarkdownSpan[], imageFallback: string) {
  for (const node of content) {
    switch (node.type) {
      case "text":
        pushPreviewSpan(out, node.text, flags);
        break;
      case "strong":
        collectPreviewInlines(node.content, { ...flags, bold: true }, out, imageFallback);
        break;
      case "emphasis":
        collectPreviewInlines(node.content, { ...flags, italic: true }, out, imageFallback);
        break;
      case "strikethrough":
        collectPreviewInlines(node.content, { ...flags, strike: true }, out, imageFallback);
        break;
      case "code":
        pushPreviewSpan(out, node.code, { ...flags, code: true });
        break;
      case "keyboard":
        pushPreviewSpan(out, node.text, { ...flags, code: true });
        break;
      case "image":
        pushPreviewSpan(out, node.alt || node.title || imageFallback, flags);
        break;
      case "break":
        pushPreviewSpan(out, " ", flags);
        break;
      case "math":
        pushPreviewSpan(out, node.tex, flags);
        break;
      case "link":
        collectPreviewInlines(node.content, flags, out, imageFallback);
        break;
      default:
        if ("content" in node && node.content) collectPreviewInlines(node.content, flags, out, imageFallback);
        else if ("text" in node && typeof node.text === "string") pushPreviewSpan(out, node.text, flags);
        break;
    }
  }
}

function collectPreviewBlocks(blocks: readonly TextViewBlock[], out: PreviewMarkdownSpan[], imageFallback: string) {
  for (const block of blocks) {
    if (block.type === "paragraph" || block.type === "heading") collectPreviewInlines(block.content, {}, out, imageFallback);
    else if (block.type === "codeBlock") pushPreviewSpan(out, block.code, { code: true });
    else if (block.type === "blockquote") collectPreviewBlocks(block.children, out, imageFallback);
    else if (block.type === "list") {
      for (const item of block.items) collectPreviewBlocks(item.children, out, imageFallback);
    } else if (block.type === "table") {
      for (const cell of block.head) collectPreviewInlines(cell.content, {}, out, imageFallback);
      for (const row of block.rows ?? []) for (const cell of row) collectPreviewInlines(cell.content, {}, out, imageFallback);
    }
  }
}

/** Parses the row's quiet preview line into inline runs; block scaffolding and link destinations never survive it. */
export function parsePreviewMarkdown(text: string): PreviewMarkdownSpan[] {
  const imageFallback = tr("[Image]", "[图片]");
  const source = previewMarkdownSource(text, { imageFallback });
  if (!source) return [];
  const mended = closeHangingInline(source);
  const safe = stripUnclosedPreviewInlineMarkers(mended).trim();
  if (!safe) return [];
  const out: PreviewMarkdownSpan[] = [];
  collectPreviewBlocks(TextView.parse(safe, { streaming: false }).blocks, out, imageFallback);
  return out;
}

/** What assistive technology reads for a preview: its words only, never Markdown punctuation or link paths. */
export function plainPreviewText(text: string): string {
  return parsePreviewMarkdown(text)
    .map((span) => span.text)
    .join("")
    .replace(/\s+/g, " ")
    .trim();
}

/** The row's display precedence when several states are true at once; never its position in the list. */
export function agentKind(row: AgentRowSummary): AgentKind {
  if (row.blocked) return "blocked";
  if (row.failed) return "failed";
  if (row.working) return "working";
  if (row.unread > 0) return "unread";
  return "idle";
}

/**
 * A pure IM timeline: the latest activity first, with unread, waiting, and
 * working states never changing position. Ties are deterministic — the default
 * Pip first, then the row key.
 */
export function orderAgents<T extends AgentRowSummary>(rows: readonly T[]): T[] {
  return [...rows].sort((a, b) => {
    if (b.time !== a.time) return b.time - a.time;
    if (a.personaId === "default" && b.personaId !== "default") return -1;
    if (b.personaId === "default" && a.personaId !== "default") return 1;
    return a.key.localeCompare(b.key);
  });
}

/** The single line under a Super Agent's name. */
export function agentSubtitle(
  row: AgentRowSummary,
  options: { multiHost?: boolean } = {},
): { text: string; emphasis: SubtitleEmphasis; previewText?: string; hostSuffix?: string } {
  const kind = agentKind(row);
  if (kind === "blocked") return { text: tr("Waiting for your confirmation", "等你确认"), emphasis: "warning" };
  if (kind === "failed") return { text: tr("Needs attention", "执行遇到问题"), emphasis: "destructive" };
  if (kind === "working") {
    return {
      text:
        row.workingSubtasks > 0
          ? tf("Working on {n} tasks…", "正在处理 {n} 项任务…", { n: row.workingSubtasks })
          : tr("Thinking…", "正在思考…"),
      emphasis: "working",
    };
  }
  if (row.offline) {
    const host = row.hostName || tr("The computer", "电脑");
    return { text: tf("{host} is offline", "{host} 当前离线", { host }), emphasis: "subtle" };
  }
  const preview = row.preview?.trim();
  const base = preview || tr("Ready for your next task", "随时可以分派任务");
  const place = options.multiHost && row.remote && row.hostName ? ` · ${row.hostName}` : "";
  return { text: `${base}${place}`, emphasis: "muted", previewText: base, hostSuffix: place || undefined };
}

/** Whether the row asks the reader for something (it carries a count or a mark). */
export function agentNeedsReader(row: AgentRowSummary): boolean {
  return row.blocked || row.failed || row.unread > 0;
}
