// Super Agent preview text cleanup, shared by the app (QuickJS) and both Node
// remote surfaces. It uses no platform API: the daemon, a remote host, and the
// phone all apply byte-for-byte the same noise removal before a preview is
// clipped or rendered.
//
// The output deliberately keeps concise inline Markdown (`**bold**`, `*em*`,
// `` `code` ``, `~~strike~~``): old clients show it as before, while new mobile
// rows render it. Link destinations and block scaffolding are not concise —
// they are stripped here, before the 120-character budget is spent.

const DEFAULT_IMAGE_FALLBACK = "[Image]";
const PREVIEW_SCAN_MAX_CHARS = 32_768;

const isSpace = (c) => c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f" || c === "\v";

const isAlphaNum = (c) => {
  if (!c) return false;
  const code = c.charCodeAt(0);
  if ((code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122)) return true;
  return code > 127 && !isSpace(c);
};

function runLength(text, at) {
  const ch = text[at];
  let end = at + 1;
  while (end < text.length && text[end] === ch) end++;
  return end - at;
}

/** Removes protocol envelopes and their contents, plus orphaned protocol tags left by a truncated stream. */
function stripProtocolNoise(text) {
  let out = text;
  for (let round = 0; round < 8; round++) {
    const next = out.replace(/<(pipi-[A-Za-z0-9_-]+)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ");
    if (next === out) break;
    out = next;
  }
  return out
    .replace(/<\/?(?:no-reply|pipi-noop)\s*\/?>/gi, " ")
    .replace(/<\/?pipi-[A-Za-z0-9_-]+\b[^>]*>/gi, " ");
}

/** Removes complete HTML comments and a truncated final one. */
function stripHtmlComments(text) {
  return text.replace(/<!--[\s\S]*?-->/g, " ").replace(/<!--[\s\S]*$/g, " ");
}

function fenceMarker(line) {
  const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return undefined;
  const marks = match[1];
  // CommonMark: a backtick fence's info string cannot itself contain a backtick.
  if (marks[0] === "`" && match[2].includes("`")) return undefined;
  return { char: marks[0], len: marks.length, rest: match[2] };
}

const RULE_LINE = /^ {0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/;

/** Keeps the words of a block document while discarding scaffolding that is meaningless in a one-line preview. */
function stripBlockNoise(text) {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  let fence;
  for (const line of lines) {
    const marker = fenceMarker(line);
    if (fence) {
      if (marker && marker.char === fence.char && marker.len >= fence.len && marker.rest.trim() === "") fence = undefined;
      else out.push(line);
      continue;
    }
    if (marker) {
      fence = marker;
      continue;
    }
    if (RULE_LINE.test(line)) continue;

    let cleaned = line;
    for (let round = 0; round < 8; round++) {
      const before = cleaned;
      cleaned = cleaned
        .replace(/^ {0,3}>\s?/, "")
        .replace(/^ {0,3}#{1,6}\s+/, "")
        .replace(/^ {0,3}(?:[-+*]|\d{1,9}[.)])\s+/, "")
        .replace(/^\[[ xX]\]\s+/, "");
      if (cleaned === before) break;
    }
    out.push(cleaned);
  }
  return out.join("\n");
}

function bracketCloseTable(text) {
  const close = new Int32Array(text.length).fill(-1);
  const open = [];
  for (let at = 0; at < text.length; at++) {
    const c = text[at];
    if (c === "\\") {
      at++;
      continue;
    }
    if (c === "[") open.push(at);
    else if (c === "]" && open.length) close[open.pop()] = at;
  }
  return close;
}

function closingParen(text, open) {
  let depth = 0;
  let quote;
  for (let at = open + 1; at < text.length; at++) {
    const c = text[at];
    if (c === "\\") {
      at++;
      continue;
    }
    if (quote) {
      if (c === quote) quote = undefined;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }
    if (c === "(") depth++;
    else if (c === ")") {
      if (depth === 0) return at;
      depth--;
    }
  }
  return -1;
}

/** End of a truncated link destination: normally the next whitespace, except inside `<...>`. */
function partialLinkEnd(text, start) {
  let at = start;
  const angle = text[at] === "<";
  if (angle) at++;
  while (at < text.length) {
    const c = text[at];
    if (c === "\\") {
      at += 2;
      continue;
    }
    if (angle) {
      if (c === ">") return at + 1;
      at++;
      continue;
    }
    if (isSpace(c)) break;
    at++;
  }
  return at;
}

/**
 * Expands Markdown links/images to the only part a list preview may show: their label.
 * A destination truncated away by an older host (`[file](file:///…`) is consumed as well,
 * so neither `file://` nor `https://` source can leak into the row.
 */
function expandLinks(text, imageFallback) {
  const out = [];
  const bracketClose = bracketCloseTable(text);
  let at = 0;
  let missingParen = false;
  while (at < text.length) {
    const c = text[at];
    if (c === "\\" && at + 1 < text.length) {
      out.push(text.slice(at, at + 2));
      at += 2;
      continue;
    }

    const image = c === "!" && text[at + 1] === "[";
    const bracket = image ? at + 1 : c === "[" ? at : -1;
    if (bracket >= 0) {
      const close = bracketClose[bracket];
      if (close === -1 && text.indexOf("]", bracket + 1) === -1) {
        out.push(text.slice(at));
        break;
      }
      if (close > bracket && text[close + 1] === "(") {
        const label = text.slice(bracket + 1, close).trim();
        const end = missingParen ? -1 : closingParen(text, close + 1);
        if (end === -1 && !missingParen && text.indexOf(")", close + 2) === -1) missingParen = true;
        const shown = label || (image ? imageFallback : "");
        if (end >= 0) {
          out.push(shown);
          at = end + 1;
          continue;
        }

        const destStart = close + 2;
        const destEnd = partialLinkEnd(text, destStart);
        const partial = text.slice(destStart, destEnd).trimEnd();
        out.push(shown + (/(?:…|\.\.\.)$/.test(partial) ? "…" : ""));
        at = destEnd;
        continue;
      }
    }
    out.push(c);
    at++;
  }
  return out.join("");
}


/** Drops square brackets left unpaired by a hard truncation, keeping their text. */
function stripUnmatchedBrackets(text) {
  const open = [];
  const remove = new Set();
  for (let at = 0; at < text.length; at++) {
    const c = text[at];
    if (c === "\\") {
      at++;
      continue;
    }
    if (c === "[") open.push(at);
    else if (c === "]") {
      if (open.length) open.pop();
      else remove.add(at);
    }
  }
  for (const at of open) {
    remove.add(at);
    if (text[at - 1] === "!") remove.add(at - 1);
  }
  if (!remove.size) return text;
  let out = "";
  for (let at = 0; at < text.length; at++) if (!remove.has(at)) out += text[at];
  return out;
}

/**
 * Block/destination noise removal shared before clipping or rendering.
 * Inline emphasis markers are retained deliberately.
 */
export function previewMarkdownSource(value, options = {}) {
  if (value === undefined || value === null) return "";
  const imageFallback = typeof options.imageFallback === "string" && options.imageFallback ? options.imageFallback : DEFAULT_IMAGE_FALLBACK;
  let text = String(value);
  if (text.length > PREVIEW_SCAN_MAX_CHARS) text = text.slice(0, PREVIEW_SCAN_MAX_CHARS);
  if (!text.trim()) return "";
  text = stripProtocolNoise(text);
  text = stripHtmlComments(text);
  text = stripBlockNoise(text);
  text = expandLinks(text, imageFallback);
  text = stripUnmatchedBrackets(text);
  return text.replace(/\s+/g, " ").trim();
}

function scanBacktickTokens(text, masked) {
  const open = [];
  let at = 0;
  while (at < text.length) {
    if (text[at] === "\\") {
      at += 2;
      continue;
    }
    if (text[at] !== "`") {
      at++;
      continue;
    }
    const len = runLength(text, at);
    const token = { start: at, end: at + len, marker: "`".repeat(len) };
    let match = -1;
    for (let index = open.length - 1; index >= 0; index--) {
      if (open[index].marker === token.marker) {
        match = index;
        break;
      }
    }
    if (match >= 0) {
      const opener = open.splice(match, 1)[0];
      for (let pos = opener.end; pos < token.start; pos++) masked[pos] = true;
    } else {
      open.push(token);
    }
    at = token.end;
  }
  return open;
}

function delimiterEligible(text, token) {
  const c = token.marker[0];
  const prev = token.start > 0 ? text[token.start - 1] : undefined;
  const next = token.end < text.length ? text[token.end] : undefined;
  const terminal = token.end === text.length || /^(?:…|\.\.\.)$/.test(text.slice(token.end));
  if (c === "~") return token.marker.length === 2 || (token.marker.length === 1 && terminal);
  const intraword = isAlphaNum(prev) && isAlphaNum(next) && (c === "_" || (c === "*" && token.marker.length === 1));
  if (intraword) return false;
  const canOpen = next !== undefined && !isSpace(next);
  const canClose = prev !== undefined && !isSpace(prev);
  return canOpen || canClose || terminal;
}

function scanEmphasisTokens(text, masked) {
  const tokens = [];
  const push = (start, len) => {
    const token = { start, end: start + len, marker: text[start].repeat(len) };
    if (delimiterEligible(text, token)) tokens.push(token);
  };
  let at = 0;
  while (at < text.length) {
    const c = text[at];
    if (c === "\\") {
      at += 2;
      continue;
    }
    if (masked[at] || (c !== "*" && c !== "_" && c !== "~")) {
      at++;
      continue;
    }
    const len = runLength(text, at);
    if (c === "~") {
      let offset = 0;
      for (; offset + 2 <= len; offset += 2) push(at + offset, 2);
      if (offset < len) push(at + offset, 1);
    } else {
      let offset = 0;
      while (offset + 2 <= len) {
        push(at + offset, 2);
        offset += 2;
      }
      if (offset < len) push(at + offset, 1);
    }
    at += len;
  }
  return tokens;
}

/**
 * Removes delimiter characters left unpaired after a hard truncation. Paired inline
 * Markdown is untouched; a dangling opener loses only its marker, never its words.
 */
export function stripUnclosedPreviewInlineMarkers(value) {
  const text = String(value ?? "");
  if (!text) return "";
  const masked = new Array(text.length).fill(false);
  const unmatchedBackticks = scanBacktickTokens(text, masked);
  const emphasis = scanEmphasisTokens(text, masked);

  const active = [];
  for (const token of emphasis) {
    let match = -1;
    for (let index = active.length - 1; index >= 0; index--) {
      if (active[index].marker === token.marker) {
        match = index;
        break;
      }
    }
    if (match >= 0) active.splice(match, 1);
    else active.push(token);
  }

  const removals = [...unmatchedBackticks, ...active].sort((a, b) => b.start - a.start);
  let out = text;
  for (const token of removals) out = out.slice(0, token.start) + out.slice(token.end);
  return out;
}

/**
 * Cleans first, then spends the character budget. This order is the whole point:
 * a long `file:///…` destination can no longer consume the preview before its label.
 */
export function clipPreviewMarkdown(value, maxChars = 120, options = {}) {
  const cleaned = previewMarkdownSource(value, options);
  if (!cleaned) return "";
  const max = Number.isSafeInteger(maxChars) && maxChars > 1 ? maxChars : 120;
  if (cleaned.length <= max) return cleaned;
  let cut = cleaned.slice(0, Math.max(1, max - 1)).trimEnd();
  cut = stripUnclosedPreviewInlineMarkers(cut).trimEnd();
  return cut ? `${cut}…` : "…";
}
