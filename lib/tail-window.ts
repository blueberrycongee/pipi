import type { AgentMessage } from "../pi/protocol";

/**
 * The bookkeeping a tail-first conversation needs to load older history: where
 * its window begins in the file, and where the messages already on screen begin
 * inside a wider read of the same conversation.
 *
 * The byte offset belongs to the transcript on screen — never to the file. A
 * wider history landing (`landHistory`) can replace that transcript with one
 * built from a different window, and the offset left over from the one before
 * would page into ground the new rows already show: the same messages, read
 * again and prepended twice.
 */
const headOffsets = new WeakMap<object, number>();

/** Records where a transcript's shown tail begins, in bytes into its file. */
export function rememberTailHead(transcript: object, offset: number | undefined): void {
  if (offset === undefined || !Number.isFinite(offset) || offset < 0) return;
  headOffsets.set(transcript, offset);
}

/** The byte offset a transcript's shown tail begins at, when it was read from a file tail. */
export function tailHeadOffset(transcript: object): number | undefined {
  return headOffsets.get(transcript);
}

/**
 * A message's stable identity inside a session file, for finding the first
 * message a tail window already shows in a larger read of the same file.
 * Timestamps are what the file and the wire share; content disambiguates two
 * messages of the same role sent in the same millisecond.
 */
export function messageAnchorKey(message: AgentMessage): string {
  const timestamp = (message as { timestamp?: unknown }).timestamp;
  const content = (message as { content?: unknown }).content;
  let text = "";
  if (typeof content === "string") text = content;
  else if (Array.isArray(content)) {
    text = content
      .map((block) => {
        if (!block || typeof block !== "object") return "";
        const part = block as { type?: unknown; text?: unknown };
        return part.type === "text" ? String(part.text ?? "") : String(part.type ?? "");
      })
      .join("\u0001");
  }
  return `${message.role}\u0000${typeof timestamp === "number" ? timestamp : String(timestamp ?? "")}\u0000${text}`;
}

/**
 * Where the messages already on screen begin in a wider read of the same file:
 * the count the transcript represents is only an estimate (the conversation
 * grows as a run goes on), while the first message it shows is exact. The whole
 * window is searched, so a read that reaches further back — or starts later —
 * still finds it instead of prepending what is already on screen.
 */
export function olderCutoff(messages: readonly AgentMessage[], represented: number, anchor: string | undefined): number {
  const estimate = Math.max(0, messages.length - represented);
  if (!anchor) return estimate;
  const found = messages.findIndex((message) => messageAnchorKey(message) === anchor);
  return found >= 0 ? found : estimate;
}
