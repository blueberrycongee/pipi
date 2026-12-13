export type ChannelType = "wechat" | "slack" | "imessage" | (string & {});

export type ChannelConnectionStatus = "unlinked" | "connected" | "expired" | "error";

export interface IMessageChannelMeta {
  platformSupported?: boolean;
  fullDiskAccess?: boolean;
  helperReady?: boolean;
  senderMode?: "imsg" | "osascript" | "custom" | "none" | string;
  allowSelfChat?: boolean;
  selfChatPrefix?: string;
  allowedHandles?: string[];
  allowedHandlesCount?: number;
  lastError?: string | null;
}

export interface ChannelStatus {
  channelType?: ChannelType;
  status: ChannelConnectionStatus;
  accountId?: string;
  boundPersonaId?: string;
  pairingCode?: string;
  pairingExpiresAt?: number;
  pairingRotation?: number;
  pairedCount?: number;
  error?: string;
  meta?: Record<string, unknown>;
}

export interface WechatStatus extends ChannelStatus {
  status: "unlinked" | "connected" | "expired";
}

export function normalizeChannelStatus(channelType: ChannelType, raw: unknown): ChannelStatus | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const from = raw as Record<string, unknown>;
  const status = from.status;
  if (status !== "unlinked" && status !== "connected" && status !== "expired" && status !== "error") return undefined;
  return {
    channelType,
    status,
    ...(typeof from.accountId === "string" ? { accountId: from.accountId } : {}),
    ...(typeof from.boundPersonaId === "string" ? { boundPersonaId: from.boundPersonaId } : {}),
    ...(typeof from.pairingCode === "string" ? { pairingCode: from.pairingCode } : {}),
    ...(typeof from.pairingExpiresAt === "number" ? { pairingExpiresAt: from.pairingExpiresAt } : {}),
    ...(typeof from.pairingRotation === "number" ? { pairingRotation: from.pairingRotation } : {}),
    ...(typeof from.pairedCount === "number" ? { pairedCount: from.pairedCount } : {}),
    ...(typeof from.error === "string" ? { error: from.error } : {}),
    ...(from.meta && typeof from.meta === "object" && !Array.isArray(from.meta)
      ? { meta: from.meta as Record<string, unknown> }
      : {}),
  };
}

export function channelStatusEqual(a: ChannelStatus | undefined, b: ChannelStatus | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.channelType === b.channelType &&
    a.status === b.status &&
    a.accountId === b.accountId &&
    a.boundPersonaId === b.boundPersonaId &&
    a.pairingCode === b.pairingCode &&
    a.pairingExpiresAt === b.pairingExpiresAt &&
    a.pairingRotation === b.pairingRotation &&
    a.pairedCount === b.pairedCount &&
    a.error === b.error &&
    JSON.stringify(a.meta ?? null) === JSON.stringify(b.meta ?? null)
  );
}
