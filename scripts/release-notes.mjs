#!/usr/bin/env node
// Deterministic release notes generator for CI and local release dry-runs.
//
// Produces two distinct Markdown documents from the same version source:
//   1. `update-notes.md`  — user-facing release highlights only, embedded into
//      the signed `latest.json` update manifest (`nsh update-manifest --notes`).
//      Never includes the platform signing / installation boilerplate.
//   2. `release-notes.md` — user-facing highlights (when present) followed by
//      a horizontal rule and the macOS / Windows / Linux installation notes
//      for the GitHub Release body (`gh release create --notes-file`).
//
// Highlight source priority (first non-empty wins):
//   1. Annotated git tag body (`git tag -a vX.Y.Z --cleanup=verbatim -F ...`)
//   2. Matching version section in `CHANGELOG.md` (`## vX.Y.Z` / `## X.Y.Z`)
//   3. Filtered commit summary from `<prev_tag>..<tag|HEAD>`
//
// Usage:
//   node scripts/release-notes.mjs \
//     --tag v0.2.90 \
//     --update-out update-notes.md \
//     --release-out release-notes.md

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const PLATFORM_INSTALL_NOTES = [
  "**macOS**: Apple Silicon (`pipi-*-mac-arm64.dmg`) and Intel (`pipi-*-mac-x64.dmg`) builds are signed with an Apple Developer ID certificate and notarized by Apple; both the disk image and `pipi.app` inside it carry stapled notarization tickets and passed Gatekeeper assessment before upload.",
  "**Windows**: unpack `pipi-*-windows-x64.zip` and run `pipi.exe` (or run the setup installer if present). The build is unsigned, so SmartScreen may ask for confirmation on first launch.",
  "**Linux**: unpack `pipi-*-linux-x64.tar.gz` and run `pipi`. Needs GTK 4.14 or newer (Ubuntu 24.04 and later).",
].join("\n\n");

const ANSI_RE = /\u001b\[[0-9;]*[A-Za-z]/g;
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const SIGNATURE_BLOCK_RE = /\n?-----BEGIN [A-Z0-9 ]+SIGNATURE-----[\s\S]*$/;
const HR_LINE_RE = /^[ \t]*(?:-{3,}|\*{3,}|_{3,})[ \t]*$/;

const PLATFORM_BOILERPLATE_PATTERNS = [
  /^\*\*macOS\*\*\s*:[\s\S]*(?:Apple Developer ID|notariz|Gatekeeper|stapled|disk image|pipi\.app)/i,
  /^\*\*Windows\*\*\s*:[\s\S]*(?:pipi-\*-windows|pipi\.exe|SmartScreen|unsigned|setup installer)/i,
  /^\*\*Linux\*\*\s*:[\s\S]*(?:pipi-\*-linux|GTK\s*4|Ubuntu)/i,
];

const PLATFORM_SECTION_HEADING_RE =
  /^#{1,6}\s+(?:platforms?|installation|install(?:ing)?|downloads?|signing|verification|安装说明|平台说明)\s*$/i;

const SKIP_COMMIT_PATTERNS = [
  /^merge\b/i,
  /^chore\(release\)\s*:/i,
  /^chore(?:\([^)]*\))?:\s*release\b/i,
  /^release(?:\([^)]*\))?(?::|\s)\s*v?\d/i,
  /^bump\s+version\b/i,
  /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\s*$/i,
];

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function normalizeVersion(tag) {
  return String(tag ?? "").trim().replace(/^v/i, "");
}

/** Strips control characters, signatures, and normalizes newlines/whitespace. */
export function sanitizeMarkdown(input) {
  if (!input) return "";
  return String(input)
    .replace(/\r\n?/g, "\n")
    .replace(ANSI_RE, "")
    .replace(CONTROL_RE, "")
    .replace(SIGNATURE_BLOCK_RE, "")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/g, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Checks whether a paragraph is the legacy platform signing/install boilerplate. */
export function isPlatformBoilerplateParagraph(paragraph) {
  const trimmed = paragraph.trim();
  if (!trimmed) return false;
  return PLATFORM_BOILERPLATE_PATTERNS.some((pattern) => pattern.test(trimmed));
}

function isPlatformBoilerplateTail(text) {
  const trimmed = text.trim();
  if (!trimmed) return false;
  const blocks = trimmed.split(/\n[ \t]*\n+/).map((b) => b.trim()).filter(Boolean);
  if (blocks.length === 0) return false;
  let idx = 0;
  if (PLATFORM_SECTION_HEADING_RE.test(blocks[0])) idx = 1;
  if (idx >= blocks.length) return true;
  return blocks.slice(idx).every((block) => isPlatformBoilerplateParagraph(block));
}

/** Removes legacy macOS/Windows/Linux install boilerplate while preserving real notes. */
export function stripPlatformBoilerplate(input) {
  const src = sanitizeMarkdown(input);
  if (!src) return "";

  const lines = src.split("\n");
  let end = lines.length;
  let inFence = false;

  // First trim a trailing horizontal rule followed only by platform install notes.
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (/^(?:`{3,}|~{3,})/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence && HR_LINE_RE.test(lines[i])) {
      const tail = lines.slice(i + 1).join("\n");
      if (isPlatformBoilerplateTail(tail)) {
        end = i;
        break;
      }
    }
  }

  const head = lines.slice(0, end).join("\n").trim();
  if (!head) return "";

  // Also filter any standalone boilerplate paragraphs (e.g. if there was no `---`).
  const kept = head
    .split(/\n[ \t]*\n+/)
    .filter((block) => !isPlatformBoilerplateParagraph(block));

  while (kept.length > 0 && HR_LINE_RE.test(kept[0].trim())) kept.shift();
  while (kept.length > 0 && HR_LINE_RE.test(kept[kept.length - 1].trim())) kept.pop();

  return sanitizeMarkdown(kept.join("\n\n"));
}

/** Removes a leading version-only title line like `pipi v0.2.90` or `## v0.2.90`. */
export function stripLeadingVersionTitle(input, tag) {
  const src = sanitizeMarkdown(input);
  if (!src) return "";
  const version = normalizeVersion(tag);
  if (!version) return src;

  const versionTitleRe = new RegExp(
    `^(?:#{1,6}\\s+)?(?:(?:pipi|release)\\s+)?\\[?v?${escapeRegExp(version)}\\]?(?:\\([^)]*\\))?(?:\\s*(?:[-–—]\\s*\\d{4}-\\d{2}-\\d{2}|\\([^)]+\\)))?\\s*$`,
    "i",
  );

  const lines = src.split("\n");
  let start = 0;
  while (start < lines.length) {
    const line = lines[start].trim();
    if (!line) {
      start++;
      continue;
    }
    if (versionTitleRe.test(line)) {
      start++;
      continue;
    }
    break;
  }
  return sanitizeMarkdown(lines.slice(start).join("\n"));
}

function defaultGitRunner(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/**
 * Extracts user-facing release notes from an annotated git tag message.
 * Lightweight tags return `""` so we fall through to CHANGELOG or commit logs.
 */
export function extractTagNotes({ tag, cwd = process.cwd(), git = defaultGitRunner }) {
  if (!tag) return "";
  let objectType = "";
  try {
    objectType = git(["tag", "-l", "--format=%(objecttype)", "--", tag], cwd).trim();
  } catch {
    return "";
  }
  if (objectType !== "tag") return "";

  let raw = "";
  try {
    raw = git(["tag", "-l", "--format=%(contents)", "--", tag], cwd);
  } catch {
    return "";
  }

  const withoutTitle = stripLeadingVersionTitle(raw, tag);
  return stripPlatformBoilerplate(withoutTitle);
}

/** Extracts the `## vX.Y.Z` or `## X.Y.Z` section body from `CHANGELOG.md`. */
export function extractChangelogSection(markdown, tag) {
  if (!markdown || !tag) return "";
  const version = normalizeVersion(tag);
  if (!version) return "";

  const headingRe = new RegExp(
    `^##\\s+(?:pipi\\s+)?\\[?v?${escapeRegExp(version)}\\]?(?:\\([^)]*\\))?(?:\\s*(?:[-–—(].*))?$`,
    "i",
  );
  const lines = String(markdown).replace(/\r\n?/g, "\n").split("\n");

  let inFence = false;
  let capturing = false;
  const captured = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^(?:`{3,}|~{3,})/.test(trimmed)) {
      inFence = !inFence;
      if (capturing) captured.push(line);
      continue;
    }
    if (!inFence) {
      if (!capturing) {
        if (headingRe.test(trimmed)) {
          capturing = true;
        }
        continue;
      }
      if (/^#{1,2}\s+/.test(trimmed)) {
        break;
      }
    }
    if (capturing) captured.push(line);
  }

  if (!capturing) return "";

  // Drop Keep-a-Changelog reference link definitions trailing at EOF (`[v0.2.90]: https://...`).
  while (captured.length > 0) {
    const last = captured[captured.length - 1].trim();
    if (!last || /^\[[^\]]+\]:\s+\S+/.test(last)) {
      captured.pop();
    } else {
      break;
    }
  }

  return stripPlatformBoilerplate(captured.join("\n"));
}

/** Filters commit subjects into a concise Markdown bullet list. */
export function filterCommitSubjects(subjects, { maxCommits = 12 } = {}) {
  if (!Array.isArray(subjects) || subjects.length === 0) return "";
  const limit = Number.isInteger(maxCommits) && maxCommits > 0 ? maxCommits : 12;
  const seen = new Set();
  const bullets = [];

  for (const raw of subjects) {
    const clean = String(raw ?? "")
      .replace(ANSI_RE, "")
      .replace(CONTROL_RE, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!clean) continue;
    if (SKIP_COMMIT_PATTERNS.some((pattern) => pattern.test(clean))) continue;
    if (seen.has(clean)) continue;
    seen.add(clean);
    bullets.push(`- ${clean}`);
    if (bullets.length >= limit) break;
  }

  return bullets.join("\n");
}

function resolveTargetRef(tag, cwd, git) {
  if (tag) {
    try {
      git(["rev-parse", "--verify", "--quiet", `refs/tags/${tag}`], cwd);
      return `refs/tags/${tag}`;
    } catch {}
  }
  return "HEAD";
}

function findPreviousTag(tag, targetRef, cwd, git) {
  const candidates = [
    ["describe", "--tags", "--abbrev=0", "--match", "v*", "--exclude", tag, `${targetRef}^`],
    ["describe", "--tags", "--abbrev=0", "--match", "v*", `${targetRef}^`],
  ];
  for (const args of candidates) {
    try {
      const prev = git(args, cwd).trim();
      if (prev && prev !== tag) return prev;
    } catch {}
  }
  return "";
}

/** Summarizes filtered non-merge commits since the previous `v*` tag. */
export function summarizeCommits({ tag, cwd = process.cwd(), maxCommits = 12, git = defaultGitRunner }) {
  const targetRef = resolveTargetRef(tag, cwd, git);
  const prevTag = findPreviousTag(tag, targetRef, cwd, git);
  const logArgs = prevTag
    ? ["log", "--no-merges", "--format=%s", `${prevTag}..${targetRef}`]
    : ["log", "-n", String(Math.max(maxCommits * 3, 24)), "--no-merges", "--format=%s", targetRef];

  let out = "";
  try {
    out = git(logArgs, cwd);
  } catch {
    return "";
  }
  const subjects = out.split(/\r?\n/);
  return filterCommitSubjects(subjects, { maxCommits });
}

/** Resolves the release's user-facing highlights by source priority. */
export function resolveReleaseNotes({
  tag,
  cwd = process.cwd(),
  changelogPath = path.join(cwd, "CHANGELOG.md"),
  maxCommits = 12,
  git = defaultGitRunner,
} = {}) {
  const fromTag = extractTagNotes({ tag, cwd, git });
  if (fromTag) {
    return { source: "tag", updateNotes: fromTag };
  }

  if (changelogPath && fs.existsSync(changelogPath)) {
    const raw = fs.readFileSync(changelogPath, "utf8");
    const fromChangelog = extractChangelogSection(raw, tag);
    if (fromChangelog) {
      return { source: "changelog", updateNotes: fromChangelog };
    }
  }

  const fromCommits = summarizeCommits({ tag, cwd, maxCommits, git });
  if (fromCommits) {
    return { source: "commits", updateNotes: fromCommits };
  }

  return { source: "empty", updateNotes: "" };
}

/** Builds the separate `update-notes.md` and `release-notes.md` payloads. */
export function buildReleaseDocuments(updateNotes) {
  const cleanUpdate = stripPlatformBoilerplate(updateNotes);
  const updateDocument = cleanUpdate ? `${cleanUpdate}\n` : "";
  const releaseDocument = cleanUpdate
    ? `${cleanUpdate}\n\n---\n\n${PLATFORM_INSTALL_NOTES}\n`
    : `${PLATFORM_INSTALL_NOTES}\n`;
  return { updateNotes: cleanUpdate, updateDocument, releaseDocument };
}

function writeTextFile(filePath, content) {
  fs.mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

/** End-to-end generator: resolves highlights and optionally writes both output files. */
export function generateReleaseNotes({
  tag,
  cwd = process.cwd(),
  changelogPath,
  updateOut,
  releaseOut,
  maxCommits = 12,
  git = defaultGitRunner,
} = {}) {
  if (!tag || !String(tag).trim()) {
    throw new Error("Missing release tag: pass --tag vX.Y.Z or set RELEASE_TAG");
  }
  const resolvedTag = String(tag).trim();
  const { source, updateNotes } = resolveReleaseNotes({
    tag: resolvedTag,
    cwd,
    changelogPath: changelogPath ?? path.join(cwd, "CHANGELOG.md"),
    maxCommits,
    git,
  });
  const docs = buildReleaseDocuments(updateNotes);

  if (updateOut) writeTextFile(updateOut, docs.updateDocument);
  if (releaseOut) writeTextFile(releaseOut, docs.releaseDocument);

  return { tag: resolvedTag, source, ...docs };
}

export function parseArgs(argv) {
  const opts = {
    tag: process.env.RELEASE_TAG ?? "",
    cwd: process.cwd(),
    changelogPath: undefined,
    updateOut: undefined,
    releaseOut: undefined,
    maxCommits: 12,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[++i];
    };
    switch (arg) {
      case "--tag":
        opts.tag = next();
        break;
      case "--update-out":
        opts.updateOut = next();
        break;
      case "--release-out":
        opts.releaseOut = next();
        break;
      case "--cwd":
        opts.cwd = path.resolve(next());
        break;
      case "--changelog":
        opts.changelogPath = path.resolve(next());
        break;
      case "--max-commits": {
        const n = Number(next());
        if (!Number.isInteger(n) || n <= 0) throw new Error("--max-commits must be a positive integer");
        opts.maxCommits = n;
        break;
      }
      case "-h":
      case "--help":
        opts.help = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help) {
    process.stdout.write(
      "Usage: node scripts/release-notes.mjs --tag vX.Y.Z [--update-out path] [--release-out path] [--cwd dir] [--changelog path] [--max-commits n]\n",
    );
    return;
  }
  const result = generateReleaseNotes(opts);
  process.stdout.write(`release-notes: tag=${result.tag} source=${result.source} updateBytes=${Buffer.byteLength(result.updateDocument, "utf8")}\n`);
}

const isDirectEntry =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectEntry) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`release-notes error: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
