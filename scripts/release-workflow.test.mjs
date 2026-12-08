import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const workflow = fs.readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");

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
