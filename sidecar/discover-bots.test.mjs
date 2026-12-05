import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  AVATAR_EXTENSIONS,
  FORBIDDEN_PATH_RE,
  MAX_AVATAR_BYTES,
  MAX_BOTS_TOTAL,
  MAX_FILE_BYTES,
  codexAgentTables,
  discoverBots,
  parseFrontmatter,
  parseHermesConfig,
  safeReadUtf8,
  tildePath,
} from "./discover-bots.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function makeHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-discover-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

function write(home, file, text) {
  const target = path.join(home, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text);
  return target;
}

const OPENCLAW_IDENTITY = `# IDENTITY.md - Who Am I?

_Filled in during the first conversation._

- **Name:** Codex
- **Creature:** AI companion
- **Vibe:** Focused, curious, warm
- **Emoji:** 💡
- **Avatar:** 

---

This isn't just metadata. It's the start of figuring out who you are.

Notes:

- Save this file at the workspace root as \`IDENTITY.md\`.
- For avatars, use a workspace-relative path like \`avatars/openclaw.png\`.
`;

const OPENCLAW_SOUL = `# SOUL.md - Who You Are

_You're not a chatbot. You're becoming someone._

## Core Truths

Be genuinely helpful, not performatively helpful.

---

_This file is yours to evolve. As you learn who you are, update it._
`;

const OPENCLAW_USER = `# USER.md - About Your Human

_Learn about the person you're helping. Update this as you go._

- **Name:** Unknown (please clarify)
- **Timezone:** Asia/Shanghai
- **Notes:** Working on Lumina-Note; prefers precise answers.

----

The more you know, the better you can help.
`;

function writeOpenclaw(t) {
  const home = makeHome(t);
  write(
    home,
    ".openclaw/openclaw.json",
    JSON.stringify({
      agents: {
        defaults: { model: { primary: "codex-cli/gpt-5.4" }, thinkingDefault: "medium" },
        list: [{ id: "main" }],
        entries: { assistant: { workspace: "workspace" } },
      },
      channels: { telegram: { token: "never-read" } },
    }),
  );
  write(home, ".openclaw/workspace/IDENTITY.md", OPENCLAW_IDENTITY);
  write(home, ".openclaw/workspace/SOUL.md", OPENCLAW_SOUL);
  write(home, ".openclaw/workspace/USER.md", OPENCLAW_USER);
  write(home, ".openclaw/workspace/MEMORY.md", "No long-term memories recorded yet.\n");
  write(home, ".openclaw/workspace/AGENTS.md", "# AGENTS\n\nRun the heartbeat every fifteen minutes.\n");
  write(home, ".openclaw/agents/testprobe/README", "empty probe directory\n");
  return home;
}

test("OpenClaw's workspace becomes one bot: its name, its one real memory entry, its engine hint", (t) => {
  const home = writeOpenclaw(t);
  const bots = discoverBots({ home, platform: "darwin", env: { HOME: home } });
  assert.equal(bots.length, 1, "the empty testprobe directory and the AGENTS/HEARTBEAT notes never become bots");
  const bot = bots[0];
  assert.equal(bot.source, "openclaw");
  assert.equal(bot.key, "openclaw:workspace");
  assert.equal(bot.name, "Codex");
  assert.equal(bot.description, "AI companion · Focused, curious, warm");
  assert.equal(bot.modelHint, "codex-cli/gpt-5.4");
  assert.equal(bot.thinkingHint, "medium");
  assert.equal(bot.memoryItemCount, 1, "the placeholder MEMORY.md contributes nothing; the timezone does");
  assert.equal(bot.sourceDisplayPath, "~/.openclaw/workspace");
  assert.match(bot.rawIdentity, /Creature/);
  assert.match(bot.rawSoul, /genuinely helpful/);
  assert.match(bot.rawUser, /Asia\/Shanghai/);
  assert.ok(!JSON.stringify(bot).includes("never-read"), "the config's channel secrets are never part of a bot");
});

test("a symlinked note, a symlinked avatar and every forbidden file name are refused rather than read", (t) => {
  const home = writeOpenclaw(t);
  const secret = write(home, "outside/secret-note.md", "# Secret\n\ntop secret soul\n");
  fs.rmSync(path.join(home, ".openclaw/workspace/SOUL.md"));
  fs.symlinkSync(secret, path.join(home, ".openclaw/workspace/SOUL.md"));
  const picture = write(home, "outside/face.png", "not really a png");
  fs.mkdirSync(path.join(home, ".openclaw/workspace/avatars"), { recursive: true });
  fs.symlinkSync(picture, path.join(home, ".openclaw/workspace/avatars/face.png"));
  write(home, ".openclaw/workspace/IDENTITY.md", `${OPENCLAW_IDENTITY}`.replace("- **Avatar:** ", "- **Avatar:** avatars/face.png"));
  const bots = discoverBots({ home, platform: "darwin", env: { HOME: home } });
  assert.equal(bots.length, 1);
  assert.equal(bots[0].rawSoul, undefined, "a symlinked SOUL.md is skipped, never followed");
  assert.equal(bots[0].avatarPath, undefined, "a symlinked avatar never points outside the workspace");

  for (const name of [".env", ".env.local", "auth.json", "auth.json.bak", "credentials.json", "secrets.yaml", "state.sqlite", "state.db", "kanban.db-wal", "id.pem", "key.key", "openclaw.json.bak", "cookies.txt", "device-auth.json"]) {
    const read = safeReadUtf8(fs, path.join(home, name), {});
    assert.equal(read.ok, false, name);
    assert.equal(read.reason, "forbidden", name);
    assert.match(name, FORBIDDEN_PATH_RE, `${name} is refused by the shared blacklist`);
  }
});

test("a note past the budget is cut at 128KB and flagged, never streamed whole", (t) => {
  const home = writeOpenclaw(t);
  write(home, ".openclaw/workspace/SOUL.md", `# SOUL\n\n${"a".repeat(MAX_FILE_BYTES + 5000)}`);
  const bots = discoverBots({ home, platform: "darwin", env: { HOME: home } });
  assert.equal(bots.length, 1);
  assert.equal(bots[0].truncated, true);
  assert.ok(bots[0].rawSoul.length <= MAX_FILE_BYTES);
  const avatarTooBig = write(home, ".openclaw/workspace/avatars/huge.png", Buffer.alloc(64));
  assert.ok(fs.statSync(avatarTooBig).size > 0);
});

test("an avatar must be a real local image of at most 10MB inside the bot's own folder", (t) => {
  const home = writeOpenclaw(t);
  const face = write(home, ".openclaw/workspace/avatars/face.png", Buffer.alloc(64, 1));
  write(home, ".openclaw/workspace/avatars/notes.txt", "not an image");
  write(home, ".openclaw/workspace/avatars/huge.png", Buffer.alloc(MAX_AVATAR_BYTES + 1, 1));
  write(home, ".openclaw/workspace/IDENTITY.md", OPENCLAW_IDENTITY.replace("- **Avatar:** ", "- **Avatar:** avatars/face.png"));
  assert.deepEqual([...AVATAR_EXTENSIONS].sort(), [".gif", ".jpeg", ".jpg", ".png", ".webp"]);
  let bots = discoverBots({ home, platform: "darwin", env: { HOME: home } });
  assert.equal(bots[0].avatarPath, face);

  write(home, ".openclaw/workspace/IDENTITY.md", OPENCLAW_IDENTITY.replace("- **Avatar:** ", "- **Avatar:** avatars/notes.txt"));
  bots = discoverBots({ home, platform: "darwin", env: { HOME: home } });
  assert.equal(bots[0].avatarPath, undefined, "an extension outside the whitelist is not an avatar");

  write(home, ".openclaw/workspace/IDENTITY.md", OPENCLAW_IDENTITY.replace("- **Avatar:** ", "- **Avatar:** avatars/huge.png"));
  bots = discoverBots({ home, platform: "darwin", env: { HOME: home } });
  assert.equal(bots[0].avatarPath, undefined, "a file past 10MB is not an avatar");

  write(home, ".openclaw/workspace/IDENTITY.md", OPENCLAW_IDENTITY.replace("- **Avatar:** ", "- **Avatar:** ../../../../etc/passwd.png"));
  bots = discoverBots({ home, platform: "darwin", env: { HOME: home } });
  assert.equal(bots[0].avatarPath, undefined, "a path that escapes the workspace is refused");
});

function writeHermes(t, { placeholder = false } = {}) {
  const home = makeHome(t);
  write(home, ".hermes/SOUL.md", "You are Hermes Agent, an intelligent AI assistant created by Nous Research. You are helpful, knowledgeable, and direct.\n");
  write(
    home,
    ".hermes/memories/USER.md",
    placeholder
      ? "No long-term memories recorded yet.\n"
      : "User works on Hermes internals.\n§\nUser prefers Chinese plain-language explanations.\n§\nUser expects task context to persist across turns.\n",
  );
  write(
    home,
    ".hermes/config.yaml",
    `model:\n  default: gpt-5.5\n  provider: openai-codex\nagent:\n  reasoning_effort: xhigh\n  personalities:\n    helpful: You are a helpful, friendly AI assistant.\n    concise: You are a concise assistant.\n    pirate: You are a pirate.\nsecurity:\n  redact_secrets: true\n`,
  );
  write(home, ".hermes/auth.json", '{"token":"never-read"}');
  write(home, ".hermes/state.db", "sqlite");
  return home;
}

test("Hermes is one bot per profile — never one per built-in personality preset", (t) => {
  const home = writeHermes(t);
  write(home, ".hermes/profiles/research/SOUL.md", "# Research Hermes\n\nA patient researcher who gathers evidence.\n");
  write(home, ".hermes/profiles/research/memories/USER.md", "Prefers primary sources.\n");
  write(home, ".hermes/profiles/empty/profile.json", "{}\n");
  const bots = discoverBots({ home, platform: "darwin", env: { HOME: home } });
  assert.equal(bots.length, 2, "the 13 built-in personalities and the empty profile are not bots");
  const main = bots.find((bot) => bot.key === "hermes:default");
  assert.ok(main);
  assert.equal(main.name, "Hermes Agent");
  assert.equal(main.modelHint, "gpt-5.5");
  assert.equal(main.engineHint, "openai-codex");
  assert.equal(main.thinkingHint, "xhigh");
  assert.equal(main.memoryItemCount, 3, "each §-separated memory is one entry");
  const profile = bots.find((bot) => bot.key === "hermes:profile:research");
  assert.ok(profile);
  assert.equal(profile.name, "Research", "a profile is named after its folder");
  assert.equal(profile.memoryItemCount, 1);
  assert.ok(!JSON.stringify(bots).includes("never-read"));
});

test("Hermes' placeholders never become memory, and a profile with no notes is skipped", (t) => {
  const home = writeHermes(t, { placeholder: true });
  const bots = discoverBots({ home, platform: "darwin", env: { HOME: home } });
  assert.equal(bots.length, 1);
  assert.equal(bots[0].memoryItemCount, undefined);
  assert.equal(parseHermesConfig("model:\n  default: gpt-5.5\n")?.thinking, undefined);
});

test("Claude Code, Cursor and OpenCode agents are read from their frontmatter files", (t) => {
  const home = makeHome(t);
  write(
    home,
    ".claude/agents/code-reviewer.md",
    `---\nname: Code Reviewer\ndescription: Reviews diffs for real problems.\ntools: Read, Grep\n---\n\nYou are a careful reviewer.\n`,
  );
  write(home, ".claude/AGENTS.md", "# Not a bot\n");
  write(home, ".cursor/agents/refactorer.md", `---\ndescription: Refactors safely.\n---\n\nYou refactor code without changing behaviour.\n`);
  write(home, ".config/opencode/agents/pair.md", `---\nname: Pair\n---\n\nPair program with the person.\n`);
  write(
    home,
    ".config/opencode/opencode.jsonc",
    `{\n  // a comment\n  "agent": {\n    "build": { "model": "anthropic/claude" },\n    "docs-writer": { "description": "Writes docs.", "prompt": "You write documentation." },\n  },\n}\n`,
  );
  const bots = discoverBots({ home, platform: "darwin", env: { HOME: home } });
  const byKey = Object.fromEntries(bots.map((bot) => [bot.key, bot]));
  assert.deepEqual(Object.keys(byKey).sort(), ["claude-code:code-reviewer", "cursor:refactorer", "opencode:docs-writer", "opencode:pair"]);
  assert.equal(byKey["claude-code:code-reviewer"].name, "Code Reviewer");
  assert.equal(byKey["claude-code:code-reviewer"].description, "Reviews diffs for real problems.");
  assert.match(byKey["claude-code:code-reviewer"].rawSoul, /careful reviewer/);
  assert.ok(!byKey["claude-code:code-reviewer"].rawSoul.includes("tools:"), "frontmatter never rides along as prose");
  assert.equal(byKey["cursor:refactorer"].name, "Refactorer");
  assert.equal(byKey["opencode:pair"].engineHint, "opencode");
  assert.match(byKey["opencode:docs-writer"].rawSoul, /write documentation/);
  assert.equal(byKey["opencode:build"], undefined, "an OpenCode built-in without its own prompt is not a bot");
});

test("Codex's config.toml custom [agents.*] tables and its agents folder both count", (t) => {
  const home = makeHome(t);
  write(
    home,
    ".codex/config.toml",
    `model = "gpt-5"\n\n[agents.reviewer]\ndescription = "Reviews risky changes."\ndeveloper_instructions = """\nYou review code.\nBe terse.\n"""\nmodel = "gpt-5.4"\n\n[profiles.fast]\nmodel = "gpt-5-mini"\n`,
  );
  write(home, ".codex/agents/scout.md", `---\nname: Scout\n---\n\nYou explore unfamiliar repositories.\n`);
  write(home, ".codex/auth.json", '{"token":"never-read"}');
  const bots = discoverBots({ home, platform: "darwin", env: { HOME: home } });
  const byKey = Object.fromEntries(bots.map((bot) => [bot.key, bot]));
  assert.deepEqual(Object.keys(byKey).sort(), ["codex:reviewer", "codex:scout"]);
  assert.match(byKey["codex:reviewer"].rawSoul, /Review code|review code/);
  assert.equal(byKey["codex:reviewer"].modelHint, "gpt-5.4");
  assert.equal(byKey["codex:reviewer"].engineHint, "codex");
  assert.equal(byKey["codex:reviewer"].name, "Reviewer");
  assert.equal(codexAgentTables(`[agents.a]\ndescription = "A"\n`).length, 1);
  assert.equal(parseFrontmatter(`no frontmatter here`).body, "no frontmatter here");
});

test("discovery never throws, caps at 32, ranks richer Tier-1 bots first, and respects its time budget", (t) => {
  const home = makeHome(t);
  for (let index = 0; index < 40; index++) {
    write(home, `.claude/agents/agent-${index}.md`, `---\nname: Agent ${index}\n---\n\nYou are agent ${index}.\n`);
  }
  write(home, ".hermes/SOUL.md", "You are Hermes Agent.\n");
  const bots = discoverBots({ home, platform: "darwin", env: { HOME: home } });
  assert.equal(bots.length, MAX_BOTS_TOTAL);
  assert.equal(bots[0].source, "hermes", "Tier 1 leads Tier 2 whatever the mtimes say");

  // A disk that spends the whole budget on its first stat leaves the scan empty —
  // still a valid answer, never a throw and never a hang.
  const slowFs = {
    ...fs,
    lstatSync(...args) {
      const until = Date.now() + 8;
      while (Date.now() < until) {}
      return fs.lstatSync(...args);
    },
  };
  const scanned = discoverBots({ home, platform: "darwin", env: { HOME: home }, fs: slowFs, timeoutMs: 1 });
  assert.ok(Array.isArray(scanned));
  assert.equal(discoverBots({ home: path.join(home, "missing"), platform: "darwin", env: { HOME: home } }).length, 0);
});

test("every platform's layout is read through that platform's own paths", (t) => {
  const winHome = "C:\\Users\\pip";
  const files = new Map([
    [
      `${winHome}\\.claude\\agents\\reviewer.md`,
      "---\nname: Reviewer\n---\n\nYou review Windows code.\n",
    ],
  ]);
  const dirs = new Set([`${winHome}\\.claude`, `${winHome}\\.claude\\agents`]);
  const stats = (file) => {
    if (files.has(file)) return { isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false, size: Buffer.byteLength(files.get(file)), mtimeMs: 1 };
    if (dirs.has(file)) return { isFile: () => false, isDirectory: () => true, isSymbolicLink: () => false, size: 0, mtimeMs: 1 };
    throw Object.assign(new Error("missing"), { code: "ENOENT" });
  };
  const fakeFs = {
    lstatSync: stats,
    readdirSync: (dir) =>
      [...files.keys()]
        .filter((file) => path.win32.dirname(file) === dir)
        .map((file) => ({ name: path.win32.basename(file), isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false })),
    openSync: () => 1,
    readSync: (fd, buf, offset, length, position) => {
      const text = files.get(`${winHome}\\.claude\\agents\\reviewer.md`);
      buf.write(text.slice(position, position + length), offset, "utf8");
      return Buffer.byteLength(text);
    },
    closeSync: () => {},
  };
  const bots = discoverBots({ home: winHome, platform: "win32", env: { USERPROFILE: winHome }, fs: fakeFs });
  assert.equal(bots.length, 1);
  assert.equal(bots[0].name, "Reviewer");
  assert.equal(bots[0].sourceDisplayPath, "~\\.claude\\agents\\reviewer.md");
  assert.equal(tildePath(`${winHome}\\.claude`, "win32", winHome), "~\\.claude");
});

test("the CLI always prints a JSON array and exits 0, even for nonsense", (t) => {
  const home = writeOpenclaw(t);
  const run = (args, env) =>
    execFileSync(process.execPath, [path.join(__dirname, "discover-bots.mjs"), ...args], {
      encoding: "utf8",
      timeout: 20_000,
      env: { ...process.env, ...env },
    });
  const found = JSON.parse(run([], { HOME: home, USERPROFILE: home }));
  assert.ok(Array.isArray(found));
  assert.equal(found.length, 1);
  const nonsense = JSON.parse(run(["{not json"], { HOME: home }));
  assert.ok(Array.isArray(nonsense));
  const nothing = JSON.parse(run([], { HOME: path.join(home, "nowhere"), USERPROFILE: path.join(home, "nowhere") }));
  assert.deepEqual(nothing, []);
});
