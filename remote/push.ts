/**
 * The phone side of encrypted offline push: acquire the APNs token from the
 * native runtime when there is one, register it at the relay, and decrypt the
 * envelopes that arrive while the app is offline. The cryptography is the
 * host's exact shared implementation; the relay and APNs never see plaintext.
 */
import { unsealPushPayload } from "../sidecar/push-crypto.mjs";
import { getHostKey } from "./keychain";
import type { CloudAccount } from "./cloud";
import type { SavedHost } from "./client";

/** `nsh-extra/push`'s exact surface, with the older simple bridge spellings kept. */
export interface PushBridge {
  available?(): Promise<boolean> | boolean;
  register?(): Promise<unknown> | unknown;
  token?(): Promise<unknown> | unknown;
  on?(event: "token" | "notification" | "press" | "background", listener: (value: unknown) => void): void | (() => void);
  requestToken?(): Promise<string | Uint8Array> | string | Uint8Array;
  registerForRemoteNotifications?(): Promise<string | Uint8Array> | string | Uint8Array;
  getToken?(): Promise<string | Uint8Array> | string | Uint8Array;
  tokenValue?: string | Uint8Array | Promise<string | Uint8Array>;
  onToken?(listener: (token: string | Uint8Array) => void): void;
  addEventListener?(event: string, listener: (token: string | Uint8Array) => void): void;
}

export type PushRegistrationState =
  | { name: "off" }
  | { name: "unavailable"; reason: string }
  | { name: "registering" }
  | { name: "registered"; devices: number; at: number }
  | { name: "failed"; error: string };

export interface PushRegistrationResult {
  ok: boolean;
  registered: number;
  failed: number;
  state: PushRegistrationState;
}

export interface DecryptedPushNotification {
  kind: "approval" | "finished" | "failed" | "message";
  hostId: string;
  hostName?: string;
  sessionId: string;
  title: string;
  preview: string;
  at: number;
  targetDeviceId?: string;
}

const DEFAULT_BUNDLE_ID = "dev.pipi.app";
let bridgeOverride: PushBridge | null | undefined;
let nativeExtraLoading: Promise<Record<string, unknown> | undefined> | undefined;

async function nativeExtra(): Promise<Record<string, unknown> | undefined> {
  nativeExtraLoading ??= import("nsh-extra").then((module) => module as unknown as Record<string, unknown>).catch(() => undefined);
  return nativeExtraLoading;
}
let state: PushRegistrationState = { name: "off" };
const listeners = new Set<(state: PushRegistrationState) => void>();
let activeSync: Promise<PushRegistrationResult> | undefined;
let lastFingerprint = "";
let watchedBridge: PushBridge | undefined;
let refreshContext: { account: CloudAccount; hosts: readonly SavedHost[]; options: { force?: boolean; bundleId?: string; sandbox?: boolean } } | undefined;

const emitState = (next: PushRegistrationState) => {
  state = next;
  for (const listener of listeners) listener(next);
};

export const pushRegistrationState = () => state;

export function onPushRegistrationState(listener: (state: PushRegistrationState) => void): () => void {
  listeners.add(listener);
  listener(state);
  return () => listeners.delete(listener);
}

/** Test/native integration hook. `null` forces unavailable; `undefined` restores auto-detection. */
export function configurePushBridgeForTests(bridge: PushBridge | null | undefined) {
  bridgeOverride = bridge;
  watchedBridge = undefined;
  refreshContext = undefined;
  emitState({ name: "off" });
  lastFingerprint = "";
}

function hexToken(value: unknown): string | undefined {
  if (!value) return undefined;
  if (typeof value === "object" && !(value instanceof Uint8Array) && "token" in value) {
    return hexToken((value as { token?: unknown }).token);
  }
  if (typeof value === "string") {
    const clean = value.trim().toLowerCase();
    return /^[0-9a-f]{64,256}$/.test(clean) ? clean : undefined;
  }
  if (value instanceof Uint8Array && value.length >= 32 && value.length <= 128) {
    return [...value].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  }
  return undefined;
}

async function detectedBridge(): Promise<PushBridge | undefined> {
  if (bridgeOverride !== undefined) return bridgeOverride ?? undefined;
  // The optional official `nsh-extra` module wins; host embeddings may still
  // expose the older global bridge spellings below it. Desktop runtimes without
  // the module simply fall through — the dynamic import failure is expected.
  const nativePush = (await nativeExtra())?.Push;
  if (nativePush && typeof nativePush === "object") return nativePush as PushBridge;
  const globe = globalThis as Record<string, unknown>;
  for (const key of ["__nshExtraPush", "__nshPush", "Push", "PushNotifications", "RemoteNotifications"]) {
    const value = globe[key];
    if (value && typeof value === "object") return value as PushBridge;
  }
  const extra = globe.nshExtra as Record<string, unknown> | undefined;
  for (const key of ["Push", "push"]) {
    const value = extra?.[key];
    if (value && typeof value === "object") return value as PushBridge;
  }
  const notifications = globe.Notifications as PushBridge | undefined;
  if (notifications && typeof notifications === "object") return notifications;
  return undefined;
}

/** A native token rotation re-registers the same host device ids without user action. */
function watchTokenRefresh(bridge: PushBridge | undefined) {
  if (!bridge || watchedBridge === bridge) return;
  watchedBridge = bridge;
  const listener = (value: unknown) => {
    const token = hexToken(value);
    const context = refreshContext;
    if (!token || !context) return;
    queueMicrotask(() => {
      if (refreshContext !== context) return;
      void syncPushRegistration(context.account, context.hosts, { ...context.options, force: true }).catch(() => undefined);
    });
  };
  try {
    if (typeof bridge.onToken === "function") bridge.onToken(listener);
    else if (typeof bridge.addEventListener === "function") bridge.addEventListener("token", listener);
    else if (typeof bridge.on === "function") bridge.on("token", (value) => listener(value));
  } catch {
    // Token refresh is an enhancement; the initial registration still stands.
  }
}

/** Subscribes to the optional native push module's normalized events; returns a no-op without it. */
export function onPushEvent(event: "token" | "notification" | "press" | "background", listener: (value: unknown) => void): () => void {
  // An explicitly injected/native-global bridge subscribes synchronously; only
  // the optional packaged module needs the asynchronous dynamic-import path.
  if (bridgeOverride !== undefined) {
    const bridge = bridgeOverride ?? undefined;
    return bridge ? subscribePushEvent(bridge, event, listener) : () => {};
  }
  let disposed = false;
  let cleanup: () => void = () => {};
  void detectedBridge().then((bridge) => {
    if (!bridge || disposed) return;
    cleanup = subscribePushEvent(bridge, event, listener);
  });
  return () => {
    disposed = true;
    cleanup();
  };
}

function subscribePushEvent(bridge: PushBridge, event: "token" | "notification" | "press" | "background", listener: (value: unknown) => void): () => void {
  try {
    if (typeof bridge.on === "function") {
      const off = bridge.on(event, listener);
      return typeof off === "function" ? off : () => {};
    }
    if (event === "token" && typeof bridge.onToken === "function") {
      bridge.onToken((value) => listener(value));
      return () => {};
    }
    if (typeof bridge.addEventListener === "function") {
      bridge.addEventListener(event, listener);
      return () => {};
    }
  } catch {}
  return () => {};
}

export async function acquireApnsToken(): Promise<string | undefined> {
  const bridge = await detectedBridge();
  if (!bridge) return undefined;
  try {
    if (typeof bridge.available === "function" && !(await bridge.available())) return undefined;
    if (typeof bridge.register === "function") {
      const registered = await bridge.register();
      const direct = hexToken(registered);
      if (direct) return direct;
      return hexToken(typeof bridge.token === "function" ? await bridge.token() : undefined);
    }
    const value = typeof bridge.requestToken === "function"
      ? await bridge.requestToken()
      : typeof bridge.registerForRemoteNotifications === "function"
        ? await bridge.registerForRemoteNotifications()
        : typeof bridge.getToken === "function"
          ? await bridge.getToken()
          : typeof bridge.token === "function"
            ? await bridge.token()
            : await bridge.tokenValue;
    return hexToken(value);
  } catch {
    return undefined;
  }
}

async function postPush(account: CloudAccount, path: string, body: Record<string, unknown>) {
  const response = await fetch(`${account.url.replace(/\/+$/, "")}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${account.token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  let data: Record<string, unknown> = {};
  try {
    data = await response.json() as Record<string, unknown>;
  } catch {}
  if (!response.ok) {
    const message = typeof data.message === "string" ? data.message : typeof data.error === "string" ? data.error : `HTTP ${response.status}`;
    throw new Error(message);
  }
  return data;
}

/** Registers one paired-device APNs token at the relay. */
export async function registerPushToken(account: CloudAccount, registration: {
  deviceId: string;
  pushToken: string;
  hostIds?: string[];
  bundleId?: string;
  sandbox?: boolean;
}) {
  return postPush(account, "/v1/push/register", {
    deviceId: registration.deviceId,
    platform: "ios",
    pushToken: registration.pushToken,
    bundleId: registration.bundleId ?? DEFAULT_BUNDLE_ID,
    sandbox: Boolean(registration.sandbox),
    ...(registration.hostIds ? { hostIds: registration.hostIds.slice(0, 20) } : {}),
  });
}

/** Removes one paired-device registration at the relay (sign-out / forget-computer). */
export async function unregisterPushToken(account: CloudAccount, deviceId: string) {
  return postPush(account, "/v1/push/unregister", { deviceId });
}

/**
 * Registers every host-local device id this phone holds. APNs is app-wide but
 * pipi's E2EE device key is host-scoped, so each paired host's device id gets
 * its own registration row carrying the same APNs token.
 */
export function syncPushRegistration(account: CloudAccount | undefined, hosts: readonly SavedHost[], options: { force?: boolean; bundleId?: string; sandbox?: boolean } = {}): Promise<PushRegistrationResult> {
  const deviceIds = [...new Set(hosts.map((host) => host.deviceId).filter((id): id is string => typeof id === "string" && /^[A-Za-z0-9_-]{3,96}$/.test(id)))].sort();
  const fingerprint = account && deviceIds.length ? `${account.url}\n${deviceIds.join(",")}\n${options.sandbox ? "s" : "p"}` : "";
  if (!options.force && fingerprint && fingerprint === lastFingerprint && state.name === "registered") return Promise.resolve({ ok: true, registered: 0, failed: 0, state });
  if (activeSync) return activeSync;
  activeSync = (async () => {
    if (!account || !deviceIds.length) {
      emitState({ name: "off" });
      lastFingerprint = "";
      return { ok: true, registered: 0, failed: 0, state };
    }
    refreshContext = { account, hosts: hosts.slice(), options: { ...options, force: undefined } };
    watchTokenRefresh(await detectedBridge());
    emitState({ name: "registering" });
    const token = await acquireApnsToken();
    if (!token) {
      const next: PushRegistrationState = { name: "unavailable", reason: "APNs is unavailable in this runtime" };
      emitState(next);
      return { ok: false, registered: 0, failed: deviceIds.length, state: next };
    }
    let registered = 0;
    let failed = 0;
    let firstError = "";
    for (const deviceId of deviceIds) {
      const host = hosts.find((entry) => entry.deviceId === deviceId);
      try {
        await registerPushToken(account, {
          deviceId,
          pushToken: token,
          hostIds: host ? [host.id] : [],
          bundleId: options.bundleId,
          sandbox: options.sandbox,
        });
        registered++;
      } catch (error) {
        failed++;
        firstError ||= error instanceof Error ? error.message : String(error);
      }
    }
    const next: PushRegistrationState = failed === 0
      ? { name: "registered", devices: registered, at: Date.now() }
      : { name: "failed", error: firstError || "Push registration failed" };
    emitState(next);
    if (!failed) lastFingerprint = fingerprint;
    return { ok: failed === 0, registered, failed, state: next };
  })().finally(() => {
    activeSync = undefined;
  });
  return activeSync;
}

/** Opens the encrypted `pipi` object carried inside an APNs remote-notification payload. */
export async function handleEncryptedPushNotification(rawPayload: unknown): Promise<DecryptedPushNotification> {
  const root = rawPayload && typeof rawPayload === "object" ? rawPayload as Record<string, unknown> : {};
  const pipi = root.pipi && typeof root.pipi === "object" ? root.pipi as Record<string, unknown> : root;
  const hostId = typeof pipi.hostId === "string" ? pipi.hostId : "";
  const ciphertext = typeof pipi.ciphertext === "string" ? pipi.ciphertext : "";
  const targetDeviceId = typeof pipi.deviceId === "string" ? pipi.deviceId : undefined;
  if (!hostId || !ciphertext) throw new TypeError("push notification has no encrypted pipi payload");
  const deviceKey = await getHostKey(hostId);
  if (!deviceKey) throw new TypeError("this phone is not paired with the notifying computer");
  const payload = await unsealPushPayload(deviceKey, ciphertext);
  if (payload.hostId !== hostId) throw new TypeError("push payload host does not match its routing host");
  return {
    kind: payload.kind,
    hostId,
    hostName: payload.hostName || undefined,
    sessionId: payload.sessionId,
    title: payload.title ?? "",
    preview: payload.preview ?? "",
    at: payload.at,
    ...(targetDeviceId ? { targetDeviceId } : {}),
  };
}

/**
 * Routes a decrypted notification to its owning host and session. Callbacks
 * are injected so this module stays runtime-neutral and the same behavior is
 * directly testable in Node.
 */
export async function routePushNotification(rawPayload: unknown, actions: {
  switchHost(hostId: string): void | Promise<void>;
  openDaemonSession(sessionId: string): void | Promise<void>;
  noteHostAttention?(hostId: string, kind: DecryptedPushNotification["kind"]): void;
}): Promise<DecryptedPushNotification> {
  const notification = await handleEncryptedPushNotification(rawPayload);
  actions.noteHostAttention?.(notification.hostId, notification.kind);
  await actions.switchHost(notification.hostId);
  await actions.openDaemonSession(notification.sessionId);
  return notification;
}
