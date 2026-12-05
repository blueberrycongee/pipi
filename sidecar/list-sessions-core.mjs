// Shared saved-session scanner used by the CLI wrapper and the long-lived daemon.
import fsp from "node:fs/promises";
import path from "node:path";
import { agentDirPath, externalSessionsDir } from "./env-paths.mjs";
import { closeScanWorkerPool, indexEntries, loadIndex, saveIndex } from "./session-index.mjs";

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

/** The session files in one directory, sorted so a listing's tie order is stable. */
async function sessionFilesIn(dir, suffix) {
  try {
    return (await fsp.readdir(dir)).filter((file) => file.endsWith(suffix)).sort();
  } catch {
    return [];
  }
}

/**
 * Lists one or more working directories.  Every directory is read together and
 * every file goes through ONE batch: a single bounded stat pass, then the cold
 * ones scanned in parallel — on the worker pool when the burst is large.  A
 * per-cwd batch would stare at the pool one directory at a time; one batch lets
 * the chunks fill every worker.  Summaries keep file order and only then sort
 * by `modified`, so equal timestamps have a deterministic order.
 */
export async function listSessionsForCwds(cwds, index) {
  const unique = [...new Set((cwds?.length ? cwds : [process.cwd()]).filter(Boolean))];
  const collected = await Promise.all(
    unique.map(async (cwd) => {
      const piDir = piSessionsDir(cwd);
      const extDir = externalSessionsDir(cwd);
      const [piFiles, extFiles] = await Promise.all([sessionFilesIn(piDir, ".jsonl"), sessionFilesIn(extDir, ".pipi-agent.jsonl")]);
      return { cwd, piDir, extDir, piFiles, extFiles };
    }),
  );
  const paths = collected.flatMap((entry) => [
    ...entry.piFiles.map((file) => path.join(entry.piDir, file)),
    ...entry.extFiles.map((file) => path.join(entry.extDir, file)),
  ]);
  const entries = await indexEntries(index, paths, { light: true });
  let at = 0;
  const lists = collected.map((entry) => {
    const mappedPi = entry.piFiles.map((file, pos) => summaryOf(paths[at + pos], entries[at + pos], "pi")).filter(Boolean);
    const extAt = at + entry.piFiles.length;
    const mappedExt = entry.extFiles.map((file, pos) => summaryOf(paths[extAt + pos], entries[extAt + pos], "external")).filter(Boolean);
    at = extAt + entry.extFiles.length;
    return [entry.cwd, [...mappedPi, ...mappedExt].sort((a, b) => b.modified - a.modified)];
  });
  if (lists.length === 1) return lists[0][1];
  return Object.fromEntries(lists);
}

/** Loads the shared scan cache once, lists, then persists what changed. */
export async function listSessionsWithSharedIndex(cwds) {
  try {
    const index = await loadIndex();
    const result = await listSessionsForCwds(cwds, index);
    await saveIndex(index);
    return result;
  } finally {
    // One-shot CLI: do not leave a worker pool (even unref'd) for the process
    // teardown to race with.
    await closeScanWorkerPool();
  }
}
