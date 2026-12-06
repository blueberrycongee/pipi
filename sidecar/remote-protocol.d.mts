// Types of `remote-protocol.mjs`, which the app and the Node sidecars share.

export declare const PROTOCOL_VERSION: number;
export declare const PAIRING_CODE_LENGTH: number;

export declare function utf8(text: string): Uint8Array;
export declare function text(bytes: Uint8Array): string;
export declare function concatBytes(...parts: Uint8Array[]): Uint8Array;
export declare function randomBytes(length: number): Uint8Array;
export declare function toBase64Url(bytes: Uint8Array): string;
export declare function fromBase64Url(value: string): Uint8Array;
export declare function sameBytes(a: Uint8Array, b: Uint8Array): boolean;
export declare function randomId(prefix: string, bytes?: number): string;

export declare const DELEGATED_TRUST_VERSION: number;
export declare const DELEGATED_TRUST_TTL_MS: number;
export declare function canonicalJson(value: unknown): string;
export declare function generateSigningKeyPair(): Promise<{ publicKey: string; privateKey: string }>;
export declare function signData(privateKey: string | object, data: Uint8Array | string): Promise<string>;
export declare function verifyData(publicKey: string | object, signature: string, data: Uint8Array | string): Promise<boolean>;
export declare function signCertificate(payload: Record<string, unknown>, privateKey: string | object): Promise<Record<string, unknown>>;
export declare function verifyCertificate(certificate: Record<string, unknown>, publicKey: string | object): Promise<boolean>;

export interface TrustAnchorCertificate {
  type: "pipi-delegated-trust-anchor";
  version: number;
  account: string;
  anchorId: string;
  hostId: string;
  hostName: string;
  publicKey: string;
  issuedAt: number;
  expiresAt: number;
  signature: string;
}
export interface HostEnrollmentCertificate {
  type: "pipi-delegated-host";
  version: number;
  account: string;
  hostId: string;
  hostName: string;
  platform: string;
  role: "desktop" | "headless" | "mobile";
  hostPublicKey: string;
  trustAnchorId: string;
  trustAnchorPublicKey: string;
  issuedAt: number;
  expiresAt: number;
  signature: string;
}
export interface DelegatedDeviceGrant {
  type: "pipi-delegated-device";
  version: number;
  account: string;
  deviceId: string;
  deviceName: string;
  platform: string;
  role: "desktop" | "headless" | "mobile";
  devicePublicKey: string;
  scope: "full-control" | "read-only";
  trustAnchorId: string;
  trustAnchorPublicKey: string;
  issuerHostId: string;
  issuerHostPublicKey: string;
  issuerCertificate: HostEnrollmentCertificate;
  issuedAt: number;
  expiresAt: number;
  signature: string;
}
export declare function createTrustAnchor(options: Record<string, unknown>): Promise<TrustAnchorCertificate>;
export declare function createHostCertificate(options: Record<string, unknown>): Promise<HostEnrollmentCertificate>;
export declare function createDeviceGrant(options: Record<string, unknown>): Promise<DelegatedDeviceGrant>;
export declare function validateTrustAnchor(anchor: unknown, options?: { account?: string; now?: number }): Promise<boolean>;
export declare function validateHostCertificate(certificate: unknown, anchor: TrustAnchorCertificate, options?: { account?: string; hostId?: string; now?: number }): Promise<boolean>;
export declare function validateDeviceGrant(grant: unknown, anchor: TrustAnchorCertificate, options?: { account?: string; deviceId?: string; now?: number }): Promise<boolean>;
export declare function validateDelegatedChain(options: { grant?: unknown; hostCertificate?: unknown; anchor?: unknown; account?: string; hostId?: string; deviceId?: string; now?: number }): Promise<boolean>;
export declare function meshDelegatedDeviceId(hostId: string): string;


export declare function createPairingCode(): string;
export declare function normalizePairingCode(input: unknown): string;
export declare function formatPairingCode(code: string): string;

export type EndpointKind = "lan" | "tailscale" | "direct";

export interface PairingLink {
  hostId: string;
  name: string;
  /** The computer's direct endpoints (`host:port`, `[ipv6]:port`, or `https://…`). */
  addresses: string[];
  code: string;
  /** The cloud the computer is linked to, when it is. */
  relay?: string;
  /** Optional single-use invite token for one-scan onboarding to a self-hosted relay. */
  relayInvite?: string;
  /** HTTPS base URL when building a Universal Link (`https://relay.example.com`). */
  universalBaseUrl?: string;
  /** Whether the parsed link arrived as an HTTPS Universal Link rather than `pipi://`. */
  universal?: boolean;
  /** The protocol version the link was made for, when it says. */
  version?: number;
}
export declare function buildPairingLink(link: PairingLink): string;
export declare function parsePairingLink(link: unknown): PairingLink | undefined;
export declare function isAddress(value: unknown): boolean;
export declare function isTailscaleIp(ip: unknown): boolean;
export declare function isTailscaleHost(host: unknown): boolean;
export declare function classifyEndpoint(addr: unknown): EndpointKind;

/** `closed`, `timeout`, `protocol`, `version`, `auth_failed`, `unknown_device`, `not_allowed`, `backpressure`, or a code of the other side's. */
export declare class RemoteError extends Error {
  constructor(code: string, message?: string, kind?: string);
  readonly code: string;
  /** The handshake kind a refusal came from, when the host says. */
  readonly kind?: string;
}

/** Packets both ways: a WebSocket, or a channel of the relay's. */
export interface Pipe {
  /** The next packet; `null` once the connection closed. */
  read(): Promise<Uint8Array | null>;
  write(packet: Uint8Array): Promise<void> | void;
  close(): void;
}

export interface PacketQueue {
  push(packet: Uint8Array): void;
  end(error?: unknown): void;
  read(): Promise<Uint8Array | null>;
  readonly ended: boolean;
}
/**
 * A queue of arrived packets not yet read. More than `maxPackets` packets or
 * `maxBytes` bytes held at once ends it with a `backpressure` `RemoteError`:
 * a peer that floods faster than it is read is cut loose.
 */
export declare function createPacketQueue(options?: { maxPackets?: number; maxBytes?: number }): PacketQueue;

export type HandshakeKind = "pair" | "device" | "request" | "delegated";

export type ClientAuth =
  | { kind: "pair"; code: string }
  | { kind: "device"; deviceId: string; deviceKey: Uint8Array }
  | { kind: "request" }
  | {
      kind: "delegated";
      deviceId: string;
      devicePrivateKey: string | object;
      account?: string;
      hostId?: string;
      anchor: TrustAnchorCertificate;
      hostCertificate: HostEnrollmentCertificate;
      grant: DelegatedDeviceGrant;
    };

export interface ChannelKeys {
  kind: HandshakeKind;
  send: unknown;
  receive: unknown;
  /**
   * The code both screens show for a device that had no secret to prove:
   * eight Crockford symbols (`XXXX-XXXX`) for `request`, six digits else.
   */
  sas: string;
}

export interface HostLookup {
  pairingCodes(): string[];
  deviceKey(id: string): Uint8Array | undefined;
  allowRequest: boolean;
  delegated?(grant: unknown, deviceId: string): Promise<{ ok: boolean; code?: string; message?: string }> | { ok: boolean; code?: string; message?: string };
  hostProof?(proof: Uint8Array): Promise<{ publicKey: string; signature: string } | undefined> | { publicKey: string; signature: string } | undefined;
}

export declare function pairingSecret(code: string): Uint8Array;
export declare function clientHandshake(pipe: Pipe, auth: ClientAuth): Promise<ChannelKeys>;
export declare function hostHandshake(pipe: Pipe, lookup: HostLookup): Promise<ChannelKeys & { code?: string; deviceId?: string }>;

export interface SecureChannel {
  send(message: string): Promise<void>;
  read(): Promise<string | null>;
  close(): void;
  readonly closed: boolean;
}
export declare function secureChannel(pipe: Pipe, keys: Pick<ChannelKeys, "send" | "receive">): SecureChannel;

export interface TailscaleEndpoints {
  online: boolean;
  ip4?: string;
  ip6?: string;
  dnsName?: string;
  serveUrl?: string;
  addresses: string[];
}

export interface HostEndpoints {
  lan: string[];
  tailscale: TailscaleEndpoints;
  custom?: string;
}

/** What a computer says of itself to a device it let in. */
export interface HostDescription {
  id: string;
  name: string;
  /** Node's name for its system: `darwin`, `win32`, `linux`. */
  platform: string;
  /** Its direct endpoints now (LAN, Tailscale, custom). */
  addresses: string[];
  /** Structured endpoint breakdown when reported by the host. */
  endpoints?: HostEndpoints;
}

/** What a device keeps to come back without pairing again; `deviceKey` is base64url. */
export interface DeviceCredentials {
  deviceId: string;
  deviceKey: string;
  delegation?: {
    account: string;
    anchor: TrustAnchorCertificate;
    hostCertificate: HostEnrollmentCertificate;
    grant: DelegatedDeviceGrant;
  };
}

export interface ClientConnectOptions {
  auth: ClientAuth;
  /** How the device introduces itself when it is not paired yet. */
  intro?: { name: string; platform: string; role?: string; delegatedPublicKey?: string };
  /** The session to carry on, and the last message received in it. */
  sid?: string;
  received?: number;
  /** The computer asks its user to let this device in: `sas` is the code both screens show. */
  onPending?: (sas: string) => void;
  /** The device was given its key: store it now. */
  onPaired?: (credentials: DeviceCredentials, host: HostDescription) => void;
  /** A paired device was handed/refreshed its account delegated trust chain on reconnect. */
  onDelegation?: (hostId: string, delegation: DeviceCredentials["delegation"]) => void;
}

export interface ClientConnection {
  channel: SecureChannel;
  host: HostDescription;
  paired?: DeviceCredentials;
  sid: string;
  /** Whether the session named by `sid` was still there: `false` is a new one, with nothing of the old running. */
  resumed: boolean;
  /** The last message the computer received in the session. */
  received: number;
}

export declare function clientConnect(pipe: Pipe, options: ClientConnectOptions): Promise<ClientConnection>;

export declare class ReliableSession {
  /**
   * `heartbeatMs` (default 15s) paces `{"p"}` keepalives; `deadAfterMs`
   * (default 35s) is how long a fully silent peer is tolerated before the
   * channel ends with a `timeout` `onDetach`. `heartbeatMs: 0` disables both.
   */
  constructor(options?: { maxLogBytes?: number; heartbeatMs?: number; deadAfterMs?: number });
  onMessage: (message: any) => void;
  onOverflow: () => void;
  /** A replay of missed messages begins; `count` is how many frames it will carry. */
  onCatchupStart: (count: number) => void;
  /** A replay ends — `true` at its boundary frame, `false` when the channel ended first. */
  onCatchupEnd: (complete: boolean) => void;
  onDetach: (failure?: unknown) => void;
  readonly received: number;
  readonly attached: boolean;
  readonly pendingBytes: number;
  /** Whether frames arriving now are a replay of what was missed rather than live traffic. */
  readonly inCatchup: boolean;
  send(message: unknown): void;
  attach(channel: SecureChannel, peerReceived: number): void;
  detach(): void;
  probe(timeoutMs?: number): Promise<boolean>;
  setBackground(paused: boolean): void;
}

export {
  PUSH_APNS_PAYLOAD_BYTES,
  PUSH_ENVELOPE_OVERHEAD_BYTES,
  PUSH_MAX_ENVELOPE_CHARS,
  PUSH_PAYLOAD_VERSION,
  PUSH_PLAINTEXT_BYTES,
  sealPushPayload,
  unsealPushPayload,
} from "./push-crypto.mjs";
export type { PushPayload, PushPayloadKind } from "./push-crypto.mjs";
