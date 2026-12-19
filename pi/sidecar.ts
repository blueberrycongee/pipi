import crypto from "crypto";
import fs from "fs/promises";
import os from "os";
import process from "process";
import type { ChildProcess, CommandOutput } from "process";
import { runningPackage, shellInfo } from "nsh/updater";
import type { StartAgentOptions } from "../agents/types";
import { env } from "../lib/env";
import { tr, tf } from "../lib/i18n";
import type { Exit, Transport } from "./client";
import { stdinWriter } from "./stdin";

// Keep all sidecar Node helpers referenced as URL assets so `nsh package` ships
// every `sidecar/*.mjs` file inside `Contents/Resources/nsh/assets/sidecar/`.
import acpFormAsset from "../sidecar/acp-form.mjs?url";
import acpRegistryAsset from "../sidecar/acp-registry.mjs?url";
import agentUpdatesAsset from "../sidecar/agent-updates.mjs?url";
import agentUsageAsset from "../sidecar/agent-usage.mjs?url";
import channelRegistryAsset from "../sidecar/channel-registry.mjs?url";
import cliInstallAsset from "../sidecar/cli-install.mjs?url";
import cloudRaceAsset from "../sidecar/cloud-race.mjs?url";
import codexAppServerAsset from "../sidecar/codex-app-server.mjs?url";
import credentialsAsset from "../sidecar/credentials.mjs?url";
import daemonClientAsset from "../sidecar/daemon-client.mjs?url";
import daemonLinkAsset from "../sidecar/daemon-link.mjs?url";
import discoverBotsAsset from "../sidecar/discover-bots.mjs?url";
import editorsAsset from "../sidecar/editors.mjs?url";
import envPathsAsset from "../sidecar/env-paths.mjs?url";
import errorEchoAsset from "../sidecar/error-echo.mjs?url";
import externalAgentAsset from "../sidecar/external-agent.mjs?url";
import sessionHealAsset from "../sidecar/session-heal.mjs?url";
import sessionHealCoreAsset from "../sidecar/session-heal-core.mjs?url";
import sessionLineageCoreAsset from "../sidecar/session-lineage-core.mjs?url";
import externalBridgeHostAsset from "../sidecar/external-bridge-host.mjs?url";
import imessageLocalAsset from "../sidecar/imessage-local.mjs?url";
import launchPiAsset from "../sidecar/launch-pi.mjs?url";
import listSessionsAsset from "../sidecar/list-sessions.mjs?url";
import listSessionsCoreAsset from "../sidecar/list-sessions-core.mjs?url";
import localPathAsset from "../sidecar/local-path.mjs?url";
import macosSessionAsset from "../sidecar/macos-session.mjs?url";
import manageAppAsset from "../sidecar/manage-app.mjs?url";
import manageDocAsset from "../sidecar/manage-doc.mjs?url";
import manageRuntimeAsset from "../sidecar/manage-runtime.mjs?url";
import manageTeamAsset from "../sidecar/manage-team.mjs?url";
import mediaCacheAsset from "../sidecar/media-cache.mjs?url";
import memoryDbAsset from "../sidecar/memory-db.mjs?url";
import messageEditsAsset from "../sidecar/message-edits.mjs?url";
import messageEditsCoreAsset from "../sidecar/message-edits-core.mjs?url";
import meshClientAsset from "../sidecar/mesh-client.mjs?url";
import mobileBetaAsset from "../sidecar/mobile-beta.mjs?url";
import piSessionRepairAsset from "../sidecar/pi-session-repair.mjs?url";
import pipiCapabilitiesAsset from "../sidecar/pipi-capabilities.mjs?url";
import pipiCliAsset from "../sidecar/pipi-cli.mjs?url";
import pipiDaemonAsset from "../sidecar/pipi-daemon.mjs?url";
import pipiManageAsset from "../sidecar/pipi-manage.mjs?url";
import pipiMcpStdioAsset from "../sidecar/pipi-mcp-stdio.mjs?url";
import pipiOrchestratorExtensionAsset from "../sidecar/pipi-orchestrator-extension.mjs?url";
import personaPresetsAsset from "../sidecar/persona-presets.mjs?url";
import previewTextAsset from "../sidecar/preview-text.mjs?url";
import pricingAsset from "../sidecar/pricing.mjs?url";
import probeAgentsAsset from "../sidecar/probe-agents.mjs?url";
import probeAgentsCoreAsset from "../sidecar/probe-agents-core.mjs?url";
import pushCryptoAsset from "../sidecar/push-crypto.mjs?url";
import remoteHostAsset from "../sidecar/remote-host.mjs?url";
import remoteHostClientAsset from "../sidecar/remote-host-client.mjs?url";
import remoteProtocolAsset from "../sidecar/remote-protocol.mjs?url";
import remoteMediaAsset from "../sidecar/remote-media.mjs?url";
import remoteScopeAsset from "../sidecar/remote-scope.mjs?url";
import sshOnboardAsset from "../sidecar/ssh-onboard.mjs?url";
import tailscaleAsset from "../sidecar/tailscale.mjs?url";
import sessionIndexAsset from "../sidecar/session-index.mjs?url";
import syncLogAsset from "../sidecar/sync-log.mjs?url";
import gitDiffAsset from "../sidecar/git-diff.mjs?url";
import groupsAsset from "../sidecar/groups.mjs?url";
import groupMentionsAsset from "../sidecar/group-mentions.mjs?url";
import triggersAsset from "../sidecar/triggers.mjs?url";
import usageStatsAsset from "../sidecar/usage-stats.mjs?url";
import workspacePathAsset from "../sidecar/workspace-path.mjs?url";
import worktreePathAsset from "../sidecar/worktree-path.mjs?url";
import worktreeAsset from "../sidecar/worktree.mjs?url";
import worktreeCoreAsset from "../sidecar/worktree-core.mjs?url";
import weixinIlinkAsset from "../sidecar/weixin-ilink.mjs?url";
import slackSocketAsset from "../sidecar/slack-socket.mjs?url";
import wsAsset from "../sidecar/ws.mjs?url";

/** Every helper a sidecar tree needs, by file name, as the running bundle's `asset:/` URL. */
export const SIDECAR_ASSETS: Record<string, string> = {
  "acp-form.mjs": acpFormAsset,
  "acp-registry.mjs": acpRegistryAsset,
  "agent-updates.mjs": agentUpdatesAsset,
  "agent-usage.mjs": agentUsageAsset,
  "channel-registry.mjs": channelRegistryAsset,
  "cli-install.mjs": cliInstallAsset,
  "cloud-race.mjs": cloudRaceAsset,
  "codex-app-server.mjs": codexAppServerAsset,
  "credentials.mjs": credentialsAsset,
  "daemon-client.mjs": daemonClientAsset,
  "daemon-link.mjs": daemonLinkAsset,
  "discover-bots.mjs": discoverBotsAsset,
  "editors.mjs": editorsAsset,
  "env-paths.mjs": envPathsAsset,
  "error-echo.mjs": errorEchoAsset,
  "external-agent.mjs": externalAgentAsset,
  "session-heal.mjs": sessionHealAsset,
  "session-heal-core.mjs": sessionHealCoreAsset,
  "session-lineage-core.mjs": sessionLineageCoreAsset,
  "external-bridge-host.mjs": externalBridgeHostAsset,
  "imessage-local.mjs": imessageLocalAsset,
  "launch-pi.mjs": launchPiAsset,
  "list-sessions.mjs": listSessionsAsset,
  "list-sessions-core.mjs": listSessionsCoreAsset,
  "local-path.mjs": localPathAsset,
  "macos-session.mjs": macosSessionAsset,
  "manage-app.mjs": manageAppAsset,
  "manage-doc.mjs": manageDocAsset,
  "manage-runtime.mjs": manageRuntimeAsset,
  "manage-team.mjs": manageTeamAsset,
  "media-cache.mjs": mediaCacheAsset,
  "memory-db.mjs": memoryDbAsset,
  "message-edits.mjs": messageEditsAsset,
  "message-edits-core.mjs": messageEditsCoreAsset,
  "mesh-client.mjs": meshClientAsset,
  "mobile-beta.mjs": mobileBetaAsset,
  "pi-session-repair.mjs": piSessionRepairAsset,
  "pipi-capabilities.mjs": pipiCapabilitiesAsset,
  "pipi-cli.mjs": pipiCliAsset,
  "pipi-daemon.mjs": pipiDaemonAsset,
  "pipi-manage.mjs": pipiManageAsset,
  "pipi-mcp-stdio.mjs": pipiMcpStdioAsset,
  "pipi-orchestrator-extension.mjs": pipiOrchestratorExtensionAsset,
  "persona-presets.mjs": personaPresetsAsset,
  "preview-text.mjs": previewTextAsset,
  "pricing.mjs": pricingAsset,
  "probe-agents.mjs": probeAgentsAsset,
  "probe-agents-core.mjs": probeAgentsCoreAsset,
  "push-crypto.mjs": pushCryptoAsset,
  "remote-host.mjs": remoteHostAsset,
  "remote-host-client.mjs": remoteHostClientAsset,
  "remote-protocol.mjs": remoteProtocolAsset,
  "remote-media.mjs": remoteMediaAsset,
  "remote-scope.mjs": remoteScopeAsset,
  "ssh-onboard.mjs": sshOnboardAsset,
  "session-index.mjs": sessionIndexAsset,
  "sync-log.mjs": syncLogAsset,
  "git-diff.mjs": gitDiffAsset,
  "groups.mjs": groupsAsset,
  "group-mentions.mjs": groupMentionsAsset,
  "tailscale.mjs": tailscaleAsset,
  "triggers.mjs": triggersAsset,
  "usage-stats.mjs": usageStatsAsset,
  "workspace-path.mjs": workspacePathAsset,
  "worktree-path.mjs": worktreePathAsset,
  "worktree.mjs": worktreeAsset,
  "worktree-core.mjs": worktreeCoreAsset,
  "weixin-ilink.mjs": weixinIlinkAsset,
  "slack-socket.mjs": slackSocketAsset,
  "ws.mjs": wsAsset,
};

const SIDECAR_NAMES = Object.keys(SIDECAR_ASSETS);

/**
 * The Pi & external agent sidecars:
 * - Pi is the user's own `pi` CLI run in `--mode rpc` via `sidecar/launch-pi.mjs`
 *   (which injects `sidecar/pipi-orchestrator-extension.mjs` + runtime/orchestrator
 *   config), so pipi shares the user's providers, credentials, sessions, and Pi extensions.
 * - External CLI coding agents (`Claude Code`, `Codex`, `OpenCode`, `Cursor`,
 *   custom `ACP`) run through `sidecar/external-agent.mjs`, speaking the exact
 *   same LF-delimited JSONL RPC protocol back to `PiClient`.
 */

const HEX = "0123456789abcdef";

function decodeUtf8Bytes(bytes: number[]): string {
  let out = "";
  for (let index = 0; index < bytes.length;) {
    const first = bytes[index];
    if (first < 0x80) {
      out += String.fromCharCode(first);
      index += 1;
      continue;
    }
    let continuation = 0;
    let code = 0;
    let minimum = 0;
    if ((first & 0xe0) === 0xc0) {
      continuation = 1;
      code = first & 0x1f;
      minimum = 0x80;
    } else if ((first & 0xf0) === 0xe0) {
      continuation = 2;
      code = first & 0x0f;
      minimum = 0x800;
    } else if ((first & 0xf8) === 0xf0) {
      continuation = 3;
      code = first & 0x07;
      minimum = 0x10000;
    }
    let valid = continuation > 0 && index + continuation < bytes.length;
    if (valid) {
      for (let part = 1; part <= continuation; part += 1) {
        const byte = bytes[index + part];
        if ((byte & 0xc0) !== 0x80) {
          valid = false;
          break;
        }
        code = (code << 6) | (byte & 0x3f);
      }
    }
    if (valid && code >= minimum && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)) {
      out += String.fromCodePoint(code);
      index += continuation + 1;
    } else {
      out += "�";
      index += 1;
    }
  }
  return out;
}

/**
 * Percent-decodes the bytes valid `%XX` escapes name, without turning a
 * literal `+` into a space and without throwing on malformed escapes. Every
 * other character stays exactly as written; the escaped bytes decode as UTF-8,
 * malformed byte sequences as U+FFFD.
 */
export function percentDecodeFileUrlText(text: string): string {
  let out = "";
  const bytes: number[] = [];
  const flush = () => {
    if (!bytes.length) return;
    out += decodeUtf8Bytes(bytes);
    bytes.length = 0;
  };
  for (let index = 0; index < text.length; index += 1) {
    if (
      text[index] === "%" &&
      index + 2 < text.length &&
      HEX.includes(text[index + 1].toLowerCase()) &&
      HEX.includes(text[index + 2].toLowerCase())
    ) {
      bytes.push(Number.parseInt(text.slice(index + 1, index + 3), 16));
      index += 2;
      continue;
    }
    flush();
    out += text[index];
  }
  flush();
  return out;
}

function trimLocalTrailingSeparators(path: string, windows: boolean): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  if (windows && /^[A-Za-z]:$/.test(trimmed)) return `${trimmed}\\`;
  return trimmed || (windows ? path : "/");
}

/**
 * The local path a `file:` URL names on `platformOs`, independent of the
 * host's own `fileURLToPath`. LLRT's Windows conversion strips the scheme
 * without decoding its escapes, which breaks installed paths containing
 * spaces or non-ASCII names; this conversion is deliberate instead.
 */
export function fileUrlToLocalPath(input: URL | string, platformOs = process.platform): string {
  const url = typeof input === "string" ? new URL(input) : input;
  if (url.protocol !== "file:") throw new Error(`not a file URL: ${url.href}`);
  const host = percentDecodeFileUrlText(url.host || "");
  const pathname = percentDecodeFileUrlText(url.pathname || "");
  const windows = platformOs === "windows" || platformOs === "win32";
  if (!windows) {
    if (host && host.toLowerCase() !== "localhost") throw new Error(`file URL host must be localhost: ${url.href}`);
    return trimLocalTrailingSeparators(pathname, false);
  }
  const slashes = pathname.replace(/\//g, "\\");
  if (host && host.toLowerCase() !== "localhost") return trimLocalTrailingSeparators(`\\\\${host}${slashes}`, true);
  if (/^\/[A-Za-z]:/.test(pathname)) return trimLocalTrailingSeparators(slashes.slice(1), true);
  return trimLocalTrailingSeparators(slashes, true);
}

/** The app's directory on disk, or `undefined` where modules are not files (headless tests, phones, the web). */
export function appDir(): string | undefined {
  try {
    const url = new URL("..", import.meta.url);
    if (url.protocol !== "file:") return undefined;
    return fileUrlToLocalPath(url);
  } catch {
    return undefined;
  }
}

const APP_TRANSLOCATION_SEGMENT_RE =
  /^\/(?:private\/)?var\/folders\/[^/]+\/[^/]+\/[^/]+\/AppTranslocation\/[^/]+\/d\/[^/]+\.app(?:\/|$)/;

/**
 * True when macOS launched the app from a read-only Gatekeeper App Translocation
 * path (e.g. `/private/var/folders/.../T/AppTranslocation/<uuid>/d/pipi.app/...`),
 * where in-place bundle replacement cannot proceed until the user moves the app
 * into Applications. Always `false` off macOS.
 */
export function isAppTranslocated(dir?: string, platformOs = process.platform): boolean {
  if (platformOs !== "macos" && platformOs !== "darwin") return false;
  const resolved = dir === undefined ? appDir() : dir;
  if (!resolved) return false;
  return APP_TRANSLOCATION_SEGMENT_RE.test(resolved);
}

const SIDECAR_DIR_KEY = "__pipiSidecarDir";
const SIDECAR_DIR_PROMISE_KEY = "__pipiSidecarDirPromise";
const NODE_LAUNCHER_KEY = "__pipiNodeLauncher";

const trimSlashes = (dir: string) => dir.replace(/[\\/]+$/, "");
const joinPath = (dir: string, name: string) => `${trimSlashes(dir)}/${name}`;
const pathExists = (path: string) => fs.exists(path).catch(() => false);

function appDataDir(): string | undefined {
  try {
    const dir = (globalThis as { process?: { dataDir?: string | null } }).process?.dataDir;
    return dir ? trimSlashes(dir) : undefined;
  } catch {
    return undefined;
  }
}

async function hasFiles(dir: string, names: string[]): Promise<boolean> {
  const results = await Promise.all(names.map((name) => pathExists(joinPath(dir, name))));
  return results.every(Boolean);
}

export interface SidecarFile {
  name: string;
  bytes: Uint8Array;
}

/** A content key for one materialized sidecar tree. */
export function sidecarMaterialKey(version: string, build: number, files: SidecarFile[]): string {
  const hash = crypto.createHash("sha256");
  hash.update(`${version}\0${build}\0`);
  for (const file of [...files].sort((a, b) => a.name.localeCompare(b.name))) {
    hash.update(file.name);
    hash.update("\0");
    hash.update(file.bytes);
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 16);
}

async function materializedSidecarValid(dir: string, files: Array<Pick<SidecarFile, "name">>, key?: string, trustStamp = false): Promise<boolean> {
  const stamp = joinPath(dir, ".complete");
  if (key !== undefined) {
    const written = await fs.readFile(stamp, "utf8").catch(() => "");
    if (written.trim() !== key) return false;
    if (trustStamp) return true;
  } else if (!(await pathExists(stamp))) {
    return false;
  }
  return hasFiles(dir, files.map((f) => f.name));
}

interface RunningPackageIdentity {
  version: string;
  build: number;
}

async function packagedSidecarFastPath(dataDir: string, pkg: RunningPackageIdentity): Promise<string | undefined> {
  const root = joinPath(dataDir, "sidecar");
  try {
    const index: unknown = JSON.parse(await fs.readFile(joinPath(root, "package-current.json"), "utf8"));
    const key = (index as Record<string, unknown>)?.[`${pkg.version}:${pkg.build}`];
    if (typeof key !== "string" || !key) return undefined;
    const dir = joinPath(root, `ota-${key}`);
    const names = SIDECAR_NAMES.map((name) => ({ name }));
    return (await materializedSidecarValid(dir, names, key, true)) ? dir : undefined;
  } catch {
    return undefined;
  }
}

async function rememberPackagedSidecar(dataDir: string, pkg: RunningPackageIdentity, key: string) {
  const root = joinPath(dataDir, "sidecar");
  const target = joinPath(root, "package-current.json");
  let index: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(target, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) index = parsed as Record<string, unknown>;
  } catch {}
  index[`${pkg.version}:${pkg.build}`] = key;
  const tmp = `${target}.tmp.${Date.now().toString(36)}`;
  try {
    await fs.writeFile(tmp, JSON.stringify(index));
    await fs.rename(tmp, target);
  } catch {}
}

async function removeFlatDir(dir: string) {
  let names: string[] = [];
  try {
    names = await fs.readdir(dir);
  } catch {
    return;
  }
  for (const name of names) await fs.unlink(joinPath(dir, name)).catch(() => undefined);
  await fs.rmdir(dir).catch(() => undefined);
}

const samePath = (a: string, b: string) => a.replace(/\\/g, "/").replace(/\/+$/, "") === b.replace(/\\/g, "/").replace(/\/+$/, "");

async function liveDaemonSidecarDir(dataDir: string): Promise<string | undefined> {
  try {
    const info: unknown = JSON.parse(await fs.readFile(joinPath(joinPath(dataDir, "daemon"), "daemon.json"), "utf8"));
    const dir = (info as { sidecarDir?: unknown }).sidecarDir;
    return typeof dir === "string" && dir ? dir : undefined;
  } catch {
    return undefined;
  }
}

/** Keeps cache growth bounded without deleting the tree daemon.json says is live, nor recently written trees. */
async function cleanupMaterializedSidecars(root: string, keep: string, dataDir: string) {
  let names: string[] = [];
  try {
    names = await fs.readdir(root);
  } catch {
    return;
  }
  const now = Date.now();
  const live = await liveDaemonSidecarDir(dataDir);
  const trees: Array<{ name: string; mtimeMs: number }> = [];
  for (const name of names) {
    if (name === keep) continue;
    const dir = joinPath(root, name);
    if (name.startsWith(".ota-")) {
      const stat = await fs.stat(dir).catch(() => undefined);
      if (stat && now - stat.mtimeMs > 3_600_000) await removeFlatDir(dir);
      continue;
    }
    if (!name.startsWith("ota-") || (live && samePath(dir, live))) continue;
    const stat = await fs.stat(dir).catch(() => undefined);
    if (stat) trees.push({ name, mtimeMs: stat.mtimeMs });
  }
  trees.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const [index, tree] of trees.entries()) {
    if (index >= 8 || now - tree.mtimeMs > 30 * 86_400_000) await removeFlatDir(joinPath(root, tree.name));
  }
}

/**
 * Writes one complete sidecar tree beside the app's data, atomically: files go
 * to a unique temporary sibling first and the versioned directory appears in
 * one rename, so no concurrent reader can see half a tree.
 */
export async function materializeSidecarFiles(dataDir: string, key: string, files: SidecarFile[]): Promise<string> {
  const root = joinPath(dataDir, "sidecar");
  const leaf = `ota-${key}`;
  const finalDir = joinPath(root, leaf);
  if (await materializedSidecarValid(finalDir, files)) return finalDir;
  await fs.mkdir(root, { recursive: true });
  const temp = joinPath(root, `.${leaf}-${Date.now().toString(36)}-${Math.random().toString(16).slice(2)}`);
  await fs.mkdir(temp, { recursive: true });
  try {
    for (const file of files) await fs.writeFile(joinPath(temp, file.name), file.bytes);
    await fs.writeFile(joinPath(temp, ".complete"), `${key}\n`);
    try {
      await fs.rename(temp, finalDir);
    } catch (error) {
      if (!(await materializedSidecarValid(finalDir, files))) throw error;
      await removeFlatDir(temp);
    }
  } catch (error) {
    await removeFlatDir(temp);
    throw error;
  }
  await cleanupMaterializedSidecars(root, leaf, dataDir).catch(() => undefined);
  return finalDir;
}

async function assetBytes(url: string): Promise<Uint8Array> {
  if (url.startsWith("file:")) return new Uint8Array(await fs.readFile(fileUrlToLocalPath(url)));
  if (!url.startsWith("asset:")) return new Uint8Array(await fs.readFile(url));
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

/**
 * The stable sidecar tree belonging to the running `.nshpkg`, never the
 * shell's old resources. nsh's package extraction directory is deliberately
 * not the execution directory: the next OTA launch removes non-running
 * package trees while a deferred daemon may still need sibling helpers, so
 * the current package's `asset:/sidecar/*.mjs` bytes are materialized under
 * the app's own data directory.
 */
async function packagedSidecarDir(): Promise<string | undefined> {
  let pkg: ReturnType<typeof runningPackage>;
  try {
    pkg = runningPackage();
  } catch {
    return undefined;
  }
  if (!pkg) return undefined;
  const dataDir = appDataDir();
  if (!dataDir) return undefined;
  const fast = await packagedSidecarFastPath(dataDir, pkg);
  if (fast) return fast;
  const files = await Promise.all(
    SIDECAR_NAMES.map(async (name) => ({ name, bytes: await assetBytes(SIDECAR_ASSETS[name]) })),
  );
  const key = sidecarMaterialKey(pkg.version, pkg.build, files);
  const dir = await materializeSidecarFiles(dataDir, key, files);
  await rememberPackagedSidecar(dataDir, pkg, key);
  return dir;
}

/**
 * Resolves the directory containing `sidecar/*.mjs`:
 * - `.nshpkg` run: the running package's own assets, materialized stably
 * - `nsh dev` / checkout: `<appDir>/sidecar`
 * - `nsh package` `.app`: `<appDir>/assets/sidecar`
 */
async function resolveSidecarDir(): Promise<string | undefined> {
  const g = globalThis as Record<string, unknown>;
  const packaged = await packagedSidecarDir();
  if (packaged) {
    g[SIDECAR_DIR_KEY] = packaged;
    return packaged;
  }
  const dir = appDir();
  if (!dir) return undefined;
  const candidates = [`${dir}/sidecar`, `${dir}/assets/sidecar`];
  for (const candidate of candidates) {
    if (await pathExists(`${candidate}/env-paths.mjs`)) {
      g[SIDECAR_DIR_KEY] = candidate;
      return candidate;
    }
  }
  return `${dir}/sidecar`;
}

async function sidecarDir(): Promise<string | undefined> {
  const g = globalThis as Record<string, unknown>;
  const cached = g[SIDECAR_DIR_KEY] as string | undefined;
  if (cached) return cached;
  const inFlight = g[SIDECAR_DIR_PROMISE_KEY] as Promise<string | undefined> | undefined;
  if (inFlight) return inFlight;
  const resolving = resolveSidecarDir();
  g[SIDECAR_DIR_PROMISE_KEY] = resolving;
  try {
    return await resolving;
  } finally {
    if (g[SIDECAR_DIR_PROMISE_KEY] === resolving) delete g[SIDECAR_DIR_PROMISE_KEY];
  }
}

/**
 * The daemon home this run connects to. A development checkout — the sidecar
 * resolved to the app's own `<appDir>/sidecar`, neither a materialized package
 * tree nor a bundle's `assets/sidecar` — gets a home of its own: its sessions
 * are throwaway, nsh dev shares the app's data directory with the installed
 * app, and a checkout meeting the deployed daemon on one home would
 * probe-and-replace it, interrupting sessions that were never the checkout's
 * to interrupt.
 */
export async function daemonHome(dataDir = appDataDir() ?? os.homedir()): Promise<string> {
  const dir = await sidecarDir();
  const mine = appDir();
  const dev = Boolean(dir && mine && samePath(dir, joinPath(mine, "sidecar")));
  return joinPath(trimSlashes(dataDir), dev ? "daemon-dev" : "daemon");
}


/** The sidecar files whose bytes form the daemon fingerprint, in `daemon-client.mjs`'s exact order. */
export const SIDECAR_FINGERPRINT_FILES = [
  "pipi-daemon.mjs",
  "pi-session-repair.mjs",
  "pipi-capabilities.mjs",
  "pipi-manage.mjs",
  "manage-app.mjs",
  "manage-doc.mjs",
  "manage-runtime.mjs",
  "manage-team.mjs",
  "preview-text.mjs",
  "memory-db.mjs",
  "mobile-beta.mjs",
  "daemon-client.mjs",
  "daemon-link.mjs",
  "macos-session.mjs",
  "message-edits.mjs",
  "message-edits-core.mjs",
  "sync-log.mjs",
  "remote-scope.mjs",
  "remote-protocol.mjs",
  "push-crypto.mjs",
  "cloud-race.mjs",
  "mesh-client.mjs",
  "triggers.mjs",
  "external-agent.mjs",
  "session-heal.mjs",
  "session-heal-core.mjs",
  "session-lineage-core.mjs",
  "codex-app-server.mjs",
  "external-bridge-host.mjs",
  "launch-pi.mjs",
  "pipi-orchestrator-extension.mjs",
  "persona-presets.mjs",
  "pipi-mcp-stdio.mjs",
  "acp-form.mjs",
  "acp-registry.mjs",
  "agent-updates.mjs",
  "agent-usage.mjs",
  "pricing.mjs",
  "env-paths.mjs",
  "credentials.mjs",
  "discover-bots.mjs",
  "editors.mjs",
  "probe-agents-core.mjs",
  "cli-install.mjs",
  "session-index.mjs",
  "list-sessions-core.mjs",
  "worktree-core.mjs",
  "local-path.mjs",
  "worktree-path.mjs",
  "workspace-path.mjs",
  "worktree.mjs",
  "media-cache.mjs",
  "groups.mjs",
  "group-mentions.mjs",
  "channel-registry.mjs",
  "weixin-ilink.mjs",
  "slack-socket.mjs",
  "imessage-local.mjs",
];

let cachedFingerprintDir: string | undefined;
let cachedFingerprintValue: string | undefined;
let cachedFingerprintPromise: Promise<string | undefined> | undefined;

/** The UI-side equivalent of `sidecarFingerprint`: content only, never the materialized directory. */
export async function uiSidecarFingerprint(): Promise<string | undefined> {
  const dir = await sidecarDir();
  if (!dir) return undefined;
  if (cachedFingerprintDir === dir) {
    if (cachedFingerprintValue !== undefined) return cachedFingerprintValue;
    if (cachedFingerprintPromise) return cachedFingerprintPromise;
  }
  const computing = (async () => {
    const contents = await Promise.all(
      SIDECAR_FINGERPRINT_FILES.map((name) => fs.readFile(joinPath(dir, name)).catch(() => undefined)),
    );
    const hash = crypto.createHash("sha256");
    for (let i = 0; i < SIDECAR_FINGERPRINT_FILES.length; i++) {
      hash.update(SIDECAR_FINGERPRINT_FILES[i]);
      hash.update("\0");
      const raw = contents[i];
      if (raw !== undefined) hash.update(new Uint8Array(raw));
      hash.update("\0");
    }
    const digest = hash.digest("hex").slice(0, 16);
    if (cachedFingerprintDir === dir) cachedFingerprintValue = digest;
    return digest;
  })();
  cachedFingerprintDir = dir;
  cachedFingerprintValue = undefined;
  cachedFingerprintPromise = computing;
  try {
    return await computing;
  } finally {
    if (cachedFingerprintPromise === computing) cachedFingerprintPromise = undefined;
  }
}

export interface DaemonInstance {
  pid?: number;
  controlPort?: number;
  mcpPort?: number;
  httpPort?: number;
  token?: string;
  fingerprint?: string;
  loginSessionId?: string;
  sidecarDir?: string;
}

export interface EnsureDaemonResult {
  ok: boolean;
  home?: string;
  pid?: number;
  controlPort?: number;
  mcpPort?: number;
  httpPort?: number;
  fingerprint?: string;
  loginSessionId?: string;
  staleDaemon?: boolean;
  staleLoginSession?: boolean;
  daemonLoginSessionId?: string;
  expectedLoginSessionId?: string;
}

const MACOS_AQUA_SESSION_RE = /^aqua:([1-9]\d*)$/;

/** Parses combined `launchctl managername` + `launchctl print pid/<pid>` output into `aqua:<asid>`. */
export function parseMacosLoginSessionProbe(stdout: string): string | undefined {
  if (!stdout) return undefined;
  const marker = "\n---\n";
  const at = stdout.indexOf(marker);
  const manager = (at >= 0 ? stdout.slice(0, at) : "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  const body = at >= 0 ? stdout.slice(at + marker.length) : stdout;
  const sessionType = manager || /^\s*session\s*=\s*(\S+)\s*$/m.exec(body)?.[1];
  if (sessionType !== "Aqua") return undefined;
  const procinfo = /^\s*audit session id\s*=\s*([1-9]\d*)\s*$/m.exec(body);
  if (procinfo) return `aqua:${procinfo[1]}`;
  const securityBlock = /security context\s*=\s*\{([\s\S]*?)\}/m.exec(body);
  const asid = securityBlock ? /^\s*asid\s*=\s*([1-9]\d*)\s*$/m.exec(securityBlock[1])?.[1] : undefined;
  return asid ? `aqua:${asid}` : undefined;
}

/** True when a macOS Aqua UI should invoke the ensure helper to verify/rebuild a cross-session daemon. */
export function daemonNeedsSessionEnsure(instance: DaemonInstance | undefined, expectedLoginSessionId: string | undefined): boolean {
  if (!expectedLoginSessionId || !MACOS_AQUA_SESSION_RE.test(expectedLoginSessionId)) return false;
  if (!instance) return true;
  if (!instance.loginSessionId) return true;
  return instance.loginSessionId !== expectedLoginSessionId;
}

/** Current macOS Aqua login session ID for this UI process, or `undefined` off macOS / outside Aqua. */
export async function uiMacosLoginSessionId(): Promise<string | undefined> {
  if (!isMac) return undefined;
  try {
    const out = await process.run(
      "sh",
      ["-c", '/bin/launchctl managername; printf "\\n---\\n"; exec /bin/launchctl print "pid/$PPID"'],
      { timeoutMs: 1000 },
    );
    if (out.code !== 0) return undefined;
    return parseMacosLoginSessionProbe(out.stdout);
  } catch {
    return undefined;
  }
}

/** The daemon instance file when it carries a control token and ports. */
export async function readDaemonInstance(home: string): Promise<DaemonInstance | undefined> {
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(joinPath(home, "daemon.json"), "utf8"));
    const data = parsed as DaemonInstance;
    return data?.controlPort && data?.token ? data : undefined;
  } catch {
    return undefined;
  }
}

/** Runs the one-shot daemon ensure helper and returns its structured result; it exits immediately after the daemon is up. */
export async function ensureDaemonOnce(home: string): Promise<EnsureDaemonResult | undefined> {
  const stdout = await runHelper("daemon-client.mjs", ["--ensure", "--home", home]);
  try {
    const parsed: unknown = JSON.parse(stdout.trim());
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as EnsureDaemonResult;
    }
  } catch {}
  return undefined;
}

const isWindows = process.platform === "windows";
const isMac = process.platform === "macos";

/**
 * `node` as the host PATH has it. Bare names only: they are all `nsh.json` grants
 * (`capabilities.process.execute`), and a path it does not grant is refused
 * (`ERR_ACCESS_DENIED`), not missing (`ENOENT`).
 */
export const DIRECT_NODE_COMMANDS: string[] = isWindows ? ["node", "node.exe"] : ["node"];

/**
 * System-wide installs the OS's short PATH leaves out (an app opened from Finder or a
 * dock). Absolute paths are not execute grants (bare names only), so the host
 * shell looks for them (`firstExecutable`) and starts the one it finds
 * (`spawnWithLauncher`).
 */
const SYSTEM_NODE_PATHS: string[] = isMac
  ? ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/opt/local/bin/node"]
  : ["/usr/bin/node", "/usr/local/bin/node", "/snap/bin/node"];

const FIRST_EXECUTABLE_SCRIPT = 'for p in "$@"; do if [ -x "$p" ]; then printf "%s\\n" "$p"; exit 0; fi; done; exit 1';

type NodeLauncher = { kind: "direct"; command: string } | { kind: "shell"; path: string };

/** Bundled runtime outranks any remembered user/system Node launcher. */
export function preferredNodeLauncher({
  bundled,
  cached,
}: {
  bundled?: string;
  cached?: NodeLauncher;
}): NodeLauncher | undefined {
  if (bundled) return { kind: "shell", path: bundled };
  return cached;
}

const SHELL_EXEC_SCRIPT = 'node="$1"; shift; exec "$node" "$@"';

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** UTF-16LE base64, the encoding PowerShell's `-EncodedCommand` expects. */
export function utf16LeBase64(text: string): string {
  const bytes: number[] = [];
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    bytes.push(code & 0xff, (code >> 8) & 0xff);
  }
  let output = "";
  for (let index = 0; index < bytes.length; index += 3) {
    const a = bytes[index];
    const b = index + 1 < bytes.length ? bytes[index + 1] : undefined;
    const c = index + 2 < bytes.length ? bytes[index + 2] : undefined;
    output += BASE64[a >> 2];
    output += BASE64[((a & 3) << 4) | ((b ?? 0) >> 4)];
    output += b === undefined ? "=" : BASE64[((b & 15) << 2) | ((c ?? 0) >> 6)];
    output += c === undefined ? "=" : BASE64[c & 63];
  }
  return output;
}

const powerShellLiteral = (value: string) => `'${value.replace(/'/g, "''")}'`;

/**
 * argv for launching an absolute executable through PowerShell. The whole
 * command is UTF-16LE base64, so spaces, quotes, dollar signs and JSON payloads
 * survive exactly — unlike a nested `cmd /s /c` command line, whose second
 * parse can rewrite them.
 */
export function windowsPowerShellArgv(executable: string, args: string[]): string[] {
  const invocation = [executable, ...args].map(powerShellLiteral).join(" ");
  const script = `& ${invocation}
exit $LASTEXITCODE`;
  return ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", utf16LeBase64(script)];
}

/** Why the sidecar could not start, in words for the person at the screen. */
export class SidecarError extends Error {
  constructor(
    message: string,
    readonly hint: string,
  ) {
    super(message);
    this.name = "SidecarError";
  }
}

type Coded = { code?: string; message?: string; permission?: string };

/**
 * Why an agent process could not be started. nsh refuses two things with
 * `ERR_ACCESS_DENIED`: a working folder outside `capabilities.fs.write` (`permission`
 * `"fs"`) and a command `capabilities.process.execute` does not grant (`"process"`).
 * Only the first is about the folder the person chose.
 */
export function startError(error: unknown, agent: string): SidecarError {
  if (error instanceof SidecarError) return error;
  const { code, permission, message } = error as Coded;
  if (code === "ERR_ACCESS_DENIED" && permission === "fs")
    return new SidecarError(
      tr("This folder is outside what pipi may open", "此文件夹超出 pipi 可打开的范围"),
      tr("pipi can work in folders under your home directory.", "pipi 可以在主目录下的文件夹中工作。"),
    );
  return new SidecarError(tf("{agent} could not start", "{agent} 无法启动", {"agent": agent}), message ?? String(error));
}

function desktopOnlyError(): SidecarError {
  return new SidecarError(
    tr("pipi runs on desktops only", "pipi 仅支持桌面端运行"),
    tr("This platform cannot start local agent processes.", "当前平台无法启动本地智能体进程。"),
  );
}

/** How a Pi older than pipi speaks is upgraded: newer Pi needs a newer Node.js first. */
export const PI_UPGRADE_COMMAND = "npm install -g --ignore-scripts @earendil-works/pi-coding-agent@latest";

/** The daemon refused to launch a Pi this old (`pi_too_old`): what it is, and the command that fixes it on a line of its own to copy. */
export function piTooOldError({ version, minimum }: { version: string; minimum: string }): SidecarError {
  return new SidecarError(
    tf("Pi {version} is too old", "Pi {version} 版本过旧", { version }),
    `${tf(
      "pipi needs Pi {minimum} or newer, which runs on Node.js 22.19 or newer. Update Node.js, then run:",
      "pipi 需要 Pi {minimum} 或更新版本，新版 Pi 需要 Node.js 22.19 或更新版本。请先升级 Node.js，然后运行：",
      { minimum },
    )}\n${PI_UPGRADE_COMMAND}`,
  );
}

function nodeMissingError(): SidecarError {
  return new SidecarError(
    tr("Node.js was not found", "未找到 Node.js"),
    tr(
      "This build's embedded Node runtime is missing, and no Node.js 22.19+ install was found for development fallback.",
      "此版本内置的 Node 运行时缺失，且未找到可用于开发回退的 Node.js 22.19+。",
    ),
  );
}

interface RuntimeMetadata {
  version?: string;
  target?: string;
  file?: string;
  size?: number;
}

interface RuntimeTree {
  dir: string;
  binary: string;
  metadataFile: string;
  metadata: RuntimeMetadata;
}

/** The Node distribution target for this host, using nsh's platform/arch names. */
export function runtimeTargetForPlatform(platform = process.platform, arch = process.arch): string | undefined {
  if (platform === "macos" && arch === "aarch64") return "darwin-arm64";
  if (platform === "macos" && arch === "x86_64") return "darwin-x64";
  if (platform === "windows" && arch === "x86_64") return "win-x64";
  if (platform === "linux" && arch === "x86_64") return "linux-x64";
  return undefined;
}

/** Versioned data-directory leaf for a copied runtime; never overwritten while a daemon may have it open. */
export function runtimeLeafName(metadata: RuntimeMetadata): string {
  const version = `${metadata.version || "unknown"}`.replace(/^v/, "").replace(/[^A-Za-z0-9._-]/g, "-");
  const target = `${metadata.target || "unknown"}`.replace(/[^A-Za-z0-9._-]/g, "-");
  return `node-v${version}-${target}`;
}

async function readRuntimeMetadata(dir: string): Promise<RuntimeMetadata | undefined> {
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(joinPath(dir, "node-runtime.json"), "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as RuntimeMetadata) : undefined;
  } catch {
    return undefined;
  }
}

async function executableFile(file: string, windows = isWindows): Promise<boolean> {
  const stat = await fs.stat(file).catch(() => undefined);
  if (!stat?.isFile()) return false;
  // Windows has no executable mode bit; POSIX keeps the official binary's 0755 mode.
  return windows || (stat.mode & 0o111) !== 0;
}

export async function validRuntimeTree(dir: string, target: string, { windows = isWindows }: { windows?: boolean } = {}): Promise<RuntimeTree | undefined> {
  const metadata = await readRuntimeMetadata(dir);
  if (!metadata || metadata.target !== target) return undefined;
  const file = metadata.file || (windows ? "node.exe" : "node");
  const binary = joinPath(dir, file);
  if (!(await executableFile(binary, windows))) return undefined;
  if (typeof metadata.size === "number" && metadata.size > 0) {
    const stat = await fs.stat(binary).catch(() => undefined);
    if (stat?.size !== metadata.size) return undefined;
  }
  return { dir, binary, metadataFile: joinPath(dir, "node-runtime.json"), metadata };
}

/**
 * Layouts that can hold the private runtime, in precedence order. In a packaged
 * app `dir` is already nsh's resource directory (`<install>/nsh` or
 * `Contents/Resources/nsh`), so the installer runtime is its direct `runtime/`
 * child; development checkouts stage it under `.node-runtime/`.
 */
export function stagedRuntimeCandidates(dir: string, target: string): string[] {
  return [joinPath(dir, "runtime"), joinPath(joinPath(dir, ".node-runtime"), target)];
}

/** The runtime shipped in this full app/development checkout, absent inside `.nshpkg` OTA payloads. */
async function stagedRuntimeTree(target: string): Promise<RuntimeTree | undefined> {
  const dir = appDir();
  if (!dir) return undefined;
  for (const candidate of stagedRuntimeCandidates(dir, target)) {
    const tree = await validRuntimeTree(candidate, target);
    if (tree) return tree;
  }
  return undefined;
}

async function copiedRuntimeTree(dataDir: string, target: string, preferredLeaf?: string): Promise<RuntimeTree | undefined> {
  const root = joinPath(dataDir, "runtime");
  const candidates: string[] = [];
  const addLeaf = (leaf: unknown) => {
    if (typeof leaf !== "string" || !leaf || /[\/\\]/.test(leaf)) return;
    if (!candidates.includes(leaf)) candidates.push(leaf);
  };
  if (preferredLeaf) addLeaf(preferredLeaf);
  try {
    const current: unknown = JSON.parse(await fs.readFile(joinPath(root, "current.json"), "utf8"));
    addLeaf((current as { dir?: unknown }).dir);
  } catch {}
  try {
    const names = await fs.readdir(root);
    names.filter((name) => /^node-v/.test(name)).sort().reverse().forEach(addLeaf);
  } catch {}
  for (const leaf of candidates) {
    const tree = await validRuntimeTree(joinPath(root, leaf), target);
    if (tree) return tree;
  }
  return undefined;
}

function packagedShell(): boolean {
  try {
    const info = shellInfo();
    return Boolean(info.version || typeof info.build === "number");
  } catch {
    return false;
  }
}

/**
 * Whether this packaged installation carries its embedded Node runtime,
 * staged in the full install or already copied into its data directory. A
 * development/web run has no installer runtime to repair and reports true;
 * a Node found on PATH never counts, because only the full archive can put
 * the embedded runtime back.
 */
export async function hasBundledNodeRuntime(): Promise<boolean> {
  const target = runtimeTargetForPlatform();
  if (!target || !packagedShell()) return true;
  if (await stagedRuntimeTree(target)) return true;
  const dataDir = appDataDir();
  return Boolean(dataDir && (await copiedRuntimeTree(dataDir, target)));
}

// Runs in the staged Node itself. QuickJS fs.writeFile is limited to 8MiB, far
// below Node's binary size; a short-lived copy process avoids that limit and,
// because the long-lived daemon uses the data-directory copy, never locks the
// installation's `node.exe` against Windows installers or updaters.
export const COPY_RUNTIME_SCRIPT = "const fs=require('node:fs'),path=require('node:path');const [src,dst,ms,md,cur,leaf]=process.argv.slice(1);const copy=(s,d,mode)=>{if(!s||!fs.existsSync(s))return;const size=fs.statSync(s).size;let need=true;try{need=!fs.statSync(d).isFile()||fs.statSync(d).size!==size}catch{}if(!need)return;const tmp=d+'.tmp-'+process.pid;fs.copyFileSync(s,tmp);if(mode)try{fs.chmodSync(tmp,mode)}catch{}try{fs.renameSync(tmp,d)}catch(e){fs.copyFileSync(tmp,d);fs.rmSync(tmp,{force:true})}};fs.mkdirSync(leaf,{recursive:true});copy(src,dst,493);const mcp=process.platform==='win32'?'pipi-mcp-stdio.exe':'pipi-mcp-stdio';copy(path.join(path.dirname(src),mcp),path.join(leaf,mcp),493);copy(ms,md,0);const text=JSON.stringify({dir:path.basename(leaf)})+'\\n',tmpcur=cur+'.tmp-'+process.pid;fs.writeFileSync(tmpcur,text);try{fs.renameSync(tmpcur,cur)}catch(e){fs.writeFileSync(cur,text);fs.rmSync(tmpcur,{force:true})}";

async function copyRuntimeTree(tree: RuntimeTree, dataDir: string, target: string): Promise<RuntimeTree | undefined> {
  const leaf = runtimeLeafName(tree.metadata);
  const leafDir = joinPath(joinPath(dataDir, "runtime"), leaf);
  const existing = await validRuntimeTree(leafDir, target);
  const mcpName = isWindows ? "pipi-mcp-stdio.exe" : "pipi-mcp-stdio";
  const needsMcp = (await executableFile(joinPath(tree.dir, mcpName), isWindows)) && !(await executableFile(joinPath(leafDir, mcpName), isWindows));
  if (existing && !needsMcp) return existing;
  const file = tree.metadata.file || (isWindows ? "node.exe" : "node");
  const destination = joinPath(leafDir, file);
  const destinationMetadata = joinPath(leafDir, "node-runtime.json");
  const currentFile = joinPath(joinPath(dataDir, "runtime"), "current.json");
  await runWithLauncher({ kind: "shell", path: tree.binary }, [
    "-e",
    COPY_RUNTIME_SCRIPT,
    tree.binary,
    destination,
    tree.metadataFile,
    destinationMetadata,
    currentFile,
    leafDir,
  ], { timeoutMs: 20_000 });
  return validRuntimeTree(leafDir, target);
}

const BUNDLED_NODE_PROMISE_KEY = "__pipiBundledNodePromise";

async function resolveBundledNodePath(): Promise<string | undefined> {
  const target = runtimeTargetForPlatform();
  if (!target) return undefined;
  const dataDir = appDataDir();
  const staged = await stagedRuntimeTree(target);
  if (staged) {
    if (dataDir) {
      try {
        const copied = await copyRuntimeTree(staged, dataDir, target);
        if (copied) return copied.binary;
      } catch {}
    }
    // Copying is what avoids install-time file locks. If the data directory is
    // unavailable, the staged executable is still a better fallback than no Node.
    return staged.binary;
  }
  // `.nshpkg` payloads carry no 30-120MB runtime: they rely on the copy the full
  // installer/bootstrap already made in the app's data directory.
  if (dataDir) return (await copiedRuntimeTree(dataDir, target))?.binary;
  return undefined;
}

/** Bundled Node, copied into the app's data directory. Resolution result is cached process-wide. */
export async function bundledNodePath(): Promise<string | undefined> {
  const g = globalThis as Record<string, unknown>;
  const inFlight = g[BUNDLED_NODE_PROMISE_KEY] as Promise<string | undefined> | undefined;
  if (inFlight) return inFlight;
  const resolving = resolveBundledNodePath();
  g[BUNDLED_NODE_PROMISE_KEY] = resolving;
  try {
    const value = await resolving;
    if (g[BUNDLED_NODE_PROMISE_KEY] === resolving) g[BUNDLED_NODE_PROMISE_KEY] = Promise.resolve(value);
    return value;
  } catch (error) {
    if (g[BUNDLED_NODE_PROMISE_KEY] === resolving) delete g[BUNDLED_NODE_PROMISE_KEY];
    throw error;
  }
}

function parseSemver(tag: string): [number, number, number] | undefined {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(tag.trim());
  if (!m) return undefined;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compareSemverDesc(a: string, b: string): number {
  const va = parseSemver(a);
  const vb = parseSemver(b);
  if (va && vb) {
    if (vb[0] !== va[0]) return vb[0] - va[0];
    if (vb[1] !== va[1]) return vb[1] - va[1];
    return vb[2] - va[2];
  }
  if (va) return -1;
  if (vb) return 1;
  return b.localeCompare(a);
}

async function sortedVersionBins(versionsRoot: string, binSubpath = isWindows ? "node.exe" : "bin/node"): Promise<string[]> {
  try {
    if (!(await fs.exists(versionsRoot))) return [];
    const entries = await fs.readdir(versionsRoot);
    entries.sort(compareSemverDesc);
    const found: string[] = [];
    for (const entry of entries) {
      const candidate = `${versionsRoot}/${entry}/${binSubpath}`;
      if (await fs.exists(candidate)) found.push(candidate);
    }
    return found;
  } catch {
    return [];
  }
}

/** The first of `paths` that is an executable file, asked of the host shell: they are not the app's to read. */
async function firstExecutable(paths: string[]): Promise<string | undefined> {
  try {
    const probe = await process.run("sh", ["-c", FIRST_EXECUTABLE_SCRIPT, "sh", ...paths], { timeoutMs: 4000 });
    const found = probe.stdout.trim();
    return probe.code === 0 && found.startsWith("/") ? found : undefined;
  } catch {
    return undefined;
  }
}

/** Node executables named by the live machine/user registry PATH, rather than the GUI process's login-time snapshot. */
async function windowsRegistryNodePaths(): Promise<string[]> {
  if (!isWindows) return [];
  const script = "$paths=@([Environment]::GetEnvironmentVariable('Path','Machine'),[Environment]::GetEnvironmentVariable('Path','User')); foreach($p in $paths){foreach($d in $p -split ';'){if($d){[Environment]::ExpandEnvironmentVariables($d).TrimEnd('\\')}}}";
  try {
    const out = await process.run("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], { timeoutMs: 4000 });
    if (out.code !== 0) return [];
    const found: string[] = [];
    const seen = new Set<string>();
    for (const line of out.stdout.split(/\r?\n/)) {
      const dir = line.trim().replace(/^"|"$/g, "");
      if (!dir) continue;
      const candidate = `${dir}\\node.exe`;
      const key = candidate.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      try {
        if (await fs.exists(candidate)) found.push(candidate);
      } catch {}
    }
    return found;
  } catch {
    return [];
  }
}

/**
 * Discovers user-space Node.js installations (NVM, Volta, fnm, mise, asdf, Scoop, login
 * shell) when the OS launches pipi with a minimal PATH (Finder/Dock on macOS, the Start
 * menu on Windows).
 */
async function discoverUserNodePath(): Promise<string | undefined> {
  let home = "";
  try {
    home = os.homedir();
  } catch {
    return undefined;
  }
  if (home && isWindows) {
    const localAppData = env("LOCALAPPDATA") || `${home}\\AppData\\Local`;
    const appData = env("APPDATA") || `${home}\\AppData\\Roaming`;
    const nvmSymlink = env("NVM_SYMLINK") || "C:\\nvm4w\\nodejs";
    const miseBins = await sortedVersionBins(`${localAppData}\\mise\\installs\\node`);
    const fnmShells = await sortedVersionBins(`${localAppData}\\fnm_multishells`);
    const nvmBins = await sortedVersionBins(`${appData}\\nvm`);
    const fnmVersionBins = await sortedVersionBins(`${appData}\\fnm\\node-versions`, "installation\\node.exe");
    const candidates = [
      ...fnmShells,
      ...miseBins,
      ...nvmBins,
      ...fnmVersionBins,
      `${nvmSymlink}\\node.exe`,
      `${localAppData}\\Programs\\nodejs\\node.exe`,
      "C:\\Program Files\\nodejs\\node.exe",
      "C:\\Program Files (x86)\\nodejs\\node.exe",
      `${home}\\scoop\\shims\\node.exe`,
      `${home}\\scoop\\apps\\nodejs\\current\\node.exe`,
      `${home}\\.volta\\bin\\node.exe`,
      `${localAppData}\\Volta\\bin\\node.exe`,
      `${home}\\.asdf\\shims\\node.exe`,
      `${appData}\\nvm\\nodejs\\node.exe`,
      `${localAppData}\\nvs\\default\\node.exe`,
      `${appData}\\npm\\node.exe`,
      `${home}\\.local\\bin\\node.exe`,
    ];
    candidates.push(...(await windowsRegistryNodePaths()));
    for (const candidate of candidates) {
      try {
        if (await fs.exists(candidate)) return candidate;
      } catch {}
    }
    try {
      const probe = await process.run("where", ["node"], { timeoutMs: 4000 });
      const resolved = probe.stdout.trim().split(/\r?\n/).map((l) => l.trim()).find((l) => l.endsWith(".exe"));
      if (probe.code === 0 && resolved) return resolved;
    } catch {}
    return undefined;
  }
  const system = await firstExecutable(SYSTEM_NODE_PATHS);
  if (system) return system;
  if (home) {
    const nvmBins = await sortedVersionBins(`${home}/.nvm/versions/node`);
    const miseBins = await sortedVersionBins(`${home}/.local/share/mise/installs/node`);
    const asdfBins = await sortedVersionBins(`${home}/.asdf/installs/nodejs`);
    const candidates = [
      ...nvmBins,
      `${home}/.volta/bin/node`,
      `${home}/.fnm/aliases/default/bin/node`,
      `${home}/.local/share/fnm/aliases/default/bin/node`,
      `${home}/Library/Application Support/fnm/aliases/default/bin/node`,
      ...miseBins,
      `${home}/.local/share/mise/shims/node`,
      ...asdfBins,
      `${home}/.asdf/shims/node`,
      `${home}/.local/bin/node`,
      `${home}/bin/node`,
    ];
    for (const candidate of candidates) {
      try {
        if (await fs.exists(candidate)) return candidate;
      } catch {}
    }
  }
  try {
    const probe = await process.run("sh", ["-lc", "command -v node"], { timeoutMs: 4000 });
    const resolved = probe.stdout.trim().split("\n").pop()?.trim();
    if (probe.code === 0 && resolved && resolved.startsWith("/")) return resolved;
  } catch {}
  return undefined;
}

/** Runs `launch` with each direct `node`, moving on only when that one is not installed. */
export function withNode<T>(launch: (node: string) => T): T {
  for (const node of DIRECT_NODE_COMMANDS) {
    try {
      return launch(node);
    } catch (error) {
      const code = (error as Coded).code;
      if (code === "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM") throw desktopOnlyError();
      if (code !== "ENOENT") throw error;
    }
  }
  throw nodeMissingError();
}

function cachedLauncher(): NodeLauncher | undefined {
  return (globalThis as Record<string, unknown>)[NODE_LAUNCHER_KEY] as NodeLauncher | undefined;
}

function setCachedLauncher(launcher: NodeLauncher | undefined) {
  const g = globalThis as Record<string, unknown>;
  if (launcher) g[NODE_LAUNCHER_KEY] = launcher;
  else delete g[NODE_LAUNCHER_KEY];
}

function spawnWithLauncher(
  launcher: NodeLauncher,
  args: string[],
  options: { cwd?: string; stdin?: "pipe" | "null" },
): ChildProcess {
  if (launcher.kind === "direct") {
    return process.spawn(launcher.command, args, options);
  }
  // Only bare executable names are granted on every platform (absolute paths are
  // platform-specific), so a discovered absolute node path goes through the host
  // shell — `sh -c exec` on POSIX, encoded PowerShell on Windows — the same
  // way it does on macOS today.
  if (isWindows) {
    return process.spawn("powershell", windowsPowerShellArgv(launcher.path, args), options);
  }
  return process.spawn("sh", ["-c", SHELL_EXEC_SCRIPT, "sh", launcher.path, ...args], options);
}

function runWithLauncher(
  launcher: NodeLauncher,
  args: string[],
  options: { cwd?: string; timeoutMs?: number },
): Promise<CommandOutput> {
  if (launcher.kind === "direct") {
    return process.run(launcher.command, args, options);
  }
  if (isWindows) {
    return process.run("powershell", windowsPowerShellArgv(launcher.path, args), options);
  }
  return process.run("sh", ["-c", SHELL_EXEC_SCRIPT, "sh", launcher.path, ...args], options);
}

const LIVE_CHILDREN_KEY = "__pipiLiveChildren";
const HELPER_SEM_KEY = "__pipiHelperSem";
const HELPER_CONCURRENCY = 4;

interface HelperSemaphore {
  active: number;
  queue: Array<() => void>;
}

/** Tracks every live `ChildProcess` across hot-reload module evaluations in the same QuickJS VM. */
function liveChildren(): Set<ChildProcess> {
  const g = globalThis as Record<string, unknown>;
  let set = g[LIVE_CHILDREN_KEY] as Set<ChildProcess> | undefined;
  if (!set) {
    set = new Set<ChildProcess>();
    g[LIVE_CHILDREN_KEY] = set;
  }
  return set;
}

function helperSemaphore(): HelperSemaphore {
  const g = globalThis as Record<string, unknown>;
  let sem = g[HELPER_SEM_KEY] as HelperSemaphore | undefined;
  if (!sem) {
    sem = { active: 0, queue: [] };
    g[HELPER_SEM_KEY] = sem;
  }
  return sem;
}

async function withHelperSlot<T>(fn: () => Promise<T>): Promise<T> {
  const sem = helperSemaphore();
  if (sem.active >= HELPER_CONCURRENCY) {
    await new Promise<void>((resolve) => sem.queue.push(resolve));
  }
  sem.active++;
  try {
    return await fn();
  } finally {
    sem.active--;
    sem.queue.shift()?.();
  }
}

/** Terminates any sidecar child processes still alive in this QuickJS VM (e.g. across `nsh dev` hot reloads). */
export function killAllSidecars() {
  const tracked = liveChildren();
  for (const child of [...tracked]) {
    tracked.delete(child);
    try {
      child.kill();
    } catch {}
  }
}

const isChildLimitError = (error: unknown) => {
  const msg = (error as Coded)?.message ?? String(error);
  return msg.includes("may run at most") && msg.includes("children");
};

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Spawns `node` with `args`, discovering user-installed Node (NVM/Volta/fnm/mise) when needed. */
async function spawnNode(args: string[], options: { cwd?: string; stdin?: "pipe" | "null" }): Promise<ChildProcess> {
  for (let attempt = 0; ; attempt++) {
    try {
      const preferred = preferredNodeLauncher({ bundled: await bundledNodePath(), cached: cachedLauncher() });
      if (preferred) {
        try {
          const child = spawnWithLauncher(preferred, args, options);
          setCachedLauncher(preferred);
          return child;
        } catch (error) {
          if ((error as Coded).code !== "ENOENT") throw error;
          setCachedLauncher(undefined);
        }
      }
      for (const command of DIRECT_NODE_COMMANDS) {
        try {
          const child = process.spawn(command, args, options);
          setCachedLauncher({ kind: "direct", command });
          return child;
        } catch (error) {
          const code = (error as Coded).code;
          if (code === "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM") throw desktopOnlyError();
          if (code !== "ENOENT") throw error;
        }
      }
      const discovered = await discoverUserNodePath();
      if (discovered) {
        const launcher: NodeLauncher = { kind: "shell", path: discovered };
        const child = spawnWithLauncher(launcher, args, options);
        setCachedLauncher(launcher);
        return child;
      }
      throw nodeMissingError();
    } catch (error) {
      if (attempt < 3 && isChildLimitError(error)) {
        await wait(150);
        continue;
      }
      throw error;
    }
  }
}

/** Runs `node` to completion with `args`, using the same direct + user-space Node discovery as `spawnNode`. */
async function runNode(args: string[], options: { cwd?: string; timeoutMs?: number }): Promise<CommandOutput> {
  const preferred = preferredNodeLauncher({ bundled: await bundledNodePath(), cached: cachedLauncher() });
  if (preferred) {
    try {
      const out = await runWithLauncher(preferred, args, options);
      setCachedLauncher(preferred);
      return out;
    } catch (error) {
      if ((error as Coded).code !== "ENOENT") throw error;
      setCachedLauncher(undefined);
    }
  }
  for (const command of DIRECT_NODE_COMMANDS) {
    try {
      const out = await process.run(command, args, options);
      setCachedLauncher({ kind: "direct", command });
      return out;
    } catch (error) {
      const code = (error as Coded).code;
      if (code === "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM") throw desktopOnlyError();
      if (code !== "ENOENT") throw error;
    }
  }
  const discovered = await discoverUserNodePath();
  if (discovered) {
    const launcher: NodeLauncher = { kind: "shell", path: discovered };
    const out = await runWithLauncher(launcher, args, options);
    setCachedLauncher(launcher);
    return out;
  }
  throw nodeMissingError();
}

function childToTransport(child: ChildProcess): Transport {
  const tracked = liveChildren();
  tracked.add(child);
  let exited: Exit | undefined;
  let disposed = false;
  const exitHandlers: Array<(exit: Exit) => void> = [];

  child.on("exit", (result) => {
    tracked.delete(child);
    exited = result as Exit;
    for (const handler of exitHandlers.splice(0)) {
      try {
        handler(exited);
      } catch {}
    }
    queueMicrotask(() => {
      if (disposed) return;
      disposed = true;
      try {
        child.dispose();
      } catch {}
    });
  });

  const stdin = stdinWriter(
    (text) => child.write(text),
    () => disposed || exited !== undefined,
  );

  return {
    write: (text) => {
      if (disposed || exited) throw new Error("Process has exited");
      return stdin.write(text);
    },
    onStdout: (handler) => {
      if (!disposed) child.on("stdout", handler);
    },
    onStderr: (handler) => {
      if (!disposed) child.on("stderr", handler);
    },
    onExit: (handler) => {
      if (exited) queueMicrotask(() => handler(exited!));
      else exitHandlers.push(handler);
    },
    end: () => {
      if (disposed || exited) return;
      // Slices still in flight must reach the child before its stdin closes.
      void stdin.settled().then(() => {
        try {
          child.end();
        } catch {}
      });
    },
    kill: () => {
      tracked.delete(child);
      if (disposed || exited) return;
      try {
        child.kill();
      } catch {}
    },
  };
}

/** nsh caps writeFile at 8 MiB. Let Node copy larger files, or receive the original bytes over its bounded stdin. */
export async function saveLargeImage(target: string, source: string | Uint8Array) {
  if (typeof source === "string") {
    const result = await runNode(["-e", "require('node:fs').copyFileSync(process.argv[1], process.argv[2])", "--", source, target], {});
    if (result.code !== 0) throw new Error(result.stderr);
    return;
  }
  const script = `
    const fs = require("node:fs");
    const bytes = Buffer.from(fs.readFileSync(0, "utf8"), "base64");
    if (bytes.length !== Number(process.argv[2])) process.exit(1);
    fs.writeFileSync(process.argv[1], bytes);
  `;
  const child = childToTransport(await spawnNode(["-e", script, "--", target, String(source.length)], { stdin: "pipe" }));
  const done = new Promise<Exit>((resolve) => child.onExit(resolve));
  let stderr = "";
  child.onStderr((text) => { stderr += text; });
  try {
    // Multiples of three keep intermediate chunks free of base64 padding.
    const chunk = 3 * 1024 * 1024;
    for (let i = 0; i < source.length; i += chunk) {
      await child.write(Buffer.from(source.subarray(i, i + chunk)).toString("base64"));
    }
    child.end();
    const exit = await done;
    if (exit.code !== 0) throw new Error(exit.error || stderr.trim() || String(exit.signal ?? exit.code));
  } catch (error) {
    child.kill();
    throw error;
  }
}

/** Starts Pi or an external coding agent harness in RPC mode in `options.cwd`. */
export async function startAgent(options: StartAgentOptions): Promise<Transport> {
  const dir = await sidecarDir();
  if (!dir) throw desktopOnlyError();
  const { cwd, agentId } = options;
  const driver = options.driver ?? (agentId === "pi" ? "pi" : (agentId as StartAgentOptions["driver"]) ?? "pi");
  if (!(await fs.exists(cwd))) throw new SidecarError(tr("The folder no longer exists", "文件夹已不存在"), cwd);

  if (driver === "pi") {
    const launcher = `${dir}/launch-pi.mjs`;
    const payload = JSON.stringify({
      binaryPath: options.binaryPath,
      runtimeMode: options.runtimeMode ?? "full-access",
      orchestratorUrl: options.orchestratorUrl,
      orchestratorToken: options.orchestratorToken,
      extraArgs: options.extraArgs,
    });
    try {
      const child = await spawnNode([launcher, payload], { cwd, stdin: "pipe" });
      return childToTransport(child);
    } catch (error) {
      throw startError(error, "Pi");
    }
  }

  // External coding agent (`Claude Code`, `Codex`, `OpenCode`, `Cursor`, or custom `ACP`)
  const bridge = `${dir}/external-agent.mjs`;
  const payload = JSON.stringify({
    cwd,
    agentId,
    driver,
    runtimeMode: options.runtimeMode ?? "full-access",
    binaryPath: options.binaryPath,
    extraArgs: options.extraArgs,
    customAgent: options.customAgent,
    orchestratorUrl: options.orchestratorUrl,
    orchestratorToken: options.orchestratorToken,
  });
  try {
    const child = await spawnNode([bridge, payload], { cwd, stdin: "pipe" });
    return childToTransport(child);
  } catch (error) {
    throw startError(error, agentId);
  }
}

/** Starts Pi in RPC mode in `cwd`, the session's working directory. */
export async function startPi(cwd: string): Promise<Transport> {
  return startAgent({ cwd, agentId: "pi", driver: "pi" });
}

/** Spawns a long-lived Node helper (`sidecar/*.mjs`) as a JSONL transport. */
export async function spawnHelperTransport(script: string, args: string[] = []): Promise<Transport> {
  const dir = await sidecarDir();
  if (!dir) throw desktopOnlyError();
  const child = await spawnNode([`${dir}/${script}`, ...args], { stdin: "pipe" });
  return childToTransport(child);
}

/** Runs one of the app's Node helpers (`sidecar/*.mjs`) to its end and returns its stdout. */
export async function runHelper(script: string, args: string[]): Promise<string> {
  const dir = await sidecarDir();
  if (!dir) throw desktopOnlyError();
  const result = await withHelperSlot(() => runNode([`${dir}/${script}`, ...args], { timeoutMs: 20_000 }));
  if (result.code !== 0) throw new Error(result.stderr.trim() || `${script} exited with ${result.code}`);
  return result.stdout;
}
