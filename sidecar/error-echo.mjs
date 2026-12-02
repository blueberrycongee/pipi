const OUTER_EMPHASIS = /^(\*\*|__|\*)([\s\S]*?)\1$/;
const WARNING_PREFIX = /^⚠\uFE0F?\s*/;
const BRACKET_ERROR_PREFIX = /^\[\s*error\s*\]\s*:?\s*/i;
const ERROR_COLON_PREFIX = /^error\s*:\s*/i;

export function normalizeErrorEchoText(value) {
  let text = String(value ?? "").trim();
  for (let round = 0; round < 12; round++) {
    const before = text;
    const wrapped = OUTER_EMPHASIS.exec(text);
    if (wrapped) text = wrapped[2].trim();
    text = text.replace(WARNING_PREFIX, "").trim();
    text = text.replace(BRACKET_ERROR_PREFIX, "").trim();
    text = text.replace(ERROR_COLON_PREFIX, "").trim();
    if (text === before) break;
  }
  return text.replace(/`/g, "").replace(/\s+/g, " ").trim();
}

export function stripDuplicateErrorEcho(text, errorMessage) {
  if (typeof text !== "string" || !text) return text;
  const wanted = normalizeErrorEchoText(errorMessage);
  if (!wanted) return text;
  if (normalizeErrorEchoText(text) === wanted) return "";

  const trimmedEnd = text.trimEnd();
  if (!trimmedEnd) return text;

  const blankLine = /(?:\r\n|\r|\n)[ \t]*(?:\r\n|\r|\n)/g;
  let paragraph;
  let match;
  while ((match = blankLine.exec(trimmedEnd))) {
    paragraph = { separatorStart: match.index, start: match.index + match[0].length };
  }
  if (paragraph) {
    const candidate = trimmedEnd.slice(paragraph.start);
    if (normalizeErrorEchoText(candidate) === wanted) {
      return trimmedEnd.slice(0, paragraph.separatorStart).trimEnd();
    }
  }

  const lastLine = /(?:\r\n|\r|\n)([^\r\n]*)$/.exec(trimmedEnd);
  if (lastLine && normalizeErrorEchoText(lastLine[1]) === wanted) {
    return trimmedEnd.slice(0, lastLine.index).trimEnd();
  }
  return text;
}

export function dedupeErrorEchoContent(blocks, errorMessage) {
  const list = Array.isArray(blocks) ? blocks : [];
  if (!normalizeErrorEchoText(errorMessage) || list.length === 0) return { content: list, corrections: [] };
  const index = list.length - 1;
  const block = list[index];
  if (block?.type !== "text" || typeof block.text !== "string") return { content: list, corrections: [] };
  const stripped = stripDuplicateErrorEcho(block.text, errorMessage);
  if (stripped === block.text) return { content: list, corrections: [] };
  const content = list.slice();
  if (stripped.trim()) content[index] = { ...block, text: stripped };
  else content.splice(index, 1);
  return { content, corrections: [{ index, text: stripped }] };
}
