import { expect, test } from "nsh/test";
import {
  configureUndoableActions,
  flushUndoableActions,
  hasPendingUndoableAction,
  resetUndoableActionsForTest,
  undoableAction,
  undoLatestPending,
  type UndoableCloseReason,
} from "./undoable";

type Shown = {
  id: number;
  text: string;
  actionLabel: string;
  durationMs: number;
  onAction: () => void;
  onClose: (reason: UndoableCloseReason) => void;
};

let nextToastId = 0;
let shown: Shown[] = [];
let dismissed: number[] = [];
let errors: string[] = [];

function installHost() {
  nextToastId = 0;
  shown = [];
  dismissed = [];
  errors = [];
  configureUndoableActions({
    show: (options) => {
      const id = ++nextToastId;
      shown.push({ id, ...options });
      return id;
    },
    dismiss: (id) => dismissed.push(id),
    error: (text) => errors.push(text),
  });
  resetUndoableActionsForTest();
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test("undoableAction applies optimistically at 0ms and Undo cancels the commit", async () => {
  installHost();
  const calls: string[] = [];
  const handle = undoableAction({
    label: "Deleted session",
    applyOptimistic: () => void calls.push("apply"),
    undo: () => void calls.push("undo"),
    commit: () => void calls.push("commit"),
  });
  expect(calls).toEqual(["apply"]);
  expect(hasPendingUndoableAction()).toBe(true);
  expect(shown[0]?.durationMs).toBe(5000);
  expect(shown[0]?.actionLabel).toBe("Undo");

  shown[0]!.onAction();
  await tick();
  expect(calls).toEqual(["apply", "undo"]);
  expect(handle.settled()).toBe(true);
  expect(hasPendingUndoableAction()).toBe(false);

  shown[0]!.onClose("expired");
  await tick();
  expect(calls).toEqual(["apply", "undo"]);
});

test("the toast alone owns the undo clock: no hidden timer commits while hover pauses it", async () => {
  installHost();
  const calls: string[] = [];
  undoableAction({
    label: "Deleted automation",
    durationMs: 20,
    applyOptimistic: () => void calls.push("apply"),
    undo: () => void calls.push("undo"),
    commit: () => void calls.push("commit"),
  });
  await new Promise((resolve) => setTimeout(resolve, 45));
  expect(calls).toEqual(["apply"]);

  shown[0]!.onClose("expired");
  await tick();
  expect(calls).toEqual(["apply", "commit"]);
});

test("⌘Z triggers the latest pending undo and a replacement commits the previous action", async () => {
  installHost();
  const calls: string[] = [];
  undoableAction({
    label: "Deleted session",
    applyOptimistic: () => calls.push("apply1"),
    undo: () => void calls.push("undo1"),
    commit: () => void calls.push("commit1"),
  });
  expect(undoLatestPending()).toBe(true);
  await tick();
  expect(calls).toEqual(["apply1", "undo1"]);
  expect(undoLatestPending()).toBe(false);

  undoableAction({
    label: "Deleted session",
    applyOptimistic: () => calls.push("apply2"),
    undo: () => void calls.push("undo2"),
    commit: () => void calls.push("commit2"),
  });
  undoableAction({
    label: "Removed workspace",
    applyOptimistic: () => calls.push("apply3"),
    undo: () => void calls.push("undo3"),
    commit: () => void calls.push("commit3"),
  });
  await tick();
  expect(calls).toEqual(["apply1", "undo1", "apply2", "commit2", "apply3"]);
});

test("commit failure rolls back automatically and surfaces an error", async () => {
  installHost();
  const calls: string[] = [];
  undoableAction({
    label: "Deleted automation",
    applyOptimistic: () => void calls.push("apply"),
    undo: () => void calls.push("undo"),
    commit: () => {
      calls.push("commit");
      throw new Error("daemon offline");
    },
    onCommitError: (error) => `custom: ${error instanceof Error ? error.message : String(error)}`,
  });
  shown[0]!.onClose("dismissed");
  await tick();
  expect(calls).toEqual(["apply", "commit", "undo"]);
  expect(errors).toEqual(["custom: daemon offline"]);
});

test("flush commits a pending action for app cleanup", async () => {
  installHost();
  const calls: string[] = [];
  undoableAction({
    label: "Removed workspace",
    applyOptimistic: () => void calls.push("apply"),
    undo: () => void calls.push("undo"),
    commit: () => void calls.push("commit"),
  });
  await flushUndoableActions();
  expect(calls).toEqual(["apply", "commit"]);
  expect(hasPendingUndoableAction()).toBe(false);
});
