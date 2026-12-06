import { signal, untracked } from "nsh";
import type { SavedHost } from "../remote/client";
import { activeHostId, remoteStage, switchHost } from "../remote/store";
import { currentDaemonId, daemonSessionOfId, isLeavingSession, isRunning, isSnapshotPending, isSwitching, openFile } from "../store/app";
import { openDaemonSessionTab } from "../store/tabs";

/**
 * The phone's native stack: the Super Agent list at its root, a conversation
 * pushed over it, and every preference or account page pushed from the list
 * or from Settings. Kept outside the shell because a change of computer takes
 * the shell down and puts it up again (`switchHost` reboots the store) — what
 * the person was doing is theirs, not the shell's.
 */
export type SessionRoute =
  | "home"
  | "chat"
  | "settings"
  | "computers"
  | "diagnostics"
  | "account"
  | "pair"
  | { page: "doc"; path: string; title?: string }
  | { page: "edit-addresses"; host: SavedHost };

const conversation = signal(false);

export const conversationOpen = () => conversation();

/** How long a press waits for its conversation before the page is shown as it is. */
const REVEAL_PATIENCE_MS = 480;
let revealTimer: ReturnType<typeof setTimeout> | undefined;

function cancelReveal() {
  if (revealTimer !== undefined) clearTimeout(revealTimer);
  revealTimer = undefined;
}

/**
 * Puts the conversation page forward. The page is pushed with its conversation
 * on it: while the store is still leaving the one before (nothing of the
 * destination to show yet), the list keeps the press and the push waits — a
 * page that slid in wearing the last conversation would be a frame that is
 * wrong frozen. Past `REVEAL_PATIENCE_MS` it goes anyway and the chat says
 * what it is waiting on.
 */
export function openConversation() {
  if (untracked(conversation)) return;
  cancelReveal();
  const started = Date.now();
  const attempt = () => {
    revealTimer = undefined;
    const waiting = untracked(isLeavingSession) || untracked(isSnapshotPending);
    if (waiting && Date.now() - started < REVEAL_PATIENCE_MS) {
      revealTimer = setTimeout(attempt, 16);
      return;
    }
    conversation.set(true);
  };
  // After the press that asked: a row may ask before it tells the store where it is going.
  revealTimer = setTimeout(attempt, 0);
}

export function closeConversation() {
  cancelReveal();
  conversation.set(false);
}

/** The shell went down (a change of computer, a disconnect): what comes back starts at its root page. */
export function resetConversation() {
  cancelReveal();
  conversation.set(false);
  unseen.set([]);
  ranKey = undefined;
}

// ── What the open session did while the list was in front ────────────────────

/**
 * The store never calls its own open session unread — on a computer it is on
 * screen. On a phone it can be behind the list: a run that ends there is as
 * unseen as any other, until its conversation is opened.
 */
const unseen = signal<readonly string[]>([]);
let ranKey: string | undefined;

export const openSessionKey = () => {
  const file = openFile();
  if (file) return file;
  const id = currentDaemonId();
  return id ? `daemon:${id}` : undefined;
};

/**
 * Whether a run of this session ended behind the list and has not been looked
 * at since. A session is known by its file once it has one and by its daemon
 * id before, so either says it.
 */
export const isUnseen = (file: string | undefined, daemonId?: string) => {
  const keys = unseen();
  if (keys.length === 0) return false;
  return (file !== undefined && keys.includes(file)) || (daemonId !== undefined && keys.includes(`daemon:${daemonId}`));
};

/**
 * Called from the shell's effect: remembers a run that ended unseen, and
 * forgets the one whose conversation is in front. Only that one: opening
 * another conversation reads nothing of this one.
 */
export function trackUnseenRun() {
  const running = isRunning();
  const front = conversation() && !isSwitching() && !isLeavingSession();
  const file = openFile();
  const id = currentDaemonId();
  const key = file ?? (id ? `daemon:${id}` : undefined);
  if (front) {
    const kept = untracked(unseen).filter((k) => k !== file && k !== (id ? `daemon:${id}` : undefined));
    if (kept.length !== untracked(unseen).length) unseen.set(kept);
  }
  if (running) {
    ranKey = key;
    return;
  }
  const ended = ranKey;
  ranKey = undefined;
  if (!ended || !key) return;
  // A first run is saved as it settles: the session that ran is the same one under its new name.
  if (ended !== key && ended !== (id ? `daemon:${id}` : undefined)) return;
  if (front || untracked(conversation) || untracked(isSwitching)) return;
  if (!untracked(unseen).includes(key)) unseen.set([...untracked(unseen), key]);
}

// ── A conversation on another computer ───────────────────────────────────────

/** How long a press waits for another computer to come forward with its sessions. */
const HOST_PATIENCE_MS = 12_000;
let hostOpen = 0;

/**
 * Opens a session wherever it lives. On the computer in hand it is a plain
 * open; on another, that computer comes forward first (the store boots on it,
 * the shell goes down and up again) and the session is opened once the
 * computer lists it — a press is never dropped for landing before the list.
 * The latest press wins: one made meanwhile takes the place of this one.
 */
export async function openOnHost(hostId: string, sessionId: string) {
  const mine = ++hostOpen;
  if (untracked(activeHostId) !== hostId) switchHost(hostId);
  const started = Date.now();
  while (Date.now() - started < HOST_PATIENCE_MS) {
    if (mine !== hostOpen) return;
    if (untracked(activeHostId) === hostId && untracked(remoteStage) === "session" && untracked(() => daemonSessionOfId(sessionId))) {
      openDaemonSessionTab(sessionId);
      openConversation();
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
}
