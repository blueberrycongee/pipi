// Slack Socket Mode channel adapter: outbound WebSocket event stream, allowlist/pairing gate, and Web API reply/file delivery.
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { proxiedFetch } from "./triggers.mjs";
import { materializeMediaCacheBuffer, mediaCacheDirFor } from "./media-cache.mjs";

const DEFAULT_API_BASE_URL = "https://slack.com/api";
const PAIRING_CODE_TTL_MS = 10 * 60_000;
const PAIRING_LOCK_MS = 5 * 60_000;
const PAIRING_MAX_FAILURES = 5;
const PAIRING_HINT_COOLDOWN_MS = 60_000;
const DEDUP_TTL_MS = 300_000;
const MAX_SLACK_TEXT_CHARS = 3800;
const MAX_MEDIA_BYTES = 100 * 1024 * 1024;
const DEFAULT_RECONNECT_BASE_MS = 1_000;
const DEFAULT_RECONNECT_MAX_MS = 30_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_MEDIA_TIMEOUT_MS = 30_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 20_000;

const TERMINAL_AUTH_ERRORS = new Set([
  "invalid_auth",
  "token_revoked",
  "account_inactive",
  "not_authed",
  "token_expired",
  "invalid_token",
]);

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

const EXTENSION_MIME_TYPES = new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".gif", "image/gif"],
  [".mp4", "video/mp4"],
  [".mov", "video/quicktime"],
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

/** Minimal Slack App Manifest JSON users can paste directly into api.slack.com/apps. */
export function slackAppManifest() {
  return {
    display_information: {
      name: "pipi",
      description: "Personal AI assistant connected to pipi on your desktop",
    },
    features: {
      app_home: {
        messages_tab_enabled: true,
        messages_tab_read_only_enabled: false,
      },
      bot_user: {
        display_name: "pipi",
        always_online: true,
      },
    },
    oauth_config: {
      scopes: {
        bot: [
          "app_mentions:read",
          "chat:write",
          "im:history",
          "im:read",
          "im:write",
          "channels:history",
          "groups:history",
          "files:read",
          "files:write",
        ],
      },
    },
    settings: {
      event_subscriptions: {
        bot_events: ["app_mention", "message.im", "message.channels", "message.groups"],
      },
      interactivity: {
        is_enabled: false,
      },
      org_deploy_enabled: false,
      socket_mode_enabled: true,
      token_rotation_enabled: false,
    },
  };
}

/** Parses composite Slack peer IDs (`dm:<channelId>` or `thread:<channelId>:<threadTs>`). */
export function parseSlackPeerId(peerId) {
  if (typeof peerId !== "string" || !peerId) return null;
  if (peerId.startsWith("dm:")) {
    const channel = peerId.slice(3).trim();
    return channel ? { kind: "dm", channel } : null;
  }
  if (peerId.startsWith("thread:")) {
    const rest = peerId.slice(7);
    const sep = rest.indexOf(":");
    if (sep <= 0) return null;
    const channel = rest.slice(0, sep).trim();
    const threadTs = rest.slice(sep + 1).trim();
    return channel && threadTs ? { kind: "thread", channel, threadTs } : null;
  }
  return null;
}

/** Strips a leading bot `@mention` (`<@U12345>` / `<@U12345|pipi>`) from inbound Slack text. */
export function cleanSlackInboundText(rawText, botUserId) {
  let text = String(rawText ?? "");
  if (botUserId) {
    const escaped = String(botUserId).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    text = text.replace(new RegExp(`^\\s*<@${escaped}(?:\\|[^>]+)?>[,:\\s]*`, "i"), "");
  }
  return text.trim();
}

function emptyState() {
  return {
    version: 1,
    botToken: null,
    appToken: null,
    teamId: null,
    teamName: null,
    botUserId: null,
    botName: null,
    boundPersonaId: null,
    allowedUsers: [],
    allowedChannels: [],
    pairing: null,
    lastPeerId: null,
    seenEvents: {},
    status: "unlinked",
    error: null,
    updatedAt: null,
  };
}

function normalizeIdList(input) {
  if (Array.isArray(input)) {
    return [...new Set(input.map((entry) => String(entry ?? "").trim()).filter(Boolean))];
  }
  if (typeof input === "string") {
    return [...new Set(input.split(/[\s,;]+/).map((entry) => entry.trim()).filter(Boolean))];
  }
  return [];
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
    timer?.unref?.();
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

function httpStatusForError(error) {
  if (Number.isFinite(error?.status)) return error.status;
  const match = /\bHTTP (\d{3})\b/.exec(error instanceof Error ? error.message : String(error ?? ""));
  return match ? Number(match[1]) : undefined;
}

function transientError(error, seen = new Set()) {
  if (!error || seen.has(error)) return false;
  seen.add(error);
  const status = httpStatusForError(error);
  if (status === 429 || (status >= 500 && status <= 599)) return true;
  if (error?.slackError === "ratelimited" || error?.slackError === "internal_error" || error?.slackError === "service_unavailable") return true;
  if (error instanceof TypeError) return true;
  if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError" || error.message === "aborted")) return true;
  if (error instanceof Error && /fetch failed|socket hang up|network|timed out|timeout|connection/i.test(error.message)) return true;
  if (typeof error.code === "string" && TRANSIENT_NETWORK_CODES.has(error.code)) return true;
  return transientError(error.cause, seen);
}

function mimeTypeForFileName(fileName) {
  return EXTENSION_MIME_TYPES.get(path.extname(String(fileName || "")).toLowerCase());
}

function sniffImageMimeType(data) {
  if (!Buffer.isBuffer(data) || data.length < 4) return undefined;
  if (data.length >= 4 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) return "image/png";
  if (data.length >= 4 && data.subarray(0, 4).toString("ascii") === "GIF8") return "image/gif";
  if (data.length >= 12 && data.subarray(0, 4).toString("ascii") === "RIFF" && data.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
  return undefined;
}

function chunkSlackText(text, maxLen = MAX_SLACK_TEXT_CHARS) {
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

export function createSlackChannel(options = {}) {
  const {
    home,
    now = () => Date.now(),
    deliver,
    onStatusChange,
    apiBaseUrl = DEFAULT_API_BASE_URL,
    WebSocketImpl = globalThis.WebSocket,
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    mediaDownloadTimeoutMs = DEFAULT_MEDIA_TIMEOUT_MS,
    mediaUploadTimeoutMs = DEFAULT_MEDIA_TIMEOUT_MS,
    reconnectBaseDelayMs = DEFAULT_RECONNECT_BASE_MS,
    reconnectMaxDelayMs = DEFAULT_RECONNECT_MAX_MS,
    heartbeatIntervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS,
    sendRetryDelaysMs = [1000, 2000],
    maxMediaBytes = MAX_MEDIA_BYTES,
  } = options;

  if (!home) throw new Error("slack-socket: home directory is required");
  if (!deliver) throw new Error("slack-socket: deliver callback is required");

  const mediaByteLimit = Number.isFinite(maxMediaBytes) && maxMediaBytes > 0 ? Math.floor(maxMediaBytes) : MAX_MEDIA_BYTES;
  const fetchImpl = options.fetch ?? proxiedFetch(process.env, { maxBodyBytes: mediaByteLimit + 65_536 });
  const channelsDir = path.join(home, "channels");
  const stateFile = path.join(channelsDir, "slack.json");
  const mediaCacheDir = mediaCacheDirFor(home);
  const sendRetryDelays = (Array.isArray(sendRetryDelaysMs) ? sendRetryDelaysMs : [1000, 2000])
    .filter((delay) => Number.isFinite(delay) && delay >= 0)
    .slice(0, 2);

  let state = emptyState();
  let loaded = false;
  let stateLoadError = null;
  let lifecycleGeneration = 0;
  let writeQueue = Promise.resolve();

  const dedupMap = new Map();
  const pairingHintAt = new Map();
  const peerSendQueues = new Map();
  const activeThreads = new Set();

  let running = false;
  let socketGeneration = 0;
  let socketAbort = null;
  let activeSocket = null;
  let socketConnected = false;
  let reconnectAttempt = 0;
  let heartbeatTimer = null;
  let pendingSocketUrl = null;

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
    writeQueue = writeQueue
      .catch(() => undefined)
      .then(() => (generation === lifecycleGeneration ? writeStateAtomic(body, generation) : undefined));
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
        botToken: typeof parsed.botToken === "string" && parsed.botToken ? parsed.botToken : null,
        appToken: typeof parsed.appToken === "string" && parsed.appToken ? parsed.appToken : null,
        teamId: typeof parsed.teamId === "string" && parsed.teamId ? parsed.teamId : null,
        teamName: typeof parsed.teamName === "string" && parsed.teamName ? parsed.teamName : null,
        botUserId: typeof parsed.botUserId === "string" && parsed.botUserId ? parsed.botUserId : null,
        botName: typeof parsed.botName === "string" && parsed.botName ? parsed.botName : null,
        boundPersonaId: typeof parsed.boundPersonaId === "string" && parsed.boundPersonaId ? parsed.boundPersonaId : null,
        allowedUsers: normalizeIdList(parsed.allowedUsers),
        allowedChannels: normalizeIdList(parsed.allowedChannels),
        pairing: normalizePairing(parsed.pairing),
        lastPeerId: typeof parsed.lastPeerId === "string" && parsed.lastPeerId ? parsed.lastPeerId : null,
        seenEvents: parsed.seenEvents && typeof parsed.seenEvents === "object" && !Array.isArray(parsed.seenEvents) ? { ...parsed.seenEvents } : {},
        status: parsed.status === "connected" || parsed.status === "error" ? parsed.status : "unlinked",
        error: typeof parsed.error === "string" && parsed.error ? parsed.error : null,
      };
      stateLoadError = null;
      loaded = true;
    } catch (error) {
      if (error?.code === "ENOENT") {
        state = emptyState();
        stateLoadError = null;
        loaded = true;
      } else {
        stateLoadError = {
          name: error instanceof Error ? error.name : "Error",
          code: typeof error?.code === "string" ? error.code : undefined,
        };
        console.warn("slack-socket: channel state could not be loaded; existing state file left untouched", stateLoadError);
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

  function cleanDedup() {
    const cutoff = now() - DEDUP_TTL_MS;
    for (const [key, timestamp] of dedupMap) {
      if (timestamp < cutoff) dedupMap.delete(key);
    }
    const seen = state.seenEvents && typeof state.seenEvents === "object" ? state.seenEvents : {};
    for (const [key, timestamp] of Object.entries(seen)) {
      if (!Number.isFinite(timestamp) || timestamp < cutoff) delete seen[key];
    }
    const keys = Object.keys(seen);
    for (const key of keys.slice(0, Math.max(0, keys.length - 1000))) delete seen[key];
    state.seenEvents = seen;
  }

  function hasSeenAny(keys) {
    return keys.some((key) => dedupMap.has(key) || Number.isFinite(state.seenEvents?.[key]));
  }

  function reserveDedup(keys) {
    const at = now();
    for (const key of keys) dedupMap.set(key, at);
  }

  function releaseDedup(keys) {
    for (const key of keys) {
      if (!Number.isFinite(state.seenEvents?.[key])) dedupMap.delete(key);
    }
  }

  function markSeenAll(keys) {
    const at = now();
    const next = { ...(state.seenEvents || {}) };
    for (const key of keys) {
      dedupMap.set(key, at);
      next[key] = at;
    }
    state.seenEvents = next;
    cleanDedup();
  }

  async function slackApi(method, { token, body, formBody, timeoutMs = requestTimeoutMs, signal } = {}) {
    if (!token) throw new Error(`slack-socket: missing token for ${method}`);
    const url = `${apiBaseUrl.replace(/\/$/, "")}/${method.replace(/^\//, "")}`;
    const timed = timeoutSignal(timeoutMs, signal);
    const headers = { Authorization: `Bearer ${token}` };
    let payload;
    if (formBody !== undefined) {
      headers["Content-Type"] = "application/x-www-form-urlencoded; charset=utf-8";
      payload = new URLSearchParams(formBody).toString();
    } else {
      headers["Content-Type"] = "application/json; charset=utf-8";
      payload = JSON.stringify(body ?? {});
    }
    try {
      const response = await fetchImpl(url, {
        method: "POST",
        headers,
        body: payload,
        signal: timed.signal,
      });
      if (!response.ok) {
        const error = new Error(`Slack ${method}: HTTP ${response.status}`);
        error.status = response.status;
        const retryAfter = Number(response.headers?.get?.("retry-after"));
        if (Number.isFinite(retryAfter) && retryAfter >= 0) error.retryAfterMs = retryAfter * 1000;
        throw error;
      }
      const rawText = await response.text();
      const data = rawText ? JSON.parse(rawText) : {};
      if (!data || data.ok !== true) {
        const code = typeof data?.error === "string" && data.error ? data.error : "unknown_error";
        const error = new Error(`Slack ${method} failed: ${code}`);
        error.slackError = code;
        throw error;
      }
      return data;
    } finally {
      timed.cleanup();
    }
  }

  async function slackApiWithRetry(method, opts) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await slackApi(method, opts);
      } catch (error) {
        if (opts?.signal?.aborted) throw error;
        if (attempt >= sendRetryDelays.length || !transientError(error)) throw error;
        const delay = Number.isFinite(error?.retryAfterMs) ? Math.min(error.retryAfterMs, 5_000) : sendRetryDelays[attempt];
        await abortableSleep(delay, opts?.signal);
      }
    }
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

  async function postTextChunks(target, chunks) {
    for (const chunk of chunks) {
      await slackApiWithRetry("chat.postMessage", {
        token: state.botToken,
        body: {
          channel: target.channel,
          text: chunk,
          ...(target.threadTs ? { thread_ts: target.threadTs } : {}),
        },
      });
    }
    if (target.threadTs) activeThreads.add(`${target.channel}:${target.threadTs}`);
  }

  async function uploadAndShareMedia(target, media, caption = "") {
    if (!media?.path) throw new Error("media path is required");
    const stat = await fsp.stat(media.path);
    if (!stat.isFile()) throw new Error(`media path is not a file: ${media.path}`);
    if (stat.size > mediaByteLimit) throw new Error(`media file is larger than the ${Math.floor(mediaByteLimit / (1024 * 1024))} MB limit`);
    const bytes = await fsp.readFile(media.path);
    if (bytes.length > mediaByteLimit) throw new Error(`media file is larger than the ${Math.floor(mediaByteLimit / (1024 * 1024))} MB limit`);
    const fileName = media.name || path.basename(media.path);
    const mimeType =
      (typeof media.mimeType === "string" && media.mimeType) ||
      mimeTypeForFileName(fileName) ||
      mimeTypeForFileName(media.path) ||
      "application/octet-stream";

    const external = await slackApiWithRetry("files.getUploadURLExternal", {
      token: state.botToken,
      formBody: {
        filename: fileName,
        length: String(bytes.length),
      },
      timeoutMs: mediaUploadTimeoutMs,
    });
    if (typeof external.upload_url !== "string" || !external.upload_url || typeof external.file_id !== "string" || !external.file_id) {
      throw new Error("Slack files.getUploadURLExternal returned incomplete response");
    }

    for (let attempt = 0; ; attempt++) {
      const timed = timeoutSignal(mediaUploadTimeoutMs);
      try {
        const uploadRes = await fetchImpl(external.upload_url, {
          method: "POST",
          headers: { "Content-Type": mimeType },
          body: new Uint8Array(bytes),
          signal: timed.signal,
        });
        if (!uploadRes.ok) {
          const error = new Error(`Slack file upload failed: HTTP ${uploadRes.status}`);
          error.status = uploadRes.status;
          throw error;
        }
        break;
      } catch (error) {
        if (attempt >= sendRetryDelays.length || !transientError(error)) throw error;
        await abortableSleep(sendRetryDelays[attempt]);
      } finally {
        timed.cleanup();
      }
    }

    await slackApiWithRetry("files.completeUploadExternal", {
      token: state.botToken,
      body: {
        files: [{ id: external.file_id, title: fileName }],
        channel_id: target.channel,
        ...(target.threadTs ? { thread_ts: target.threadTs } : {}),
        ...(caption ? { initial_comment: caption } : {}),
      },
      timeoutMs: mediaUploadTimeoutMs,
    });
    if (target.threadTs) activeThreads.add(`${target.channel}:${target.threadTs}`);
  }

  async function sendReplyNow(peerId, text) {
    if (!state.botToken || state.status !== "connected") return;
    const target = parseSlackPeerId(peerId);
    if (!target) throw new Error(`slack-socket: invalid peerId "${String(peerId ?? "")}"`);
    const chunks = chunkSlackText(String(text ?? ""));
    if (!chunks.length || !chunks[0]) return;
    await postTextChunks(target, chunks);
  }

  async function sendMediaNow(peerId, media, caption = "") {
    if (!state.botToken || state.status !== "connected") return;
    const target = parseSlackPeerId(peerId);
    if (!target) throw new Error(`slack-socket: invalid peerId "${String(peerId ?? "")}"`);
    await uploadAndShareMedia(target, media, caption);
  }

  async function sendTurnNow(peerId, { text = "", media = [] } = {}) {
    if (!state.botToken || state.status !== "connected") return;
    const target = parseSlackPeerId(peerId);
    if (!target) throw new Error(`slack-socket: invalid peerId "${String(peerId ?? "")}"`);
    const chunks = chunkSlackText(String(text ?? ""));
    const mediaList = (Array.isArray(media) ? media : []).filter((item) => item && typeof item === "object");
    if ((!chunks.length || !chunks[0]) && mediaList.length === 0) return;
    if (chunks.length && chunks[0]) await postTextChunks(target, chunks);
    const mediaErrors = [];
    for (const item of mediaList) {
      try {
        await uploadAndShareMedia(target, item);
      } catch (error) {
        mediaErrors.push(error);
      }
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

  async function downloadSlackFile(file) {
    const url = typeof file?.url_private_download === "string" && file.url_private_download
      ? file.url_private_download
      : typeof file?.url_private === "string" && file.url_private
        ? file.url_private
        : "";
    if (!url) throw new Error("Slack file has no downloadable URL");
    if (Number.isFinite(file.size) && file.size > mediaByteLimit) {
      throw new Error(`Slack attachment is larger than the ${Math.floor(mediaByteLimit / (1024 * 1024))} MB limit`);
    }
    let data;
    for (let attempt = 0; ; attempt++) {
      const timed = timeoutSignal(mediaDownloadTimeoutMs, socketAbort?.signal);
      try {
        const response = await fetchImpl(url, {
          headers: { Authorization: `Bearer ${state.botToken}` },
          signal: timed.signal,
        });
        if (!response.ok) {
          const error = new Error(`Slack file download failed: HTTP ${response.status}`);
          error.status = response.status;
          throw error;
        }
        const contentLength = Number(response.headers?.get?.("content-length"));
        if (Number.isFinite(contentLength) && contentLength > mediaByteLimit) {
          throw new Error(`Slack attachment is larger than the ${Math.floor(mediaByteLimit / (1024 * 1024))} MB limit`);
        }
        data = Buffer.from(await response.arrayBuffer());
        if (data.length > mediaByteLimit) {
          throw new Error(`Slack attachment is larger than the ${Math.floor(mediaByteLimit / (1024 * 1024))} MB limit`);
        }
        break;
      } catch (error) {
        if (socketAbort?.signal.aborted) throw error;
        if (attempt >= sendRetryDelays.length || !transientError(error)) throw error;
        await abortableSleep(sendRetryDelays[attempt], socketAbort?.signal);
      } finally {
        timed.cleanup();
      }
    }
    const fileName = typeof file.name === "string" && file.name ? file.name : undefined;
    const rawMime = typeof file.mimetype === "string" && file.mimetype ? file.mimetype.toLowerCase() : "";
    const mimeType =
      (rawMime.startsWith("image/") ? sniffImageMimeType(data) ?? rawMime : rawMime) ||
      sniffImageMimeType(data) ||
      mimeTypeForFileName(fileName) ||
      "application/octet-stream";
    const cached = await materializeMediaCacheBuffer(mediaCacheDir, data, mimeType, fileName);
    return { path: cached.path, mimeType, ...(fileName ? { name: fileName } : {}) };
  }

  async function handleDmPairing(userId, peerId, text) {
    await ensurePairingCode();
    const pairing = state.pairing;
    const at = now();
    if (pairing.lockedUntil > at) {
      await sendReply(peerId, "Pairing is temporarily locked. Please try again later.");
      return;
    }
    const trimmed = text.trim();
    if (pairingCodeEqual(trimmed, pairing.code)) {
      if (!state.allowedUsers.includes(userId)) state.allowedUsers.push(userId);
      state.lastPeerId = peerId;
      rotatePairingCode();
      await saveState();
      await sendReply(peerId, "Pairing confirmed.");
      onStatusChange?.(await getStatus());
      return;
    }
    if (/^\d{6}$/.test(trimmed)) {
      pairing.failedAttempts = (pairing.failedAttempts || 0) + 1;
      if (pairing.failedAttempts >= PAIRING_MAX_FAILURES) {
        const lockedUntil = at + PAIRING_LOCK_MS;
        rotatePairingCode();
        state.pairing.lockedUntil = lockedUntil;
      }
      await saveState();
      await sendReply(
        peerId,
        state.pairing.lockedUntil > at ? "Too many incorrect attempts. Pairing is temporarily locked." : "Incorrect pairing code.",
      );
      return;
    }
    const lastHint = pairingHintAt.get(userId) ?? 0;
    if (at - lastHint >= PAIRING_HINT_COOLDOWN_MS) {
      pairingHintAt.set(userId, at);
      await sendReply(peerId, "Please enter the 6-digit pairing code shown in pipi on your desktop.");
    }
  }

  async function handleEventsApiPayload(payload, generation) {
    if (!running || generation !== socketGeneration) return;
    const event = payload?.event;
    if (!event || typeof event !== "object") return;
    if (event.type !== "message" && event.type !== "app_mention") return;

    // Ignore own bot messages and non-content message subtypes to prevent echo loops.
    if (event.bot_id || event.subtype === "bot_message") return;
    if (event.subtype && event.subtype !== "file_share") return;
    const userId = typeof event.user === "string" ? event.user : "";
    const channelId = typeof event.channel === "string" ? event.channel : "";
    if (!userId || !channelId) return;
    if (state.botUserId && userId === state.botUserId) return;

    // Build deduplication keys spanning event_id, client_msg_id, and channel+ts
    // (Slack sends both `app_mention` and `message` with distinct event_ids for channel mentions).
    const dedupKeys = [];
    const scope = state.teamId || "slack";
    if (typeof payload.event_id === "string" && payload.event_id) dedupKeys.push(`${scope}:ev:${payload.event_id}`);
    if (typeof event.client_msg_id === "string" && event.client_msg_id) dedupKeys.push(`${scope}:cm:${event.client_msg_id}`);
    if (typeof event.ts === "string" && event.ts) dedupKeys.push(`${scope}:ts:${channelId}:${event.ts}`);
    if (dedupKeys.length === 0) return;
    if (hasSeenAny(dedupKeys)) return;

    const isDm = event.type === "message" && (event.channel_type === "im" || channelId.startsWith("D"));
    const rawText = typeof event.text === "string" ? event.text : "";
    const mentionTag = state.botUserId ? `<@${state.botUserId}` : "";
    const mentionsBot = event.type === "app_mention" || (mentionTag ? rawText.includes(mentionTag) : false);
    const threadTs = typeof event.thread_ts === "string" && event.thread_ts ? event.thread_ts : typeof event.ts === "string" ? event.ts : "";
    const inTrackedThread = Boolean(event.thread_ts && activeThreads.has(`${channelId}:${event.thread_ts}`));

    if (!isDm && !mentionsBot && !inTrackedThread) return;

    const peerId = isDm ? `dm:${channelId}` : `thread:${channelId}:${threadTs}`;
    if (!parseSlackPeerId(peerId)) return;

    // Reserve dedup keys synchronously before any async I/O so simultaneous
    // `app_mention` + `message` deliveries for the same Slack ts never race.
    reserveDedup(dedupKeys);

    try {
      // Security gate: enforce user allowlist / channel allowlist, or 6-digit DM pairing when allowlist is empty.
      const hasUserAllowlist = state.allowedUsers.length > 0;
      const hasChannelAllowlist = state.allowedChannels.length > 0;
      const userAllowed = hasUserAllowlist && state.allowedUsers.includes(userId);
      const channelAllowed = hasChannelAllowlist && state.allowedChannels.includes(channelId);

      if (hasUserAllowlist) {
        if (!userAllowed) {
          markSeenAll(dedupKeys);
          await saveState();
          return;
        }
        if (!isDm && hasChannelAllowlist && !channelAllowed) {
          markSeenAll(dedupKeys);
          await saveState();
          return;
        }
      } else if (isDm) {
        const cleaned = cleanSlackInboundText(rawText, state.botUserId);
        await handleDmPairing(userId, peerId, cleaned);
        markSeenAll(dedupKeys);
        await saveState();
        return;
      } else if (!channelAllowed) {
        markSeenAll(dedupKeys);
        await saveState();
        return;
      }

      const text = cleanSlackInboundText(rawText, state.botUserId);
      const files = Array.isArray(event.files) ? event.files : [];
      const attachments = [];
      let failedMedia = 0;
      for (const file of files) {
        if (!running || generation !== socketGeneration) {
          releaseDedup(dedupKeys);
          return;
        }
        try {
          attachments.push(await downloadSlackFile(file));
        } catch (error) {
          failedMedia += 1;
          console.error("slack-socket: file download failed", error);
        }
      }
      if (!running || generation !== socketGeneration) {
        releaseDedup(dedupKeys);
        return;
      }
      if (!text && attachments.length === 0) {
        if (files.length > 0 && !socketAbort?.signal.aborted) {
          await sendReply(peerId, "Could not download that attachment from Slack. Please try sending it again.").catch(() => undefined);
        }
        markSeenAll(dedupKeys);
        await saveState();
        return;
      }

      if (!isDm && threadTs) activeThreads.add(`${channelId}:${threadTs}`);
      state.lastPeerId = peerId;
      const failureNote = failedMedia > 0 ? `\n\n[Note: ${failedMedia} Slack attachment(s) could not be downloaded]` : "";
      await deliver({
        text: `${text || "(media)"}${failureNote}`,
        attachments: attachments.length > 0 ? attachments : undefined,
        personaId: state.boundPersonaId,
        peerId,
        fromLabel: isDm ? `Slack DM (${userId})` : `Slack #${channelId} (${userId})`,
        meta: { channelId, userId, ...(isDm ? {} : { threadTs }) },
      });
      markSeenAll(dedupKeys);
      await saveState();
    } catch (error) {
      releaseDedup(dedupKeys);
      throw error;
    }
  }

  function clearHeartbeat() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  function closeActiveSocket() {
    clearHeartbeat();
    const ws = activeSocket;
    activeSocket = null;
    if (socketConnected) {
      socketConnected = false;
    }
    if (ws) {
      try {
        ws.close(1000, "closing");
      } catch {}
    }
  }

  async function markFatalAuthError(slackError) {
    state.status = "error";
    state.error = `Slack authentication failed: ${slackError}`;
    stop();
    await saveState();
    onStatusChange?.(await getStatus());
  }

  function scheduleReconnect(generation, immediate = false) {
    if (!running || generation !== socketGeneration) return;
    let delay = 0;
    if (!immediate) {
      delay = Math.min(reconnectBaseDelayMs * Math.pow(2, reconnectAttempt), reconnectMaxDelayMs);
      reconnectAttempt += 1;
    }
    void abortableSleep(delay, socketAbort?.signal)
      .then(() => {
        if (running && generation === socketGeneration) void connectSocket(generation);
      })
      .catch(() => undefined);
  }

  async function connectSocket(generation) {
    if (!running || generation !== socketGeneration) return;
    if (!state.appToken || !state.botToken || state.status !== "connected") return;
    if (typeof WebSocketImpl !== "function") {
      state.status = "error";
      state.error = "WebSocket client is unavailable in this Node runtime";
      stop();
      await saveState();
      onStatusChange?.(await getStatus());
      return;
    }

    let wsUrl = pendingSocketUrl;
    pendingSocketUrl = null;
    if (!wsUrl) {
      try {
        const opened = await slackApi("apps.connections.open", {
          token: state.appToken,
          timeoutMs: requestTimeoutMs,
          signal: socketAbort?.signal,
        });
        wsUrl = typeof opened.url === "string" ? opened.url : "";
        if (!wsUrl) throw new Error("Slack apps.connections.open did not return a WebSocket URL");
      } catch (error) {
        if (!running || generation !== socketGeneration || socketAbort?.signal.aborted) return;
        if (TERMINAL_AUTH_ERRORS.has(error?.slackError)) {
          await markFatalAuthError(error.slackError);
          return;
        }
        console.error("slack-socket: apps.connections.open failed", error);
        scheduleReconnect(generation, false);
        return;
      }
    }

    if (!running || generation !== socketGeneration) return;

    let ws;
    try {
      ws = new WebSocketImpl(wsUrl);
    } catch (error) {
      console.error("slack-socket: WebSocket construct failed", error);
      scheduleReconnect(generation, false);
      return;
    }

    activeSocket = ws;
    let settled = false;
    let refreshRequested = false;

    const finishSocket = (immediate) => {
      if (settled) return;
      settled = true;
      if (activeSocket === ws) {
        clearHeartbeat();
        activeSocket = null;
        if (socketConnected) {
          socketConnected = false;
          void getStatus().then((status) => onStatusChange?.(status)).catch(() => undefined);
        }
      }
      if (running && generation === socketGeneration) {
        scheduleReconnect(generation, immediate);
      }
    };

    const onOpen = () => {
      if (generation !== socketGeneration || activeSocket !== ws) {
        try {
          ws.close(1000, "stale");
        } catch {}
        return;
      }
      reconnectAttempt = 0;
      socketConnected = true;
      clearHeartbeat();
      if (heartbeatIntervalMs > 0) {
        heartbeatTimer = setInterval(() => {
          if (activeSocket !== ws) return;
          if (ws.readyState === 2 || ws.readyState === 3) {
            finishSocket(false);
          }
        }, heartbeatIntervalMs);
        heartbeatTimer.unref?.();
      }
      void getStatus().then((status) => onStatusChange?.(status)).catch(() => undefined);
    };

    const onMessage = (event) => {
      if (generation !== socketGeneration || activeSocket !== ws) return;
      const raw = typeof event === "string" ? event : typeof event?.data === "string" ? event.data : String(event?.data ?? "");
      if (!raw) return;
      let frame;
      try {
        frame = JSON.parse(raw);
      } catch {
        return;
      }
      if (typeof frame.envelope_id === "string" && frame.envelope_id) {
        try {
          ws.send(JSON.stringify({ envelope_id: frame.envelope_id }));
        } catch {}
      }
      if (frame.type === "hello") {
        reconnectAttempt = 0;
        return;
      }
      if (frame.type === "disconnect") {
        refreshRequested = true;
        try {
          ws.close(1000, "refresh");
        } catch {}
        finishSocket(true);
        return;
      }
      if (frame.type === "events_api") {
        void handleEventsApiPayload(frame.payload, generation).catch((error) => {
          console.error("slack-socket: event handling failed", error);
        });
      }
    };

    const onClose = () => {
      finishSocket(refreshRequested);
    };

    const onError = () => {
      // Close event typically follows; guard against sockets that only fire error.
      if (ws.readyState === 2 || ws.readyState === 3) finishSocket(refreshRequested);
    };

    if (typeof ws.addEventListener === "function") {
      ws.addEventListener("open", onOpen);
      ws.addEventListener("message", onMessage);
      ws.addEventListener("close", onClose);
      ws.addEventListener("error", onError);
    } else if (typeof ws.on === "function") {
      ws.on("open", onOpen);
      ws.on("message", onMessage);
      ws.on("close", onClose);
      ws.on("error", onError);
    }
  }

  function start() {
    if (running || !state.botToken || !state.appToken || state.status !== "connected") return;
    running = true;
    socketGeneration += 1;
    socketAbort = new AbortController();
    reconnectAttempt = 0;
    void connectSocket(socketGeneration);
  }

  function stop() {
    running = false;
    socketGeneration += 1;
    pendingSocketUrl = null;
    socketAbort?.abort();
    socketAbort = null;
    closeActiveSocket();
  }

  async function configure(params = {}) {
    await ensureLoaded();
    const botToken = typeof params.botToken === "string" ? params.botToken.trim() : "";
    const appToken = typeof params.appToken === "string" ? params.appToken.trim() : "";
    if (!botToken || !botToken.startsWith("xoxb-")) {
      throw new Error("Bot Token must start with xoxb-");
    }
    if (!appToken || !appToken.startsWith("xapp-")) {
      throw new Error("App-Level Token must start with xapp-");
    }

    const auth = await slackApi("auth.test", { token: botToken, timeoutMs: requestTimeoutMs });
    if (typeof auth.user_id !== "string" || !auth.user_id) {
      throw new Error("Slack auth.test did not return a bot user_id");
    }
    const opened = await slackApi("apps.connections.open", { token: appToken, timeoutMs: requestTimeoutMs });
    if (typeof opened.url !== "string" || !opened.url) {
      throw new Error("Slack apps.connections.open did not return a Socket Mode URL");
    }

    stop();
    const previousTeamId = state.teamId;
    const nextTeamId = typeof auth.team_id === "string" && auth.team_id ? auth.team_id : null;
    state.botToken = botToken;
    state.appToken = appToken;
    state.teamId = nextTeamId;
    state.teamName = typeof auth.team === "string" && auth.team ? auth.team : null;
    state.botUserId = auth.user_id;
    state.botName = typeof auth.user === "string" && auth.user ? auth.user : null;
    if (params.allowedUsers !== undefined) state.allowedUsers = normalizeIdList(params.allowedUsers);
    if (params.allowedChannels !== undefined) state.allowedChannels = normalizeIdList(params.allowedChannels);
    if (previousTeamId && nextTeamId && previousTeamId !== nextTeamId) {
      state.seenEvents = {};
      state.lastPeerId = null;
      dedupMap.clear();
      pairingHintAt.clear();
      activeThreads.clear();
    }
    state.status = "connected";
    state.error = null;
    stateLoadError = null;
    loaded = true;
    rotatePairingCode();
    await saveState();
    pendingSocketUrl = opened.url;
    start();
    onStatusChange?.(await getStatus());
    return {
      status: "connected",
      accountId: state.teamId,
      teamName: state.teamName,
      botUserId: state.botUserId,
      botName: state.botName,
    };
  }

  async function updateAllowlist(params = {}) {
    await ensureLoaded();
    if (params.allowedUsers !== undefined) state.allowedUsers = normalizeIdList(params.allowedUsers);
    if (params.allowedChannels !== undefined) state.allowedChannels = normalizeIdList(params.allowedChannels);
    await saveState();
    onStatusChange?.(await getStatus());
    return {
      allowedUsers: [...state.allowedUsers],
      allowedChannels: [...state.allowedChannels],
    };
  }

  async function resetPairing() {
    await ensureLoaded();
    rotatePairingCode();
    await saveState();
    onStatusChange?.(await getStatus());
    return {
      pairingCode: state.pairing.code,
      expiresAt: state.pairing.expiresAt,
      rotation: state.pairing.rotation,
    };
  }

  async function disconnect() {
    stop();
    lifecycleGeneration += 1;
    state = emptyState();
    loaded = true;
    stateLoadError = null;
    try {
      await fsp.unlink(stateFile);
    } catch {}
    dedupMap.clear();
    pairingHintAt.clear();
    peerSendQueues.clear();
    activeThreads.clear();
    onStatusChange?.(await getStatus());
  }

  async function bindPersona(personaId) {
    await ensureLoaded();
    state.boundPersonaId = personaId;
    await saveState();
    if (state.botToken && state.appToken && state.status === "connected") start();
    onStatusChange?.(await getStatus());
  }

  async function unbindPersona(personaId) {
    await ensureLoaded();
    if (personaId && state.boundPersonaId !== personaId) return false;
    if (!state.boundPersonaId) return false;
    state.boundPersonaId = null;
    stop();
    await saveState();
    onStatusChange?.(await getStatus());
    return true;
  }

  async function getStatus() {
    await ensureLoaded();
    if (state.status !== "unlinked") await ensurePairingCode();
    return {
      channelType: "slack",
      status: state.status,
      ...(state.teamId ? { accountId: state.teamId } : {}),
      ...(state.boundPersonaId ? { boundPersonaId: state.boundPersonaId } : {}),
      ...(state.pairing?.code ? { pairingCode: state.pairing.code } : {}),
      ...(state.pairing?.expiresAt ? { pairingExpiresAt: state.pairing.expiresAt } : {}),
      ...(state.pairing?.rotation ? { pairingRotation: state.pairing.rotation } : {}),
      pairedCount: state.allowedUsers.length,
      ...(state.error ? { error: state.error } : {}),
      meta: {
        ...(state.teamName ? { teamName: state.teamName } : {}),
        ...(state.botUserId ? { botUserId: state.botUserId } : {}),
        ...(state.botName ? { botName: state.botName } : {}),
        allowedUserCount: state.allowedUsers.length,
        allowedChannelCount: state.allowedChannels.length,
        allowedUsers: [...state.allowedUsers],
        allowedChannels: [...state.allowedChannels],
        socketConnected,
      },
    };
  }

  function redactStatus(status, clientScope) {
    const scoped = { ...(status || {}) };
    delete scoped.botToken;
    delete scoped.appToken;
    delete scoped.token;
    delete scoped.secret;
    if (clientScope === "read-only") {
      delete scoped.pairingCode;
      delete scoped.pairingExpiresAt;
      delete scoped.pairingRotation;
      if (scoped.meta && typeof scoped.meta === "object") {
        const meta = scoped.meta;
        scoped.meta = {
          ...(typeof meta.teamName === "string" ? { teamName: meta.teamName } : {}),
          ...(typeof meta.botUserId === "string" ? { botUserId: meta.botUserId } : {}),
          ...(typeof meta.botName === "string" ? { botName: meta.botName } : {}),
          allowedUserCount: Number.isFinite(meta.allowedUserCount) ? meta.allowedUserCount : 0,
          allowedChannelCount: Number.isFinite(meta.allowedChannelCount) ? meta.allowedChannelCount : 0,
        };
      }
    }
    return scoped;
  }

  function defaultPeerId() {
    if (state.lastPeerId && parseSlackPeerId(state.lastPeerId)) return state.lastPeerId;
    if (state.allowedChannels.length > 0) return `dm:${state.allowedChannels[0]}`;
    return null;
  }

  function getOutboundHook() {
    if (!state.botToken || !state.appToken || state.status !== "connected" || !state.boundPersonaId) return null;
    return {
      channelType: "slack",
      personaId: state.boundPersonaId,
      sendReply,
      sendMedia,
      sendTurn,
      defaultPeerId,
    };
  }

  async function handleAction(action, params = {}) {
    if (action === "configure") return configure(params);
    if (action === "update_allowlist") return updateAllowlist(params);
    if (action === "pair_reset") return resetPairing();
    if (action === "manifest") {
      const manifest = slackAppManifest();
      return { manifest, json: JSON.stringify(manifest, null, 2) };
    }
    throw new Error(`slack-socket: unsupported action "${String(action ?? "")}"`);
  }

  async function shutdown() {
    stop();
  }

  return {
    type: "slack",
    displayName: "Slack",
    capabilities: Object.freeze({
      pairing: true,
      qrAuth: false,
      mediaInbound: true,
      mediaOutbound: true,
      typing: false,
      asyncPush: true,
    }),
    start,
    stop,
    loadState,
    shutdown,
    getStatus,
    redactStatus,
    bindPersona,
    unbindPersona,
    getOutboundHook,
    disconnect,
    handleAction,
  };
}
