import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  assertBundleMachOArch,
  assertExpectedMachOArchs,
  hasHardenedRuntimeFlag,
  isMachOFile,
  normalizeMacosArch,
  parseLipoArchs,
  parseReleaseArgs,
  resolveMacosReleaseSpec,
} from "./release-macos.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const packageMacScript = path.join(here, "package-mac.sh");

test("normalizeMacosArch accepts arm64/aarch64 and x64/x86_64 and rejects invalid values", () => {
  assert.equal(normalizeMacosArch(), "arm64");
  assert.equal(normalizeMacosArch(""), "arm64");
  assert.equal(normalizeMacosArch("arm64"), "arm64");
  assert.equal(normalizeMacosArch("aarch64"), "arm64");
  assert.equal(normalizeMacosArch("ARM64"), "arm64");
  assert.equal(normalizeMacosArch("x64"), "x64");
  assert.equal(normalizeMacosArch("x86_64"), "x64");
  assert.equal(normalizeMacosArch("X86_64"), "x64");
  assert.throws(() => normalizeMacosArch("universal"), /Unsupported macOS architecture/);
  assert.throws(() => normalizeMacosArch("ppc64"), /Unsupported macOS architecture/);
});

test("resolveMacosReleaseSpec produces distinct, non-colliding artifact and receipt specs per arch", () => {
  const arm = resolveMacosReleaseSpec("arm64", "0.3.17");
  assert.deepEqual(arm, {
    arch: "arm64",
    nodeTarget: "darwin-arm64",
    nshArch: "arm64",
    mcpArch: "arm64",
    machOArch: "arm64",
    dmgName: "pipi-0.3.17-mac-arm64.dmg",
    updateArchiveName: "pipi-0.3.17-macos-aarch64.tar.gz",
    verificationFile: "verification-mac-arm64.json",
  });

  const intel = resolveMacosReleaseSpec("x86_64", "0.3.17");
  assert.deepEqual(intel, {
    arch: "x64",
    nodeTarget: "darwin-x64",
    nshArch: "x86_64",
    mcpArch: "x86_64",
    machOArch: "x86_64",
    dmgName: "pipi-0.3.17-mac-x64.dmg",
    updateArchiveName: "pipi-0.3.17-macos-x86_64.tar.gz",
    verificationFile: "verification-mac-x64.json",
  });

  assert.notEqual(arm.verificationFile, intel.verificationFile);
  assert.notEqual(arm.dmgName, intel.dmgName);
  assert.notEqual(arm.updateArchiveName, intel.updateArchiveName);
});

test("parseReleaseArgs supports --arch, --arch=, PIPI_MACOS_ARCH, default arm64, and rejects unknown flags", () => {
  assert.deepEqual(parseReleaseArgs([], {}), { arch: "arm64", help: false });
  assert.deepEqual(parseReleaseArgs([], { PIPI_MACOS_ARCH: "x86_64" }), { arch: "x64", help: false });
  assert.deepEqual(parseReleaseArgs(["--arch", "x64"], { PIPI_MACOS_ARCH: "arm64" }), { arch: "x64", help: false });
  assert.deepEqual(parseReleaseArgs(["--arch=x86_64"], {}), { arch: "x64", help: false });
  assert.deepEqual(parseReleaseArgs(["--help"], {}), { arch: "arm64", help: true });
  assert.throws(() => parseReleaseArgs(["--arch"], {}), /Missing value for --arch/);
  assert.throws(() => parseReleaseArgs(["--bogus"], {}), /Unknown argument/);
});

test("parseLipoArchs and assertExpectedMachOArchs enforce strict single-arch purity", () => {
  assert.deepEqual(parseLipoArchs("x86_64\n"), ["x86_64"]);
  assert.deepEqual(parseLipoArchs("x86_64 arm64\n"), ["x86_64", "arm64"]);
  assert.deepEqual(assertExpectedMachOArchs("Contents/MacOS/pipi", ["x86_64"], "x86_64"), ["x86_64"]);
  assert.throws(() => assertExpectedMachOArchs("Contents/MacOS/pipi", [], "x86_64"), /No Mach-O architecture/);
  assert.throws(() => assertExpectedMachOArchs("Contents/MacOS/pipi", ["arm64"], "x86_64"), /expected only x86_64, got arm64/);
  assert.throws(
    () => assertExpectedMachOArchs("Contents/MacOS/pipi", ["x86_64", "arm64"], "x86_64"),
    /expected only x86_64, got x86_64, arm64/,
  );
});

test("isMachOFile detects thin and fat Mach-O headers while ignoring plain files and Java class files", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-macho-magic-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const thin64 = path.join(dir, "thin64");
  const thinBuf = Buffer.alloc(8);
  thinBuf.writeUInt32BE(0xcffaedfe, 0); // MH_CIGAM_64 (little-endian 64-bit Mach-O)
  fs.writeFileSync(thin64, thinBuf);
  assert.equal(isMachOFile(thin64), true);

  const fat = path.join(dir, "fat");
  const fatBuf = Buffer.alloc(8);
  fatBuf.writeUInt32BE(0xcafebabe, 0);
  fatBuf.writeUInt32BE(1, 4); // nfat_arch = 1
  fs.writeFileSync(fat, fatBuf);
  assert.equal(isMachOFile(fat), true);

  const javaClass = path.join(dir, "Hello.class");
  const classBuf = Buffer.alloc(8);
  classBuf.writeUInt32BE(0xcafebabe, 0);
  classBuf.writeUInt16BE(0, 4); // minor version
  classBuf.writeUInt16BE(61, 6); // major version 61 (Java 17) -> u32 = 61 > 32
  fs.writeFileSync(javaClass, classBuf);
  assert.equal(isMachOFile(javaClass), false);

  const text = path.join(dir, "readme.txt");
  fs.writeFileSync(text, "not a mach-o binary");
  assert.equal(isMachOFile(text), false);
});

test("assertBundleMachOArch checks required binaries and extra bundle Mach-O files", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-bundle-arch-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const appDir = path.join(dir, "pipi.app");
  const exe = path.join(appDir, "Contents", "MacOS", "pipi");
  const nodeBin = path.join(appDir, "Contents", "Resources", "nsh", "runtime", "node");
  const mcpBin = path.join(appDir, "Contents", "Resources", "nsh", "runtime", "pipi-mcp-stdio");
  const dylib = path.join(appDir, "Contents", "Frameworks", "libextra.dylib");
  const infoPlist = path.join(appDir, "Contents", "Info.plist");

  const machOHeader = Buffer.alloc(8);
  machOHeader.writeUInt32BE(0xcffaedfe, 0);

  for (const bin of [exe, nodeBin, mcpBin, dylib]) {
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(bin, machOHeader);
  }
  fs.writeFileSync(infoPlist, "<plist/>");

  const verified = assertBundleMachOArch({
    appDir,
    executableName: "pipi",
    expectedArch: "x86_64",
    readArchs: () => ["x86_64"],
  });
  assert.deepEqual(verified, [
    "Contents/Frameworks/libextra.dylib",
    "Contents/MacOS/pipi",
    "Contents/Resources/nsh/runtime/node",
    "Contents/Resources/nsh/runtime/pipi-mcp-stdio",
  ]);

  assert.throws(
    () =>
      assertBundleMachOArch({
        appDir,
        executableName: "pipi",
        expectedArch: "x86_64",
        readArchs: (filePath) => (filePath.endsWith("libextra.dylib") ? ["arm64"] : ["x86_64"]),
      }),
    /libextra\.dylib.*expected only x86_64, got arm64/,
  );

  fs.rmSync(mcpBin);
  assert.throws(
    () =>
      assertBundleMachOArch({
        appDir,
        executableName: "pipi",
        expectedArch: "x86_64",
        readArchs: () => ["x86_64"],
      }),
    /Required Mach-O binary is missing.*pipi-mcp-stdio/,
  );
});

test("package-mac.sh CLI supports --help and rejects unsupported --arch", () => {
  const help = execFileSync("sh", [packageMacScript, "--help"], { encoding: "utf8" });
  assert.match(help, /--arch arm64\|x64\|x86_64/);
  assert.throws(
    () => execFileSync("sh", [packageMacScript, "--arch", "sparc"], { stdio: ["ignore", "pipe", "pipe"] }),
    /unsupported architecture/,
  );
});

test("hasHardenedRuntimeFlag requires the codesign flags runtime bit and ignores /runtime/ paths", () => {
  const pathOnlyNoFlag = [
    "Executable=/Users/ci/pipi.app/Contents/Resources/nsh/runtime/node",
    "Identifier=node",
    "Format=Mach-O thin (x86_64)",
    "CodeDirectory v=20400 size=1234 flags=0x0(none) hashes=12+3 location=embedded",
  ].join("\n");
  assert.equal(hasHardenedRuntimeFlag(pathOnlyNoFlag), false);

  const adhocInRuntimeDir = [
    "Executable=/Users/ci/pipi.app/Contents/Resources/nsh/runtime/pipi-mcp-stdio",
    "CodeDirectory v=20400 size=512 flags=0x2(adhoc) hashes=10+2 location=embedded",
  ].join("\n");
  assert.equal(hasHardenedRuntimeFlag(adhocInRuntimeDir), false);

  assert.equal(hasHardenedRuntimeFlag("CodeDirectory v=20500 size=1234 flags=0x10000(runtime) hashes=12+3"), true);
  assert.equal(hasHardenedRuntimeFlag("CodeDirectory v=20500 size=1234 flags=0x10200(kill,runtime) hashes=12+3"), true);
  assert.equal(hasHardenedRuntimeFlag("CodeDirectory v=20500 size=1234 flags=0x10000(runtime,library-validation)"), true);
  assert.equal(hasHardenedRuntimeFlag(""), false);
});
