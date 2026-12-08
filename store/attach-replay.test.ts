import { expect, test } from "nsh/test";
import type { AgentMessage, SessionEvent } from "../pi/protocol";
import { Transcript } from "../pi/transcript";
import { AttachReplay } from "./attach-replay";

test("a result from a background tool does not cut off the next in-flight assistant", () => {
  const replay = new AttachReplay();
  const old = { role: "assistant", timestamp: 1 } as AgentMessage;
  const start = { type: "message_start", message: { role: "assistant", timestamp: 2 } } as SessionEvent;
  const tool = { type: "message_end", message: { role: "toolResult", toolCallId: "old-tool" } } as SessionEvent;
  const delta = { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "new" } } as SessionEvent;
  replay.track("snapshot");
  replay.push({ type: "message_end", message: old });
  replay.push(start);
  replay.push(tool);
  replay.response({ id: "snapshot", success: true });
  replay.push(delta);
  const applied: SessionEvent[] = [];
  replay.replay([old], (event) => applied.push(event));
  expect(applied).toEqual([start, tool, delta]);
});

test("a warm process that switches to an empty file cannot replay events from its old file", () => {
  const replay = new AttachReplay(true);
  replay.push({ type: "agent_start" });
  replay.response({ command: "switch_session", success: true, data: { cancelled: false } });
  replay.track("new-file");
  replay.response({ id: "new-file", success: true });
  const applied: SessionEvent[] = [];
  replay.replay([], (event) => applied.push(event));
  expect(applied).toEqual([]);
});

test("pre-cut recovery of the old prompt leaves identical queued sends for their own echoes", () => {
  const before = new Transcript();
  const old = { role: "user" as const, content: "continue", timestamp: Date.now() };
  before.load([old]);
  const follow = before.stageUser("continue", 0, true);
  const steer = before.stageUser("stop here", 0, true);
  const fresh = new Transcript();
  before.carryStagedTo(fresh);
  const replay = new AttachReplay();
  replay.track("snapshot");
  replay.push({ type: "message_start", message: old });
  replay.response({ id: "snapshot", success: true });
  replay.push({ type: "message_start", message: { ...old, content: "stop here", timestamp: old.timestamp + 1 } });
  replay.push({ type: "message_start", message: old });

  const frames: string[][] = [];
  replay.replay([], (event, preCut) => {
    fresh.apply(event, preCut ? before : undefined);
    frames.push(fresh.rows().map((row) => row.id));
  });
  const original = frames[0][0];
  expect(original === follow || original === steer).toBe(false);
  expect(frames).toEqual([[original, follow, steer], [original, steer, follow], [original, steer, follow]]);
  expect(fresh.hasUnconfirmedUser()).toBe(false);
});
