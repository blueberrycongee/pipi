export interface MessageEditRecord {
  type: "message_edit";
  key: string;
  original: string;
  originalAt: number;
  content: string;
  at: number;
  turnAt?: number;
  userAt?: number;
}

export function stripInvisibleNoise(text: unknown): string;
export function hasVisibleText(text: unknown): boolean;
export function silentMarkerLine(line: string): boolean;
export function silentProtocolOpening(text: string): boolean;
export function strictSilentProtocolReply(text: unknown): boolean;
export function runawaySilentProtocolStart(text: string): boolean;
export function stripRunawayProtocolShell(text: string): string;
export function stripSilentProtocol(text: string): string;
export function silentEditReply(text: string): boolean;
export function visibleEditVersions(
  versions: readonly { content?: unknown; at?: number }[] | undefined,
): { content: string; at?: number }[];
export function messageText(message: unknown): string;
export function backgroundDelivery(message: unknown): boolean;
export function messageKey(message: unknown): string;
export function answerText(message: unknown): string;
export function parseEdits(raw: string): MessageEditRecord[];
export function editableMessage<T>(messages: readonly T[]): T | undefined;
export function editedMessage<T>(message: T, edits: readonly MessageEditRecord[], stripProtocol?: boolean): T;
export function editSnapshot<T>(messages: readonly T[], edits: readonly MessageEditRecord[], stripProtocol?: boolean): T[];
