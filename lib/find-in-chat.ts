import type { TextViewBlock, TextViewDocument } from "nsh/base";
import type { GroupMessage } from "../pi/daemon";
import { describeActiveStep, describeActivity, describeToolsSummary, describeTurn, thinkingLabel } from "../pi/turns";
import { flatInlineText } from "../views/Prose";
import type { ChatRow } from "../views/Rows";
import { splitDocMessage } from "./doc-wire";
import { tfFor, tpFor, trFor } from "./i18n";
import type { Lang } from "./language";
import { splitFileMessage } from "./media";

export type FindMatchState = "none" | "match" | "current";

export interface FindChatOptions {
  lang?: Lang;
  /** Returns true when a collapsible row (such as `thinking`) is currently unfolded on screen. */
  isExpanded?: (rowId: string) => boolean;
}

export interface ChatFindMatch {
  index: number;
  rowId: string;
}

export interface GroupFindMatch {
  rowId: string;
}

function extractBlockText(block: TextViewBlock): string {
  switch (block.type) {
    case "paragraph":
    case "heading":
      return flatInlineText(block.content);
    case "codeBlock":
      return block.code;
    case "blockquote":
      return block.children.map(extractBlockText).filter(Boolean).join("\n");
    case "list":
      return block.items
        .map((item) => item.children.map(extractBlockText).filter(Boolean).join("\n"))
        .filter(Boolean)
        .join("\n");
    case "table": {
      const head = block.head.map((cell) => flatInlineText(cell.content)).filter(Boolean).join(" ");
      const rows = (block.rows ?? [])
        .map((row) => row.map((cell) => flatInlineText(cell.content)).filter(Boolean).join(" "))
        .filter(Boolean)
        .join("\n");
      return [head, rows].filter(Boolean).join("\n");
    }
    case "math":
      return block.tex;
    case "details": {
      const summary = flatInlineText(block.summary);
      if (!block.open) return summary;
      const body = block.children.map(extractBlockText).filter(Boolean).join("\n");
      return [summary, body].filter(Boolean).join("\n");
    }
    case "custom":
      return [
        block.text ?? "",
        block.content ? flatInlineText(block.content) : "",
        ...(block.children ?? []).map(extractBlockText),
      ]
        .filter(Boolean)
        .join("\n");
    case "rule":
      return "";
  }
}

function extractFootnotesText(footnotes: TextViewDocument["footnotes"]): string {
  if (!footnotes?.length) return "";
  return footnotes
    .map((fn) => fn.children.map(extractBlockText).filter(Boolean).join("\n"))
    .filter(Boolean)
    .join("\n");
}

function stripUserWireTags(text: string): string {
  return splitDocMessage(splitFileMessage(text).said).said;
}

/**
 * Extracts the searchable visible text of any of the 19 `ChatRow` kinds.
 *
 * - `pip-bubble` uses `row.copyText` only (never `row.fullText`) so multi-bubble turns match once per bubble.
 * - `user` strips `<pipi-file>` / `<pipi-doc>` wire tags before matching.
 * - Collapsible rows (`turn`, `activity`, `thinking`, `delivery-group`, `event-group`) search their visible top-level
 *   summary only (plus `row.text` when a `thinking` row is unfolded) so hits never jump to hidden collapsed internals.
 * - Structural rows (`earlier`, `time`, `actions`) return `""`.
 */
export function extractChatRowText(row: ChatRow, options?: FindChatOptions): string {
  const lang: Lang = options?.lang ?? "en";
  switch (row.kind) {
    case "prose": {
      const parts: string[] = [];
      if (row.block) {
        const blockText = extractBlockText(row.block);
        if (blockText) parts.push(blockText);
      }
      const footnoteText = extractFootnotesText(row.footnotes);
      if (footnoteText) parts.push(footnoteText);
      return parts.join("\n");
    }
    case "pip-bubble":
      return row.copyText;
    case "user":
      return stripUserWireTags(row.text);
    case "bash":
      return [row.command, row.output].filter(Boolean).join("\n");
    case "notice":
      return [row.title, row.text].filter(Boolean).join("\n");
    case "summary":
      return [row.title, row.text].filter(Boolean).join("\n");
    case "delivery":
      return [row.fromTitle, row.text].filter(Boolean).join("\n");
    case "event":
      return [row.name, row.summary ?? "", row.text].filter(Boolean).join("\n");
    case "automation-receipt":
      return row.receipt.name;
    case "persona-card":
      return [row.card.name, row.card.description ?? ""].filter(Boolean).join("\n");
    case "media":
      return [row.title ?? "", ...row.items.map((item) => item.title)].filter(Boolean).join("\n");
    case "turn": {
      const head = describeTurn(row, lang);
      let preview = "";
      if (!row.open) {
        if (row.running && row.activeStep) preview = describeActiveStep(row.activeStep, lang);
        else if (row.backgroundStep) preview = describeActiveStep(row.backgroundStep, lang);
        else if (row.summaryTools?.length) preview = describeToolsSummary(row.summaryTools, lang);
      }
      return [head, preview].filter(Boolean).join(" · ");
    }
    case "activity":
      return describeActivity(row, lang);
    case "thinking": {
      const label = thinkingLabel(row, lang);
      if (options?.isExpanded?.(row.id) && row.text.trim()) {
        return `${label}\n${row.text}`;
      }
      return label;
    }
    case "delivery-group": {
      const sessions = new Map<string, string>();
      for (const item of row.items) {
        const title = item.fromTitle || sessions.get(item.from) || trFor(lang, "Child session", "子会话");
        sessions.set(item.from, title);
      }
      const count = row.items.length;
      if (sessions.size === 1) {
        const onlyTitle = [...sessions.values()][0] ?? "";
        return tfFor(lang, "{count} replies from “{title}”", "「{title}」的 {count} 条回答", { count, title: onlyTitle });
      }
      return tfFor(lang, "{count} replies from {sessions} sessions", "收到 {sessions} 个会话的 {count} 条回答", {
        count,
        sessions: sessions.size,
      });
    }
    case "event-group": {
      const triggers = new Map<string, string>();
      let totalRuns = 0;
      for (const item of row.items) {
        const key = item.trigger || item.name;
        const name = item.name || triggers.get(key) || item.trigger;
        triggers.set(key, name);
        totalRuns += Math.max(1, item.count ?? 1);
      }
      if (triggers.size === 1) {
        const onlyName = [...triggers.values()][0] ?? "";
        const runs = tpFor(lang, totalRuns, "{count} run", "{count} runs", "{count} 次触发");
        return `${onlyName} · ${runs}`;
      }
      return tfFor(lang, "{count} runs across {triggers} automations", "{triggers} 个自动化 · {count} 次触发", {
        count: totalRuns,
        triggers: triggers.size,
      });
    }
    case "earlier":
    case "time":
    case "actions":
      return "";
  }
}

/** Case-insensitive substring search over projected `ChatRow[]` in transcript order. */
export function findInChatRows(rows: readonly ChatRow[], query: string, options?: FindChatOptions): ChatFindMatch[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const matches: ChatFindMatch[] = [];
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index];
    const haystack = extractChatRowText(row, options);
    if (haystack && haystack.toLowerCase().includes(needle)) {
      matches.push({ index, rowId: row.id });
    }
  }
  return matches;
}

/** Case-insensitive substring search over rendered `GroupMessage[]` in timeline order. */
export function findInGroupMessages(messages: readonly GroupMessage[], query: string): GroupFindMatch[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const matches: GroupFindMatch[] = [];
  for (const message of messages) {
    if (message.role !== "user" && message.role !== "assistant") continue;
    const haystack = message.role === "user" ? stripUserWireTags(message.text) : message.text;
    if (haystack && haystack.toLowerCase().includes(needle)) {
      matches.push({ rowId: message.id });
    }
  }
  return matches;
}
