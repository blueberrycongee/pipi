// Read-only git working-copy and commit summary for remote diff review. Kept
// runtime-neutral Node so the host RPC, the desktop backend helper, and the
// headless tests all use one byte-capped implementation.

import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const GIT_DIFF_TOTAL_BYTES = Number(process.env.PIPI_GIT_DIFF_TOTAL_BYTES) || 384 * 1024;
export const GIT_DIFF_FILE_BYTES = Number(process.env.PIPI_GIT_DIFF_FILE_BYTES) || 96 * 1024;
export const GIT_DIFF_MAX_FILES = Number(process.env.PIPI_GIT_DIFF_MAX_FILES) || 200;
export const GIT_DIFF_MODES = Object.freeze(["all", "unstaged", "staged", "commits"]);

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const RECENT_COMMIT_COUNT = 12;

function cleanText(text) {
  return String(text ?? "").replace(/\r\n/g, "\n");
}

function byteLength(text) {
  return Buffer.byteLength(text, "utf8");
}

function clipText(text, maxBytes) {
  const buffer = Buffer.from(String(text ?? ""), "utf8");
  if (buffer.length <= maxBytes) return { text, truncated: false };
  let sliced = buffer.subarray(0, maxBytes).toString("utf8");
  // Never leave a replacement character from cutting inside a multibyte rune.
  while (sliced.endsWith("�")) sliced = sliced.slice(0, -1);
  return { text: `${sliced}\n`, truncated: true };
}

async function git(cwd, args, options = {}) {
  try {
    const result = await execFileAsync("git", args, {
      cwd,
      encoding: "utf8",
      timeout: options.timeout ?? 8_000,
      maxBuffer: options.maxBuffer ?? 2 * 1024 * 1024,
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" },
    });
    return { ok: true, stdout: cleanText(result.stdout), stderr: cleanText(result.stderr) };
  } catch (error) {
    return { ok: false, stdout: cleanText(error?.stdout), stderr: cleanText(error?.stderr ?? error?.message), error };
  }
}

function statusEntries(zstatus) {
  const records = zstatus.split("\0").filter(Boolean);
  const entries = [];
  for (let at = 0; at < records.length; at++) {
    const record = records[at];
    if (record.length < 4) continue;
    const x = record[0];
    const y = record[1];
    const filePath = record.slice(3);
    let oldPath;
    if ("RC".includes(x) || "RC".includes(y)) oldPath = records[++at];
    entries.push({ path: filePath, oldPath, x, y });
  }
  return entries;
}

function commitEntries(zstatus) {
  const records = zstatus.split("\0").filter(Boolean);
  const entries = [];
  for (let at = 0; at < records.length; at++) {
    const raw = records[at];
    if (!raw) continue;
    const code = raw[0];
    // With `-z`, ordinary entries are two records (`M\0path\0`) rather than
    // the text format's one (`M\tpath`); renames are three (`R100\0old\0new`).
    if (code === "R" || code === "C") {
      const oldPath = records[++at];
      const filePath = records[++at];
      if (filePath) entries.push({ path: filePath, oldPath, status: code });
    } else {
      const filePath = records[++at];
      if (filePath) entries.push({ path: filePath, status: code });
    }
  }
  return entries.filter((entry) => entry.path);
}

function statusCode(entry, mode = "all") {
  if (entry.status) return entry.status === "C" ? "R" : entry.status;
  if (entry.x === "?" || entry.y === "?") return "??";
  if (mode === "staged") {
    if (entry.x === "R") return "R";
    if (entry.x === "A") return "A";
    if (entry.x === "D") return "D";
    return "M";
  }
  if (mode === "unstaged") {
    if (entry.y === "R") return "R";
    if (entry.y === "A") return "A";
    if (entry.y === "D") return "D";
    return "M";
  }
  if (entry.x === "R" || entry.y === "R") return "R";
  if (entry.x === "A" || entry.y === "A") return "A";
  if (entry.x === "D" || entry.y === "D") return "D";
  return "M";
}

function diffCounts(patch) {
  let additions = 0;
  let deletions = 0;
  for (const line of String(patch ?? "").split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) additions++;
    else if (line.startsWith("-")) deletions++;
  }
  return { additions, deletions };
}

/** Structured hunk summary: enough for mobile jump navigation without sending another diff flavor. */
function parseHunks(patch) {
  const hunks = [];
  let current;
  for (const line of String(patch ?? "").split("\n")) {
    const hit = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@(.*)$/.exec(line);
    if (hit) {
      current = {
        header: line,
        oldStart: Number(hit[1]),
        oldLines: Number(hit[2] ?? "1"),
        newStart: Number(hit[3]),
        newLines: Number(hit[4] ?? "1"),
        additions: 0,
        deletions: 0,
      };
      hunks.push(current);
      continue;
    }
    if (!current) continue;
    if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff ")) continue;
    if (line.startsWith("+")) current.additions++;
    else if (line.startsWith("-")) current.deletions++;
  }
  return hunks;
}

function shellPath(filePath) {
  return filePath.replace(/^a\//, "").replace(/^b\//, "");
}

async function untrackedPatch(root, filePath, maxBytes) {
  const absolute = path.join(root, filePath);
  const stat = await fs.stat(absolute).catch(() => undefined);
  if (!stat?.isFile()) return "";
  const bytes = await fs.readFile(absolute);
  if (bytes.includes(0)) {
    return `diff --git a/${filePath} b/${filePath}\nnew file mode 100644\nBinary files /dev/null and b/${filePath} differ\n`;
  }
  const clipped = clipText(bytes.toString("utf8"), maxBytes);
  const lines = clipped.text.length ? clipped.text.replace(/\n$/, "").split("\n") : [];
  return [
    `diff --git a/${filePath} b/${filePath}`,
    "new file mode 100644",
    "--- /dev/null",
    `+++ b/${filePath}`,
    lines.length ? `@@ -0,0 +1,${lines.length} @@` : "@@ -0,0 +0,0 @@",
    ...lines.map((line) => `+${line}`),
    ...(clipped.truncated ? ["", "# pipi: file preview truncated"] : []),
  ].join("\n");
}

async function trackedPatch(cwd, filePath, hasHead, mode) {
  const clean = shellPath(filePath);
  const base = ["--no-color", "--no-ext-diff", "--unified=3"];
  const chunks = [];
  if (mode === "unstaged") {
    const result = await git(cwd, ["diff", ...base, "--", clean]);
    if (result.ok) chunks.push(result.stdout);
  } else if (mode === "staged") {
    const baseCommit = hasHead ? "HEAD" : EMPTY_TREE;
    const result = await git(cwd, ["diff", ...base, "--cached", baseCommit, "--", clean]);
    if (result.ok) chunks.push(result.stdout);
  } else if (hasHead) {
    const result = await git(cwd, ["diff", ...base, "HEAD", "--", clean]);
    if (result.ok) chunks.push(result.stdout);
  } else {
    for (const args of [
      ["diff", ...base, "--cached", EMPTY_TREE, "--", clean],
      ["diff", ...base, "--", clean],
    ]) {
      const result = await git(cwd, args);
      if (result.ok && result.stdout) chunks.push(result.stdout);
    }
  }
  return chunks.filter(Boolean).join("\n");
}

async function commitPatch(cwd, commit, filePath) {
  const clean = shellPath(filePath);
  const result = await git(cwd, ["show", "--format=", "--no-color", "--no-ext-diff", "--find-renames", "--unified=3", commit, "--", clean], {
    maxBuffer: 2 * 1024 * 1024,
  });
  return result.ok ? result.stdout.replace(/^\n+/, "") : "";
}

function validCommitish(value) {
  return typeof value === "string" && /^[0-9a-f]{4,64}$/i.test(value.trim()) ? value.trim() : undefined;
}

async function recentCommits(cwd, hasHead) {
  if (!hasHead) return [];
  const result = await git(cwd, ["log", `-${RECENT_COMMIT_COUNT}`, "--format=%H%x1f%h%x1f%an%x1f%at%x1f%s%x1e"], { maxBuffer: 256 * 1024 });
  if (!result.ok) return [];
  return result.stdout
    .split("\x1e")
    .map((record) => record.replace(/^\n+|\n+$/g, ""))
    .filter(Boolean)
    .map((record) => {
      const [hash = "", shortHash = "", author = "", at = "", subject = ""] = record.split("\x1f");
      return { hash, shortHash, author, at: Number(at) * 1000 || 0, subject: subject.replace(/\n/g, " ") };
    })
    .filter((commit) => commit.hash);
}

function workingEntryRelevant(entry, mode) {
  if (mode === "all") return true;
  if (mode === "staged") return entry.x !== " " && entry.x !== "?";
  if (mode === "unstaged") return entry.y !== " " || entry.x === "?" || entry.y === "?";
  return false;
}

async function commitFileEntries(cwd, commit) {
  const result = await git(cwd, ["diff-tree", "--root", "--no-commit-id", "--name-status", "-r", "-z", commit], { maxBuffer: 1024 * 1024 });
  if (!result.ok) return { error: result.stderr || "git diff-tree failed", entries: [] };
  return { entries: commitEntries(result.stdout) };
}

function emptyResult(rootInput, mode, extra = {}) {
  return { isGitRepo: false, cwd: rootInput, mode, files: [], recentCommits: [], truncated: false, bytes: 0, ...extra };
}

/**
 * Collects a byte-capped diff under `cwd`. `mode` selects the whole working
 * copy (`all`, the default), only unstaged edits, only the index, or commit
 * history (`commits`); a `commit` hash selects that one commit's patch. A
 * non-git folder is a first-class empty answer, never an error.
 */
export async function collectGitDiff(cwd, options = {}) {
  const rootInput = path.resolve(String(cwd ?? ""));
  const mode = GIT_DIFF_MODES.includes(options.mode) ? options.mode : "all";
  const commit = validCommitish(options.commit);
  const stat = await fs.stat(rootInput).catch(() => undefined);
  if (!stat?.isDirectory()) return emptyResult(rootInput, mode);
  const probe = await git(rootInput, ["rev-parse", "--show-toplevel"]);
  if (!probe.ok || !probe.stdout.trim()) return emptyResult(rootInput, mode);
  const root = probe.stdout.trim();
  const headProbe = await git(root, ["rev-parse", "--verify", "HEAD"]);
  const branchProbe = await git(root, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const commits = await recentCommits(root, headProbe.ok);
  const totalBytes = Number(options.totalBytes) || GIT_DIFF_TOTAL_BYTES;
  const fileBytes = Number(options.fileBytes) || GIT_DIFF_FILE_BYTES;
  const maxFiles = Number(options.maxFiles) || GIT_DIFF_MAX_FILES;
  const base = {
    isGitRepo: true,
    root,
    cwd: rootInput,
    mode,
    ...(headProbe.ok ? { head: headProbe.stdout.trim().slice(0, 12) } : {}),
    ...(branchProbe.ok ? { branch: branchProbe.stdout.trim() } : {}),
    recentCommits: commits,
  };

  let entries = [];
  let patcher;
  if (commit) {
    const verify = await git(root, ["cat-file", "-e", `${commit}^{commit}`]);
    if (!verify.ok) return { ...base, commit, files: [], truncated: false, bytes: 0, fileCount: 0, error: `unknown commit ${commit}` };
    const listed = await commitFileEntries(root, commit);
    if (listed.error) return { ...base, commit, files: [], truncated: false, bytes: 0, fileCount: 0, error: listed.error };
    entries = listed.entries;
    patcher = (entry) => commitPatch(root, commit, entry.path);
  } else if (mode === "commits") {
    return { ...base, files: [], truncated: false, bytes: 0, fileCount: 0 };
  } else {
    const statusProbe = await git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"], { maxBuffer: 1024 * 1024 });
    if (!statusProbe.ok) return { ...base, files: [], truncated: false, bytes: 0, error: statusProbe.stderr || "git status failed" };
    entries = statusEntries(statusProbe.stdout).filter((entry) => workingEntryRelevant(entry, mode));
    patcher = (entry, remaining) =>
      statusCode(entry, mode) === "??" ? untrackedPatch(root, entry.path, remaining) : trackedPatch(root, entry.path, headProbe.ok, mode);
  }

  const files = [];
  let used = 0;
  let truncated = false;
  for (const entry of entries.slice(0, maxFiles)) {
    if (used >= totalBytes) {
      truncated = true;
      break;
    }
    const remaining = Math.max(0, Math.min(fileBytes, totalBytes - used));
    let patch = "";
    try {
      patch = await patcher(entry, remaining);
    } catch (error) {
      patch = `# pipi: diff unavailable: ${error instanceof Error ? error.message : String(error)}\n`;
    }
    const clipped = clipText(patch, remaining);
    truncated ||= clipped.truncated || byteLength(patch) > remaining;
    const counts = diffCounts(clipped.text);
    used += byteLength(clipped.text);
    const hunks = parseHunks(clipped.text);
    files.push({
      path: entry.path,
      ...(entry.oldPath ? { oldPath: entry.oldPath } : {}),
      status: statusCode(entry, mode),
      additions: counts.additions,
      deletions: counts.deletions,
      patch: clipped.text,
      hunks,
      hunkCount: hunks.length,
      truncated: clipped.truncated,
    });
  }
  if (entries.length > maxFiles) truncated = true;
  return {
    ...base,
    ...(commit ? { commit } : {}),
    files,
    truncated,
    bytes: used,
    fileCount: entries.length,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  collectGitDiff(process.argv[2] ?? process.cwd(), { mode: process.argv[3], commit: process.argv[4] }).then(
    (result) => console.log(JSON.stringify(result)),
    (error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    },
  );
}
