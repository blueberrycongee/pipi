/**
 * Diff helpers for the Personal Agent's bottom-following SMS transcript.
 *
 * Rows are immutable and keyed: an unchanged row keeps object identity, an edit
 * replaces it under the same id, and a concurrent reply can be inserted above a
 * just-sent staged user bubble. The follow logic therefore has to look at the
 * whole keyed sequence — never only at the last row.
 */
export interface PipFollowRow {
  id: string;
  kind: string;
}

export interface PipFollowChange {
  /** Index in `after` of the first added or replaced row; -1 when nothing changed. */
  firstIndex: number;
  /** Newly appeared rows, in transcript order, with their indexes in `after`. */
  added: { index: number; row: PipFollowRow }[];
  /** Rows replaced under an id that already existed, in transcript order. */
  changed: { index: number; row: PipFollowRow }[];
  /** Nothing was added and every replacement only moved a user bubble's delivery bookkeeping (receipt, delivery state): no row changed size. */
  receiptOnly: boolean;
}

/** User-row fields a staged bubble's delivery lifecycle rewrites without changing anything laid out. */
const DELIVERY_FIELDS = new Set(["sms", "deliveryState", "deliveryPayload", "burst"]);

type DeliveryView = PipFollowRow & { deliveryState?: string; sms?: { first?: boolean; last?: boolean; receipt?: string } };

/** "Delivered" and "Read" share one receipt line; only a failure, a receipt appearing or going, or a cluster change resizes the bubble. */
function receiptOnlyChange(before: PipFollowRow, after: PipFollowRow): boolean {
  if (before.kind !== "user" || after.kind !== "user") return false;
  const a = before as DeliveryView;
  const b = after as DeliveryView;
  if (a.deliveryState === "failed" || b.deliveryState === "failed") return false;
  if (a.sms?.first !== b.sms?.first || a.sms?.last !== b.sms?.last) return false;
  if (Boolean(a.sms?.receipt) !== Boolean(b.sms?.receipt) || a.sms?.receipt === "failed" || b.sms?.receipt === "failed") return false;
  const fieldsA = a as unknown as Record<string, unknown>;
  const fieldsB = b as unknown as Record<string, unknown>;
  for (const key of new Set([...Object.keys(fieldsA), ...Object.keys(fieldsB)])) {
    if (!DELIVERY_FIELDS.has(key) && fieldsA[key] !== fieldsB[key]) return false;
  }
  return true;
}

export function pipFollowChange(before: readonly PipFollowRow[], after: readonly PipFollowRow[], startIndex?: number): PipFollowChange {
  // `startIndex` is the producer's first rewritten slot: everything before it is
  // the same row objects at the same positions, so the keyed diff only covers
  // the tail (and its map holds only the tail's rows — ids are unique, so a tail
  // row's id cannot live in the untouched prefix).
  const start =
    startIndex === undefined ? 0 : Math.max(0, Math.min(startIndex, before.length, after.length));
  const prior = new Map<string, PipFollowRow>();
  for (let index = start; index < before.length; index++) prior.set(before[index].id, before[index]);
  const added: PipFollowChange["added"] = [];
  const changed: PipFollowChange["changed"] = [];
  let firstIndex = -1;
  let receiptOnly = true;
  for (let index = start; index < after.length; index++) {
    const row = after[index];
    const old = prior.get(row.id);
    if (old === undefined) added.push({ index, row });
    else if (old !== row) changed.push({ index, row });
    else continue;
    if (old === undefined || !receiptOnlyChange(old, row)) receiptOnly = false;
    if (firstIndex < 0) firstIndex = index;
  }
  return { firstIndex, added, changed, receiptOnly: receiptOnly && firstIndex >= 0 };
}

/** Whether a row is one of the discrete SMS bubbles whose arrival gets the elastic lag wave. */
export function isSmsWaveRow(row: PipFollowRow & { edited?: boolean; sms?: unknown }): boolean {
  return (row.kind === "user" && Boolean(row.sms)) || (row.kind === "pip-bubble" && !row.edited);
}
