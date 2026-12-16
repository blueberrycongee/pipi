#!/usr/bin/env node
// Installs the staged Node runtime into the nsh package output and rewrites the
// platform archive. nsh's asset mechanism cannot carry a >64MiB binary through
// QuickJS materialization, so packaging treats the runtime as a real resource:
// `<resources>/nsh/runtime/node[.exe]` beside `bundle.nshc`, then the app copies
// it into its data directory before long-lived daemons use it.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const PACKAGE_TARGETS = {
  "darwin-arm64": { artifactPlatform: "macos-aarch64", archive: "tar.gz", executable: "node" },
  "darwin-x64": { artifactPlatform: "macos-x86_64", archive: "tar.gz", executable: "node" },
  "win-x64": { artifactPlatform: "windows-x86_64", archive: "zip", executable: "node.exe" },
  "linux-x64": { artifactPlatform: "linux-x86_64", archive: "tar.gz", executable: "node" },
};

export function isDarwinTarget(target) {
  return target === "darwin-arm64" || target === "darwin-x64";
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function isNshResourceDir(dir) {
  return fs.existsSync(path.join(dir, "bundle.nshc")) && fs.existsSync(path.join(dir, "app.json"));
}

function scanForNshResourceDir(dir, depth = 0) {
  if (depth > 6 || !fs.existsSync(dir)) return undefined;
  if (path.basename(dir) === "nsh" && isNshResourceDir(dir)) return dir;
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return undefined;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const found = scanForNshResourceDir(path.join(dir, entry.name), depth + 1);
    if (found) return found;
  }
  return undefined;
}

/** Directory that nsh considers the package's resources/nsh directory. */
export function findNshResourceDir(outDir, target) {
  if (isDarwinTarget(target)) {
    const mac = path.join(outDir, "pipi.app", "Contents", "Resources", "nsh");
    if (isNshResourceDir(mac)) return mac;
  }
  const found = scanForNshResourceDir(outDir);
  if (!found) throw new Error(`could not find nsh resources under ${outDir}`);
  return found;
}

/** The app directory that must be archived (`pipi.app` on macOS, the app folder elsewhere). */
export function packageRootForResourceDir(resourceDir, target) {
  if (isDarwinTarget(target)) return path.dirname(path.dirname(path.dirname(resourceDir)));
  return path.dirname(resourceDir);
}

function run(command, args, options = {}) {
  return execFileSync(command, args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, ...options });
}

function rebuildArchive({ target, archive, packageRoot }) {
  const spec = PACKAGE_TARGETS[target];
  fs.rmSync(archive, { force: true });
  const parent = path.dirname(packageRoot);
  const base = path.basename(packageRoot);
  if (spec.archive === "zip") run("tar", ["-acf", archive, "-C", parent, base]);
  else run("tar", ["-czf", archive, "-C", parent, base]);
  return archive;
}

function innoCompilerCandidates() {
  return [
    process.env.PIPI_ISCC,
    process.env.ISCC,
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Programs", "Inno Setup 6", "ISCC.exe"),
    "C:\\Program Files (x86)\\Inno Setup 6\\ISCC.exe",
    "C:\\Program Files\\Inno Setup 6\\ISCC.exe",
    "ISCC.exe",
    "iscc.exe",
    "iscc",
  ].filter(Boolean);
}

/**
 * ISCC argv that forces its output into `outputDir`, never the script's default
 * `Output/` subdirectory. Use the short `/O<path>` form: GitHub's Inno Setup 6
 * accepts it across the versions in the runner images, while older ISCC 6 builds
 * reject the newer `--output-dir=` spelling as an unknown option.
 */
export function innoCompilerArgs(outputDir, script) {
  return [`/O${outputDir}`, script];
}

/**
 * Rebuilds a setup executable nsh compiled before the runtime was injected.
 * Inno Setup otherwise writes `<script-dir>/Output/pipi-setup.exe`, leaving the
 * pre-injection installer in place — exactly the stale artifact release used to
 * publish. Compile into an empty directory and copy only a file proven to be new.
 */
export function rebuildWindowsInstaller({ outDir, appName, log = () => {}, compile = run }) {
  const setup = path.join(outDir, `${appName}-setup.exe`);
  const script = path.join(outDir, `${appName}.iss`);
  if (!fs.existsSync(setup)) return undefined;
  if (!fs.existsSync(script)) throw new Error(`${setup} exists but its Inno Setup script ${script} is missing`);
  const errors = [];
  for (const compiler of innoCompilerCandidates()) {
    if (compiler.includes("\\") && !fs.existsSync(compiler)) continue;
    const outputDir = fs.mkdtempSync(path.join(outDir, ".iscc-output-"));
    try {
      compile(compiler, innoCompilerArgs(outputDir, script), { stdio: ["ignore", "pipe", "inherit"] });
      const built = path.join(outputDir, path.basename(setup));
      if (!fs.existsSync(built)) throw new Error(`ISCC did not write ${built}`);
      fs.copyFileSync(built, setup);
      log(`rebuilt ${setup} with the embedded Node runtime`);
      return setup;
    } catch (error) {
      errors.push(`${compiler}: ${error?.message || error}`);
    } finally {
      fs.rmSync(outputDir, { recursive: true, force: true });
    }
  }
  throw new Error(`${setup} was built before embedding Node, but Inno Setup 6 ISCC.exe could not rebuild it\n${errors.join("\n")}`);
}

function archiveList(archive) {
  return run("tar", ["-tf", archive]).split(/\r?\n/).map((line) => line.replace(/^\.\//, ""));
}

export function archiveRuntimeEntry({ target, packageRoot }) {
  const spec = PACKAGE_TARGETS[target];
  const root = path.basename(packageRoot);
  return isDarwinTarget(target)
    ? `${root}/Contents/Resources/nsh/runtime/${spec.executable}`
    : `${root}/nsh/runtime/${spec.executable}`;
}

export function verifyArchiveContainsRuntime({ archive, target, packageRoot }) {
  const wanted = archiveRuntimeEntry({ target, packageRoot });
  const entries = archiveList(archive);
  if (!entries.includes(wanted)) throw new Error(`${archive} does not contain ${wanted}`);
  return wanted;
}

/**
 * Copies the staged runtime into package resources and rebuilds/verifies the
 * archive. Returns `{ skipped: true }` in non-required mode when the runtime was
 * never fetched, which keeps source-tree development packaging usable.
 */
export function installNodeRuntime({
  target,
  root = ROOT,
  outDir = path.join(ROOT, ".nsh", "out"),
  runtimeDir = path.join(ROOT, ".node-runtime", target),
  required = false,
  log = () => {},
} = {}) {
  const spec = PACKAGE_TARGETS[target];
  if (!spec) throw new Error(`unsupported package target: ${target || "(missing)"}`);
  const source = path.join(runtimeDir, spec.executable);
  const metadataFile = path.join(runtimeDir, "node-runtime.json");
  if (!fs.existsSync(source) || !fs.existsSync(metadataFile)) {
    if (!required) return { skipped: true, reason: `missing staged runtime in ${runtimeDir}` };
    throw new Error(`missing staged runtime in ${runtimeDir}; run node scripts/fetch-node-runtime.mjs --target ${target}`);
  }

  const resourceDir = findNshResourceDir(outDir, target);
  const runtimeOut = path.join(resourceDir, "runtime");
  fs.mkdirSync(runtimeOut, { recursive: true });
  const destination = path.join(runtimeOut, spec.executable);
  fs.copyFileSync(source, destination);
  fs.copyFileSync(metadataFile, path.join(runtimeOut, "node-runtime.json"));
  if (target !== "win-x64") fs.chmodSync(destination, 0o755);
  const stat = fs.statSync(destination);
  if (!stat.isFile() || stat.size === 0) throw new Error(`installed runtime is invalid: ${destination}`);

  const pkg = readJson(path.join(root, "package.json"));
  const packageRoot = packageRootForResourceDir(resourceDir, target);
  const canonicalArchive = path.join(outDir, `${pkg.name}-${pkg.version}-${spec.artifactPlatform}.${spec.archive}`);
  const simpleArchive = path.join(outDir, `${pkg.name}.${spec.archive}`);
  const archives = [rebuildArchive({ target, archive: canonicalArchive, packageRoot })];
  // nsh also writes a portable `<Name>.zip`/`.tar.gz` on some desktop targets.
  // If it exists, rebuild that too; leaving the pre-injection copy in place would
  // publish a second, silently runtime-less artifact.
  if (fs.existsSync(simpleArchive)) archives.push(rebuildArchive({ target, archive: simpleArchive, packageRoot }));
  const entries = archives.map((archive) => verifyArchiveContainsRuntime({ archive, target, packageRoot }));
  const installer = target === "win-x64" ? rebuildWindowsInstaller({ outDir, appName: pkg.name, log }) : undefined;
  log(`embedded Node runtime: ${destination}`);
  for (const [index, archive] of archives.entries()) log(`rebuilt ${archive}; verified ${entries[index]}`);
  return { skipped: false, resourceDir, destination, archive: canonicalArchive, archives, entry: entries[0], installer };
}

function sha256File(filePath) {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

/**
 * Recomputes `size` and `sha256` for the bundled Node binary inside `runtimeDir`
 * and atomically updates `node-runtime.json`, preserving all other metadata fields.
 * Must run after `codesign` mutates `runtime/node` and before sealing `pipi.app`.
 */
export function syncRuntimeMetadata(runtimeDir) {
  const metadataFile = path.join(runtimeDir, "node-runtime.json");
  if (!fs.existsSync(metadataFile)) throw new Error(`missing runtime metadata: ${metadataFile}`);
  const metadata = readJson(metadataFile);
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    throw new Error(`invalid runtime metadata: ${metadataFile}`);
  }
  const file = metadata.file || "node";
  const binary = path.join(runtimeDir, file);
  const stat = fs.existsSync(binary) ? fs.statSync(binary) : undefined;
  if (!stat?.isFile() || stat.size === 0) throw new Error(`runtime binary is missing or empty: ${binary}`);
  const updated = {
    ...metadata,
    size: stat.size,
    sha256: sha256File(binary),
  };
  const tmp = `${metadataFile}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(updated, null, 2)}\n`);
  fs.renameSync(tmp, metadataFile);
  return { metadataFile, binary, metadata: updated };
}

/**
 * Verifies that `runtimeDir/node-runtime.json` matches the on-disk runtime binary's
 * exact byte size and SHA-256 digest.
 */
export function verifyRuntimeMetadata(runtimeDir) {
  const metadataFile = path.join(runtimeDir, "node-runtime.json");
  if (!fs.existsSync(metadataFile)) throw new Error(`missing runtime metadata: ${metadataFile}`);
  const metadata = readJson(metadataFile);
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    throw new Error(`invalid runtime metadata: ${metadataFile}`);
  }
  const file = metadata.file || "node";
  const binary = path.join(runtimeDir, file);
  const stat = fs.existsSync(binary) ? fs.statSync(binary) : undefined;
  if (!stat?.isFile() || stat.size === 0) throw new Error(`runtime binary is missing or empty: ${binary}`);
  if (metadata.size !== stat.size) {
    throw new Error(`runtime metadata size mismatch for ${binary}: metadata=${metadata.size}, disk=${stat.size}`);
  }
  const actualSha = sha256File(binary);
  if (typeof metadata.sha256 !== "string" || metadata.sha256.toLowerCase() !== actualSha) {
    throw new Error(`runtime metadata sha256 mismatch for ${binary}: metadata=${metadata.sha256}, disk=${actualSha}`);
  }
  return { metadataFile, binary, size: stat.size, sha256: actualSha, metadata };
}

function parseArgs(argv) {
  const args = { required: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--target") args.target = argv[++i];
    else if (argv[i] === "--out") args.outDir = path.resolve(argv[++i]);
    else if (argv[i] === "--runtime") args.runtimeDir = path.resolve(argv[++i]);
    else if (argv[i] === "--sync-metadata") args.syncMetadataDir = path.resolve(argv[++i]);
    else if (argv[i] === "--required") args.required = true;
    else if (argv[i] === "--help" || argv[i] === "-h") args.help = true;
    else throw new Error(`unknown argument: ${argv[i]}`);
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log("usage: node scripts/install-node-runtime.mjs --target darwin-arm64|darwin-x64|win-x64|linux-x64 [--out .nsh/out] [--runtime .node-runtime/<target>] [--required] | --sync-metadata <runtime-dir>");
    return;
  }
  if (args.syncMetadataDir) {
    syncRuntimeMetadata(args.syncMetadataDir);
    const verified = verifyRuntimeMetadata(args.syncMetadataDir);
    console.log(`synced and verified runtime metadata: ${verified.metadataFile} (${verified.size} bytes, sha256 ${verified.sha256})`);
    return;
  }
  if (!args.target) throw new Error("pass --target darwin-arm64, darwin-x64, win-x64 or linux-x64");
  const result = installNodeRuntime({ ...args, log: (line) => console.log(line) });
  if (result.skipped) console.log(result.reason);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    console.error(error?.message || error);
    process.exitCode = 1;
  }
}
