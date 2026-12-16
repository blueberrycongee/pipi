// pipi macOS release: package with nsh, re-sign with the pinned Developer ID,
// notarize, staple, and verify Gatekeeper before anything is published.
// Never falls back to ad hoc signing; a missing credential or a failed check
// stops before any artifact leaves the machine.
//
// Required environment:
//   PIPI_RELEASE_SIGN_ID   certificate SHA-1 fingerprint (pinned, never a name)
//   PIPI_RELEASE_TEAM_ID   Apple developer team identifier
//   APPLE_API_KEY          path to the App Store Connect API .p8
//   APPLE_API_KEY_ID       that key's ID
//   APPLE_API_ISSUER       team issuer ID
// Optional environment:
//   PIPI_MACOS_ARCH        target architecture: arm64 (default) or x64 / x86_64
//   APPLE_NOTARY_PROFILE   optional `notarytool store-credentials` profile,
//                          replacing the three APPLE_API_* variables
//   PIPI_RELEASE_KEYCHAIN  optional keychain path holding the identity
//   RELEASE_TAG            optional v<version> tag; must match nsh.json
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { fetchNodeRuntime } from "./fetch-node-runtime.mjs";
import {
  installNodeRuntime,
  syncRuntimeMetadata,
  verifyArchiveContainsRuntime,
  verifyRuntimeMetadata,
} from "./install-node-runtime.mjs";
import { buildMcpStdio } from "./build-mcp-stdio.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(readFileSync(join(root, "nsh.json"), "utf8"));
const version = manifest.version;
const app = join(root, ".nsh/out", `${manifest.name}.app`);
const releaseDir = join(root, "release");

export const MACOS_ARCH_SPECS = Object.freeze({
  arm64: Object.freeze({
    arch: "arm64",
    nodeTarget: "darwin-arm64",
    nshArch: "arm64",
    mcpArch: "arm64",
    machOArch: "arm64",
    dmgSuffix: "mac-arm64.dmg",
    updatePlatform: "macos-aarch64",
    verificationFile: "verification-mac-arm64.json",
  }),
  x64: Object.freeze({
    arch: "x64",
    nodeTarget: "darwin-x64",
    nshArch: "x86_64",
    mcpArch: "x86_64",
    machOArch: "x86_64",
    dmgSuffix: "mac-x64.dmg",
    updatePlatform: "macos-x86_64",
    verificationFile: "verification-mac-x64.json",
  }),
});

export function normalizeMacosArch(raw = "arm64") {
  const value = `${raw ?? "arm64"}`.trim().toLowerCase();
  if (!value || value === "arm64" || value === "aarch64") return "arm64";
  if (value === "x64" || value === "x86_64") return "x64";
  throw new Error(`Unsupported macOS architecture: ${raw} (expected arm64, x64, or x86_64)`);
}

export function resolveMacosReleaseSpec(rawArch = "arm64", appVersion = version) {
  const arch = normalizeMacosArch(rawArch);
  const spec = MACOS_ARCH_SPECS[arch];
  return {
    arch: spec.arch,
    nodeTarget: spec.nodeTarget,
    nshArch: spec.nshArch,
    mcpArch: spec.mcpArch,
    machOArch: spec.machOArch,
    dmgName: `pipi-${appVersion}-${spec.dmgSuffix}`,
    updateArchiveName: `pipi-${appVersion}-${spec.updatePlatform}.tar.gz`,
    verificationFile: spec.verificationFile,
  };
}

export function parseReleaseArgs(argv, envObj = process.env) {
  const args = { arch: undefined, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--arch") {
      if (i + 1 >= argv.length) throw new Error("Missing value for --arch (expected arm64, x64, or x86_64)");
      args.arch = argv[++i];
    } else if (arg.startsWith("--arch=")) {
      args.arch = arg.slice("--arch=".length);
    } else if (arg === "--help" || arg === "-h") {
      args.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  const arch = normalizeMacosArch(args.arch ?? envObj.PIPI_MACOS_ARCH ?? "arm64");
  return { arch, help: args.help };
}

export function parseLipoArchs(output) {
  return `${output ?? ""}`.trim().split(/\s+/).filter(Boolean);
}

export function assertExpectedMachOArchs(file, archs, expectedArch) {
  const list = Array.isArray(archs) ? archs.filter(Boolean) : [];
  if (list.length === 0) {
    throw new Error(`No Mach-O architecture reported for ${file} (expected ${expectedArch})`);
  }
  if (!list.includes(expectedArch) || list.some((arch) => arch !== expectedArch)) {
    throw new Error(`Mach-O architecture mismatch for ${file}: expected only ${expectedArch}, got ${list.join(", ")}`);
  }
  return list;
}

const THIN_MACHO_MAGICS = new Set([0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe]);
const FAT_MACHO_MAGICS = new Set([0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca]);

export function isMachOFile(filePath) {
  let fd;
  try {
    fd = openSync(filePath, "r");
    const header = Buffer.alloc(8);
    const bytesRead = readSync(fd, header, 0, 8, 0);
    if (bytesRead < 4) return false;
    const magic = header.readUInt32BE(0);
    if (THIN_MACHO_MAGICS.has(magic)) return true;
    if (FAT_MACHO_MAGICS.has(magic)) {
      if (bytesRead < 8) return false;
      // Disambiguate Java class files (also 0xcafebabe, with major version >= 45 in bytes 6..7)
      // from fat Mach-O headers (nfat_arch is a small positive integer).
      const count = magic === 0xcafebabe || magic === 0xcafebabf ? header.readUInt32BE(4) : header.readUInt32LE(4);
      return count >= 1 && count <= 32;
    }
    return false;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

function defaultReadLipoArchs(filePath) {
  return parseLipoArchs(run("lipo", ["-archs", filePath]));
}

function collectRegularFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) collectRegularFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

export function assertBundleMachOArch({
  appDir,
  executableName = manifest.name,
  expectedArch,
  readArchs = defaultReadLipoArchs,
  checkIsMachO = isMachOFile,
}) {
  if (!existsSync(appDir)) throw new Error(`App bundle does not exist: ${appDir}`);
  const requiredFiles = [
    join(appDir, "Contents", "MacOS", executableName),
    join(appDir, "Contents", "Resources", "nsh", "runtime", "node"),
    join(appDir, "Contents", "Resources", "nsh", "runtime", "pipi-mcp-stdio"),
  ];
  const checked = new Set();
  const verified = [];

  const verifyOne = (filePath) => {
    const abs = resolve(filePath);
    if (checked.has(abs)) return;
    checked.add(abs);
    const rel = relative(appDir, abs) || basename(abs);
    const archs = readArchs(abs);
    assertExpectedMachOArchs(rel, archs, expectedArch);
    verified.push(rel);
  };

  for (const reqFile of requiredFiles) {
    if (!existsSync(reqFile)) throw new Error(`Required Mach-O binary is missing from bundle: ${relative(appDir, reqFile)}`);
    verifyOne(reqFile);
  }

  for (const filePath of collectRegularFiles(appDir)) {
    if (!checkIsMachO(filePath)) continue;
    verifyOne(filePath);
  }

  return verified.sort();
}

const env = process.env;
function credentials() {
  const id = env.PIPI_RELEASE_SIGN_ID?.trim().toUpperCase();
  if (!id || !/^[A-F0-9]{40}$/.test(id)) {
    throw new Error("Set PIPI_RELEASE_SIGN_ID to the certificate SHA-1 fingerprint, not a name");
  }
  if (!/^[A-Z0-9]{10}$/.test(env.PIPI_RELEASE_TEAM_ID || "")) {
    throw new Error("Missing or invalid PIPI_RELEASE_TEAM_ID");
  }
  if (env.APPLE_NOTARY_PROFILE?.trim()) return id;
  for (const name of ["APPLE_API_KEY", "APPLE_API_KEY_ID", "APPLE_API_ISSUER"]) {
    if (!env[name]?.trim()) throw new Error(`Missing release credential: ${name} (or set APPLE_NOTARY_PROFILE)`);
  }
  if (!existsSync(env.APPLE_API_KEY)) {
    throw new Error(`APPLE_API_KEY does not name a readable file: ${env.APPLE_API_KEY}`);
  }
  return id;
}

const run = (cmd, args, options = {}) =>
  execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], ...options });

export function hasHardenedRuntimeFlag(codesignInfo) {
  return /flags=0x[0-9a-f]+\([^)]*\bruntime\b[^)]*\)/i.test(`${codesignInfo ?? ""}`);
}

// codesign -dv prints on stderr; spctl does too on some versions.
const probe = (cmd, args, { requireZero = false } = {}) => {
  const out = spawnSync(cmd, args, { encoding: "utf8" });
  const text = `${out.stdout || ""}\n${out.stderr || ""}`;
  if (requireZero && (out.error || out.status !== 0)) {
    const detail = out.error?.message || text.trim() || `exit ${out.status}`;
    throw new Error(`${cmd} ${args.join(" ")} failed (status ${out.status ?? "error"}): ${detail}`);
  }
  return text;
};

function checkIdentity(id) {
  const args = ["find-identity", "-v", "-p", "codesigning"];
  if (env.PIPI_RELEASE_KEYCHAIN) args.push(env.PIPI_RELEASE_KEYCHAIN);
  const found = run("security", args).split("\n").some((line) =>
    line.toUpperCase().includes(id) && line.includes("Developer ID Application:"));
  if (!found) throw new Error("The pinned Developer ID Application identity is not in the keychain");
}

function keychainArgs() {
  return env.PIPI_RELEASE_KEYCHAIN ? ["--keychain", env.PIPI_RELEASE_KEYCHAIN] : [];
}

function signBundledRuntime(id) {
  const runtimeDir = join(app, "Contents/Resources/nsh/runtime");
  const node = join(runtimeDir, "node");
  if (!existsSync(node)) throw new Error("bundled Node runtime is missing from pipi.app");
  const entitlements = join(root, "scripts/node-runtime.entitlements");
  run("codesign", ["--force", "--sign", id, "--options", "runtime", "--timestamp", "--entitlements", entitlements, ...keychainArgs(), node]);
  run("codesign", ["--verify", "--strict", "--verbose=2", node]);
  const info = probe("codesign", ["-dv", "--verbose=2", node], { requireZero: true });
  if (!info.includes(`TeamIdentifier=${env.PIPI_RELEASE_TEAM_ID}`)) {
    throw new Error("Signed Node runtime carries the wrong team identifier");
  }
  if (!hasHardenedRuntimeFlag(info)) {
    throw new Error("Signed Node runtime does not have the hardened runtime flag");
  }
  const ent = probe("codesign", ["-d", "--entitlements", "-", node], { requireZero: true });
  if (/get-task-allow/.test(ent)) throw new Error("Node runtime must not carry get-task-allow: Apple notarization rejects it");
  for (const key of [
    "com.apple.security.cs.allow-jit",
    "com.apple.security.cs.allow-unsigned-executable-memory",
    "com.apple.security.cs.disable-library-validation",
  ]) {
    if (!ent.includes(key)) throw new Error(`Signed Node runtime is missing entitlement ${key}`);
  }

  // Re-signing rewrites runtime/node's Mach-O signature payload (changing its byte
  // size and SHA-256). Sync node-runtime.json before sealing pipi.app so runtime
  // validation in pi/sidecar.ts accepts the signed binary on first launch.
  syncRuntimeMetadata(runtimeDir);
  verifyRuntimeMetadata(runtimeDir);

  const mcpStdio = join(runtimeDir, "pipi-mcp-stdio");
  if (!existsSync(mcpStdio)) throw new Error("bundled pipi-mcp-stdio proxy is missing from pipi.app");
  run("codesign", ["--force", "--sign", id, "--options", "runtime", "--timestamp", ...keychainArgs(), mcpStdio]);
  run("codesign", ["--verify", "--strict", "--verbose=2", mcpStdio]);
  const mcpInfo = probe("codesign", ["-dv", "--verbose=2", mcpStdio], { requireZero: true });
  if (!mcpInfo.includes(`TeamIdentifier=${env.PIPI_RELEASE_TEAM_ID}`)) {
    throw new Error("Signed pipi-mcp-stdio carries the wrong team identifier");
  }
  if (!hasHardenedRuntimeFlag(mcpInfo)) {
    throw new Error("Signed pipi-mcp-stdio does not have the hardened runtime flag");
  }
  const mcpEnt = probe("codesign", ["-d", "--entitlements", "-", mcpStdio], { requireZero: true });
  if (/get-task-allow/.test(mcpEnt)) throw new Error("pipi-mcp-stdio must not carry get-task-allow: Apple notarization rejects it");
}

function signApp(id) {
  // Inside-out, never a final --deep re-sign: --deep would replace Node's
  // signature and strip its JIT entitlements. The bundle's own signature is last.
  signBundledRuntime(id);
  const args = ["--force", "--sign", id, "--options", "runtime", "--timestamp", ...keychainArgs(), app];
  run("codesign", args);
  run("codesign", ["--verify", "--deep", "--strict", "--verbose=2", app]);
  const info = probe("codesign", ["-dv", "--verbose=2", app], { requireZero: true });
  if (!info.includes(`TeamIdentifier=${env.PIPI_RELEASE_TEAM_ID}`)) {
    throw new Error("Signed app carries the wrong team identifier");
  }
  if (!hasHardenedRuntimeFlag(info)) {
    throw new Error("Signed app does not have the hardened runtime flag");
  }
}

function signDmg(id, dmg) {
  const args = ["--force", "--sign", id, "--timestamp"];
  if (env.PIPI_RELEASE_KEYCHAIN) args.push("--keychain", env.PIPI_RELEASE_KEYCHAIN);
  args.push(dmg);
  run("codesign", args);
}

// The DMG, not the .app inside it, is the outermost container users download,
// so it is what Apple notarizes and what ships.
function makeDmg(destination) {
  rmSync(destination, { force: true });
  run(join(root, "scripts/make-dmg.sh"), [app, destination], { stdio: "inherit" });
  if (!existsSync(destination)) throw new Error(`make-dmg.sh did not produce ${destination}`);
}

function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

const transient = (error) =>
  error.code === "ETIMEDOUT" ||
  /NSURLErrorDomain|ECONNRESET|ENETUNREACH|EAI_AGAIN|timed out|network|offline|connection|\b50[234]\b|\b429\b/i
    .test(`${error.message}\n${error.stderr || ""}\n${error.stdout || ""}`);

const notaryAuth = () =>
  env.APPLE_NOTARY_PROFILE?.trim()
    ? ["--keychain-profile", env.APPLE_NOTARY_PROFILE.trim(), "--output-format", "json"]
    : ["--key", env.APPLE_API_KEY, "--key-id", env.APPLE_API_KEY_ID,
       "--issuer", env.APPLE_API_ISSUER, "--output-format", "json"];

// Apple accepts the upload before the receipt exists; an interrupted submit is
// ambiguous, so the receipt records what was sent before any wait begins and a
// rerun resumes that submission instead of uploading again.
async function notarize(archive, receiptFile) {
  mkdirSync(dirname(receiptFile), { recursive: true });
  const hash = sha256(archive);
  const save = (receipt) => {
    writeFileSync(`${receiptFile}.tmp`, JSON.stringify(receipt, null, 2) + "\n");
    renameSync(`${receiptFile}.tmp`, receiptFile);
  };
  let receipt;
  if (existsSync(receiptFile)) {
    receipt = JSON.parse(readFileSync(receiptFile, "utf8"));
    if (receipt.sha256 !== hash) throw new Error("Notarization receipt hash does not match the archive");
    if (receipt.status === "UploadUnknown") {
      throw new Error("Notarization upload outcome is unknown; check Apple history before resubmitting");
    }
    if (receipt.status === "Accepted") return receipt;
  } else {
    receipt = { sha256: hash, archive: basename(archive), status: "UploadUnknown" };
    save(receipt);
    let submission;
    try {
      submission = JSON.parse(run("xcrun", ["notarytool", "submit", archive, "--no-wait", ...notaryAuth()], {
        stdio: ["ignore", "pipe", "pipe"], timeout: 10 * 60_000,
      }));
    } catch (error) {
      const detail = `${error.stderr || ""}${error.stdout || ""}${error.message || error}`.trim().slice(0, 2000);
      throw new Error(`Notarization upload failed or its outcome is unknown; inspect Apple history before retrying${detail ? `\n${detail}` : ""}`);
    }
    receipt = { id: submission.id, sha256: hash, archive: basename(archive), status: "Submitted" };
    save(receipt);
  }
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(receipt.id)) {
    throw new Error("Missing or invalid notarization submission ID");
  }
  console.log(`Notarization submission ${receipt.id}`);
  let networkErrors = 0;
  const deadline = Date.now() + 30 * 60_000;
  while (Date.now() < deadline) {
    let result;
    try {
      result = JSON.parse(run("xcrun", ["notarytool", "info", receipt.id, ...notaryAuth()], {
        stdio: ["ignore", "pipe", "pipe"], timeout: 60_000,
      }));
      networkErrors = 0;
    } catch (error) {
      if (!transient(error)) throw new Error(`Notarization query failed for ${receipt.id}`);
      if (++networkErrors >= 5) throw new Error(`Notarization network retry limit reached for ${receipt.id}`);
      console.warn(`Notarization query interrupted; retry ${networkErrors}/5`);
      await sleep(30_000);
      continue;
    }
    if (result.id !== receipt.id) throw new Error("Notarization response submission ID mismatch");
    receipt.status = result.status;
    save(receipt);
    console.log(`Notarization ${receipt.id}: ${result.status}`);
    if (result.status === "Accepted") return receipt;
    if (result.status !== "In Progress") {
      throw new Error(`Notarization ${receipt.id}: ${result.status}; inspect its Apple submission log`);
    }
    await sleep(30_000);
  }
  throw new Error(`Notarization waiting limit reached for ${receipt.id}`);
}

// Stapling and validation query CloudKit; transient failures retry against the
// same artifact, never resubmitting it.
async function stapler(action, target) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      run("xcrun", ["stapler", action, target], { stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
      return;
    } catch (error) {
      if (!transient(error) || attempt === 3) throw error;
      console.warn(`stapler ${action} interrupted; retry ${attempt}/2 for ${target}`);
      await sleep(30_000);
    }
  }
}

async function main() {
  const cli = parseReleaseArgs(process.argv.slice(2), env);
  if (cli.help) {
    console.log("usage: node scripts/release-macos.mjs [--arch arm64|x64|x86_64]");
    return;
  }
  const spec = resolveMacosReleaseSpec(cli.arch, version);
  const appReceiptPath = join(releaseDir, "notarization", spec.arch, "app-submission.json");
  const dmgReceiptPath = join(releaseDir, "notarization", spec.arch, "submission.json");
  const archiveName = spec.dmgName;

  const identity = credentials();
  checkIdentity(identity);
  const tag = env.RELEASE_TAG?.trim();
  if (tag && tag !== `v${version}`) {
    throw new Error(`Release tag ${tag} does not match nsh.json version v${version}`);
  }

  console.log(`Fetching embedded Node 22 LTS runtime (${spec.nodeTarget})`);
  await fetchNodeRuntime({ target: spec.nodeTarget, log: (line) => console.log(line) });
  console.log(`Packaging pipi ${version} (nsh package --target macos --arch ${spec.nshArch})`);
  run("nsh", ["package", "--target", "macos", "--arch", spec.nshArch, root], { stdio: "inherit" });
  if (!existsSync(app)) throw new Error(`nsh package did not produce ${app}`);
  installNodeRuntime({ target: spec.nodeTarget, required: true, log: (line) => console.log(line) });
  buildMcpStdio({
    out: join(app, "Contents/Resources/nsh/runtime/pipi-mcp-stdio"),
    arch: spec.mcpArch,
    log: (line) => console.log(line),
  });
  run(join(root, "scripts/stamp-macos-sdk.sh"), [app], { stdio: "inherit" });

  console.log(`Verifying bundle Mach-O architecture (${spec.machOArch})`);
  const verifiedMachOFiles = assertBundleMachOArch({
    appDir: app,
    executableName: manifest.name,
    expectedArch: spec.machOArch,
  });
  console.log(`Verified ${verifiedMachOFiles.length} Mach-O binary/binaries strictly match ${spec.machOArch}: ${verifiedMachOFiles.join(", ")}`);

  console.log("Signing with the pinned Developer ID (hardened runtime, timestamp)");
  signApp(identity);

  mkdirSync(releaseDir, { recursive: true });
  console.log("Notarizing and stapling pipi.app before building the disk image");
  const appArchive = join(releaseDir, `app-submission-${spec.arch}.zip`);
  rmSync(appArchive, { force: true });
  run("ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", app, appArchive]);
  const appReceipt = await notarize(appArchive, appReceiptPath);
  rmSync(appArchive, { force: true });
  await stapler("staple", app);
  await stapler("validate", app);

  // The updater's download is the nsh-named archive of the signed, stapled app —
  // `nsh package` wrote one before signing, so it is rebuilt here from the final
  // bundle.
  console.log("Writing the signed update archive");
  const updateArchive = join(releaseDir, spec.updateArchiveName);
  run("tar", ["-czf", updateArchive, "-C", dirname(app), basename(app)]);
  console.log(`Verified signed update archive contains ${verifyArchiveContainsRuntime({ archive: updateArchive, target: spec.nodeTarget, packageRoot: app })}`);

  console.log(`Building ${archiveName}`);
  const uploadArchive = join(releaseDir, `submission-${spec.arch}.dmg`);
  makeDmg(uploadArchive);
  console.log("Signing, notarizing, and stapling the disk image");
  signDmg(identity, uploadArchive);
  const receipt = await notarize(uploadArchive, dmgReceiptPath);
  await stapler("staple", uploadArchive);
  await stapler("validate", uploadArchive);

  console.log(`Writing ${archiveName}`);
  const artifact = join(releaseDir, archiveName);
  renameSync(uploadArchive, artifact);

  console.log("Gatekeeper assessment");
  const spctl = probe("spctl", ["-a", "-vv", "-t", "execute", app]);
  if (!/accepted/.test(spctl) || !/source=Notarized Developer ID/.test(spctl)) {
    throw new Error(`Gatekeeper rejected the app:\n${spctl}`);
  }
  console.log(spctl.trimEnd());
  const spctlDmg = probe("spctl", ["-a", "-vv", "-t", "install", artifact]);
  if (!/accepted/.test(spctlDmg) || !/source=Notarized Developer ID/.test(spctlDmg)) {
    throw new Error(`Gatekeeper rejected the disk image:\n${spctlDmg}`);
  }
  console.log(spctlDmg.trimEnd());

  const commit = run("git", ["rev-parse", "HEAD"], { cwd: root }).trim();
  writeFileSync(join(releaseDir, spec.verificationFile), JSON.stringify({
    name: manifest.name,
    version,
    arch: spec.arch,
    machOArch: spec.machOArch,
    commit,
    bundleId: manifest.id,
    identity,
    teamId: env.PIPI_RELEASE_TEAM_ID,
    notarization: { app: appReceipt.id, dmg: receipt.id },
    dmg: archiveName,
    updateArchive: { file: spec.updateArchiveName, sha256: sha256(updateArchive) },
    artifact: { file: archiveName, sha256: sha256(artifact) },
    machOFiles: verifiedMachOFiles,
    checks: [
      `Mach-O arch check (${spec.machOArch})`,
      "codesign --verify --deep --strict (app)",
      "stapler validate (app inside dmg, dmg)",
      "spctl -a -vv -t execute (app)",
      "spctl -a -vv -t install (dmg)",
    ],
  }, null, 2) + "\n");
  console.log(`Release verified: release/${archiveName} (receipt: release/${spec.verificationFile})`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error?.message || error);
    process.exitCode = 1;
  });
}
