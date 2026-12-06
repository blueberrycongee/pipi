/**
 * Key-value secret storage for host device keys and cloud sign-in tokens.
 *
 * On iOS the nsh runtime can expose a Keychain bridge on the global object;
 * headless and older runtimes fall back to a separate storage namespace so the
 * ordinary remote document never carries plaintext secrets again. The tier is
 * explicit so Settings can be honest about the protection in force.
 */
export interface KeyValueStorage {
  getItem(key: string): Promise<string | null | undefined> | string | null | undefined;
  setItem(key: string, value: string): Promise<void> | void;
  removeItem?(key: string): Promise<void> | void;
}

export interface KeychainOptions {
  service?: string;
  accessGroup?: string;
  accessible?: string;
}

/** `nsh-extra/keychain`'s exact surface, with legacy simple bridge spellings kept for compatibility. */
export interface SecretBridge {
  available?(): Promise<boolean> | boolean;
  getItem?(key: string, options?: KeychainOptions): Promise<string | null | undefined> | string | null | undefined;
  setItem?(key: string, value: string, options?: KeychainOptions): Promise<void> | void;
  removeItem?(key: string, options?: KeychainOptions): Promise<void> | void;
  get?(key: string, options?: KeychainOptions): Promise<string | null | undefined> | string | null | undefined;
  set?(key: string, value: string, options?: KeychainOptions): Promise<void> | void;
  delete?(key: string, options?: KeychainOptions): Promise<void> | void;
  remove?(key: string, options?: KeychainOptions): Promise<void> | void;
}

const FALLBACK_KEY = "pipi.remote.secrets.v1";
const KEYCHAIN_SERVICE = "app.pipi.push";
const KEYCHAIN_ACCESS_GROUP = "group.dev.pipi.app";
const memoryFallback = new Map<string, string>();
let configuredStorage: KeyValueStorage | undefined;
let testBridge: SecretBridge | null | undefined;
let fallbackLoaded = false;
let fallbackWrite: Promise<void> = Promise.resolve();

function candidateBridge(): SecretBridge | undefined {
  if (testBridge !== undefined) return testBridge ?? undefined;
  const globe = globalThis as Record<string, unknown>;
  for (const key of ["__nshExtraKeychain", "__nshKeychain", "__nshSecureStorage", "Keychain", "SecureStorage"]) {
    const value = globe[key];
    if (value && typeof value === "object") return value as SecretBridge;
  }
  const extra = globe.nshExtra as Record<string, unknown> | undefined;
  for (const key of ["Keychain", "keychain"]) {
    const value = extra?.[key];
    if (value && typeof value === "object") return value as SecretBridge;
  }
  const nsh = globe.nsh as Record<string, unknown> | undefined;
  for (const key of ["Keychain", "keychain", "secureStorage"]) {
    const value = nsh?.[key];
    if (value && typeof value === "object") return value as SecretBridge;
  }
  return undefined;
}

function usableBridge(bridge: SecretBridge | undefined): SecretBridge | undefined {
  if (!bridge) return undefined;
  const read = typeof bridge.getItem === "function" || typeof bridge.get === "function";
  const write = typeof bridge.setItem === "function" || typeof bridge.set === "function";
  const erase = typeof bridge.removeItem === "function" || typeof bridge.delete === "function" || typeof bridge.remove === "function";
  return read && write && erase ? bridge : undefined;
}

export function configureKeychainStorage(storage: KeyValueStorage | undefined) {
  configuredStorage = storage;
  fallbackLoaded = false;
}

/** Test hook: pass undefined to restore runtime auto-detection, null to force fallback. */
export function configureKeychainBridgeForTests(bridge: SecretBridge | null | undefined) {
  testBridge = bridge;
}

/** Test hook: reset only the in-memory fallback contents (used with a fresh memory storage). */
export function resetKeychainForTests() {
  memoryFallback.clear();
  fallbackLoaded = false;
  fallbackWrite = Promise.resolve();
}

async function bridgeEnabled(bridge: SecretBridge) {
  if (typeof bridge.available !== "function") return true;
  try {
    return Boolean(await bridge.available());
  } catch {
    return false;
  }
}

const keychainOptions = (): KeychainOptions => ({ service: KEYCHAIN_SERVICE, accessGroup: KEYCHAIN_ACCESS_GROUP });

async function nativeGet(key: string): Promise<string | undefined> {
  const bridge = usableBridge(candidateBridge());
  if (!bridge || !(await bridgeEnabled(bridge))) return undefined;
  const value = typeof bridge.getItem === "function" ? await bridge.getItem(key, keychainOptions()) : await bridge.get?.(key, keychainOptions());
  return typeof value === "string" && value ? value : undefined;
}

async function nativeSet(key: string, value: string): Promise<void> {
  const bridge = usableBridge(candidateBridge());
  if (!bridge || !(await bridgeEnabled(bridge))) throw new Error("Keychain bridge is unavailable");
  const options = { ...keychainOptions(), accessible: "afterFirstUnlockThisDeviceOnly" };
  if (typeof bridge.setItem === "function") await bridge.setItem(key, value, options);
  else await bridge.set?.(key, value, options);
}

async function nativeDelete(key: string): Promise<void> {
  const bridge = usableBridge(candidateBridge());
  if (!bridge || !(await bridgeEnabled(bridge))) return;
  if (typeof bridge.removeItem === "function") await bridge.removeItem(key, keychainOptions());
  else if (typeof bridge.delete === "function") await bridge.delete(key, keychainOptions());
  else await bridge.remove?.(key, keychainOptions());
}

function decodeFallback(raw: string | undefined) {
  if (!raw) return;
  try {
    const parsed = JSON.parse(raw) as { secrets?: Record<string, string> };
    if (!parsed || typeof parsed !== "object" || !parsed.secrets || typeof parsed.secrets !== "object") return;
    for (const [key, value] of Object.entries(parsed.secrets)) if (typeof value === "string") memoryFallback.set(key, value);
  } catch {
    // A corrupt fallback must never lock the user out of pairing again.
  }
}

async function loadFallback() {
  if (fallbackLoaded) return;
  fallbackLoaded = true;
  decodeFallback((await configuredStorage?.getItem(FALLBACK_KEY)) ?? undefined);
}

async function writeFallback() {
  const snapshot = Object.fromEntries(memoryFallback);
  fallbackWrite = fallbackWrite.then(async () => {
    if (!configuredStorage) return;
    if (Object.keys(snapshot).length) await configuredStorage.setItem(FALLBACK_KEY, JSON.stringify({ v: 1, secrets: snapshot }));
    else await configuredStorage.removeItem?.(FALLBACK_KEY);
  });
  await fallbackWrite;
}

async function fallbackGet(key: string): Promise<string | undefined> {
  await loadFallback();
  return memoryFallback.get(key);
}

async function fallbackSet(key: string, value: string) {
  await loadFallback();
  memoryFallback.set(key, value);
  await writeFallback();
}

async function fallbackDelete(key: string) {
  await loadFallback();
  if (memoryFallback.delete(key)) await writeFallback();
}

export function keychainStorageTier(): "keychain" | "fallback" {
  return usableBridge(candidateBridge()) ? "keychain" : "fallback";
}

const hostName = (hostId: string) => `pipi.host.${encodeURIComponent(hostId)}.device-key`;
const cloudName = (url: string) => `pipi.cloud.${encodeURIComponent(url)}.token`;
const delegatedIdentityName = () => "pipi.delegated-device-identity.v1";

async function readSecret(key: string) {
  return (await nativeGet(key)) ?? (await fallbackGet(key));
}

async function writeSecret(key: string, value: string) {
  if (usableBridge(candidateBridge())) {
    await nativeSet(key, value);
    // Delete any fallback copy so upgrading runtime tiers never leaves two truths.
    await fallbackDelete(key);
    return;
  }
  await fallbackSet(key, value);
}

async function deleteSecret(key: string) {
  await nativeDelete(key);
  await fallbackDelete(key);
}

export function setHostKey(hostId: string, key: string) {
  return writeSecret(hostName(hostId), key);
}
export function getHostKey(hostId: string) {
  return readSecret(hostName(hostId));
}
export function deleteHostKey(hostId: string) {
  return deleteSecret(hostName(hostId));
}

export function setCloudToken(url: string, token: string) {
  return writeSecret(cloudName(url), token);
}
export function getCloudToken(url: string) {
  return readSecret(cloudName(url));
}
export function deleteCloudToken(url: string) {
  return deleteSecret(cloudName(url));
}

/** The device's long-lived delegated signing identity: private key only in the secret tier, never the ordinary remote document. */
export function setDelegatedIdentityKey(serialized: string) {
  return writeSecret(delegatedIdentityName(), serialized);
}
export function getDelegatedIdentityKey() {
  return readSecret(delegatedIdentityName());
}
export function deleteDelegatedIdentityKey() {
  return deleteSecret(delegatedIdentityName());
}

export interface StoredHostLike {
  id: string;
  deviceKey?: string;
}
export interface StoredCloudLike {
  url: string;
  token?: string;
}

export interface RemoteStoredLike {
  cloud?: StoredCloudLike;
  cloudUrl?: string;
  hosts?: StoredHostLike[];
  lastHostId?: string;
}

/** The remote document as it is allowed on disk: metadata only, never secrets. */
export function serializeRemoteStored(stored: RemoteStoredLike): RemoteStoredLike {
  return {
    ...stored,
    ...(stored.cloud ? { cloud: { ...stored.cloud, token: undefined } } : {}),
    hosts: (stored.hosts ?? []).map((host) => ({ ...host, deviceKey: undefined })),
  };
}

/**
 * Rehydrate in-memory secrets from the secret store while migrating any legacy
 * plaintext copy. Returns the shape callers have always used (`deviceKey` and
 * `token` present in memory) plus whether the plaintext document needs rewrite.
 */
export async function migrateRemoteSecrets(stored: RemoteStoredLike): Promise<{ stored: RemoteStoredLike; migrated: boolean }> {
  let migrated = false;
  const hosts: StoredHostLike[] = [];
  for (const raw of Array.isArray(stored.hosts) ? stored.hosts : []) {
    if (!raw || typeof raw.id !== "string") continue;
    let key = typeof raw.deviceKey === "string" && raw.deviceKey ? raw.deviceKey : undefined;
    if (!key) key = await getHostKey(raw.id);
    else migrated = true;
    // Re-writing is deliberate: when a native Keychain bridge appears after a
    // fallback release, the same secret moves up a tier and its fallback copy goes.
    if (key) await setHostKey(raw.id, key);
    hosts.push(key ? { ...raw, deviceKey: key } : { ...raw, deviceKey: undefined });
  }

  let cloud = stored.cloud;
  if (cloud && typeof cloud.url === "string") {
    let token = typeof cloud.token === "string" && cloud.token ? cloud.token : undefined;
    if (!token) token = await getCloudToken(cloud.url);
    else migrated = true;
    if (token) await setCloudToken(cloud.url, token);
    cloud = token ? { ...cloud, token } : { ...cloud, token: undefined };
  }
  return { stored: { ...stored, cloud, hosts }, migrated };
}
