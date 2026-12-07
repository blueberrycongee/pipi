import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { tempDir } from "../tests/node-temp.mjs";
import { cliShimScript, installPipiCli, isPipiCliShim, purgePipiData, uninstallPipiCli } from "./cli-install.mjs";
import { defaultPipiAppDataDir, defaultPipiDaemonHome, externalSessionsBase, externalSessionsDir, legacyExternalSessionsDir, pipiStateDir } from "./env-paths.mjs";
import { createExternalAgentSession } from "./external-agent.mjs";
import { listSessionsForCwds } from "./list-sessions-core.mjs";
import { indexEntry, indexPath, loadIndex, saveIndex } from "./session-index.mjs";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STATS_SCRIPT = path.join(__dirname, "usage-stats.mjs");
const CLI_SCRIPT = path.join(__dirname, "pipi-cli.mjs");
const DAEMON_SCRIPT = path.join(__dirname, "pipi-daemon.mjs");

function writeJsonl(file, records) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${records.map((r) => JSON.stringify(r)).join("\n")}\n`);
  return file;
}

function withCleanEnv(t, overrides = {}) {
  const keys = ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_DATA_HOME", "PIPI_HOME", "PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  t.after(() => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
}

test("fresh-install hygiene: caches and external sessions live inside dev.pipi.app/PIPI_HOME and NEVER create ~/.pi", async (t) => {
  const fakeHome = tempDir("pipi-fresh-home-");
  const workDir = path.join(fakeHome, "project");
  fs.mkdirSync(workDir, { recursive: true });
  withCleanEnv(t, { HOME: fakeHome, USERPROFILE: fakeHome, XDG_DATA_HOME: path.join(fakeHome, ".local", "share") });

  const expectedDefaultHome = defaultPipiDaemonHome();
  assert.ok(expectedDefaultHome.includes("dev.pipi.app"), "default daemon home lives inside dev.pipi.app");
  assert.equal(pipiStateDir(), expectedDefaultHome);
  assert.equal(externalSessionsBase(), path.join(expectedDefaultHome, "external-sessions"));
  assert.ok(!externalSessionsDir(workDir).includes(`${path.sep}.pi${path.sep}`));

  // 1. Write an external session transcript via the real bridge helper
  const records = [];
  const session = createExternalAgentSession(
    { cwd: workDir, agentId: "claude", driver: "test", runtimeMode: "full-access" },
    { emit: (rec) => records.push(rec), onStderr: () => {}, onExit: () => {} },
  );
  t.after(() => session.close());
  session.handleLine(
    JSON.stringify({
      type: "present_media",
      payload: { items: [{ path: path.join(workDir, "demo.mp4"), name: "demo.mp4" }] },
    }),
  );
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline && !records.some((r) => r.type === "pipi_session_file")) {
    await new Promise((r) => setTimeout(r, 15));
  }
  const fileRec = records.find((r) => r.type === "pipi_session_file");
  assert.ok(fileRec?.file, "external session persisted a transcript");
  assert.ok(fileRec.file.startsWith(path.join(expectedDefaultHome, "external-sessions")), `transcript lives under dev.pipi.app, got ${fileRec.file}`);

  // 2. Load/index/save session index
  const idx = await loadIndex();
  const entry = await indexEntry(idx, fileRec.file);
  assert.ok(entry);
  await saveIndex(idx);
  assert.ok(indexPath().startsWith(expectedDefaultHome), "session index lives inside dev.pipi.app");

  // 3. Run login path cache + probe cache in a clean child process
  const probeScript = `
    import fs from "node:fs";
    import { expandedPathEnv, pipiStateDir } from ${JSON.stringify(path.join(__dirname, "env-paths.mjs"))};
    import { versionFor } from ${JSON.stringify(path.join(__dirname, "probe-agents-core.mjs"))};
    expandedPathEnv();
    await versionFor(process.execPath);
    console.log(JSON.stringify({ stateDir: pipiStateDir(), piExists: fs.existsSync(${JSON.stringify(path.join(fakeHome, ".pi"))}) }));
  `;
  const { stdout } = await execFileAsync(process.execPath, ["--input-type=module", "-e", probeScript], {
    env: {
      PATH: process.env.PATH,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      XDG_DATA_HOME: path.join(fakeHome, ".local", "share"),
      SHELL: process.env.SHELL || "/bin/sh",
    },
  });
  const childResult = JSON.parse(stdout.trim());
  assert.equal(childResult.stateDir, expectedDefaultHome);
  assert.equal(childResult.piExists, false, "~/.pi must NEVER be created on a fresh install");
  assert.equal(fs.existsSync(path.join(fakeHome, ".pi")), false, "~/.pi still does not exist after all operations");
});

test("backward compatibility: listSessionsForCwds and usage-stats.mjs read BOTH new and legacy external sessions without duplicates", async (t) => {
  const fakeHome = tempDir("pipi-compat-home-");
  const pipiHome = path.join(fakeHome, "custom-pipi-home");
  const workDir = path.join(fakeHome, "repo");
  fs.mkdirSync(workDir, { recursive: true });
  withCleanEnv(t, { HOME: fakeHome, USERPROFILE: fakeHome, PIPI_HOME: pipiHome });

  const newDir = externalSessionsDir(workDir);
  const legacyDir = legacyExternalSessionsDir(workDir);
  assert.notEqual(path.resolve(newDir), path.resolve(legacyDir));

  const newFile = writeJsonl(path.join(newDir, "new-sess.pipi-agent.jsonl"), [
    { type: "pipi_external_session", version: 2, id: "new-sess", agentId: "claude", created: 200, modified: 210, firstMessage: "New location task" },
    { type: "message", message: { role: "user", timestamp: 205, content: "New location task" } },
    { type: "message", message: { role: "assistant", timestamp: 210, content: [{ type: "text", text: "done" }], usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150, cost: { total: 0.01 } } } },
  ]);
  const legacyFile = writeJsonl(path.join(legacyDir, "legacy-sess.pipi-agent.jsonl"), [
    { type: "pipi_external_session", version: 2, id: "legacy-sess", agentId: "codex", created: 100, modified: 110, firstMessage: "Legacy location task" },
    { type: "message", message: { role: "user", timestamp: 105, content: "Legacy location task" } },
    { type: "message", message: { role: "assistant", timestamp: 110, content: [{ type: "text", text: "old done" }], usage: { input: 200, output: 30, cacheRead: 0, cacheWrite: 0, totalTokens: 230, cost: { total: 0.02 } } } },
  ]);

  const idx = await loadIndex();
  const listed = await listSessionsForCwds([workDir], idx);
  assert.equal(listed.length, 2, "both new and legacy external sessions are listed");
  assert.deepEqual(listed.map((s) => s.id), ["new-sess", "legacy-sess"]);
  assert.deepEqual(listed.map((s) => s.path), [newFile, legacyFile]);

  const { stdout } = await execFileAsync(process.execPath, [STATS_SCRIPT], {
    env: { PATH: process.env.PATH, HOME: fakeHome, USERPROFILE: fakeHome, PIPI_HOME: pipiHome },
  });
  const stats = JSON.parse(stdout);
  assert.equal(stats.totals.sessions, 2, "usage-stats counts both new and legacy sessions without duplicates");
  assert.equal(stats.totals.total, 380);
  assert.ok(Math.abs(stats.totals.cost - 0.03) < 1e-9);
});

test("uninstallPipiCli and purgePipiData remove only verified pipi shims and pipi-owned data, preserving non-pipi files", async (t) => {
  // Verify shim signature detection on both POSIX and Windows templates + rejection of unrelated scripts.
  assert.equal(isPipiCliShim(cliShimScript({ nodePath: "/usr/bin/node", cliPath: "/app/pipi-cli.mjs", home: "/tmp/h", platform: "darwin" })), true);
  assert.equal(isPipiCliShim(cliShimScript({ nodePath: "C:\\node.exe", cliPath: "C:\\app\\pipi-cli.mjs", home: "C:\\h", platform: "win32" })), true);
  assert.equal(isPipiCliShim("#!/bin/sh\necho unrelated binary\n"), false);
  assert.equal(isPipiCliShim("ELF binary garbage"), false);

  // Case A: unrelated ~/.local/bin/pipi is NEVER deleted
  const homeA = tempDir("pipi-uninstall-foreign-");
  const foreignBin = path.join(homeA, ".local", "bin", "pipi");
  fs.mkdirSync(path.dirname(foreignBin), { recursive: true });
  fs.writeFileSync(foreignBin, "#!/bin/sh\necho my own pipi tool\n", { mode: 0o755 });
  const foreignRes = await uninstallPipiCli({ platform: "darwin", env: { HOME: homeA } });
  assert.deepEqual(foreignRes.removed, []);
  assert.equal(foreignRes.skipped.length, 1);
  assert.equal(foreignRes.skipped[0].path, foreignBin);
  assert.equal(fs.existsSync(foreignBin), true, "unrelated binary must stay untouched");

  // Case B: real shim + pipi data + ~/.pi/agent containing BOTH legacy pipi caches AND real Pi user files
  const homeB = tempDir("pipi-uninstall-mixed-");
  const appDataB = defaultPipiAppDataDir(process.platform, { HOME: homeB, USERPROFILE: homeB, XDG_DATA_HOME: path.join(homeB, ".local", "share") });
  const daemonHomeB = path.join(appDataB, "daemon");
  fs.mkdirSync(daemonHomeB, { recursive: true });
  fs.writeFileSync(path.join(daemonHomeB, "sessions.jsonl"), "{}\n");

  const installed = await installPipiCli({
    home: daemonHomeB,
    cliPath: CLI_SCRIPT,
    platform: process.platform,
    env: { HOME: homeB, USERPROFILE: homeB, PATH: "" },
  });
  assert.equal(fs.existsSync(installed.path), true);

  const piAgentDir = path.join(homeB, ".pi", "agent");
  const piAuth = path.join(piAgentDir, "auth.json");
  const piSession = path.join(piAgentDir, "sessions", "--repo--", "keep.jsonl");
  const legacyCache = path.join(piAgentDir, "pipi-path-cache.json");
  const legacyIdx = path.join(piAgentDir, "pipi-session-index.json");
  const legacyDelta = path.join(piAgentDir, "pipi-session-index.delta.jsonl");
  const legacyProbe = path.join(piAgentDir, "pipi-probe-cache.json");
  const legacyExt = path.join(piAgentDir, "pipi-external-sessions", "repo-abc", "old.pipi-agent.jsonl");
  fs.mkdirSync(path.dirname(piSession), { recursive: true });
  fs.mkdirSync(path.dirname(legacyExt), { recursive: true });
  fs.writeFileSync(piAuth, '{"anthropic":"secret"}');
  fs.writeFileSync(piSession, "{}\n");
  fs.writeFileSync(legacyCache, "{}");
  fs.writeFileSync(legacyIdx, "{}");
  fs.writeFileSync(legacyDelta, "");
  fs.writeFileSync(legacyProbe, "{}");
  fs.writeFileSync(legacyExt, "{}\n");

  // 1. CLI dry-run previews everything without deleting anything
  const dryOut = await execFileAsync(process.execPath, [CLI_SCRIPT, "uninstall", "--purge-data", "--dry-run", "--json"], {
    env: { PATH: process.env.PATH, HOME: homeB, USERPROFILE: homeB, XDG_DATA_HOME: path.join(homeB, ".local", "share") },
  });
  const dryJson = JSON.parse(dryOut.stdout);
  assert.equal(dryJson.dryRun, true);
  assert.deepEqual(dryJson.cli.wouldRemove, [installed.path]);
  assert.ok(dryJson.data.wouldRemove.includes(appDataB));
  assert.ok(dryJson.data.wouldRemove.includes(legacyCache));
  const legacyExtDir = path.join(piAgentDir, "pipi-external-sessions");
  assert.ok(dryJson.data.wouldRemove.includes(legacyExtDir));
  assert.ok(!dryJson.data.wouldRemove.includes(piAuth));
  assert.ok(!dryJson.data.wouldRemove.includes(piAgentDir), "non-empty ~/.pi/agent is NOT in pruneIfEmpty");
  assert.equal(fs.existsSync(installed.path), true, "dry-run leaves shim intact");
  assert.equal(fs.existsSync(appDataB), true, "dry-run leaves appData intact");

  // 2. Plain `pipi uninstall` (without --purge-data) removes ONLY the shim
  const shimOnlyOut = await execFileAsync(process.execPath, [CLI_SCRIPT, "uninstall", "--json"], {
    env: { PATH: process.env.PATH, HOME: homeB, USERPROFILE: homeB, XDG_DATA_HOME: path.join(homeB, ".local", "share") },
  });
  const shimOnlyJson = JSON.parse(shimOnlyOut.stdout);
  assert.deepEqual(shimOnlyJson.cli.removed, [installed.path]);
  assert.equal(shimOnlyJson.data, undefined);
  assert.equal(fs.existsSync(installed.path), false);
  assert.equal(fs.existsSync(appDataB), true, "plain uninstall keeps appData");
  assert.equal(fs.existsSync(legacyExt), true, "plain uninstall keeps legacy external sessions");

  // 3. `pipi uninstall --purge-data` removes pipi data + legacy pipi caches/external-sessions, keeping Pi's auth.json & sessions/
  const purgeOut = await execFileAsync(process.execPath, [CLI_SCRIPT, "uninstall", "--purge-data", "--json"], {
    env: { PATH: process.env.PATH, HOME: homeB, USERPROFILE: homeB, XDG_DATA_HOME: path.join(homeB, ".local", "share") },
  });
  const purgeJson = JSON.parse(purgeOut.stdout);
  assert.ok(purgeJson.data.removed.includes(appDataB));
  assert.equal(fs.existsSync(appDataB), false, "dev.pipi.app removed");
  assert.equal(fs.existsSync(legacyCache), false);
  assert.equal(fs.existsSync(legacyIdx), false);
  assert.equal(fs.existsSync(legacyDelta), false);
  assert.equal(fs.existsSync(legacyProbe), false);
  assert.equal(fs.existsSync(legacyExt), false);
  assert.equal(fs.existsSync(piAuth), true, "~/.pi/agent/auth.json MUST NEVER be deleted");
  assert.equal(fs.existsSync(piSession), true, "~/.pi/agent/sessions/ MUST NEVER be deleted");

  // Case C: when ~/.pi/agent only contained legacy pipi caches, purgePipiData prunes empty ~/.pi/agent and ~/.pi cleanly
  const homeC = tempDir("pipi-uninstall-empty-pi-");
  const legacyOnly = path.join(homeC, ".pi", "agent", "pipi-path-cache.json");
  fs.mkdirSync(path.dirname(legacyOnly), { recursive: true });
  fs.writeFileSync(legacyOnly, "{}");
  const resC = await purgePipiData({ platform: process.platform, env: { HOME: homeC, USERPROFILE: homeC } });
  assert.ok(resC.removed.includes(legacyOnly));
  assert.equal(fs.existsSync(path.join(homeC, ".pi")), false, "empty ~/.pi/agent and ~/.pi pruned cleanly");
});

test("pipi uninstall --purge-data stops a running daemon cleanly before removing its data directory", async (t) => {
  const fakeHome = tempDir("pipi-uninstall-live-daemon-");
  const appData = defaultPipiAppDataDir(process.platform, { HOME: fakeHome, USERPROFILE: fakeHome, XDG_DATA_HOME: path.join(fakeHome, ".local", "share") });
  const daemonDir = path.join(appData, "daemon");
  fs.mkdirSync(daemonDir, { recursive: true });

  const daemon = spawn(process.execPath, [DAEMON_SCRIPT, "--home", daemonDir], {
    env: {
      PATH: process.env.PATH,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      XDG_DATA_HOME: path.join(fakeHome, ".local", "share"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => {
    if (daemon.exitCode === null) daemon.kill("SIGKILL");
  });

  const infoFile = path.join(daemonDir, "daemon.json");
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline && !fs.existsSync(infoFile)) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(fs.existsSync(infoFile), true, "daemon started and wrote daemon.json");

  const out = await execFileAsync(process.execPath, [CLI_SCRIPT, "uninstall", "--purge-data", "--json"], {
    env: {
      PATH: process.env.PATH,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      XDG_DATA_HOME: path.join(fakeHome, ".local", "share"),
    },
  });
  const parsed = JSON.parse(out.stdout);
  assert.ok(parsed.stoppedDaemons.includes(daemonDir), `live daemon was stopped cleanly: ${JSON.stringify(parsed)}`);
  assert.equal(fs.existsSync(appData), false, "appData directory was removed after daemon stopped");
});
