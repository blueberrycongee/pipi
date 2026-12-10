// WeChat iLink Bot channel: QR login, long-poll receive, pairing gate, and reply delivery.
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { proxiedFetch } from "./triggers.mjs";
import { materializeMediaCache, mediaCacheDirFor } from "./media-cache.mjs";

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

function emptyState() {
  return {
    version: 1,
    accountId: null,
    userId: null,
    token: null,
    baseUrl: null,
    boundPersonaId: null,
    pairedPeers: [],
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
    timer.unref?.();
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

function mimeForMedia(item) {
  if (item?.type === ITEM_IMAGE) return "image/jpeg";
  if (item?.type === ITEM_VIDEO) return "video/mp4";
  if (item?.type === ITEM_VOICE) return "audio/silk";
  const name = String(item?.file_item?.file_name || "").toLowerCase();
  if (name.endsWith(".pdf")) return "application/pdf";
  if (name.endsWith(".png")) return "image/png";
  if (name.endsWith(".jpg") || name.endsWith(".jpeg")) return "image/jpeg";
  if (name.endsWith(".webp")) return "image/webp";
  if (name.endsWith(".txt") || name.endsWith(".md")) return "text/plain";
  return "application/octet-stream";
}

export function createWeixinChannel(options = {}) {
  const {
    home,
    fetch: fetchImpl = proxiedFetch(process.env),
    now = () => Date.now(),
    deliver,
    onStatusChange,
    baseUrl = DEFAULT_BASE_URL,
    cdnUrl = DEFAULT_CDN_URL,
    mediaDownloadTimeoutMs = 30_000,
    mediaUploadTimeoutMs = 30_000,
  } = options;
  if (!home) throw new Error("weixin-ilink: home directory is required");
  if (!deliver) throw new Error("weixin-ilink: deliver callback is required");

  const channelsDir = path.join(home, "channels");
  const stateFile = path.join(channelsDir, "weixin.json");
  const mediaCacheDir = mediaCacheDirFor(home);
  let state = emptyState();
  let loaded = false;
  let lifecycleGeneration = 0;
  let writeQueue = Promise.resolve();
  const dedupMap = new Map();
  const pairingHintAt = new Map();
  const typingTickets = new Map();
  let polling = false;
  let pollingGeneration = 0;
  let pollAbort = null;
  let backoffMs = 1000;
  let qrLoginState = null;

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
        pairing: normalizePairing(parsed.pairing) ?? (typeof parsed.pairingCode === "string" ? normalizePairing({ code: parsed.pairingCode, expiresAt: now() + PAIRING_CODE_TTL_MS, rotation: 1 }) : null),
        contextTokens: parsed.contextTokens && typeof parsed.contextTokens === "object" && !Array.isArray(parsed.contextTokens) ? { ...parsed.contextTokens } : {},
        getUpdatesBuf: typeof parsed.getUpdatesBuf === "string" ? parsed.getUpdatesBuf : "",
        seenMessages: parsed.seenMessages && typeof parsed.seenMessages === "object" && !Array.isArray(parsed.seenMessages) ? { ...parsed.seenMessages } : {},
      };
    } catch {
      state = emptyState();
    }
    loaded = true;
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

  async function apiRequest(endpoint, { method = "POST", body, token, timeoutMs = 15_000, signal, business = false } = {}) {
    const base = state.baseUrl || baseUrl;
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
      if (!response.ok) throw new Error(`iLink ${endpoint.split("?")[0]}: HTTP ${response.status}`);
      const text = await response.text();
      return text ? JSON.parse(text) : {};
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
    const result = await apiRequest(`ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent("3")}`, { method: "GET", timeoutMs: 15_000 });
    if (typeof result.qrcode !== "string" || typeof result.qrcode_img_content !== "string") throw new Error("iLink QR response missing qrcode or qrcode_img_content");
    qrLoginState = { qrToken: result.qrcode, qrUrl: result.qrcode_img_content, startedAt: now() };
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
      result = await apiRequest(`ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrToken)}`, { method: "GET", timeoutMs: 35_000 });
    } catch (error) {
      if (isAbort(error)) return { status: "waiting" };
      throw error;
    }
    if (result.status === "wait" || result.status === "scaned") return { status: "waiting", scanned: result.status === "scaned" };
    if (result.status === "expired") {
      qrLoginState = null;
      return { status: "expired" };
    }
    if (result.status !== "confirmed") return { status: "waiting" };
    if (typeof result.bot_token !== "string" || typeof result.ilink_bot_id !== "string") throw new Error("iLink QR confirmation missing bot_token or ilink_bot_id");
    state.accountId = result.ilink_bot_id;
    state.userId = typeof result.ilink_user_id === "string" ? result.ilink_user_id : null;
    state.token = result.bot_token;
    state.baseUrl = typeof result.baseurl === "string" && result.baseurl ? result.baseurl : baseUrl;
    state.status = "connected";
    state.contextTokens = {};
    state.getUpdatesBuf = "";
    typingTickets.clear();
    rotatePairingCode();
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
    if (media?.full_url) return media.full_url;
    if (!media?.encrypt_query_param) return undefined;
    return `${cdnUrl.replace(/\/$/, "")}/download?encrypted_query_param=${encodeURIComponent(media.encrypt_query_param)}`;
  }

  async function downloadMedia(item) {
    const spec = item.type === ITEM_IMAGE ? item.image_item : item.type === ITEM_VIDEO ? item.video_item : item.type === ITEM_FILE ? item.file_item : item.voice_item;
    const media = spec?.media;
    const url = cdnDownloadUrl(media);
    if (!url) throw new Error("media has no downloadable URL");
    const timed = timeoutSignal(mediaDownloadTimeoutMs, pollAbort?.signal);
    let data;
    try {
      const response = await fetchImpl(url, { signal: timed.signal });
      if (!response.ok) throw new Error(`CDN download failed: HTTP ${response.status}`);
      data = Buffer.from(await response.arrayBuffer());
    } finally {
      timed.cleanup();
    }
    const key = parseAesKey(item.type === ITEM_IMAGE && item.image_item?.aeskey ? item.image_item.aeskey : media?.aes_key);
    if (key) data = decryptAes128Ecb(data, key);
    const mimeType = mimeForMedia(item);
    const cached = await materializeMediaCache(mediaCacheDir, data.toString("base64"), mimeType);
    return { path: cached.path, mimeType, ...(item.type === ITEM_FILE && item.file_item?.file_name ? { name: item.file_item.file_name } : {}) };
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
    const text = textFromItems(message.item_list);
    if (!state.pairedPeers.includes(fromPeerId)) {
      await handlePairing(message, fromPeerId, text);
      markMessageSeen(dedupKey);
      await persistMutableState();
      return;
    }
    const attachments = [];
    for (const mediaItem of mediaItems(message.item_list)) {
      if (generation !== pollingGeneration || !polling) return;
      try {
        attachments.push(await downloadMedia(mediaItem));
      } catch (error) {
        console.error("weixin-ilink: media download failed", error);
      }
    }
    if (generation !== pollingGeneration || !polling) return;
    if (!text && attachments.length === 0) {
      markMessageSeen(dedupKey);
      await persistMutableState();
      return;
    }
    await deliver({
      text: text || "(media)",
      attachments: attachments.length > 0 ? attachments : undefined,
      personaId: state.boundPersonaId,
      peerId: fromPeerId,
      fromLabel: `WeChat (${fromPeerId})`,
    });
    markMessageSeen(dedupKey);
    await persistMutableState();
  }

  function expiredResponse(result) {
    if (result?.ret === -14 || result?.errcode === -14) return true;
    const code = result?.ret ?? result?.errcode;
    return code === -2 && /unknown error|prepare failed/i.test(String(result?.errmsg || ""));
  }

  async function markExpired() {
    state.status = "expired";
    state.contextTokens = {};
    state.getUpdatesBuf = "";
    typingTickets.clear();
    await saveState();
    stopPolling();
    onStatusChange?.(await getStatus());
  }

  async function pollOnce(generation) {
    if (!state.token || !polling || generation !== pollingGeneration) return;
    const controller = pollAbort;
    try {
      const result = await businessPost("ilink/bot/getupdates", { get_updates_buf: state.getUpdatesBuf || "" }, { timeoutMs: 40_000, signal: controller?.signal });
      if (generation !== pollingGeneration || !polling) return;
      if (expiredResponse(result)) {
        await markExpired();
        return;
      }
      const apiError = (typeof result.ret === "number" && result.ret !== 0) || (typeof result.errcode === "number" && result.errcode !== 0);
      if (apiError) {
        if (result.ret === -2 || result.errcode === -2) {
          backoffMs = Math.min(backoffMs * 2, 60_000);
          await abortableSleep(backoffMs, controller?.signal);
          if (polling && generation === pollingGeneration) void pollOnce(generation);
          return;
        }
        throw new Error(`iLink poll error: ret=${result.ret ?? "none"} errcode=${result.errcode ?? "none"} ${result.errmsg || ""}`.trim());
      }
      backoffMs = 1000;
      const nextCursor = typeof result.get_updates_buf === "string" && result.get_updates_buf ? result.get_updates_buf : "";
      for (const message of Array.isArray(result.msgs) ? result.msgs : []) {
        if (generation !== pollingGeneration || !polling) return;
        await handleInboundMessage(message, generation);
      }
      if (nextCursor && nextCursor !== state.getUpdatesBuf) state.getUpdatesBuf = nextCursor;
      await persistMutableState();
      if (polling && generation === pollingGeneration) schedulePoll(generation, 0);
    } catch (error) {
      if (!polling || generation !== pollingGeneration || isAbort(error)) return;
      console.error("weixin-ilink: poll failed", error);
      backoffMs = Math.min(backoffMs * 2, 60_000);
      schedulePoll(generation, backoffMs);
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
    backoffMs = 1000;
    void pollOnce(pollingGeneration);
  }

  function stopPolling() {
    polling = false;
    pollingGeneration += 1;
    pollAbort?.abort();
    pollAbort = null;
  }

  async function getConfig(peerId) {
    const cached = typingTickets.get(peerId);
    if (cached && cached.expiresAt > now()) return cached.ticket;
    const result = await businessPost("ilink/bot/getconfig", { ilink_user_id: peerId, context_token: contextTokenFor(peerId) }, { timeoutMs: 10_000 });
    if (expiredResponse(result)) {
      await markExpired();
      throw new Error("iLink session expired");
    }
    if ((typeof result.ret === "number" && result.ret !== 0) || (typeof result.errcode === "number" && result.errcode !== 0)) throw new Error(`iLink getconfig failed: ${result.errmsg || result.ret || result.errcode}`);
    if (typeof result.typing_ticket !== "string" || !result.typing_ticket) throw new Error("iLink getconfig missing typing_ticket");
    typingTickets.set(peerId, { ticket: result.typing_ticket, expiresAt: now() + 23 * 60 * 60 * 1000 });
    return result.typing_ticket;
  }

  async function sendTyping(peerId, action) {
    if (!state.token || state.status !== "connected") return;
    try {
      const ticket = await getConfig(peerId);
      const result = await businessPost("ilink/bot/sendtyping", { ilink_user_id: peerId, typing_ticket: ticket, status: action }, { timeoutMs: 10_000 });
      if (expiredResponse(result)) {
        await markExpired();
        throw new Error("iLink session expired");
      }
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
    const result = await businessPost("ilink/bot/sendmessage", {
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
    if (expiredResponse(result)) {
      await markExpired();
      throw new Error("iLink session expired");
    }
    if ((typeof result.ret === "number" && result.ret !== 0) || (typeof result.errcode === "number" && result.errcode !== 0)) throw new Error(`iLink sendmessage failed: ${result.errmsg || result.ret || result.errcode}`);
    return result;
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

  async function sendReply(peerId, text) {
    if (!state.token || state.status !== "connected") return;
    const chunks = chunkText(String(text ?? ""));
    if (!chunks.length || !chunks[0]) return;
    await sendTyping(peerId, TYPING_START);
    try {
      for (const chunk of chunks) await sendMessageItem(peerId, { type: ITEM_TEXT, text_item: { text: chunk } });
    } finally {
      await sendTyping(peerId, TYPING_STOP);
    }
  }

  async function uploadMedia(peerId, media) {
    if (!media?.path) throw new Error("media path is required");
    const plaintext = await fsp.readFile(media.path);
    const rawsize = plaintext.length;
    const rawfilemd5 = crypto.createHash("md5").update(plaintext).digest("hex");
    const filesize = aesPaddedSize(rawsize);
    const filekey = crypto.randomBytes(16).toString("hex");
    const aeskey = crypto.randomBytes(16);
    const kind = media.mimeType?.startsWith("video/") ? "video" : media.mimeType?.startsWith("image/") ? "image" : media.mimeType?.startsWith("audio/") ? "voice" : "file";
    const upload = await businessPost("ilink/bot/getuploadurl", {
      filekey,
      media_type: UPLOAD_MEDIA_TYPE[kind],
      to_user_id: peerId,
      rawsize,
      rawfilemd5,
      filesize,
      no_need_thumb: true,
      aeskey: aeskey.toString("hex"),
    });
    if (expiredResponse(upload)) {
      await markExpired();
      throw new Error("iLink session expired");
    }
    if ((typeof upload.ret === "number" && upload.ret !== 0) || (typeof upload.errcode === "number" && upload.errcode !== 0)) throw new Error(`iLink getuploadurl failed: ${upload.errmsg || upload.ret || upload.errcode}`);
    const ciphertext = encryptAes128Ecb(plaintext, aeskey);
    let url = typeof upload.upload_full_url === "string" && upload.upload_full_url ? upload.upload_full_url : "";
    if (!url && upload.upload_param) url = `${cdnUrl.replace(/\/$/, "")}/upload?encrypted_query_param=${encodeURIComponent(upload.upload_param)}&filekey=${encodeURIComponent(filekey)}`;
    if (!url) throw new Error("iLink getuploadurl returned no upload URL");
    const timed = timeoutSignal(mediaUploadTimeoutMs);
    let response;
    try {
      response = await fetchImpl(url, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: new Uint8Array(ciphertext), signal: timed.signal });
    } finally {
      timed.cleanup();
    }
    if (response.status !== 200) throw new Error(`CDN upload failed: HTTP ${response.status}`);
    const downloadParam = response.headers.get("x-encrypted-param");
    if (!downloadParam) throw new Error("CDN upload response missing x-encrypted-param");
    return { kind, downloadParam, aeskey, rawsize, rawfilemd5, filesize, fileName: media.name || path.basename(media.path) };
  }

  async function sendMedia(peerId, media, caption = "") {
    if (!state.token || state.status !== "connected") return;
    await sendTyping(peerId, TYPING_START);
    try {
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
    } finally {
      await sendTyping(peerId, TYPING_STOP);
    }
  }

  async function disconnect() {
    stopPolling();
    lifecycleGeneration += 1;
    state = emptyState();
    loaded = true;
    try {
      await fsp.unlink(stateFile);
    } catch {}
    dedupMap.clear();
    typingTickets.clear();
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

  function getOutboundHook() {
    if (!state.token || state.status !== "connected" || !state.boundPersonaId) return null;
    return { personaId: state.boundPersonaId, sendReply, sendMedia, sendTyping };
  }

  async function shutdown() {
    stopPolling();
  }

  return { startQrLogin, pollQrStatus, startPolling, stopPolling, disconnect, resetPairing, bindPersona, unbindPersona, getStatus, getOutboundHook, loadState, shutdown };
}
