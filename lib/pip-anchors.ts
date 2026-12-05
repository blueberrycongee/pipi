import { rowsMutationHint, type Row } from "../pi/transcript";

/**
 * Stable in-conversation anchors for a persona message's local adornments and
 * quote targets. Rows keep their order in a session file even when cold loads
 * mint fresh row ids, so an anchor is the message's ordinal among its kind —
 * plus the SMS bubble index inside one Pip reply.
 *
 * Every visible bubble asks for its anchor on every render, so the per-array
 * index is built once and then extended frame to frame: a stream's in-place
 * tail rewrite or tail append reuses the settled ordinals instead of scanning
 * the whole transcript per bubble.
 */

interface AnchorIndex {
  rows: readonly Row[];
  /** Anchor per position (`undefined` for kinds that have none). */
  at: (string | undefined)[];
  byId: Map<string, string>;
  users: number;
  texts: number;
}

const indexByRows = new WeakMap<readonly Row[], AnchorIndex>();
/** The most recent frame's index: the hot path extends exactly it. */
let latest: AnchorIndex | undefined;

function buildAnchorIndex(rows: readonly Row[]): AnchorIndex {
  const index: AnchorIndex = { rows, at: [], byId: new Map(), users: 0, texts: 0 };
  for (let at = 0; at < rows.length; at++) {
    const row = rows[at];
    let anchor: string | undefined;
    if (row.kind === "user") anchor = `u:${++index.users}`;
    else if (row.kind === "text") anchor = `a:${++index.texts}`;
    index.at[at] = anchor;
    if (anchor !== undefined) index.byId.set(row.id, anchor);
  }
  return index;
}

/**
 * The anchor index for `rows`, carried over from the previous frame's array
 * when the transcript's own dirty-range hint proves the settled prefix kept
 * every ordinal (same positions, same anchoring kinds, same ids — so no row
 * moved and no kind flipped). Anything else rebuilds once, never per bubble.
 */
function anchorIndex(rows: readonly Row[]): AnchorIndex {
  const cached = indexByRows.get(rows);
  if (cached) return cached;
  let index: AnchorIndex | undefined;
  const last = latest;
  const hint = rowsMutationHint(rows);
  if (last && hint?.dirtyIndex !== undefined && hint.prevRows === last.rows) {
    // The dirty index was measured against the previous published snapshot:
    // only a cache still holding exactly that snapshot may trust it. A frame
    // skipped between publishes rests on an older base than the hint assumes.
    const dirty = Math.max(0, hint.dirtyIndex);
    const oldRows = last.rows;
    if (rows.length >= oldRows.length && dirty <= oldRows.length) {
      // An in-place rewrite keeps every ordinal when the dirty range holds the
      // same anchoring kinds; a pure tail append additionally needs the whole
      // overlap untouched (same ids at the same positions — anything else could
      // be an insertion that shifts the ordinals of what follows).
      const appending = rows.length > oldRows.length;
      let aligned = true;
      for (let at = dirty; at < oldRows.length; at++) {
        const oldRow = oldRows[at];
        const newRow = rows[at];
        if ((appending && oldRow.id !== newRow.id) ||
          (oldRow.kind === "user" || oldRow.kind === "text" ? oldRow.kind : "") !== (newRow.kind === "user" || newRow.kind === "text" ? newRow.kind : "")) {
          aligned = false;
          break;
        }
      }
      if (aligned) {
        index = { rows, at: last.at.slice(0, oldRows.length), byId: new Map(last.byId), users: last.users, texts: last.texts };
        // Same-kind replacements under a fresh id keep the position's anchor;
        // the stale id leaves the map instead of answering for a row now gone.
        for (let at = dirty; at < oldRows.length; at++) {
          const anchor = index.at[at];
          if (anchor !== undefined && rows[at].id !== oldRows[at].id) {
            index.byId.delete(oldRows[at].id);
            index.byId.set(rows[at].id, anchor);
          }
        }
        for (let at = oldRows.length; at < rows.length; at++) {
          const row = rows[at];
          let anchor: string | undefined;
          if (row.kind === "user") anchor = `u:${++index.users}`;
          else if (row.kind === "text") anchor = `a:${++index.texts}`;
          index.at[at] = anchor;
          if (anchor !== undefined) index.byId.set(row.id, anchor);
        }
      }
    }
  }
  index ??= buildAnchorIndex(rows);
  indexByRows.set(rows, index);
  latest = index;
  return index;
}

export function userAnchor(rows: readonly Row[], rowId: string): string | undefined {
  const anchor = anchorIndex(rows).byId.get(rowId);
  return anchor !== undefined && anchor.startsWith("u:") ? anchor : undefined;
}

export function pipAnchor(rows: readonly Row[], rowId: string, bubbleIndex: number): string | undefined {
  const anchor = anchorIndex(rows).byId.get(rowId);
  return anchor !== undefined && anchor.startsWith("a:") ? `${anchor}#b${Math.max(0, bubbleIndex)}` : undefined;
}

/** The transcript row an anchor names, and the display-row id its SMS bubble carries. */
export function resolveAnchor(rows: readonly Row[], target: string): { row?: Row; rowId?: string; displayId?: string } {
  const user = /^u:(\d+)$/.exec(target);
  if (user) {
    const wanted = Number(user[1]);
    let at = 0;
    for (const row of rows) {
      if (row.kind !== "user") continue;
      at++;
      if (at === wanted) return { row, rowId: row.id, displayId: row.id };
    }
    return {};
  }
  const pip = /^a:(\d+)(?:#b(\d+))?$/.exec(target);
  if (pip) {
    const wanted = Number(pip[1]);
    const bubble = Number(pip[2] ?? 0);
    let at = 0;
    for (const row of rows) {
      if (row.kind !== "text") continue;
      at++;
      if (at === wanted) return { row, rowId: row.id, displayId: `${row.id}#b${bubble}` };
    }
  }
  return {};
}
