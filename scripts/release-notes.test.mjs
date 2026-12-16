import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { tempDir } from "../tests/node-temp.mjs";
import {
  PLATFORM_INSTALL_NOTES,
  buildReleaseDocuments,
  extractChangelogSection,
  filterCommitSubjects,
  generateReleaseNotes,
  stripLeadingVersionTitle,
  stripPlatformBoilerplate,
} from "./release-notes.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const scriptPath = path.join(here, "release-notes.mjs");

function gitIn(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Pipi Release Bot",
      GIT_AUTHOR_EMAIL: "release@pipi.test",
      GIT_COMMITTER_NAME: "Pipi Release Bot",
      GIT_COMMITTER_EMAIL: "release@pipi.test",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function initRepo(prefix) {
  const dir = tempDir(prefix);
  gitIn(dir, ["init", "-q", "-b", "main"]);
  return dir;
}

function commitFile(dir, relPath, content, message) {
  const full = path.join(dir, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
  gitIn(dir, ["add", relPath]);
  gitIn(dir, ["commit", "-q", "-m", message]);
}

test("priority 1: annotated tag body wins over CHANGELOG and commits and separates update vs release docs", () => {
  const repo = initRepo("pipi-release-notes-tag-");
  commitFile(repo, "app.txt", "1\n", "feat: initial release");
  gitIn(repo, ["tag", "-a", "v0.2.89", "-m", "pipi v0.2.89"]);

  commitFile(
    repo,
    "CHANGELOG.md",
    "# Changelog\n\n## v0.2.90\n- Changelog bullet that tag body should override\n",
    "docs: add changelog",
  );
  commitFile(repo, "app.txt", "2\n", "feat(update): real user highlight");

  const tagMsg = [
    "pipi v0.2.90",
    "",
    "## 中文",
    "- 应用内更新卡片现在显示本版本真实亮点",
    "- 按当前界面语言自动切换中英文说明",
    "",
    "## English",
    "- Show real release highlights in the in-app update card",
    "- Match Chinese or English notes to the active UI language",
  ].join("\n");
  const msgFile = path.join(repo, ".tag-msg.txt");
  fs.writeFileSync(msgFile, tagMsg, "utf8");
  gitIn(repo, ["tag", "-a", "v0.2.90", "--cleanup=verbatim", "-F", msgFile]);
  fs.unlinkSync(msgFile);

  const updateOut = path.join(repo, "out", "update-notes.md");
  const releaseOut = path.join(repo, "out", "release-notes.md");
  const result = generateReleaseNotes({
    tag: "v0.2.90",
    cwd: repo,
    updateOut,
    releaseOut,
  });

  assert.equal(result.source, "tag");
  const updateText = fs.readFileSync(updateOut, "utf8");
  const releaseText = fs.readFileSync(releaseOut, "utf8");

  assert.ok(updateText.startsWith("## 中文\n"), "leading `pipi v0.2.90` title is stripped");
  assert.match(updateText, /应用内更新卡片现在显示本版本真实亮点/);
  assert.match(updateText, /Show real release highlights in the in-app update card/);
  assert.doesNotMatch(updateText, /Apple Developer ID/);
  assert.doesNotMatch(updateText, /SmartScreen/);
  assert.doesNotMatch(updateText, /Changelog bullet/);

  assert.ok(releaseText.startsWith("## 中文\n"));
  assert.ok(releaseText.includes("\n\n---\n\n**macOS**:"));
  assert.ok(releaseText.includes("**Windows**:"));
  assert.ok(releaseText.includes("**Linux**:"));
});

test("annotated tag starting directly with bilingual headings keeps the first section and strips signatures", () => {
  const repo = initRepo("pipi-release-notes-direct-tag-");
  commitFile(repo, "app.txt", "1\n", "feat: base");

  const tagMsg = [
    "## 中文",
    "- 首个段落直接写亮点也不会被 git subject 吃掉",
    "",
    "---",
    "",
    "## English",
    "- Leading bilingual section is preserved intact",
    "-----BEGIN PGP SIGNATURE-----",
    "fake-signature-line",
    "-----END PGP SIGNATURE-----",
  ].join("\n");
  const msgFile = path.join(repo, ".tag-msg.txt");
  fs.writeFileSync(msgFile, tagMsg, "utf8");
  gitIn(repo, ["tag", "-a", "v0.2.90", "--cleanup=verbatim", "-F", msgFile]);
  fs.unlinkSync(msgFile);

  const result = generateReleaseNotes({ tag: "v0.2.90", cwd: repo });
  assert.equal(result.source, "tag");
  assert.ok(result.updateNotes.startsWith("## 中文\n"));
  assert.match(result.updateNotes, /首个段落直接写亮点也不会被 git subject 吃掉/);
  assert.match(result.updateNotes, /## English\n- Leading bilingual section is preserved intact/);
  assert.doesNotMatch(result.updateNotes, /PGP SIGNATURE/);
});

test("priority 2: empty tag body or lightweight tag falls back to CHANGELOG.md", () => {
  const repo = initRepo("pipi-release-notes-changelog-");
  commitFile(repo, "app.txt", "1\n", "feat: base");
  gitIn(repo, ["tag", "-a", "v0.2.89", "-m", "pipi v0.2.89"]);

  commitFile(
    repo,
    "CHANGELOG.md",
    [
      "# Changelog",
      "",
      "## [0.2.90] - 2026-12-07",
      "",
      "### 中文",
      "- 从 CHANGELOG 提取版本亮点",
      "",
      "### English",
      "- Extract version highlights from CHANGELOG",
      "",
      "## v0.2.89",
      "- Older release entry",
      "",
      "[0.2.90]: https://example.invalid/releases/v0.2.90",
    ].join("\n"),
    "docs: update changelog",
  );
  // Annotated tag containing only the default version subject line.
  gitIn(repo, ["tag", "-a", "v0.2.90", "-m", "pipi v0.2.90"]);

  const result = generateReleaseNotes({ tag: "v0.2.90", cwd: repo });
  assert.equal(result.source, "changelog");
  assert.match(result.updateNotes, /从 CHANGELOG 提取版本亮点/);
  assert.match(result.updateNotes, /Extract version highlights from CHANGELOG/);
  assert.doesNotMatch(result.updateNotes, /Older release entry/);
  assert.doesNotMatch(result.updateNotes, /example\.invalid/);

  // Lightweight tag should also skip tag body and read CHANGELOG.
  gitIn(repo, ["tag", "v0.2.89-light"]);
  assert.equal(
    extractChangelogSection("## v0.2.89\n- Fixed crash\n\n## v0.2.88\n- Old", "v0.2.89"),
    "- Fixed crash",
  );
});

test("priority 3: falls back to filtered commit summary between previous tag and target tag", () => {
  const repo = initRepo("pipi-release-notes-commits-");
  commitFile(repo, "app.txt", "1\n", "feat: older feature before prev tag");
  gitIn(repo, ["tag", "-a", "v0.2.89", "-m", "pipi v0.2.89"]);

  commitFile(repo, "a.txt", "a\n", "feat(ui): faster workspace switching");
  commitFile(repo, "b.txt", "b\n", "fix(updater): display real release highlights");
  commitFile(repo, "c.txt", "c\n", "Merge pull request #42 from dev/branch");
  commitFile(repo, "d.txt", "d\n", "chore: release v0.2.90");
  gitIn(repo, ["tag", "-a", "v0.2.90", "-m", "pipi v0.2.90"]);

  const result = generateReleaseNotes({ tag: "v0.2.90", cwd: repo });
  assert.equal(result.source, "commits");
  assert.equal(
    result.updateNotes,
    "- fix(updater): display real release highlights\n- feat(ui): faster workspace switching",
  );
  assert.doesNotMatch(result.updateDocument, /chore: release/);
  assert.doesNotMatch(result.updateDocument, /Merge pull request/);
  assert.doesNotMatch(result.updateDocument, /older feature before prev tag/);
  assert.doesNotMatch(result.updateDocument, /Apple Developer ID/);
});

test("never falls back to platform boilerplate when no user-facing commits remain", () => {
  const repo = initRepo("pipi-release-notes-empty-");
  commitFile(repo, "app.txt", "1\n", "feat: base");
  gitIn(repo, ["tag", "-a", "v0.2.89", "-m", "pipi v0.2.89"]);

  commitFile(repo, "version.txt", "0.2.90\n", "chore: release v0.2.90");
  gitIn(repo, ["tag", "-a", "v0.2.90", "-m", "pipi v0.2.90"]);

  const result = generateReleaseNotes({ tag: "v0.2.90", cwd: repo });
  assert.equal(result.source, "empty");
  assert.equal(result.updateNotes, "");
  assert.equal(result.updateDocument, "");
  assert.equal(result.releaseDocument, `${PLATFORM_INSTALL_NOTES}\n`);
  assert.doesNotMatch(result.releaseDocument, /^---/m);
});

test("sanitization strips leading titles, ANSI sequences, and trailing platform boilerplate without breaking bilingual dividers", () => {
  assert.equal(stripLeadingVersionTitle("# pipi v0.2.90\n\n- Real fix", "v0.2.90"), "- Real fix");
  assert.equal(stripLeadingVersionTitle("pipi v0.2.90", "v0.2.90"), "");

  const mixed = [
    "## 中文",
    "- \u001b[32m改进体验\u001b[0m   ",
    "",
    "---",
    "",
    "## English",
    "- Improved experience",
    "",
    "---",
    "",
    PLATFORM_INSTALL_NOTES,
  ].join("\r\n");

  const stripped = stripPlatformBoilerplate(mixed);
  assert.match(stripped, /## 中文\n- 改进体验/);
  assert.match(stripped, /## English\n- Improved experience/);
  assert.doesNotMatch(stripped, /Apple Developer ID/);
  assert.doesNotMatch(stripped, /\u001b/);

  const docs = buildReleaseDocuments(mixed);
  assert.doesNotMatch(docs.updateDocument, /Apple Developer ID/);
  assert.equal(docs.releaseDocument.match(/Apple Developer ID/g)?.length, 1);
});

test("filterCommitSubjects removes release/merge noise, deduplicates, and caps length", () => {
  const list = filterCommitSubjects(
    [
      "chore: release v0.2.90",
      "chore(release): bump to 0.2.90",
      "Merge branch 'main' into feat",
      "Bump version to 0.2.90",
      "feat: add thing one",
      "feat: add thing one",
      "fix: resolve thing two",
      "perf: speed up thing three",
    ],
    { maxCommits: 2 },
  );
  assert.equal(list, "- feat: add thing one\n- fix: resolve thing two");
});

test("CLI writes update-out and release-out files and rejects missing --tag", () => {
  const repo = initRepo("pipi-release-notes-cli-");
  commitFile(repo, "app.txt", "1\n", "feat: cli test highlight");
  gitIn(repo, ["tag", "-a", "v0.2.90", "-m", "pipi v0.2.90\n\n- CLI verified highlight"]);

  const updateOut = path.join(repo, "dist", "update-notes.md");
  const releaseOut = path.join(repo, "dist", "release-notes.md");
  const stdout = execFileSync(
    process.execPath,
    [scriptPath, "--cwd", repo, "--tag", "v0.2.90", "--update-out", updateOut, "--release-out", releaseOut],
    { encoding: "utf8" },
  );
  assert.match(stdout, /tag=v0\.2\.90 source=tag/);
  assert.equal(fs.readFileSync(updateOut, "utf8"), "- CLI verified highlight\n");
  assert.ok(fs.readFileSync(releaseOut, "utf8").includes("- CLI verified highlight\n\n---\n\n**macOS**:"));

  assert.throws(
    () =>
      execFileSync(process.execPath, [scriptPath, "--cwd", repo], {
        env: { ...process.env, RELEASE_TAG: "" },
        stdio: ["ignore", "pipe", "pipe"],
      }),
    /Missing release tag/,
  );
});

test("release-notes script and platform notes never hardcode mobile beta copy", () => {
  const source = fs.readFileSync(scriptPath, "utf8");
  assert.doesNotMatch(source, /mobile\s+beta|手机端/i);
  assert.doesNotMatch(PLATFORM_INSTALL_NOTES, /mobile|ios|android|手机/i);
});

test("macOS install notes cover both Apple Silicon and Intel DMGs and boilerplate stripper handles legacy and current lines", () => {
  assert.match(PLATFORM_INSTALL_NOTES, /pipi-\*-mac-arm64\.dmg/);
  assert.match(PLATFORM_INSTALL_NOTES, /pipi-\*-mac-x64\.dmg/);
  const legacy = [
    "- Real highlight",
    "",
    "---",
    "",
    "**macOS**: signed with an Apple Developer ID certificate and notarized by Apple; both the disk image and `pipi.app` inside it carry stapled notarization tickets and passed Gatekeeper assessment before upload.",
  ].join("\n");
  assert.equal(stripPlatformBoilerplate(legacy), "- Real highlight");
  const current = ["- Real highlight", "", "---", "", PLATFORM_INSTALL_NOTES].join("\n");
  assert.equal(stripPlatformBoilerplate(current), "- Real highlight");
});
