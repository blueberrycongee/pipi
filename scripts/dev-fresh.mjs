#!/usr/bin/env node
// Launch an isolated, never-launched dev build of pipi for onboarding preview.
//
// Mirrors the app source into /tmp/pipi-fresh-preview using hard links (zero
// extra disk, real paths stay inside the overlay so `nsh`'s bundler accepts
// every import) with app id `dev.pipi.app.fresh` so Storage, Caches,
// Preferences, and daemon-dev are 100% isolated from the live `dev.pipi.app`
// install. A lightweight recursive watcher keeps edits in this repo synced to
// the overlay so `nsh dev` hot-reloads live.
//
// Usage:
//   npm run dev:fresh                     Wipe preview state and launch
//   npm run dev:fresh -- --keep-state     Relaunch without wiping preview state
//   npm run dev:fresh -- --reset-only     Wipe preview state and exit
//   npm run dev:fresh -- --port 8795      Forward extra flags to `nsh dev`

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PREVIEW_ID = "dev.pipi.app.fresh";
const PREVIEW_TITLE = "pipi — Fresh Preview";
const OVERLAY_DIR = process.platform === "win32"
  ? path.join(os.tmpdir(), "pipi-fresh-preview")
  : "/tmp/pipi-fresh-preview";

const SKIP_DIRS = new Set([
  ".git",
  ".github",
  ".nsh",
  ".commit",
  ".node-runtime",
  "node_modules",
  "dist",
  "target",
  "release",
  "thirdparty",
  "keys",
  "macos",
  "promo-video",
  "site",
  "stream-essay",
  "docs",
]);

const STRIP_ENV_KEYS = [
  "PIPI_HOME",
  "PIPI_ORCHESTRATOR_URL",
  "PIPI_ORCHESTRATOR_TOKEN",
  "PIPI_AGENT_ID",
  "PIPI_IS_SUBAGENT",
];

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  let keepState = false;
  let resetOnly = false;
  let help = false;
  const passthrough = [];

  for (const arg of argv) {
    if (arg === "--keep-state") keepState = true;
    else if (arg === "--reset-only") resetOnly = true;
    else if (arg === "-h" || arg === "--help") help = true;
    else passthrough.push(arg);
  }

  return { keepState, resetOnly, help, passthrough };
}

function previewStatePaths() {
  const home = os.homedir();
  return [
    path.join(home, "Library", "Application Support", PREVIEW_ID),
    path.join(home, "Library", "Caches", PREVIEW_ID),
    path.join(home, "Library", "Preferences", `${PREVIEW_ID}.plist`),
  ];
}

function wipePreviewState() {
  const removed = [];
  for (const target of previewStatePaths()) {
    const base = path.basename(target);
    if (base !== PREVIEW_ID && base !== `${PREVIEW_ID}.plist`) {
      throw new Error(`Refusing to remove unexpected path: ${target}`);
    }
    if (fs.existsSync(target)) {
      fs.rmSync(target, { recursive: true, force: true });
      removed.push(target);
    }
  }
  return removed;
}

function shouldSkipRel(relPath) {
  if (!relPath) return true;
  const parts = relPath.split(path.sep);
  if (SKIP_DIRS.has(parts[0])) return true;
  if (parts.some((p) => p === ".DS_Store" || p === "node_modules")) return true;
  return false;
}

function writePreviewManifest() {
  const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, "nsh.json"), "utf8"));
  const previewManifest = {
    ...manifest,
    id: PREVIEW_ID,
    window: {
      ...(manifest.window ?? {}),
      title: PREVIEW_TITLE,
    },
  };
  fs.writeFileSync(
    path.join(OVERLAY_DIR, "nsh.json"),
    `${JSON.stringify(previewManifest, null, 2)}\n`,
    "utf8",
  );
}

function linkOrCopyFile(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  try {
    fs.rmSync(dst, { force: true });
    fs.linkSync(src, dst);
  } catch (err) {
    if (err && (err.code === "EXDEV" || err.code === "EPERM" || err.code === "EACCES")) {
      fs.copyFileSync(src, dst);
    } else {
      throw err;
    }
  }
}

function mirrorTree(srcDir, dstDir, relBase = "") {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const rel = relBase ? path.join(relBase, entry.name) : entry.name;
    if (shouldSkipRel(rel)) continue;
    if (rel === "nsh.json") continue;

    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      mirrorTree(src, dst, rel);
    } else if (entry.isFile()) {
      linkOrCopyFile(src, dst);
    }
  }
}

function syncOverlay() {
  fs.mkdirSync(OVERLAY_DIR, { recursive: true });

  for (const entry of fs.readdirSync(OVERLAY_DIR)) {
    if (entry === ".nsh") continue;
    fs.rmSync(path.join(OVERLAY_DIR, entry), { recursive: true, force: true });
  }

  mirrorTree(repoRoot, OVERLAY_DIR);
  writePreviewManifest();
}

function startRepoWatcher() {
  try {
    return fs.watch(repoRoot, { recursive: true }, (_eventType, filename) => {
      if (!filename) return;
      const rel = filename.toString();
      if (shouldSkipRel(rel)) return;

      const src = path.join(repoRoot, rel);
      const dst = path.join(OVERLAY_DIR, rel);
      try {
        if (rel === "nsh.json") {
          writePreviewManifest();
          return;
        }
        if (!fs.existsSync(src)) {
          fs.rmSync(dst, { recursive: true, force: true });
          return;
        }
        const stat = fs.statSync(src);
        if (stat.isDirectory()) {
          fs.mkdirSync(dst, { recursive: true });
        } else if (stat.isFile()) {
          // Always re-link/copy so atomic-rename saves from editors propagate
          // cleanly and trigger nsh dev's file watcher.
          linkOrCopyFile(src, dst);
        }
      } catch {
        // Transient mid-save rename errors are harmless; next event settles.
      }
    });
  } catch {
    return null;
  }
}

function cleanEnv() {
  const env = { ...process.env };
  for (const key of STRIP_ENV_KEYS) delete env[key];
  return env;
}

function main() {
  const { keepState, resetOnly, help, passthrough } = parseArgs(process.argv.slice(2));

  if (help) {
    console.log([
      "Usage: node scripts/dev-fresh.mjs [options] [-- <nsh dev options>]",
      "",
      "Options:",
      "  --keep-state   Keep existing dev.pipi.app.fresh storage/daemon state",
      "  --reset-only   Wipe dev.pipi.app.fresh state and exit without launching",
      "  -h, --help     Show this help",
    ].join("\n"));
    return;
  }

  if (!keepState) {
    const removed = wipePreviewState();
    console.log(
      removed.length > 0
        ? `[dev:fresh] Cleared isolated preview state:\n  - ${removed.join("\n  - ")}`
        : `[dev:fresh] Preview state already clean (${PREVIEW_ID}).`,
    );
  } else {
    console.log(`[dev:fresh] Keeping existing preview state (${PREVIEW_ID}).`);
  }

  if (resetOnly) return;

  syncOverlay();
  const watcher = startRepoWatcher();
  console.log(`[dev:fresh] Overlay ready at ${OVERLAY_DIR} (id=${PREVIEW_ID})`);

  const hasTarget = passthrough.some((arg) => arg === "--target" || arg.startsWith("--target="));
  const nshArgs = ["dev", OVERLAY_DIR, ...(hasTarget ? [] : ["--target", "macos"]), ...passthrough];

  const child = spawn("nsh", nshArgs, {
    cwd: OVERLAY_DIR,
    env: cleanEnv(),
    stdio: "inherit",
  });

  const cleanup = () => {
    try { watcher?.close(); } catch {}
  };

  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, () => {
      cleanup();
      if (!child.killed) child.kill(sig);
    });
  }

  child.on("exit", (code, signal) => {
    cleanup();
    if (signal) process.kill(process.pid, signal);
    process.exit(code ?? 0);
  });
}

main();
