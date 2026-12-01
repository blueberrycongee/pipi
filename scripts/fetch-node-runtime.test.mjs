import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  NODE_LTS_VERSION,
  defaultRuntimeTarget,
  normalizeVersion,
  parseShasums,
  planRuntimeDownload,
  sha256Hex,
  verifySha256,
} from "./fetch-node-runtime.mjs";
import { archiveRuntimeEntry, innoCompilerArgs, installNodeRuntime, packageRootForResourceDir, rebuildWindowsInstaller } from "./install-node-runtime.mjs";

test("Node 22 LTS runtime version is pinned and normalized", () => {
  assert.equal(NODE_LTS_VERSION, "22.23.5");
  assert.equal(normalizeVersion("v22.23.5"), "22.23.5");
  assert.equal(normalizeVersion(" 22.23.5 "), "22.23.5");
});

test("runtime target plans map each supported OS/architecture to the official artifact and member", () => {
  assert.deepEqual(planRuntimeDownload({ target: "darwin-arm64" }), {
    version: "22.23.5",
    target: "darwin-arm64",
    archive: "node-v22.23.5-darwin-arm64.tar.xz",
    archiveKind: "tar",
    url: "https://nodejs.org/dist/v22.23.5/node-v22.23.5-darwin-arm64.tar.xz",
    shasumsUrl: "https://nodejs.org/dist/v22.23.5/SHASUMS256.txt",
    member: "node-v22.23.5-darwin-arm64/bin/node",
    file: "node",
  });
  assert.equal(planRuntimeDownload({ target: "win-x64" }).member, "node-v22.23.5-win-x64/node.exe");
  assert.equal(planRuntimeDownload({ target: "win-x64" }).archiveKind, "zip");
  assert.equal(planRuntimeDownload({ target: "linux-x64" }).member, "node-v22.23.5-linux-x64/bin/node");
  assert.throws(() => planRuntimeDownload({ target: "linux-arm64" }), /unsupported Node runtime target/);
});

test("host runtime target mapping covers the three packaged platforms", () => {
  assert.equal(defaultRuntimeTarget("darwin", "arm64"), "darwin-arm64");
  assert.equal(defaultRuntimeTarget("win32", "x64"), "win-x64");
  assert.equal(defaultRuntimeTarget("linux", "x64"), "linux-x64");
  assert.equal(defaultRuntimeTarget("linux", "arm64"), undefined);
});

test("official SHASUMS256 lines parse and archive bytes must match exactly", () => {
  const text = `${"a".repeat(64)}  node-v22.23.5-win-x64.zip\n${"b".repeat(64)} *node-v22.23.5-linux-x64.tar.xz\n`;
  const sums = parseShasums(text);
  assert.equal(sums.get("node-v22.23.5-win-x64.zip"), "a".repeat(64));
  assert.equal(sums.get("node-v22.23.5-linux-x64.tar.xz"), "b".repeat(64));
  const bytes = Buffer.from("node bytes");
  const hash = sha256Hex(bytes);
  assert.equal(verifySha256(bytes, hash, "fixture"), hash);
  assert.throws(() => verifySha256(bytes, "0".repeat(64), "fixture"), /fixture SHA256 mismatch/);
});

test("package resource/archive layout names the embedded runtime without changing nsh artifact names", () => {
  assert.equal(packageRootForResourceDir("/out/pipi.app/Contents/Resources/nsh", "darwin-arm64"), "/out/pipi.app");
  assert.equal(packageRootForResourceDir("C:/out/pipi/nsh", "win-x64"), "C:/out/pipi");
  assert.equal(
    archiveRuntimeEntry({ target: "darwin-arm64", packageRoot: "/out/pipi.app" }),
    "pipi.app/Contents/Resources/nsh/runtime/node",
  );
  assert.equal(archiveRuntimeEntry({ target: "win-x64", packageRoot: "C:/out/pipi" }), "pipi/nsh/runtime/node.exe");
  assert.equal(archiveRuntimeEntry({ target: "linux-x64", packageRoot: "/out/pipi" }), "pipi/nsh/runtime/node");
});


test("Windows installer rebuild forces ISCC output into an empty directory and replaces the stale setup", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-inno-rebuild-test-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const setup = path.join(tmp, "pipi-setup.exe");
  const script = path.join(tmp, "pipi.iss");
  fs.writeFileSync(setup, "stale pre-injection installer");
  fs.writeFileSync(script, "[Setup]\nAppName=pipi\n");

  const calls = [];
  const rebuilt = rebuildWindowsInstaller({
    outDir: tmp,
    appName: "pipi",
    compile(compiler, args) {
      calls.push([compiler, args]);
      const outputDir = args[0].slice("--output-dir=".length);
      assert.notEqual(path.basename(outputDir), "Output");
      assert.ok(outputDir.startsWith(tmp), "forced output stays in the package output directory");
      assert.equal(args[1], script);
      fs.writeFileSync(path.join(outputDir, "pipi-setup.exe"), "installer rebuilt after embedding node.exe");
    },
  });

  assert.equal(rebuilt, setup);
  assert.equal(fs.readFileSync(setup, "utf8"), "installer rebuilt after embedding node.exe");
  assert.equal(calls.length, 1);
  assert.match(calls[0][1][0], /^--output-dir=/);
  assert.deepEqual(innoCompilerArgs("/out/dir", "/out/dir/pipi.iss"), ["--output-dir=/out/dir", "/out/dir/pipi.iss"]);
});

test("installNodeRuntime embeds the staged binary and rebuilds/verifies simple and update archives", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-runtime-install-test-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const outDir = path.join(tmp, "out");
  const appRoot = path.join(outDir, "pipi");
  const resources = path.join(appRoot, "nsh");
  fs.mkdirSync(resources, { recursive: true });
  fs.writeFileSync(path.join(resources, "bundle.nshc"), "bytecode");
  fs.writeFileSync(path.join(resources, "app.json"), "{}");
  fs.writeFileSync(path.join(appRoot, "pipi.exe"), "host");
  fs.writeFileSync(path.join(outDir, "pipi.zip"), "stale archive placeholder");

  const runtimeDir = path.join(tmp, "staged");
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.writeFileSync(path.join(runtimeDir, "node.exe"), "fake node binary");
  fs.writeFileSync(path.join(runtimeDir, "node-runtime.json"), JSON.stringify({
    version: "22.23.5",
    target: "win-x64",
    file: "node.exe",
    size: Buffer.byteLength("fake node binary"),
  }));

  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const result = installNodeRuntime({ target: "win-x64", root, outDir, runtimeDir, required: true });
  assert.equal(result.skipped, false);
  assert.equal(fs.readFileSync(path.join(resources, "runtime", "node.exe"), "utf8"), "fake node binary");
  for (const archive of result.archives) {
    const listing = execFileSync("tar", ["-tf", archive], { encoding: "utf8" });
    assert.match(listing, /pipi\/nsh\/runtime\/node\.exe/);
    assert.match(listing, /pipi\/nsh\/runtime\/node-runtime\.json/);
  }
  assert.deepEqual(result.archives.map((archive) => path.basename(archive)).sort(), ["pipi.zip", `pipi-${JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version}-windows-x86_64.zip`].sort());
});
