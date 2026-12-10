// Streaming Markdown mender.
//
// While a reply is streaming, unclosed inline markers (`**bold`, `*em`, `` `code ``,
// `~~strike`, `[link](partial-url`) or an open code fence (` ```ts `) would parse
// as literal syntax until their closing delimiter arrives, causing sudden style
// flips and line-wrap jitter. Mending only the *display* source keeps typography
// stable from the first character after an opener; once the stream settles, the
// canonical source parses untouched.

/** Sentinel URL for links whose destination is still streaming; styled as a link, never opened on click. */
export const PENDING_LINK_URL = "pipi:pending-link";

export interface MendedMarkdown {
  /** Display markdown passed to `TextView.parse`. */
  source: string;
  /** True when the trailing block is an unclosed fenced code block that was synthetically closed. */
  hasOpenFence: boolean;
}

interface OpenDelim {
  ch: "*" | "_" | "~";
  len: number;
  /** Index right after the opening run: enforces nesting order & non-empty content guard. */
  pos: number;
}

const isSpace = (c: string | undefined): boolean =>
  c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f" || c === "\v";

const isPunct = (c: string | undefined): boolean =>
  c !== undefined && /^[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]$/.test(c);

const isAlphaNum = (c: string | undefined): boolean => {
  if (!c) return false;
  const code = c.charCodeAt(0);
  if ((code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122)) return true;
  if (code > 127) return !isSpace(c) && !isPunct(c);
  return false;
};

const isAsciiDigit = (c: string | undefined): boolean => {
  if (!c) return false;
  const code = c.charCodeAt(0);
  return code >= 48 && code <= 57;
};

function runLength(text: string, at: number): number {
  const ch = text[at];
  let i = at + 1;
  while (i < text.length && text[i] === ch) i++;
  return i - at;
}

/** Whether text starting right after `$` spells an all-caps shell variable (`$HOME`, `$PATH_2`) rather than a formula. */
function isShellVariable(text: string, afterDollar: number): boolean {
  if (afterDollar >= text.length || isAsciiDigit(text[afterDollar])) return false;
  let k = afterDollar;
  while (k < text.length) {
    const c = text[k];
    const code = c.charCodeAt(0);
    if ((code >= 65 && code <= 90) || (code >= 48 && code <= 57) || c === "_") k++;
    else break;
  }
  if (k === afterDollar) return false;
  const next = text[k];
  return (
    next === undefined ||
    isSpace(next) ||
    next === "/" ||
    next === ":" ||
    next === "@" ||
    next === "." ||
    next === "," ||
    next === ";" ||
    next === "'" ||
    next === '"' ||
    next === ")"
  );
}

/** Whether `\` after `prev` is glued to a word or path, making `\(` / `\[` markdown escaping rather than TeX math. */
function gluedToWord(prev: string | undefined, inPath: boolean): boolean {
  if (!prev) return false;
  const code = prev.charCodeAt(0);
  const asciiWord =
    (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || prev === "_";
  return asciiWord || (inPath && !isSpace(prev));
}

/** Fenced code block state of a buffer, advanced line by line so a growing stream scans each line once. */
export interface FenceScan {
  openFence: {
    fenceChar: "`" | "~";
    fenceLen: number;
    /** Minimum indentation (after the opening quote depth) needed to stay in the fence's list container. */
    minIndent: number;
    /** Blockquote depth the fence opened in; unmarked lines end quote-contained fences. */
    quoteDepth: number;
    /** Quote/indentation prefix which makes the synthetic streaming closer land in the same container. */
    closePrefix: string;
  } | null;
  /** Offset right after the last closed fenced code block (0 if none), so inline tail splitting never slices inside a fence. */
  afterLastClosedFence: number;
  /** Start of the first line not folded in yet: always the start of the unfinished last line. */
  pos: number;
  /** Active list containers outside fenced code, used for their relative 0–3-space fence indentation rule. */
  listStack: Array<TableListFrame & { quoteDepth: number }>;
  afterBlank: boolean;
  /** Whether the scan is currently inside an indented code chunk (which has no closing marker). */
  indentedCode: { minIndent: number; quoteDepth: number } | null;
}

export const freshFenceScan = (): FenceScan => ({ openFence: null, afterLastClosedFence: 0, pos: 0, listStack: [], afterBlank: true, indentedCode: null });

interface QuoteStrip {
  depth: number;
  prefixEnd: number;
  body: string;
}

/** Strips every explicit blockquote marker at the start of a line. */
function stripQuotePrefixes(line: string): QuoteStrip {
  let pos = 0;
  let depth = 0;
  while (depth < 32) {
    let s = pos;
    let spaces = 0;
    while (s < line.length && spaces < 3 && line[s] === " ") {
      s++;
      spaces++;
    }
    if (line[s] !== ">") break;
    depth++;
    pos = s + 1;
    if (line[pos] === " " || line[pos] === "\t") pos++;
  }
  return { depth, prefixEnd: pos, body: line.slice(pos) };
}

/** Strips exactly `depth` quote markers, or returns null when the line does not continue that quote container. */
function stripExactQuoteDepth(line: string, depth: number): { prefixEnd: number; body: string } | null {
  let pos = 0;
  for (let at = 0; at < depth; at++) {
    let s = pos;
    let spaces = 0;
    while (s < line.length && spaces < 3 && line[s] === " ") {
      s++;
      spaces++;
    }
    if (line[s] !== ">") return null;
    pos = s + 1;
    if (line[pos] === " " || line[pos] === "\t") pos++;
  }
  return { prefixEnd: pos, body: line.slice(pos) };
}

type FenceListFrame = TableListFrame & { quoteDepth: number };

function foldFenceListMarker(stack: FenceListFrame[], line: string, quoteDepth: number): FenceListFrame | null {
  const parsed = tableListMarker(line);
  if (!parsed) return null;
  const marker: FenceListFrame = { ...parsed, quoteDepth };

  const next = stack.slice();
  while (next.length > 0) {
    const top = next[next.length - 1];
    if (quoteDepth < top.quoteDepth || (quoteDepth === top.quoteDepth && marker.indent < top.contentIndent)) next.pop();
    else break;
  }
  let base = 0;
  for (let index = next.length - 1; index >= 0; index--) {
    if (next[index].quoteDepth === quoteDepth) {
      base = next[index].contentIndent;
      break;
    }
  }
  if (marker.indent < base || marker.indent > base + 3) return null;
  stack.splice(0, stack.length, ...next);
  stack.push(marker);
  return marker;
}

function popUnavailableFenceListFrames(stack: FenceListFrame[], quoteDepth: number, indent: number) {
  while (stack.length > 0) {
    const top = stack[stack.length - 1];
    if (quoteDepth < top.quoteDepth || (quoteDepth === top.quoteDepth && indent < top.contentIndent)) stack.pop();
    else break;
  }
}

function fenceMarkerInContext(line: string, listStack: readonly FenceListFrame[], quoteDepth: number): { ch: "`" | "~"; len: number; info: string; indent: number; minIndent: number } | null {
  const indent = leadingSpaces(line);
  if (line[indent] === "\t") return null;
  const ch = line[indent];
  if (ch !== "`" && ch !== "~") return null;
  let end = indent;
  while (end < line.length && line[end] === ch) end++;
  const len = end - indent;
  if (len < 3) return null;

  let minIndent = -1;
  for (let index = listStack.length - 1; index >= 0; index--) {
    const frame = listStack[index];
    if (frame.quoteDepth !== quoteDepth) continue;
    if (indent >= frame.contentIndent && indent <= frame.contentIndent + 3) {
      minIndent = frame.contentIndent;
      break;
    }
  }
  if (minIndent === -1 && indent <= 3) minIndent = 0;
  if (minIndent === -1) return null;
  return { ch, len, info: line.slice(end), indent, minIndent };
}

function closesOpenFence(line: string, open: NonNullable<FenceScan["openFence"]>): boolean {
  const indent = leadingSpaces(line);
  if (line[indent] === "\t" || indent < open.minIndent || indent - open.minIndent > 3) return false;
  if (line[indent] !== open.fenceChar) return false;
  let end = indent;
  while (end < line.length && line[end] === open.fenceChar) end++;
  if (end - indent < open.fenceLen) return false;
  return /^[ \t]*$/.test(line.slice(end));
}

/** Folds the line `text[pos..]` (ending at `nl`, or at the end when -1) into `scan`. */
function fenceLine(scan: FenceScan, text: string, pos: number, nl: number) {
  const len = text.length;
  const lineEnd = nl === -1 ? len : nl;
  const rawEnd = lineEnd > pos && text[lineEnd - 1] === "\r" ? lineEnd - 1 : lineEnd;
  const line = text.slice(pos, rawEnd);

  const open = scan.openFence;
  if (open) {
    const blank = /^[ \t]*$/.test(line) || /^ {0,3}>[ \t]*$/.test(line);
    if (blank) return;
    const quoted = stripExactQuoteDepth(line, open.quoteDepth);
    if (!quoted || leadingSpaces(quoted.body) < open.minIndent) {
      // Containers cannot be lazily continued by fenced-code content. A line
      // which does not reach the fence's quote/list container closes that
      // fence implicitly before the line, then gets interpreted normally.
      scan.openFence = null;
      scan.afterLastClosedFence = pos;
    } else {
      if (closesOpenFence(quoted.body, open)) {
        scan.openFence = null;
        scan.afterLastClosedFence = nl === -1 ? len : nl + 1;
      }
      return;
    }
  }

  const stripped = stripQuotePrefixes(line);
  const body = stripped.body;
  const indent = leadingSpaces(body);
  if (/^[ \t]*$/.test(body)) {
    scan.afterBlank = true;
    return;
  }

  if (scan.indentedCode) {
    const continued = stripExactQuoteDepth(line, scan.indentedCode.quoteDepth);
    if (continued && (leadingSpaces(continued.body) >= scan.indentedCode.minIndent || continued.body[0] === "\t")) {
      scan.afterBlank = false;
      return;
    }
    scan.indentedCode = null;
  }

  const listFrame = foldFenceListMarker(scan.listStack, body, stripped.depth);
  if (listFrame) {
    // A fence may open as the first same-line content of a list item
    // (`- ```ts`). Re-evaluate that content at the item's content column;
    // treating the whole marker line as ordinary prose would let the inline
    // mender append backticks inside what is already a code block.
    const rest = body.slice(listFrame.contentStart);
    const restIndent = leadingSpaces(rest);
    const virtualIndent = listFrame.contentStart + restIndent;
    const virtualLine = `${" ".repeat(virtualIndent)}${rest.slice(restIndent)}`;
    const virtualFence = virtualLine[virtualIndent] === "`" || virtualLine[virtualIndent] === "~"
      ? fenceMarkerInContext(virtualLine, scan.listStack, stripped.depth)
      : null;
    if (virtualFence && (virtualFence.ch !== "`" || !virtualFence.info.includes("`"))) {
      scan.openFence = {
        fenceChar: virtualFence.ch,
        fenceLen: virtualFence.len,
        minIndent: virtualFence.minIndent,
        quoteDepth: stripped.depth,
        closePrefix: `${line.slice(0, stripped.prefixEnd)}${" ".repeat(virtualFence.indent)}`,
      };
    }
    scan.afterBlank = false;
    return;
  }

  const possibleFence = body[indent] === "`" || body[indent] === "~";
  if (possibleFence || scan.afterBlank) popUnavailableFenceListFrames(scan.listStack, stripped.depth, indent);
  const marker = possibleFence ? fenceMarkerInContext(body, scan.listStack, stripped.depth) : null;
  if (marker && (marker.ch !== "`" || !marker.info.includes("`"))) {
    scan.openFence = {
      fenceChar: marker.ch,
      fenceLen: marker.len,
      minIndent: marker.minIndent,
      quoteDepth: stripped.depth,
      closePrefix: line.slice(0, stripped.prefixEnd + marker.indent),
    };
    scan.afterBlank = false;
    return;
  }

  if (scan.afterBlank) {
    let base = 0;
    for (let index = scan.listStack.length - 1; index >= 0; index--) {
      const frame = scan.listStack[index];
      if (frame.quoteDepth === stripped.depth) {
        base = frame.contentIndent;
        break;
      }
    }
    if (indent >= base + 4 || body[indent] === "\t") {
      scan.indentedCode = { minIndent: base + 4, quoteDepth: stripped.depth };
      scan.afterBlank = false;
      return;
    }
  }
  scan.afterBlank = false;
}

/**
 * Folds every finished line of `text` past `scan.pos` into `scan` (in place).
 * `text` must extend the text `scan` was advanced over before.
 */
export function advanceFenceScan(scan: FenceScan, text: string): FenceScan {
  let pos = scan.pos;
  for (let nl = text.indexOf("\n", pos); nl !== -1; nl = text.indexOf("\n", pos)) {
    fenceLine(scan, text, pos, nl);
    pos = nl + 1;
  }
  scan.pos = pos;
  return scan;
}

/** Scans fenced code blocks (` ``` ` or ` ~~~ `), including list/quote-nested ones, in one linear pass. */
function scanFences(text: string, carried?: FenceScan): FenceScan {
  const scan = advanceFenceScan(carried ?? freshFenceScan(), text);
  // The unfinished last line counts for this text but may still change: fold it into a copy.
  const final: FenceScan = {
    ...scan,
    openFence: scan.openFence ? { ...scan.openFence } : null,
    listStack: scan.listStack.map((frame) => ({ ...frame })),
    indentedCode: scan.indentedCode ? { ...scan.indentedCode } : null,
  };
  fenceLine(final, text, scan.pos, -1);
  return final;
}

/** Last line is only 1–2 `-` or `=` (no trailing whitespace) under a non-empty line — the incomplete-setext ambiguity. */
function isSetextPartial(text: string): boolean {
  const nl = text.lastIndexOf("\n");
  if (nl <= 0) return false;
  const last = text.slice(nl + 1).replace(/^[ \t]+/, "");
  if (last.length === 0 || last.length > 2) return false;
  const isUnderline = (ch: string) => {
    for (let i = 0; i < last.length; i++) if (last[i] !== ch) return false;
    return true;
  };
  if (!isUnderline("-") && !isUnderline("=")) return false;
  const above = text.slice(0, nl);
  const prevNl = above.lastIndexOf("\n");
  const prevLine = prevNl === -1 ? above : above.slice(prevNl + 1);
  return prevLine.trim().length > 0;
}

/** Mends hanging inline delimiters in the trailing non-code block of a stream. */
export function closeHangingInline(tail: string): string {
  if (!tail) return tail;
  const len = tail.length;

  const delims: OpenDelim[] = [];
  const brackets: number[] = [];
  let code: { ticks: number; pos: number } | null = null;
  let math: { open: 1 | 2; pos: number } | null = null;
  let halfMathCloser = -1;
  let latex: ")" | "]" | null = null;
  let lastContent = -1;
  let pendingUrlCloseBracket = -1;

  // Last positions where inline math could close (unclosed inline math with no closer ahead shields only its own line).
  let lastRightDollar = -1;
  let lastLatexParen = -1;
  let lastLatexBracket = -1;
  for (let k = len - 1; k >= 0; k--) {
    if (lastRightDollar === -1 && tail[k] === "$" && k > 0 && !isSpace(tail[k - 1])) {
      lastRightDollar = k;
    }
    if (k + 1 < len && tail[k] === "\\") {
      if (lastLatexParen === -1 && tail[k + 1] === ")") lastLatexParen = k;
      if (lastLatexBracket === -1 && tail[k + 1] === "]") lastLatexBracket = k;
    }
  }

  // Whether TeX syntax follows each index (so `Escape \[ in regex` isn't misread as streaming display math).
  // Only a backslash reads it.
  const hasBackslash = tail.includes("\\");
  const texAfter = hasBackslash ? new Array<boolean>(len + 1).fill(false) : [];
  if (hasBackslash) {
    for (let k = len - 1; k >= 0; k--) {
      const c = tail[k];
      texAfter[k] = texAfter[k + 1] || c === "\\" || c === "^" || c === "_" || c === "{" || c === "}" || c === "=";
    }
  }

  // Track whether the current whitespace-delimited token contains `/` (paths/URLs).
  // Only a backslash or an underscore reads it, and it is all false without a slash.
  const wordHasSlash = tail.includes("/") && (hasBackslash || tail.includes("_")) ? new Array<boolean>(len).fill(false) : [];
  if (wordHasSlash.length) {
    let seenSlash = false;
    for (let k = 0; k < len; k++) {
      const ch = tail[k];
      if (isSpace(ch)) seenSlash = false;
      else if (ch === "/") seenSlash = true;
      wordHasSlash[k] = seenSlash;
    }
  }

  let i = 0;
  while (i < len) {
    const c = tail[i];

    // Escaped character or LaTeX `\(…\)` / `\[…\]` math outside inline code
    if (!code && c === "\\") {
      const next = tail[i + 1];
      if (latex !== null) {
        if (next === latex) latex = null;
      } else if (
        !math &&
        (next === "(" || next === "[") &&
        !(i > 0 && gluedToWord(tail[i - 1], wordHasSlash[i - 1] === true)) &&
        (next === "(" || lastLatexBracket > i || texAfter[Math.min(i + 2, len)])
      ) {
        if (next === "[") {
          delims.length = 0;
          brackets.length = 0;
        }
        latex = next === "(" ? ")" : "]";
      }
      if (i + 1 < len) lastContent = i + 1;
      halfMathCloser = -1;
      i += 2;
      continue;
    }

    // Inside `\(…\)` or `\[…\]` formula: shield emphasis/links
    if (latex !== null) {
      if (c === "\n" && latex === ")" && lastLatexParen < i) {
        latex = null;
      } else if (!isSpace(c)) {
        lastContent = i;
      }
      i++;
      continue;
    }

    // Inside `$…$` or `$$…$$` formula: shield emphasis/links, never close synthetically except half `$$` closer
    if (math !== null) {
      if (c === "\n" && math.open === 1 && lastRightDollar < i) {
        math = null;
        i++;
        continue;
      }
      if (c === "$") {
        const run = runLength(tail, i);
        const glued = i > 0 && !isSpace(tail[i - 1]);
        if (run >= math.open && (math.open === 2 || glued)) {
          math = null;
        } else if (math.open === 2 && run === 1) {
          halfMathCloser = i;
        }
        lastContent = i + run - 1;
        i += run;
        continue;
      }
      if (!isSpace(c)) {
        halfMathCloser = -1;
        lastContent = i;
      }
      i++;
      continue;
    }

    // Backtick code spans
    if (c === "`") {
      const run = runLength(tail, i);
      if (code && run === code.ticks) {
        code = null;
      } else if (code) {
        lastContent = i + run - 1;
      } else {
        code = { ticks: run, pos: i + run };
      }
      i += run;
      continue;
    }

    if (code) {
      lastContent = i;
      i++;
      continue;
    }

    // Dollar math openers (`$…$` / `$$…$$`), ignoring prices (`$5`) and shell variables (`$HOME`)
    if (c === "$") {
      const run = runLength(tail, i);
      const next = tail[i + run];
      if (run >= 2) {
        delims.length = 0;
        brackets.length = 0;
        math = { open: 2, pos: i + run };
      } else if (next !== undefined && !isSpace(next) && !isAsciiDigit(next) && !isShellVariable(tail, i + 1)) {
        math = { open: 1, pos: i + run };
      }
      lastContent = i + run - 1;
      i += run;
      continue;
    }

    // Emphasis / strikethrough delimiters (`*`, `_`, `~~`)
    if (c === "*" || c === "_" || c === "~") {
      const run = runLength(tail, i);
      const end = i + run;
      // GFM strikethrough is `~~` only; longer tilde runs are literal. A single `~` at the
      // stream tip may be the half-streamed first tilde of a closing `~~`, so let only
      // trailing single `~` reach the closer matcher (`48~64` mid-stream stays literal).
      if (c === "~" && (run > 2 || (run === 1 && end < len))) {
        lastContent = end - 1;
        i = end;
        continue;
      }

      const prev = i > 0 ? tail[i - 1] : undefined;
      const next = end < len ? tail[end] : undefined;

      // Intraword `_` never delimits (CommonMark); intraword single `*` (`2*3`) is treated conservatively as literal too.
      const intraword =
        (isAlphaNum(prev) && isAlphaNum(next) && (c === "_" || (c === "*" && run === 1))) ||
        (c === "_" && wordHasSlash[i] === true);

      if (intraword) {
        lastContent = end - 1;
        i = end;
        continue;
      }

      const canClose = prev !== undefined && !isSpace(prev);
      const canOpen = next !== undefined && !isSpace(next);
      let rest = run;

      if (canClose) {
        // Find innermost open delimiter of the same character
        let matchIdx = -1;
        for (let dIdx = delims.length - 1; dIdx >= 0; dIdx--) {
          if (delims[dIdx].ch === c) {
            matchIdx = dIdx;
            break;
          }
        }
        if (matchIdx >= 0) {
          const take = Math.min(rest, delims[matchIdx].len);
          delims[matchIdx].len -= take;
          rest -= take;
          // Delimiters opened inside the closed span stay literal; if partially closed (`**bold*`), keep remainder open!
          delims.length = delims[matchIdx].len === 0 ? matchIdx : matchIdx + 1;
        }
      }

      if (rest > 0) {
        if (canOpen && (c !== "~" || rest === 2)) {
          delims.push({ ch: c, len: rest, pos: end });
        } else {
          lastContent = end - 1;
        }
      }

      i = end;
      continue;
    }

    // Links: `[label](url)`
    if (c === "[") {
      brackets.push(i);
      i++;
      continue;
    }

    if (c === "]") {
      const openBracket = brackets.pop();
      if (openBracket !== undefined) {
        // Drop unclosed emphasis opened inside completed `[...]`
        while (delims.length > 0 && delims[delims.length - 1].pos >= openBracket) {
          delims.pop();
        }
        if (tail[i + 1] === "(") {
          let j = i + 2;
          let depth = 0;
          let closed = false;
          while (j < len) {
            if (tail[j] === "(") depth++;
            else if (tail[j] === ")") {
              if (depth === 0) {
                closed = true;
                break;
              }
              depth--;
            }
            j++;
          }
          if (!closed) {
            pendingUrlCloseBracket = i;
            break;
          }
          lastContent = j;
          i = j + 1;
          continue;
        }
      }
      lastContent = i;
      i++;
      continue;
    }

    if (!isSpace(c)) {
      lastContent = i;
    }
    i++;
  }

  // Stream ended mid-link destination `[label](https://part...` -> replace partial URL cleanly
  if (pendingUrlCloseBracket >= 0) {
    return `${tail.slice(0, pendingUrlCloseBracket)}](${PENDING_LINK_URL})`;
  }

  // Emit synthetic closers innermost-first (descending open position)
  const closers: { pos: number; text: string }[] = [];
  if (math?.open === 2 && halfMathCloser >= 0) {
    closers.push({ pos: math.pos, text: "$" });
  }
  if (code && lastContent >= code.pos) {
    closers.push({ pos: code.pos, text: "`".repeat(code.ticks) });
  }
  for (const d of delims) {
    if (lastContent >= d.pos) {
      closers.push({ pos: d.pos, text: d.ch.repeat(d.len) });
    }
  }
  if (brackets.length > 0) {
    const lastBracket = brackets[brackets.length - 1];
    // Don't mend task list markers `- [ ` or `[x`
    const afterBracket = tail.slice(lastBracket + 1);
    const looksLikeTask =
      lastBracket >= 2 && /[-*+]\s+$/.test(tail.slice(0, lastBracket)) && /^[ xX]?$/.test(afterBracket);
    if (!looksLikeTask && lastContent > lastBracket) {
      closers.push({ pos: lastBracket, text: `](${PENDING_LINK_URL})` });
    }
  }
  closers.sort((a, b) => b.pos - a.pos);
  const closerStr = closers.map((c) => c.text).join("");

  // Guard against setext heading flash: closers belong to the paragraph above the underline,
  // and a zero-width space breaks the partial `-`/`--`/`=`/`==` underline invisibly!
  const setext = isSetextPartial(tail);
  if (!closerStr && !setext) return tail;

  if (setext) {
    const nl = tail.lastIndexOf("\n");
    if (nl >= 0 && closerStr) {
      const above = tail.slice(0, nl);
      const aboveTrimEnd = above.replace(/[ \t\r]+$/, "");
      return `${aboveTrimEnd}${closerStr}${above.slice(aboveTrimEnd.length)}${tail.slice(nl)}\u200B`;
    }
    return `${tail}\u200B`;
  }

  // Insert closers BEFORE trailing whitespace (`**bold ` -> `**bold** `): a closer after a
  // trailing space is not right-flanking in CommonMark and would flash back to raw `**`!
  let trimEnd = tail.length;
  while (trimEnd > 0 && isSpace(tail[trimEnd - 1])) trimEnd--;
  return `${tail.slice(0, trimEnd)}${closerStr}${tail.slice(trimEnd)}`;
}


/**
 * Repairs one settled-display-only strong-emphasis mistake agents make often:
 * edge whitespace inside a paired `**…**` (`** text**`, `**text **`).
 * CommonMark's flanking rules render those delimiters literally. This is not a
 * streaming mender: it is deliberately conservative, same-line only, and skips
 * fences plus lines carrying code/math/escapes rather than risking semantics.
 * Whitespace is moved outside the delimiters instead of dropped.
 */
export function mendSettledStrongEmphasis(source: string): string {
  // Only edge whitespace inside a `**` pair is repaired: without a `** ` or ` **` there is nothing to move.
  if (!/\*\*[ \t]|[ \t]\*\*/.test(source)) return source;

  const lines = source.split(/(?<=\n)/);
  let fence: { ch: "`" | "~"; len: number } | null = null;
  const out: string[] = [];

  const fenceMarker = (line: string): { ch: "`" | "~"; len: number; info: string } | null => {
    const body = line.replace(/\r?\n$/, "");
    let indent = 0;
    while (indent < body.length && indent < 3 && body[indent] === " ") indent++;
    const ch = body[indent];
    if (ch !== "`" && ch !== "~") return null;
    let end = indent;
    while (end < body.length && body[end] === ch) end++;
    const len = end - indent;
    if (len < 3) return null;
    return { ch, len, info: body.slice(end) };
  };

  const repairLine = (line: string): string => {
    // Inline code, TeX, and escapes can make `**` literal on purpose. Skipping the
    // whole line is intentionally conservative; a missed repair is better than a false one.
    if (line.includes("`") || line.includes("$") || line.includes("\\")) return line;
    return line.replace(/(^|[^*])\*\*([^*\n]*?)\*\*(?!\*)/g, (whole, prefix: string, inner: string) => {
      const lead = inner.match(/^[ \t]+/)?.[0] ?? "";
      const trail = inner.match(/[ \t]+$/)?.[0] ?? "";
      if (!lead && !trail) return whole;
      const core = inner.slice(lead.length, inner.length - trail.length);
      if (!core.trim()) return whole;
      return `${prefix}${lead}**${core}**${trail}`;
    });
  };

  for (const line of lines) {
    const marker = fenceMarker(line);
    if (fence) {
      out.push(line);
      if (marker && marker.ch === fence.ch && marker.len >= fence.len && /^[ \t]*$/.test(marker.info)) fence = null;
      continue;
    }
    if (marker) {
      // Backtick fences may not carry another backtick in their info string.
      if (marker.ch !== "`" || !marker.info.includes("`")) {
        fence = { ch: marker.ch, len: marker.len };
        out.push(line);
        continue;
      }
    }
    out.push(repairLine(line));
  }

  return out.join("");
}


interface TableLineCandidate {
  columns: number;
  indent: number;
}

function escapedAt(line: string, index: number): boolean {
  let slashes = 0;
  for (let i = index - 1; i >= 0 && line[i] === "\\"; i--) slashes++;
  return slashes % 2 === 1;
}

/** Splits a possible table row on unescaped pipes, dropping the optional outer pipes. */
function tableRowCells(line: string): string[] | null {
  if (!line.includes("|")) return null;
  const cells: string[] = [];
  let start = 0;
  let pipes = 0;
  for (let i = 0; i < line.length; i++) {
    if (line[i] !== "|" || escapedAt(line, i)) continue;
    cells.push(line.slice(start, i));
    start = i + 1;
    pipes++;
  }
  if (pipes === 0) return null;
  cells.push(line.slice(start));
  if (cells.length > 1 && cells[0].trim() === "") cells.shift();
  if (cells.length > 1 && cells[cells.length - 1].trim() === "") cells.pop();
  return cells.length > 0 ? cells : null;
}

function tableIndent(line: string): number | null {
  let indent = 0;
  while (indent < line.length && line[indent] === " ") indent++;
  if (indent > 3 || line[indent] === "\t") return null;
  return indent;
}

function tableHeaderCandidate(line: string): TableLineCandidate | null {
  const indent = tableIndent(line);
  if (indent === null) return null;
  const body = line.slice(indent);
  // Quoted or list-marker-prefixed tables already terminate their container's
  // lazy paragraph when properly marked; only plain rows are candidates here.
  if (body.startsWith(">") || /^[-+*][ \t]/.test(body) || /^\d{1,9}[.)][ \t]/.test(body)) return null;
  const cells = tableRowCells(body.replace(/[ \t]+$/, ""));
  if (!cells || cells.every((cell) => cell.trim() === "")) return null;
  return { columns: cells.length, indent };
}

function tableDelimiterMatches(line: string, columns: number): boolean {
  const indent = tableIndent(line);
  if (indent === null) return false;
  const body = line.slice(indent);
  if (body.startsWith(">") || /^[-+*][ \t]/.test(body) || /^\d{1,9}[.)][ \t]/.test(body)) return false;
  const cells = tableRowCells(body.replace(/[ \t]+$/, ""));
  return cells !== null && cells.length === columns && cells.every((cell) => /^:?-+:?$/.test(cell.trim()));
}

/** Table header recognition without the ordinary 0–3-space block indentation limit. Used only for an under-indented list table which the display normalizer is about to outdent. */
function tableHeaderCandidateAtAnyIndent(line: string): TableLineCandidate | null {
  const indent = leadingSpaces(line);
  if (line[indent] === "\t") return null;
  const body = line.slice(indent);
  if (body.startsWith(">") || /^[-+*][ \t]/.test(body) || /^\d{1,9}[.)][ \t]/.test(body)) return null;
  const cells = tableRowCells(body.replace(/[ \t]+$/, ""));
  if (!cells || cells.every((cell) => cell.trim() === "")) return null;
  return { columns: cells.length, indent };
}

function tableDelimiterMatchesAtAnyIndent(line: string, columns: number): boolean {
  const indent = leadingSpaces(line);
  if (line[indent] === "\t") return false;
  const body = line.slice(indent);
  if (body.startsWith(">") || /^[-+*][ \t]/.test(body) || /^\d{1,9}[.)][ \t]/.test(body)) return false;
  const cells = tableRowCells(body.replace(/[ \t]+$/, ""));
  return cells !== null && cells.length === columns && cells.every((cell) => /^:?-+:?$/.test(cell.trim()));
}

interface TableListFrame {
  /** Absolute column at which this item's marker starts. */
  indent: number;
  /** Absolute column at which the item's content and its nested blocks start. */
  contentIndent: number;
  /** Absolute column at which same-line content starts after the marker's CommonMark padding. */
  contentStart: number;
}

function leadingSpaces(line: string): number {
  let indent = 0;
  while (indent < line.length && line[indent] === " ") indent++;
  return indent;
}

/** Parses a list marker and computes the content column CommonMark uses for following lines. */
function tableListMarker(line: string): TableListFrame | null {
  const indent = leadingSpaces(line);
  if (line[indent] === "\t") return null;
  let pos = indent;
  let markerWidth = 0;
  const ch = line[pos];
  if (ch === "-" || ch === "*" || ch === "+") {
    markerWidth = 1;
    pos++;
  } else if (isAsciiDigit(ch)) {
    while (pos < line.length && pos - indent < 9 && isAsciiDigit(line[pos])) pos++;
    if (pos === indent || pos >= line.length || (line[pos] !== "." && line[pos] !== ")")) return null;
    pos++;
    markerWidth = pos - indent;
  } else {
    return null;
  }

  if (pos >= line.length) {
    return { indent, contentIndent: indent + markerWidth + 1, contentStart: indent + markerWidth + 1 };
  }
  if (line[pos] !== " " && line[pos] !== "\t") return null;
  let padding = 0;
  let sawTab = false;
  while (pos < line.length && (line[pos] === " " || line[pos] === "\t")) {
    if (line[pos] === "\t") {
      sawTab = true;
      padding += 4;
    } else {
      padding++;
    }
    pos++;
  }
  // A marker followed by 5+ spaces (or a tab) uses one space of padding in CommonMark.
  const contentPadding = sawTab || padding > 4 ? 1 : Math.max(1, padding);
  return { indent, contentIndent: indent + markerWidth + contentPadding, contentStart: indent + markerWidth + contentPadding };
}

/** Updates the list-container stack when `line` starts a valid list item; returns that item's frame. */
function foldTableListMarker(stack: TableListFrame[], line: string): TableListFrame | null {
  const marker = tableListMarker(line);
  if (!marker) return null;

  const next = stack.slice();
  while (next.length > 0 && marker.indent < next[next.length - 1].contentIndent) next.pop();
  const base = next.length > 0 ? next[next.length - 1].contentIndent : 0;
  // Outside a container a marker may use 0–3 spaces. Inside one it may use up to
  // three spaces past that container's content column; deeper indentation is code.
  if (marker.indent < base || marker.indent > base + 3) return null;

  stack.splice(0, stack.length, ...next);
  stack.push(marker);
  return marker;
}

function startsQuoteLine(line: string): boolean {
  return /^ {0,3}>/.test(line);
}

interface TableFenceMarker {
  ch: "`" | "~";
  len: number;
  info: string;
  /** Minimum indentation a line needs to remain in the container holding this fence. */
  minIndent: number;
}

/** Recognizes a fence marker either at top level or inside one of the active list containers. */
function tableBoundaryFenceMarker(line: string, listStack: readonly TableListFrame[]): TableFenceMarker | null {
  const indent = leadingSpaces(line);
  if (line[indent] === "\t") return null;
  const ch = line[indent];
  if (ch !== "`" && ch !== "~") return null;
  let end = indent;
  while (end < line.length && line[end] === ch) end++;
  const len = end - indent;
  if (len < 3) return null;

  let minIndent = -1;
  for (let index = listStack.length - 1; index >= 0; index--) {
    const frame = listStack[index];
    if (indent >= frame.contentIndent && indent <= frame.contentIndent + 3) {
      minIndent = frame.contentIndent;
      break;
    }
  }
  if (minIndent === -1 && indent <= 3) minIndent = 0;
  if (minIndent === -1) return null;
  return { ch, len, info: line.slice(end), minIndent };
}

function closesTableFence(line: string, fence: TableFenceMarker): boolean {
  const indent = leadingSpaces(line);
  if (line[indent] === "\t" || indent < fence.minIndent || indent - fence.minIndent > 3) return false;
  if (line[indent] !== fence.ch) return false;
  let end = indent;
  while (end < line.length && line[end] === fence.ch) end++;
  if (end - indent < fence.len) return false;
  return /^[ \t]*$/.test(line.slice(end));
}

interface TableHtmlBlock {
  endToken?: string;
  endTag?: string;
  untilBlank: boolean;
}

const HTML_BLOCK_TAG = /^(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|section|source|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?=[\s/>]|$)/i;

/** Starts the raw HTML regions in which pipes are markup text, never GFM table syntax. `<details>` is pipi Markdown and intentionally excluded. */
function tableHtmlBlockStart(line: string): TableHtmlBlock | null {
  const body = line.replace(/^[ \t]{0,3}/, "");
  if (body.startsWith("<!--")) return body.includes("-->") ? null : { endToken: "-->", untilBlank: false };
  if (body.startsWith("<?")) return body.includes("?>") ? null : { endToken: "?>", untilBlank: false };
  if (body.startsWith("<![CDATA[")) return body.includes("]]>") ? null : { endToken: "]]>", untilBlank: false };
  if (/^<![A-Za-z]/.test(body)) return body.includes(">") ? null : { endToken: ">", untilBlank: false };

  const raw = /^<(pre|script|style|textarea)(?=[\s/>])[^>]*>/i.exec(body);
  if (raw) {
    const close = new RegExp(`</${raw[1]}\\s*>`, "i");
    const rest = body.slice(raw[0].length);
    return close.test(rest) ? null : { endTag: raw[1].toLowerCase(), untilBlank: false };
  }

  const tag = /^<\/?([A-Za-z][A-Za-z0-9-]*)(?:\s|\/|>|$)/.exec(body);
  if (tag && tag[1].toLowerCase() !== "details" && HTML_BLOCK_TAG.test(tag[1])) {
    return { untilBlank: true };
  }
  return null;
}

function tableHtmlBlockEnds(line: string, html: TableHtmlBlock): boolean {
  if (html.untilBlank) return /^[ \t]*$/.test(line);
  if (html.endToken) return line.includes(html.endToken);
  if (html.endTag) return new RegExp(`</${html.endTag}\\s*>`, "i").test(line);
  return false;
}

function foldBacktickRuns(openRuns: number[], line: string) {
  if (!line.includes("`")) return;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "\\") {
      i++;
      continue;
    }
    if (line[i] !== "`") continue;
    let end = i + 1;
    while (end < line.length && line[end] === "`") end++;
    const len = end - i;
    const at = openRuns.indexOf(len);
    if (at === -1) openRuns.push(len);
    else openRuns.splice(at, 1);
    i = end - 1;
  }
}

/**
 * Settled/streaming display-only normalization for one strict GFM blind spot:
 * a valid table header + delimiter written immediately after a list or quote
 * paragraph is otherwise swallowed as that paragraph's lazy continuation, so
 * the pipes render as prose. When — and only when — the next two lines are a
 * confirmed pipe header and a legal delimiter row with the same column count,
 * insert the blank line Markdown needs to end that lazy continuation. Wide
 * ordered-list rows just short of their content column additionally lose only
 * the surplus spaces which would otherwise make the lifted display table an
 * indented code block. Fenced code, indented code, inline-code lines, raw HTML,
 * and already-recognized table rows are left byte-for-byte alone.
 */
export function mendTableBlockBoundaries(source: string): string {
  if (!source.includes("|") || !source.includes("\n")) return source;
  // Cheap native prefilters: only a list/quote lazy continuation is ever
  // rewritten, and every rewrite requires a delimiter-shaped line. Without
  // both, the line scanner below cannot change anything.
  if (!/^ {0,3}(?:[-+*][ \t]|\d{1,9}[.)][ \t]|>)/m.test(source)) return source;
  if (!/(?:^|\n)[ \t]{0,3}(?:>[ \t]*)*[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\||\r?\n|$)/.test(source)) return source;

  const lines = source.split(/(?<=\n)/);
  const raws = lines.map((line) => line.replace(/\r?\n$/, ""));
  const out: string[] = [];
  let fence: TableFenceMarker | null = null;
  let html: TableHtmlBlock | null = null;
  let inListParagraph = false;
  let inQuoteParagraph = false;
  let inQuoteListParagraph = false;
  let quoteListContentIndent = -1;
  let listParagraphContentIndent = -1;
  let inTable = false;
  let afterBlank = true;
  const listStack: TableListFrame[] = [];
  const openTicks: number[] = [];
  let changed = false;

  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    let raw = raws[i];
    const blank = /^[ \t]*$/.test(raw) || /^ {0,3}>[ \t]*$/.test(raw);
    const indent = leadingSpaces(raw);

    if (fence) {
      // A nonblank line that no longer reaches the fence's list container ends
      // both that container and the fence before this line. Reprocess the line
      // as ordinary markdown instead of swallowing it into the code block.
      if (!blank && indent < fence.minIndent) {
        fence = null;
      } else {
        out.push(line);
        if (!blank && closesTableFence(raw, fence)) fence = null;
        continue;
      }
    }

    if (html) {
      out.push(line);
      if (tableHtmlBlockEnds(raw, html)) html = null;
      continue;
    }

    const marker = tableBoundaryFenceMarker(raw, listStack);
    if (marker && (marker.ch !== "`" || !marker.info.includes("`"))) {
      fence = marker;
      out.push(line);
      inListParagraph = false;
      inQuoteParagraph = false;
      inQuoteListParagraph = false;
      quoteListContentIndent = -1;
      listParagraphContentIndent = -1;
      inTable = false;
      afterBlank = false;
      openTicks.length = 0;
      continue;
    }

    const htmlStart = tableHtmlBlockStart(raw);
    if (htmlStart) {
      html = htmlStart;
      out.push(line);
      inListParagraph = false;
      inQuoteParagraph = false;
      inQuoteListParagraph = false;
      quoteListContentIndent = -1;
      listParagraphContentIndent = -1;
      inTable = false;
      afterBlank = false;
      openTicks.length = 0;
      continue;
    }

    if (blank) {
      out.push(line);
      inListParagraph = false;
      inQuoteParagraph = false;
      inQuoteListParagraph = false;
      quoteListContentIndent = -1;
      listParagraphContentIndent = -1;
      inTable = false;
      afterBlank = true;
      openTicks.length = 0;
      continue;
    }

    const quote = stripQuotePrefixes(raw);
    const candidateLine = quote.depth > 0 ? quote.body : raw;
    let candidate = tableHeaderCandidate(candidateLine);
    if (!candidate && quote.depth === 0 && inListParagraph) {
      const deepCandidate = tableHeaderCandidateAtAnyIndent(raw);
      // A wide ordered marker can push its content column beyond four spaces.
      // Rows just short of that column are still lazy text, but merely inserting
      // a blank line would leave them as top-level indented code. They are the
      // one case where the display normalizer also removes surplus indentation.
      if (deepCandidate && deepCandidate.indent < listParagraphContentIndent) candidate = deepCandidate;
    }
    let delimiter = false;
    if (candidate && i + 1 < raws.length) {
      const nextQuote = stripQuotePrefixes(raws[i + 1]);
      if (nextQuote.depth === quote.depth) {
        const delimiterLine = quote.depth > 0 ? nextQuote.body : raws[i + 1];
        delimiter = candidate.indent > 3
          ? tableDelimiterMatchesAtAnyIndent(delimiterLine, candidate.columns)
          : tableDelimiterMatches(delimiterLine, candidate.columns);
      }
    }
    const nestedInList = inListParagraph && listParagraphContentIndent >= 0 && candidate !== null && candidate.indent >= listParagraphContentIndent;
    // Quote-marked rows inside a simple quote are already nested block content.
    // Inside a quoted list, though, rows before the item's content column are
    // still lazy text and need the same boundary as unmarked rows.
    const lazyQuotedList = quote.depth > 0 && inQuoteListParagraph && candidate !== null && candidate.indent < quoteListContentIndent;
    const lazyContainer = quote.depth > 0 ? lazyQuotedList : inQuoteParagraph || (inListParagraph && !nestedInList);
    const insertBoundary = Boolean(candidate && delimiter && lazyContainer && !inTable && openTicks.length === 0);
    let rewrite: number[] = [];
    const excess = candidate && quote.depth === 0 ? candidate.indent - 3 : 0;
    if (insertBoundary && excess > 0) {
      const prefix = " ".repeat(excess);
      if (raws[i].startsWith(prefix) && raws[i + 1]?.startsWith(prefix)) {
        rewrite.push(i, i + 1);
        for (let row = i + 2; row < raws.length; row++) {
          if (!raws[row].startsWith(prefix)) break;
          const body = raws[row].slice(excess).replace(/[ \t]+$/, "");
          if (tableRowCells(body) === null) break;
          rewrite.push(row);
        }
      }
    }
    if (insertBoundary && (excess <= 0 || rewrite.length >= 2)) {
      for (const at of rewrite) {
        const ending = lines[at].slice(raws[at].length);
        raws[at] = raws[at].slice(excess);
        lines[at] = raws[at] + ending;
      }
      if (rewrite.length > 0) {
        line = lines[i];
        raw = raws[i];
      }
      out.push(line.includes("\r\n") || lines[i - 1]?.includes("\r\n") ? "\r\n" : "\n");
      changed = true;
    }
    out.push(line);

    if (candidate && delimiter) {
      inTable = true;
    } else if (inTable) {
      // Rows of a table keep it open; anything else ends it. A second header
      // directly in those rows is not reclassified: that ambiguity is exactly
      // where this display mender must stay conservative.
      inTable = tableRowCells(raw.replace(/[ \t]+$/, "")) !== null;
    }

    if (startsQuoteLine(raw)) {
      const stripped = stripQuotePrefixes(raw);
      const quoteListMarker = tableListMarker(stripped.body);
      inQuoteParagraph = true;
      if (quoteListMarker) {
        inQuoteListParagraph = true;
        quoteListContentIndent = quoteListMarker.contentIndent;
      }
      inListParagraph = false;
      listParagraphContentIndent = -1;
      afterBlank = false;
    } else {
      const listMarker = foldTableListMarker(listStack, raw);
      if (listMarker) {
        inListParagraph = true;
        inQuoteParagraph = false;
        inQuoteListParagraph = false;
        quoteListContentIndent = -1;
        listParagraphContentIndent = listMarker.contentIndent;
        afterBlank = false;
        openTicks.length = 0;
      } else if (/^ {0,3}#{1,6}(?:[ \t]+|$)/.test(raw)) {
        inListParagraph = false;
        inQuoteParagraph = false;
        inQuoteListParagraph = false;
        quoteListContentIndent = -1;
        listParagraphContentIndent = -1;
        afterBlank = false;
        openTicks.length = 0;
      } else {
        // After a blank line an indented non-block line can start another
        // paragraph inside the same list item. Recognizing that paragraph is
        // essential: a later unindented table is its lazy continuation.
        if (afterBlank) {
          while (listStack.length > 0 && indent < listStack[listStack.length - 1].contentIndent) listStack.pop();
          const frame = listStack[listStack.length - 1];
          if (frame && indent >= frame.contentIndent && indent - frame.contentIndent < 4) {
            inListParagraph = true;
            listParagraphContentIndent = frame.contentIndent;
          } else {
            inListParagraph = false;
            listParagraphContentIndent = -1;
          }
        }
        afterBlank = false;
      }
    }

    if (!candidate || !delimiter) foldBacktickRuns(openTicks, raw);
  }

  return changed ? out.join("") : source;
}

/**
 * Mends a live-streaming markdown buffer for zero-jitter display parsing.
 * Scans fences cleanly and mends only the trailing non-fence block (`O(tail)` inline scan).
 * `fences`, carried across the frames of one growing `source`, makes the fence scan `O(delta)`.
 */
export function mendStreamingMarkdown(source: string, fences?: FenceScan): MendedMarkdown {
  if (!source) return { source, hasOpenFence: false };

  const finish = (display: string) => mendTableBlockBoundaries(display);
  const { openFence, afterLastClosedFence, indentedCode } = scanFences(source, fences);
  if (openFence) {
    const closer = `${openFence.closePrefix}${openFence.fenceChar.repeat(openFence.fenceLen)}`;
    const needsNewline = !source.endsWith("\n");
    return {
      source: finish(`${source}${needsNewline ? "\n" : ""}${closer}`),
      hasOpenFence: true,
    };
  }

  // Only inspect text after the last closed fenced code block AND after the last blank-line block boundary!
  const postFence = afterLastClosedFence > 0 ? source.slice(afterLastClosedFence) : source;
  let relSplit = 0;
  const re = /\n[ \t]*\n/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(postFence)) !== null) {
    relSplit = m.index + m[0].length;
  }
  const splitAt = afterLastClosedFence + relSplit;
  const tail = splitAt > 0 ? source.slice(splitAt) : source;
  if (!tail || /^[ \t]*\|/.test(tail) || indentedCode) {
    return { source: finish(source), hasOpenFence: false };
  }
  const mendedTail = closeHangingInline(tail);
  const mended = mendedTail === tail ? source : splitAt > 0 ? source.slice(0, splitAt) + mendedTail : mendedTail;
  return {
    source: finish(mended),
    hasOpenFence: false,
  };
}
