// WeChat iLink Bot channel: QR login, long-poll receive, pairing gate, and reply delivery.
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { proxiedFetch } from "./triggers.mjs";
import { materializeMediaCacheBuffer, mediaCacheDirFor } from "./media-cache.mjs";

const DEFAULT_BASE_URL = "https://ilinkai.weixin.qq.com";
const DEFAULT_CDN_URL = "https://novac2c.cdn.weixin.qq.com/c2c";
const CHANNEL_VERSION = "1.0.0";
const ILINK_APP_ID = "bot";
const ILINK_APP_CLIENT_VERSION = String((1 << 16) | (0 << 8) | 0);
const QR_LOGIN_TTL_MS = 5 * 60_000;
const PAIRING_CODE_TTL_MS = 10 * 60_000;
const PAIRING_LOCK_MS = 5 * 60_000;
const PAIRING_MAX_FAILURES = 5;
const PAIRING_HINT_COOLDOWN_MS = 60_000;
const DEDUP_TTL_MS = 300_000;
const TYPING_START = 1;
const TYPING_STOP = 2;
const ITEM_TEXT = 1;
const ITEM_IMAGE = 2;
const ITEM_VOICE = 3;
const ITEM_FILE = 4;
const ITEM_VIDEO = 5;
const MESSAGE_TYPE_BOT = 2;
const MESSAGE_STATE_FINISH = 2;
const UPLOAD_MEDIA_TYPE = { image: 1, video: 2, file: 3, voice: 4 };
const DEFAULT_LONG_POLL_TIMEOUT_MS = 35_000;
const MAX_CONSECUTIVE_FAILURES = 3;
const POLL_BACKOFF_DELAY_MS = 30_000;
const POLL_RETRY_DELAY_MS = 2_000;
const CONFIG_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const CONFIG_CACHE_INITIAL_RETRY_MS = 2_000;
const CONFIG_CACHE_MAX_RETRY_MS = 60 * 60 * 1000;
const LOSSLESS_ID_FIELDS = new Set(["message_id", "msg_id", "svr_id"]);
const MAX_MEDIA_BYTES = 100 * 1024 * 1024;

/**
 * Quote uint64 message identifiers before JSON.parse sees them. This scanner
 * only rewrites actual object properties, never matching text inside JSON strings.
 */
function parseWeixinApiJson(rawText) {
  let output = "";
  let index = 0;
  while (index < rawText.length) {
    if (rawText[index] !== '"') {
      output += rawText[index++];
      continue;
    }

    const stringStart = index;
    index++;
    let escaped = false;
    while (index < rawText.length) {
      const char = rawText[index++];
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') break;
    }
    const stringToken = rawText.slice(stringStart, index);
    output += stringToken;

    let cursor = index;
    while (/\s/.test(rawText[cursor] ?? "")) cursor++;
    if (rawText[cursor] !== ":") continue;

    let key;
    try {
      key = JSON.parse(stringToken);
    } catch {
      continue;
    }
    if (typeof key !== "string" || !LOSSLESS_ID_FIELDS.has(key)) continue;

    output += rawText.slice(index, cursor + 1);
    cursor++;
    while (/\s/.test(rawText[cursor] ?? "")) output += rawText[cursor++];
    const numberStart = cursor;
    if (rawText[cursor] === "-") cursor++;
    while (/\d/.test(rawText[cursor] ?? "")) cursor++;
    if (cursor > numberStart && !(cursor === numberStart + 1 && rawText[numberStart] === "-")) {
      output += `"${rawText.slice(numberStart, cursor)}"`;
      index = cursor;
    } else {
      index = numberStart;
    }
  }
  return JSON.parse(output);
}

function emptyState() {
  return {
    version: 1,
    accountId: null,
    userId: null,
    token: null,
    baseUrl: null,
    boundPersonaId: null,
    pairedPeers: [],
    lastPeerId: null,
    pairing: null,
    contextTokens: {},
    getUpdatesBuf: "",
    seenMessages: {},
    status: "unlinked",
    updatedAt: null,
  };
}

function randomWechatUin() {
  const value = crypto.randomBytes(4).readUInt32BE(0);
  return Buffer.from(String(value), "utf8").toString("base64");
}

function baseInfo() {
  return { channel_version: CHANNEL_VERSION, bot_agent: "pipi/1" };
}

function aesPaddedSize(size) {
  return Math.ceil((size + 1) / 16) * 16;
}

function encryptAes128Ecb(data, key) {
  const cipher = crypto.createCipheriv("aes-128-ecb", key, null);
  return Buffer.concat([cipher.update(data), cipher.final()]);
}

function decryptAes128Ecb(data, key) {
  const decipher = crypto.createDecipheriv("aes-128-ecb", key, null);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}

function parseAesKey(value) {
  if (typeof value !== "string" || !value) return undefined;
  if (/^[0-9a-fA-F]{32}$/.test(value)) return Buffer.from(value, "hex");
  const decoded = Buffer.from(value, "base64");
  if (decoded.length === 16) return decoded;
  if (decoded.length === 32 && /^[0-9a-fA-F]{32}$/.test(decoded.toString("ascii"))) return Buffer.from(decoded.toString("ascii"), "hex");
  return undefined;
}

function pairingCodeEqual(input, expected) {
  const a = Buffer.from(String(input || ""), "utf8");
  const b = Buffer.from(String(expected || ""), "utf8");
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}

function pairingExpired(pairing, at) {
  return !pairing || typeof pairing.code !== "string" || typeof pairing.expiresAt !== "number" || pairing.expiresAt <= at;
}

function timeoutSignal(timeoutMs, parent) {
  const controller = new AbortController();
  let parentAbort;
  if (parent) {
    if (parent.aborted) controller.abort();
    else {
      parentAbort = () => controller.abort();
      parent.addEventListener("abort", parentAbort, { once: true });
    }
  }
  const timer = timeoutMs ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
  timer?.unref?.();
  return {
    signal: controller.signal,
    cleanup() {
      if (timer) clearTimeout(timer);
      if (parentAbort) parent.removeEventListener("abort", parentAbort);
    },
  };
}

function abortableSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("aborted"));
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      cleanup();
      reject(new Error("aborted"));
    };
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isAbort(error) {
  return error instanceof Error && (error.name === "AbortError" || error.message === "aborted");
}

const TRANSIENT_NETWORK_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EPIPE",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENETRESET",
  "ESOCKETTIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
]);

function httpStatusForError(error) {
  if (Number.isFinite(error?.status)) return error.status;
  const match = /\bHTTP (\d{3})\b/.exec(error instanceof Error ? error.message : String(error ?? ""));
  return match ? Number(match[1]) : undefined;
}

function transientSendError(error, seen = new Set()) {
  if (!error || seen.has(error)) return false;
  seen.add(error);
  const status = httpStatusForError(error);
  if (status === 429 || (status >= 500 && status <= 599)) return true;
  if (error instanceof TypeError) return true;
  if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError" || error.message === "aborted")) return true;
  if (error instanceof Error && /fetch failed|socket hang up|network|timed out|timeout|connection/i.test(error.message)) return true;
  if (typeof error.code === "string" && TRANSIENT_NETWORK_CODES.has(error.code)) return true;
  return transientSendError(error.cause, seen);
}

function textFromItems(items) {
  const parts = [];
  for (const item of items ?? []) {
    if (item?.type === ITEM_TEXT && typeof item.text_item?.text === "string") parts.push(item.text_item.text);
    else if (item?.type === ITEM_VOICE && typeof item.voice_item?.text === "string" && item.voice_item.text) parts.push(item.voice_item.text);
  }
  return parts.join("\n").trim();
}

function mediaItems(items) {
  return (items ?? []).filter((item) =>
    (item?.type === ITEM_IMAGE && item.image_item?.media)
    || (item?.type === ITEM_VIDEO && item.video_item?.media)
    || (item?.type === ITEM_FILE && item.file_item?.media)
    || (item?.type === ITEM_VOICE && item.voice_item?.media && !item.voice_item?.text),
  );
}

const EXTENSION_MIME_TYPES = new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".gif", "image/gif"],
  [".mp4", "video/mp4"],
  [".mov", "video/quicktime"],
  [".silk", "audio/silk"],
  [".mp3", "audio/mpeg"],
  [".wav", "audio/wav"],
  [".m4a", "audio/x-m4a"],
  [".ogg", "audio/ogg"],
  [".flac", "audio/flac"],
  [".pdf", "application/pdf"],
  [".txt", "text/plain"],
  [".md", "text/markdown"],
  [".csv", "text/csv"],
  [".json", "application/json"],
  [".zip", "application/zip"],
]);

function mimeTypeForFileName(fileName) {
  return EXTENSION_MIME_TYPES.get(path.extname(String(fileName || "")).toLowerCase());
}

function mimeForMedia(item) {
  if (item?.type === ITEM_IMAGE) return "image/jpeg";
  if (item?.type === ITEM_VIDEO) return "video/mp4";
  if (item?.type === ITEM_VOICE) return "audio/silk";
  return mimeTypeForFileName(item?.file_item?.file_name) ?? "application/octet-stream";
}

function sniffImageMimeType(data) {
  if (!Buffer.isBuffer(data) || data.length < 4) return undefined;
  if (data.length >= 4 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) return "image/png";
  if (data.length >= 4 && data.subarray(0, 4).toString("ascii") === "GIF8") return "image/gif";
  if (data.length >= 12 && data.subarray(0, 4).toString("ascii") === "RIFF" && data.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
  return undefined;
}

function mimeTypeForOutboundMedia(media) {
  const explicit = typeof media?.mimeType === "string" && media.mimeType ? media.mimeType.toLowerCase() : "";
  return explicit || mimeTypeForFileName(media?.name) || mimeTypeForFileName(media?.path) || "application/octet-stream";
}

function outboundMediaKind(media, mimeType) {
  const names = [media?.name, media?.path].map((value) => String(value || "").toLowerCase());
  if (mimeType === "audio/silk" || names.some((name) => name.endsWith(".silk"))) return "voice";
  if (mimeType.startsWith("video/")) return "video";
  if (mimeType.startsWith("image/")) return "image";
  return "file";
}

export function createWeixinChannel(options = {}) {
  const {
    home,
    now = () => Date.now(),
    deliver,
    onStatusChange,
    baseUrl = DEFAULT_BASE_URL,
    cdnUrl = DEFAULT_CDN_URL,
    mediaDownloadTimeoutMs = 30_000,
    mediaUploadTimeoutMs = 30_000,
    longPollTimeoutMs: initialLongPollTimeoutMs = DEFAULT_LONG_POLL_TIMEOUT_MS,
    pollRetryDelayMs = POLL_RETRY_DELAY_MS,
    pollBackoffDelayMs = POLL_BACKOFF_DELAY_MS,
    sendRetryDelaysMs = [1000, 2000],
    maxMediaBytes = MAX_MEDIA_BYTES,
  } = options;
  if (!home) throw new Error("weixin-ilink: home directory is required");
  if (!deliver) throw new Error("weixin-ilink: deliver callback is required");

  const mediaByteLimit = Number.isFinite(maxMediaBytes) && maxMediaBytes > 0 ? Math.floor(maxMediaBytes) : MAX_MEDIA_BYTES;
  const fetchImpl = options.fetch ?? proxiedFetch(process.env, { maxBodyBytes: mediaByteLimit + 65_536 });
  const channelsDir = path.join(home, "channels");
  const stateFile = path.join(channelsDir, "weixin.json");
  const mediaCacheDir = mediaCacheDirFor(home);
  let state = emptyState();
  let loaded = false;
  let lifecycleGeneration = 0;
  let writeQueue = Promise.resolve();
  const dedupMap = new Map();
  const pairingHintAt = new Map();
  const configCache = new Map();
  const peerSendQueues = new Map();
  let polling = false;
  let pollingGeneration = 0;
  let pollAbort = null;
  let nextLongPollTimeoutMs = initialLongPollTimeoutMs;
  let consecutivePollFailures = 0;
  let qrLoginState = null;
  let stateLoadError = null;
  const sendRetryDelays = (Array.isArray(sendRetryDelaysMs) ? sendRetryDelaysMs : [1000, 2000])
    .filter((delay) => Number.isFinite(delay) && delay >= 0)
    .slice(0, 2);

  async function ensureChannelsDir() {
    await fsp.mkdir(channelsDir, { recursive: true, mode: 0o700 });
    await fsp.chmod(channelsDir, 0o700).catch(() => undefined);
  }

  async function writeStateAtomic(body, generation) {
    await ensureChannelsDir();
    const tmp = `${stateFile}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    const handle = await fsp.open(tmp, "w", 0o600);
    try {
      await handle.writeFile(body, "utf8");
      await handle.sync().catch(() => undefined);
    } finally {
      await handle.close();
    }
    await fsp.chmod(tmp, 0o600).catch(() => undefined);
    if (generation !== lifecycleGeneration) {
      await fsp.unlink(tmp).catch(() => undefined);
      return;
    }
    await fsp.rename(tmp, stateFile);
    await fsp.chmod(stateFile, 0o600).catch(() => undefined);
    try {
      const dir = await fsp.open(channelsDir, "r");
      await dir.sync().catch(() => undefined);
      await dir.close();
    } catch {}
  }

  async function saveState() {
    if (stateLoadError) return;
    state.updatedAt = now();
    const generation = lifecycleGeneration;
    const body = JSON.stringify(state, null, 2);
    writeQueue = writeQueue.catch(() => undefined).then(() => (generation === lifecycleGeneration ? writeStateAtomic(body, generation) : undefined));
    return writeQueue;
  }

  function normalizePairing(raw) {
    if (raw && typeof raw === "object" && typeof raw.code === "string") {
      return {
        code: raw.code,
        createdAt: typeof raw.createdAt === "number" ? raw.createdAt : now(),
        expiresAt: typeof raw.expiresAt === "number" ? raw.expiresAt : now() + PAIRING_CODE_TTL_MS,
        failedAttempts: Number.isFinite(raw.failedAttempts) ? raw.failedAttempts : 0,
        lockedUntil: Number.isFinite(raw.lockedUntil) ? raw.lockedUntil : 0,
        rotation: Number.isFinite(raw.rotation) ? raw.rotation : 1,
      };
    }
    return null;
  }

  async function loadState() {
    try {
      const parsed = JSON.parse(await fsp.readFile(stateFile, "utf8"));
      state = {
        ...emptyState(),
        ...parsed,
        pairedPeers: Array.isArray(parsed.pairedPeers) ? parsed.pairedPeers.filter((x) => typeof x === "string") : [],
        lastPeerId: typeof parsed.lastPeerId === "string" && parsed.lastPeerId ? parsed.lastPeerId : null,
        pairing: normalizePairing(parsed.pairing) ?? (typeof parsed.pairingCode === "string" ? normalizePairing({ code: parsed.pairingCode, expiresAt: now() + PAIRING_CODE_TTL_MS, rotation: 1 }) : null),
        contextTokens: parsed.contextTokens && typeof parsed.contextTokens === "object" && !Array.isArray(parsed.contextTokens) ? { ...parsed.contextTokens } : {},
        getUpdatesBuf: typeof parsed.getUpdatesBuf === "string" ? parsed.getUpdatesBuf : "",
        seenMessages: parsed.seenMessages && typeof parsed.seenMessages === "object" && !Array.isArray(parsed.seenMessages) ? { ...parsed.seenMessages } : {},
      };
      stateLoadError = null;
      loaded = true;
    } catch (error) {
      if (error?.code === "ENOENT") {
        state = emptyState();
        stateLoadError = null;
        loaded = true;
      } else {
        stateLoadError = { name: error instanceof Error ? error.name : "Error", code: typeof error?.code === "string" ? error.code : undefined };
        console.warn("weixin-ilink: channel state could not be loaded; existing state file left untouched", stateLoadError);
      }
    }
  }

  async function ensureLoaded() {
    if (!loaded) await loadState();
  }

  function rotatePairingCode() {
    const rotation = (state.pairing?.rotation ?? 0) + 1;
    state.pairing = {
      code: String(crypto.randomInt(100000, 1000000)),
      createdAt: now(),
      expiresAt: now() + PAIRING_CODE_TTL_MS,
      failedAttempts: 0,
      lockedUntil: 0,
      rotation,
    };
  }

  async function ensurePairingCode() {
    if (pairingExpired(state.pairing, now())) {
      rotatePairingCode();
      await saveState();
    }
  }

  async function apiRequest(endpoint, { method = "POST", body, token, timeoutMs = 15_000, signal, business = false, baseOverride } = {}) {
    const base = baseOverride || state.baseUrl || baseUrl;
    const url = `${base.replace(/\/$/, "")}/${endpoint.replace(/^\//, "")}`;
    const timed = timeoutSignal(timeoutMs, signal);
    const headers = {
      "iLink-App-Id": ILINK_APP_ID,
      "iLink-App-ClientVersion": ILINK_APP_CLIENT_VERSION,
    };
    if (business) {
      headers["Content-Type"] = "application/json";
      headers.AuthorizationType = "ilink_bot_token";
      headers["X-WECHAT-UIN"] = randomWechatUin();
      if (token) headers.Authorization = `Bearer ${token}`;
    }
    try {
      const response = await fetchImpl(url, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: timed.signal,
      });
      if (!response.ok) {
        const error = new Error(`iLink ${endpoint.split("?")[0]}: HTTP ${response.status}`);
        error.status = response.status;
        throw error;
      }
      const text = await response.text();
      return text ? parseWeixinApiJson(text) : {};
    } finally {
      timed.cleanup();
    }
  }

  async function businessPost(endpoint, body = {}, { timeoutMs = 15_000, signal } = {}) {
    return apiRequest(endpoint, {
      method: "POST",
      body: { ...body, base_info: baseInfo() },
      token: state.token,
      timeoutMs,
      signal,
      business: true,
    });
  }

  async function startQrLogin() {
    await ensureLoaded();
    const result = await apiRequest(`ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent("3")}`, { method: "GET", timeoutMs: 15_000, baseOverride: baseUrl });
    if (typeof result.qrcode !== "string" || typeof result.qrcode_img_content !== "string") throw new Error("iLink QR response missing qrcode or qrcode_img_content");
    qrLoginState = { qrToken: result.qrcode, qrUrl: result.qrcode_img_content, startedAt: now(), currentBaseUrl: baseUrl };
    return { qrUrl: result.qrcode_img_content, qrToken: result.qrcode };
  }

  async function pollQrStatus(qrToken) {
    await ensureLoaded();
    if (!qrLoginState || qrLoginState.qrToken !== qrToken) throw new Error("iLink: no active QR login session");
    if (now() - qrLoginState.startedAt > QR_LOGIN_TTL_MS) {
      qrLoginState = null;
      return { status: "expired" };
    }
    let result;
    try {
      result = await apiRequest(`ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrToken)}`, { method: "GET", timeoutMs: 35_000, baseOverride: qrLoginState.currentBaseUrl });
    } catch {
      // Client-side long-poll timeouts and transient gateway/network errors are normal QR waiting states.
      return { status: "waiting" };
    }
    if (result.status === "wait" || result.status === "scaned") return { status: "waiting", scanned: result.status === "scaned" };
    if (result.status === "scaned_but_redirect") {
      const host = typeof result.redirect_host === "string" ? result.redirect_host.trim() : "";
      if (host) qrLoginState.currentBaseUrl = /^https?:\/\//i.test(host) ? host.replace(/\/$/, "") : `https://${host}`;
      return { status: "waiting", scanned: true };
    }
    if (result.status === "binded_redirect") {
      qrLoginState = null;
      if (state.token && state.status === "connected") return { status: "connected", accountId: state.accountId, alreadyConnected: true };
      return { status: "expired" };
    }
    if (result.status === "expired") {
      qrLoginState = null;
      return { status: "expired" };
    }
    if (result.status !== "confirmed") return { status: "waiting" };
    if (typeof result.bot_token !== "string" || typeof result.ilink_bot_id !== "string") throw new Error("iLink QR confirmation missing bot_token or ilink_bot_id");
    const previousAccountId = state.accountId;
    state.accountId = result.ilink_bot_id;
    state.userId = typeof result.ilink_user_id === "string" ? result.ilink_user_id : null;
    state.token = result.bot_token;
    state.baseUrl = typeof result.baseurl === "string" && result.baseurl ? result.baseurl : qrLoginState.currentBaseUrl || baseUrl;
    state.status = "connected";
    if (previousAccountId && previousAccountId !== result.ilink_bot_id) {
      state.pairedPeers = [];
      state.seenMessages = {};
      dedupMap.clear();
      pairingHintAt.clear();
    }
    state.contextTokens = {};
    state.getUpdatesBuf = "";
    state.lastPeerId = null;
    configCache.clear();
    rotatePairingCode();
    stateLoadError = null;
    loaded = true;
    await saveState();
    qrLoginState = null;
    if (state.boundPersonaId) startPolling();
    onStatusChange?.(await getStatus());
    return { status: "connected", accountId: state.accountId };
  }

  function dedupKeyFor(message, messageId) {
    return `${state.accountId || "unknown"}:${message?.from_user_id || ""}:${messageId}`;
  }

  function cleanDedup() {
    const cutoff = now() - DEDUP_TTL_MS;
    for (const [key, timestamp] of dedupMap) if (timestamp < cutoff) dedupMap.delete(key);
    const seen = state.seenMessages && typeof state.seenMessages === "object" ? state.seenMessages : {};
    for (const [key, timestamp] of Object.entries(seen)) if (!Number.isFinite(timestamp) || timestamp < cutoff) delete seen[key];
    const keys = Object.keys(seen);
    for (const key of keys.slice(0, Math.max(0, keys.length - 1000))) delete seen[key];
    state.seenMessages = seen;
  }

  function messageSeen(key) {
    return dedupMap.has(key) || Number.isFinite(state.seenMessages?.[key]);
  }

  function markMessageSeen(key) {
    const at = now();
    dedupMap.set(key, at);
    state.seenMessages = { ...(state.seenMessages || {}), [key]: at };
    cleanDedup();
  }

  function contextKey(peerId, accountId = state.accountId) {
    return `${accountId || "unknown"}:${peerId}`;
  }

  function rememberContextToken(peerId, token) {
    if (!peerId || !token) return;
    const key = contextKey(peerId);
    if (state.contextTokens[key] === token) return;
    state.contextTokens[key] = token;
  }

  function contextTokenFor(peerId) {
    return state.contextTokens[contextKey(peerId)];
  }

  function cdnDownloadUrl(media) {
    if (media?.download_full_url) return media.download_full_url;
    if (media?.full_url) return media.full_url;
    if (!media?.encrypt_query_param) return undefined;
    return `${cdnUrl.replace(/\/$/, "")}/download?encrypted_query_param=${encodeURIComponent(media.encrypt_query_param)}`;
  }

  async function downloadMedia(item) {
    const spec = item.type === ITEM_IMAGE ? item.image_item : item.type === ITEM_VIDEO ? item.video_item : item.type === ITEM_FILE ? item.file_item : item.voice_item;
    const media = spec?.media;
    const url = cdnDownloadUrl(media);
    if (!url) throw new Error("media has no downloadable URL");
    let data;
    for (let attempt = 0; ; attempt++) {
      const timed = timeoutSignal(mediaDownloadTimeoutMs, pollAbort?.signal);
      try {
        const response = await fetchImpl(url, { signal: timed.signal });
        if (!response.ok) {
          const error = new Error(`CDN download failed: HTTP ${response.status}`);
          error.status = response.status;
          throw error;
        }
        const contentLength = Number(response.headers?.get?.("content-length"));
        if (Number.isFinite(contentLength) && contentLength > mediaByteLimit) throw new Error(`WeChat attachment is larger than the ${Math.floor(mediaByteLimit / (1024 * 1024))} MB limit`);
        data = Buffer.from(await response.arrayBuffer());
        if (data.length > mediaByteLimit) throw new Error(`WeChat attachment is larger than the ${Math.floor(mediaByteLimit / (1024 * 1024))} MB limit`);
        break;
      } catch (error) {
        if (pollAbort?.signal.aborted) throw error;
        if (attempt >= sendRetryDelays.length || !transientSendError(error)) throw error;
        await abortableSleep(sendRetryDelays[attempt], pollAbort?.signal);
      } finally {
        timed.cleanup();
      }
    }
    const key = parseAesKey(item.type === ITEM_IMAGE && item.image_item?.aeskey ? item.image_item.aeskey : media?.aes_key);
    if (key) data = decryptAes128Ecb(data, key);
    const mimeType = item.type === ITEM_IMAGE ? sniffImageMimeType(data) ?? mimeForMedia(item) : mimeForMedia(item);
    const fileName = item.type === ITEM_FILE && item.file_item?.file_name ? item.file_item.file_name : undefined;
    const cached = await materializeMediaCacheBuffer(mediaCacheDir, data, mimeType, fileName);
    return { path: cached.path, mimeType, ...(fileName ? { name: fileName } : {}) };
  }

  async function persistMutableState() {
    await saveState();
  }

  async function handlePairing(message, fromPeerId, text) {
    await ensurePairingCode();
    const pairing = state.pairing;
    const at = now();
    if (pairing.lockedUntil > at) {
      await sendReply(fromPeerId, "Pairing is temporarily locked. Please try again later.");
      return;
    }
    if (pairingCodeEqual(text.trim(), pairing.code)) {
      if (!state.pairedPeers.includes(fromPeerId)) state.pairedPeers.push(fromPeerId);
      if (contextTokenFor(fromPeerId)) state.lastPeerId = fromPeerId;
      rotatePairingCode();
      await persistMutableState();
      await sendReply(fromPeerId, "Pairing confirmed.");
      onStatusChange?.(await getStatus());
      return;
    }
    if (/^\d{6}$/.test(text.trim())) {
      pairing.failedAttempts = (pairing.failedAttempts || 0) + 1;
      if (pairing.failedAttempts >= PAIRING_MAX_FAILURES) {
        pairing.lockedUntil = at + PAIRING_LOCK_MS;
        pairing.failedAttempts = 0;
        rotatePairingCode();
        state.pairing.lockedUntil = pairing.lockedUntil;
      }
      await persistMutableState();
      await sendReply(fromPeerId, pairing.lockedUntil > at ? "Too many incorrect attempts. Pairing is temporarily locked." : "Incorrect pairing code.");
      return;
    }
    const lastHint = pairingHintAt.get(fromPeerId) ?? 0;
    if (at - lastHint >= PAIRING_HINT_COOLDOWN_MS) {
      pairingHintAt.set(fromPeerId, at);
      await sendReply(fromPeerId, "Please enter the 6-digit pairing code shown in pipi on your desktop.");
    }
  }

  async function handleInboundMessage(message, generation) {
    const messageId = String(message.message_id ?? message.client_id ?? message.seq ?? "");
    if (!messageId) return;
    const dedupKey = dedupKeyFor(message, messageId);
    if (messageSeen(dedupKey)) return;
    if (generation !== pollingGeneration || !polling) return;

    if (message.message_type === MESSAGE_TYPE_BOT) {
      markMessageSeen(dedupKey);
      return;
    }
    const fromPeerId = message.from_user_id;
    if (!fromPeerId || fromPeerId === state.accountId) {
      markMessageSeen(dedupKey);
      return;
    }
    rememberContextToken(fromPeerId, message.context_token);
    if (state.pairedPeers.includes(fromPeerId) && typeof message.context_token === "string" && message.context_token) state.lastPeerId = fromPeerId;
    const text = textFromItems(message.item_list);
    if (!state.pairedPeers.includes(fromPeerId)) {
      await handlePairing(message, fromPeerId, text);
      markMessageSeen(dedupKey);
      await persistMutableState();
      return;
    }
    const attachments = [];
    const inboundMedia = mediaItems(message.item_list);
    let failedMedia = 0;
    for (const mediaItem of inboundMedia) {
      if (generation !== pollingGeneration || !polling) return;
      try {
        attachments.push(await downloadMedia(mediaItem));
      } catch (error) {
        failedMedia += 1;
        console.error("weixin-ilink: media download failed", error);
      }
    }
    if (generation !== pollingGeneration || !polling) return;
    if (!text && attachments.length === 0) {
      if (inboundMedia.length > 0 && !pollAbort?.signal.aborted) {
        await sendReply(fromPeerId, "Could not download that attachment from WeChat. Please try sending it again.").catch(() => undefined);
      }
      markMessageSeen(dedupKey);
      await persistMutableState();
      return;
    }
    const failureNote = failedMedia > 0 ? `\n\n[Note: ${failedMedia} WeChat attachment(s) could not be downloaded]` : "";
    await deliver({
      text: `${text || "(media)"}${failureNote}`,
      attachments: attachments.length > 0 ? attachments : undefined,
      personaId: state.boundPersonaId,
      peerId: fromPeerId,
      fromLabel: `WeChat (${fromPeerId})`,
    });
    markMessageSeen(dedupKey);
    await persistMutableState();
  }

  function expiredResponse(result) {
    return result?.ret === -14 || result?.errcode === -14;
  }

  async function markExpired(reason = {}) {
    state.status = "expired";
    state.contextTokens = {};
    state.getUpdatesBuf = "";
    configCache.clear();
    console.warn("weixin-ilink: channel expired", {
      status: state.status,
      reason: typeof reason.reason === "string" ? reason.reason : "stale_token",
      ret: typeof reason.ret === "number" ? reason.ret : undefined,
      errcode: typeof reason.errcode === "number" ? reason.errcode : undefined,
    });
    await saveState();
    stopPolling();
    onStatusChange?.(await getStatus());
  }

  async function getUpdates(controller) {
    const cursor = state.getUpdatesBuf || "";
    try {
      return await businessPost("ilink/bot/getupdates", { get_updates_buf: cursor }, { timeoutMs: nextLongPollTimeoutMs, signal: controller?.signal });
    } catch (error) {
      // A client-side long-poll timeout is an empty successful poll. An external
      // stop takes the same path here, then the generation/polling checks below exit.
      if (isAbort(error)) return { ret: 0, msgs: [], get_updates_buf: cursor };
      throw error;
    }
  }

  function registerPollFailure() {
    consecutivePollFailures += 1;
    if (consecutivePollFailures >= MAX_CONSECUTIVE_FAILURES) {
      consecutivePollFailures = 0;
      return pollBackoffDelayMs;
    }
    return pollRetryDelayMs;
  }

  async function pollOnce(generation) {
    if (!state.token || !polling || generation !== pollingGeneration) return;
    const controller = pollAbort;
    try {
      const result = await getUpdates(controller);
      if (generation !== pollingGeneration || !polling) return;
      if (Number.isFinite(result.longpolling_timeout_ms) && result.longpolling_timeout_ms > 0) nextLongPollTimeoutMs = result.longpolling_timeout_ms;
      if (expiredResponse(result)) {
        await markExpired({ reason: "stale_token", ret: result.ret, errcode: result.errcode });
        return;
      }
      const apiError = (typeof result.ret === "number" && result.ret !== 0) || (typeof result.errcode === "number" && result.errcode !== 0);
      if (apiError) {
        const delay = registerPollFailure();
        console.error(`weixin-ilink: poll failed ret=${result.ret ?? "none"} errcode=${result.errcode ?? "none"}; retrying in ${delay}ms`);
        schedulePoll(generation, delay);
        return;
      }
      consecutivePollFailures = 0;
      const nextCursor = typeof result.get_updates_buf === "string" && result.get_updates_buf ? result.get_updates_buf : "";
      for (const message of Array.isArray(result.msgs) ? result.msgs : []) {
        if (generation !== pollingGeneration || !polling) return;
        await handleInboundMessage(message, generation);
      }
      if (nextCursor && nextCursor !== state.getUpdatesBuf) state.getUpdatesBuf = nextCursor;
      await persistMutableState();
      if (polling && generation === pollingGeneration) schedulePoll(generation, 0);
    } catch (error) {
      if (!polling || generation !== pollingGeneration) return;
      if (isAbort(error) && controller?.signal.aborted) return;
      const delay = registerPollFailure();
      console.error("weixin-ilink: poll failed", error);
      schedulePoll(generation, delay);
    }
  }

  function schedulePoll(generation, delay) {
    if (!polling || generation !== pollingGeneration) return;
    void abortableSleep(delay, pollAbort?.signal)
      .then(() => {
        if (polling && generation === pollingGeneration) void pollOnce(generation);
      })
      .catch(() => undefined);
  }

  function startPolling() {
    if (polling || !state.token) return;
    polling = true;
    pollingGeneration += 1;
    pollAbort = new AbortController();
    consecutivePollFailures = 0;
    void pollOnce(pollingGeneration);
  }

  function stopPolling() {
    polling = false;
    pollingGeneration += 1;
    pollAbort?.abort();
    pollAbort = null;
  }

  async function getConfig(peerId) {
    const at = now();
    const entry = configCache.get(peerId);
    if (entry && at < entry.nextFetchAt) return entry.ticket;
    let fetchOk = false;
    try {
      const result = await businessPost("ilink/bot/getconfig", { ilink_user_id: peerId, context_token: contextTokenFor(peerId) }, { timeoutMs: 10_000 });
      if (result.ret === 0) {
        configCache.set(peerId, {
          ticket: typeof result.typing_ticket === "string" ? result.typing_ticket : "",
          everSucceeded: true,
          nextFetchAt: at + Math.random() * CONFIG_CACHE_TTL_MS,
          retryDelayMs: CONFIG_CACHE_INITIAL_RETRY_MS,
        });
        fetchOk = true;
      }
    } catch {
      // Typing metadata is best-effort; transient getConfig failures use cache/backoff silently.
    }
    if (!fetchOk) {
      const previousDelay = entry?.retryDelayMs ?? CONFIG_CACHE_INITIAL_RETRY_MS;
      const nextDelay = Math.min(previousDelay * 2, CONFIG_CACHE_MAX_RETRY_MS);
      if (entry) {
        entry.nextFetchAt = at + nextDelay;
        entry.retryDelayMs = nextDelay;
      } else {
        configCache.set(peerId, {
          ticket: "",
          everSucceeded: false,
          nextFetchAt: at + CONFIG_CACHE_INITIAL_RETRY_MS,
          retryDelayMs: CONFIG_CACHE_INITIAL_RETRY_MS,
        });
      }
    }
    return configCache.get(peerId)?.ticket ?? "";
  }

  async function sendTyping(peerId, action) {
    if (!state.token || state.status !== "connected") return;
    try {
      const ticket = await getConfig(peerId);
      if (!ticket) return;
      const result = await businessPost("ilink/bot/sendtyping", { ilink_user_id: peerId, typing_ticket: ticket, status: action }, { timeoutMs: 10_000 });
      if ((typeof result.ret === "number" && result.ret !== 0) || (typeof result.errcode === "number" && result.errcode !== 0)) throw new Error(`iLink sendtyping failed: ${result.errmsg || result.ret || result.errcode}`);
    } catch (error) {
      if (action === TYPING_START) console.error("weixin-ilink: sendtyping failed", error);
    }
  }

  function requireContext(peerId) {
    const contextToken = contextTokenFor(peerId);
    if (!contextToken) throw new Error(`weixin-ilink: no context_token for peer ${peerId}`);
    return contextToken;
  }

  async function sendMessageItem(peerId, item) {
    const contextToken = requireContext(peerId);
    const clientId = `pipi-weixin:${now().toString(36)}:${crypto.randomUUID()}`;
    for (let attempt = 0; ; attempt++) {
      let result;
      try {
        result = await businessPost("ilink/bot/sendmessage", {
          msg: {
            from_user_id: "",
            to_user_id: peerId,
            client_id: clientId,
            message_type: MESSAGE_TYPE_BOT,
            message_state: MESSAGE_STATE_FINISH,
            context_token: contextToken,
            item_list: [item],
          },
        });
      } catch (error) {
        if (attempt >= sendRetryDelays.length || !transientSendError(error)) throw error;
        await abortableSleep(sendRetryDelays[attempt]);
        continue;
      }
      if (expiredResponse(result)) {
        await markExpired({ reason: "stale_token", ret: result.ret, errcode: result.errcode });
        throw new Error("iLink session expired");
      }
      if ((typeof result.ret === "number" && result.ret !== 0) || (typeof result.errcode === "number" && result.errcode !== 0)) throw new Error(`iLink sendmessage failed: ${result.errmsg || result.ret || result.errcode}`);
      return result;
    }
  }

  function chunkText(text, maxLen = 2000) {
    if (text.length <= maxLen) return [text];
    const chunks = [];
    let rest = text;
    while (rest.length > maxLen) {
      let cut = Math.max(rest.lastIndexOf("\n\n", maxLen), rest.lastIndexOf("\n", maxLen), rest.lastIndexOf(" ", maxLen));
      if (cut < maxLen * 0.5) cut = maxLen;
      if (cut > 0 && cut < rest.length) {
        const before = rest.charCodeAt(cut - 1);
        const after = rest.charCodeAt(cut);
        if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) cut -= 1;
      }
      chunks.push(rest.slice(0, cut));
      rest = rest.slice(cut).trimStart();
    }
    if (rest) chunks.push(rest);
    return chunks;
  }

  function enqueuePeerSend(peerId, work) {
    const key = String(peerId ?? "");
    const previous = peerSendQueues.get(key) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(work);
    peerSendQueues.set(key, current);
    const cleanup = () => {
      if (peerSendQueues.get(key) === current) peerSendQueues.delete(key);
    };
    void current.then(cleanup, cleanup);
    return current;
  }

  async function sendTextChunks(peerId, chunks) {
    for (const chunk of chunks) await sendMessageItem(peerId, { type: ITEM_TEXT, text_item: { text: chunk } });
  }

  async function sendReplyNow(peerId, text) {
    if (!state.token || state.status !== "connected") return;
    const chunks = chunkText(String(text ?? ""));
    if (!chunks.length || !chunks[0]) return;
    await sendTyping(peerId, TYPING_START);
    try {
      await sendTextChunks(peerId, chunks);
    } finally {
      await sendTyping(peerId, TYPING_STOP);
    }
  }

  async function uploadMedia(peerId, media) {
    if (!media?.path) throw new Error("media path is required");
    const stat = await fsp.stat(media.path);
    if (!stat.isFile()) throw new Error(`media path is not a file: ${media.path}`);
    if (stat.size > mediaByteLimit) throw new Error(`media file is larger than the ${Math.floor(mediaByteLimit / (1024 * 1024))} MB limit`);
    const plaintext = await fsp.readFile(media.path);
    if (plaintext.length > mediaByteLimit) throw new Error(`media file is larger than the ${Math.floor(mediaByteLimit / (1024 * 1024))} MB limit`);
    const rawsize = plaintext.length;
    const rawfilemd5 = crypto.createHash("md5").update(plaintext).digest("hex");
    const filesize = aesPaddedSize(rawsize);
    const filekey = crypto.randomBytes(16).toString("hex");
    const aeskey = crypto.randomBytes(16);
    const mimeType = mimeTypeForOutboundMedia(media);
    const kind = outboundMediaKind(media, mimeType);
    let upload;
    for (let attempt = 0; ; attempt++) {
      try {
        upload = await businessPost("ilink/bot/getuploadurl", {
          filekey,
          media_type: UPLOAD_MEDIA_TYPE[kind],
          to_user_id: peerId,
          rawsize,
          rawfilemd5,
          filesize,
          no_need_thumb: true,
          aeskey: aeskey.toString("hex"),
        });
        break;
      } catch (error) {
        if (attempt >= sendRetryDelays.length || !transientSendError(error)) throw error;
        await abortableSleep(sendRetryDelays[attempt]);
      }
    }
    if (expiredResponse(upload)) {
      await markExpired({ reason: "stale_token", ret: upload.ret, errcode: upload.errcode });
      throw new Error("iLink session expired");
    }
    if ((typeof upload.ret === "number" && upload.ret !== 0) || (typeof upload.errcode === "number" && upload.errcode !== 0)) throw new Error(`iLink getuploadurl failed: ${upload.errmsg || upload.ret || upload.errcode}`);
    const ciphertext = encryptAes128Ecb(plaintext, aeskey);
    let url = typeof upload.upload_full_url === "string" && upload.upload_full_url ? upload.upload_full_url : "";
    if (!url && upload.upload_param) url = `${cdnUrl.replace(/\/$/, "")}/upload?encrypted_query_param=${encodeURIComponent(upload.upload_param)}&filekey=${encodeURIComponent(filekey)}`;
    if (!url) throw new Error("iLink getuploadurl returned no upload URL");
    let downloadParam = "";
    for (let attempt = 0; ; attempt++) {
      try {
        const timed = timeoutSignal(mediaUploadTimeoutMs);
        let response;
        try {
          response = await fetchImpl(url, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: new Uint8Array(ciphertext), signal: timed.signal });
        } finally {
          timed.cleanup();
        }
        if (response.status !== 200) {
          const detail = response.headers.get("x-error-message");
          const error = new Error(`CDN upload failed: HTTP ${response.status}${detail ? `: ${detail}` : ""}`);
          error.status = response.status;
          throw error;
        }
        downloadParam = response.headers.get("x-encrypted-param");
        if (!downloadParam) throw new Error("CDN upload response missing x-encrypted-param");
        break;
      } catch (error) {
        if (attempt >= sendRetryDelays.length || !transientSendError(error)) throw error;
        await abortableSleep(sendRetryDelays[attempt]);
      }
    }
    return { kind, downloadParam, aeskey, rawsize, rawfilemd5, filesize, fileName: media.name || path.basename(media.path) };
  }

  async function sendMediaItem(peerId, media, caption = "") {
    const uploaded = await uploadMedia(peerId, media);
    const aesKeyHex = uploaded.aeskey.toString("hex");
    const mediaRef = { encrypt_query_param: uploaded.downloadParam, aes_key: Buffer.from(aesKeyHex, "utf8").toString("base64"), encrypt_type: 1 };
    let item;
    if (uploaded.kind === "image") item = { type: ITEM_IMAGE, image_item: { media: mediaRef, mid_size: uploaded.filesize } };
    else if (uploaded.kind === "video") item = { type: ITEM_VIDEO, video_item: { media: mediaRef, video_size: uploaded.filesize } };
    else if (uploaded.kind === "voice") item = { type: ITEM_VOICE, voice_item: { media: mediaRef } };
    else item = { type: ITEM_FILE, file_item: { media: mediaRef, file_name: uploaded.fileName, len: String(uploaded.rawsize) } };
    if (caption) await sendMessageItem(peerId, { type: ITEM_TEXT, text_item: { text: caption } });
    await sendMessageItem(peerId, item);
  }

  async function sendMediaNow(peerId, media, caption = "") {
    if (!state.token || state.status !== "connected") return;
    await sendTyping(peerId, TYPING_START);
    try {
      await sendMediaItem(peerId, media, caption);
    } finally {
      await sendTyping(peerId, TYPING_STOP);
    }
  }

  async function sendTurnNow(peerId, { text = "", media = [] } = {}) {
    if (!state.token || state.status !== "connected") return;
    const chunks = chunkText(String(text ?? ""));
    const mediaList = (Array.isArray(media) ? media : []).filter((item) => item && typeof item === "object");
    if ((!chunks.length || !chunks[0]) && mediaList.length === 0) return;
    const mediaErrors = [];
    await sendTyping(peerId, TYPING_START);
    try {
      if (chunks.length && chunks[0]) await sendTextChunks(peerId, chunks);
      for (const item of mediaList) {
        try {
          await sendMediaItem(peerId, item);
        } catch (error) {
          mediaErrors.push(error);
        }
      }
    } finally {
      await sendTyping(peerId, TYPING_STOP);
    }
    if (mediaErrors.length) {
      const failure = mediaErrors[0];
      failure.mediaErrors = mediaErrors;
      throw failure;
    }
  }

  function sendReply(peerId, text) {
    return enqueuePeerSend(peerId, () => sendReplyNow(peerId, text));
  }

  function sendMedia(peerId, media, caption = "") {
    return enqueuePeerSend(peerId, () => sendMediaNow(peerId, media, caption));
  }

  function sendTurn(peerId, turn) {
    return enqueuePeerSend(peerId, () => sendTurnNow(peerId, turn));
  }

  async function disconnect() {
    stopPolling();
    lifecycleGeneration += 1;
    console.warn("weixin-ilink: channel disconnected", { status: "unlinked", reason: "disconnect" });
    state = emptyState();
    loaded = true;
    stateLoadError = null;
    try {
      await fsp.unlink(stateFile);
    } catch {}
    dedupMap.clear();
    configCache.clear();
    peerSendQueues.clear();
    pairingHintAt.clear();
    qrLoginState = null;
    onStatusChange?.(await getStatus());
  }

  async function resetPairing() {
    await ensureLoaded();
    rotatePairingCode();
    await saveState();
    onStatusChange?.(await getStatus());
    return { pairingCode: state.pairing.code, expiresAt: state.pairing.expiresAt, rotation: state.pairing.rotation };
  }

  async function bindPersona(personaId) {
    await ensureLoaded();
    state.boundPersonaId = personaId;
    await saveState();
    if (state.token && state.status === "connected") startPolling();
    onStatusChange?.(await getStatus());
  }

  async function unbindPersona(personaId) {
    await ensureLoaded();
    if (personaId && state.boundPersonaId !== personaId) return false;
    if (!state.boundPersonaId) return false;
    state.boundPersonaId = null;
    stopPolling();
    await saveState();
    onStatusChange?.(await getStatus());
    return true;
  }

  async function getStatus() {
    await ensureLoaded();
    if (state.status !== "unlinked") await ensurePairingCode();
    return {
      channelType: "wechat",
      status: state.status,
      accountId: state.accountId,
      userId: state.userId,
      boundPersonaId: state.boundPersonaId,
      pairingCode: state.pairing?.code,
      pairingExpiresAt: state.pairing?.expiresAt,
      pairingRotation: state.pairing?.rotation,
      pairedCount: state.pairedPeers.length,
    };
  }

  function redactStatus(status, clientScope) {
    const scoped = { ...(status || {}) };
    if (clientScope === "read-only") {
      delete scoped.pairingCode;
      delete scoped.pairingExpiresAt;
      delete scoped.pairingRotation;
    }
    return scoped;
  }

  function defaultPeerId() {
    if (state.lastPeerId && state.pairedPeers.includes(state.lastPeerId) && contextTokenFor(state.lastPeerId)) return state.lastPeerId;
    for (let index = state.pairedPeers.length - 1; index >= 0; index--) {
      const peerId = state.pairedPeers[index];
      if (contextTokenFor(peerId)) return peerId;
    }
    return null;
  }

  function getOutboundHook() {
    if (!state.token || state.status !== "connected" || !state.boundPersonaId) return null;
    return { channelType: "wechat", personaId: state.boundPersonaId, sendReply, sendMedia, sendTurn, sendTyping, defaultPeerId };
  }

  async function handleAction(action, params = {}) {
    if (action === "qr_start") return startQrLogin();
    if (action === "qr_poll") return pollQrStatus(typeof params?.qrToken === "string" ? params.qrToken : "");
    if (action === "pair_reset") return resetPairing();
    throw new Error(`weixin-ilink: unsupported action "${String(action ?? "")}"`);
  }

  async function shutdown() {
    stopPolling();
  }

  return {
    type: "wechat",
    displayName: "WeChat",
    capabilities: Object.freeze({
      pairing: true,
      qrAuth: true,
      mediaInbound: true,
      mediaOutbound: true,
      typing: true,
      asyncPush: true,
    }),
    start: startPolling,
    stop: stopPolling,
    startQrLogin,
    pollQrStatus,
    startPolling,
    stopPolling,
    disconnect,
    resetPairing,
    bindPersona,
    unbindPersona,
    getStatus,
    redactStatus,
    getOutboundHook,
    handleAction,
    loadState,
    shutdown,
  };
}
