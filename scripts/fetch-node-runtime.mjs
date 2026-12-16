#!/usr/bin/env node
// Downloads the one official Node.js 22 LTS executable pipi embeds, verifies it
// against nodejs.org's SHASUMS256.txt, extracts only `node`/`node.exe`, and
// writes metadata the app and package post-processor use. Downloaded output is
// build input only (`.node-runtime/`, gitignored), never source.
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const NODE_LTS_VERSION = "22.23.5";

export const RUNTIME_TARGETS = {
  "darwin-arm64": {
    nodePlatform: "darwin",
    archiveSuffix: "darwin-arm64.tar.xz",
    archiveKind: "tar",
    member: "bin/node",
    file: "node",
  },
  "darwin-x64": {
    nodePlatform: "darwin",
    archiveSuffix: "darwin-x64.tar.xz",
    archiveKind: "tar",
    member: "bin/node",
    file: "node",
  },
  "win-x64": {
    nodePlatform: "win",
    archiveSuffix: "win-x64.zip",
    archiveKind: "zip",
    member: "node.exe",
    file: "node.exe",
  },
  "linux-x64": {
    nodePlatform: "linux",
    archiveSuffix: "linux-x64.tar.xz",
    archiveKind: "tar",
    member: "bin/node",
    file: "node",
  },
};

export function normalizeVersion(version = NODE_LTS_VERSION) {
  return `${version}`.trim().replace(/^v/, "");
}

export function defaultRuntimeTarget(platform = process.platform, arch = process.arch) {
  if (platform === "darwin" && arch === "arm64") return "darwin-arm64";
  if (platform === "darwin" && arch === "x64") return "darwin-x64";
  if (platform === "win32" && arch === "x64") return "win-x64";
  if (platform === "linux" && arch === "x64") return "linux-x64";
  return undefined;
}

export function planRuntimeDownload({ target, version = NODE_LTS_VERSION } = {}) {
  const spec = RUNTIME_TARGETS[target];
  if (!spec) throw new Error(`unsupported Node runtime target: ${target || "(missing)"}`);
  const v = normalizeVersion(version);
  const directory = `node-v${v}-${spec.archiveSuffix.replace(/\.(?:tar\.xz|zip)$/, "")}`;
  const archive = `node-v${v}-${spec.archiveSuffix}`;
  return {
    version: v,
    target,
    archive,
    archiveKind: spec.archiveKind,
    url: `https://nodejs.org/dist/v${v}/${archive}`,
    shasumsUrl: `https://nodejs.org/dist/v${v}/SHASUMS256.txt`,
    member: `${directory}/${spec.member}`,
    file: spec.file,
  };
}

/** Parses nodejs.org SHASUMS256.txt into `<archive> -> lowercase sha256`. */
export function parseShasums(text) {
  const out = new Map();
  for (const line of `${text ?? ""}`.split(/\r?\n/)) {
    const match = /^([0-9a-f]{64})\s+\*?(\S+)\s*$/i.exec(line.trim());
    if (match) out.set(match[2], match[1].toLowerCase());
  }
  return out;
}

export function sha256Hex(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

export function verifySha256(data, expected, label = "download") {
  const actual = sha256Hex(data);
  if (actual !== `${expected ?? ""}`.toLowerCase()) {
    throw new Error(`${label} SHA256 mismatch: expected ${expected}, got ${actual}`);
  }
  return actual;
}

async function fetchBytes(url, fetchImpl = fetch) {
  const response = await fetchImpl(url);
  if (!response?.ok) throw new Error(`download failed (${response?.status || "no response"}): ${url}`);
  return Buffer.from(await response.arrayBuffer());
}

function extractMemberWithTar(archive, member, tempDir) {
  execFileSync("tar", ["-xf", archive, "-C", tempDir, member], { stdio: ["ignore", "ignore", "pipe"] });
}

function extractMemberWithPowerShell(archive, tempDir) {
  const script = `Expand-Archive -LiteralPath ${JSON.stringify(archive)} -DestinationPath ${JSON.stringify(tempDir)} -Force`;
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], {
    stdio: ["ignore", "ignore", "pipe"],
  });
}

/** Extracts one archive member and copies it byte-for-byte to `destination`. */
export function extractMember({ archive, member, kind, destination }) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-node-runtime-"));
  try {
    try {
      extractMemberWithTar(archive, member, tempDir);
    } catch (tarError) {
      if (kind !== "zip" || process.platform !== "win32") throw tarError;
      extractMemberWithPowerShell(archive, tempDir);
    }
    const source = path.join(tempDir, ...member.split("/"));
    if (!fs.statSync(source).isFile()) throw new Error(`archive member is not a file: ${member}`);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(source, destination);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

async function readJson(file) {
  try {
    return JSON.parse(await fsp.readFile(file, "utf8"));
  } catch {
    return undefined;
  }
}

/**
 * Fetches and stages one runtime. Returns paths and metadata. An existing staged
 * binary is reused only when its metadata names the same version, target and
 * officially published archive SHA256; the small SHASUMS file is still fetched
 * every time, so cache reuse is verified rather than trusting a hardcoded hash.
 */
export async function fetchNodeRuntime({
  target = defaultRuntimeTarget(),
  version = NODE_LTS_VERSION,
  root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
  outDir,
  fetchImpl = fetch,
  log = () => {},
} = {}) {
  const plan = planRuntimeDownload({ target, version });
  const runtimeDir = outDir || path.join(root, ".node-runtime", plan.target);
  const binary = path.join(runtimeDir, plan.file);
  const metadataFile = path.join(runtimeDir, "node-runtime.json");
  const shasums = parseShasums(await fetchBytes(plan.shasumsUrl, fetchImpl));
  const archiveSha256 = shasums.get(plan.archive);
  if (!archiveSha256) throw new Error(`${plan.archive} is missing from ${plan.shasumsUrl}`);

  const prior = await readJson(metadataFile);
  if (
    prior?.version === plan.version &&
    prior?.target === plan.target &&
    prior?.archiveSha256 === archiveSha256 &&
    fs.existsSync(binary) &&
    (!prior.size || fs.statSync(binary).size === prior.size) &&
    (!prior.sha256 || sha256Hex(await fsp.readFile(binary)) === prior.sha256)
  ) {
    log(`Node ${plan.version} ${plan.target} already staged and verified (${archiveSha256})`);
    return { ...plan, binary, metadataFile, metadata: prior, cached: true, archiveSha256 };
  }

  log(`Downloading ${plan.url}`);
  const archiveData = await fetchBytes(plan.url, fetchImpl);
  verifySha256(archiveData, archiveSha256, plan.archive);

  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "pipi-node-download-"));
  try {
    const archiveFile = path.join(tempDir, plan.archive);
    await fsp.writeFile(archiveFile, archiveData);
    extractMember({ archive: archiveFile, member: plan.member, kind: plan.archiveKind, destination: binary });
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true });
  }

  const binaryData = await fsp.readFile(binary);
  if (plan.target !== "win-x64") await fsp.chmod(binary, 0o755);
  const stat = await fsp.stat(binary);
  const metadata = {
    version: plan.version,
    target: plan.target,
    file: plan.file,
    archive: plan.archive,
    archiveSha256,
    sha256: sha256Hex(binaryData),
    size: stat.size,
    source: plan.url,
  };
  await fsp.mkdir(runtimeDir, { recursive: true });
  await fsp.writeFile(metadataFile, `${JSON.stringify(metadata, null, 2)}\n`);
  log(`Staged ${binary} (${stat.size} bytes, binary sha256 ${metadata.sha256})`);
  return { ...plan, binary, metadataFile, metadata, cached: false, archiveSha256 };
}

function parseArgs(argv) {
  const args = { target: undefined, version: NODE_LTS_VERSION };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--target") args.target = argv[++i];
    else if (argv[i] === "--version") args.version = argv[++i];
    else if (argv[i] === "--help" || argv[i] === "-h") args.help = true;
    else throw new Error(`unknown argument: ${argv[i]}`);
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log("usage: node scripts/fetch-node-runtime.mjs --target darwin-arm64|darwin-x64|win-x64|linux-x64 [--version 22.23.5]");
    return;
  }
  const target = args.target || defaultRuntimeTarget();
  if (!target) throw new Error("pass --target darwin-arm64, darwin-x64, win-x64 or linux-x64");
  const result = await fetchNodeRuntime({ target, version: args.version, log: (line) => console.log(line) });
  console.log(`${result.cached ? "reused" : "fetched"} ${result.binary}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error?.message || error);
    process.exitCode = 1;
  });
}
