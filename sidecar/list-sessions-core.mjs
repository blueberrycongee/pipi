// Shared saved-session scanner used by the CLI wrapper and the long-lived daemon.
import fsp from "node:fs/promises";
import path from "node:path";
import { agentDirPath, externalSessionsDir } from "./env-paths.mjs";
import { indexEntry, loadIndex, saveIndex } from "./session-index.mjs";

// `~/.pi/agent/sessions/--<path>--/` — leading separators removed, `/`, `\`, `:` become `-`.
/** A cwd as Pi's session-directory segment: Windows drive paths keep none of their backslashes or colons. */
export function encodePiSessionCwd(cwd, resolve = path.resolve) {
  return resolve(cwd).replace(/^[\\/]+/, "").replace(/[\\/:]/g, "-");
}

export function piSessionsDir(cwd) {
  const base = process.env.PI_CODING_AGENT_SESSION_DIR || path.join(agentDirPath(), "sessions");
  return path.join(base, `--${encodePiSessionCwd(cwd)}--`);
}

/** The SessionSummary a scanned index entry reads as, or `undefined` for other kinds/non-session files. */
function summaryOf(full, entry, kind) {
  if (!entry || entry.kind !== kind) return undefined;
  return {
    path: full,
    id: entry.id,
    name: entry.name,
    firstMessage: entry.firstMessage,
    messageCount: entry.messageCount,
    created: entry.created,
    modified: entry.modified,
    agentId: entry.agent ?? (kind === "external" ? "claude" : "pi"),
  };
}

async function listOne(cwd, index) {
  const mappedPi = [];
  try {
    const dir = piSessionsDir(cwd);
    const files = await fsp.readdir(dir);
    await Promise.all(
      files
        .filter((file) => file.endsWith(".jsonl"))
        .map(async (file) => {
          const summary = summaryOf(path.join(dir, file), await indexEntry(index, path.join(dir, file), { light: true }), "pi");
          if (summary) mappedPi.push(summary);
        }),
    );
  } catch {}

  const extDir = externalSessionsDir(cwd);
  const mappedExt = [];
  try {
    const files = await fsp.readdir(extDir);
    for (const file of files) {
      if (!file.endsWith(".pipi-agent.jsonl")) continue;
      const full = path.join(extDir, file);
      const summary = summaryOf(full, await indexEntry(index, full, { light: true }), "external");
      if (summary) mappedExt.push(summary);
    }
  } catch {}

  return [...mappedPi, ...mappedExt].sort((a, b) => b.modified - a.modified);
}

/** Lists one or more working directories through the caller-supplied shared index. */
export async function listSessionsForCwds(cwds, index) {
  const unique = [...new Set((cwds?.length ? cwds : [process.cwd()]).filter(Boolean))];
  if (unique.length === 1) return listOne(unique[0], index);
  const entries = await Promise.all(unique.map(async (cwd) => [cwd, await listOne(cwd, index)]));
  return Object.fromEntries(entries);
}

/** Loads the shared scan cache once, lists, then persists what changed. */
export async function listSessionsWithSharedIndex(cwds) {
  const index = await loadIndex();
  const result = await listSessionsForCwds(cwds, index);
  await saveIndex(index);
  return result;
}
