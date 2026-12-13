import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { connectDaemon } from "./daemon-client.mjs";
import { buildPresetArtifacts, githubRepoFromRemoteUrl, normalizeGitHubRepo, SOURCE_FILE_EXTENSIONS } from "./persona-presets.mjs";

async function openControl(homeDir) {
  const client = await connectDaemon({ home: homeDir });
  let reqSeq = 0;
  const pending = new Map();
  const sessions = new Map();
  let helloReady;
  const helloPromise = new Promise((resolve) => (helloReady = resolve));
  client.onLine((msg) => {
    if (msg.type === "hello") {
      for (const session of msg.sessions ?? []) sessions.set(session.id, session);
      helloReady(msg);
      return;
    }
    if ((msg.type === "session" || msg.type === "attach_start") && msg.session) sessions.set(msg.session.id, msg.session);
    if (msg.type === "session_removed" && msg.sessionId) sessions.delete(msg.sessionId);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.type === "error") reject(new Error(msg.error || "daemon error"));
      else resolve(msg);
    }
  });
  await helloPromise;
  const call = (type, args = {}) => {
    const id = `pi_${++reqSeq}`;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      client.send({ id, type, ...args });
    });
  };
  return { client, call, sessions };
}

async function waitFor(condition, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = condition();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  if (lastError) throw lastError;
  throw new Error("timed out waiting for condition");
}

async function stopDaemonAndWait(home) {
  stopDaemon(home);
  await waitFor(() => !fs.existsSync(path.join(home, "daemon.json")), 3000).catch(() => {});
}

function stopDaemon(home) {
  try {
    const instance = JSON.parse(fs.readFileSync(path.join(home, "daemon.json"), "utf8"));
    process.kill(instance.pid, "SIGTERM");
  } catch {}
}

async function configurePi(ctrl) {
  await ctrl.call("config", {
    agents: [{ id: "pi", name: "Pi", driver: "pi", available: true, enabled: true, supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"] }],
    overrides: {},
    allowAgentTools: true,
    sendScope: "all",
    maxDepth: 2,
    maxRunning: 8,
    worktreeDefault: false,
    linger: true,
  });
}

function makeGitRepo(dir, remote = "git@github.com:blueberrycongee/pipi.git") {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["remote", "add", "origin", remote], { cwd: dir, stdio: "ignore" });
}

test("GitHub remotes parse only as owner/repo, in HTTPS and SSH spellings", () => {
  assert.equal(githubRepoFromRemoteUrl("https://github.com/blueberrycongee/pipi.git"), "blueberrycongee/pipi");
  assert.equal(githubRepoFromRemoteUrl("https://github.com/blueberrycongee/pipi"), "blueberrycongee/pipi");
  assert.equal(githubRepoFromRemoteUrl("git@github.com:blueberrycongee/pipi.git"), "blueberrycongee/pipi");
  assert.equal(githubRepoFromRemoteUrl("ssh://git@github.com/blueberrycongee/pipi.git"), "blueberrycongee/pipi");
  assert.equal(githubRepoFromRemoteUrl("https://example.com/a/b.git"), undefined);
  assert.equal(normalizeGitHubRepo("owner/repo"), "owner/repo");
  assert.equal(normalizeGitHubRepo("https://github.com/owner/repo"), "owner/repo");
  assert.equal(normalizeGitHubRepo("https://github.com/owner/repo.git"), "owner/repo");
  assert.equal(normalizeGitHubRepo("http://github.com/owner/repo"), "owner/repo");
  assert.equal(normalizeGitHubRepo("git@github.com:owner/repo.git"), "owner/repo");
  assert.equal(normalizeGitHubRepo("ssh://git@github.com/owner/repo.git"), "owner/repo");
  assert.equal(normalizeGitHubRepo("owner/repo;rm -rf /"), undefined);
});

test("preset artifact builders never emit empty filesystem watch paths", () => {
  assert.throws(() => buildPresetArtifacts("repo-auditor", { workspace: "", probe: { git: { installed: false }, gh: { installed: false, authenticated: false } } }), /workspace is required/);
  assert.throws(() => buildPresetArtifacts("docs-notes", { docsFolder: "" }), /docs folder is required/);
  assert.equal(buildPresetArtifacts("wechat-companion", {}).kickoffPrompt, "");
  assert.equal(buildPresetArtifacts("slack-companion", {}).kickoffPrompt, "");
});

test("preset_probe reports git/GitHub dependency facts without credential material", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-preset-probe-"));
  const workspace = path.join(home, "repo");
  makeGitRepo(workspace, "https://oauth2:secret-token@github.com/blueberrycongee/pipi.git");
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const ctrl = await openControl(home);
  t.after(() => {
    ctrl.client.close();
    stopDaemon(home);
  });
  await configurePi(ctrl);
  const started = Date.now();
  const res = await ctrl.call("preset_probe", { input: { presetId: "github-steward", workspace } });
  assert.ok(Date.now() - started < 1500, `probe stayed inside its budget (${Date.now() - started}ms)`);
  const probe = res.probe;
  assert.equal(probe.git.installed, true);
  assert.equal(probe.git.isRepository, true);
  assert.equal(probe.git.repo, "blueberrycongee/pipi");
  assert.equal(probe.git.remoteUrl, "https://github.com/blueberrycongee/pipi.git", "remote userinfo is redacted before crossing the RPC boundary");
  assert.equal(JSON.stringify(probe).includes("secret-token"), false);
  assert.equal(typeof probe.gh.installed, "boolean");
  assert.equal(typeof probe.gh.authenticated, "boolean");
  assert.equal(JSON.stringify(probe).includes("token"), false);
  assert.equal(JSON.stringify(probe).includes("oauth"), false);
  assert.deepEqual(probe.flags, { groupBeta: false });
  assert.ok(probe.agents.some((agent) => agent.id === "pi" && agent.supportsTools));
});

test("persona_adopt_preset creates an ASCII persona, aligned targets, notes, and a persistent manifest", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-preset-adopt-"));
  const workspace = path.join(home, "repo");
  makeGitRepo(workspace);
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const ctrl = await openControl(home);
  t.after(() => {
    ctrl.client.close();
    stopDaemon(home);
  });
  await configurePi(ctrl);

  const adopted = await ctrl.call("persona_adopt_preset", {
    input: {
      presetId: "repo-auditor",
      name: "仓库暗坑猎手",
      description: "盯住每次变更，主动深挖结构性暗坑。",
      agentId: "pi",
      runtimeMode: "auto-accept-edits",
      thinking: "definitely-not-a-level",
      config: { workspace },
    },
  });
  const session = adopted.session;
  assert.equal(session.personaId, "repo-auditor", "the id derives from the ASCII preset id, never the localized CJK display name");
  assert.equal(session.presetId, "repo-auditor");
  assert.ok(session.rosterCapability.includes("Evidence-first"));
  assert.equal(session.runtimeMode, "auto-accept-edits");
  assert.equal(session.agentId, "pi");
  assert.equal(session.loaded, false, "adoption itself is lazy; the first open/kickoff starts the process");
  assert.equal(ctrl.sessions.get(session.id)?.personaId, "repo-auditor");
  assert.equal(typeof adopted.kickoffPrompt, "string");
  assert.ok(adopted.kickoffPrompt.includes("Unknown-Unknown Hunter"));

  const dir = path.join(home, "personas", "repo-auditor");
  assert.ok(fs.readFileSync(path.join(dir, "PERSONA.md"), "utf8").includes("6 维清单"));
  assert.equal(fs.existsSync(path.join(dir, "MEMORY.md")), false, "preset adoption leaves only PERSONA.md on disk");
  const seededMemories = (await ctrl.call("tool", { name: "memory", args: { action: "list", personaId: "repo-auditor" } })).result;
  assert.equal(seededMemories.total, 2, "the preset's initial memory body is imported into SQLite without placeholder rows");
  assert.ok(seededMemories.memories.some((row) => row.content.includes("Bound workspace")), "preset mission memory lands in memory.sqlite");
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, "persona.json"), "utf8"));
  assert.equal(manifest.presetId, "repo-auditor");
  assert.equal(manifest.runtimeMode, "auto-accept-edits");
  assert.equal(manifest.rosterCapability, session.rosterCapability);

  assert.equal(adopted.triggers.length, 2);
  const commit = adopted.triggers.find((trigger) => trigger.name.includes("Watch workspace changes"));
  const weekly = adopted.triggers.find((trigger) => trigger.name.includes("Weekly deep audit"));
  assert.equal(commit.source.type, "command");
  assert.equal(commit.source.command, "git rev-parse HEAD");
  assert.equal(commit.source.cwd, workspace);
  assert.equal(commit.source.intervalSeconds, 120);
  assert.equal(commit.source.mode, "on-change");
  assert.equal(commit.guard.debounceMs, 10000);
  assert.equal(weekly.source.type, "schedule");
  assert.equal(weekly.source.cron, "0 10 * * 1");
  assert.equal(weekly.skipIfBusy, true);
  assert.equal(weekly.missedPolicy, "skip");
  for (const trigger of adopted.triggers) {
    assert.equal(trigger.target.type, "persona");
    assert.equal(trigger.target.personaId, "repo-auditor", "never the implicit default Pip fallback");
    assert.equal(trigger.target.agent, "pi");
    assert.equal(trigger.target.runtimeMode, session.runtimeMode, "target mode is aligned with the persona session");
  }

  const second = await ctrl.call("persona_adopt_preset", {
    input: { presetId: "repo-auditor", name: "仓库暗坑猎手", agentId: "pi", config: { workspace } },
  });
  assert.equal(second.session.personaId, "repo-auditor-2", "a second adoption appends an ASCII numeric suffix");
  assert.ok(fs.existsSync(path.join(home, "personas", "repo-auditor-2")));
  assert.equal(session.coat, "black", "the first hunter wears its preferred coat");
  assert.notEqual(second.session.coat, "black", "the preferred coat is deduplicated rather than cloned");
});

test("the non-Git repo-auditor downgrade uses a debounced fs source instead of git rev-parse", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-preset-fs-"));
  const workspace = path.join(home, "plain-folder");
  fs.mkdirSync(workspace, { recursive: true });
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const ctrl = await openControl(home);
  t.after(() => {
    ctrl.client.close();
    stopDaemon(home);
  });
  await configurePi(ctrl);
  const adopted = await ctrl.call("persona_adopt_preset", {
    input: { presetId: "repo-auditor", name: "Bug Hunter", agentId: "pi", config: { workspace } },
  });
  const watch = adopted.triggers.find((trigger) => trigger.name.includes("Watch workspace changes"));
  assert.equal(watch.source.type, "fs");
  assert.equal(watch.source.path, workspace);
  assert.deepEqual(watch.source.extensions, SOURCE_FILE_EXTENSIONS.map((extension) => `.${extension}`));
  assert.equal(watch.source.extensions.includes(".log"), false);
  assert.equal(watch.source.extensions.includes(".map"), false);
  assert.equal(watch.guard.debounceMs, 10000);
});

test("github-steward binds owner/repo, uses gh depth when authenticated, and rejects unknown or unsafe presets fail-closed", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-preset-gh-"));
  const workspace = path.join(home, "repo");
  makeGitRepo(workspace, "git@github.com:blueberrycongee/pipi.git");
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const ctrl = await openControl(home);
  t.after(() => {
    ctrl.client.close();
    stopDaemon(home);
  });
  await configurePi(ctrl);
  await assert.rejects(ctrl.call("persona_adopt_preset", { input: { presetId: "nonexistent-preset", config: { workspace } } }), /unknown or unavailable preset/);
  await assert.rejects(ctrl.call("persona_adopt_preset", { input: { presetId: "github-steward", config: { workspace, githubRepo: "owner/repo;touch x" } } }), /choose a GitHub repository/);

  const adopted = await ctrl.call("persona_adopt_preset", {
    input: {
      presetId: "github-steward",
      name: "GitHub Steward",
      agentId: "pi",
      config: { workspace },
      triggerTitles: { "failed-ci-watch": "仓库动态盯守" },
    },
  });
  assert.equal(adopted.session.personaId, "github-steward");
  const ci = adopted.triggers.find((trigger) => trigger.name.includes("仓库动态盯守") || trigger.name.includes("Watch failed CI") || trigger.name.includes("Watch repository releases"));
  if (adopted.probe.gh.installed && adopted.probe.gh.authenticated) {
    assert.equal(ci.source.type, "command");
    assert.match(ci.source.command, /^gh run list --repo blueberrycongee\/pipi --status failure/);
    assert.ok(adopted.triggers.some((trigger) => trigger.name.includes("Watch review requests")));
  } else {
    const fallback = buildPresetArtifacts("github-steward", { workspace, probe: adopted.probe });
    assert.equal(fallback.triggers.find((trigger) => trigger.key === "failed-ci-watch").name, "Watch repository releases");
    assert.equal(ci.source.type, "http");
    assert.equal(ci.source.url, "https://github.com/blueberrycongee/pipi/releases.atom");
    assert.equal(ci.source.extract, "rss");
    assert.equal(ci.source.condition, "new-items", "new-items is only ever paired with rss extraction");
    assert.equal(adopted.triggers.some((trigger) => trigger.name.includes("Watch review requests")), false);
  }
  assert.ok(ci.name.includes("GitHub Steward: 仓库动态盯守"), "UI-localized starter names persist when valid");
  for (const trigger of adopted.triggers) {
    assert.equal(trigger.target.personaId, "github-steward");
    assert.equal(trigger.target.agent, "pi");
    assert.equal(trigger.target.runtimeMode, adopted.session.runtimeMode);
  }
});


test("github-steward adopts a pasted repository URL without any local workspace and stays remote-only", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-preset-gh-remote-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const ctrl = await openControl(home);
  t.after(() => {
    ctrl.client.close();
    stopDaemon(home);
  });
  await configurePi(ctrl);
  const adopted = await ctrl.call("persona_adopt_preset", {
    input: {
      presetId: "github-steward",
      name: "Remote Steward",
      agentId: "pi",
      config: { githubRepo: "https://github.com/blueberrycongee/pipi.git" },
    },
  });
  assert.equal(adopted.session.personaId, "github-steward");
  assert.equal(adopted.probe.workspace, undefined);
  const persona = fs.readFileSync(path.join(home, "personas", "github-steward", "PERSONA.md"), "utf8");
  assert.ok(persona.includes("当前未绑定本地工作区"));
  assert.ok(persona.includes("不要假设当前目录是该仓库的 checkout"));
  assert.ok(adopted.kickoffPrompt.includes("No local checkout is bound"));
  const first = adopted.triggers[0];
  if (adopted.probe.gh.installed && adopted.probe.gh.authenticated) {
    assert.ok(first.name.includes("Watch failed CI runs"));
    assert.equal(first.source.type, "command");
  } else {
    assert.ok(first.name.includes("Watch repository releases"));
    assert.equal(first.source.type, "http");
    assert.equal(first.source.url, "https://github.com/blueberrycongee/pipi/releases.atom");
  }
});

test("persona runtimeMode survives a total registry wipe through persona.json disaster recovery", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-preset-recover-mode-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  let ctrl = await openControl(home);
  t.after(async () => {
    ctrl.client.close();
    stopDaemon(home);
    await waitFor(() => !fs.existsSync(path.join(home, "daemon.json")), 1500).catch(() => {});
  });
  await configurePi(ctrl);
  const adopted = await ctrl.call("persona_adopt_preset", {
    input: { presetId: "tech-radar", name: "Radar", agentId: "pi", config: { topicPacks: ["ai-engineering"] } },
  });
  assert.equal(adopted.session.runtimeMode, "approval-required");
  const manifest = JSON.parse(fs.readFileSync(path.join(home, "personas", "tech-radar", "persona.json"), "utf8"));
  assert.equal(manifest.runtimeMode, "approval-required");

  ctrl.client.close();
  await stopDaemonAndWait(home);
  fs.rmSync(path.join(home, "sessions.jsonl"), { force: true });
  fs.rmSync(path.join(home, "sessions.jsonl.bak"), { force: true });

  ctrl = await openControl(home);
  const recovered = await waitFor(() => [...ctrl.sessions.values()].find((session) => session.personaId === "tech-radar"));
  assert.equal(recovered.runtimeMode, "approval-required", "disaster recovery must never escalate the radar back to full-access");
});

test("a starter-trigger failure rolls back the persona folder, registry record, and partial automations atomically", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-preset-rollback-"));
  const workspace = path.join(home, "repo");
  makeGitRepo(workspace);
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const ctrl = await openControl(home);
  t.after(() => {
    ctrl.client.close();
    stopDaemon(home);
  });
  await configurePi(ctrl);
  // Fill the engine almost to its 200-trigger ceiling with inert topic watches.
  // Adoption's first starter trigger succeeds, its second then fails after the
  // persona record has been created: exactly the partial-write case the RPC must clean up.
  for (let index = 0; index < 199; index++) {
    await ctrl.call("create_trigger", {
      trigger: {
        name: `rollback filler ${index}`,
        source: { type: "topic", topic: `test.fill${index}` },
        target: { type: "persona", personaId: "default" },
        prompt: "noop",
        enabled: false,
      },
    });
  }
  await assert.rejects(
    ctrl.call("persona_adopt_preset", { input: { presetId: "repo-auditor", name: "Rollback Hunter", agentId: "pi", config: { workspace } } }),
    /too many triggers/,
  );
  assert.equal(fs.existsSync(path.join(home, "personas", "repo-auditor")), false, "the half-created persona folder is removed");
  assert.equal([...ctrl.sessions.values()].some((session) => session.personaId === "repo-auditor"), false, "no registry record remains");
  const listed = await ctrl.call("list_triggers", {});
  assert.equal((listed.triggers ?? []).some((trigger) => String(trigger.name).includes("Rollback Hunter")), false, "no partial preset automation remains");
});

test("tech-radar is workspace-free, RSS-only for new-items, and approval-required aligned", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-preset-radar-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const ctrl = await openControl(home);
  t.after(() => {
    ctrl.client.close();
    stopDaemon(home);
  });
  await configurePi(ctrl);

  await assert.rejects(
    ctrl.call("persona_adopt_preset", { input: { presetId: "tech-radar", config: { topicPacks: [], customRssUrl: "notaurl" } } }),
    /valid http\(s\) RSS/,
  );
  await assert.rejects(
    ctrl.call("persona_adopt_preset", { input: { presetId: "tech-radar", config: { topicPacks: [] } } }),
    /at least one radar feed/,
  );

  const adopted = await ctrl.call("persona_adopt_preset", {
    input: {
      presetId: "tech-radar",
      name: "情报雷达",
      agentId: "pi",
      thinkingLevel: "low",
      config: { topicPacks: ["ai-engineering", "security-infra"], customRssUrl: "https://example.com/feed.xml" },
    },
  });
  assert.equal(adopted.session.personaId, "tech-radar");
  assert.equal(adopted.session.presetId, "tech-radar");
  assert.equal(adopted.session.runtimeMode, "approval-required");
  assert.equal(adopted.session.choice?.thinkingLevel, "low", "the thinkingLevel spelling used by persona import/onboarding is honored");
  assert.equal(adopted.triggers.length, 4, "two curated feeds, one custom feed, and the daily digest");
  const feeds = adopted.triggers.filter((trigger) => trigger.source.type === "http");
  assert.equal(feeds.length, 3);
  for (const feed of feeds) {
    assert.equal(feed.source.extract, "rss");
    assert.equal(feed.source.condition, "new-items", "new-items is only ever paired with rss extraction");
  }
  assert.ok(feeds.some((trigger) => trigger.source.url === "https://example.com/feed.xml"));
  assert.equal(feeds.some((trigger) => trigger.source.url === "https://github.blog/changelog/feed/"), false, "deselected topic packs stay unarmed");
  const digest = adopted.triggers.find((trigger) => trigger.source.type === "schedule");
  assert.equal(digest.source.cron, "0 18 * * *");
  assert.equal(digest.skipIfBusy, true);
  assert.equal(digest.missedPolicy, "skip");
  for (const trigger of adopted.triggers) {
    assert.equal(trigger.target.personaId, "tech-radar");
    assert.equal(trigger.target.agent, "pi");
    assert.equal(trigger.target.runtimeMode, "approval-required");
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(home, "personas", "tech-radar", "persona.json"), "utf8"));
  assert.equal(manifest.presetId, "tech-radar");
  assert.ok(manifest.rosterCapability.includes("radar"));
});

test("docs-notes defaults to the data docs folder and watches Markdown without file bodies", async (t) => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pipi-preset-docs-"));
  const home = path.join(dataRoot, "daemon");
  fs.mkdirSync(home, { recursive: true });
  t.after(() => fs.rmSync(dataRoot, { recursive: true, force: true }));
  const ctrl = await openControl(home);
  t.after(() => {
    ctrl.client.close();
    stopDaemon(home);
  });
  await configurePi(ctrl);

  const adopted = await ctrl.call("persona_adopt_preset", {
    input: { presetId: "docs-notes", name: "笔记整理", agentId: "pi", config: {} },
  });
  assert.equal(adopted.session.personaId, "docs-notes");
  assert.equal(adopted.session.runtimeMode, "auto-accept-edits");
  assert.equal(adopted.triggers.length, 1);
  const watch = adopted.triggers[0];
  assert.equal(watch.source.type, "fs");
  assert.equal(watch.source.path, path.join(dataRoot, "docs"), "an installed daemon home resolves its parent app data directory");
  assert.deepEqual(watch.source.extensions, [".md"], "the watcher is Markdown-only after daemon normalization");
  assert.equal(watch.source.attachFiles, undefined, "file bodies are never inlined automatically");
  assert.equal(watch.guard.debounceMs, 5000);
  assert.equal(watch.target.personaId, "docs-notes");
  assert.equal(watch.target.agent, "pi");
  assert.equal(watch.target.runtimeMode, "auto-accept-edits");
  assert.ok(fs.existsSync(path.join(dataRoot, "docs")), "the default docs folder is materialized");
  assert.ok(fs.readFileSync(path.join(home, "personas", "docs-notes", "PERSONA.md"), "utf8").includes("DocOrb"));
  const manifest = JSON.parse(fs.readFileSync(path.join(home, "personas", "docs-notes", "persona.json"), "utf8"));
  assert.equal(manifest.presetId, "docs-notes");
  assert.ok(manifest.rosterCapability.includes("Cross-document"));

  const docs = path.join(dataRoot, "docs");
  fs.rmSync(docs, { recursive: true, force: true });
  const explicitDefault = await ctrl.call("persona_adopt_preset", {
    input: { presetId: "docs-notes", name: "笔记整理", agentId: "pi", config: { docsFolder: docs } },
  });
  assert.equal(explicitDefault.session.personaId, "docs-notes-2");
  assert.equal(fs.existsSync(docs), true, "an explicit built-in docs path is still created on first run");

  const custom = path.join(home, "vault");
  fs.mkdirSync(custom);
  const second = await ctrl.call("persona_adopt_preset", {
    input: { presetId: "docs-notes", name: "Vault Notes", agentId: "pi", config: { docsFolder: custom } },
  });
  assert.equal(second.triggers[0].source.path, custom);
});
