import { env } from "../lib/env";
import { tr } from "../lib/i18n";
import {
  cloudEndpointCandidates,
  normalizeCloudEndpoint,
  raceCloudEndpoints as raceEndpoints,
  splitCloudEndpoints,
  type CloudEndpointRace,
  type CloudEndpointRaceOptions,
} from "../sidecar/cloud-race.mjs";

/**
 * The account side of pipi's cloud (`cloud/server.mjs`): signing in with a
 * code sent by email or a self-hosted access secret, single-use QR invites,
 * and the list of computers on the account. Used the same way by the desktop
 * app (which links this computer to the account) and the phone (which finds it
 * there). Nothing an agent says goes through these calls, or through the cloud
 * unencrypted at all: see `docs/remote.md`.
 */

/**
 * The cloud a fresh install offers to sign in to. Empty until a deployment
 * exists: the sign-in form then asks for the server. Set it to the
 * deployment's URL (`https://…`) when there is one; `PIPI_CLOUD_URL` overrides
 * it on desktops.
 */
export const BUILT_IN_CLOUD_URL = "";
/** Built-in regional endpoints of a deployment, fastest-first only after `raceCloudEndpoints` probes them. Empty in this source tree. */
export const CLOUD_ENDPOINTS: string[] = [];

/** Comma-separated alternates from `PIPI_CLOUD_URLS` (a Hong Kong box, a Cloudflare edge, …), normalized and de-duplicated. */
export function envCloudEndpoints(): string[] {
  return splitCloudEndpoints(env("PIPI_CLOUD_URLS") ?? "");
}

/** The relay URL first offered, and every configured alternate after it. `PIPI_CLOUD_URL` remains the explicit manual choice and always leads. */
export function configuredCloudEndpoints(): string[] {
  return cloudEndpointCandidates(env("PIPI_CLOUD_URL"), [...envCloudEndpoints(), ...CLOUD_ENDPOINTS, BUILT_IN_CLOUD_URL]);
}

export const defaultCloudUrl = () => normalizeCloudUrl(env("PIPI_CLOUD_URL") ?? configuredCloudEndpoints()[0] ?? BUILT_IN_CLOUD_URL);

/** A server as typed (`cloud.example.com`, `http://192.168.1.5:8787/`, `wss://relay.example.com`) as the HTTP(S) URL requests go to; `""` when it is not one. */
export function normalizeCloudUrl(input: string): string {
  return normalizeCloudEndpoint(input);
}

/** Races relay candidates by `/healthz` latency and availability, caching the fastest healthy node briefly. */
export async function raceCloudEndpoints(urls: string[] | string, options?: CloudEndpointRaceOptions): Promise<CloudEndpointRace> {
  return raceEndpoints(urls, options);
}

export type AuthMode = "secret" | "email";

export type ServerInfo = {
  ok: boolean;
  authModes: AuthMode[];
  service?: string;
  region?: string;
  version?: string;
  capabilities?: string[];
  endpoints?: Array<{ region?: string; url: string; self?: boolean }>;
  error?: string;
};

export interface CloudAccount {
  /** The server signed in to. */
  url: string;
  token: string;
  email: string;
}

/** A computer on the account, as the cloud knows it now. */
export interface CloudHost {
  id: string;
  name: string;
  platform: string;
  /** `desktop` for the app, `headless` for a daemon, `mobile` for a phone-shaped peer. */
  role?: "desktop" | "headless" | "mobile";
  capabilities?: string[];
  online: boolean;
  /** Its `host:port`s on its local network, for a device that happens to be on the same one. */
  addresses: string[];
  lastSeenAt: number;
}

/** A sign-in on the account (`GET /v1/sessions`): the devices that hold a cloud token. `id` is opaque to anyone off the account. */
export interface CloudSession {
  id: string;
  label: string;
  platform: string;
  createdAt: number;
  lastUsedAt: number;
  /** This device's own sign-in. */
  current: boolean;
}

/** A refusal of the cloud's, by its code: `bad_email`, `not_allowed`, `slow_down`, `mail_failed`, `expired`, `wrong_code`, `wrong_secret`, `not_enabled`, `invalid_invite`, `not_found`, `unauthorized`, or `unreachable`. */
export class CloudError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "CloudError";
  }
}

async function call<T>(url: string, method: string, route: string, body?: unknown, token?: string): Promise<T> {
  let response: Response;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 15_000);
  try {
    response = await fetch(`${url}${route}`, {
      method,
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: abort.signal,
      cache: "no-store",
    });
  } catch {
    throw new CloudError("unreachable", "The server could not be reached");
  } finally {
    clearTimeout(timer);
  }
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    throw new CloudError("unreachable", "The server gave an answer that could not be read");
  }
  if (!response.ok) {
    const failure = (parsed ?? {}) as { error?: string; message?: string };
    throw new CloudError(failure.error || "unreachable", failure.message || `The server answered ${response.status}`);
  }
  return parsed as T;
}

/** Probes `GET /healthz` to learn whether the relay is reachable and which sign-in modes it supports. */
export async function fetchServerInfo(url: string): Promise<ServerInfo> {
  const normalized = normalizeCloudUrl(url);
  if (!normalized) return { ok: false, authModes: ["email"], error: "Invalid server URL" };
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 8_000);
  try {
    const response = await fetch(`${normalized}/healthz`, { signal: abort.signal, cache: "no-store" });
    if (!response.ok) {
      return { ok: false, authModes: ["email"], error: `The server answered ${response.status}` };
    }
    const parsed = (await response.json()) as { ok?: boolean; service?: unknown; authModes?: unknown; region?: unknown; version?: unknown; capabilities?: unknown; endpoints?: unknown };
    const modes = Array.isArray(parsed?.authModes)
      ? parsed.authModes.filter((mode): mode is AuthMode => mode === "secret" || mode === "email")
      : [];
    const endpoints = Array.isArray(parsed?.endpoints)
      ? parsed.endpoints.flatMap((entry) => {
          if (!entry || typeof entry !== "object" || typeof (entry as { url?: unknown }).url !== "string") return [];
          const record = entry as { url: string; region?: unknown; self?: unknown };
          return [{ url: record.url, ...(typeof record.region === "string" ? { region: record.region } : {}), ...(record.self === true ? { self: true } : {}) }];
        })
      : undefined;
    return {
      ok: parsed?.ok !== false,
      authModes: modes.length ? modes : ["email"],
      ...(typeof parsed?.service === "string" ? { service: parsed.service } : {}),
      ...(typeof parsed?.region === "string" ? { region: parsed.region } : {}),
      ...(typeof parsed?.version === "string" ? { version: parsed.version } : {}),
      ...(Array.isArray(parsed?.capabilities) ? { capabilities: parsed.capabilities.filter((entry): entry is string => typeof entry === "string") } : {}),
      ...(endpoints ? { endpoints } : {}),
    };
  } catch (error) {
    return {
      ok: false,
      authModes: ["email"],
      error: error instanceof Error ? error.message : "The server could not be reached",
    };
  } finally {
    clearTimeout(timer);
  }
}

/** Asks the cloud to email a sign-in code to `email`. */
export async function startSignIn(url: string, email: string): Promise<void> {
  await call(url, "POST", "/v1/auth/start", { email });
}

/** Trades the emailed code for a sign-in on this device. */
export async function verifySignIn(url: string, email: string, code: string, device: { name: string; platform: string }): Promise<CloudAccount> {
  const result = await call<{ token: string; account: { email: string } }>(url, "POST", "/v1/auth/verify", { email, code, device });
  return { url, token: result.token, email: result.account.email };
}

/** Signs in to a self-hosted relay using its shared access secret (`PIPI_CLOUD_SECRET`). */
export async function signInWithSecret(url: string, secret: string, device: { name: string; platform: string }): Promise<CloudAccount> {
  const result = await call<{ token: string; email?: string; account?: { email: string } }>(url, "POST", "/v1/auth/secret", { secret, device });
  return { url, token: result.token, email: result.account?.email ?? result.email ?? "owner@self-hosted" };
}

/** Mints a single-use, short-lived invite token so another device can join this relay in one QR scan. */
export async function createRelayInvite(account: CloudAccount): Promise<{ invite: string; expiresAt: number }> {
  const result = await call<{ invite: string; expiresAt: number }>(account.url, "POST", "/v1/auth/invite", {}, account.token);
  return { invite: result.invite, expiresAt: result.expiresAt };
}

/** Trades a single-use relay invite token for a per-device sign-in on this device. */
export async function redeemRelayInvite(url: string, invite: string, device: { name: string; platform: string }): Promise<CloudAccount> {
  const result = await call<{ token: string; email?: string; account?: { email: string } }>(url, "POST", "/v1/auth/redeem", { invite, device });
  return { url, token: result.token, email: result.account?.email ?? result.email ?? "" };
}

/** The account's computers, those connected first. */
export async function listHosts(account: CloudAccount): Promise<CloudHost[]> {
  return (await call<{ hosts: CloudHost[] }>(account.url, "GET", "/v1/hosts", undefined, account.token)).hosts;
}

/** Takes a computer off the account (it can link itself again by signing in). */
export async function removeHost(account: CloudAccount, hostId: string): Promise<void> {
  await call(account.url, "DELETE", `/v1/hosts/${encodeURIComponent(hostId)}`, undefined, account.token);
}

/** The account's sign-ins, this device's first. */
export async function listSessions(account: CloudAccount): Promise<CloudSession[]> {
  return (await call<{ sessions: CloudSession[] }>(account.url, "GET", "/v1/sessions", undefined, account.token)).sessions;
}

/** Ends another device's sign-in: its token and the connections it opened die at once. */
export async function revokeSession(account: CloudAccount, sessionId: string): Promise<void> {
  await call(account.url, "DELETE", `/v1/sessions/${encodeURIComponent(sessionId)}`, undefined, account.token);
}

/** Ends this device's sign-in. Best effort: the token is forgotten here either way. */
export async function signOut(account: CloudAccount): Promise<void> {
  await call(account.url, "POST", "/v1/auth/signout", {}, account.token).catch(() => undefined);
}

// ── Delegated trust directory ─────────────────────────────────────────────────────

export interface TrustDirectoryEntry {
  hostId: string;
  publicKey: string;
  name?: string;
  platform?: string;
  role?: "desktop" | "headless" | "mobile";
  updatedAt?: number;
  certificate?: unknown;
}
export interface TrustDirectoryDevice {
  deviceId: string;
  grant: unknown;
  updatedAt?: number;
}
export interface TrustDirectory {
  anchor?: unknown;
  hosts: TrustDirectoryEntry[];
  devices: TrustDirectoryDevice[];
}

/** Reads the account's delegated trust directory. It contains public keys and signed certificates only. */
export async function fetchTrustDirectory(account: CloudAccount): Promise<TrustDirectory> {
  const result = await call<Partial<TrustDirectory>>(account.url, "GET", "/v1/trust/directory", undefined, account.token);
  return {
    ...(result.anchor ? { anchor: result.anchor } : {}),
    hosts: Array.isArray(result.hosts) ? result.hosts : [],
    devices: Array.isArray(result.devices) ? result.devices : [],
  };
}

/** Publishes a signed public device grant (never private key material) for account recovery/discovery. */
export async function publishTrustDeviceGrant(account: CloudAccount, grant: unknown): Promise<void> {
  await call(account.url, "PUT", "/v1/trust/device", { grant }, account.token);
}

// ── Offline push ──────────────────────────────────────────────────────────────────

export interface PushRegistrationRequest {
  deviceId: string;
  hostIds?: string[];
  platform: "ios";
  pushToken: string;
  bundleId: string;
  sandbox?: boolean;
}

export interface PushRegistration {
  deviceId: string;
  platform: "ios";
  bundleId: string;
  sandbox: boolean;
  hostIds: string[];
  createdAt: number;
  updatedAt: number;
}

export interface EncryptedPushRequest {
  targetDeviceId: string;
  hostId: string;
  /** The host may authenticate with its host key instead of a bearer token (`sendEncryptedPush` then takes `{ url }`). */
  hostKey?: string;
  collapseId?: string;
  threadId?: string;
  priority?: 5 | 10;
  badge?: number;
  encryptedPayload: string;
  mutableContent?: boolean;
}

/** Registers this iOS device's APNs token on the relay. The token wakes the device; it is not a key to message contents. */
export async function registerPushToken(account: CloudAccount, registration: PushRegistrationRequest): Promise<PushRegistration> {
  return (await call<{ registration: PushRegistration }>(account.url, "POST", "/v1/push/register", registration, account.token)).registration;
}

/** Removes this device's APNs token; after this the relay has nothing to wake it with. */
export async function unregisterPushToken(account: CloudAccount, deviceId: string): Promise<void> {
  await call(account.url, "DELETE", `/v1/push/register/${encodeURIComponent(deviceId)}`, undefined, account.token);
}

/**
 * Sends one already-sealed push envelope. Account-authenticated callers pass a
 * `CloudAccount`; a headless host may instead pass `{ url }` and put `hostId` +
 * `hostKey` in the body, which the relay verifies against the host key hash.
 */
export async function sendEncryptedPush(cloud: Pick<CloudAccount, "url"> & Partial<Pick<CloudAccount, "token">>, body: EncryptedPushRequest): Promise<{ ok: boolean; apnsStatus: number; dryRun?: boolean }> {
  return call(cloud.url, "POST", "/v1/push/send", body, cloud.token);
}

/** What a refusal of the cloud's means. */
export function describeCloudError(error: unknown): string {
  const code = error instanceof CloudError ? error.code : "unreachable";
  switch (code) {
    case "bad_email":
      return tr("That does not look like an email address.", "这不像一个邮箱地址。");
    case "not_allowed":
      return tr("This server does not take sign-ins from that address.", "该服务器不接受这个邮箱登录。");
    case "slow_down":
      return tr("Too many tries. Wait a while and try again.", "尝试次数过多，请稍后再试。");
    case "mail_failed":
      return tr("The code could not be sent. Try again.", "验证码发送失败，请重试。");
    case "expired":
      return tr("That code has expired. Ask for a new one.", "验证码已过期，请重新获取。");
    case "wrong_code":
      return tr("That code is not right.", "验证码不正确。");
    case "wrong_secret":
      return tr("That access secret is not right.", "访问密钥不正确。");
    case "not_enabled":
      return tr("This server does not support access secret sign-in.", "该服务器未启用访问密钥登录。");
    case "invalid_invite":
      return tr("That relay invite is invalid or has expired.", "中继邀请码无效或已过期。");
    case "not_found":
      return tr("That is no longer on your account.", "它已不在你的账号下。");
    case "unauthorized":
      return tr("Your sign-in has ended. Sign in again.", "登录已失效，请重新登录。");
    case "push_not_configured":
      return tr("This relay is not configured for Apple push notifications.", "该中继尚未配置 Apple 推送。");
    case "push_unregistered":
      return tr("That device's push token is no longer valid.", "该设备的推送令牌已失效。");
    case "push_failed":
      return tr("The push service could not deliver the notification.", "推送服务暂时无法投递通知。");
    case "bad_push_token":
    case "bad_device":
    case "bad_bundle":
    case "bad_encrypted_payload":
      return tr("That push registration is invalid.", "推送注册信息无效。");
    default:
      return tr("The server could not be reached.", "无法连接服务器。");
  }
}
