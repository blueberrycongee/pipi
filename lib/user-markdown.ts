// Safe, zero-dependency lightweight Markdown parser for sent user bubbles.
//
// Intentionally supports only a restrained subset so pasted developer text
// (bash `# comments`, `foo_bar_baz`, `src/**/*.ts`, raw `git diff`, logs,
// HTML snippets, and numbers like `1.5` / `2026. 计划`) never misrenders:
// - Closed fenced code blocks (`` ``` `` or `~~~`, matching length for nesting)
// - Single-line inline code spans (`` `code` ``)
// - Bold (`**text**`) and strikethrough (`~~text~~`) with flanking guards
// - Unordered (`- ` / `* `) and bounded ordered (`1. `..`999. `) lists
//   (skipping unordered lists inside diff-like sections)
// - Whitelisted inline links (`[label](url)`) with balanced parentheses
// - Single newlines preserved verbatim (`breaks: true`)

export type UserMdInline =
  | { type: "text"; text: string }
  | { type: "break" }
  | { type: "inlineCode"; code: string }
  | { type: "strong"; inlines: UserMdInline[] }
  | { type: "strike"; inlines: UserMdInline[] }
  | { type: "link"; url: string; inlines: UserMdInline[] };

export type UserMdBlock =
  | { type: "paragraph"; inlines: UserMdInline[] }
  | { type: "codeBlock"; lang: string; code: string }
  | { type: "list"; ordered: boolean; items: UserMdListItem[] };

export interface UserMdListItem {
  marker: string;
  inlines: UserMdInline[];
}

export interface UserMdDocument {
  blocks: UserMdBlock[];
  hasRichNodes: boolean;
  codeBlockCount: number;
}

const QUICK_MD_HINT = /[`*~[]|(?:^|\n) {0,3}(?:[-*][ \t]+|\d{1,3}\.[ \t]+)/;
const CONTROL_OR_WS_RE = /[\x00-\x1f\x7f\s]/;
const HTTP_URL_RE = /^https?:\/\/[^/\s?#][^\s]*$/i;
const MAILTO_URL_RE = /^mailto:[^\s@]+@[^\s@]+$/i;
const ASCII_WORD_OR_SLASH_RE = /^[A-Za-z0-9_/\\]$/;

export const USER_MD_MAX_CHARS = 32_768;
export const USER_MD_MAX_LINES = 400;

const PARSE_CACHE_LIMIT = 64;
const PARSE_CACHE_MAX_LEN = USER_MD_MAX_CHARS;
const parseCache = new Map<string, UserMdDocument>();

function exceedsUserMarkdownBudget(text: string): boolean {
  if (text.length > USER_MD_MAX_CHARS) return true;
  let lines = 1;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 10) {
      if (++lines > USER_MD_MAX_LINES) return true;
    } else if (code === 13) {
      if (text.charCodeAt(i + 1) === 10) i++;
      if (++lines > USER_MD_MAX_LINES) return true;
    }
  }
  return false;
}

/**
 * Dual-layer URL whitelist (parse-time + click-time): allows only `http:`,
 * `https:`, and `mailto:` with no control characters or whitespace.
 * Explicitly rejects `javascript:`, `file:`, `data:`, `vbscript:`, `pipi:`,
 * `tailscale:`, relative paths, and protocol-relative URLs.
 */
export function isSafeUserLinkUrl(url: string): boolean {
  if (typeof url !== "string" || url.length === 0) return false;
  if (CONTROL_OR_WS_RE.test(url)) return false;
  return HTTP_URL_RE.test(url) || MAILTO_URL_RE.test(url);
}

function isAsciiWordOrSlash(ch: string | undefined): boolean {
  return ch !== undefined && ASCII_WORD_OR_SLASH_RE.test(ch);
}

function isWhitespace(ch: string | undefined): boolean {
  return ch === undefined || /\s/.test(ch);
}

function pushText(out: UserMdInline[], text: string) {
  if (!text) return;
  const prev = out[out.length - 1];
  if (prev && prev.type === "text") prev.text += text;
  else out.push({ type: "text", text });
}

interface InlineParseState {
  hasRich: boolean;
  allowLink: boolean;
  allowStrong: boolean;
  allowStrike: boolean;
}

function findInlineCodeEnd(src: string, start: number, tickLen: number, misses?: Map<number, number>): number {
  const missedFrom = misses?.get(tickLen);
  if (missedFrom !== undefined && start >= missedFrom) return -1;
  let end = -1;
  let i = start;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\n") break;
    if (ch === "`") {
      let run = 0;
      while (i + run < src.length && src[i + run] === "`") run++;
      if (run === tickLen) {
        end = i;
        break;
      }
      i += run;
      continue;
    }
    i++;
  }
  if (end === -1 && misses && (missedFrom === undefined || start < missedFrom)) misses.set(tickLen, start);
  return end;
}

interface LinkScanCache {
  labelDeadUntil: number;
  parenClose?: Int32Array;
  nextWhitespace?: Int32Array;
  nextBracketClose?: Int32Array;
}

function ensureNextBracketClose(src: string, cache: LinkScanCache) {
  if (cache.nextBracketClose) return;
  const nextBracketClose = new Int32Array(src.length + 1);
  let nextBracket = src.length;
  nextBracketClose[src.length] = nextBracket;
  for (let i = src.length - 1; i >= 0; i--) {
    if (src[i] === "]") nextBracket = i;
    nextBracketClose[i] = nextBracket;
  }
  cache.nextBracketClose = nextBracketClose;
}

function ensureLinkScanTables(src: string, cache: LinkScanCache) {
  if (cache.parenClose && cache.nextWhitespace) return;
  const parenClose = new Int32Array(src.length).fill(-1);
  const openParens: number[] = [];
  for (let i = 0; i < src.length; i++) {
    if (src[i] === "(") openParens.push(i);
    else if (src[i] === ")" && openParens.length) parenClose[openParens.pop()!] = i;
  }
  const nextWhitespace = new Int32Array(src.length + 1);
  let next = src.length;
  nextWhitespace[src.length] = next;
  for (let i = src.length - 1; i >= 0; i--) {
    if (/\s/.test(src[i]!)) next = i;
    nextWhitespace[i] = next;
  }
  cache.parenClose = parenClose;
  cache.nextWhitespace = nextWhitespace;
}

function parseLinkAt(
  src: string,
  start: number,
  state: InlineParseState,
  cache: LinkScanCache,
  codeMisses: Map<number, number>,
): { node: UserMdInline; end: number } | undefined {
  if (start < cache.labelDeadUntil) return undefined;
  // Scan `[label]` on the same line, skipping inline code spans.
  let i = start + 1;
  let labelEnd = -1;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\n") {
      ensureNextBracketClose(src, cache);
      if (cache.nextBracketClose![start + 1] >= i) cache.labelDeadUntil = i;
      return undefined;
    }
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "`") {
      let tickLen = 0;
      while (i + tickLen < src.length && src[i + tickLen] === "`") tickLen++;
      const close = findInlineCodeEnd(src, i + tickLen, tickLen, codeMisses);
      i = close !== -1 ? close + tickLen : i + tickLen;
      continue;
    }
    if (ch === "[") return undefined;
    if (ch === "]") {
      labelEnd = i;
      break;
    }
    i++;
  }
  if (labelEnd === -1) {
    ensureNextBracketClose(src, cache);
    if (cache.nextBracketClose![start + 1] >= src.length) cache.labelDeadUntil = src.length;
    return undefined;
  }
  if (src[labelEnd + 1] !== "(") return undefined;

  // Resolve `(url)` with balanced parentheses on the same line.
  ensureLinkScanTables(src, cache);
  const urlStart = labelEnd + 2;
  const urlEnd = cache.parenClose![labelEnd + 1] ?? -1;
  if (urlEnd === -1 || cache.nextWhitespace![urlStart] < urlEnd) return undefined;

  const rawLabel = src.slice(start + 1, labelEnd);
  const rawUrl = src.slice(labelEnd + 2, urlEnd);
  if (!rawLabel.trim() || !isSafeUserLinkUrl(rawUrl)) return undefined;

  const innerState: InlineParseState = {
    hasRich: false,
    allowLink: false,
    allowStrong: state.allowStrong,
    allowStrike: state.allowStrike,
  };
  const inlines = parseInlinesInternal(rawLabel, innerState);
  state.hasRich = true;
  return {
    node: { type: "link", url: rawUrl, inlines },
    end: urlEnd + 1,
  };
}

function canOpenDelim(src: string, pos: number, marker: "*" | "~"): boolean {
  const before = pos > 0 ? src[pos - 1] : undefined;
  const after = src[pos + 2];
  if (before === marker) return false;
  if (isWhitespace(after) || after === marker) return false;
  if (isAsciiWordOrSlash(before)) return false;
  if (after === "/" || after === "\\") return false;
  return true;
}

function canCloseDelim(src: string, pos: number, marker: "*" | "~"): boolean {
  const before = pos > 0 ? src[pos - 1] : undefined;
  const after = src[pos + 2];
  if (after === marker) return false;
  if (isWhitespace(before) || before === marker) return false;
  if (isAsciiWordOrSlash(after)) return false;
  if (before === "/" || before === "\\") return false;
  return true;
}

function findDelimClose(src: string, from: number, marker: "*" | "~", codeMisses: Map<number, number>): number {
  let i = from;
  while (i + 1 < src.length) {
    const ch = src[i];
    if (ch === "\n") return -1;
    if (ch === "`") {
      let tickLen = 0;
      while (i + tickLen < src.length && src[i + tickLen] === "`") tickLen++;
      const close = findInlineCodeEnd(src, i + tickLen, tickLen, codeMisses);
      i = close !== -1 ? close + tickLen : i + tickLen;
      continue;
    }
    if (ch === marker && src[i + 1] === marker) {
      if (i > from && canCloseDelim(src, i, marker)) return i;
      while (i < src.length && src[i] === marker) i++;
      continue;
    }
    i++;
  }
  return -1;
}

function parseInlinesInternal(src: string, state: InlineParseState): UserMdInline[] {
  const out: UserMdInline[] = [];
  const codeMisses = new Map<number, number>();
  const linkScan: LinkScanCache = { labelDeadUntil: -1 };
  let strongDead = false;
  let strikeDead = false;
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;

    if (ch === "\n") {
      codeMisses.clear();
      strongDead = false;
      strikeDead = false;
      out.push({ type: "break" });
      i++;
      continue;
    }

    if (ch === "`") {
      let tickLen = 0;
      while (i + tickLen < src.length && src[i + tickLen] === "`") tickLen++;
      const close = findInlineCodeEnd(src, i + tickLen, tickLen, codeMisses);
      if (close !== -1) {
        let code = src.slice(i + tickLen, close);
        if (code.length >= 2 && code.startsWith(" ") && code.endsWith(" ") && code.trim().length > 0) {
          code = code.slice(1, -1);
        }
        if (code.length > 0) {
          state.hasRich = true;
          out.push({ type: "inlineCode", code });
          i = close + tickLen;
          continue;
        }
      }
      pushText(out, src.slice(i, i + tickLen));
      i += tickLen;
      continue;
    }

    if (ch === "[" && state.allowLink) {
      const link = parseLinkAt(src, i, state, linkScan, codeMisses);
      if (link) {
        out.push(link.node);
        i = link.end;
        continue;
      }
    }

    if (ch === "*" && src[i + 1] === "*" && state.allowStrong && !strongDead && canOpenDelim(src, i, "*")) {
      const close = findDelimClose(src, i + 2, "*", codeMisses);
      if (close === -1) strongDead = true;
      else {
        const inner = parseInlinesInternal(src.slice(i + 2, close), {
          ...state,
          allowStrong: false,
        });
        state.hasRich = true;
        out.push({ type: "strong", inlines: inner });
        i = close + 2;
        continue;
      }
    }

    if (ch === "~" && src[i + 1] === "~" && state.allowStrike && !strikeDead && canOpenDelim(src, i, "~")) {
      const close = findDelimClose(src, i + 2, "~", codeMisses);
      if (close === -1) strikeDead = true;
      else {
        const inner = parseInlinesInternal(src.slice(i + 2, close), {
          ...state,
          allowStrike: false,
        });
        state.hasRich = true;
        out.push({ type: "strike", inlines: inner });
        i = close + 2;
        continue;
      }
    }

    pushText(out, ch);
    i++;
  }
  return out;
}

function matchFenceOpen(line: string): { char: "`" | "~"; len: number; lang: string } | undefined {
  const m = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/.exec(line);
  if (!m) return undefined;
  const fence = m[1]!;
  const char = fence[0] as "`" | "~";
  const info = m[2] ?? "";
  // CommonMark §4.5: backtick fence info strings cannot contain backticks.
  if (char === "`" && info.includes("`")) return undefined;
  const lang = info.trim().split(/\s+/)[0] ?? "";
  return { char, len: fence.length, lang };
}

function isFenceClose(line: string, char: "`" | "~", minLen: number): boolean {
  const m = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  if (!m) return false;
  const fence = m[1]!;
  return fence[0] === char && fence.length >= minLen;
}

function matchUnorderedItem(line: string): { text: string } | undefined {
  const m = /^ {0,3}[-*][ \t]+(.+)$/.exec(line);
  if (!m) return undefined;
  return { text: m[1]! };
}

function matchOrderedItem(line: string): { marker: string; text: string } | undefined {
  const m = /^ {0,3}(\d{1,3})\.[ \t]+(.+)$/.exec(line);
  if (!m) return undefined;
  return { marker: `${m[1]!}.`, text: m[2]! };
}

function isDiffHeaderLine(line: string): boolean {
  return (
    line.startsWith("@@ ") ||
    line.startsWith("--- ") ||
    line.startsWith("+++ ") ||
    line.startsWith("diff --git ")
  );
}

/**
 * Returns whether a non-fenced region looks like a unified diff so `- ` lines
 * are never misparsed as unordered bullet items.
 */
function hasDiffSignals(lines: readonly string[]): boolean {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (isDiffHeaderLine(line)) return true;
  }
  return false;
}

/**
 * Precomputes in O(n) whether each line sits inside a contiguous non-blank
 * paragraph that contains both `-` and `+` diff-like lines.
 */
function computeDiffHunkMask(lines: readonly string[]): Uint8Array {
  const mask = new Uint8Array(lines.length);
  let i = 0;
  while (i < lines.length) {
    if (lines[i]!.trim() === "") {
      i++;
      continue;
    }
    const start = i;
    let sawMinus = false;
    let sawPlus = false;
    while (i < lines.length && lines[i]!.trim() !== "") {
      const l = lines[i]!;
      if (!sawMinus && l.startsWith("-") && !l.startsWith("---")) sawMinus = true;
      if (!sawPlus && l.startsWith("+") && !l.startsWith("+++")) sawPlus = true;
      i++;
    }
    if (sawMinus && sawPlus) {
      mask.fill(1, start, i);
    }
  }
  return mask;
}

function parseNonFencedSegment(
  lines: readonly string[],
  blocks: UserMdBlock[],
  inlineState: InlineParseState,
) {
  const diffSection = hasDiffSignals(lines);
  const diffHunkMask = diffSection ? undefined : computeDiffHunkMask(lines);
  let i = 0;
  const paraLines: string[] = [];

  const flushParagraph = () => {
    if (paraLines.length === 0) return;
    const raw = paraLines.join("\n");
    paraLines.length = 0;
    const inlines = parseInlinesInternal(raw, inlineState);
    blocks.push({ type: "paragraph", inlines });
  };

  while (i < lines.length) {
    const line = lines[i]!;

    if (line.trim() === "") {
      flushParagraph();
      i++;
      continue;
    }

    const unordered = !diffSection && !diffHunkMask![i] ? matchUnorderedItem(line) : undefined;
    if (unordered) {
      flushParagraph();
      const items: UserMdListItem[] = [];
      while (i < lines.length) {
        const cur = lines[i]!;
        if (cur.trim() === "" || diffHunkMask![i]) break;
        const m = matchUnorderedItem(cur);
        if (!m) break;
        items.push({
          marker: "•",
          inlines: parseInlinesInternal(m.text, inlineState),
        });
        i++;
      }
      inlineState.hasRich = true;
      blocks.push({ type: "list", ordered: false, items });
      continue;
    }

    const ordered = matchOrderedItem(line);
    if (ordered) {
      flushParagraph();
      const items: UserMdListItem[] = [];
      while (i < lines.length) {
        const cur = lines[i]!;
        if (cur.trim() === "") break;
        const m = matchOrderedItem(cur);
        if (!m) break;
        items.push({
          marker: m.marker,
          inlines: parseInlinesInternal(m.text, inlineState),
        });
        i++;
      }
      inlineState.hasRich = true;
      blocks.push({ type: "list", ordered: true, items });
      continue;
    }

    paraLines.push(line);
    i++;
  }

  flushParagraph();
}

function parsePlainParagraphs(lines: readonly string[], blocks: UserMdBlock[]) {
  let i = 0;
  const paraLines: string[] = [];
  const flush = () => {
    if (paraLines.length === 0) return;
    const inlines: UserMdInline[] = [];
    for (let k = 0; k < paraLines.length; k++) {
      if (k > 0) inlines.push({ type: "break" });
      if (paraLines[k]) inlines.push({ type: "text", text: paraLines[k]! });
    }
    paraLines.length = 0;
    blocks.push({ type: "paragraph", inlines });
  };
  while (i < lines.length) {
    if (lines[i]!.trim() === "") flush();
    else paraLines.push(lines[i]!);
    i++;
  }
  flush();
}

/** Parses a sent user message into a safe, restrained lightweight Markdown AST. */
export function parseUserMarkdown(text: string): UserMdDocument {
  if (!text) return { blocks: [], hasRichNodes: false, codeBlockCount: 0 };
  if (exceedsUserMarkdownBudget(text)) {
    return {
      blocks: [{ type: "paragraph", inlines: [{ type: "text", text }] }],
      hasRichNodes: false,
      codeBlockCount: 0,
    };
  }
  if (text.length <= PARSE_CACHE_MAX_LEN) {
    const hit = parseCache.get(text);
    if (hit) return hit;
  }

  const normalized = text.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const blocks: UserMdBlock[] = [];
  const inlineState: InlineParseState = {
    hasRich: false,
    allowLink: true,
    allowStrong: true,
    allowStrike: true,
  };
  let codeBlockCount = 0;
  let segment: string[] = [];

  const flushSegment = () => {
    if (segment.length === 0) return;
    parseNonFencedSegment(segment, blocks, inlineState);
    segment = [];
  };

  let i = 0;
  while (i < lines.length) {
    const opener = matchFenceOpen(lines[i]!);
    if (opener) {
      let closeIdx = -1;
      for (let j = i + 1; j < lines.length; j++) {
        if (isFenceClose(lines[j]!, opener.char, opener.len)) {
          closeIdx = j;
          break;
        }
      }
      if (closeIdx !== -1) {
        flushSegment();
        const code = lines.slice(i + 1, closeIdx).join("\n");
        blocks.push({ type: "codeBlock", lang: opener.lang, code });
        codeBlockCount++;
        inlineState.hasRich = true;
        i = closeIdx + 1;
        continue;
      }
      // Unclosed fence degrades cleanly to plain text through EOF so partial
      // code snippets never get half-parsed as bold or lists.
      flushSegment();
      parsePlainParagraphs(lines.slice(i), blocks);
      i = lines.length;
      continue;
    }
    segment.push(lines[i]!);
    i++;
  }
  flushSegment();

  const doc: UserMdDocument = {
    blocks,
    hasRichNodes: inlineState.hasRich,
    codeBlockCount,
  };

  if (text.length <= PARSE_CACHE_MAX_LEN) {
    if (parseCache.size >= PARSE_CACHE_LIMIT) {
      const oldest = parseCache.keys().next().value;
      if (oldest !== undefined) parseCache.delete(oldest);
    }
    parseCache.set(text, doc);
  }
  return doc;
}

/**
 * Zero-cost fast path: returns `true` only when `text` produces at least one
 * safe rich AST node (closed fenced code block, valid inline code, valid bold
 * or strikethrough, valid list item, or valid whitelisted link).
 */
export function hasUserMarkdown(text: string): boolean {
  if (!text || exceedsUserMarkdownBudget(text) || !QUICK_MD_HINT.test(text)) return false;
  return parseUserMarkdown(text).hasRichNodes;
}

/** Structural line budget (+3 lines per closed fenced code block) for pre-fold estimation. */
export function userMarkdownExtraFoldLines(text: string): number {
  if (!text || exceedsUserMarkdownBudget(text) || (!text.includes("```") && !text.includes("~~~"))) return 0;
  return parseUserMarkdown(text).codeBlockCount * 3;
}
