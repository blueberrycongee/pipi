export const DEFAULT_TAIL_TURNS = 12;

const BACKDATE_THRESHOLD_MS = 60_000;

export function assistantTextKeys(message) {
  if (message?.role !== "assistant" || !Array.isArray(message.content)) return [];
  const blocks = message.content.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text);
  return [...new Set([...blocks, blocks.join("\n")].map((text) => text.trim()).filter(Boolean))];
}

function reconcileShape(message) {
  const usage = message?.usage;
  if (message?.role !== "assistant" || message.turnStart !== true || message.stopReason !== "stop" ||
      usage?.input !== 0 || usage.output !== 0 || usage.totalTokens !== 0 || !Number.isFinite(message.timestamp)) return false;
  const blocks = message.content;
  return Array.isArray(blocks) && blocks.at(-1)?.type === "text" &&
    (blocks.length === 1 || (blocks.length === 2 && blocks[0].type === "thinking"));
}

export function corruptedReconcileIndexes(messages) {
  const indexes = new Set();
  let latest = -Infinity;
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (reconcileShape(message) && message.timestamp < latest - BACKDATE_THRESHOLD_MS) indexes.add(i);
    if (Number.isFinite(message?.timestamp)) latest = Math.max(latest, message.timestamp);
  }
  return indexes;
}

function callIds(message) {
  return new Set(Array.isArray(message?.content) ? message.content.filter((b) => b?.type === "toolCall").map((b) => b.id) : []);
}

export function isCanonicalTurnBoundary(messages, index, corruptedIndexes) {
  const message = messages[index];
  if (message?.role === "user") return true;
  if (message?.role !== "assistant" || message.turnStart !== true) return false;
  if (corruptedIndexes) {
    if (corruptedIndexes.has(index)) return false;
  } else if (reconcileShape(message)) {
    for (let i = index - 1; i >= 0; i--) {
      if (messages[i]?.timestamp > message.timestamp + BACKDATE_THRESHOLD_MS) return false;
    }
  }
  if (messages[index + 1]?.role === "toolResult") {
    const ids = callIds(message);
    for (let i = index + 1; messages[i]?.role === "toolResult"; i++) {
      if (!ids.has(messages[i].toolCallId)) return false;
    }
  }
  return true;
}

function insertionIndexAvoidingToolSplit(messages, timestamp) {
  let at = messages.length;
  while (at > 0 && !(messages[at - 1].timestamp <= timestamp)) at--;
  if (messages[at]?.role !== "toolResult") return at;
  let owner = at - 1;
  while (messages[owner]?.role === "toolResult") owner--;
  if (messages[owner]?.role !== "assistant") return at;
  const ids = callIds(messages[owner]);
  while (messages[at]?.role === "toolResult" && ids.has(messages[at].toolCallId)) at++;
  return at;
}

function assistantThoughtTextKeys(message) {
  if (message?.role !== "assistant" || !Array.isArray(message.content)) return [];
  const keys = [];
  for (let i = 0; i + 1 < message.content.length; i++) {
    const thought = message.content[i];
    const text = message.content[i + 1];
    if (thought?.type !== "thinking" || typeof thought.thinking !== "string" || !thought.thinking.trim()) continue;
    if (text?.type !== "text" || typeof text.text !== "string" || !text.text.trim()) continue;
    keys.push(JSON.stringify([thought.thinking, text.text.trim()]));
  }
  return [...new Set(keys)];
}

export function analyzeCorruptedReconcileRuns(messages) {
  const indexes = corruptedReconcileIndexes(messages);
  if (!indexes.size) return { corrupted: false, messages, removedDuplicates: 0, repositioned: 0 };

  const healed = [];
  const moves = [];
  const knownTexts = new Set();
  const knownWithThought = new Set();
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    const texts = assistantTextKeys(message);
    const pairs = assistantThoughtTextKeys(message);
    if (indexes.has(i)) {
      const duplicate = texts.length > 0 && (pairs.length > 0
        ? pairs.every((pair) => knownWithThought.has(pair))
        : texts.every((text) => knownTexts.has(text)));
      if (duplicate) continue;
      moves.push(message);
    } else {
      healed.push(message);
    }
    for (const text of texts) knownTexts.add(text);
    for (const pair of pairs) knownWithThought.add(pair);
  }
  for (const message of moves.sort((a, b) => a.timestamp - b.timestamp)) {
    const at = insertionIndexAvoidingToolSplit(healed, message.timestamp);
    const copy = { ...message };
    healed.splice(at, 0, copy);
    if (healed[at - 1]?.role === "user" || !isCanonicalTurnBoundary(healed, at)) delete copy.turnStart;
  }
  return { corrupted: true, messages: healed, removedDuplicates: indexes.size - moves.length, repositioned: moves.length };
}

export function sanitizeCorruptedReconcileRuns(messages) {
  return analyzeCorruptedReconcileRuns(messages).messages;
}

export function tailMessagesByTurns(messages, tailTurns = DEFAULT_TAIL_TURNS) {
  const wanted = Math.max(1, Math.floor(tailTurns));
  let turns = 0;
  let startIndex = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (isCanonicalTurnBoundary(messages, i) && ++turns === wanted) {
      startIndex = i;
      break;
    }
  }
  return { messages: startIndex ? messages.slice(startIndex) : messages, startIndex, truncatedHead: startIndex > 0, totalMessages: messages.length };
}
