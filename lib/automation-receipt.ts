import { normalizeMcpToolName } from "./media";
import type { TriggerSourceType } from "../pi/triggers";
import type { ProtocolMediaBlock } from "../pi/protocol";
import type { ToolRow } from "../pi/transcript";

/**
 * A created or updated automation, as the chat shows it: one quiet line that
 * names the trigger and opens it, whether or not the tool call that made it is
 * folded away (or, in Pip's SMS mode, never shown at all).
 *
 * The daemon pushes this twice for the same event — as a first-class
 * `automation_receipt` block through its own side-channel (external engines)
 * and as `pipiAutomation` on the tool result (Pi's `details`, and the JSON text
 * every engine hands back). Both channels are deduplicated by `eventId`.
 *
 * Safety red line: a receipt never carries the webhook secret, its headers, or
 * a ready-made `curl`. The person copies those from the app's own control
 * channel (`triggersSnapshot`), never from the model's context.
 */
export type AutomationReceiptAction = "created" | "updated";

export interface AutomationReceipt {
  /** Dedupe key minted by the daemon (`aut_<hex>`); `legacy:<row id>` for old history. */
  eventId: string;
  action: AutomationReceiptAction;
  triggerId: string;
  name: string;
  sourceType: TriggerSourceType;
  enabled: boolean;
  /** The Super Agent the automation belongs to, when it is a persona target. */
  personaId?: string;
  createdAt: number;
}

const SOURCE_TYPES: readonly TriggerSourceType[] = ["http", "fs", "webhook", "topic", "command", "schedule", "session"];
const isSourceType = (value: unknown): value is TriggerSourceType => typeof value === "string" && (SOURCE_TYPES as readonly string[]).includes(value);

/** `automations` and the legacy aliases it replaced, across MCP namespaces and ACP verbal forms. */
const AUTOMATION_TOOL_NAMES = new Set(["automations", "trigger_create", "trigger_update", "triggers_list", "events_recent", "trigger_delete", "trigger_test"]);

const asRecord = (value: unknown): Record<string, unknown> | undefined => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined);
const stringOf = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);
const numberOr = (value: unknown, fallback: number) => (typeof value === "number" && Number.isFinite(value) ? value : fallback);

function actionOf(value: unknown): AutomationReceiptAction | undefined {
  if (value === "created" || value === "create") return "created";
  if (value === "updated" || value === "update") return "updated";
  return undefined;
}

/** The platform's tool names are not uniform: normalize first, then match the family. */
export function isAutomationTool(rawName: string): boolean {
  if (AUTOMATION_TOOL_NAMES.has(normalizeMcpToolName(rawName))) return true;
  // An ACP harness may phrase a call as a question ("Calling pipi:trigger_create?").
  const bare = rawName.trim().replace(/\?+$/, "");
  return bare !== rawName.trim() && AUTOMATION_TOOL_NAMES.has(normalizeMcpToolName(bare));
}

/** The daemon's own receipt, whether it arrives bare (`pipiAutomation: {...}`) or as the payload itself. */
function receiptOf(raw: unknown): AutomationReceipt | undefined {
  const outer = asRecord(raw);
  if (!outer) return undefined;
  const nested = asRecord(outer.pipiAutomation);
  const rec = nested ?? outer;
  if (!nested && outer.pipiAutomation !== true && outer.type !== "automation_receipt") return undefined;
  const triggerId = stringOf(rec.triggerId);
  const name = stringOf(rec.name);
  const sourceType = rec.sourceType;
  const action = actionOf(rec.action);
  const eventId = stringOf(rec.eventId);
  if (!triggerId || !name || !isSourceType(sourceType) || !action || !eventId) return undefined;
  const personaId = stringOf(rec.personaId);
  return {
    eventId,
    action,
    triggerId,
    name,
    sourceType,
    enabled: rec.enabled !== false,
    ...(personaId ? { personaId } : {}),
    createdAt: numberOr(rec.createdAt, 0),
  };
}

/** The trigger an old (pre-receipt) tool result left behind: `{ trigger: { id, name, source, target } }`. */
function triggerOf(row: Pick<ToolRow, "output" | "details">): Record<string, unknown> | undefined {
  const details = asRecord(row.details);
  const fromDetails = asRecord(details?.trigger);
  if (fromDetails) return fromDetails;
  const output = row.output?.trim();
  if (!output) return undefined;
  try {
    return asRecord(asRecord(JSON.parse(output))?.trigger);
  } catch {
    return undefined;
  }
}

/** Which way an old result changed its trigger: the legacy tool name, else the action argument. */
function legacyAction(row: Pick<ToolRow, "name" | "args">): AutomationReceiptAction | undefined {
  const tool = normalizeMcpToolName(row.name);
  if (tool === "trigger_create") return "created";
  if (tool === "trigger_update") return "updated";
  const arg = asRecord(row.args)?.action;
  return arg === "create" ? "created" : arg === "update" ? "updated" : undefined;
}

/**
 * Reads the receipt out of a tool row: the daemon's own payload first (details,
 * then the JSON text), and for a conversation recorded before receipts existed,
 * one synthesized from the trigger the tool result already carries — so an old
 * chat is as clickable as a new one.
 */
export function extractAutomationReceipt(row: Pick<ToolRow, "id" | "name" | "args" | "output" | "details">): AutomationReceipt | undefined {
  const byName = isAutomationTool(row.name);
  const details = asRecord(row.details);
  // A tool result only speaks for an automation when it is one: the name says so, or the
  // payload itself is marked. Some other tool echoing such a payload is not a receipt.
  if (byName || details?.pipiAutomation === true || details?.type === "automation_receipt") {
    const direct = receiptOf(row.details);
    if (direct) return direct;
  }
  const output = row.output?.trim();
  if (output && (byName || output.includes('"pipiAutomation"'))) {
    try {
      const parsed = receiptOf(JSON.parse(output));
      if (parsed) return parsed;
    } catch {}
  }
  if (!byName) return undefined;
  const action = legacyAction(row);
  if (!action) return undefined;
  const trigger = triggerOf(row);
  if (!trigger) return undefined;
  const triggerId = stringOf(trigger.id);
  const name = stringOf(trigger.name);
  const sourceType = asRecord(trigger.source)?.type;
  if (!triggerId || !name || !isSourceType(sourceType)) return undefined;
  const target = asRecord(trigger.target);
  const personaId = target?.type === "persona" ? (stringOf(target.personaId) ?? "default") : undefined;
  return {
    eventId: `legacy:${row.id}`,
    action,
    triggerId,
    name,
    sourceType,
    enabled: trigger.enabled !== false,
    ...(personaId ? { personaId } : {}),
    createdAt: numberOr(trigger.createdAt, 0),
  };
}

/** The daemon's side-channel block: the same receipt, already first-class in the message. */
export function automationReceiptFromProtocolBlock(block: ProtocolMediaBlock): AutomationReceipt | undefined {
  if (block.type !== "automation_receipt") return undefined;
  return receiptOf(block);
}

/**
 * What makes two receipts the same chip: the event's own id, and — for a
 * fallback whose event id was synthesized — the change it names.
 */
export function automationReceiptKeys(receipt: AutomationReceipt): string[] {
  return [receipt.eventId, `${receipt.triggerId}:${receipt.action}`];
}
