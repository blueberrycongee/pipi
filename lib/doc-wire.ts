/**
 * A document on its way to an agent, and read back out of what was sent.
 *
 * A document rides on a message the way an image does: it is attached, not
 * pasted. What the agent gets is the person's words first — they title the
 * session, and they are what a folded bubble shows — then each document in a
 * block that names its file, so an agent with file tools can change the
 * document where it lives:
 *
 *     Tighten the second paragraph
 *
 *     <document path="/…/docs/note-2026-11-18.md">
 *     # Why I do not like …
 *     </document>
 *
 * A message with no words of its own *is* the document: one written to be
 * sent (a brief, a prompt) goes as its text and nothing else.
 *
 * No part of the app strips these blocks from a message: the transcript, the
 * queue and the session's title all keep the wire text, and only the bubble
 * (`views/Rows.tsx`) reads the blocks back as cards.
 */

import { stripTrailingAttachments } from "./media";

export interface DocPart {
  /** The document's file. */
  path: string;
  /** Its Markdown — or the selected passage's text. */
  text: string;
  /** A passage selected in the document rather than all of it. */
  excerpt?: boolean;
}

/** Inline document-editor intent appended after `<document>`/`<selection>` so agents edit the live open file directly. */
export interface DocEditorContext {
  path: string;
  editable: boolean;
  scope?: "document" | "selection";
}

const tagOf = (part: DocPart) => (part.excerpt ? "selection" : "document");
const attr = (value: string) => value.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
const unattr = (value: string) => value.replace(/&quot;/g, '"').replace(/&amp;/g, "&");

function block(part: DocPart) {
  const tag = tagOf(part);
  return `<${tag} path="${attr(part.path)}">\n${part.text.trim()}\n</${tag}>`;
}

/** Trailing context block that tells any agent the user is looking at this live document and expects direct edits to its file. */
export function formatDocEditorContext(ctx: DocEditorContext): string {
  const pathAttr = attr(ctx.path);
  const scopeAttr = ctx.scope === "selection" ? ' scope="selection"' : "";
  if (!ctx.editable) {
    return [
      `<doc_editor_context path="${pathAttr}" editable="false"${scopeAttr}>`,
      `The user is viewing this Markdown document in read-only mode in pipi. Do not modify the file on disk unless the user asks to edit the raw file; answer in chat instead.`,
      `</doc_editor_context>`,
    ].join("\n");
  }
  if (ctx.scope === "selection") {
    return [
      `<doc_editor_context path="${pathAttr}" editable="true" scope="selection">`,
      `The user is viewing this live Markdown document in pipi with the above passage selected, and sent this message from the document's floating assistant.`,
      `Default expectation: update only that selected passage in-place inside "${ctx.path}" with your file tools (read the file first if needed to locate its exact context, and keep the rest of the document untouched) — changes on disk appear immediately in the open editor with one-click Undo.`,
      `Do not create another file, and do not merely paste a replacement draft in chat when the user wants that passage updated; after editing the file, reply briefly summarizing what changed.`,
      `Only leave the file untouched if the user is purely asking a question or clarification about the selection.`,
      `</doc_editor_context>`,
    ].join("\n");
  }
  return [
    `<doc_editor_context path="${pathAttr}" editable="true">`,
    `The user is viewing this live Markdown document in pipi and sent this message from the document's floating assistant.`,
    `Default expectation: edit or write directly into "${ctx.path}" with your file tools — changes on disk appear immediately in the open editor with one-click Undo.`,
    `Do not create another file, and do not merely paste a replacement draft in chat when the user wants the document written or updated; after editing the file, reply briefly summarizing what changed.`,
    `Only leave the file untouched if the user is purely asking a question, review, or clarification with no changes requested.`,
    `</doc_editor_context>`,
  ].join("\n");
}

/** Strips a trailing `<doc_editor_context>` block appended for the model, keeping everything else intact. */
export function stripDocEditorContext(text: string): string {
  return text.replace(/\s*<doc_editor_context\b[^>]*>[\s\S]*?<\/doc_editor_context>\s*$/, "");
}

/** A message a quote-reply points back to. `target` is pipi's stable in-transcript anchor, not engine state. */
export interface ReplyPart {
  target: string;
  author: string;
  excerpt: string;
  images?: number;
  side?: "left" | "right";
}

const REPLY_EXCERPT_MAX = 240;
const xmlText = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const xmlAttr = (value: string) => xmlText(value).replace(/"/g, "&quot;");
const unxml = (value: string) =>
  value.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

/** One compact line of quoted context; the wire carries an excerpt, never the whole message again. */
export function replyExcerpt(text: string, max = REPLY_EXCERPT_MAX): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/** The structured quote prefix every engine receives ahead of the person's own words. */
export function composeReplyMessage(reply: ReplyPart, said: string): string {
  const excerpt = replyExcerpt(reply.excerpt);
  const attrs = [
    `target="${xmlAttr(reply.target)}"`,
    `author="${xmlAttr(reply.author)}"`,
    ...(reply.images ? [`images="${reply.images}"`] : []),
    ...(reply.side ? [`side="${reply.side}"`] : []),
  ].join(" ");
  const prefix = `<pipi-reply ${attrs}>${xmlText(excerpt)}</pipi-reply>`;
  const words = said.trim();
  return words ? `${prefix}\n\n${words}` : prefix;
}

const REPLY_OPEN = /^\s*<pipi-reply\b([^>]*)>([\s\S]*?)<\/pipi-reply>/;
const REPLY_ATTR = /([\w-]+)="([^"]*)"/g;

/** Reads a leading `<pipi-reply>` block; anything after it is the message the person wrote. */
export function splitReplyMessage(text: string): { said: string; reply?: ReplyPart } {
  const hit = REPLY_OPEN.exec(text);
  if (!hit) return { said: text };
  const attrs: Record<string, string> = {};
  for (const match of hit[1].matchAll(REPLY_ATTR)) attrs[match[1]] = unxml(match[2]);
  const said = text.slice(hit[0].length).replace(/^\n\n/, "");
  if (!attrs.target && !attrs.author) return { said: text };
  const images = Number(attrs.images ?? 0);
  return {
    said,
    reply: {
      target: attrs.target ?? "",
      author: attrs.author ?? "",
      excerpt: unxml(hit[2]),
      ...(images > 0 ? { images } : {}),
      ...(attrs.side === "left" || attrs.side === "right" ? { side: attrs.side } : {}),
    },
  };
}

/** The visible message without its quote-control prefix. */
export function stripReplyMessage(text: string): string {
  return splitReplyMessage(text).said;
}

/**
 * The message a send makes of what was typed and the documents attached.
 * Alone and unremarked, a document goes as its own text — unless that text
 * would read as a command (`/name`, `!cmd`), which a document never is.
 */
export function composeDocMessage(said: string, parts: readonly DocPart[], editorContext?: DocEditorContext): string {
  const words = said.trim();
  if (!parts.length) return words;
  if (!words && parts.length === 1 && !editorContext) {
    const text = parts[0].text.trim();
    if (text && !/^[/!]/.test(text) && !OPENING.test(text)) return text;
  }
  const base = [words, ...parts.map(block)].filter(Boolean).join("\n\n");
  return editorContext ? `${base}\n\n${formatDocEditorContext(editorContext)}` : base;
}

const OPENING = /^<(document|selection) path="([^"\n]*)">\n/;
const FOLLOWING = /^\n\n<(?:document|selection) path="[^"\n]*">\n/;

/** The blocks `tail` is made of and nothing else, or `undefined` when it is not only blocks. */
function blocksOf(tail: string): DocPart[] | undefined {
  const parts: DocPart[] = [];
  let rest = tail;
  while (rest) {
    const open = OPENING.exec(rest);
    if (!open) return undefined;
    const close = `\n</${open[1]}>`;
    // An empty document's opening line ends where its closing one begins.
    let at = rest.indexOf(close, open[0].length - 1);
    // A document may quote a closing tag: its block ends where the message does, or where the next block starts.
    for (; at >= 0; at = rest.indexOf(close, at + 1)) {
      const after = rest.slice(at + close.length);
      if (!after || FOLLOWING.test(after)) break;
    }
    if (at < 0) return undefined;
    parts.push({
      path: unattr(open[2]),
      text: rest.slice(open[0].length, Math.max(open[0].length, at)),
      ...(open[1] === "selection" ? { excerpt: true } : {}),
    });
    rest = rest.slice(at + close.length).replace(/^\n\n/, "");
  }
  return parts.length ? parts : undefined;
}

/** A sent message read back: the words typed, and the documents that rode on them. */
export function splitDocMessage(text: string): { said: string; docs: DocPart[] } {
  const cleaned = stripDocEditorContext(text);
  const opening = /(^|\n\n)<(?:document|selection) path="[^"\n]*">\n/g;
  for (let found = opening.exec(cleaned); found; found = opening.exec(cleaned)) {
    const docs = blocksOf(cleaned.slice(found.index + found[1].length));
    if (docs) return { said: cleaned.slice(0, found.index), docs };
  }
  return { said: cleaned, docs: [] };
}

// Fixed protocol wrappers pipi prepends or wraps around a prompt. They are
// addressing/context for the agent, never the words a session is titled by.
// The Node side keeps the same reading in `sidecar/session-index.mjs`.
const PERSONA_PREFIX = /^<pipi-persona\b[^>]*>[\s\S]*?<\/pipi-persona>\s*/;
const CAPABILITIES_UPDATE_PREFIX = /^<pipi-capabilities-update\b[^>]*>[\s\S]*?<\/pipi-capabilities-update>\s*/;
const MEMORY_CONTEXT_WRAPPER = /<pipi-memory-context\b[^>]*>[\s\S]*?<\/pipi-memory-context>\s*/g;
const MEMORY_CONTEXT_OPEN = /^\s*<pipi-memory-context\b[^>]*>\s*/;
const MEMORY_CONTEXT_CLOSE = /\s*<\/pipi-memory-context>\s*$/;
const MEMORY_CONTEXT_TRUNCATED = /^\s*<pipi-memory-context\b[^>]*$/;
const HANDOFF_PREFIX = /^<conversation_handoff\b[^>]*>[\s\S]*?<\/conversation_handoff>\s*(?:User message:\n)?/;
const PIPI_MESSAGE = /<pipi-message\b[^>]*>([\s\S]*?)<\/pipi-message>/g;
const PIPI_MESSAGE_OPEN = /^\s*<pipi-message\b[^>]*>\s*/;
const PIPI_MESSAGE_CLOSE = /\s*<\/pipi-message>\s*$/;
const PIPI_MESSAGE_TRUNCATED = /^\s*<pipi-message\b[^>]*$/;
const PIPI_EVENT = /<pipi-event\b[^>]*>([\s\S]*?)<\/pipi-event>/g;
const PIPI_EVENT_OPEN = /^\s*<pipi-event\b[^>]*>\s*/;
const PIPI_EVENT_CLOSE = /\s*<\/pipi-event>\s*$/;
const PIPI_EVENT_TRUNCATED = /^\s*<pipi-event\b[^>]*$/;
const DOC_EDITOR_CONTEXT_PREFIX = /^<doc_editor_context\b[^>]*>[\s\S]*?<\/doc_editor_context>\s*/;
const REPLY_PREFIX = /^\s*<pipi-reply\b[^>]*>[\s\S]*?<\/pipi-reply>\s*/;

/** Removes pipi's fixed protocol shells, keeping the task or words inside them. */
function withoutProtocolShells(text: string): string {
  let out = text;
  for (let round = 0; round < 4; round++) {
    const before = out;
    out = out.replace(PERSONA_PREFIX, "");
    out = out.replace(CAPABILITIES_UPDATE_PREFIX, "");
    out = out.replace(MEMORY_CONTEXT_WRAPPER, "");
    out = out.replace(HANDOFF_PREFIX, "");
    out = out.replace(REPLY_PREFIX, "");
    out = out.replace(PIPI_MESSAGE, (_tag, body: string) => body.trim());
    // An automation's event (`renderEnvelope` in `sidecar/triggers.mjs`) is titled by what it asks, not its tag.
    out = out.replace(PIPI_EVENT, (_tag, body: string) => body.trim());
    out = out.replace(MEMORY_CONTEXT_OPEN, "").replace(MEMORY_CONTEXT_CLOSE, "");
    if (MEMORY_CONTEXT_TRUNCATED.test(out)) out = "";
    out = out.replace(PIPI_EVENT_OPEN, "").replace(PIPI_EVENT_CLOSE, "");
    if (PIPI_EVENT_TRUNCATED.test(out)) out = "";
    // An old index or external header may already have clipped the envelope
    // before its closing tag: still drop the protocol head and keep what body
    // survived rather than titling the session `<pipi-message from="…"`.
    out = out.replace(PIPI_MESSAGE_OPEN, "").replace(PIPI_MESSAGE_CLOSE, "");
    if (PIPI_MESSAGE_TRUNCATED.test(out)) out = "";
    out = out.replace(DOC_EDITOR_CONTEXT_PREFIX, "");
    if (out === before) break;
  }
  return out;
}

/**
 * The words a message is titled by: what was typed, or — when the message
 * was only documents — what the first one says. Read loosely, so a text
 * already clipped or run onto one line is too (`titleWords` in
 * `sidecar/session-index.mjs` is the same reading on the Node side).
 */
export function titleWords(text: string): string {
  const clean = stripDocEditorContext(withoutProtocolShells(text));
  const { said: withoutAttach, firstAttachmentName } = stripTrailingAttachments(clean);
  const target = withoutAttach.trim() ? withoutAttach : firstAttachmentName ?? clean;
  if (!target.includes(' path="')) return target;
  const said = target.replace(/(?:^|\s)<(?:document|selection) path="[^"]*">[\s\S]*$/, "").trim();
  if (said) return said;
  return target.replace(/^\s*<(?:document|selection) path="[^"]*">\s*/, "").replace(/\s*<\/(?:document|selection)>[\s\S]*$/, "");
}

/** A line that opens or closes a fenced code block: its marker, or `undefined`. */
const fenceOf = (line: string) => /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];

/**
 * Markdown as an agent should read it: the escapes a serializer adds so that
 * the text parses back to the same document — `foo\_bar`, `\<task>`, `\~/dev`
 * — are noise to a model and wrong inside a path or a name, so they come off.
 * Structure stays (headings, lists, emphasis), and so does everything in code,
 * where a backslash is the writer's own. A hard break's trailing backslash
 * goes too: the line break it stood for is still there.
 */
export function plainMarkdown(markdown: string): string {
  const out: string[] = [];
  let fence: string | undefined;
  /** The backtick run an inline code span opened with; it may close on a later line of its paragraph. */
  let span = 0;
  for (const line of markdown.split("\n")) {
    const marker = fenceOf(line);
    if (fence) {
      if (marker && marker[0] === fence[0] && marker.length >= fence.length && !line.trim().slice(marker.length).trim()) fence = undefined;
      out.push(line);
      continue;
    }
    if (marker && !span) {
      fence = marker;
      out.push(line);
      continue;
    }
    if (!line.trim()) span = 0;
    let text = "";
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === "`") {
        let run = 1;
        while (line[i + run] === "`") run++;
        if (!span) span = run;
        else if (span === run) span = 0;
        text += line.slice(i, i + run);
        i += run - 1;
        continue;
      }
      if (ch === "\\" && !span) {
        const next = line[i + 1];
        // The line's last character: a hard break, which the newline after it already says.
        if (next === undefined) continue;
        if (/[!-/:-@[-`{-~]/.test(next)) {
          text += next;
          i++;
          continue;
        }
      }
      text += ch;
    }
    out.push(text);
  }
  return out.join("\n");
}

const TABLE_DELIM_MULTI_RE = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/;
const TABLE_DELIM_SINGLE_RE = /^\s*\|\s*:?-{3,}:?\s*\|?\s*$/;
const LIST_ITEM_START_RE = /^[ \t]*(?:[-*+]|\d+[.)])\s/;
const WORD_CHAR_RE = /[A-Za-z0-9\u00C0-\uFFFF]/;

/**
 * Context-aware plan of explicitly escaped wikilinks (`\[\[Page\]\]`) extracted from
 * a source Markdown document. Matching prioritizes `(token, lineFingerprint)` so deleting
 * or inserting an unrelated `[[Page]]` on another line never shifts or activates a literal
 * `\[\[Page\]\]`, while same-line repeated tokens preserve exact occurrence order.
 */
export interface EscapedWikilinkPlan {
  readonly byLine: ReadonlyMap<string, readonly boolean[]>;
  readonly escapedOnly: ReadonlySet<string>;
}

export interface RestoreWikilinkOptions {
  /**
   * Wikilink tokens that were explicitly escaped in the source document (`\[\[Page\]\]`)
   * and must stay escaped instead of being activated into `[[Page]]`.
   * Accepts either a simple `Set` of tokens (e.g. `new Set(["[[Page]]"])`) or an ordered
   * occurrence plan from `extractEscapedWikilinks(source)` for documents mixing escaped
   * and unescaped occurrences of the same token.
   */
  preserveEscaped?: ReadonlySet<string> | EscapedWikilinkPlan;
}

function countBackslashesBefore(text: string, index: number): number {
  let count = 0;
  for (let j = index - 1; j >= 0 && text[j] === "\\"; j--) count++;
  return count;
}

function stripBlockquotePrefix(line: string): { depth: number; rest: string } {
  let pos = 0;
  let depth = 0;
  while (pos < line.length) {
    let spaces = 0;
    while (spaces < 3 && line[pos + spaces] === " ") spaces++;
    if (line[pos + spaces] === ">") {
      pos += spaces + 1;
      if (line[pos] === " ") pos++;
      depth++;
    } else {
      break;
    }
  }
  return { depth, rest: line.slice(pos) };
}

function hasUnescapedPipe(line: string): boolean {
  let span = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "`") {
      if (!span && countBackslashesBefore(line, i) % 2 === 1) continue;
      let run = 1;
      while (line[i + run] === "`") run++;
      if (!span) span = run;
      else if (span === run) span = 0;
      i += run - 1;
      continue;
    }
    if (!span && ch === "|" && countBackslashesBefore(line, i) % 2 === 0) return true;
  }
  return false;
}

function isTableDelimiterLine(rest: string): boolean {
  return TABLE_DELIM_MULTI_RE.test(rest) || TABLE_DELIM_SINGLE_RE.test(rest);
}

/** Identifies GFM table rows across `lines`, including pipe tables without a leading `|`. */
function findGfmTableRows(lines: readonly string[]): Set<number> {
  const tableRows = new Set<number>();
  let fence: string | undefined;
  let fenceDepth = 0;
  const rests: string[] = new Array(lines.length);
  const depths: number[] = new Array(lines.length);
  const fenced: boolean[] = new Array(lines.length);

  for (let i = 0; i < lines.length; i++) {
    const { depth, rest } = stripBlockquotePrefix(lines[i]);
    depths[i] = depth;
    rests[i] = rest;
    const marker = fenceOf(rest);
    if (fence) {
      if (depth < fenceDepth) {
        fence = undefined;
      } else {
        fenced[i] = true;
        if (depth === fenceDepth && marker && marker[0] === fence[0] && marker.length >= fence.length && !rest.trim().slice(marker.length).trim()) {
          fence = undefined;
        }
        continue;
      }
    }
    if (marker) {
      fence = marker;
      fenceDepth = depth;
      fenced[i] = true;
      continue;
    }
    fenced[i] = false;
  }

  for (let i = 0; i < lines.length; i++) {
    if (fenced[i]) continue;
    const rest = rests[i];
    if (/^\s*\|/.test(rest)) tableRows.add(i);
    if (!isTableDelimiterLine(rest)) continue;
    const depth = depths[i];
    tableRows.add(i);
    if (i > 0 && !fenced[i - 1] && depths[i - 1] === depth && rests[i - 1].trim() && hasUnescapedPipe(rests[i - 1])) {
      tableRows.add(i - 1);
    }
    for (let j = i + 1; j < lines.length; j++) {
      if (fenced[j] || depths[j] !== depth) break;
      const r = rests[j];
      if (!r.trim() || !hasUnescapedPipe(r) || /^ {0,3}#{1,6}\s/.test(r)) break;
      tableRows.add(j);
    }
  }
  return tableRows;
}

/** Replaces odd-backslash escaped `ch` with unescaped `ch`, preserving even-backslash literal runs. */
function unescapeOddChar(text: string, ch: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\" && text[i + 1] === ch && countBackslashesBefore(text, i) % 2 === 0) {
      out += ch;
      i++;
      continue;
    }
    out += text[i];
  }
  return out;
}

/**
 * Unescapes serializer-added underscores inside a wikilink (such as `[[_my_note]]`,
 * `[[a__b]]`, `[[foo_bar_baz]]`) without creating CommonMark `_emphasis_` pairs.
 */
function unescapeWikilinkUnderscores(inner: string): string {
  // 1. Intraword underscore runs (`a_b`, `a__b`, `my_note_2`) can never open or close `_` emphasis.
  let out = "";
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === "\\" && inner[i + 1] === "_" && countBackslashesBefore(inner, i) % 2 === 0) {
      let end = i;
      while (inner[end] === "\\" && inner[end + 1] === "_") end += 2;
      const count = (end - i) / 2;
      const before = out.length > 0 ? out[out.length - 1] : "";
      const after = end < inner.length ? inner[end] : "";
      if (WORD_CHAR_RE.test(before) && WORD_CHAR_RE.test(after)) {
        out += "_".repeat(count);
        i = end - 1;
        continue;
      }
      out += inner.slice(i, end);
      i = end - 1;
      continue;
    }
    out += inner[i];
  }
  // 2. Remaining non-intraword `\_` runs (e.g. leading `_my_note` or `dir/_index`):
  // safe to unescape whenever there cannot be both a left-flanking and a right-flanking delimiter.
  let hasLeftFlanking = false;
  let hasRightFlanking = false;
  let remaining = 0;
  for (let i = 0; i < out.length; i++) {
    if (out[i] === "\\" && out[i + 1] === "_" && countBackslashesBefore(out, i) % 2 === 0) {
      let end = i;
      while (out[end] === "\\" && out[end + 1] === "_") end += 2;
      remaining++;
      const before = i > 0 ? out[i - 1] : "";
      const after = end < out.length ? out[end] : "";
      if (after && !/\s/.test(after) && after !== "_") hasLeftFlanking = true;
      if (before && !/\s/.test(before) && before !== "_") hasRightFlanking = true;
      i = end - 1;
    }
  }
  if (remaining === 1 || (remaining > 1 && !(hasLeftFlanking && hasRightFlanking))) {
    return unescapeOddChar(out, "_");
  }
  return out;
}

function unescapeWikilinkInner(inner: string, inTableRow: boolean): string {
  let out = inTableRow ? inner : unescapeOddChar(inner, "|");
  out = unescapeOddChar(out, "&");
  out = unescapeWikilinkUnderscores(out);
  return out;
}

/** Finds `[label](dest)` ranges in a prose segment so standard Markdown links are never rewritten. */
function findMarkdownLinkRanges(segment: string): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  for (let i = 0; i < segment.length; i++) {
    if (segment[i] !== "[" || countBackslashesBefore(segment, i) % 2 === 1) continue;
    // Skip wikilink openers `[[` (not standard Markdown links unless followed by `](...)`).
    let depth = 1;
    let j = i + 1;
    while (j < segment.length && depth > 0) {
      const ch = segment[j];
      if ((ch === "[" || ch === "]") && countBackslashesBefore(segment, j) % 2 === 0) {
        depth += ch === "[" ? 1 : -1;
      }
      j++;
    }
    if (depth !== 0 || segment[j] !== "(") continue;
    let paren = 1;
    let k = j + 1;
    while (k < segment.length && paren > 0) {
      const ch = segment[k];
      if ((ch === "(" || ch === ")") && countBackslashesBefore(segment, k) % 2 === 0) {
        paren += ch === "(" ? 1 : -1;
      }
      k++;
    }
    if (paren === 0) {
      const start = i > 0 && segment[i - 1] === "!" && countBackslashesBefore(segment, i - 1) % 2 === 0 ? i - 1 : i;
      ranges.push({ start, end: k });
      i = k - 1;
    }
  }
  return ranges;
}

function isInsideRanges(index: number, ranges: readonly { start: number; end: number }[]): number {
  for (const r of ranges) {
    if (index >= r.start && index < r.end) return r.end;
  }
  return -1;
}

function lineContextFingerprint(line: string): string {
  return line
    .replace(/\\?!\\?\[\\?\[[^\n]*?\\?\]\\?\]/g, " ")
    .replace(/\\([!-/:-@[-`{-~])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

const lineTokenKey = (token: string, fingerprint: string) => `${token}\u0000${fingerprint}`;

function shouldPreserveEscapedToken(
  token: string,
  lineFingerprint: string,
  preserve: ReadonlySet<string> | EscapedWikilinkPlan | undefined,
  cursors: Map<string, number>,
): boolean {
  if (!preserve) return false;
  if ("has" in preserve) return preserve.has(token);
  const key = lineTokenKey(token, lineFingerprint);
  const lineFlags = preserve.byLine.get(key);
  if (lineFlags && lineFlags.length) {
    const idx = cursors.get(key) ?? 0;
    cursors.set(key, idx + 1);
    return idx < lineFlags.length ? lineFlags[idx] : false;
  }
  return preserve.escapedOnly.has(token);
}

/** Merges two `EscapedWikilinkPlan`s (used when appending/inserting AI edits or merging disk edits). */
export function mergeEscapedWikilinkPlans(
  a: EscapedWikilinkPlan | undefined,
  b: EscapedWikilinkPlan | undefined,
): EscapedWikilinkPlan | undefined {
  if (!a) return b;
  if (!b) return a;
  const byLine = new Map<string, readonly boolean[]>(a.byLine);
  for (const [key, flags] of b.byLine) {
    const existing = byLine.get(key);
    if (!existing) {
      byLine.set(key, flags);
    } else if (existing.length !== flags.length || existing.some((v, i) => v !== flags[i])) {
      byLine.set(key, [...existing, ...flags]);
    }
  }
  const hasReal = new Set<string>();
  for (const [key, flags] of byLine) {
    if (flags.some((f) => !f)) hasReal.add(key.slice(0, key.indexOf("\u0000")));
  }
  const escapedOnly = new Set<string>();
  for (const token of a.escapedOnly) {
    if (!hasReal.has(token)) escapedOnly.add(token);
  }
  for (const token of b.escapedOnly) {
    if (!hasReal.has(token)) escapedOnly.add(token);
  }
  return byLine.size || escapedOnly.size ? { byLine, escapedOnly } : undefined;
}

function restoreWikilinksInProse(
  segment: string,
  lineFingerprint: string,
  inTableRow: boolean,
  preserve: ReadonlySet<string> | EscapedWikilinkPlan | undefined,
  cursors: Map<string, number>,
): string {
  if (!segment.includes("\\[\\[")) return segment;
  const linkRanges = findMarkdownLinkRanges(segment);
  let out = "";
  let i = 0;
  while (i < segment.length) {
    const linkEnd = isInsideRanges(i, linkRanges);
    if (linkEnd >= 0) {
      out += segment.slice(i, linkEnd);
      i = linkEnd;
      continue;
    }
    const isEscapedOpen =
      segment[i] === "\\" &&
      segment[i + 1] === "[" &&
      segment[i + 2] === "\\" &&
      segment[i + 3] === "[" &&
      countBackslashesBefore(segment, i) % 2 === 0;
    const isEscapedEmbedOpen =
      segment[i] === "\\" &&
      segment[i + 1] === "!" &&
      segment[i + 2] === "\\" &&
      segment[i + 3] === "[" &&
      segment[i + 4] === "\\" &&
      segment[i + 5] === "[" &&
      countBackslashesBefore(segment, i) % 2 === 0;
    if (!isEscapedOpen && !isEscapedEmbedOpen) {
      out += segment[i];
      i++;
      continue;
    }
    const hasBang = isEscapedEmbedOpen;
    const bodyStart = i + (hasBang ? 6 : 4);
    let depth = 1;
    let nested = false;
    let k = bodyStart;
    let closeEnd = -1;
    let closeBodyEnd = -1;
    while (k < segment.length) {
      if (isInsideRanges(k, linkRanges) >= 0) {
        nested = true;
        break;
      }
      if (segment[k] === "\\" && segment[k + 1] === "[" && countBackslashesBefore(segment, k) % 2 === 0) {
        if (segment[k + 2] === "\\" && segment[k + 3] === "[") {
          depth++;
          nested = true;
          k += 4;
          continue;
        }
        nested = true;
        k += 2;
        continue;
      }
      if (segment[k] === "\\" && segment[k + 1] === "]" && countBackslashesBefore(segment, k) % 2 === 0) {
        if (segment[k + 2] === "\\" && segment[k + 3] === "]") {
          depth--;
          if (depth === 0) {
            closeBodyEnd = k;
            closeEnd = k + 4;
            break;
          }
          k += 4;
          continue;
        }
        nested = true;
        k += 2;
        continue;
      }
      if ((segment[k] === "[" || segment[k] === "]") && countBackslashesBefore(segment, k) % 2 === 0) {
        nested = true;
      }
      k++;
    }
    if (closeEnd < 0) {
      out += segment.slice(i, bodyStart);
      i = bodyStart;
      continue;
    }
    // Check for an immediately trailing stray `\]` or `]` (unbalanced nested brackets).
    if (
      (segment[closeEnd] === "\\" && segment[closeEnd + 1] === "]") ||
      segment[closeEnd] === "]"
    ) {
      nested = true;
    }
    const rawInner = segment.slice(bodyStart, closeBodyEnd);
    if (nested || !rawInner) {
      out += segment.slice(i, closeEnd);
      i = closeEnd;
      continue;
    }
    const restoredInner = unescapeWikilinkInner(rawInner, inTableRow);
    const canonicalInner = inTableRow ? unescapeOddChar(restoredInner, "|") : restoredInner;
    const canonicalToken = `${hasBang ? "!" : ""}[[${canonicalInner}]]`;
    if (shouldPreserveEscapedToken(canonicalToken, lineFingerprint, preserve, cursors)) {
      out += segment.slice(i, closeEnd);
    } else {
      out += `${hasBang ? "!" : ""}[[${restoredInner}]]`;
    }
    i = closeEnd;
  }
  return out;
}

/** Walks non-code prose segments of a Markdown document, respecting fences, blockquote fences, indented code blocks, and inline code spans. */
function walkMarkdownProseLines(
  markdown: string,
  onProse: (segment: string, line: string, lineIndex: number, inTableRow: boolean) => string,
): string {
  const lines = markdown.split("\n");
  const tableRows = findGfmTableRows(lines);
  const out: string[] = [];
  let fence: string | undefined;
  let fenceDepth = 0;
  let span = 0;
  let prevWasParagraph = false;
  let inIndentedCode = false;

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex];
    const { depth, rest } = stripBlockquotePrefix(line);
    const marker = fenceOf(rest);
    if (fence) {
      if (depth < fenceDepth) {
        fence = undefined;
      } else {
        if (depth === fenceDepth && marker && marker[0] === fence[0] && marker.length >= fence.length && !rest.trim().slice(marker.length).trim()) {
          fence = undefined;
        }
        out.push(line);
        prevWasParagraph = false;
        inIndentedCode = false;
        continue;
      }
    }
    if (marker && !span) {
      fence = marker;
      fenceDepth = depth;
      out.push(line);
      prevWasParagraph = false;
      inIndentedCode = false;
      continue;
    }
    if (!rest.trim()) {
      span = 0;
      prevWasParagraph = false;
      out.push(line);
      continue;
    }
    const indented = /^(?: {4}|\t)/.test(rest) && !LIST_ITEM_START_RE.test(rest);
    if (!span && indented && (inIndentedCode || !prevWasParagraph)) {
      inIndentedCode = true;
      prevWasParagraph = false;
      out.push(line);
      continue;
    }
    inIndentedCode = false;
    const isStructuralBlock =
      /^ {0,3}#{1,6}(?:\s|$)/.test(rest) ||
      /^ {0,3}(?:[-*_][ \t]*){3,}$/.test(rest) ||
      LIST_ITEM_START_RE.test(rest) ||
      isTableDelimiterLine(rest);
    prevWasParagraph = !isStructuralBlock && depth === 0;

    const inTableRow = tableRows.has(lineIndex);
    let rebuilt = "";
    let prose = "";
    const flushProse = () => {
      if (!prose) return;
      rebuilt += onProse(prose, line, lineIndex, inTableRow);
      prose = "";
    };
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === "`") {
        if (!span && countBackslashesBefore(line, i) % 2 === 1) {
          prose += ch;
          continue;
        }
        let run = 1;
        while (line[i + run] === "`") run++;
        if (!span) {
          flushProse();
          span = run;
          rebuilt += line.slice(i, i + run);
        } else if (span === run) {
          span = 0;
          rebuilt += line.slice(i, i + run);
        } else {
          rebuilt += line.slice(i, i + run);
        }
        i += run - 1;
        continue;
      }
      if (span) rebuilt += ch;
      else prose += ch;
    }
    flushProse();
    out.push(rebuilt);
  }
  return out.join("\n");
}

/**
 * Extracts an ordered per-wikilink plan of explicitly escaped occurrences (`\[\[Page\]\]`)
 * from a source Markdown document so `restoreMarkdownWikilinks` never activates literal
 * escaped examples while still restoring genuine `[[Page]]` wikilinks.
 */
export function extractEscapedWikilinks(source: string): EscapedWikilinkPlan | undefined {
  if (!source.includes("\\[\\[")) return undefined;
  const byLineAll = new Map<string, boolean[]>();
  const tokenStats = new Map<string, { escaped: boolean; real: boolean }>();
  const record = (token: string, lineFingerprint: string, escaped: boolean) => {
    const key = lineTokenKey(token, lineFingerprint);
    let list = byLineAll.get(key);
    if (!list) {
      list = [];
      byLineAll.set(key, list);
    }
    list.push(escaped);
    let stat = tokenStats.get(token);
    if (!stat) {
      stat = { escaped: false, real: false };
      tokenStats.set(token, stat);
    }
    if (escaped) stat.escaped = true;
    else stat.real = true;
  };
  walkMarkdownProseLines(source, (segment, line) => {
    if (!segment.includes("[[") && !segment.includes("\\[\\[")) return segment;
    const fingerprint = lineContextFingerprint(line);
    const linkRanges = findMarkdownLinkRanges(segment);
    let i = 0;
    while (i < segment.length) {
      const linkEnd = isInsideRanges(i, linkRanges);
      if (linkEnd >= 0) {
        i = linkEnd;
        continue;
      }
      const isEscapedOpen =
        segment[i] === "\\" &&
        segment[i + 1] === "[" &&
        segment[i + 2] === "\\" &&
        segment[i + 3] === "[" &&
        countBackslashesBefore(segment, i) % 2 === 0;
      const isEscapedEmbedOpen =
        segment[i] === "\\" &&
        segment[i + 1] === "!" &&
        segment[i + 2] === "\\" &&
        segment[i + 3] === "[" &&
        segment[i + 4] === "\\" &&
        segment[i + 5] === "[" &&
        countBackslashesBefore(segment, i) % 2 === 0;
      if (isEscapedOpen || isEscapedEmbedOpen) {
        const hasBang = isEscapedEmbedOpen;
        const bodyStart = i + (hasBang ? 6 : 4);
        let depth = 1;
        let nested = false;
        let k = bodyStart;
        let closeEnd = -1;
        let closeBodyEnd = -1;
        while (k < segment.length) {
          if (isInsideRanges(k, linkRanges) >= 0) {
            nested = true;
            break;
          }
          if (segment[k] === "\\" && segment[k + 1] === "[" && countBackslashesBefore(segment, k) % 2 === 0) {
            if (segment[k + 2] === "\\" && segment[k + 3] === "[") {
              depth++;
              nested = true;
              k += 4;
              continue;
            }
            nested = true;
            k += 2;
            continue;
          }
          if (segment[k] === "\\" && segment[k + 1] === "]" && countBackslashesBefore(segment, k) % 2 === 0) {
            if (segment[k + 2] === "\\" && segment[k + 3] === "]") {
              depth--;
              if (depth === 0) {
                closeBodyEnd = k;
                closeEnd = k + 4;
                break;
              }
              k += 4;
              continue;
            }
            nested = true;
            k += 2;
            continue;
          }
          if ((segment[k] === "[" || segment[k] === "]") && countBackslashesBefore(segment, k) % 2 === 0) nested = true;
          k++;
        }
        if (closeEnd < 0) {
          i = bodyStart;
          continue;
        }
        if ((segment[closeEnd] === "\\" && segment[closeEnd + 1] === "]") || segment[closeEnd] === "]") nested = true;
        const rawInner = segment.slice(bodyStart, closeBodyEnd);
        if (!nested && rawInner) {
          const canonicalInner = unescapeWikilinkInner(rawInner, false);
          record(`${hasBang ? "!" : ""}[[${canonicalInner}]]`, fingerprint, true);
        }
        i = closeEnd;
        continue;
      }

      const isPlainOpen = segment[i] === "[" && segment[i + 1] === "[" && countBackslashesBefore(segment, i) % 2 === 0;
      const isPlainEmbedOpen =
        segment[i] === "!" &&
        segment[i + 1] === "[" &&
        segment[i + 2] === "[" &&
        countBackslashesBefore(segment, i) % 2 === 0;
      if (isPlainOpen || isPlainEmbedOpen) {
        const hasBang = isPlainEmbedOpen;
        const bodyStart = i + (hasBang ? 3 : 2);
        let depth = 1;
        let nested = false;
        let k = bodyStart;
        let closeEnd = -1;
        let closeBodyEnd = -1;
        while (k < segment.length) {
          if (isInsideRanges(k, linkRanges) >= 0) {
            nested = true;
            break;
          }
          if (segment[k] === "[" && countBackslashesBefore(segment, k) % 2 === 0) {
            if (segment[k + 1] === "[") {
              depth++;
              nested = true;
              k += 2;
              continue;
            }
            nested = true;
          } else if (segment[k] === "]" && countBackslashesBefore(segment, k) % 2 === 0) {
            if (segment[k + 1] === "]") {
              depth--;
              if (depth === 0) {
                closeBodyEnd = k;
                closeEnd = k + 2;
                break;
              }
              k += 2;
              continue;
            }
            nested = true;
          }
          k++;
        }
        if (closeEnd < 0) {
          i = bodyStart;
          continue;
        }
        if (segment[closeEnd] === "]") nested = true;
        const rawInner = segment.slice(bodyStart, closeBodyEnd);
        if (!nested && rawInner) {
          const canonicalInner = unescapeWikilinkInner(rawInner, false);
          record(`${hasBang ? "!" : ""}[[${canonicalInner}]]`, fingerprint, false);
        }
        i = closeEnd;
        continue;
      }
      i++;
    }
    return segment;
  });

  const byLine = new Map<string, readonly boolean[]>();
  for (const [key, flags] of byLineAll) {
    if (flags.some(Boolean)) byLine.set(key, flags);
  }
  const escapedOnly = new Set<string>();
  for (const [token, stat] of tokenStats) {
    if (stat.escaped && !stat.real) escapedOnly.add(token);
  }
  return byLine.size || escapedOnly.size ? { byLine, escapedOnly } : undefined;
}

/**
 * Restores Obsidian/Logseq wikilinks (`[[...]]`) and embeds (`![[...]]`) that
 * ProseMirror's conservative Markdown serializer escapes into `\[\[...\]\]`
 * and `\!\[\[...\]\]`. Fenced code blocks (including inside blockquotes),
 * indented code blocks, inline code spans, standard Markdown links, nested
 * bracket constructs, and explicitly escaped source wikilinks are preserved verbatim.
 */
export function restoreMarkdownWikilinks(markdown: string, options?: RestoreWikilinkOptions): string {
  if (!markdown.includes("\\[\\[")) return markdown;
  const cursors = new Map<string, number>();
  return walkMarkdownProseLines(markdown, (segment, line, _lineIndex, inTableRow) =>
    restoreWikilinksInProse(segment, lineContextFingerprint(line), inTableRow, options?.preserveEscaped, cursors),
  );
}
