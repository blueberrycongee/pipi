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

/** Top-level fenced code block state of a buffer, advanced line by line so a growing stream scans each line once. */
export interface FenceScan {
  openFence: { fenceChar: "`" | "~"; fenceLen: number } | null;
  /** Offset right after the last closed fenced code block (0 if none), so inline tail splitting never slices inside a fence. */
  afterLastClosedFence: number;
  /** Start of the first line not folded in yet: always the start of the unfinished last line. */
  pos: number;
}

export const freshFenceScan = (): FenceScan => ({ openFence: null, afterLastClosedFence: 0, pos: 0 });

/** Folds the line `text[pos..]` (ending at `nl`, or at the end when -1) into `scan`. */
function fenceLine(scan: FenceScan, text: string, pos: number, nl: number) {
  const len = text.length;
  const lineEnd = nl === -1 ? len : nl;
  const rawEnd = lineEnd > pos && text[lineEnd - 1] === "\r" ? lineEnd - 1 : lineEnd;

  let indent = pos;
  while (indent < rawEnd && indent - pos < 3 && text[indent] === " ") indent++;
  const first = text[indent];
  const open = scan.openFence;

  if (!open) {
    if (first === "`" || first === "~") {
      let fEnd = indent + 1;
      while (fEnd < rawEnd && text[fEnd] === first) fEnd++;
      const fenceLen = fEnd - indent;
      if (fenceLen >= 3) {
        // CommonMark: backtick fences cannot contain backticks in their info string
        let valid = true;
        if (first === "`") {
          for (let q = fEnd; q < rawEnd; q++) {
            if (text[q] === "`") {
              valid = false;
              break;
            }
          }
        }
        if (valid) {
          scan.openFence = { fenceChar: first, fenceLen };
        }
      }
    }
  } else if (first === open.fenceChar) {
    let fEnd = indent + 1;
    while (fEnd < rawEnd && text[fEnd] === first) fEnd++;
    const fenceLen = fEnd - indent;
    if (fenceLen >= open.fenceLen) {
      let trailingOnlySpace = true;
      for (let q = fEnd; q < rawEnd; q++) {
        if (text[q] !== " " && text[q] !== "\t") {
          trailingOnlySpace = false;
          break;
        }
      }
      if (trailingOnlySpace) {
        scan.openFence = null;
        scan.afterLastClosedFence = nl === -1 ? len : nl + 1;
      }
    }
  }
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

/** Scans top-level fenced code blocks (` ``` ` or ` ~~~ `) in one linear pass, continuing `carried` when given. */
function scanFences(text: string, carried?: FenceScan): FenceScan {
  const scan = advanceFenceScan(carried ?? freshFenceScan(), text);
  // The unfinished last line counts for this text but may still change: fold it into a copy.
  const final = { ...scan };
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


const isAsciiWord = (c: string | undefined): boolean => {
  if (!c) return false;
  const code = c.charCodeAt(0);
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || c === "_";
};

/** Skips optional blockquote markers (`> `) at line start, returning content offset and quote nesting depth. */
function skipBlockquotePrefix(text: string, pos: number, lineEnd: number): { pos: number; quoteDepth: number } {
  let p = pos;
  let quoteDepth = 0;
  while (p < lineEnd) {
    let s = p;
    while (s < lineEnd && s - p < 3 && text[s] === " ") s++;
    if (text[s] === ">") {
      quoteDepth++;
      p = s + 1;
      if (text[p] === " ") p++;
    } else {
      break;
    }
  }
  return { pos: p, quoteDepth };
}

/** Whether `text[pos..]` (inside a line after optional blockquote prefix) starts a link reference definition `[id]:`. */
function matchRefDefDestEnd(text: string, pos: number, rawEnd: number, len: number): number {
  if (text[pos] !== "[" || text[pos + 1] === "^") return -1;
  let j = pos + 1;
  while (j < rawEnd) {
    const ch = text[j];
    if (ch === "\\") {
      j += 2;
      continue;
    }
    if (ch === "[") return -1;
    if (ch === "]") break;
    j++;
  }
  if (j >= rawEnd || j === pos + 1 || text[j + 1] !== ":") return -1;
  let k = j + 2;
  while (k < rawEnd && (text[k] === " " || text[k] === "\t")) k++;
  // Destination may begin on the next line (at most one newline).
  if (k === rawEnd) {
    let nlEnd = rawEnd;
    if (nlEnd < len && text[nlEnd] === "\r") nlEnd++;
    if (nlEnd >= len || text[nlEnd] !== "\n") return -1;
    k = nlEnd + 1;
    while (k < len && (text[k] === " " || text[k] === "\t")) k++;
    if (k >= len || text[k] === "\n" || text[k] === "\r") return -1;
  }
  if (text[k] === "<") {
    k++;
    while (k < len && text[k] !== "\n" && text[k] !== "\r") {
      if (text[k] === "\\") {
        k += 2;
        continue;
      }
      if (text[k] === ">") return k + 1;
      if (text[k] === "<") return -1;
      k++;
    }
    return -1;
  }
  const destStart = k;
  while (k < len && !isSpace(text[k])) k++;
  return k > destStart ? k : -1;
}

/** Scans a closed inline link/image destination `(...)` starting at `openParen`; returns end index (past `)`) or -1. */
function matchLinkDestEnd(text: string, openParen: number): number {
  const len = text.length;
  let j = openParen + 1;
  let depth = 0;
  while (j < len) {
    const ch = text[j];
    if (ch === "\\") {
      j += 2;
      continue;
    }
    if (ch === "\n") {
      // Blank line terminates any inline construct in CommonMark.
      let k = j + 1;
      while (k < len && (text[k] === " " || text[k] === "\t")) k++;
      if (k < len && (text[k] === "\n" || text[k] === "\r")) return -1;
      j++;
      continue;
    }
    if (ch === "(") {
      depth++;
      j++;
      continue;
    }
    if (ch === ")") {
      if (depth === 0) return j + 1;
      depth--;
      j++;
      continue;
    }
    j++;
  }
  return -1;
}

/** Matches a GFM bare URL autolink (`http://...`, `https://...`, `www....`) starting at `start`, or -1. */
function matchBareUrlEnd(text: string, start: number): number {
  if (start > 0 && isAsciiWord(text[start - 1])) return -1;
  const len = text.length;
  let prefixLen = 0;
  if (text.startsWith("https://", start)) prefixLen = 8;
  else if (text.startsWith("http://", start)) prefixLen = 7;
  else if (text.startsWith("www.", start)) {
    const rest = text.slice(start + 4, Math.min(len, start + 64));
    if (!/^[A-Za-z0-9-]+\.[A-Za-z0-9-]/.test(rest)) return -1;
    prefixLen = 4;
  } else {
    return -1;
  }
  let j = start + prefixLen;
  if (j >= len || isSpace(text[j]) || text.charCodeAt(j) > 127) return -1;
  let parenDepth = 0;
  while (j < len) {
    const code = text.charCodeAt(j);
    const ch = text[j];
    if (code > 127 || isSpace(ch) || ch === "<" || ch === ">" || ch === '"' || ch === "`" || ch === "[" || ch === "]") {
      break;
    }
    if (ch === "(") parenDepth++;
    else if (ch === ")") {
      if (parenDepth === 0) break;
      parenDepth--;
    }
    j++;
  }
  while (j > start + prefixLen && (text[j - 1] === "." || text[j - 1] === "," || text[j - 1] === ";" || text[j - 1] === ":" || text[j - 1] === "!" || text[j - 1] === "?" || text[j - 1] === "'")) {
    j--;
  }
  return j > start + prefixLen ? j : -1;
}

/** Matches `<scheme:url>`, `<email>`, HTML comment, raw HTML block tag (`<pre>`/`<script>`/`<style>`/`<textarea>`), same-line inline `<tag ...>...</tag>`, or standalone HTML tag starting at `start`. */
function matchAngleOrHtmlEnd(text: string, start: number): number {
  const len = text.length;
  if (text.startsWith("<!--", start)) {
    const close = text.indexOf("-->", start + 4);
    if (close !== -1) return close + 3;
    return -1;
  }
  const rest = text.slice(start);
  const auto = /^<(?:[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*|[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+)>/.exec(rest);
  if (auto) return start + auto[0].length;

  const rawTag = /^<(pre|script|style|textarea)(?=[\s>/])[^>]*>/i.exec(rest);
  if (rawTag) {
    const closeRe = new RegExp(`</${rawTag[1]}\\s*>`, "i");
    const m = closeRe.exec(text.slice(start + rawTag[0].length));
    if (m) return start + rawTag[0].length + m.index + m[0].length;
    return len;
  }

  const tag = /^<([A-Za-z][A-Za-z0-9-]*)(?:\s+(?:[^<>"]|"[^"]*"|'[^']*')*)?(\/?)>/.exec(rest);
  if (tag) {
    const tagEnd = start + tag[0].length;
    // Inline HTML element with matching close tag on the same line (e.g. `<span>48~64</span>`, `<kbd>48~64</kbd>`):
    // `TextView.parse` treats its inner text literally without markdown unescaping.
    if (!tag[2]) {
      const nl = text.indexOf("\n", tagEnd);
      const lineLimit = nl === -1 ? len : nl;
      const sameLineTail = text.slice(tagEnd, lineLimit);
      const closeSameLine = new RegExp(`</${tag[1]}\\s*>`, "i").exec(sameLineTail);
      if (closeSameLine) return tagEnd + closeSameLine.index + closeSameLine[0].length;
    }
    return tagEnd;
  }

  const closeTag = /^<\/[A-Za-z][A-Za-z0-9-]*\s*>/.exec(rest);
  if (closeTag) return start + closeTag[0].length;

  return -1;
}

/** Whether `text[pos..rawEnd]` begins with a CommonMark unordered/ordered list marker. */
function startsListMarker(text: string, pos: number, rawEnd: number): boolean {
  const ch = text[pos];
  if (ch === "-" || ch === "*" || ch === "+") {
    const next = text[pos + 1];
    return pos + 1 === rawEnd || next === " " || next === "\t";
  }
  if (isAsciiDigit(ch)) {
    let k = pos + 1;
    while (k < rawEnd && k - pos < 9 && isAsciiDigit(text[k])) k++;
    if (k < rawEnd && (text[k] === "." || text[k] === ")")) {
      const next = text[k + 1];
      return k + 1 === rawEnd || next === " " || next === "\t";
    }
  }
  return false;
}

/**
 * Escapes lone single ASCII `~` characters (not part of `~~` or `~~~+`) to `\~`
 * before `TextView.parse` runs, preventing GFM single-tilde strikethrough from
 * corrupting numeric ranges (`48~64`, `8~9`) and home paths (`~/code`).
 */
export function escapeSingleTildes(source: string, options?: { streaming?: boolean }): string {
  if (!source.includes("~")) return source;

  const streaming = Boolean(options?.streaming);
  const len = source.length;
  const out: string[] = [];
  let copied = 0;
  let fence: { ch: "`" | "~"; len: number; quoteDepth: number } | null = null;
  let bracketDepth = 0;
  let afterBlank = true;
  let inList = false;
  let inIndentedCode = false;
  const unmatchedTicks = new Set<number>();

  const flushTo = (end: number) => {
    if (end > copied) out.push(source.slice(copied, end));
    copied = end;
  };

  let i = 0;
  while (i < len) {
    // Line-start block checks: fenced code blocks, indented code blocks, blank lines, reference link definitions
    if (i === 0 || source[i - 1] === "\n") {
      const nl = source.indexOf("\n", i);
      const lineEnd = nl === -1 ? len : nl;
      const rawEnd = lineEnd > i && source[lineEnd - 1] === "\r" ? lineEnd - 1 : lineEnd;
      const nextLine = nl === -1 ? len : nl + 1;

      const { pos: afterQuote, quoteDepth } = skipBlockquotePrefix(source, i, rawEnd);
      let spaceCount = 0;
      let hasTabIndent = false;
      let indent = afterQuote;
      while (indent < rawEnd && (source[indent] === " " || source[indent] === "\t")) {
        if (source[indent] === "\t") {
          hasTabIndent = true;
          spaceCount += 4;
        } else {
          spaceCount++;
        }
        if (spaceCount >= 4) break;
        indent++;
      }
      const isIndented4 = spaceCount >= 4 || hasTabIndent;
      let contentStart = indent;
      while (contentStart < rawEnd && (source[contentStart] === " " || source[contentStart] === "\t")) contentStart++;

      // Blank line check
      const blank = contentStart === rawEnd;

      if (fence && quoteDepth < fence.quoteDepth) {
        fence = null;
      }

      if (fence) {
        if ((!isIndented4 || inList) && source[contentStart] === fence.ch) {
          let fEnd = contentStart + 1;
          while (fEnd < rawEnd && source[fEnd] === fence.ch) fEnd++;
          if (fEnd - contentStart >= fence.len) {
            let onlySpace = true;
            for (let q = fEnd; q < rawEnd; q++) {
              if (source[q] !== " " && source[q] !== "\t") {
                onlySpace = false;
                break;
              }
            }
            if (onlySpace) fence = null;
          }
        }
        i = nextLine;
        continue;
      }

      if (blank) {
        unmatchedTicks.clear();
        bracketDepth = 0;
        afterBlank = true;
        i = nextLine;
        continue;
      }

      // Check for fenced code blocks (top-level 0-3 spaces, or indented inside a list item)
      const first = source[contentStart];
      const canOpenFence = (!isIndented4 || inList) && (first === "`" || first === "~");
      if (canOpenFence) {
        let fEnd = contentStart + 1;
        while (fEnd < rawEnd && source[fEnd] === first) fEnd++;
        const fLen = fEnd - contentStart;
        if (fLen >= 3 && (first === "~" || !source.slice(fEnd, rawEnd).includes("`"))) {
          fence = { ch: first, len: fLen, quoteDepth };
          afterBlank = false;
          if (!isIndented4) inList = false;
          i = nextLine;
          continue;
        }
      }

      // Indented code block (4+ spaces / tab at line start after blank line, outside lists)
      if (isIndented4 && !inList && (afterBlank || inIndentedCode)) {
        inIndentedCode = true;
        afterBlank = false;
        i = nextLine;
        continue;
      }
      inIndentedCode = false;

      if (!isIndented4) {
        if (startsListMarker(source, indent, rawEnd)) {
          inList = true;
        } else if (afterBlank && spaceCount < 2) {
          inList = false;
        }
      }
      afterBlank = false;

      // Reference link definition `[id]: url` — preserve destination verbatim
      if (!isIndented4) {
        const refDestEnd = matchRefDefDestEnd(source, indent, rawEnd, len);
        if (refDestEnd !== -1) {
          i = refDestEnd;
          continue;
        }
      }
    }

    const c = source[i];

    // Backslash escape or LaTeX `\(…\)` / `\[…\]` math
    if (c === "\\") {
      const next = source[i + 1];
      if (next === "(" || next === "[") {
        // Check word-gluing so `foo\(bar)` or `a/b\[c]` stays plain escaped punctuation.
        const prev = i > 0 ? source[i - 1] : undefined;
        let inPath = false;
        if (prev && !isSpace(prev)) {
          for (let k = i - 1; k >= 0 && !isSpace(source[k]); k--) {
            if (source[k] === "/") {
              inPath = true;
              break;
            }
          }
        }
        if (!(prev && gluedToWord(prev, inPath))) {
          const closerChar = next === "(" ? ")" : "]";
          let j = i + 2;
          let found = -1;
          let hasTex = false;
          let crossedBlank = false;
          while (j < len) {
            if (source[j] === "\\") {
              if (source[j + 1] === closerChar) {
                found = j + 2;
                break;
              }
              hasTex = true;
              j += 2;
              continue;
            }
            if (source[j] === "\n") {
              let k = j + 1;
              while (k < len && (source[k] === " " || source[k] === "\t")) k++;
              if (k < len && (source[k] === "\n" || source[k] === "\r")) {
                crossedBlank = true;
                if (next === "(") break;
              }
            }
            const ch = source[j];
            if (ch === "^" || ch === "_" || ch === "{" || ch === "}" || ch === "=") hasTex = true;
            j++;
          }
          if (found !== -1) {
            i = found;
            continue;
          }
          if (streaming && !crossedBlank && (next === "(" || hasTex)) {
            i = len;
            continue;
          }
        }
      }
      i = i + 1 < len ? i + 2 : len;
      continue;
    }

    // Inline code spans (`` `...` ``, `` ``...`` ``, etc.)
    if (c === "`") {
      const ticks = runLength(source, i);
      if (!unmatchedTicks.has(ticks)) {
        let j = i + ticks;
        let closed = -1;
        while (j < len) {
          if (source[j] === "\n") {
            let k = j + 1;
            while (k < len && (source[k] === " " || source[k] === "\t")) k++;
            if (k >= len || source[k] === "\n" || source[k] === "\r") break;
            // Fenced code block opening on the next line ends the paragraph.
            const { pos: aq } = skipBlockquotePrefix(source, j + 1, len);
            let ind = aq;
            while (ind < len && ind - aq < 3 && source[ind] === " ") ind++;
            if (source[ind] === "`" || source[ind] === "~") {
              const fl = runLength(source, ind);
              if (fl >= 3) break;
            }
            j++;
            continue;
          }
          if (source[j] === "`") {
            const closeRun = runLength(source, j);
            if (closeRun === ticks) {
              closed = j + closeRun;
              break;
            }
            j += closeRun;
            continue;
          }
          j++;
        }
        if (closed !== -1) {
          i = closed;
          continue;
        }
        unmatchedTicks.add(ticks);
      }
      i += ticks;
      continue;
    }

    // TeX math (`$$...$$` and `$...$`)
    if (c === "$") {
      const run = runLength(source, i);
      if (run === 2) {
        let j = i + 2;
        let closed = -1;
        while (j < len) {
          if (source[j] === "\\") {
            j += 2;
            continue;
          }
          if (source[j] === "$" && source[j + 1] === "$") {
            closed = j + 2;
            break;
          }
          j++;
        }
        if (closed !== -1) {
          i = closed;
          continue;
        }
        if (streaming && source[i + 2] !== " " && source[i + 2] !== "\t") {
          i = len;
          continue;
        }
        i += 2;
        continue;
      }
      if (run === 1) {
        const next = source[i + 1];
        // Single uppercase letter like `$X ~ Y$` is math; 2+ uppercase or `$X/foo` is shell variable.
        let shellVar = false;
        if (isShellVariable(source, i + 1)) {
          let k = i + 1;
          while (k < len) {
            const code = source.charCodeAt(k);
            if ((code >= 65 && code <= 90) || (code >= 48 && code <= 57) || source[k] === "_") k++;
            else break;
          }
          shellVar = k - (i + 1) >= 2 || source[k] === "/" || source[k] === ":";
        }
        if (next !== undefined && !isSpace(next) && !isAsciiDigit(next) && !shellVar) {
          let j = i + 1;
          let closed = -1;
          while (j < len && source[j] !== "\n" && source[j] !== "\r") {
            if (source[j] === "\\") {
              j += 2;
              continue;
            }
            if (source[j] === "$") {
              const cRun = runLength(source, j);
              if (cRun === 1 && !isSpace(source[j - 1])) {
                closed = j + 1;
                break;
              }
              j += cRun;
              continue;
            }
            j++;
          }
          if (closed !== -1) {
            i = closed;
            continue;
          }
          if (streaming && j === len) {
            i = len;
            continue;
          }
        }
      }
      i += run;
      continue;
    }

    // Angle-bracket autolinks & HTML tags / comments / raw blocks
    if (c === "<") {
      const end = matchAngleOrHtmlEnd(source, i);
      if (end !== -1) {
        i = end;
        continue;
      }
      i++;
      continue;
    }

    // Links `[label](dest)` — preserve `dest` verbatim while still scanning `[label]`
    if (c === "[") {
      bracketDepth++;
      i++;
      continue;
    }
    if (c === "]") {
      if (bracketDepth > 0) {
        bracketDepth--;
        if (source[i + 1] === "(") {
          const destEnd = matchLinkDestEnd(source, i + 1);
          if (destEnd !== -1) {
            i = destEnd;
            continue;
          }
        }
      }
      i++;
      continue;
    }

    // Bare URL autolinks (`https://...`, `http://...`, `www....`)
    if (c === "h" || c === "w") {
      const urlEnd = matchBareUrlEnd(source, i);
      if (urlEnd !== -1) {
        i = urlEnd;
        continue;
      }
      i++;
      continue;
    }

    // Lone single `~` (not `~~` or `~~~+`) -> `\~`
    if (c === "~") {
      const run = runLength(source, i);
      if (run === 1) {
        flushTo(i);
        out.push("\\~");
        copied = i + 1;
      }
      i += run;
      continue;
    }

    i++;
  }

  if (out.length === 0) return source;
  flushTo(len);
  return out.join("");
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

function startsListLine(line: string): boolean {
  return /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]+\S)/.test(line);
}

function startsQuoteLine(line: string): boolean {
  return /^ {0,3}>/.test(line);
}

function tableBoundaryFenceMarker(line: string): { ch: "`" | "~"; len: number; info: string } | null {
  let indent = 0;
  while (indent < line.length && indent < 3 && line[indent] === " ") indent++;
  const ch = line[indent];
  if (ch !== "`" && ch !== "~") return null;
  let end = indent;
  while (end < line.length && line[end] === ch) end++;
  const len = end - indent;
  if (len < 3) return null;
  return { ch, len, info: line.slice(end) };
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
 * insert the blank line Markdown needs to end that lazy continuation. Fenced
 * code, indented code (4+ spaces are never candidates), inline-code lines, and
 * already-recognized table rows are left byte-for-byte alone.
 */
export function mendTableBlockBoundaries(source: string): string {
  if (!source.includes("|") || !source.includes("\n")) return source;
  // Cheap native prefilters: only a list/quote lazy continuation is ever
  // rewritten, and every rewrite requires a delimiter-shaped line. Without
  // both, the line scanner below cannot change anything.
  if (!/^ {0,3}(?:[-+*][ \t]|\d{1,9}[.)][ \t]|>)/m.test(source)) return source;
  if (!/(?:^|\n)[ \t]{0,3}\|?[ \t]*:?-+:?[ \t]*(?:\||\r?\n|$)/.test(source)) return source;

  const lines = source.split(/(?<=\n)/);
  const raws = lines.map((line) => line.replace(/\r?\n$/, ""));
  const out: string[] = [];
  let fence: { ch: "`" | "~"; len: number } | null = null;
  let inListParagraph = false;
  let inQuoteParagraph = false;
  let inTable = false;
  const openTicks: number[] = [];
  let changed = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const raw = raws[i];
    const blank = /^[ \t]*$/.test(raw) || /^ {0,3}>[ \t]*$/.test(raw);
    const marker = tableBoundaryFenceMarker(raw);

    if (fence) {
      out.push(line);
      if (marker && marker.ch === fence.ch && marker.len >= fence.len && /^[ \t]*$/.test(marker.info)) fence = null;
      continue;
    }
    if (marker && (marker.ch !== "`" || !marker.info.includes("`"))) {
      fence = { ch: marker.ch, len: marker.len };
      out.push(line);
      inListParagraph = false;
      inQuoteParagraph = false;
      inTable = false;
      openTicks.length = 0;
      continue;
    }

    if (blank) {
      out.push(line);
      inListParagraph = false;
      inQuoteParagraph = false;
      inTable = false;
      openTicks.length = 0;
      continue;
    }

    const candidate = tableHeaderCandidate(raw);
    const delimiter = candidate && i + 1 < raws.length ? tableDelimiterMatches(raws[i + 1], candidate.columns) : false;
    const lazyContainer = inListParagraph || inQuoteParagraph;
    const insertBoundary = Boolean(candidate && delimiter && lazyContainer && !inTable && openTicks.length === 0);
    if (insertBoundary) {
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
      inQuoteParagraph = true;
      inListParagraph = false;
    } else if (startsListLine(raw)) {
      inListParagraph = true;
      inQuoteParagraph = false;
      openTicks.length = 0;
    } else if (/^ {0,3}#{1,6}(?:[ \t]+|$)/.test(raw)) {
      inListParagraph = false;
      inQuoteParagraph = false;
      openTicks.length = 0;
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

  const finish = (display: string) => escapeSingleTildes(mendTableBlockBoundaries(display), { streaming: true });
  const { openFence, afterLastClosedFence } = scanFences(source, fences);
  if (openFence) {
    const closer = openFence.fenceChar.repeat(openFence.fenceLen);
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
  if (!tail || /^[ \t]*\|/.test(tail)) {
    return { source: finish(source), hasOpenFence: false };
  }
  const mendedTail = closeHangingInline(tail);
  const mended = mendedTail === tail ? source : splitAt > 0 ? source.slice(0, splitAt) + mendedTail : mendedTail;
  return {
    source: finish(mended),
    hasOpenFence: false,
  };
}
