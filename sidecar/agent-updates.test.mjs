import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { tempDir } from "../tests/node-temp.mjs";
import {
  AGENT_UPDATES_TTL_MS,
  checkAgentUpdates,
  compareSemver,
  detectInstallChannel,
  extractSemver,
  isUpdateAvailable,
  readUpdateState,
  sanitizeLogLine,
  skipAgentUpdateVersion,
  upgradeAgentCli,
} from "./agent-updates.mjs";

// Unit tests for external agent CLI update detection, realpath install-channel
// recognition, throttle/skip persistence, offline silence, and safe upgrades:
//
//   node --test sidecar/agent-updates.test.mjs

test("extractSemver, compareSemver, and isUpdateAvailable follow strict SemVer 2.0.0", () => {
  assert.equal(extractSemver("codex-cli 0.171.0"), "0.171.0");
  assert.equal(extractSemver("2.1.37 (Claude Code)"), "2.1.37");
  assert.equal(extractSemver("v1.2.3-beta.2+sha.abcdef"), "1.2.3-beta.2");
  assert.equal(extractSemver("not-a-version"), undefined);

  assert.equal(compareSemver("0.9.9", "0.10.0"), -1);
  assert.equal(compareSemver("1.2.3", "1.2.3"), 0);
  assert.equal(compareSemver("2.0.0", "1.99.99"), 1);
  assert.equal(compareSemver("1.0.0-alpha.2", "1.0.0-alpha.10"), -1);
  assert.equal(compareSemver("1.0.0-alpha.10", "1.0.0-beta.1"), -1);
  assert.equal(compareSemver("1.0.0-rc.1", "1.0.0"), -1);
  assert.equal(compareSemver("1.0.0", "1.0.0-rc.1"), 1);
  assert.equal(compareSemver("bad", "1.0.0"), null);

  assert.equal(isUpdateAvailable("0.171.0", "0.172.0"), true);
  assert.equal(isUpdateAvailable("0.172.0", "0.172.0"), false);
  assert.equal(isUpdateAvailable("0.173.0", "0.172.0"), false);
  // Never nudge stable users onto prereleases.
  assert.equal(isUpdateAvailable("1.0.0", "1.1.0-rc.1"), false);
  assert.equal(isUpdateAvailable("1.1.0-rc.1", "1.1.0-rc.2"), true);
  assert.equal(isUpdateAvailable("1.1.0-rc.1", "1.1.0"), true);
  assert.equal(isUpdateAvailable("custom-dev-build", "1.0.0"), false);
});

test("detectInstallChannel accurately classifies brew, npm, pnpm, bun, nvm, volta, fnm, mise, native, nix, and unknown via realpath", () => {
  const resolveMock = (name) => `/mock/tools/${name}`;
  const fakeFs = (realMap, files = {}) => ({
    realpathSync: (p) => realMap[p] ?? p,
    existsSync: (p) => p in files,
    readFileSync: (p) => files[p],
  });

  // 1. Homebrew formula
  const brewFormula = detectInstallChannel({
    agentId: "codex",
    binaryPath: "/opt/homebrew/bin/codex",
    fsImpl: fakeFs({ "/opt/homebrew/bin/codex": "/opt/homebrew/Cellar/codex/0.171.0/bin/codex" }),
    resolveBinaryImpl: resolveMock,
  });
  assert.equal(brewFormula.channel, "homebrew");
  assert.equal(brewFormula.confidence, "high");
  assert.equal(brewFormula.canAutoUpgrade, true);
  assert.deepEqual(brewFormula.execArgs, ["upgrade", "codex"]);
  assert.equal(brewFormula.upgradeCommand, "brew upgrade codex");

  // 2. Homebrew cask
  const brewCask = detectInstallChannel({
    agentId: "claude",
    binaryPath: "/opt/homebrew/bin/claude",
    fsImpl: fakeFs({ "/opt/homebrew/bin/claude": "/opt/homebrew/Caskroom/claude-code/2.1.30/claude" }),
    resolveBinaryImpl: resolveMock,
  });
  assert.equal(brewCask.channel, "homebrew");
  assert.equal(brewCask.canAutoUpgrade, true);
  assert.deepEqual(brewCask.execArgs, ["upgrade", "--cask", "claude-code"]);

  // 3. npm global + package.json metadata (including Pi's --ignore-scripts flag)
  const npmPi = detectInstallChannel({
    agentId: "pi",
    binaryPath: "/usr/local/bin/pi",
    fsImpl: fakeFs(
      { "/usr/local/bin/pi": "/usr/local/lib/node_modules/@earendil-works/pi-coding-agent/bin/pi.js" },
      { "/usr/local/lib/node_modules/@earendil-works/pi-coding-agent/package.json": JSON.stringify({ name: "@earendil-works/pi-coding-agent" }) },
    ),
    resolveBinaryImpl: resolveMock,
  });
  assert.equal(npmPi.channel, "npm");
  assert.equal(npmPi.canAutoUpgrade, true);
  assert.deepEqual(npmPi.execArgs, ["install", "-g", "--ignore-scripts", "@earendil-works/pi-coding-agent@latest"]);

  // 4. pnpm global
  const pnpmCodex = detectInstallChannel({
    agentId: "codex",
    binaryPath: "/Users/dev/.local/share/pnpm/codex",
    fsImpl: fakeFs({
      "/Users/dev/.local/share/pnpm/codex": "/Users/dev/.local/share/pnpm/global/5/node_modules/@openai/codex/bin/codex.js",
    }),
    resolveBinaryImpl: resolveMock,
  });
  assert.equal(pnpmCodex.channel, "pnpm");
  assert.equal(pnpmCodex.canAutoUpgrade, true);
  assert.deepEqual(pnpmCodex.execArgs, ["add", "-g", "@openai/codex@latest"]);

  // 5. Bun global
  const bunGemini = detectInstallChannel({
    agentId: "gemini",
    binaryPath: "/Users/dev/.bun/bin/gemini",
    fsImpl: fakeFs({
      "/Users/dev/.bun/bin/gemini": "/Users/dev/.bun/install/global/node_modules/@google/gemini-cli/dist/index.js",
    }),
    resolveBinaryImpl: resolveMock,
  });
  assert.equal(bunGemini.channel, "bun");
  assert.equal(bunGemini.canAutoUpgrade, true);
  assert.deepEqual(bunGemini.execArgs, ["add", "-g", "@google/gemini-cli@latest"]);

  // 6. nvm — prefers sibling npm inside the exact same node version directory
  const nvmCodex = detectInstallChannel({
    agentId: "codex",
    binaryPath: "/Users/dev/.nvm/versions/node/v22.14.0/bin/codex",
    fsImpl: fakeFs(
      {
        "/Users/dev/.nvm/versions/node/v22.14.0/bin/codex":
          "/Users/dev/.nvm/versions/node/v22.14.0/lib/node_modules/@openai/codex/bin/codex.js",
      },
      { "/Users/dev/.nvm/versions/node/v22.14.0/bin/npm": "#!/bin/sh\n" },
    ),
    resolveBinaryImpl: resolveMock,
  });
  assert.equal(nvmCodex.channel, "nvm");
  assert.equal(nvmCodex.canAutoUpgrade, true);
  assert.equal(nvmCodex.execBin, "/Users/dev/.nvm/versions/node/v22.14.0/bin/npm");

  // 7. Volta
  const voltaClaude = detectInstallChannel({
    agentId: "claude",
    binaryPath: "/Users/dev/.volta/bin/claude",
    fsImpl: fakeFs({ "/Users/dev/.volta/bin/claude": "/Users/dev/.volta/bin/volta-shim" }),
    resolveBinaryImpl: resolveMock,
  });
  assert.equal(voltaClaude.channel, "volta");
  assert.equal(voltaClaude.canAutoUpgrade, true);
  assert.deepEqual(voltaClaude.execArgs, ["install", "@anthropic-ai/claude-code@latest"]);

  // 8. fnm & mise
  const fnmCodex = detectInstallChannel({
    agentId: "codex",
    binaryPath: "/Users/dev/.fnm/node-versions/v22.0.0/installation/bin/codex",
    fsImpl: fakeFs({
      "/Users/dev/.fnm/node-versions/v22.0.0/installation/bin/codex":
        "/Users/dev/.fnm/node-versions/v22.0.0/installation/lib/node_modules/@openai/codex/bin/codex.js",
    }),
    resolveBinaryImpl: resolveMock,
  });
  assert.equal(fnmCodex.channel, "fnm");
  assert.equal(fnmCodex.canAutoUpgrade, true);

  const miseCodex = detectInstallChannel({
    agentId: "codex",
    binaryPath: "/Users/dev/.local/share/mise/installs/node/22.0.0/bin/codex",
    fsImpl: fakeFs({
      "/Users/dev/.local/share/mise/installs/node/22.0.0/bin/codex":
        "/Users/dev/.local/share/mise/installs/node/22.0.0/lib/node_modules/@openai/codex/bin/codex.js",
    }),
    resolveBinaryImpl: resolveMock,
  });
  assert.equal(miseCodex.channel, "mise");
  assert.equal(miseCodex.canAutoUpgrade, true);

  // 9. Native self-updater (Claude Code native binary)
  const nativeClaude = detectInstallChannel({
    agentId: "claude",
    home: "/Users/dev",
    binaryPath: "/Users/dev/.local/bin/claude",
    fsImpl: fakeFs({ "/Users/dev/.local/bin/claude": "/Users/dev/.local/share/claude/versions/2.1.30" }),
    resolveBinaryImpl: resolveMock,
  });
  assert.equal(nativeClaude.channel, "native");
  assert.equal(nativeClaude.canAutoUpgrade, true);
  assert.equal(nativeClaude.execBin, "/Users/dev/.local/bin/claude");
  assert.deepEqual(nativeClaude.execArgs, ["update"]);

  // 10. Nix store — never auto-upgradable
  const nixCodex = detectInstallChannel({
    agentId: "codex",
    binaryPath: "/Users/dev/.nix-profile/bin/codex",
    fsImpl: fakeFs({ "/Users/dev/.nix-profile/bin/codex": "/nix/store/abc123-codex-0.171.0/bin/codex" }),
    resolveBinaryImpl: resolveMock,
  });
  assert.equal(nixCodex.channel, "nix");
  assert.equal(nixCodex.confidence, "low");
  assert.equal(nixCodex.canAutoUpgrade, false);

  // 11. Unknown custom build path — graceful fallback
  const unknownCodex = detectInstallChannel({
    agentId: "codex",
    binaryPath: "/Users/dev/src/codex/target/release/codex",
    fsImpl: fakeFs({}),
    resolveBinaryImpl: resolveMock,
  });
  assert.equal(unknownCodex.channel, "unknown");
  assert.equal(unknownCodex.confidence, "low");
  assert.equal(unknownCodex.canAutoUpgrade, false);
  assert.equal(unknownCodex.upgradeCommand, "npm install -g @openai/codex@latest");
  assert.equal(unknownCodex.releaseUrl, "https://github.com/openai/codex/releases");
});

test("checkAgentUpdates ignores disabled/uninstalled/custom engines, throttles via persisted cache, persists skippedVersion, and stays silent offline", async () => {
  const dir = tempDir("pipi-agent-updates-");
  const stateFile = path.join(dir, "agent-updates.json");
  const fetchedUrls = [];
  const remoteVersions = {
    "@openai/codex": "0.172.0",
    "@anthropic-ai/claude-code": "2.1.310",
  };
  const fetchImpl = async (url) => {
    fetchedUrls.push(String(url));
    const match = /registry\.npmjs\.org\/([^/]+)\/latest$/.exec(String(url));
    const pkg = match ? decodeURIComponent(match[1]) : "";
    const version = remoteVersions[pkg];
    if (!version) return { ok: false, status: 404, headers: { get: () => null }, text: async () => "{}" };
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => JSON.stringify({ version }),
    };
  };
  const fakeFs = {
    realpathSync: (p) => (p.includes("codex") ? "/opt/homebrew/Cellar/codex/0.171.0/bin/codex" : p),
    existsSync: () => false,
    readFileSync: () => "",
  };
  const agents = [
    { id: "codex", name: "Codex", available: true, enabled: true, binaryPath: "/opt/homebrew/bin/codex", version: "codex-cli 0.171.0" },
    // Disabled engine: MUST NOT be queried
    { id: "claude", name: "Claude Code", available: true, enabled: false, binaryPath: "/Users/dev/.local/bin/claude", version: "2.1.300" },
    // Uninstalled engine: MUST NOT be queried
    { id: "gemini", name: "Gemini CLI", available: false, enabled: true },
    // Custom ACP engine: MUST NOT be queried
    { id: "custom-1", name: "My ACP", available: true, enabled: true, isCustom: true, binaryPath: "/usr/local/bin/my-acp", version: "1.0.0" },
  ];

  const t0 = 1_700_000_000_000;
  const first = await checkAgentUpdates({
    agents,
    force: false,
    now: t0,
    stateFile,
    fetchImpl,
    fsImpl: fakeFs,
    resolveBinaryImpl: (n) => `/opt/homebrew/bin/${n}`,
  });
  assert.equal(first.ok, true);
  assert.equal(first.cached, false);
  assert.equal(fetchedUrls.length, 1, "only installed & enabled codex should be queried");
  assert.match(fetchedUrls[0], /openai%2fcodex\/latest/i);
  assert.equal(first.updates.length, 1);
  assert.equal(first.updates[0].agentId, "codex");
  assert.equal(first.updates[0].updateAvailable, true);
  assert.equal(first.updates[0].latestVersion, "0.172.0");

  // File mode is owner-only 0o600 on POSIX.
  if (process.platform !== "win32") {
    const mode = fs.statSync(stateFile).mode & 0o777;
    assert.equal(mode, 0o600);
  }

  // Within TTL (1 hour later): served from cache without hitting the network.
  fetchedUrls.length = 0;
  const second = await checkAgentUpdates({
    agents,
    force: false,
    now: t0 + 3_600_000,
    stateFile,
    fetchImpl,
    fsImpl: fakeFs,
    resolveBinaryImpl: (n) => `/opt/homebrew/bin/${n}`,
  });
  assert.equal(second.cached, true);
  assert.equal(fetchedUrls.length, 0);
  assert.equal(second.updates[0].updateAvailable, true);

  // Skip version 0.172.0 and verify persistence.
  const skipRes = await skipAgentUpdateVersion({ agentId: "codex", version: "0.172.0", stateFile });
  assert.equal(skipRes.ok, true);
  const persisted = await readUpdateState(stateFile);
  assert.equal(persisted.skippedVersions.codex, "0.172.0");

  const afterSkip = await checkAgentUpdates({
    agents,
    force: false,
    now: t0 + 7_200_000,
    stateFile,
    fetchImpl,
    fsImpl: fakeFs,
    resolveBinaryImpl: (n) => `/opt/homebrew/bin/${n}`,
  });
  assert.equal(afterSkip.updates[0].skipped, true);

  // Once a newer version (0.173.0) arrives after TTL, skip no longer suppresses it.
  remoteVersions["@openai/codex"] = "0.173.0";
  const afterNewRelease = await checkAgentUpdates({
    agents,
    force: false,
    now: t0 + AGENT_UPDATES_TTL_MS + 1000,
    stateFile,
    fetchImpl,
    fsImpl: fakeFs,
    resolveBinaryImpl: (n) => `/opt/homebrew/bin/${n}`,
  });
  assert.equal(afterNewRelease.cached, false);
  assert.equal(afterNewRelease.updates[0].latestVersion, "0.173.0");
  assert.equal(afterNewRelease.updates[0].skipped, false);

  // Offline / network failure stays completely silent and never throws.
  const offlineStateFile = path.join(dir, "offline-updates.json");
  const offline = await checkAgentUpdates({
    agents,
    force: true,
    now: t0,
    stateFile: offlineStateFile,
    fetchImpl: async () => {
      throw new Error("ENOTFOUND registry.npmjs.org");
    },
    fsImpl: fakeFs,
    resolveBinaryImpl: (n) => `/opt/homebrew/bin/${n}`,
  });
  assert.equal(offline.ok, true);
  assert.deepEqual(offline.updates, []);
});

test("upgradeAgentCli streams sanitized progress, verifies fresh version, refuses low-confidence channels, and degrades cleanly on failure", async () => {
  const dir = tempDir("pipi-agent-upgrade-");
  const stateFile = path.join(dir, "agent-updates.json");

  const makeMockSpawn = (exitCode, chunks) => {
    const calls = [];
    const spawnImpl = (bin, args, opts) => {
      calls.push({ bin, args, opts });
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      queueMicrotask(() => {
        for (const chunk of chunks) child.stdout.emit("data", chunk);
        child.stdout.emit("end");
        child.stderr.emit("end");
        child.emit("close", exitCode, null);
      });
      return child;
    };
    return { spawnImpl, calls };
  };

  // 1. High-confidence Homebrew upgrade succeeds, strips ANSI, uses shell: false, and re-probes fresh version.
  const progressEvents = [];
  const { spawnImpl, calls } = makeMockSpawn(0, ["\u001b[32m==> Upgrading codex\u001b[0m\n", "Installed 0.172.0\n"]);
  const okRes = await upgradeAgentCli({
    agentId: "codex",
    binaryPath: "/opt/homebrew/bin/codex",
    currentVersion: "0.171.0",
    latestVersion: "0.172.0",
    stateFile,
    onProgress: (ev) => progressEvents.push(ev),
    spawnImpl,
    readVersionImpl: async () => "codex-cli 0.172.0",
    fsImpl: { realpathSync: () => "/opt/homebrew/Cellar/codex/0.171.0/bin/codex", existsSync: () => false, readFileSync: () => "" },
    resolveBinaryImpl: () => "/opt/homebrew/bin/brew",
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.updated, true);
  assert.equal(okRes.newVersion, "0.172.0");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.shell, false);
  assert.deepEqual(calls[0].args, ["upgrade", "codex"]);
  assert.ok(okRes.logs.includes("==> Upgrading codex"));
  assert.ok(progressEvents.some((e) => e.phase === "verifying"));
  assert.ok(progressEvents.some((e) => e.phase === "done" && e.newVersion === "0.172.0"));

  // 2. Low-confidence custom path refuses to spawn and returns copyable fallback command.
  const neverSpawn = () => {
    throw new Error("spawn must never be called for unknown channel");
  };
  const manualRes = await upgradeAgentCli({
    agentId: "codex",
    binaryPath: "/Users/dev/custom/bin/codex",
    currentVersion: "0.171.0",
    latestVersion: "0.172.0",
    stateFile,
    spawnImpl: neverSpawn,
    fsImpl: { realpathSync: (p) => p, existsSync: () => false, readFileSync: () => "" },
    resolveBinaryImpl: () => "/opt/homebrew/bin/brew",
  });
  assert.equal(manualRes.ok, false);
  assert.equal(manualRes.channel, "unknown");
  assert.equal(manualRes.fallbackCommand, "npm install -g @openai/codex@latest");
  assert.equal(manualRes.releaseUrl, "https://github.com/openai/codex/releases");

  // 3. Non-zero exit degrades gracefully with error, logs, and fallbackCommand.
  const failMock = makeMockSpawn(1, ["EACCES: permission denied\n"]);
  const failRes = await upgradeAgentCli({
    agentId: "codex",
    binaryPath: "/usr/local/bin/codex",
    currentVersion: "0.171.0",
    latestVersion: "0.172.0",
    stateFile,
    spawnImpl: failMock.spawnImpl,
    fsImpl: {
      realpathSync: () => "/usr/local/lib/node_modules/@openai/codex/bin/codex.js",
      existsSync: () => false,
      readFileSync: () => "",
    },
    resolveBinaryImpl: () => "/usr/local/bin/npm",
  });
  assert.equal(failRes.ok, false);
  assert.match(failRes.error || "", /exited with code 1/);
  assert.equal(failRes.fallbackCommand, "npm install -g @openai/codex@latest");
  assert.ok(failRes.logs.includes("EACCES: permission denied"));

  // Log sanitizer strips ANSI escapes and control bytes.
  assert.equal(sanitizeLogLine("\u001b[1;31merror\u001b[0m\u0007 text  "), "error text");
});
