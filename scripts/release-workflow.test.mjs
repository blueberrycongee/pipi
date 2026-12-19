import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const workflow = fs.readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
const prCheck = fs.readFileSync(new URL("../.github/workflows/pr-check.yml", import.meta.url), "utf8");

test("release workflow marks semver prerelease tags as non-latest GitHub prereleases", () => {
  assert.match(workflow, /release_flags=\(\)/);
  assert.match(workflow, /case "\$RELEASE_TAG" in\s*v\*-\*\) release_flags=\(--prerelease --latest=false\) ;;\s*esac/);
  assert.match(workflow, /gh release create "\$RELEASE_TAG"[\s\S]*"\$\{release_flags\[@\]\}" dist\/\*/);
});

test("stable release tags do not receive hardcoded prerelease or latest flags", () => {
  const createBlock = workflow.match(/gh release create[\s\S]*?dist\/\*/)?.[0] ?? "";
  assert.ok(createBlock);
  assert.doesNotMatch(createBlock, /gh release create[^\n]*--prerelease/);
  assert.doesNotMatch(createBlock, /gh release create[^\n]*--latest/);
});

test("macos job builds both arm64 and x64 on macos-15 with non-colliding artifacts and receipts", () => {
  assert.match(workflow, /runs-on:\s*macos-15/);
  assert.match(workflow, /fail-fast:\s*false/);
  assert.match(workflow, /arch:\s*arm64[\s\S]*artifact:\s*pipi-mac-arm64[\s\S]*dmg_glob:\s*release\/pipi-\*-mac-arm64\.dmg[\s\S]*update_glob:\s*release\/pipi-\*-macos-aarch64\.tar\.gz[\s\S]*verification_file:\s*release\/verification-mac-arm64\.json/);
  assert.match(workflow, /arch:\s*x64[\s\S]*artifact:\s*pipi-mac-x64[\s\S]*dmg_glob:\s*release\/pipi-\*-mac-x64\.dmg[\s\S]*update_glob:\s*release\/pipi-\*-macos-x86_64\.tar\.gz[\s\S]*verification_file:\s*release\/verification-mac-x64\.json/);
  assert.match(workflow, /rustup target add x86_64-apple-darwin/);
  assert.match(workflow, /node scripts\/release-macos\.mjs --arch \$\{\{ matrix\.arch \}\}/);
  assert.doesNotMatch(workflow, /release\/verification\.json/);
});

test("release job validates both macOS verification receipts and includes both macOS arches in update-manifest", () => {
  assert.match(workflow, /needs:\s*\[invariants,\s*macos,\s*windows,\s*linux\]/);
  assert.match(workflow, /dist\/verification-mac-arm64\.json/);
  assert.match(workflow, /dist\/verification-mac-x64\.json/);
  assert.match(workflow, /pipi-\$\{v\}-mac-arm64\.dmg/);
  assert.match(workflow, /pipi-\$\{v\}-mac-x64\.dmg/);
  assert.match(workflow, /receipt\.commit !== process\.env\.GITHUB_SHA/);
  assert.match(workflow, /receipt\.artifact\?\.file !== item\.dmg/);
  assert.match(workflow, /actualDmgSha !== receipt\.artifact\?\.sha256/);
  assert.match(workflow, /receipt\.updateArchive\?\.file !== item\.update/);
  assert.match(workflow, /actualUpdateSha !== receipt\.updateArchive\?\.sha256/);
  const manifestBlock = workflow.match(/nsh update-manifest[\s\S]*?-o dist/)?.[0] ?? "";
  assert.ok(manifestBlock);
  assert.match(manifestBlock, /dist\/pipi-\$v-macos-aarch64\.tar\.gz/);
  assert.match(manifestBlock, /dist\/pipi-\$v-macos-x86_64\.tar\.gz/);
  assert.match(manifestBlock, /dist\/pipi-\$v-windows-x86_64\.zip/);
  assert.match(manifestBlock, /dist\/pipi-\$v-linux-x86_64\.tar\.gz/);
});

test("invariants job runs release and runtime unit suites", () => {
  const invBlock = workflow.match(/invariants:[\s\S]*?\n\s*macos:/)?.[0] ?? "";
  assert.ok(invBlock);
  assert.match(invBlock, /scripts\/release-workflow\.test\.mjs/);
  assert.match(invBlock, /scripts\/fetch-node-runtime\.test\.mjs/);
  assert.match(invBlock, /scripts\/release-notes\.test\.mjs/);
  assert.match(invBlock, /scripts\/macos-arch-release\.test\.mjs/);
});

test("PR and release workflows pin NSH to the version of nsh-extra in nsh.lock", () => {
  const lock = JSON.parse(fs.readFileSync(new URL("../nsh.lock", import.meta.url), "utf8"));
  const version = lock.packages.find((pkg) => pkg.name === "nsh-extra")?.version;
  const releasePins = [...workflow.matchAll(/NSH_VERSION:\s*(\S+)/g)].map((m) => m[1]);
  const prPins = [...prCheck.matchAll(/NSH_VERSION:\s*(\S+)/g)].map((m) => m[1]);
  assert.equal(version, "0.10.1");
  assert.equal(releasePins.length, 5);
  assert.equal(prPins.length, 1);
  assert.deepEqual([...new Set([...releasePins, ...prPins])], [`v${version}`]);
});
