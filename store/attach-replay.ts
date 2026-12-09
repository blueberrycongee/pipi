import type { AgentMessage, SessionEvent } from "../pi/protocol";
import { PiError, type PiClient } from "../pi/client";
import { piHistoryMessages } from "../pi/session-file";

const lifecycle = new Set<SessionEvent["type"]>(["agent_start", "turn_start", "queue_update", "session_info_changed", "thinking_level_changed", "auto_retry_start", "auto_retry_end"]);

/** The response's position on the wire, not the later promise continuation, is the cut. */
export class AttachReplay {
  private events: SessionEvent[] = [];
  private requestId?: string;
  private cut?: number;

  constructor(private overflowed = false) {}

  track(id: string) {
    this.requestId = id;
    this.cut = undefined;
  }

  response(record: { id?: string; command?: string; success?: boolean; data?: unknown }) {
    if (record.success && (record.command === "switch_session" || record.command === "new_session") &&
        !(record.data as { cancelled?: boolean } | undefined)?.cancelled) {
      this.events = [];
      this.cut = this.requestId = undefined;
      this.overflowed = false;
      return;
    }
    if (record.id !== undefined && record.id === this.requestId && record.success !== false) this.cut = this.events.length;
  }

  push(event: SessionEvent) {
    this.events.push(event);
  }

  replay(messages: readonly AgentMessage[] | undefined, apply: (event: SessionEvent, preCut: boolean) => void) {
    const cut = this.cut ?? this.events.length;
    let start = 0;
    // An undefined baseline is a watermark hit; [] is an empty session.
    if (messages?.length !== 0) {
      if (this.overflowed || messages?.some((m) => m.role === "assistant" && m.stopReason === "pending")) {
        for (let i = 0; i < cut; i++) if (lifecycle.has(this.events[i].type)) apply(this.events[i], true);
        start = cut;
      } else {
        for (let i = 0; i < cut; i++) {
          const event = this.events[i];
          if (event.type === "message_end" && event.message.role !== "toolResult") start = i + 1;
        }
      }
    }
    for (let i = start; i < this.events.length; i++) apply(this.events[i], i < cut);
    this.events = [];
  }
}

export async function readDisplayHistory(from: PiClient, agentId: string, replay?: AttachReplay, tailTurns?: number) {
  const args = tailTurns === undefined ? {} : { tailTurns };
  if (agentId === "pi") {
    try {
      replay?.track(from.peekId());
      const { entries, leafId, pending, truncatedHead, historyWatermark } = await from.request("get_entries", args);
      const messages = piHistoryMessages(entries, leafId);
      if (pending) messages.push(pending);
      return { messages, truncatedHead, historyWatermark };
    } catch (error) {
      if (!(error instanceof PiError && /unknown command/i.test(error.message))) throw error;
    }
  }
  replay?.track(from.peekId());
  return from.request("get_messages", args);
}
