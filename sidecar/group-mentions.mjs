/**
 * Shared longest-prefix `@mention` matcher for group chats.
 *
 * Lives in `sidecar/` as zero-dependency pure ESM so the daemon (`pipi-daemon.mjs`)
 * and the UI (`lib/group-mentions.ts` -> `views/GroupChat.tsx`) execute the exact
 * same matching, exclusion, disambiguation, and highlight rules.
 */

const ASCII_WORD_RE = /^[A-Za-z0-9_]$/;
const LATIN_WORD_RE = /^[A-Za-z0-9_\u00C0-\u024F]$/;

/**
 * Valid characters immediately preceding `@`: whitespace, CJK characters,
 * or safe punctuation/brackets. Explicitly rejects email local-part characters
 * (`[A-Za-z0-9._%+-]`), URL/path delimiters (`/`, `\`), backticks (`` ` ``),
 * `@`, and Latin word letters so emails (`foo@Pip.com`, `foo+@Pip.com`,
 * `café@Pip.com`), URLs, and code tokens never trigger mentions.
 */
const VALID_PRE_BOUNDARY_RE =
  /^[\s\u2000-\u206F\u3000-\u303F\u3040-\u309F\u30A0-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF01-\uFF0F\uFF1A-\uFF20\uFF3B-\uFF40\uFF5B-\uFF65!"#$&'()*,:;<=>?[\]^~|{}]$/;

const BARE_URL_START_RE = /^https?:\/\//i;
const URL_STOP_RE = /[\s<>`"'[\]{}\u3000-\u303F\uFF00-\uFFEF]/;
const URL_TRAILING_PUNCT_RE = /[.,;:!?'"~]$/;

function isAsciiWordChar(ch) {
  return Boolean(ch) && ASCII_WORD_RE.test(ch);
}

function isLatinWordChar(ch) {
  return Boolean(ch) && LATIN_WORD_RE.test(ch);
}

/** Collapses horizontal whitespace (`[ \t]+`) inside a trimmed string (never crosses newlines). */
function normalizeHorizontalSpace(value) {
  return String(value ?? "").trim().replace(/[ \t]+/g, " ");
}

/** Canonical comparison key: collapsed horizontal whitespace + Unicode lowercase. */
function canonicalMentionKey(value) {
  return normalizeHorizontalSpace(value).toLowerCase();
}

/** Whether `@` at `index` in `text` is allowed to start a group mention. */
export function isValidGroupMentionPreBoundary(text, index) {
  if (index <= 0) return true;
  const prev = text[index - 1];
  if (!prev || isLatinWordChar(prev)) return false;
  return VALID_PRE_BOUNDARY_RE.test(prev);
}

/**
 * Whether a candidate ending with `lastChar` may terminate before `nextChar`:
 * - Names ending in a Latin/ASCII word character (`[A-Za-z0-9_\u00C0-\u024F]`)
 *   cannot be followed immediately by another Latin/ASCII word character
 *   (`@Pipelines` / `@élodies` never match, while `@Pip你好`, `@Pip，看下`,
 *   `@Pip:`, `@Pip `, `@élodie你好`, and end-of-string all match).
 * - Names ending in a CJK / non-Latin character (`生理算法科学家`, `nsh 架构师`)
 *   match directly regardless of following prose or punctuation.
 */
function isValidEndBoundary(lastChar, nextChar) {
  if (!nextChar) return true;
  if (isLatinWordChar(lastChar)) return !isLatinWordChar(nextChar);
  return true;
}

/**
 * Scans `text` for Markdown/URL intervals where `@mention` must be ignored,
 * preserving exact original UTF-16 `[start, end)` offsets:
 * - fenced code blocks (``` / ~~~)
 * - inline code spans (`...`)
 * - Markdown links `[label](destination)`
 * - bare URLs (`https?://...`)
 */
export function findExcludedGroupMentionRanges(text) {
  if (typeof text !== "string" || !text) return [];
  const ranges = [];
  const len = text.length;
  let i = 0;

  const findInlineCodeEnd = (openStart) => {
    let ticks = 0;
    while (openStart + ticks < len && text[openStart + ticks] === "`") ticks++;
    let scan = openStart + ticks;
    while (scan < len) {
      if (text[scan] === "`") {
        let run = 0;
        while (scan + run < len && text[scan + run] === "`") run++;
        if (run === ticks) return scan + run;
        scan += run;
      } else {
        scan += 1;
      }
    }
    return -1;
  };

  const findMarkdownLinkEnd = (openBracket) => {
    let depth = 1;
    let scan = openBracket + 1;
    let foundCloseBracket = -1;
    while (scan < len) {
      const ch = text[scan];
      if (ch === "\\" && scan + 1 < len) {
        scan += 2;
        continue;
      }
      if (ch === "`") {
        const codeEnd = findInlineCodeEnd(scan);
        if (codeEnd > 0) {
          scan = codeEnd;
          continue;
        }
      }
      if (ch === "\n" && text[scan + 1] === "\n") return -1;
      if (ch === "[") depth += 1;
      else if (ch === "]") {
        depth -= 1;
        if (depth === 0) {
          foundCloseBracket = scan;
          break;
        }
      }
      scan += 1;
    }
    if (foundCloseBracket < 0 || text[foundCloseBracket + 1] !== "(") return -1;
    let paren = foundCloseBracket + 2;
    let parenDepth = 1;
    let inAngle = false;
    while (paren < len) {
      const ch = text[paren];
      if (ch === "\\" && paren + 1 < len) {
        paren += 2;
        continue;
      }
      if (ch === "\n" && text[paren + 1] === "\n") return -1;
      if (ch === "<" && !inAngle) {
        inAngle = true;
        paren += 1;
        continue;
      }
      if (ch === ">" && inAngle) {
        inAngle = false;
        paren += 1;
        continue;
      }
      if (!inAngle) {
        if (ch === "(") parenDepth += 1;
        else if (ch === ")") {
          parenDepth -= 1;
          if (parenDepth === 0) return paren + 1;
        }
      }
      paren += 1;
    }
    return -1;
  };

  while (i < len) {
    // 1. Fenced code block at start of line (0-3 leading spaces + >=3 ` or ~).
    if (i === 0 || text[i - 1] === "\n") {
      let lead = i;
      while (lead < len && lead - i < 3 && text[lead] === " ") lead++;
      const ch = text[lead];
      if (ch === "`" || ch === "~") {
        let count = 0;
        while (lead + count < len && text[lead + count] === ch) count++;
        if (count >= 3) {
          const nl = text.indexOf("\n", lead + count);
          const info = nl < 0 ? text.slice(lead + count) : text.slice(lead + count, nl);
          if (ch === "~" || !info.includes("`")) {
            let closeEnd = len;
            if (nl >= 0) {
              let lineStart = nl + 1;
              while (lineStart < len) {
                const lineNl = text.indexOf("\n", lineStart);
                const lineEnd = lineNl < 0 ? len : lineNl;
                let s = lineStart;
                while (s < lineEnd && s - lineStart < 3 && text[s] === " ") s++;
                let closeCount = 0;
                while (s + closeCount < lineEnd && text[s + closeCount] === ch) closeCount++;
                if (closeCount >= count) {
                  const rest = text.slice(s + closeCount, lineEnd);
                  if (/^[ \t]*\r?$/.test(rest)) {
                    closeEnd = lineNl < 0 ? len : lineNl + 1;
                    break;
                  }
                }
                if (lineNl < 0) break;
                lineStart = lineNl + 1;
              }
            }
            ranges.push({ start: i, end: closeEnd });
            i = closeEnd;
            continue;
          }
        }
      }
    }

    // 2. Inline code span (`...`).
    if (text[i] === "`") {
      const codeEnd = findInlineCodeEnd(i);
      if (codeEnd > 0) {
        ranges.push({ start: i, end: codeEnd });
        i = codeEnd;
        continue;
      }
      while (i < len && text[i] === "`") i++;
      continue;
    }

    // 3. Markdown link `[label](destination)`.
    if (text[i] === "[") {
      const linkEnd = findMarkdownLinkEnd(i);
      if (linkEnd > 0) {
        ranges.push({ start: i, end: linkEnd });
        i = linkEnd;
        continue;
      }
    }

    // 4. Bare URL (`https?://...`).
    if ((text[i] === "h" || text[i] === "H") && (i === 0 || !isAsciiWordChar(text[i - 1])) && BARE_URL_START_RE.test(text.slice(i, i + 8))) {
      let end = i;
      let parens = 0;
      while (end < len) {
        const ch = text[end];
        if (URL_STOP_RE.test(ch)) break;
        if (ch === "(") parens += 1;
        else if (ch === ")") {
          if (parens === 0) break;
          parens -= 1;
        }
        end += 1;
      }
      while (end > i && URL_TRAILING_PUNCT_RE.test(text[end - 1])) end -= 1;
      if (end > i + 7) {
        ranges.push({ start: i, end });
        i = end;
        continue;
      }
    }

    i += 1;
  }

  return ranges;
}

function indexGroupMembers(members) {
  const uniqueMembers = [];
  const idOwners = new Map();
  const titleOwners = new Map();
  if (!Array.isArray(members)) return { uniqueMembers, idOwners, titleOwners };
  const seenIds = new Set();
  for (const raw of members) {
    if (!raw || typeof raw !== "object") continue;
    const personaId = typeof raw.personaId === "string" ? raw.personaId.trim() : "";
    if (!personaId || seenIds.has(personaId)) continue;
    seenIds.add(personaId);
    const title = typeof raw.title === "string" ? raw.title.trim() : "";
    const entry = { personaId, title };
    uniqueMembers.push(entry);
    const normId = canonicalMentionKey(personaId);
    if (normId && !idOwners.has(normId)) idOwners.set(normId, personaId);
    const normTitle = canonicalMentionKey(title);
    if (normTitle) {
      let owners = titleOwners.get(normTitle);
      if (!owners) {
        owners = [];
        titleOwners.set(normTitle, owners);
      }
      owners.push(personaId);
    }
  }
  return { uniqueMembers, idOwners, titleOwners };
}

/**
 * Returns whether a member's `title` is ambiguous within `members`:
 * empty, shared by another member (after horizontal-space + Unicode lowercase
 * normalization), or colliding with another member's `personaId`.
 */
export function isAmbiguousGroupMemberTitle(member, members) {
  if (!member || typeof member !== "object") return true;
  const personaId = typeof member.personaId === "string" ? member.personaId.trim() : "";
  const normTitle = canonicalMentionKey(member.title);
  if (!normTitle) return true;
  const { idOwners, titleOwners } = indexGroupMembers(members);
  const owners = titleOwners.get(normTitle);
  if (owners && owners.length > 1) return true;
  const idOwner = idOwners.get(normTitle);
  if (idOwner && idOwner !== personaId) return true;
  return false;
}

/**
 * Returns the unambiguous mention token to insert into the composer (or a handoff
 * prefix) for `member`: `member.title` when unique, or `member.personaId` when
 * the member's title collides with another member's title or `personaId`.
 */
export function groupMentionInsertToken(member, members) {
  if (!member || typeof member !== "object") return "";
  const personaId = typeof member.personaId === "string" ? member.personaId.trim() : "";
  const title = typeof member.title === "string" ? member.title.trim() : "";
  if (!title) return personaId;
  return isAmbiguousGroupMemberTitle(member, members) ? personaId : title;
}

/** Splits a candidate string on horizontal whitespace into lowercase code-point token arrays. */
function compileTokenGroups(rawName) {
  const normalized = normalizeHorizontalSpace(rawName);
  if (!normalized) return null;
  const words = normalized.split(" ");
  const tokenGroups = words.map((word) => Array.from(word).map((ch) => ch.toLowerCase()));
  const lastWord = Array.from(words[words.length - 1]);
  return {
    canonical: normalized.toLowerCase(),
    tokenGroups,
    lastChar: lastWord[lastWord.length - 1] ?? "",
  };
}

/** Matches one word token code-point by code-point using Unicode case folding, returning exact UTF-16 end offset. */
function matchTokenAt(text, pos, tokenCodePoints) {
  let cursor = pos;
  for (let k = 0; k < tokenCodePoints.length; k++) {
    if (cursor >= text.length) return -1;
    const cp = text.codePointAt(cursor);
    if (cp === undefined) return -1;
    const ch = String.fromCodePoint(cp);
    if (ch.toLowerCase() !== tokenCodePoints[k]) return -1;
    cursor += cp > 0xffff ? 2 : 1;
  }
  return cursor;
}

/** Matches multi-word tokens allowing equivalent horizontal whitespace (`[ \t]+`, never `\n`/`\r`). */
function matchTokenGroupsAt(text, start, tokenGroups) {
  let cursor = start;
  for (let t = 0; t < tokenGroups.length; t++) {
    if (t > 0) {
      const wsStart = cursor;
      while (cursor < text.length && (text[cursor] === " " || text[cursor] === "\t")) {
        cursor += 1;
      }
      if (cursor === wsStart) return -1;
    }
    cursor = matchTokenAt(text, cursor, tokenGroups[t]);
    if (cursor < 0) return -1;
  }
  return cursor;
}

/**
 * Builds length-descending candidates covering every member's `personaId` and `title`,
 * plus optional `fallbackNames` (for highlighting historical removed members).
 *
 * Priority on identical canonical keys:
 * 0: unique member `personaId` (always beats another member's colliding `title`)
 * 1: unambiguous member `title`
 * 2: duplicate member `title` (deterministic first-member order shared by UI and daemon)
 * 3: historical `fallbackNames`
 */
function buildCandidates(members, fallbackNames) {
  const { uniqueMembers, idOwners, titleOwners } = indexGroupMembers(members);
  const seen = new Set();
  const candidates = [];
  const push = (rawName, personaId, priority) => {
    if (typeof rawName !== "string") return;
    const compiled = compileTokenGroups(rawName);
    if (!compiled) return;
    const key = `${compiled.canonical}\0${priority}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({
      canonical: compiled.canonical,
      length: compiled.canonical.length,
      tokenCount: compiled.tokenGroups.length,
      tokenGroups: compiled.tokenGroups,
      lastChar: compiled.lastChar,
      personaId,
      priority,
    });
  };
  for (const member of uniqueMembers) {
    push(member.personaId, member.personaId, 0);
    const normTitle = canonicalMentionKey(member.title);
    if (!normTitle) continue;
    const idOwner = idOwners.get(normTitle);
    if (idOwner && idOwner !== member.personaId) {
      // Another member owns this exact string as a personaId; never shadow that personaId.
      continue;
    }
    const isDuplicate = (titleOwners.get(normTitle)?.length ?? 0) > 1;
    push(member.title, member.personaId, isDuplicate ? 2 : 1);
  }
  if (Array.isArray(fallbackNames)) {
    for (const name of fallbackNames) {
      if (typeof name === "string") push(name, undefined, 3);
    }
  }
  candidates.sort((a, b) => b.length - a.length || b.tokenCount - a.tokenCount || a.priority - b.priority);
  return candidates;
}

/**
 * Finds all non-overlapping `@mention` matches in `text` left-to-right using
 * longest-prefix matching against `members` (and optional `fallbackNames`),
 * skipping fenced code blocks, inline code spans, Markdown links, and bare URLs.
 */
export function findGroupMentions(text, members, fallbackNames) {
  if (typeof text !== "string" || !text.includes("@")) return [];
  const candidates = buildCandidates(members, fallbackNames);
  if (candidates.length === 0) return [];
  const excluded = findExcludedGroupMentionRanges(text);
  let exIdx = 0;
  const matches = [];
  let lastMatchEnd = -1;
  let i = 0;
  while (i < text.length) {
    const at = text.indexOf("@", i);
    if (at < 0) break;
    while (exIdx < excluded.length && excluded[exIdx].end <= at) exIdx += 1;
    if (exIdx < excluded.length && at >= excluded[exIdx].start && at < excluded[exIdx].end) {
      i = excluded[exIdx].end;
      continue;
    }
    const excludedLimit = exIdx < excluded.length ? excluded[exIdx].start : text.length;
    if (at !== lastMatchEnd && !isValidGroupMentionPreBoundary(text, at)) {
      i = at + 1;
      continue;
    }
    const nameStart = at + 1;
    let matched;
    for (const candidate of candidates) {
      const end = matchTokenGroupsAt(text, nameStart, candidate.tokenGroups);
      if (end < 0 || end > excludedLimit) continue;
      const nextChar = end < text.length ? String.fromCodePoint(text.codePointAt(end)) : "";
      if (!isValidEndBoundary(candidate.lastChar, nextChar)) continue;
      matched = {
        start: at,
        end,
        text: text.slice(at, end),
        ...(candidate.personaId !== undefined ? { personaId: candidate.personaId } : {}),
      };
      break;
    }
    if (matched) {
      matches.push(matched);
      lastMatchEnd = matched.end;
      i = matched.end;
    } else {
      i = at + 1;
    }
  }
  return matches;
}

/**
 * Parses unique mentioned `personaId`s in strict order of first appearance.
 */
export function parseGroupMentions(text, members) {
  const seen = new Set();
  const out = [];
  for (const match of findGroupMentions(text, members)) {
    if (!match.personaId || seen.has(match.personaId)) continue;
    seen.add(match.personaId);
    out.push(match.personaId);
  }
  return out;
}

/**
 * Resolves explicit caller-supplied `mentions` (when `body` contains no `@mention`):
 * accepts only exact member `personaId`, explicit `pip`/`default` alias (when
 * `"default"` is a member), or an **unambiguous** normalized member `title`
 * (collapsed horizontal whitespace + Unicode lowercase). Never guesses slugs by
 * stripping non-ASCII characters.
 */
export function resolveExplicitGroupMentions(rawMentions, members, defaultPersonaId = "default") {
  if (!Array.isArray(rawMentions) || rawMentions.length === 0) return [];
  const { uniqueMembers, idOwners, titleOwners } = indexGroupMembers(members);
  if (uniqueMembers.length === 0) return [];
  const memberIds = new Set(uniqueMembers.map((member) => member.personaId));
  const resolved = [];
  const seen = new Set();
  for (const raw of rawMentions) {
    if (typeof raw !== "string") continue;
    const key = canonicalMentionKey(raw);
    if (!key) continue;
    let hit = idOwners.get(key);
    if (!hit && (key === "pip" || key === "default") && memberIds.has(defaultPersonaId)) {
      hit = defaultPersonaId;
    }
    if (!hit) {
      const owners = titleOwners.get(key);
      if (owners && owners.length === 1) {
        hit = owners[0];
      }
    }
    if (hit && !seen.has(hit)) {
      seen.add(hit);
      resolved.push(hit);
    }
  }
  return resolved;
}

/**
 * Splits `text` into plain/mention segments whose highlighted ranges match
 * `findGroupMentions` 1:1.
 */
export function splitGroupMentionSegments(text, members, fallbackNames) {
  if (typeof text !== "string") return [{ text: "", mention: false }];
  const matches = findGroupMentions(text, members, fallbackNames);
  if (matches.length === 0) return [{ text, mention: false }];
  const segments = [];
  let cursor = 0;
  for (const match of matches) {
    if (match.start > cursor) {
      segments.push({ text: text.slice(cursor, match.start), mention: false });
    }
    segments.push({
      text: match.text,
      mention: true,
      ...(match.personaId !== undefined ? { personaId: match.personaId } : {}),
    });
    cursor = match.end;
  }
  if (cursor < text.length) {
    segments.push({ text: text.slice(cursor), mention: false });
  }
  return segments;
}

/**
 * Bolds a leading `@Member` mention in an incoming assistant bubble using the
 * exact same longest-prefix matcher, so multi-word and CJK names highlight cleanly.
 */
export function formatLeadingGroupMention(text, members, fallbackNames) {
  if (typeof text !== "string" || !text.startsWith("@")) return text;
  const matches = findGroupMentions(text, members, fallbackNames);
  const first = matches[0];
  if (!first || first.start !== 0) return text;
  return `**${text.slice(0, first.end)}**${text.slice(first.end)}`;
}

/**
 * Reads an active `@query` trigger for composer autocomplete at `caret` (default: end).
 * Allows horizontal spaces/tabs inside the query so multi-word member names stay
 * matchable, while returning `null` inside fenced code blocks, inline code spans,
 * Markdown links, bare URLs, or invalid `@` pre-boundaries.
 */
export function readActiveGroupMention(text, caret = typeof text === "string" ? text.length : 0) {
  if (typeof text !== "string" || !text) return null;
  const end = Math.max(0, Math.min(caret, text.length));
  const before = text.slice(0, end);
  const lineStart = Math.max(before.lastIndexOf("\n"), before.lastIndexOf("\r")) + 1;
  const at = before.lastIndexOf("@");
  if (at < lineStart) return null;
  if (!isValidGroupMentionPreBoundary(before, at)) return null;
  const excluded = findExcludedGroupMentionRanges(text);
  for (const range of excluded) {
    if ((at >= range.start && at < range.end) || (end > range.start && end <= range.end)) {
      return null;
    }
  }
  const query = before.slice(at + 1);
  if (query.length > 64) return null;
  return { start: at, end, query };
}

/**
 * Filters and ranks group members for `@` autocomplete using equivalent horizontal
 * whitespace (`[ \t]+`) and Unicode lowercase matching:
 * exact match -> prefix match -> substring match, preserving roster order on ties.
 */
export function filterGroupMentionCandidates(members, query, limit = 6) {
  if (!Array.isArray(members) || members.length === 0) return [];
  const rawQuery = String(query ?? "").replace(/[ \t]+/g, " ").toLowerCase();
  if (!rawQuery) return members.slice(0, limit);
  const ranked = [];
  for (let index = 0; index < members.length; index++) {
    const member = members[index];
    if (!member) continue;
    const title = normalizeHorizontalSpace(member.title).toLowerCase();
    const id = normalizeHorizontalSpace(member.personaId).toLowerCase();
    let rank = -1;
    if (title === rawQuery || id === rawQuery) rank = 0;
    else if (title.startsWith(rawQuery) || id.startsWith(rawQuery)) rank = 1;
    else if (title.includes(rawQuery) || id.includes(rawQuery)) rank = 2;
    if (rank >= 0) ranked.push({ member, rank, index });
  }
  ranked.sort((a, b) => a.rank - b.rank || a.index - b.index);
  return ranked.slice(0, limit).map((entry) => entry.member);
}

/**
 * Replaces the active `@query` span with `@${token} ` cleanly (avoiding double spaces
 * when inserting mid-message) and returns the updated text, caret offset, and dismissal key.
 * When `members` is passed, ambiguous titles automatically insert `@${member.personaId} `.
 */
export function applyGroupMention(text, trigger, target, members) {
  const token =
    typeof target === "string"
      ? target.trim()
      : groupMentionInsertToken(target, members);
  if (!trigger) {
    const inserted = `@${token} `;
    const next = `${text}${inserted}`;
    return { text: next, caret: next.length, dismissedKey: undefined };
  }
  const before = text.slice(0, trigger.start);
  const after = text.slice(trigger.end);
  const needsTrailingSpace = !after.startsWith(" ");
  const inserted = needsTrailingSpace ? `@${token} ` : `@${token}`;
  const next = `${before}${inserted}${after}`;
  const caret = before.length + 1 + token.length + 1;
  return {
    text: next,
    caret,
    dismissedKey: `${trigger.start}:${token} `,
  };
}
