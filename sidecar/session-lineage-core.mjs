// Pure engine-switch lineage normalization & chaining (`sidecar/session-lineage-core.mjs`).
//
// Each session keeps its own native transcript file untouched; when the user
// switches engines, the daemon appends the completed predecessor segment to an
// ordered oldest → newest `lineage` array on the replacement session.

export const MAX_LINEAGE_SEGMENTS = 32;

/** True when `file` is a saved Pi or external transcript file (never an edits overlay). */
export function isSessionTranscriptPath(file) {
  return (
    typeof file === "string" &&
    file.length > 0 &&
    !file.endsWith(".pipi-edits.jsonl") &&
    (file.endsWith(".jsonl") || file.endsWith(".pipi-agent.jsonl"))
  );
}

/** Normalizes, deduplicates (cycle-safe), and bounds a lineage array. */
export function sanitizeSessionLineage(raw, excludeFile) {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const seenFiles = new Set();
  if (typeof excludeFile === "string" && excludeFile) seenFiles.add(excludeFile);
  const out = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const file = typeof entry.file === "string" ? entry.file.trim() : "";
    if (!isSessionTranscriptPath(file) || seenFiles.has(file)) continue;
    const agentId = typeof entry.agentId === "string" && entry.agentId.trim() ? entry.agentId.trim() : "pi";
    const agentName = typeof entry.agentName === "string" && entry.agentName.trim() ? entry.agentName.trim() : agentId;
    const toAgentId = typeof entry.toAgentId === "string" && entry.toAgentId.trim() ? entry.toAgentId.trim() : agentId;
    const toAgentName = typeof entry.toAgentName === "string" && entry.toAgentName.trim() ? entry.toAgentName.trim() : toAgentId;
    const sessionId = typeof entry.sessionId === "string" ? entry.sessionId : "";
    const switchedAt = typeof entry.switchedAt === "number" && Number.isFinite(entry.switchedAt) ? entry.switchedAt : 0;
    seenFiles.add(file);
    out.push({ sessionId, file, agentId, agentName, toAgentId, toAgentName, switchedAt });
  }
  return out.length > MAX_LINEAGE_SEGMENTS ? out.slice(out.length - MAX_LINEAGE_SEGMENTS) : out;
}

/**
 * Computes the successor session's `lineage` across an engine switch.
 *
 * - When `previous` has saved messages (`hasMessages === true`), appends `previous`
 *   unless its `file` is already in the chain (dedupe / cycle guard).
 * - When `previous` has no saved messages (e.g. rapid A → B → C where B never
 *   exchanged a turn), inherits `previousLineage` losslessly without inserting B,
 *   updating the trailing transition target to `next`.
 * - When that empty hop folds straight back onto the engine the last real
 *   segment ran (A → B → A with B untouched), it is no switch at all: the
 *   round-trip is cancelled by removing the trailing hop instead of persisting
 *   a fake "A → A" self-switch divider.
 */
export function extendSessionLineage({ previousLineage, previous, next, now = Date.now(), hasMessages = false }) {
  const nextFile = typeof next?.file === "string" && next.file ? next.file : undefined;
  const nextAgentId = typeof next?.agentId === "string" && next.agentId.trim() ? next.agentId.trim() : "pi";
  const nextAgentName = typeof next?.agentName === "string" && next.agentName.trim() ? next.agentName.trim() : nextAgentId;
  const switchedAt = typeof now === "number" && Number.isFinite(now) ? now : Date.now();
  const base = sanitizeSessionLineage(previousLineage, nextFile);

  const prevFile = typeof previous?.file === "string" ? previous.file.trim() : "";
  if (hasMessages && isSessionTranscriptPath(prevFile) && prevFile !== nextFile) {
    const existingIndex = base.findIndex((seg) => seg.file === prevFile);
    if (existingIndex >= 0) {
      if (existingIndex === base.length - 1) {
        base[existingIndex] = { ...base[existingIndex], toAgentId: nextAgentId, toAgentName: nextAgentName, switchedAt };
      }
      return base;
    }
    const prevAgentId = typeof previous?.agentId === "string" && previous.agentId.trim() ? previous.agentId.trim() : "pi";
    const prevAgentName = typeof previous?.agentName === "string" && previous.agentName.trim() ? previous.agentName.trim() : prevAgentId;
    const prevSessionId = typeof previous?.sessionId === "string" ? previous.sessionId : "";
    const extended = [
      ...base,
      {
        sessionId: prevSessionId,
        file: prevFile,
        agentId: prevAgentId,
        agentName: prevAgentName,
        toAgentId: nextAgentId,
        toAgentName: nextAgentName,
        switchedAt,
      },
    ];
    return extended.length > MAX_LINEAGE_SEGMENTS ? extended.slice(extended.length - MAX_LINEAGE_SEGMENTS) : extended;
  }

  if (base.length > 0) {
    const last = base[base.length - 1];
    // A → B → A where B never exchanged a turn collapses back onto A: dropping
    // the trailing hop restores the chain as it stood before the empty detour
    // rather than recording an "A → A" self-switch.
    if (nextAgentId === last.agentId) {
      base.pop();
    } else {
      base[base.length - 1] = {
        ...last,
        toAgentId: nextAgentId,
        toAgentName: nextAgentName,
        switchedAt,
      };
    }
  }
  return base;
}

export function sameSessionLineage(a, b) {
  const left = Array.isArray(a) ? a : [];
  const right = Array.isArray(b) ? b : [];
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    const x = left[i];
    const y = right[i];
    if (
      x.sessionId !== y.sessionId ||
      x.file !== y.file ||
      x.agentId !== y.agentId ||
      x.agentName !== y.agentName ||
      x.toAgentId !== y.toAgentId ||
      x.toAgentName !== y.toAgentName ||
      x.switchedAt !== y.switchedAt
    ) {
      return false;
    }
  }
  return true;
}
