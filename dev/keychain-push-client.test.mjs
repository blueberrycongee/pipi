// Stage 3 client-side secret migration and encrypted push acceptance.
//
//   node --test dev/keychain-push-client.test.mjs
import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { sealPushPayload } from "../sidecar/push-crypto.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// `remote/*.ts` is authored extensionless for nsh's bundler. Node's native
// type stripping does not apply extensionless ESM resolution, so these tests
// execute a byte-identical temporary copy with only that one specifier made
// explicit; both modules still share one keychain instance.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-stage3-push-"));
fs.mkdirSync(path.join(scratch, "remote"), { recursive: true });
fs.copyFileSync(path.join(root, "remote/keychain.ts"), path.join(scratch, "remote/keychain.ts"));
const pushSource = fs.readFileSync(path.join(root, "remote/push.ts"), "utf8")
  .replace('from "./keychain"', 'from "./keychain.ts"')
  .replace('from "../sidecar/push-crypto.mjs"', `from "${pathToFileURL(path.join(root, "sidecar/push-crypto.mjs")).href}"`)
    .replace('import { Push as NativePush } from "nsh-extra";', "const NativePush = undefined;");
fs.writeFileSync(path.join(scratch, "remote/push.ts"), pushSource);
const keychain = await import(pathToFileURL(path.join(scratch, "remote/keychain.ts")).href);
const push = await import(pathToFileURL(path.join(scratch, "remote/push.ts")).href);
const {
  configureKeychainBridgeForTests,
  configureKeychainStorage,
  getCloudToken,
  getHostKey,
  keychainStorageTier,
  migrateRemoteSecrets,
  resetKeychainForTests,
  serializeRemoteStored,
  setHostKey,
} = keychain;
const {
  acquireApnsToken,
  configurePushBridgeForTests,
  handleEncryptedPushNotification,
  routePushNotification,
  syncPushRegistration,
  unregisterPushToken,
} = push;

function memoryStorage() {
  const map = new Map();
  return {
    map,
    async getItem(key) { return map.get(key); },
    async setItem(key, value) { map.set(key, value); },
    async removeItem(key) { map.delete(key); },
  };
}

function freshKeychain(storage = memoryStorage()) {
  configureKeychainStorage(storage);
  configureKeychainBridgeForTests(null);
  resetKeychainForTests();
  return storage;
}

test("legacy plaintext host keys and cloud tokens migrate into secret storage and leave only metadata behind", async () => {
  const storage = freshKeychain();
  const legacy = {
    cloudUrl: "https://relay.example.com",
    cloud: { url: "https://relay.example.com", token: "cloud-secret-token", email: "pip@example.com" },
    hosts: [{ id: "h_one", name: "Mac", platform: "darwin", addresses: ["192.168.1.8:47600"], deviceId: "phone-one", deviceKey: "host-secret-key" }],
    lastHostId: "h_one",
  };
  const migrated = await migrateRemoteSecrets(legacy);
  assert.equal(migrated.stored.hosts[0].deviceKey, "host-secret-key");
  assert.equal(migrated.stored.cloud.token, "cloud-secret-token");
  assert.equal(await getHostKey("h_one"), "host-secret-key");
  assert.equal(await getCloudToken("https://relay.example.com"), "cloud-secret-token");

  const serialized = serializeRemoteStored(migrated.stored);
  const raw = JSON.stringify(serialized);
  assert.equal(raw.includes("host-secret-key"), false);
  assert.equal(raw.includes("cloud-secret-token"), false);
  assert.equal(serialized.hosts[0].name, "Mac");
  assert.equal(serialized.cloud.email, "pip@example.com");
  assert.equal(storage.map.get("pipi.remote.secrets.v1").includes("host-secret-key"), true);
});

test("a native keychain bridge is used when present and honestly reported as the keychain tier", async () => {
  const storage = freshKeychain();
  const native = new Map();
  configureKeychainBridgeForTests({
    getItem: (key) => native.get(key),
    setItem: (key, value) => void native.set(key, value),
    removeItem: (key) => void native.delete(key),
  });
  assert.equal(keychainStorageTier(), "keychain");
  await setHostKey("h_native", "native-secret");
  assert.equal(native.get("pipi.host.h_native.device-key"), "native-secret");
  assert.equal(await getHostKey("h_native"), "native-secret");
  assert.equal(storage.map.size, 0, "native tier does not duplicate the secret in fallback storage");
  configureKeychainBridgeForTests(null);
  assert.equal(keychainStorageTier(), "fallback");
});

test("APNs token registration, per-host device registration, and unregister use the relay contract", async () => {
  freshKeychain();
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, authorization: req.headers.authorization, body: JSON.parse(body || "{}") });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const url = `http://127.0.0.1:${server.address().port}`;
    const account = { url, token: "cloud-token", email: "pip@example.com" };
    let tokenListener;
    let currentToken = "a".repeat(64);
    configurePushBridgeForTests({ requestToken: () => currentToken, onToken: (listener) => (tokenListener = listener) });
    assert.equal(await acquireApnsToken(), "a".repeat(64));
    const hosts = [
      { id: "h_mac", deviceId: "dev-mac", deviceKey: "key-mac" },
      { id: "h_windows", deviceId: "dev-windows", deviceKey: "key-windows" },
    ];
    const result = await syncPushRegistration(account, hosts, { force: true, bundleId: "dev.pipi.app" });
    assert.equal(result.ok, true);
    assert.equal(result.registered, 2);
    assert.equal(result.state.name, "registered");
    assert.deepEqual(seen.map((entry) => entry.url), ["/v1/push/register", "/v1/push/register"]);
    assert.equal(seen[0].authorization, "Bearer cloud-token");
    assert.equal(seen[0].body.platform, "ios");
    assert.equal(seen[0].body.pushToken, "a".repeat(64));
    assert.equal(seen[0].body.bundleId, "dev.pipi.app");
    assert.deepEqual(seen.map((entry) => entry.body.deviceId).sort(), ["dev-mac", "dev-windows"]);

    // APNs rotates device tokens; the bridge listener re-registers without user action.
    currentToken = "b".repeat(64);
    tokenListener("b".repeat(64));
    for (let spins = 0; spins < 100 && seen.filter((entry) => entry.url === "/v1/push/register").length < 4; spins++) await new Promise((resolve) => setTimeout(resolve, 10));
    const rotated = seen.filter((entry) => entry.url === "/v1/push/register" && entry.body.pushToken === "b".repeat(64));
    assert.equal(rotated.length, 2);

    await unregisterPushToken(account, "dev-mac");
    assert.equal(seen.at(-1).url, "/v1/push/unregister");
    assert.equal(seen.at(-1).body.deviceId, "dev-mac");
  } finally {
    server.close();
    configurePushBridgeForTests(undefined);
  }
});

test("an encrypted APNs payload opens with the right host key and routes cross-host to its session", async () => {
  freshKeychain();
  const macKey = new Uint8Array(32).fill(7);
  const windowsKey = new Uint8Array(32).fill(9);
  const encode = (bytes) => Buffer.from(bytes).toString("base64url");
  await setHostKey("h_mac", encode(macKey));
  await setHostKey("h_windows", encode(windowsKey));

  const ciphertext = await sealPushPayload(windowsKey, {
    kind: "approval",
    hostId: "h_windows",
    hostName: "Windows Box",
    sessionId: "s_approval",
    title: "Database migration",
        at: 1777777777777,
  });
  const raw = { aps: { alert: { title: "pipi" } }, pipi: { v: 1, hostId: "h_windows", deviceId: "dev-windows", ciphertext } };
  const decrypted = await handleEncryptedPushNotification(raw);
  assert.equal(decrypted.kind, "approval");
  assert.equal(decrypted.hostId, "h_windows");
  assert.equal(decrypted.sessionId, "s_approval");
  assert.equal(decrypted.title, "Database migration");

  const calls = [];
  const routed = await routePushNotification(raw, {
    noteHostAttention: (hostId, kind) => calls.push(["attention", hostId, kind]),
    switchHost: (hostId) => calls.push(["host", hostId]),
    openDaemonSession: (sessionId) => calls.push(["session", sessionId]),
  });
  assert.equal(routed.sessionId, "s_approval");
  assert.deepEqual(calls, [["attention", "h_windows", "approval"], ["host", "h_windows"], ["session", "s_approval"]]);
  await assert.rejects(() => handleEncryptedPushNotification({ pipi: { hostId: "h_mac", ciphertext } }), /could not be opened|not paired/);
});
