// Generic external channel registry & adapter contract for pipi-daemon.
//
// Decouples daemon routing, lifecycle boot/shutdown, attachment planning,
// persona binding/self-healing, read-only status redaction, and outbound
// settled/async/blocked dispatch from any specific channel implementation.
import fs from "node:fs";
import { stripPersonaContext } from "./message-edits.mjs";

const CHANNEL_TYPE_RE = /^[a-z][a-z0-9-]{0,31}$/;
const RESERVED_CHANNEL_TYPES = new Set(["group", "user", "external"]);
const DEFAULT_SENSITIVE_STATUS_FIELDS = Object.freeze([
  "pairingCode",
  "pairingExpiresAt",
  "pairingRotation",
  "token",
  "botToken",
  "appToken",
  "secret",
]);

/** Builds a daemon attachment plan (`{ images, files }`) from adapter-downloaded local files. */
export function channelAttachmentPlan(attachments) {
  if (!Array.isArray(attachments) || attachments.length === 0) return undefined;
  const plan = { images: [], files: [] };
  for (const item of attachments) {
    if (!item || typeof item.path !== "string" || !item.path) continue;
    let bytes;
    try {
      bytes = fs.statSync(item.path).size;
    } catch {}
    const wire = {
      path: item.path,
      ...(typeof item.name === "string" && item.name ? { name: item.name } : {}),
      ...(typeof item.mimeType === "string" && item.mimeType ? { mimeType: item.mimeType } : {}),
      ...(typeof bytes === "number" ? { bytes } : {}),
    };
    if (String(item.mimeType || "").startsWith("image/")) plan.images.push({ ...wire, kind: "image" });
    else plan.files.push({ ...wire, kind: "file" });
  }
  return plan.images.length || plan.files.length ? plan : undefined;
}

/** Strips protocol wrappers and silent markers before forwarding an answer to an external channel. */
export function sanitizeChannelReply(
  answer,
  {
    isNoopReply = (value) => /^`*\s*<pipi-noop\s*\/?>\s*`*$/i.test(String(value ?? "").replace(/[\u200b-\u200d\u2060\ufeff]/g, "").trim()),
    isSilentEditReply,
  } = {},
) {
  const text = stripPersonaContext(String(answer ?? "")).trim();
  if (!text) return "";
  if (isNoopReply?.(text) || isSilentEditReply?.(text)) return "";
  if (text.startsWith("<pipi-message") || text.startsWith("<USER_REQUEST>") || text.startsWith("<pipi-event")) return "";
  return text;
}

/** Redacts sensitive fields from a channel status snapshot for read-only clients. */
export function redactChannelStatus(channelType, status, clientScope, adapter) {
  const scoped = { channelType, ...(status || { status: "unlinked" }) };
  if (clientScope === "read-only") {
    for (const field of DEFAULT_SENSITIVE_STATUS_FIELDS) delete scoped[field];
    if (typeof adapter?.redactStatus === "function") {
      return { channelType, ...(adapter.redactStatus(scoped, clientScope) || scoped) };
    }
  }
  return scoped;
}

function validateAdapter(adapter) {
  if (!adapter || typeof adapter !== "object") throw new Error("channel adapter must be an object");
  const type = typeof adapter.type === "string" ? adapter.type.trim() : "";
  if (!type || !CHANNEL_TYPE_RE.test(type) || RESERVED_CHANNEL_TYPES.has(type)) {
    throw new Error(`invalid channel adapter type "${String(adapter.type ?? "")}"`);
  }
  const required = ["loadState", "getStatus", "bindPersona", "unbindPersona", "getOutboundHook", "disconnect", "shutdown"];
  for (const method of required) {
    if (typeof adapter[method] !== "function") {
      throw new Error(`channel adapter "${type}" is missing required method "${method}"`);
    }
  }
  if (typeof adapter.start !== "function" && typeof adapter.startPolling !== "function") {
    throw new Error(`channel adapter "${type}" is missing required method "start"`);
  }
  if (typeof adapter.stop !== "function" && typeof adapter.stopPolling !== "function") {
    throw new Error(`channel adapter "${type}" is missing required method "stop"`);
  }
  return type;
}

export function createChannelRegistry(options = {}) {
  const {
    findPersonaSession,
    findUniqueCompanionPersonaId,
    channelTypeForPreset,
    normalizePersonaId = (value) => String(value ?? "").trim(),
    deliverInbound,
    onStatusChange,
    isNoopReply = (text) => /^`*\s*<pipi-noop\s*\/?>\s*`*$/i.test(String(text ?? "").replace(/[\u200b-\u200d\u2060\ufeff]/g, "").trim()),
    isSilentEditReply = () => false,
    defaultPersonaId = "default",
    logger = console,
  } = options;

  const adapters = new Map();
  const statusCache = new Map();

  function requireAdapter(channelType) {
    const type = typeof channelType === "string" ? channelType.trim() : "";
    const adapter = adapters.get(type);
    if (!adapter) throw new Error(`unknown channel "${type || "unknown"}"`);
    return adapter;
  }

  function register(adapter) {
    const type = validateAdapter(adapter);
    if (adapters.has(type)) throw new Error(`channel adapter "${type}" is already registered`);
    adapters.set(type, adapter);
    statusCache.set(type, { channelType: type, status: "unlinked" });
    return adapter;
  }

  function get(channelType) {
    return typeof channelType === "string" ? adapters.get(channelType) : undefined;
  }

  function list() {
    return [...adapters.values()];
  }

  function types() {
    return [...adapters.keys()];
  }

  function formatInitiator(channelType, peerId) {
    return `${channelType}:${peerId}`;
  }

  function parseInitiator(initiator) {
    if (typeof initiator !== "string") return undefined;
    const sep = initiator.indexOf(":");
    if (sep <= 0) return undefined;
    const channelType = initiator.slice(0, sep);
    if (!adapters.has(channelType)) return undefined;
    const peerId = initiator.slice(sep + 1);
    if (!peerId) return undefined;
    return { channelType, peerId };
  }

  function routeKeyForInitiator(initiator) {
    const parsed = parseInitiator(initiator);
    return parsed ? formatInitiator(parsed.channelType, parsed.peerId) : undefined;
  }

  function redactStatus(channelType, status, clientScope) {
    return redactChannelStatus(channelType, status, clientScope, adapters.get(channelType));
  }

  function updateStatus(channelType, status) {
    const normalized = { channelType, ...(status || { status: "unlinked" }) };
    statusCache.set(channelType, normalized);
    onStatusChange?.(channelType, normalized);
    return normalized;
  }

  function cachedStatus(channelType, clientScope) {
    const raw = statusCache.get(channelType) || { channelType, status: "unlinked" };
    return redactStatus(channelType, raw, clientScope);
  }

  function allCachedStatuses(clientScope) {
    const out = {};
    for (const type of adapters.keys()) {
      out[type] = cachedStatus(type, clientScope);
    }
    return out;
  }

  async function getStatus(channelType, clientScope) {
    const adapter = requireAdapter(channelType);
    const raw = await adapter.getStatus();
    const normalized = { channelType: adapter.type, ...(raw || { status: "unlinked" }) };
    statusCache.set(adapter.type, normalized);
    return redactStatus(adapter.type, normalized, clientScope);
  }

  async function allStatuses(clientScope) {
    const out = {};
    for (const adapter of adapters.values()) {
      out[adapter.type] = await getStatus(adapter.type, clientScope);
    }
    return out;
  }

  function startAdapter(adapter) {
    if (typeof adapter.start === "function") return adapter.start();
    return adapter.startPolling?.();
  }

  function stopAdapter(adapter) {
    if (typeof adapter.stop === "function") return adapter.stop();
    return adapter.stopPolling?.();
  }

  async function bootAdapter(adapter) {
    await adapter.loadState();
    let status = await adapter.getStatus();
    if (status?.status === "connected" && !status.boundPersonaId) {
      const personaId = findUniqueCompanionPersonaId?.(adapter.type);
      if (personaId) {
        await adapter.bindPersona(personaId);
        status = await adapter.getStatus();
      }
    }
    updateStatus(adapter.type, status);
    if (adapter.getOutboundHook()) await startAdapter(adapter);
  }

  async function bootAll() {
    await Promise.allSettled([...adapters.values()].map((adapter) => bootAdapter(adapter)));
  }

  async function healPersonaBindingAfterConnect(channelType, requestedPersonaId) {
    const adapter = requireAdapter(channelType);
    let status = await adapter.getStatus();
    if (status?.status === "connected" && !status.boundPersonaId) {
      const raw = typeof requestedPersonaId === "string" ? requestedPersonaId.trim() : "";
      const normalized = raw ? normalizePersonaId(raw) : "";
      const explicitTarget = normalized && findPersonaSession?.(normalized) ? normalized : "";
      const targetPersonaId = explicitTarget || findUniqueCompanionPersonaId?.(adapter.type) || "";
      if (targetPersonaId) {
        await adapter.bindPersona(targetPersonaId);
        status = await adapter.getStatus();
      }
    }
    statusCache.set(adapter.type, { channelType: adapter.type, ...(status || { status: "unlinked" }) });
    return status;
  }

  async function bindPersona(channelType, personaId) {
    const adapter = requireAdapter(channelType);
    const id = typeof personaId === "string" ? personaId.trim() : "";
    if (!id) throw new Error("personaId is required");
    if (findPersonaSession && !findPersonaSession(id)) throw new Error("no such Super Agent");
    await adapter.bindPersona(id);
    const status = await adapter.getStatus();
    statusCache.set(adapter.type, { channelType: adapter.type, ...(status || { status: "unlinked" }) });
    return status;
  }

  async function unbindPersona(channelType, personaId) {
    const adapter = requireAdapter(channelType);
    return adapter.unbindPersona(personaId);
  }

  async function unbindPersonaFromAll(personaId) {
    const unbound = [];
    for (const adapter of adapters.values()) {
      const status = await adapter.getStatus();
      if (status?.boundPersonaId === personaId) {
        await adapter.unbindPersona(personaId);
        unbound.push(adapter.type);
      }
    }
    return unbound;
  }

  async function onPersonaAdopted(presetId, personaId) {
    const channelType = channelTypeForPreset?.(presetId);
    if (!channelType) return false;
    const adapter = adapters.get(channelType);
    if (!adapter) return false;
    await adapter.bindPersona(personaId);
    return true;
  }

  async function disconnect(channelType) {
    const adapter = requireAdapter(channelType);
    await adapter.disconnect();
  }

  async function invokeAction(channelType, action, params = {}) {
    const adapter = requireAdapter(channelType);
    if (typeof adapter.handleAction !== "function") {
      throw new Error(`channel "${adapter.type}" does not support action "${String(action ?? "")}"`);
    }
    return adapter.handleAction(action, params);
  }

  async function handleInbound(channelType, message) {
    const adapter = requireAdapter(channelType);
    if (!message || typeof message.peerId !== "string" || !message.peerId) return false;
    const target = findPersonaSession?.(message.personaId);
    if (!target) return false;
    const attachments = channelAttachmentPlan(message.attachments);
    const initiator = formatInitiator(adapter.type, message.peerId);
    await deliverInbound?.({
      channelType: adapter.type,
      target,
      text: message.text,
      initiator,
      attachments,
      raw: message,
    });
    return true;
  }

  function queueTurnDelivery(channelType, hook, peerId, { text = "", failed = false, files = [] } = {}) {
    const deliveryText = text ? (failed ? `The pipi task failed: ${text}` : text) : "";
    const logFailure = (kind, error) => {
      logger?.error?.(`channel[${channelType}]: outbound ${kind} failed`, {
        error: error instanceof Error ? error.name : "Error",
        status: Number.isFinite(error?.status) ? error.status : undefined,
      });
    };
    void (async () => {
      if (typeof hook.sendTurn === "function") {
        await hook.sendTurn(peerId, { text: deliveryText, media: files }).catch((error) => logFailure(files.length ? "turn" : "reply", error));
        return;
      }
      if (deliveryText) await hook.sendReply(peerId, deliveryText).catch((error) => logFailure("reply", error));
      for (const file of files) {
        if (typeof hook.sendMedia === "function") {
          await hook.sendMedia(peerId, file).catch((error) => logFailure("media", error));
        }
      }
    })();
  }

  function forwardSettledReply(session, answer, failed = false, files = []) {
    const parsed = parseInitiator(session?.initiator);
    if (!parsed) return false;
    const adapter = adapters.get(parsed.channelType);
    const hook = adapter?.getOutboundHook?.();
    if (!hook || hook.personaId !== (session.personaId || defaultPersonaId)) return true;
    const text = sanitizeChannelReply(answer, { isNoopReply, isSilentEditReply });
    if (text || files.length) queueTurnDelivery(parsed.channelType, hook, parsed.peerId, { text, failed, files });
    return true;
  }

  function boundAsyncTargets(session) {
    const targetPersonaId = session.personaId || defaultPersonaId;
    const targets = [];
    for (const adapter of adapters.values()) {
      const hook = adapter.getOutboundHook?.();
      if (!hook || hook.personaId !== targetPersonaId) continue;
      const peerId = typeof hook.defaultPeerId === "function" ? hook.defaultPeerId() : null;
      if (peerId) targets.push({ channelType: adapter.type, hook, peerId });
    }
    return targets;
  }

  function forwardBoundAsyncReply(
    session,
    answer,
    { initiator, failed = false, noop = false, protocolSilentReply = false, silentAck = false, isAsyncWake = false, files = [] } = {},
  ) {
    if (!session?.persona || parseInitiator(initiator) || !isAsyncWake) return false;
    if (noop || protocolSilentReply || silentAck || isSilentEditReply(answer)) return false;
    const text = sanitizeChannelReply(answer, { isNoopReply, isSilentEditReply });
    if (!text && !files.length) return false;
    const targets = boundAsyncTargets(session);
    for (const { channelType, hook, peerId } of targets) queueTurnDelivery(channelType, hook, peerId, { text, failed, files });
    return targets.length > 0;
  }

  function notifyBlocked(session, method) {
    const parsed = parseInitiator(session?.initiator);
    if (!parsed) return false;
    const adapter = adapters.get(parsed.channelType);
    const hook = adapter?.getOutboundHook?.();
    if (hook && hook.personaId === (session.personaId || defaultPersonaId)) {
      const needs = method === "form" ? "an answer" : "approval";
      queueTurnDelivery(parsed.channelType, hook, parsed.peerId, {
        text: `${session.title} (${session.agentName}) is waiting for ${needs} in pipi on desktop — open pipi to continue.`,
      });
    }
    return true;
  }

  async function shutdownAll() {
    await Promise.allSettled(
      [...adapters.values()].map(async (adapter) => {
        try {
          await adapter.shutdown();
        } catch (error) {
          logger?.error?.(`channel[${adapter.type}]: shutdown failed`, error);
        }
      }),
    );
  }

  return {
    register,
    get,
    list,
    types,
    formatInitiator,
    parseInitiator,
    routeKeyForInitiator,
    redactStatus,
    updateStatus,
    cachedStatus,
    allCachedStatuses,
    getStatus,
    allStatuses,
    startAdapter,
    stopAdapter,
    bootAll,
    healPersonaBindingAfterConnect,
    bindPersona,
    unbindPersona,
    unbindPersonaFromAll,
    onPersonaAdopted,
    disconnect,
    invokeAction,
    handleInbound,
    forwardSettledReply,
    boundAsyncTargets,
    forwardBoundAsyncReply,
    notifyBlocked,
    shutdownAll,
  };
}
