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
}

export function pipFollowChange(before: readonly PipFollowRow[], after: readonly PipFollowRow[]): PipFollowChange {
  const prior = new Map(before.map((row) => [row.id, row]));
  const added: PipFollowChange["added"] = [];
  const changed: PipFollowChange["changed"] = [];
  let firstIndex = -1;
  for (let index = 0; index < after.length; index++) {
    const row = after[index];
    const old = prior.get(row.id);
    if (old === undefined) added.push({ index, row });
    else if (old !== row) changed.push({ index, row });
    else continue;
    if (firstIndex < 0) firstIndex = index;
  }
  return { firstIndex, added, changed };
}

/** Whether a row is one of the discrete SMS bubbles whose arrival gets the elastic lag wave. */
export function isSmsWaveRow(row: PipFollowRow & { edited?: boolean; sms?: unknown }): boolean {
  return (row.kind === "user" && Boolean(row.sms)) || (row.kind === "pip-bubble" && !row.edited);
}
