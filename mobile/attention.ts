import { cleanup, computed, effect, lifecycle, Notifications, signal, Storage, untracked } from "nsh";
import { Haptics } from "nsh/mobile";
import { tr } from "../lib/i18n";
import type { DaemonSession } from "../pi/daemon";
import { onPushEvent, routePushNotification } from "../remote/push";
import { activeHostId, noteHostAttention, remoteStage, switchHost } from "../remote/store";
import { currentDaemonId, daemonSessions, openDaemonSession, openFile, pendingSession, sidecarPhase } from "../store/app";
import { openConversation } from "./nav";

/**
 * The phone's way of saying another Super Agent out of sight did something: a
 * Super Agent the daemon runs while the user watches another one finishing or
 * coming back with a question. In front it is a tap of the haptics and the
 * quiet unread mark on the back button; while pipi is away it is a system
 * notification — off until the user asks for it in Settings
 * (`setAttentionAlerts`), since a phone asks permission for those.
 *
 * Background coding subtasks spawned by a Super Agent never leak into mobile
 * badges, banners, or system notifications.
 *
 * Pressing a notification opens the session it came from, even when it is the
 * press that launched the app: the listener is installed the moment the
 * session screen mounts, and the event waits for the first listener.
 */

const KEY = "pipi.mobile.attention.v1";
const alerts = signal(false);
const permission = signal<"default" | "granted" | "denied" | "unavailable" | undefined>(undefined);
let loaded = false;

/** Whether session notifications are on (the stored choice; the system may still refuse them). */
export const attentionAlertsOn = () => alerts();
/** What the system says about notifications; `undefined` until asked once. */
export const attentionPermission = () => permission();

export interface AttentionSummary {
  blocked: DaemonSession[];
  working: DaemonSession[];
  failed: DaemonSession[];
  unread: DaemonSession[];
  /** Background Super Agents needing human attention (blocked + unread). */
  totalAttention: number;
  /** Highest-priority background attention kind for badges (`blocked` or `unread`). */
  topKind: "blocked" | "unread" | undefined;
}

function ensureLoaded() {
  if (loaded) return;
  loaded = true;
  void Storage.getItem(KEY)
    .then((raw) => {
      if (raw) alerts.set(Boolean((JSON.parse(raw) as { alerts?: boolean }).alerts));
    })
    .catch(() => undefined);
  void Notifications.permission()
    .then((state) => permission.set(state))
    .catch(() => undefined);
}

/** Turns session notifications on or off. Asking for them brings the system's prompt the first time. */
export async function setAttentionAlerts(on: boolean) {
  ensureLoaded();
  if (on) {
    const state = await Notifications.requestPermission().catch(() => "denied" as const);
    permission.set(state);
    if (state !== "granted") {
      alerts.set(false);
      return;
    }
  } else {
    void Notifications.setBadge(0).catch(() => undefined);
  }
  alerts.set(on);
  void Storage.setItem(KEY, JSON.stringify({ alerts: on })).catch(() => undefined);
}

/** The session on screen does not count: its own stream and its dialogs say what it does. */
function isOpen(session: DaemonSession, openId: string | undefined, openPath: string | undefined) {
  return session.id === openId || (session.file !== undefined && session.file === openPath);
}

/** Pure summary of background Super Agent sessions (excluding the open session and non-persona subtasks). */
export function summarizeAttention(
  list: readonly DaemonSession[],
  openId: string | undefined,
  openPath: string | undefined,
): AttentionSummary {
  const blocked: DaemonSession[] = [];
  const working: DaemonSession[] = [];
  const failed: DaemonSession[] = [];
  const unread: DaemonSession[] = [];
  for (const session of list) {
    if (session.persona !== true) continue;
    if (isOpen(session, openId, openPath)) continue;
    if (session.status === "blocked") blocked.push(session);
    else if (session.status === "failed" || session.status === "interrupted") failed.push(session);
    else if (session.status === "working") working.push(session);
    else if (session.unread) unread.push(session);
  }
  const totalAttention = blocked.length + unread.length;
  const topKind = blocked.length > 0 ? "blocked" : unread.length > 0 ? "unread" : undefined;
  return { blocked, working, failed, unread, totalAttention, topKind };
}

/** Single reactive source of truth for background Super Agents needing attention or actively running. */
export const attentionSummary = computed<AttentionSummary>(() => {
  const list = daemonSessions();
  const openId = pendingSession()?.daemonId ?? currentDaemonId();
  const openPath = openFile();
  return summarizeAttention(list, openId, openPath);
});

function nameOf(session: DaemonSession) {
  return session.title.trim() || tr("A session", "一个会话");
}

/** A soft tap while the app is in front; the back button's unread mark is the visible part. */
function tap(kind: "blocked" | "unread") {
  try {
    Haptics.notification(kind === "unread" ? "success" : "warning");
  } catch {
    // A build without haptics says nothing.
  }
}

/** A banner while the app is away, when the user asked for them and the system allows it. */
function banner(session: DaemonSession, kind: "blocked" | "unread") {
  if (!alerts() || untracked(permission) === "denied") return;
  const name = nameOf(session);
  const title = name;
  const body = kind === "blocked" ? tr("Needs your approval", "需要你的确认") : tr("Reply ready", "回复已完成");
  void Notifications.show({ id: `pipi-session:${session.id}`, title, body }).catch(() => undefined);
}

async function openEncryptedPushSession(hostId: string, sessionId: string) {
  if (activeHostId() !== hostId) switchHost(hostId);
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (remoteStage() === "session" && activeHostId() === hostId && sidecarPhase().name === "ready") {
      if (daemonSessions().some((session) => session.id === sessionId)) {
        openDaemonSession(sessionId);
        openConversation();
        return;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 180));
  }
  // A stale push may name a session the daemon no longer has; landing on the
  // right computer is still the useful recovery path.
  if (remoteStage() !== "session" || activeHostId() !== hostId) switchHost(hostId);
}

function encryptedPayloadOf(event: unknown): unknown {
  if (!event || typeof event !== "object") return undefined;
  const record = event as Record<string, unknown>;
  for (const key of ["payload", "data", "userInfo", "remoteNotification"]) {
    const candidate = record[key];
    if (candidate && typeof candidate === "object" && (candidate as Record<string, unknown>).pipi) return candidate;
  }
  return record.pipi ? record : undefined;
}

let watching = false;

/**
 * Watches the daemon's sessions for the moment one out of sight finishes or
 * comes back with a question, and keeps the app's badge at the count of them.
 * Idempotent; installed with the session screen.
 */
export function watchAttention() {
  if (watching) return;
  watching = true;
  // The effect below and the press listener live and die with the screen that
  // asked for them: when it unmounts (leaving the computer) `watching` must
  // open again, or the next session screen is never watched.
  try {
    cleanup(() => {
      watching = false;
    });
  } catch {
    // No owner to die with: it watches for good.
  }
  ensureLoaded();

  const known = new Map<string, { blocked: boolean; unread: boolean }>();
  let seeded = false;
  let lastBadge = -1;
  effect(() => {
    const list = daemonSessions();
    const openId = pendingSession()?.daemonId ?? currentDaemonId();
    const openPath = openFile();
    const on = alerts();
    untracked(() => {
      const next = new Map<string, { blocked: boolean; unread: boolean }>();
      const front = lifecycle() === "active";

      for (const session of list) {
        if (session.persona !== true) continue;
        const status = session.status;
        const now = {
          blocked: status === "blocked",
          unread: session.unread && status !== "working" && status !== "blocked" && status !== "failed" && status !== "interrupted",
        };
        next.set(session.id, now);

        if (!seeded || isOpen(session, openId, openPath)) continue;
        const was = known.get(session.id);
        if (!was) continue;
        const kind =
          now.blocked && !was.blocked
            ? "blocked"
            : now.unread && !was.unread
              ? "unread"
              : undefined;
        if (kind) {
          // Ordinary replies only update the row and unread count while the app
          // is in front; approvals are the haptic interruptions.
          if (front) {
            if (kind !== "unread") tap(kind);
          } else banner(session, kind);
        }
      }

      known.clear();
      for (const [id, state] of next) known.set(id, state);
      seeded = true;
      const summary = summarizeAttention(list, openId, openPath);
      const badge = on ? summary.blocked.length + summary.unread.length : 0;
      if (badge !== lastBadge) {
        lastBadge = badge;
        void Notifications.setBadge(badge).catch(() => undefined);
      }
    });
  });

  // `nsh-extra/push` normalizes notification receipt, press and background
  // delivery separately from the system's local-notification listener. Any of
  // them can carry the encrypted host payload; all route through the same E2EE
  // multi-host path.
  const openRoutedPush = (event: unknown) => {
    const encrypted = encryptedPayloadOf(event);
    if (!encrypted) return;
    let targetHost = "";
    void routePushNotification(encrypted, {
      noteHostAttention: (hostId, kind) => {
        targetHost = hostId;
        noteHostAttention(hostId, kind);
      },
      switchHost: (hostId) => {
        if (activeHostId() !== hostId) switchHost(hostId);
      },
      openDaemonSession: (sessionId) => void openEncryptedPushSession(targetHost, sessionId),
    }).catch(() => undefined);
  };
  for (const eventName of ["notification", "press", "background"] as const) {
    cleanup(onPushEvent(eventName, openRoutedPush));
  }

  // A press on a notification opens the session it came from.
  try {
    const off = Notifications.on("press", (event) => {
      const encrypted = encryptedPayloadOf(event);
      if (encrypted) {
        let targetHost = "";
        void routePushNotification(encrypted, {
          noteHostAttention: (hostId, kind) => {
            targetHost = hostId;
            noteHostAttention(hostId, kind);
          },
          switchHost: (hostId) => {
            if (activeHostId() !== hostId) switchHost(hostId);
          },
          openDaemonSession: (sessionId) => void openEncryptedPushSession(targetHost, sessionId),
        }).catch(() => undefined);
        return;
      }
      const id = typeof event === "object" && event && "id" in event ? String((event as { id?: unknown }).id ?? "") : "";
      const sessionId = id.startsWith("pipi-session:") ? id.slice("pipi-session:".length) : undefined;
      if (sessionId && daemonSessions().some((session) => session.id === sessionId)) {
        openDaemonSession(sessionId);
        openConversation();
      }
    });
    cleanup(off);
  } catch {
    // A build without notifications hears nothing.
  }
}
