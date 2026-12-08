import { signal } from "nsh";
import { tr } from "./i18n";

/** How the toast host tells an undoable action that its undo window closed. */
export type UndoableCloseReason = "expired" | "dismissed" | "evicted";

export interface UndoableToastHost {
  show(options: { text: string; actionLabel: string; durationMs: number; onAction: () => void; onClose: (reason: UndoableCloseReason) => void }): number;
  dismiss(id: number): void;
  error(text: string): void;
}

export interface UndoableActionOptions {
  /** What the toast says happened, in one short line. */
  label: string;
  /** The action button's label (`Undo` when omitted). */
  undoLabel?: string;
  /** The undo window; five seconds unless a caller says otherwise. */
  durationMs?: number;
  /** The visible change, applied synchronously before the toast appears. */
  applyOptimistic: () => void;
  /** Puts the visible change back. Never waits for the destructive commit. */
  undo: () => void | Promise<void>;
  /** The destructive or remote write, held back until the undo window closes. */
  commit: () => void | Promise<void>;
  /** May return a more specific error line for a commit failure. */
  onCommitError?: (error: unknown) => string | void;
}

export interface UndoableActionHandle {
  readonly id: number;
  readonly toastId: number;
  readonly settled: () => boolean;
  undo: () => Promise<boolean>;
  commit: () => Promise<boolean>;
}

interface PendingUndoable {
  id: number;
  toastId: number;
  state: "pending" | "undone" | "committing" | "committed";
  undo: () => void | Promise<void>;
  commit: () => void | Promise<void>;
  onCommitError?: (error: unknown) => string | void;
  committing?: Promise<boolean>;
  undoing?: Promise<boolean>;
}

let host: UndoableToastHost | undefined;
let nextId = 0;
let active: PendingUndoable | undefined;
const pendingCount = signal(0);

/** The app installs its real toast channel once; tests may install a scripted one. */
export function configureUndoableActions(next: UndoableToastHost) {
  host = next;
}

/** Whether ⌘Z currently has an undoable action to take (reactive). */
export const hasPendingUndoableAction = () => pendingCount() > 0;

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

function noteUndoFailure(error: unknown) {
  host?.error(`${tr("Could not undo the action", "无法撤销操作")}: ${errorText(error)}`);
}

function noteCommitFailure(entry: PendingUndoable, error: unknown) {
  const custom = entry.onCommitError?.(error);
  host?.error(custom || `${tr("The action could not be completed", "操作未能完成")}: ${errorText(error)}`);
}

async function runUndo(entry: PendingUndoable): Promise<boolean> {
  if (entry.state !== "pending") return false;
  entry.state = "undone";
  if (active === entry) {
    active = undefined;
    pendingCount.set(0);
  }
  host?.dismiss(entry.toastId);
  try {
    await entry.undo();
    return true;
  } catch (error) {
    noteUndoFailure(error);
    return false;
  }
}

async function runCommit(entry: PendingUndoable): Promise<boolean> {
  if (entry.state !== "pending") return false;
  entry.state = "committing";
  if (active === entry) {
    active = undefined;
    pendingCount.set(0);
  }
  host?.dismiss(entry.toastId);
  try {
    await entry.commit();
    entry.state = "committed";
    return true;
  } catch (error) {
    entry.state = "committed";
    try {
      await entry.undo();
    } catch (undoError) {
      noteUndoFailure(undoError);
    }
    noteCommitFailure(entry, error);
    return false;
  }
}

function settle(entry: PendingUndoable, commit: boolean): Promise<boolean> {
  if (commit) return (entry.committing ??= runCommit(entry));
  return (entry.undoing ??= runUndo(entry));
}

/**
 * Runs a destructive or remote action as an immediate visible edit plus a
 * short undo window. The toast owns the clock (including hover pauses); only
 * when that toast leaves without Undo does `commit` run. One undoable action is
 * pending at a time: starting another commits the previous one first.
 */
export function undoableAction(options: UndoableActionOptions): UndoableActionHandle {
  if (!host) throw new Error("undoableAction used before its toast host was configured");
  if (active) void settle(active, true);
  options.applyOptimistic();
  const entry: PendingUndoable = {
    id: ++nextId,
    toastId: 0,
    state: "pending",
    undo: options.undo,
    commit: options.commit,
    ...(options.onCommitError ? { onCommitError: options.onCommitError } : {}),
  };
  entry.toastId = host.show({
    text: options.label,
    actionLabel: options.undoLabel ?? tr("Undo", "撤销"),
    durationMs: options.durationMs ?? 5000,
    onAction: () => void settle(entry, false),
    onClose: () => {
      if (entry.state === "pending") void settle(entry, true);
    },
  });
  active = entry;
  pendingCount.set(1);
  return {
    id: entry.id,
    toastId: entry.toastId,
    settled: () => entry.state !== "pending",
    undo: () => settle(entry, false),
    commit: () => settle(entry, true),
  };
}

/** Triggers the newest pending undo. True when one existed. */
export function undoLatestPending(): boolean {
  const entry = active;
  if (!entry) return false;
  void settle(entry, false);
  return true;
}

/** Commits whatever is still pending, as replacement or app teardown must. */
export function flushUndoableActions(): Promise<boolean> {
  return active ? settle(active, true) : Promise.resolve(false);
}

/** Test hook: drops the manager's reference without invoking user code. */
export function resetUndoableActionsForTest() {
  active = undefined;
  pendingCount.set(0);
}
