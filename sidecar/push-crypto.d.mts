// Types of `push-crypto.mjs`, the end-to-end encrypted offline-push envelope.

export declare const PUSH_PAYLOAD_VERSION: number;
export declare const PUSH_PLAINTEXT_BYTES: number;
export declare const PUSH_ENVELOPE_OVERHEAD_BYTES: number;
export declare const PUSH_MAX_ENVELOPE_CHARS: number;
export declare const PUSH_APNS_PAYLOAD_BYTES: number;

export type PushPayloadKind = "approval" | "finished" | "failed" | "message";

export interface PushPayload {
  v: 1;
  kind: PushPayloadKind;
  hostId: string;
  hostName?: string;
  sessionId: string;
  title?: string;
  preview?: string;
  at: number;
}

export declare function pushToBase64Url(bytes: Uint8Array): string;
export declare function pushFromBase64Url(value: string): Uint8Array;
export declare function derivePushKey(deviceKey: Uint8Array | string): Promise<unknown>;
export declare function normalizePushPayload(payload: unknown): PushPayload;
export declare function sealPushPayload(deviceKey: Uint8Array | string, payload: unknown): Promise<string>;
export declare function unsealPushPayload(deviceKey: Uint8Array | string, envelope: string): Promise<PushPayload>;
