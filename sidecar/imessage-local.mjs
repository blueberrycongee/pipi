// macOS local iMessage channel adapter (`chat.db` read-only + `imsg` / `osascript` outbound).
//
// Strictly local, zero public listeners (INV-14): reads `~/Library/Messages/chat.db`
// incrementally by `ROWID > lastRowId`, parses Apple `streamtyped` `attributedBody`
// blobs, enforces handle allowlist or 6-digit timing-safe pairing gate, guards
// against outbound echo loops (including self-chat), caches inbound attachments
// safely into `<home>/media-cache`, and serializes outbound text/file sends per peer
// with argv-only process execution (zero AppleScript/shell interpolation).
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { materializeMediaCacheBuffer, mediaCacheDirFor } from "./media-cache.mjs";

const requireCore = createRequire(import.meta.url);
let DatabaseSyncConstructor;

function loadDatabaseSync() {
  if (!DatabaseSyncConstructor) DatabaseSyncConstructor = requireCore("node:sqlite").DatabaseSync;
  return DatabaseSyncConstructor;
}

export const IMESSAGE_FDA_SETTINGS_URL =
  "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles";

const PAIRING_CODE_TTL_MS = 10 * 60_000;
const PAIRING_LOCK_MS = 5 * 60_000;
const PAIRING_MAX_FAILURES = 5;
const PAIRING_HINT_COOLDOWN_MS = 60_000;
const DEFAULT_POLL_INTERVAL_MS = 1500;
const DEFAULT_MAX_MEDIA_BYTES = 100 * 1024 * 1024;
const DEFAULT_ECHO_TTL_MS = 120_000;
const DEFAULT_ECHO_CACHE_SIZE = 200;
const DEFAULT_SEND_TIMEOUT_MS = 20_000;
const MAX_CHUNK_CHARS = 4000;
const MAX_PROCESSED_ROWIDS = 512;

const IMSG_CANDIDATE_PATHS = Object.freeze([
  "/opt/homebrew/bin/imsg",
  "/usr/local/bin/imsg",
  "/usr/bin/imsg",
]);

const EXTENSION_MIME_TYPES = new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".gif", "image/gif"],
  [".heic", "image/heic"],
  [".heif", "image/heif"],
  [".mp4", "video/mp4"],
  [".mov", "video/quicktime"],
  [".mp3", "audio/mpeg"],
  [".wav", "audio/wav"],
  [".m4a", "audio/x-m4a"],
  [".caf", "audio/x-caf"],
  [".ogg", "audio/ogg"],
  [".flac", "audio/flac"],
  [".pdf", "application/pdf"],
  [".txt", "text/plain"],
  [".md", "text/markdown"],
  [".csv", "text/csv"],
  [".json", "application/json"],
  [".zip", "application/zip"],
]);

// Static AppleScript templates: all dynamic inputs arrive exclusively through `argv`.
const OSASCRIPT_SEND_TEXT = [
  "on run argv",
  "  set targetChatId to item 1 of argv",
  "  set targetHandle to item 2 of argv",
  "  set messageText to item 3 of argv",
  '  tell application "Messages"',
  "    try",
  "      set targetChat to first text chat whose id is targetChatId",
  "      send messageText to targetChat",
  "    on error",
  "      try",
  "        set targetService to 1st account whose service type = iMessage",
  "        set targetBuddy to participant targetHandle of targetService",
  "        send messageText to targetBuddy",
  "      on error",
  "        set targetService to 1st service whose service type = iMessage",
  "        set targetBuddy to buddy targetHandle of targetService",
  "        send messageText to targetBuddy",
  "      end try",
  "    end try",
  "  end tell",
  "end run",
].join("\n");

const OSASCRIPT_SEND_FILE = [
  "on run argv",
  "  set targetChatId to item 1 of argv",
  "  set targetHandle to item 2 of argv",
  "  set posixPath to item 3 of argv",
  "  set fileRef to POSIX file posixPath",
  '  tell application "Messages"',
  "    try",
  "      set targetChat to first text chat whose id is targetChatId",
  "      send fileRef to targetChat",
  "    on error",
  "      try",
  "        set targetService to 1st account whose service type = iMessage",
  "        set targetBuddy to participant targetHandle of targetService",
  "        send fileRef to targetBuddy",
  "      on error",
  "        set targetService to 1st service whose service type = iMessage",
  "        set targetBuddy to buddy targetHandle of targetService",
  "        send fileRef to targetBuddy",
  "      end try",
  "    end try",
  "  end tell",
  "end run",
].join("\n");

/** Builds argv for `/usr/bin/osascript` text delivery without any script interpolation. */
export function buildOsascriptSendTextArgs(peerId, recipientHandle, text) {
  return ["-e", OSASCRIPT_SEND_TEXT, "--", String(peerId ?? ""), String(recipientHandle ?? ""), String(text ?? "")];
}

/** Builds argv for `/usr/bin/osascript` file attachment delivery without any script interpolation. */
export function buildOsascriptSendFileArgs(peerId, recipientHandle, filePath) {
  return ["-e", OSASCRIPT_SEND_FILE, "--", String(peerId ?? ""), String(recipientHandle ?? ""), String(filePath ?? "")];
}

/** Normalizes a phone number or Apple ID email handle for allowlist comparison. */
export function normalizeHandle(raw) {
  const value = String(raw ?? "").trim();
  if (!value) return "";
  if (value.includes("@")) return value.toLowerCase();
  const hasPlus = value.startsWith("+");
  const stripped = value.replace(/[\s\-().]/g, "");
  if (/^\+?\d{5,20}$/.test(stripped)) {
    const digits = stripped.replace(/^\+/, "");
    return hasPlus ? `+${digits}` : digits;
  }
  return value.toLowerCase();
}

/** Extracts the recipient handle from a canonical macOS `chat.guid` (e.g. `iMessage;-;+15551234567`). */
export function handleFromPeerId(peerId) {
  const raw = String(peerId ?? "").trim();
  if (!raw) return "";
  const sep = raw.lastIndexOf(";-;");
  if (sep >= 0) return raw.slice(sep + 3).trim();
  const parts = raw.split(";");
  return parts.length >= 3 ? parts.slice(2).join(";").trim() : raw;
}

/** Parses an allowlist supplied as an array or comma/newline-separated string. */
export function normalizeAllowedHandles(input) {
  const rawList = Array.isArray(input)
    ? input
    : typeof input === "string"
      ? input.split(/[\n,;]+/)
      : [];
  const seen = new Set();
  const out = [];
  for (const item of rawList) {
    const norm = normalizeHandle(item);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
  }
  return out;
}

/** Cleans message text by stripping Apple attachment placeholders (U+FFFC) and non-whitespace control chars. */
export function sanitizeMessageText(raw) {
  if (typeof raw !== "string" || !raw) return "";
  return raw
    .replace(/\r\n/g, "\n")
    .replace(/\uFFFC/g, "")
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
    .trim();
}

/** Normalizes message text for outbound echo comparison. */
export function normalizeEchoText(raw) {
  return sanitizeMessageText(raw).replace(/\s+/g, " ").trim();
}

function readTypedstreamLength(buf, offset) {
  if (offset >= buf.length) return null;
  const tag = buf[offset];
  if (tag < 0x80) {
    return { length: tag, nextOffset: offset + 1 };
  }
  if (tag === 0x81) {
    if (offset + 3 > buf.length) return null;
    return { length: buf.readUInt16LE(offset + 1), nextOffset: offset + 3 };
  }
  if (tag === 0x82) {
    if (offset + 5 > buf.length) return null;
    return { length: buf.readUInt32LE(offset + 1), nextOffset: offset + 5 };
  }
  if (tag === 0x83) {
    if (offset + 5 <= buf.length) {
      const len32 = buf.readUInt32LE(offset + 1);
      if (offset + 5 + len32 <= buf.length) return { length: len32, nextOffset: offset + 5 };
    }
    if (offset + 9 <= buf.length) {
      const len64 = Number(buf.readBigUInt64LE(offset + 1));
      if (Number.isSafeInteger(len64) && len64 >= 0 && offset + 9 + len64 <= buf.length) {
        return { length: len64, nextOffset: offset + 9 };
      }
    }
    return null;
  }
  return null;
}

/**
 * Extracts plain UTF-8 text from macOS Messages `message.attributedBody` BLOBs.
 *
 * Apple encodes `NSAttributedString` / `NSMutableAttributedString` in `chat.db`
 * using legacy Objective-C `NSArchiver` (`streamtyped`). Inside the stream, the
 * backing `NSString` payload is introduced by `0x01 0x2b` (`'+'`) followed by a
 * typedstream length prefix (`<0x80` 1B, `0x81` uint16LE, `0x82` uint32LE, `0x83`
 * uint32LE/uint64LE), then `length` UTF-8 bytes terminated by `0x86` (end-of-object).
 */
export function extractAttributedBodyText(input) {
  if (!input) return "";
  let buf;
  if (Buffer.isBuffer(input)) buf = input;
  else if (input instanceof Uint8Array) buf = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  else if (typeof input === "string") buf = Buffer.from(input, "utf8");
  else return "";

  if (buf.length < 4) return "";

  const nsStringMarker = Buffer.from("NSString", "ascii");
  let searchFrom = 0;

  while (searchFrom < buf.length) {
    const markerAt = buf.indexOf(nsStringMarker, searchFrom);
    if (markerAt < 0) break;

    // Scan a bounded window after `NSString` for the typedstream string marker `0x2b` ('+').
    const scanStart = markerAt + nsStringMarker.length;
    const scanLimit = Math.min(buf.length - 1, scanStart + 32);
    for (let cursor = scanStart; cursor < scanLimit; cursor++) {
      if (buf[cursor] !== 0x2b) continue;
      // In Apple's `streamtyped` format, `0x2b` is preceded by `0x01` (or `0x84 0x01`).
      if (cursor > 0 && buf[cursor - 1] !== 0x01 && buf[cursor - 1] !== 0x84 && buf[cursor - 1] !== 0x94) {
        continue;
      }
      const decodedLen = readTypedstreamLength(buf, cursor + 1);
      if (!decodedLen) continue;
      const { length, nextOffset } = decodedLen;
      if (length <= 0 || nextOffset + length > buf.length) continue;

      const endOffset = nextOffset + length;
      // Prefer exact end-of-object framing (`0x86`) when present, or accept end of stream.
      const cleanlyTerminated = endOffset === buf.length || buf[endOffset] === 0x86 || buf[endOffset] === 0x84;
      if (!cleanlyTerminated && buf.includes(0x86, nextOffset)) {
        // Still allow if UTF-8 slice is valid and doesn't overrun into NSDictionary metadata.
        const candidate = buf.subarray(nextOffset, endOffset).toString("utf8");
        if (candidate.includes("NSDictionary") || candidate.includes("__kIM")) continue;
      }
      const text = sanitizeMessageText(buf.subarray(nextOffset, endOffset).toString("utf8"));
      if (text) return text;
    }

    searchFrom = scanStart;
  }

  // Fallback for variant `streamtyped` payloads without an adjacent `NSString` class token
  // (e.g. back-referenced `NSString` class index before `0x01 0x94 0x84 0x01 0x2b`).
  const typedSeq = Buffer.from([0x84, 0x01, 0x2b]);
  let seqAt = buf.indexOf(typedSeq);
  while (seqAt >= 0) {
    const decodedLen = readTypedstreamLength(buf, seqAt + typedSeq.length);
    if (decodedLen && decodedLen.length > 0 && decodedLen.nextOffset + decodedLen.length <= buf.length) {
      const endOffset = decodedLen.nextOffset + decodedLen.length;
      if (endOffset === buf.length || buf[endOffset] === 0x86) {
        const text = sanitizeMessageText(buf.subarray(decodedLen.nextOffset, endOffset).toString("utf8"));
        if (text) return text;
      }
    }
    seqAt = buf.indexOf(typedSeq, seqAt + 1);
  }

  return "";
}

function emptyState() {
  return {
    version: 1,
    status: "unlinked",
    boundPersonaId: null,
    allowedHandles: [],
    pairedPeers: [],
    allowSelfChat: false,
    selfChatPrefix: "",
    lastRowId: null,
    lastPeerId: null,
    pairing: null,
    lastError: null,
    updatedAt: null,
  };
}

function pairingCodeEqual(input, expected) {
  const a = Buffer.from(String(input || ""), "utf8");
  const b = Buffer.from(String(expected || ""), "utf8");
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}

function pairingExpired(pairing, at) {
  return !pairing || typeof pairing.code !== "string" || typeof pairing.expiresAt !== "number" || pairing.expiresAt <= at;
}

function mimeTypeForFileName(fileName) {
  return EXTENSION_MIME_TYPES.get(path.extname(String(fileName || "")).toLowerCase());
}

function chunkText(text, maxLen = MAX_CHUNK_CHARS) {
  const source = String(text ?? "");
  if (!source) return [];
  if (source.length <= maxLen) return [source];
  const chunks = [];
  let rest = source;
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

function isExecutableFile(filePath) {
  if (!filePath || typeof filePath !== "string") return false;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function defaultExecFile(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: DEFAULT_SEND_TIMEOUT_MS, maxBuffer: 1024 * 1024, ...options }, (error, stdout, stderr) => {
      if (error) {
        const detail = String(stderr || error.message || "").trim();
        const wrapped = new Error(detail || `${path.basename(file)} failed`);
        wrapped.code = error.code;
        wrapped.stderr = stderr;
        reject(wrapped);
        return;
      }
      resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
  });
}

function resolveImsgBinary({ imsgPath, env = process.env, homeDir = os.homedir() } = {}) {
  if (typeof imsgPath === "string" && imsgPath.trim()) {
    return isExecutableFile(imsgPath.trim()) ? imsgPath.trim() : null;
  }
  const pathEntries = String(env?.PATH || "")
    .split(path.delimiter)
    .filter(Boolean)
    .map((dir) => path.join(dir, "imsg"));
  const candidates = [
    ...pathEntries,
    ...IMSG_CANDIDATE_PATHS,
    path.join(homeDir, ".local", "bin", "imsg"),
  ];
  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

function isWithinRoot(targetPath, rootPath) {
  const rel = path.relative(rootPath, targetPath);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function createIMessageChannel(options = {}) {
  const {
    home,
    deliver,
    onStatusChange,
    now = () => Date.now(),
    platform = process.platform,
    homeDir = os.homedir(),
    dbPath = path.join(homeDir, "Library", "Messages", "chat.db"),
    attachmentsRoot = path.join(homeDir, "Library", "Messages", "Attachments"),
    imsgPath,
    osascriptPath = "/usr/bin/osascript",
    openPath = "/usr/bin/open",
    sender: customSender,
    execFileImpl = defaultExecFile,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    maxMediaBytes = DEFAULT_MAX_MEDIA_BYTES,
    echoTtlMs = DEFAULT_ECHO_TTL_MS,
    echoCacheSize = DEFAULT_ECHO_CACHE_SIZE,
    env = process.env,
  } = options;

  if (!home) throw new Error("imessage-local: home directory is required");
  if (!deliver) throw new Error("imessage-local: deliver callback is required");

  const platformSupported = platform === "darwin";
  const mediaByteLimit = Number.isFinite(maxMediaBytes) && maxMediaBytes > 0 ? Math.floor(maxMediaBytes) : DEFAULT_MAX_MEDIA_BYTES;
  const intervalMs = Number.isFinite(pollIntervalMs) && pollIntervalMs >= 20 ? Math.floor(pollIntervalMs) : DEFAULT_POLL_INTERVAL_MS;
  const channelsDir = path.join(home, "channels");
  const stateFile = path.join(channelsDir, "imessage.json");
  const mediaCacheDir = mediaCacheDirFor(home);

  let state = emptyState();
  let loaded = false;
  let stateLoadError = null;
  let lifecycleGeneration = 0;
  let writeQueue = Promise.resolve();
  let polling = false;
  let pollingGeneration = 0;
  let pollTimer = null;
  let pollInFlight = false;

  // Bounded ring buffer of recently sent outbound messages to prevent echo loops.
  const outboundEchoes = [];
  // Recently processed ROWIDs to prevent duplicate delivery across overlapping reads.
  const processedRowIds = new Set();
  const pairingHintAt = new Map();
  const peerSendQueues = new Map();

  let probeState = {
    platformSupported,
    fullDiskAccess: false,
    helperReady: false,
    senderMode: "none",
    imsgBin: null,
    probeError: null,
  };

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
        status: parsed.status === "connected" || parsed.status === "error" ? parsed.status : "unlinked",
        boundPersonaId: typeof parsed.boundPersonaId === "string" && parsed.boundPersonaId ? parsed.boundPersonaId : null,
        allowedHandles: normalizeAllowedHandles(parsed.allowedHandles),
        pairedPeers: Array.isArray(parsed.pairedPeers) ? parsed.pairedPeers.filter((x) => typeof x === "string" && x) : [],
        allowSelfChat: Boolean(parsed.allowSelfChat),
        selfChatPrefix: typeof parsed.selfChatPrefix === "string" ? parsed.selfChatPrefix.trim().slice(0, 32) : "",
        lastRowId: Number.isInteger(parsed.lastRowId) && parsed.lastRowId >= 0 ? parsed.lastRowId : null,
        lastPeerId: typeof parsed.lastPeerId === "string" && parsed.lastPeerId ? parsed.lastPeerId : null,
        pairing: normalizePairing(parsed.pairing),
        lastError: typeof parsed.lastError === "string" && parsed.lastError ? parsed.lastError : null,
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
        console.warn("imessage-local: channel state could not be loaded; existing state file left untouched", stateLoadError);
      }
    }
    probeEnvironment();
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

  function openChatDbReadOnly() {
    const DatabaseSync = loadDatabaseSync();
    return new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 });
  }

  function queryMaxRowId() {
    const db = openChatDbReadOnly();
    try {
      const row = db.prepare("SELECT COALESCE(MAX(ROWID), 0) AS maxRowId FROM message").get();
      return Number.isFinite(Number(row?.maxRowId)) ? Number(row.maxRowId) : 0;
    } finally {
      try {
        db.close();
      } catch {}
    }
  }

  function probeEnvironment() {
    if (!platformSupported) {
      probeState = {
        platformSupported: false,
        fullDiskAccess: false,
        helperReady: false,
        senderMode: "none",
        imsgBin: null,
        probeError: null,
      };
      return probeState;
    }

    let fullDiskAccess = false;
    let probeError = null;
    try {
      fs.accessSync(dbPath, fs.constants.R_OK);
      queryMaxRowId();
      fullDiskAccess = true;
    } catch (error) {
      fullDiskAccess = false;
      probeError = error instanceof Error ? error.message : String(error);
    }

    let helperReady = false;
    let senderMode = "none";
    let imsgBin = null;
    if (customSender) {
      helperReady = customSender.ready !== false;
      senderMode = typeof customSender.mode === "string" && customSender.mode ? customSender.mode : "custom";
    } else {
      imsgBin = resolveImsgBinary({ imsgPath, env, homeDir });
      if (imsgBin) {
        helperReady = true;
        senderMode = "imsg";
      } else if (isExecutableFile(osascriptPath)) {
        helperReady = true;
        senderMode = "osascript";
      }
    }

    probeState = {
      platformSupported: true,
      fullDiskAccess,
      helperReady,
      senderMode,
      imsgBin,
      probeError,
    };
    return probeState;
  }

  function pruneEchoes(at = now()) {
    const cutoff = at - echoTtlMs;
    while (outboundEchoes.length > 0 && outboundEchoes[0].timestamp < cutoff) {
      outboundEchoes.shift();
    }
    while (outboundEchoes.length > echoCacheSize) {
      outboundEchoes.shift();
    }
  }

  function recordOutboundEcho(peerId, text, mediaName = "") {
    const at = now();
    pruneEchoes(at);
    const normalizedText = normalizeEchoText(text);
    const normalizedPeerHandle = normalizeHandle(handleFromPeerId(peerId));
    if (!normalizedText && !mediaName) return;
    outboundEchoes.push({
      peerId: String(peerId ?? ""),
      handle: normalizedPeerHandle,
      normalizedText,
      mediaName: String(mediaName || ""),
      timestamp: at,
      matchedFromMe: false,
      matchedFromPeer: false,
    });
    pruneEchoes(at);
  }

  function consumeMatchingEcho(peerId, senderHandle, text, attachmentNames = [], isFromMe = false) {
    // In regular 2-party chats (`allowSelfChat === false`), `is_from_me === 1` rows
    // are already filtered out; a remote contact replying with the same word must not be dropped.
    if (!isFromMe && !state.allowSelfChat) return false;
    const at = now();
    pruneEchoes(at);
    const normalizedText = normalizeEchoText(text);
    const normalizedPeerHandle = normalizeHandle(senderHandle || handleFromPeerId(peerId));

    for (let i = 0; i < outboundEchoes.length; i++) {
      const entry = outboundEchoes[i];
      if (isFromMe ? entry.matchedFromMe : entry.matchedFromPeer) continue;
      const peerMatch =
        (entry.peerId && entry.peerId === peerId) ||
        (entry.handle && normalizedPeerHandle && entry.handle === normalizedPeerHandle);
      if (!peerMatch) continue;
      const textMatch = Boolean(normalizedText && entry.normalizedText && entry.normalizedText === normalizedText);
      const mediaMatch = Boolean(!normalizedText && entry.mediaName && attachmentNames.includes(entry.mediaName));
      if (!textMatch && !mediaMatch) continue;

      if (isFromMe) entry.matchedFromMe = true;
      else entry.matchedFromPeer = true;
      if (entry.matchedFromMe && entry.matchedFromPeer) {
        outboundEchoes.splice(i, 1);
      }
      return true;
    }
    return false;
  }

  function rememberProcessedRow(rowId) {
    processedRowIds.add(rowId);
    if (processedRowIds.size > MAX_PROCESSED_ROWIDS) {
      const oldest = processedRowIds.values().next().value;
      processedRowIds.delete(oldest);
    }
  }

  function queryNewMessages(afterRowId) {
    const db = openChatDbReadOnly();
    try {
      const cols = new Set(db.prepare("PRAGMA table_info(message)").all().map((row) => String(row.name)));
      const hasAttributedBody = cols.has("attributedBody");
      const hasAssociatedType = cols.has("associated_message_type");
      const hasItemType = cols.has("item_type");
      const hasDateRetracted = cols.has("date_retracted");
      const hasCacheAttachments = cols.has("cache_has_attachments");

      const tables = new Set(
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => String(row.name)),
      );
      const hasHandle = tables.has("handle");
      const hasChat = tables.has("chat") && tables.has("chat_message_join");
      const hasAttachments = tables.has("attachment") && tables.has("message_attachment_join");

      const maxRow = db.prepare("SELECT COALESCE(MAX(ROWID), 0) AS maxRowId FROM message").get();
      const maxRowId = Number.isFinite(Number(maxRow?.maxRowId)) ? Number(maxRow.maxRowId) : 0;

      const selectParts = [
        "m.ROWID AS rowId",
        "m.guid AS guid",
        "m.text AS text",
        hasAttributedBody ? "m.attributedBody AS attributedBody" : "NULL AS attributedBody",
        "m.is_from_me AS isFromMe",
        "m.date AS messageDate",
        hasAssociatedType ? "COALESCE(m.associated_message_type, 0) AS associatedMessageType" : "0 AS associatedMessageType",
        hasItemType ? "COALESCE(m.item_type, 0) AS itemType" : "0 AS itemType",
        hasDateRetracted ? "COALESCE(m.date_retracted, 0) AS dateRetracted" : "0 AS dateRetracted",
        hasCacheAttachments ? "COALESCE(m.cache_has_attachments, 0) AS cacheHasAttachments" : "0 AS cacheHasAttachments",
        hasHandle ? "h.id AS handleId" : "NULL AS handleId",
        hasChat ? "c.guid AS chatGuid" : "NULL AS chatGuid",
        hasChat ? "c.chat_identifier AS chatIdentifier" : "NULL AS chatIdentifier",
        hasChat ? "c.display_name AS chatDisplayName" : "NULL AS chatDisplayName",
      ];

      const joins = [
        hasHandle ? "LEFT JOIN handle h ON h.ROWID = m.handle_id" : "",
        hasChat ? "LEFT JOIN chat_message_join cmj ON cmj.message_id = m.ROWID" : "",
        hasChat ? "LEFT JOIN chat c ON c.ROWID = cmj.chat_id" : "",
      ].filter(Boolean);

      const sql = `
        SELECT ${selectParts.join(", ")}
        FROM message m
        ${joins.join("\n        ")}
        WHERE m.ROWID > ?
        ORDER BY m.ROWID ASC
        LIMIT 100
      `;
      const rawRows = db.prepare(sql).all(afterRowId);

      // Deduplicate rows if a message belongs to multiple chat joins (keep first chat row).
      const rowsById = new Map();
      for (const row of rawRows) {
        const id = Number(row.rowId);
        if (!Number.isInteger(id) || rowsById.has(id)) continue;
        rowsById.set(id, { ...row, rowId: id, attachments: [] });
      }

      if (hasAttachments && rowsById.size > 0) {
        const attStmt = db.prepare(`
          SELECT a.ROWID AS rowId, a.filename AS filename, a.mime_type AS mimeType,
                 a.transfer_name AS transferName, a.total_bytes AS totalBytes
          FROM message_attachment_join maj
          JOIN attachment a ON a.ROWID = maj.attachment_id
          WHERE maj.message_id = ?
          ORDER BY a.ROWID ASC
        `);
        for (const [msgRowId, entry] of rowsById) {
          const attRows = attStmt.all(msgRowId);
          entry.attachments = attRows.map((a) => ({
            filename: typeof a.filename === "string" ? a.filename : "",
            mimeType: typeof a.mimeType === "string" ? a.mimeType : "",
            transferName: typeof a.transferName === "string" ? a.transferName : "",
            totalBytes: Number(a.totalBytes) || 0,
          }));
        }
      }

      return { maxRowId, rows: [...rowsById.values()] };
    } finally {
      try {
        db.close();
      } catch {}
    }
  }

  function expandTilde(filePath) {
    const raw = String(filePath ?? "").trim();
    if (!raw) return "";
    if (raw === "~") return homeDir;
    if (raw.startsWith("~/")) return path.join(homeDir, raw.slice(2));
    return raw;
  }

  async function cacheInboundAttachment(att) {
    const expanded = expandTilde(att.filename);
    if (!expanded) return null;
    const resolvedRoot = path.resolve(attachmentsRoot);
    const resolvedTarget = path.resolve(expanded);
    if (!isWithinRoot(resolvedTarget, resolvedRoot)) {
      console.warn("imessage-local: rejected attachment outside Messages attachments root");
      return null;
    }

    let realRoot = resolvedRoot;
    let realTarget = resolvedTarget;
    try {
      realRoot = await fsp.realpath(resolvedRoot);
      realTarget = await fsp.realpath(resolvedTarget);
    } catch {
      return null;
    }
    if (!isWithinRoot(realTarget, realRoot)) {
      console.warn("imessage-local: rejected symlinked attachment outside Messages attachments root");
      return null;
    }

    const stat = await fsp.stat(realTarget).catch(() => null);
    if (!stat?.isFile() || stat.size <= 0 || stat.size > mediaByteLimit) return null;

    const bytes = await fsp.readFile(realTarget);
    if (!bytes.length || bytes.length > mediaByteLimit) return null;

    const fileName = att.transferName || path.basename(realTarget);
    const mimeType =
      (typeof att.mimeType === "string" && att.mimeType.trim()) ||
      mimeTypeForFileName(fileName) ||
      "application/octet-stream";

    const cached = await materializeMediaCacheBuffer(mediaCacheDir, bytes, mimeType, fileName);
    return {
      path: cached.path,
      mimeType,
      name: fileName,
    };
  }

  function isPeerAuthorized(peerId, senderHandle) {
    if (state.allowedHandles.length > 0) {
      const normalized = normalizeHandle(senderHandle || handleFromPeerId(peerId));
      return Boolean(normalized && state.allowedHandles.includes(normalized));
    }
    return state.pairedPeers.includes(peerId);
  }

  async function handlePairing(peerId, text) {
    await ensurePairingCode();
    const pairing = state.pairing;
    const at = now();
    if (pairing.lockedUntil > at) {
      await sendReply(peerId, "Pairing is temporarily locked. Please try again later.");
      return;
    }
    const trimmed = String(text ?? "").trim();
    if (pairingCodeEqual(trimmed, pairing.code)) {
      if (!state.pairedPeers.includes(peerId)) state.pairedPeers.push(peerId);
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
        pairing.lockedUntil = at + PAIRING_LOCK_MS;
        pairing.failedAttempts = 0;
        rotatePairingCode();
        state.pairing.lockedUntil = pairing.lockedUntil;
      }
      await saveState();
      await sendReply(
        peerId,
        pairing.lockedUntil > at ? "Too many incorrect attempts. Pairing is temporarily locked." : "Incorrect pairing code.",
      );
      return;
    }
    const lastHint = pairingHintAt.get(peerId) ?? 0;
    if (at - lastHint >= PAIRING_HINT_COOLDOWN_MS) {
      pairingHintAt.set(peerId, at);
      await sendReply(peerId, "Please enter the 6-digit pairing code shown in pipi on your desktop.");
    }
  }

  async function processMessageRow(row, generation) {
    if (generation !== pollingGeneration || !polling) return;
    const rowId = row.rowId;
    if (processedRowIds.has(rowId)) return;
    rememberProcessedRow(rowId);

    // Filter Tapback reactions, group metadata actions, and retracted messages.
    if (Number(row.associatedMessageType) !== 0) return;
    if (Number(row.itemType) !== 0) return;
    if (Number(row.dateRetracted) !== 0) return;

    const isFromMe = Number(row.isFromMe) === 1;
    if (isFromMe && !state.allowSelfChat) return;

    const peerId =
      (typeof row.chatGuid === "string" && row.chatGuid.trim()) ||
      (typeof row.chatIdentifier === "string" && row.chatIdentifier.trim() ? `iMessage;-;${row.chatIdentifier.trim()}` : "") ||
      (typeof row.handleId === "string" && row.handleId.trim() ? `iMessage;-;${row.handleId.trim()}` : "");
    if (!peerId) return;

    const senderHandle =
      (typeof row.handleId === "string" && row.handleId.trim()) ||
      (typeof row.chatIdentifier === "string" && row.chatIdentifier.trim()) ||
      handleFromPeerId(peerId);

    // Extract text from `message.text` or fall back to Apple `attributedBody` blob.
    let text = sanitizeMessageText(typeof row.text === "string" ? row.text : "");
    if (!text && row.attributedBody) {
      text = extractAttributedBodyText(row.attributedBody);
    }

    const attachmentNames = (row.attachments || [])
      .map((a) => a.transferName || path.basename(String(a.filename || "")))
      .filter(Boolean);

    // Outbound echo guard: prevents self-chat or mirrored outbound echoes from ever looping.
    if (consumeMatchingEcho(peerId, senderHandle, text, attachmentNames, isFromMe)) {
      return;
    }

    // Optional prefix filter when `allowSelfChat` is enabled.
    if (isFromMe && state.selfChatPrefix) {
      if (!text.startsWith(state.selfChatPrefix)) return;
      text = text.slice(state.selfChatPrefix.length).trim();
    }

    // Security gate: explicit allowlist OR 6-digit pairing gate when allowlist is empty.
    if (!isPeerAuthorized(peerId, senderHandle)) {
      if (state.allowedHandles.length > 0) {
        // Explicit whitelist is active: silently ignore non-whitelisted senders.
        return;
      }
      if (text) {
        await handlePairing(peerId, text);
      }
      return;
    }

    // Copy validated inbound attachments into pipi's media-cache.
    const attachments = [];
    for (const att of row.attachments || []) {
      if (generation !== pollingGeneration || !polling) return;
      try {
        const cached = await cacheInboundAttachment(att);
        if (cached) attachments.push(cached);
      } catch (error) {
        console.error("imessage-local: attachment cache failed", error);
      }
    }

    if (!text && attachments.length === 0) return;

    state.lastPeerId = peerId;
    const fromLabel =
      (typeof row.chatDisplayName === "string" && row.chatDisplayName.trim()) ||
      `iMessage (${senderHandle || peerId})`;

    await deliver({
      text: text || "(media)",
      attachments: attachments.length > 0 ? attachments : undefined,
      personaId: state.boundPersonaId,
      peerId,
      fromLabel,
    });
  }

  async function pollOnce(generation = pollingGeneration) {
    if (!platformSupported || !polling || generation !== pollingGeneration || pollInFlight) return;
    if (state.status !== "connected" || !state.boundPersonaId) return;
    pollInFlight = true;
    try {
      if (state.lastRowId === null) {
        state.lastRowId = queryMaxRowId();
        await saveState();
        return;
      }
      const { maxRowId, rows } = queryNewMessages(state.lastRowId);
      if (generation !== pollingGeneration || !polling) return;

      // If chat.db was reset/truncated, re-anchor safely without replaying old rows.
      if (maxRowId < state.lastRowId) {
        state.lastRowId = maxRowId;
        await saveState();
        return;
      }

      let cursorChanged = false;
      for (const row of rows) {
        if (generation !== pollingGeneration || !polling) break;
        if (row.rowId > state.lastRowId) {
          state.lastRowId = row.rowId;
          cursorChanged = true;
        }
        await processMessageRow(row, generation);
      }
      if (cursorChanged) {
        await saveState();
      }
      if (state.lastError) {
        state.lastError = null;
        await saveState();
        onStatusChange?.(await getStatus());
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (state.lastError !== message) {
        state.lastError = message;
        probeEnvironment();
        await saveState();
        onStatusChange?.(await getStatus());
      }
    } finally {
      pollInFlight = false;
      if (polling && generation === pollingGeneration) {
        scheduleNextPoll(generation);
      }
    }
  }

  function scheduleNextPoll(generation) {
    if (!polling || generation !== pollingGeneration) return;
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = setTimeout(() => {
      pollTimer = null;
      void pollOnce(generation);
    }, intervalMs);
    pollTimer.unref?.();
  }

  function start() {
    if (!platformSupported || polling || state.status !== "connected" || !state.boundPersonaId) return;
    probeEnvironment();
    if (!probeState.fullDiskAccess || !probeState.helperReady) return;
    polling = true;
    pollingGeneration += 1;
    const generation = pollingGeneration;
    void pollOnce(generation);
  }

  function stop() {
    polling = false;
    pollingGeneration += 1;
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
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

  async function dispatchText(peerId, text) {
    const recipient = handleFromPeerId(peerId);
    recordOutboundEcho(peerId, text);

    if (customSender) {
      await customSender.sendText(peerId, text, { handle: recipient });
      return;
    }
    if (!platformSupported) throw new Error("imessage-local: unsupported platform");
    const envProbe = probeState.helperReady ? probeState : probeEnvironment();
    if (!envProbe.helperReady) throw new Error("imessage-local: no macOS Messages sender available");

    if (envProbe.senderMode === "imsg" && envProbe.imsgBin) {
      await execFileImpl(envProbe.imsgBin, ["send", "--to", recipient || peerId, "--text", text]);
      return;
    }
    const args = buildOsascriptSendTextArgs(peerId, recipient || peerId, text);
    await execFileImpl(osascriptPath, args);
  }

  async function dispatchFile(peerId, media) {
    if (!media?.path) throw new Error("imessage-local: media path is required");
    const resolved = path.resolve(String(media.path));
    const stat = await fsp.stat(resolved);
    if (!stat.isFile()) throw new Error(`imessage-local: media path is not a file: ${resolved}`);
    if (stat.size > mediaByteLimit) {
      throw new Error(`imessage-local: attachment exceeds ${Math.floor(mediaByteLimit / (1024 * 1024))} MB limit`);
    }

    const recipient = handleFromPeerId(peerId);
    const fileName = media.name || path.basename(resolved);
    recordOutboundEcho(peerId, "", fileName);

    if (customSender) {
      if (typeof customSender.sendFile === "function") {
        await customSender.sendFile(peerId, resolved, { handle: recipient, name: fileName, mimeType: media.mimeType });
      }
      return;
    }
    if (!platformSupported) throw new Error("imessage-local: unsupported platform");
    const envProbe = probeState.helperReady ? probeState : probeEnvironment();
    if (!envProbe.helperReady) throw new Error("imessage-local: no macOS Messages sender available");

    if (envProbe.senderMode === "imsg" && envProbe.imsgBin) {
      await execFileImpl(envProbe.imsgBin, ["send", "--to", recipient || peerId, "--file", resolved]);
      return;
    }
    const args = buildOsascriptSendFileArgs(peerId, recipient || peerId, resolved);
    await execFileImpl(osascriptPath, args);
  }

  async function sendReplyNow(peerId, text) {
    if (!platformSupported || state.status !== "connected") return;
    const chunks = chunkText(String(text ?? ""));
    if (!chunks.length) return;
    if (chunks.length > 1) recordOutboundEcho(peerId, String(text ?? ""));
    for (const chunk of chunks) {
      await dispatchText(peerId, chunk);
    }
  }

  async function sendMediaNow(peerId, media, caption = "") {
    if (!platformSupported || state.status !== "connected") return;
    if (caption) await sendReplyNow(peerId, caption);
    await dispatchFile(peerId, media);
  }

  async function sendTurnNow(peerId, { text = "", media = [] } = {}) {
    if (!platformSupported || state.status !== "connected") return;
    const chunks = chunkText(String(text ?? ""));
    const mediaList = (Array.isArray(media) ? media : []).filter((item) => item && typeof item === "object");
    if (chunks.length === 0 && mediaList.length === 0) return;

    if (chunks.length > 1) recordOutboundEcho(peerId, String(text ?? ""));
    for (const chunk of chunks) {
      await dispatchText(peerId, chunk);
    }
    const mediaErrors = [];
    for (const item of mediaList) {
      try {
        await dispatchFile(peerId, item);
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

  async function getStatus() {
    await ensureLoaded();
    const envProbe = probeEnvironment();
    const effectiveStatus = envProbe.platformSupported ? state.status : "unlinked";
    if (effectiveStatus === "connected") {
      await ensurePairingCode();
    }
    const lastError = envProbe.platformSupported ? state.lastError || null : null;
    return {
      channelType: "imessage",
      status: effectiveStatus,
      accountId: effectiveStatus === "connected" ? "local-imessage" : null,
      boundPersonaId: state.boundPersonaId,
      ...(effectiveStatus === "connected" && state.pairing
        ? {
            pairingCode: state.pairing.code,
            pairingExpiresAt: state.pairing.expiresAt,
            pairingRotation: state.pairing.rotation,
          }
        : {}),
      pairedCount: state.pairedPeers.length,
      ...(lastError ? { error: lastError } : {}),
      meta: {
        platformSupported: envProbe.platformSupported,
        fullDiskAccess: envProbe.fullDiskAccess,
        helperReady: envProbe.helperReady,
        senderMode: envProbe.senderMode,
        allowSelfChat: Boolean(state.allowSelfChat),
        selfChatPrefix: state.selfChatPrefix || "",
        allowedHandles: [...state.allowedHandles],
        allowedHandlesCount: state.allowedHandles.length,
        lastError,
      },
    };
  }

  function redactStatus(status, clientScope) {
    const scoped = { ...(status || {}) };
    if (clientScope === "read-only") {
      delete scoped.pairingCode;
      delete scoped.pairingExpiresAt;
      delete scoped.pairingRotation;
      if (scoped.meta && typeof scoped.meta === "object") {
        const nextMeta = { ...scoped.meta };
        delete nextMeta.allowedHandles;
        scoped.meta = nextMeta;
      }
    }
    return scoped;
  }

  async function bindPersona(personaId) {
    await ensureLoaded();
    state.boundPersonaId = personaId;
    await saveState();
    if (platformSupported && state.status === "connected") start();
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

  async function disconnect() {
    stop();
    lifecycleGeneration += 1;
    state = emptyState();
    loaded = true;
    stateLoadError = null;
    try {
      await fsp.unlink(stateFile);
    } catch {}
    outboundEchoes.length = 0;
    processedRowIds.clear();
    pairingHintAt.clear();
    peerSendQueues.clear();
    onStatusChange?.(await getStatus());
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

  function applyConfigPatch(params = {}) {
    let changed = false;
    if (params.allowedHandles !== undefined) {
      state.allowedHandles = normalizeAllowedHandles(params.allowedHandles);
      changed = true;
    }
    if (typeof params.allowSelfChat === "boolean") {
      state.allowSelfChat = params.allowSelfChat;
      changed = true;
    }
    if (typeof params.selfChatPrefix === "string") {
      state.selfChatPrefix = params.selfChatPrefix.trim().slice(0, 32);
      changed = true;
    }
    return changed;
  }

  async function connect(params = {}) {
    await ensureLoaded();
    applyConfigPatch(params);
    const envProbe = probeEnvironment();
    if (!envProbe.platformSupported) {
      const status = await getStatus();
      return { ...status, ok: false, error: "iMessage is only supported on macOS." };
    }
    if (!envProbe.fullDiskAccess) {
      state.lastError = "Full Disk Access is required to read ~/Library/Messages/chat.db.";
      await saveState();
      const status = await getStatus();
      onStatusChange?.(status);
      return { ...status, ok: false, error: state.lastError };
    }
    if (!envProbe.helperReady) {
      state.lastError = "No macOS Messages sender (imsg or osascript) is available.";
      await saveState();
      const status = await getStatus();
      onStatusChange?.(status);
      return { ...status, ok: false, error: state.lastError };
    }

    // First-time connection anchors `lastRowId` to current MAX(ROWID) to prevent historical replay.
    if (state.lastRowId === null) {
      state.lastRowId = queryMaxRowId();
    }
    state.status = "connected";
    state.lastError = null;
    if (pairingExpired(state.pairing, now())) rotatePairingCode();
    stateLoadError = null;
    loaded = true;
    await saveState();
    if (state.boundPersonaId) start();
    const status = await getStatus();
    onStatusChange?.(status);
    return { ...status, ok: true };
  }

  async function handleAction(action, params = {}) {
    await ensureLoaded();
    if (action === "check_permissions") {
      const status = await getStatus();
      onStatusChange?.(status);
      return status;
    }
    if (action === "connect") {
      return connect(params);
    }
    if (action === "update_config" || action === "set_allowlist") {
      applyConfigPatch(params);
      await saveState();
      const status = await getStatus();
      onStatusChange?.(status);
      return status;
    }
    if (action === "pair_reset") {
      return resetPairing();
    }
    if (action === "open_fda_settings") {
      let opened = false;
      if (platformSupported && params.launch !== false && isExecutableFile(openPath)) {
        try {
          await execFileImpl(openPath, [IMESSAGE_FDA_SETTINGS_URL]);
          opened = true;
        } catch {}
      }
      return { ok: platformSupported, opened, url: IMESSAGE_FDA_SETTINGS_URL };
    }
    throw new Error(`imessage-local: unsupported action "${String(action ?? "")}"`);
  }

  function defaultPeerId() {
    if (state.lastPeerId) {
      if (state.allowedHandles.length > 0) {
        const handle = normalizeHandle(handleFromPeerId(state.lastPeerId));
        if (handle && state.allowedHandles.includes(handle)) return state.lastPeerId;
      } else if (state.pairedPeers.includes(state.lastPeerId)) {
        return state.lastPeerId;
      }
    }
    if (state.allowedHandles.length > 0) {
      return `iMessage;-;${state.allowedHandles[0]}`;
    }
    if (state.pairedPeers.length > 0) {
      return state.pairedPeers[state.pairedPeers.length - 1];
    }
    return null;
  }

  function getOutboundHook() {
    if (!platformSupported || state.status !== "connected" || !state.boundPersonaId) return null;
    return {
      channelType: "imessage",
      personaId: state.boundPersonaId,
      sendReply,
      sendMedia,
      sendTurn,
      defaultPeerId,
    };
  }

  async function shutdown() {
    stop();
    await writeQueue.catch(() => undefined);
  }

  return {
    type: "imessage",
    displayName: "iMessage",
    capabilities: Object.freeze({
      pairing: true,
      qrAuth: false,
      mediaInbound: true,
      mediaOutbound: true,
      typing: false,
      asyncPush: true,
    }),
    loadState,
    start,
    stop,
    shutdown,
    getStatus,
    redactStatus,
    bindPersona,
    unbindPersona,
    getOutboundHook,
    disconnect,
    handleAction,
    // Exposed for deterministic tests without timers:
    pollOnce: () => pollOnce(pollingGeneration),
  };
}
