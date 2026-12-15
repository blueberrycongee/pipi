import { effect, lifecycle, Notifications, platform, signal, untracked } from "nsh";
import { tr } from "../lib/i18n";
import { previewMarkdownSource, stripUnclosedPreviewInlineMarkers } from "../sidecar/preview-text.mjs";
import { stripInvisibleNoise } from "../sidecar/message-edits-core.mjs";
import type { DaemonSession, GroupMessage, GroupRecord } from "../pi/daemon";
import { appForeground } from "../ui/motion";
import { desktopNotifications, setDesktopNotifications } from "./prefs";

export type DesktopNotificationPermission = "default" | "granted" | "denied" | "unavailable";

/** The narrow native surface the desktop notifier needs; tests replace it wholesale. */
export interface DesktopNotificationNative {
  permission(): Promise<DesktopNotificationPermission>;
  requestPermission(): Promise<DesktopNotificationPermission>;
  show(options: { id: string; title: string; body: string; silent?: boolean; sound?: string }): Promise<unknown>;
  close(id: string): Promise<unknown>;
  on(event: "press", listener: (event: { id?: string }) => void): () => void;
}

export type DesktopNotificationTarget =
  | { kind: "persona"; sessionId: string }
  | { kind: "group"; groupId: string };

interface DesktopNotificationHooks {
  desktop(): boolean;
  foreground(): boolean;
  isViewingPersona(session: DaemonSession): boolean;
  isViewingGroup(groupId: string): boolean;
  openTarget(target: DesktopNotificationTarget): boolean | void | Promise<boolean | void>;
}

const unavailableNative: DesktopNotificationNative = {
  permission: async () => "unavailable",
  requestPermission: async () => "unavailable",
  show: async () => false,
  close: async () => undefined,
  on: () => () => undefined,
};

const defaultHooks = (): DesktopNotificationHooks => ({
  desktop: () => platform.desktop,
  foreground: () => appForeground(),
  isViewingPersona: () => false,
  isViewingGroup: () => false,
  openTarget: () => undefined,
});

let native: DesktopNotificationNative = Notifications as unknown as DesktopNotificationNative;
let hooks = defaultHooks();
let pressUnlisten: (() => void) | undefined;
let lifecycleWatchStarted = false;
let permissionRefresh = 0;

export const notificationPermission = signal<DesktopNotificationPermission>("default");

const lastNotifiedSeq = new Map<string, number>();
const seenGroupMessages = new Map<string, string[]>();
const GROUP_SEEN_LIMIT = 120;

function resolveHook<T>(value: T | (() => T)): () => T {
  return typeof value === "function" ? (value as () => T) : () => value;
}

/** Wires the app shell's visibility and navigation readers without letting this module import the app store. */
export function configureDesktopNotifications(next: Partial<DesktopNotificationHooks>) {
  hooks = { ...hooks, ...next };
}

export async function refreshNotificationPermission(): Promise<DesktopNotificationPermission> {
  const ticket = ++permissionRefresh;
  try {
    const next = await native.permission();
    if (ticket === permissionRefresh) notificationPermission.set(next);
    return next;
  } catch {
    if (ticket === permissionRefresh) notificationPermission.set("unavailable");
    return "unavailable";
  }
}

/** The Settings switch is the only place that may ask the OS for permission. */
export async function toggleDesktopNotifications(wantEnabled: boolean): Promise<boolean> {
  if (!wantEnabled) {
    setDesktopNotifications(false);
    return false;
  }
  const ticket = ++permissionRefresh;
  let next: DesktopNotificationPermission;
  try {
    next = await native.permission();
  } catch {
    next = "unavailable";
  }
  if (ticket === permissionRefresh) notificationPermission.set(next);
  if (next === "default") {
    try {
      next = await native.requestPermission();
    } catch {
      next = "unavailable";
    }
    if (ticket === permissionRefresh) notificationPermission.set(next);
  }
  const enabled = next === "granted";
  setDesktopNotifications(enabled);
  return enabled;
}

function installPressListener() {
  if (pressUnlisten) return;
  try {
    pressUnlisten = native.on("press", (event) => {
      const id = typeof event?.id === "string" ? event.id : "";
      if (!id) return;
      const target = id.startsWith("persona:") && id.length > "persona:".length
        ? { kind: "persona" as const, sessionId: id.slice("persona:".length) }
        : id.startsWith("group:") && id.length > "group:".length
          ? { kind: "group" as const, groupId: id.slice("group:".length) }
          : undefined;
      if (!target) return;
      try {
        void Promise.resolve(hooks.openTarget(target))
          .then((handled) => {
            if (handled !== false) closeDesktopNotification(id);
          })
          .catch(() => undefined);
      } catch {
        // A notification press is never allowed to break the app shell.
      }
    });
  } catch {
    pressUnlisten = undefined;
  }
}

/** Starts the passive permission watcher and press listener; safe to call once per boot. */
export function startDesktopNotifications() {
  installPressListener();
  void refreshNotificationPermission();
  if (lifecycleWatchStarted) return;
  lifecycleWatchStarted = true;
  effect(() => {
    if (lifecycle() !== "active") return;
    untracked(() => {
      void refreshNotificationPermission();
    });
  });
}

export function teardownDesktopNotifications() {
  pressUnlisten?.();
  pressUnlisten = undefined;
  lastNotifiedSeq.clear();
  seenGroupMessages.clear();
}

/** Deterministic test configuration: native adapter, platform/foreground gates, visibility and navigation hooks. */
export function configureNotificationsForTest(options: {
  native?: DesktopNotificationNative;
  desktop?: boolean | (() => boolean);
  foreground?: boolean | (() => boolean);
  isViewingPersona?: (session: DaemonSession) => boolean;
  isViewingGroup?: (groupId: string) => boolean;
  openTarget?: (target: DesktopNotificationTarget) => boolean | void | Promise<boolean | void>;
  permission?: DesktopNotificationPermission;
  installPressListener?: boolean;
} = {}) {
  teardownDesktopNotifications();
  hooks = defaultHooks();
  native = options.native ?? unavailableNative;
  configureDesktopNotifications({
    ...(options.desktop !== undefined ? { desktop: resolveHook(options.desktop) } : {}),
    ...(options.foreground !== undefined ? { foreground: resolveHook(options.foreground) } : {}),
    ...(options.isViewingPersona ? { isViewingPersona: options.isViewingPersona } : {}),
    ...(options.isViewingGroup ? { isViewingGroup: options.isViewingGroup } : {}),
    ...(options.openTarget ? { openTarget: options.openTarget } : {}),
  });
  notificationPermission.set(options.permission ?? "default");
  if (options.installPressListener !== false) installPressListener();
}

/** Restores the real native module after a test; production code never calls this. */
export function resetNotificationsForTest() {
  teardownDesktopNotifications();
  hooks = defaultHooks();
  native = Notifications as unknown as DesktopNotificationNative;
  notificationPermission.set("default");
}

export function closeDesktopNotification(id: string) {
  try {
    void Promise.resolve(native.close(id)).catch(() => undefined);
  } catch {
    // Notification cleanup is best-effort everywhere, including builds without a native center.
  }
}

function notificationIdForTarget(target: DesktopNotificationTarget): string {
  return target.kind === "persona" ? `persona:${target.sessionId}` : `group:${target.groupId}`;
}

export function closeDesktopNotificationForTarget(target: DesktopNotificationTarget) {
  closeDesktopNotification(notificationIdForTarget(target));
}

function normalizeSeq(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function clipOneLine(text: string, maxChars: number): string {
  const chars = [...text];
  if (chars.length <= maxChars) return text;
  const clipped = stripUnclosedPreviewInlineMarkers(chars.slice(0, Math.max(1, maxChars - 1)).join("")).trimEnd();
  return `${clipped}…`;
}

function oneLine(value: unknown, maxChars = 120): string {
  if (typeof value !== "string") return "";
  return clipOneLine(stripInvisibleNoise(value).replace(/\s+/g, " ").trim(), maxChars);
}

/** Notification bodies are plain text, not preview markdown: emphasis is noise here. */
function stripInlineNotificationMarkdown(text: string): string {
  let out = text;
  for (let round = 0; round < 4; round++) {
    const before = out;
    out = out
      .replace(/\*\*([\s\S]*?)\*\*/g, "$1")
      .replace(/\*([^*\n]+)\*/g, "$1")
      .replace(/__([\s\S]*?)__/g, "$1")
      .replace(/(^|[^A-Za-z0-9_])_([^_\n]+)_(?![A-Za-z0-9_])/g, "$1$2")
      .replace(/~~([^~\n]+)~~/g, "$1")
      .replace(/`([^`\n]+)`/g, "$1");
    if (out === before) break;
  }
  return stripUnclosedPreviewInlineMarkers(out).replace(/\s+/g, " ").trim();
}

function cleanedPreview(value: unknown, maxChars = 140): string {
  if (typeof value !== "string") return "";
  return clipOneLine(stripInlineNotificationMarkdown(previewMarkdownSource(stripInvisibleNoise(value))), maxChars);
}

function personaBody(session: DaemonSession): string {
  const preview = cleanedPreview(session.lastVisibleReplyPreview);
  switch (session.visibleReplyKind) {
    case "blocked":
      return tr("Waiting for your confirmation.", "正在等待你的确认。");
    case "failed":
      return preview || tr("Needs your attention.", "需要你的关注。");
    case "card":
      return preview || tr("Shared a new item.", "分享了新内容。");
    default:
      return preview || tr("Sent a new reply.", "发来了新回复。");
  }
}

function notificationsEnabled(): boolean {
  return hooks.desktop() && desktopNotifications() && notificationPermission() === "granted";
}

function showDesktopNotification(options: { id: string; title: string; body: string }) {
  try {
    void Promise.resolve(native.show(options)).catch(() => undefined);
  } catch {
    // A platform without a usable notification center must never break chat delivery.
  }
}

function ingestDaemonSessionNotification(session: DaemonSession) {
  if (!session?.id || typeof session.id !== "string") return;
  const nextSeq = normalizeSeq(session.visibleReplySeq);
  const previousSeq = lastNotifiedSeq.get(session.id);
  if (previousSeq === undefined) {
    lastNotifiedSeq.set(session.id, nextSeq);
    return;
  }
  if (nextSeq <= previousSeq) return;
  lastNotifiedSeq.set(session.id, nextSeq);
  if (session.persona !== true || !session.visibleReplyKind) return;
  if (!notificationsEnabled()) return;
  if (hooks.foreground() && hooks.isViewingPersona(session)) return;
  const title = oneLine(session.title, 120) || tr("Super Agent", "Super Agent");
  showDesktopNotification({
    id: `persona:${session.id}`,
    title,
    body: personaBody(session),
  });
}

/** Receives daemon session frames before the store coalesces them; snapshots only prime baselines. */
export function ingestDaemonSessionsForNotifications(sessions: readonly DaemonSession[], options?: { hydrate?: boolean }) {
  const list = Array.isArray(sessions) ? sessions.filter((session) => session && typeof session.id === "string") : [];
  if (options?.hydrate) {
    const present = new Set(list.map((session) => session.id));
    for (const id of [...lastNotifiedSeq.keys()]) {
      if (!present.has(id)) lastNotifiedSeq.delete(id);
    }
    for (const session of list) {
      const nextSeq = normalizeSeq(session.visibleReplySeq);
      lastNotifiedSeq.set(session.id, Math.max(lastNotifiedSeq.get(session.id) ?? 0, nextSeq));
    }
    return;
  }
  for (const session of list) ingestDaemonSessionNotification(session);
}

export function forgetDaemonSessionNotification(sessionId: string) {
  if (typeof sessionId === "string" && sessionId) lastNotifiedSeq.delete(sessionId);
}

export function forgetGroupNotification(groupId: string) {
  if (typeof groupId === "string" && groupId) seenGroupMessages.delete(groupId);
}

/** A new daemon connection starts a new seq epoch; compact rehydration within that connection never rewinds it. */
export function resetDaemonNotificationBaselines() {
  lastNotifiedSeq.clear();
  seenGroupMessages.clear();
}

function rememberGroupMessage(groupId: string, messageId: string | undefined): boolean {
  if (!messageId) return true;
  const seen = seenGroupMessages.get(groupId) ?? [];
  if (seen.includes(messageId)) return false;
  seen.push(messageId);
  if (seen.length > GROUP_SEEN_LIMIT) seen.splice(0, seen.length - GROUP_SEEN_LIMIT);
  seenGroupMessages.set(groupId, seen);
  return true;
}

function groupMessageSummary(message: GroupMessage): string {
  const text = cleanedPreview(message.text);
  if (text) return text;
  return Array.isArray(message.attachments) && message.attachments.length > 0
    ? tr("Shared an attachment.", "发来了附件。")
    : "";
}

/** Realtime group bubbles only; initial group history never passes through here. */
export function ingestGroupMessageForNotification(groupId: string, message: GroupMessage, group?: GroupRecord) {
  if (!groupId || !message || message.role !== "assistant") return;
  if (!rememberGroupMessage(groupId, typeof message.id === "string" ? message.id : undefined)) return;
  if (!notificationsEnabled()) return;
  if (hooks.foreground() && hooks.isViewingGroup(groupId)) return;
  const summary = groupMessageSummary(message);
  if (!summary) return;
  const sender = oneLine(message.senderName, 80);
  const title = oneLine(group?.name, 120) || tr("Group chat", "群聊");
  showDesktopNotification({
    id: `group:${groupId}`,
    title,
    body: sender ? `${sender}: ${summary}` : summary,
  });
}
