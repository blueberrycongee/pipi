// External agent CLI update reminder card & Settings → Agents update flow:
//
//   nsh test AgentUpdate.test.tsx
//   nsh test AgentUpdate.test.tsx --target macos
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import type { AgentCliUpdateInfo, AgentHarnessStatus } from "./agents/types";
import {
  _resetAgentCliUpdatesForTests,
  bindAgentCliUpdateHooks,
  checkAgentCliUpdates,
  cliUpdateFor,
  isAgentCliUpdateIgnored,
  reconcileAgentUpdatesWithProbedAgents,
  setAgentCliUpdateIgnored,
  upgradeAgentCli,
  upgradeAllAgentClis,
} from "./store/agent-updates";
import { backend, useBackend } from "./store/backend";
import { setAgentUpdateIgnoredPref } from "./store/prefs";

const OUT = ".nsh/shots/agent-updates";

async function tryShot(app: App, path: string): Promise<void> {
  try {
    await app.screenshot(path);
  } catch (error) {
    if (error instanceof Error && error.message.includes("needs a real platform")) return;
    throw error;
  }
}

const SAMPLE_UPDATES: AgentCliUpdateInfo[] = [
  {
    agentId: "codex",
    agentName: "Codex",
    binaryPath: "/opt/homebrew/bin/codex",
    realPath: "/opt/homebrew/Cellar/codex/0.166.0/bin/codex",
    currentVersion: "0.166.0",
    latestVersion: "0.172.0",
    updateAvailable: true,
    channel: "homebrew",
    channelLabel: "Homebrew",
    confidence: "high",
    canAutoUpgrade: true,
    upgradeCommand: "brew upgrade codex",
    releaseUrl: "https://github.com/openai/codex/releases",
    checkedAt: Date.now() - 60_000,
  },
  {
    agentId: "claude",
    agentName: "Claude Code",
    binaryPath: "/Users/pip/.local/bin/claude",
    realPath: "/Users/pip/.local/share/claude/versions/2.1.302",
    currentVersion: "2.1.302",
    latestVersion: "2.1.320",
    updateAvailable: true,
    channel: "native",
    channelLabel: "Native",
    confidence: "high",
    canAutoUpgrade: true,
    upgradeCommand: "claude update",
    releaseUrl: "https://github.com/anthropics/claude-code/releases",
    checkedAt: Date.now() - 60_000,
  },
];

const MANUAL_ONLY_UPDATE: AgentCliUpdateInfo[] = [
  {
    agentId: "codex",
    agentName: "Codex",
    binaryPath: "/Users/pip/.nix-profile/bin/codex",
    realPath: "/nix/store/abc-codex-0.166.0/bin/codex",
    currentVersion: "0.166.0",
    latestVersion: "0.172.0",
    updateAvailable: true,
    channel: "nix",
    channelLabel: "Nix",
    confidence: "low",
    canAutoUpgrade: false,
    upgradeCommand: "npm install -g @openai/codex@latest",
    releaseUrl: "https://github.com/openai/codex/releases",
    checkedAt: Date.now() - 60_000,
  },
];

test("minimal CLI update island shows icon+version chips only, full details in hover tooltip, and supports ×, Skip, and Update", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    clock: {},
    storage: {
      "harness.scenario": "welcome",
      "harness.agentCliUpdates": JSON.stringify(SAMPLE_UPDATES),
      "harness.agentCliUpdateDelay": "20",
    },
  });

  await app.waitFor("id:agent-update-card");
  const texts = app.texts();
  expect(texts).toContain("CLI updates");
  expect(texts).toContain("0.172.0");
  expect(texts).toContain("2.1.320");
  expect(texts).toContain("Skip");
  expect(texts).toContain("Update all");

  // Stripped clutter: no engine names, no subtitle, no install channel pills, no duplicate Later button.
  expect(texts).not.toContain("Codex");
  expect(texts).not.toContain("Claude Code");
  expect(texts).not.toContain("Homebrew");
  expect(texts).not.toContain("Native installer");
  expect(texts).not.toContain("Detected on your installed and enabled engines");
  expect(texts).not.toContain("v0.166.0 → v0.172.0");
  expect(texts).not.toContain("Later");
  expect(app.count("id:agent-update-card-later")).toBe(0);

  // Hovering an engine chip reveals full details (name · old → new · channel) in its Tooltip.
  await app.hover("id:agent-update-chip-codex");
  await app.wait(800);
  await app.waitFor("text:Codex · v0.166.0 → v0.172.0 · Homebrew");

  await app.hover("id:agent-update-chip-claude");
  await app.wait(800);
  await app.waitFor("text:Claude Code · v2.1.302 → v2.1.320 · Native installer");

  // Non-blocking: user can still type in the composer without dismissing the island.
  await app.type("label:Message", "hello while card is open");
  expect(app.value("label:Message")).toBe("hello while card is open");

  // Clicking × hides the island for this run (replaces duplicate Later button).
  await app.press("id:agent-update-card-close");
  await app.waitUntil(() => app.count("id:agent-update-card") === 0);

  // Reopen single engine with Skip: persists skipped version so the same release never nags again.
  const appSkip = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: {
      "harness.scenario": "welcome",
      "harness.agentCliUpdates": JSON.stringify([SAMPLE_UPDATES[0]]),
      "harness.agentCliUpdateDelay": "20",
    },
  });
  await appSkip.waitFor("id:agent-update-card");
  expect(appSkip.texts()).toContain("CLI update");
  expect(appSkip.texts()).toContain("0.172.0");
  expect(appSkip.texts()).toContain("Update");
  expect(appSkip.texts()).not.toContain("Codex");
  await appSkip.press("id:agent-update-card-skip");
  await appSkip.waitUntil(() => appSkip.count("id:agent-update-card") === 0);

  const savedPrefs = JSON.parse((await appSkip.storage())["pipi.prefs.v1"] ?? "{}") as {
    skippedAgentVersions?: Record<string, string>;
  };
  expect(savedPrefs.skippedAgentVersions?.codex).toBe("0.172.0");

  // Opening again with the same skipped version keeps the card silent.
  const appStillSkipped = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: {
      "harness.scenario": "welcome",
      "pipi.prefs.v1": JSON.stringify({ onboardingCompleted: true, skippedAgentVersions: { codex: "0.172.0" } }),
      "harness.agentCliUpdates": JSON.stringify([SAMPLE_UPDATES[0]]),
      "harness.agentCliUpdateDelay": "20",
    },
  });
  await appStillSkipped.waitFor("text:What are we building?");
  await appStillSkipped.wait(120);
  expect(appStillSkipped.count("id:agent-update-card")).toBe(0);

  // One-click Update keeps card height steady while upgrading, then refreshes version and dismisses.
  const appUpgrade = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    clock: {},
    storage: {
      "harness.scenario": "welcome",
      "harness.agentCliUpdates": JSON.stringify([SAMPLE_UPDATES[0]]),
      "harness.agentCliUpdateDelay": "20",
      "harness.agentCliUpgradeDelay": "400",
    },
  });
  await appUpgrade.waitFor("id:agent-update-card");
  const idleHeight = appUpgrade.layout("id:agent-update-card")!.height;
  await appUpgrade.press("id:agent-update-card-primary");
  await appUpgrade.waitUntil(() => !appUpgrade.texts().includes("CLI update") && appUpgrade.texts().includes("Updating…"));
  const updatingHeight = appUpgrade.layout("id:agent-update-card")!.height;
  expect(Math.abs(updatingHeight - idleHeight)).toBeLessThanOrEqual(1);
  await appUpgrade.wait(450);
  await appUpgrade.waitUntil(() => appUpgrade.count("id:agent-update-card") === 0);
  await appUpgrade.waitFor("text:Codex updated to v0.172.0");
});

test("manual-only channel offers chip click to copy command, full tooltip details, and Open Settings jump", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    clock: {},
    storage: {
      "harness.scenario": "welcome",
      "harness.agentCliUpdates": JSON.stringify(MANUAL_ONLY_UPDATE),
      "harness.agentCliUpdateDelay": "20",
    },
  });

  await app.waitFor("id:agent-update-card");
  expect(app.texts()).toContain("0.172.0");
  expect(app.texts()).toContain("Open Settings");
  expect(app.texts()).not.toContain("Codex");
  expect(app.texts()).not.toContain("Nix");

  // Hover tooltip explains channel and copy action.
  await app.hover("id:agent-update-chip-codex");
  await app.wait(800);
  await app.waitFor("text:Codex · v0.166.0 → v0.172.0 · Nix · Click to copy command");

  // Clicking the manual-only chip copies the command directly.
  await app.press("id:agent-update-chip-codex");
  await app.waitFor("text:Copied");

  // Clicking Open Settings opens Settings → Agents with full manual controls.
  await app.press("id:agent-update-card-primary");
  await app.waitFor("id:agents-auto-update-switch");
});

test("upgrade failure on the floating island surfaces Update failed and Retry cleanly", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: {
      "harness.scenario": "welcome",
      "harness.agentCliUpdates": JSON.stringify([SAMPLE_UPDATES[1]]),
      "harness.agentCliUpgradeFailIds": JSON.stringify(["claude"]),
      "harness.agentCliUpdateDelay": "20",
    },
  });

  await app.waitFor("id:agent-update-card");
  await app.press("id:agent-update-card-primary");
  await app.waitFor("text:Update failed");
  expect(app.texts()).toContain("Retry");
});

test("five or more updates cap inline chips cleanly with a +N Settings pill", async () => {
  const manyUpdates: AgentCliUpdateInfo[] = [
    SAMPLE_UPDATES[0],
    SAMPLE_UPDATES[1],
    {
      ...SAMPLE_UPDATES[0],
      agentId: "pi",
      agentName: "Pi",
      currentVersion: "1.5.0",
      latestVersion: "1.6.2",
    },
    {
      ...SAMPLE_UPDATES[0],
      agentId: "devin",
      agentName: "Devin",
      currentVersion: "0.9.0",
      latestVersion: "0.9.4",
    },
    {
      ...SAMPLE_UPDATES[0],
      agentId: "gemini",
      agentName: "Gemini CLI",
      currentVersion: "0.4.1",
      latestVersion: "0.5.0",
    },
  ];
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: {
      "harness.scenario": "welcome",
      "harness.agents": JSON.stringify(["pi", "claude", "codex", "devin", "gemini"]),
      "harness.agentCliUpdates": JSON.stringify(manyUpdates),
      "harness.agentCliUpdateDelay": "20",
    },
  });

  await app.waitFor("id:agent-update-card");
  expect(app.count("id:agent-update-card-more")).toBe(1);
  expect(app.count("id:agent-update-card-more >> text:+2")).toBe(1);
  await app.press("id:agent-update-card-more");
  await app.waitFor("id:agents-auto-update-switch");
});

test("Settings → Agents provides manual check, auto-check switch, inline updates, and failure fallback", async () => {
  // 1. Auto-check disabled: no automatic network check on boot; manual Check now finds updates.
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: {
      "harness.scenario": "welcome",
      "harness.settings": "agents",
      "pipi.prefs.v1": JSON.stringify({ onboardingCompleted: true, agentAutoUpdateCheck: false }),
      "harness.agentCliUpdates": JSON.stringify(SAMPLE_UPDATES),
      "harness.agentCliUpgradeFailIds": JSON.stringify(["claude"]),
      "harness.agentCliUpdateDelay": "20",
    },
  });

  await app.waitFor("id:agents-auto-update-switch");
  await app.wait(120);
  const statsBefore = JSON.parse((await app.storage())["harness.agentCliUpdatesStats"] ?? '{"checkCalls":0}') as {
    checkCalls: number;
  };
  expect(statsBefore.checkCalls).toBe(0);

  // Manual check triggers checkAgentCliUpdates and surfaces inline version badges + Update all.
  await app.press("id:agents-check-updates-now");
  await app.waitFor("id:agent-update-badge-codex");
  expect(app.texts()).toContain("→ v0.172.0");
  expect(app.texts()).toContain("→ v2.1.320");
  expect(app.count("id:agents-update-all")).toBe(1);

  // Toggling the auto-check switch persists to prefs.
  await app.press("id:agents-auto-update-switch");
  const prefsAfterToggle = JSON.parse((await app.storage())["pipi.prefs.v1"] ?? "{}") as {
    agentAutoUpdateCheck?: boolean;
  };
  expect(prefsAfterToggle.agentAutoUpdateCheck).toBe(true);

  // Failing upgrade on Claude degrades cleanly inside its row with fallback command and Retry.
  await app.press("id:agent-update-btn-claude");
  await app.waitFor("id:agent-update-retry-claude");
  expect(app.texts()).toContain("Automatic update did not finish");
  expect(app.texts()).toContain("claude update");

  // Successful upgrade on Codex refreshes version and clears its update badge.
  await app.press("id:agent-update-btn-codex");
  await app.waitUntil(() => app.count("id:agent-update-badge-codex") === 0);
  expect(app.texts()).toContain("Updated to v0.172.0");
});

test("macOS visual snapshots: floating reminder island and Settings → Agents update states in light and dark mode", async () => {
  const mixedUpdates: AgentCliUpdateInfo[] = [
    SAMPLE_UPDATES[0],
    SAMPLE_UPDATES[1],
    {
      agentId: "pi",
      agentName: "Pi",
      binaryPath: "/Users/pip/.nix-profile/bin/pi",
      realPath: "/nix/store/xyz-pi-1.5.0/bin/pi",
      currentVersion: "1.5.0",
      latestVersion: "1.6.2",
      updateAvailable: true,
      channel: "nix",
      channelLabel: "Nix",
      confidence: "low",
      canAutoUpgrade: false,
      upgradeCommand: "npm install -g --ignore-scripts @earendil-works/pi-coding-agent@latest",
      releaseUrl: "https://pi.dev",
      checkedAt: Date.now() - 120_000,
    },
  ];

  for (const mode of ["light", "dark"] as const) {
    // 1. Multi-engine floating Liquid Glass reminder island over main chat
    const cardApp = await open("./Harness.tsx", {
      width: 1180,
      height: 780,
      platform: "macos",
      locale: "zh-CN",
      reducedMotion: true,
      storage: {
        "harness.scenario": "welcome",
        "pipi.prefs.v1": JSON.stringify({ onboardingCompleted: true, appearance: mode, language: "zh" }),
        "harness.agentCliUpdates": JSON.stringify(SAMPLE_UPDATES),
        "harness.agentCliUpdateDelay": "20",
      },
    });
    await cardApp.waitFor("id:agent-update-card");
    await cardApp.wait(80);
    await tryShot(cardApp, `${OUT}/reminder-card-${mode}.png`);

    // 2. Single-engine floating reminder island over main chat
    const singleApp = await open("./Harness.tsx", {
      width: 1180,
      height: 780,
      platform: "macos",
      locale: "zh-CN",
      reducedMotion: true,
      storage: {
        "harness.scenario": "welcome",
        "pipi.prefs.v1": JSON.stringify({ onboardingCompleted: true, appearance: mode, language: "zh" }),
        "harness.agentCliUpdates": JSON.stringify([SAMPLE_UPDATES[1]]),
        "harness.agentCliUpdateDelay": "20",
      },
    });
    await singleApp.waitFor("id:agent-update-card");
    await singleApp.wait(80);
    await tryShot(singleApp, `${OUT}/reminder-card-single-${mode}.png`);

    // 3. Settings → Agents with inline update badges, Update all, manual guidance panel, and CLI Updates toggle
    const settingsApp = await open("./Harness.tsx", {
      width: 1180,
      height: 780,
      platform: "macos",
      locale: "zh-CN",
      reducedMotion: true,
      storage: {
        "harness.scenario": "welcome",
        "harness.settings": "agents",
        "pipi.prefs.v1": JSON.stringify({ onboardingCompleted: true, appearance: mode, language: "zh" }),
        "harness.agentCliUpdates": JSON.stringify(mixedUpdates),
        "harness.agentCliUpdateDelay": "20",
      },
    });
    await settingsApp.waitFor("id:agent-update-badge-codex");
    await settingsApp.press("id:agent-update-manual-pi");
    await settingsApp.waitFor("id:agent-update-copy-cmd-pi");
    await settingsApp.wait(80);
    await tryShot(settingsApp, `${OUT}/settings-agents-${mode}.png`);
  }
});

test("reconcileAgentUpdatesWithProbedAgents clears stale version updates and drops stale channel entries on binaryPath switch", () => {
  const cached: Record<string, AgentCliUpdateInfo> = {
    pi: {
      agentId: "pi",
      agentName: "Pi",
      binaryPath: "/Users/alex/.local/bin/pi",
      realPath: "/Users/alex/.pi/agent/bin/pi",
      currentVersion: "1.9.0",
      latestVersion: "1.10.0",
      updateAvailable: true,
      channel: "native",
      channelLabel: "Native",
      confidence: "high",
      canAutoUpgrade: true,
      upgradeCommand: "pi update",
      releaseUrl: "https://pi.dev",
      checkedAt: Date.now() - 10_000,
    },
    codex: {
      agentId: "codex",
      agentName: "Codex",
      binaryPath: "/opt/homebrew/bin/codex",
      realPath: "/opt/homebrew/Cellar/codex/0.166.0/bin/codex",
      currentVersion: "0.166.0",
      latestVersion: "0.172.0",
      updateAvailable: true,
      channel: "homebrew",
      channelLabel: "Homebrew",
      confidence: "high",
      canAutoUpgrade: true,
      upgradeCommand: "brew upgrade codex",
      releaseUrl: "https://github.com/openai/codex/releases",
      checkedAt: Date.now() - 10_000,
    },
  };

  const baseAgent = (fields: { id: string; name?: string; binaryPath?: string; version?: string }): AgentHarnessStatus => ({
    id: fields.id,
    name: fields.name ?? "Pi",
    driver: "pi",
    protocol: "rpc",
    description: "",
    available: true,
    enabled: true,
    statusText: "",
    models: [],
    supportedRuntimeModes: ["full-access"],
    supportsWorktree: true,
    supportsResume: true,
    category: "featured",
    ...(fields.binaryPath ? { binaryPath: fields.binaryPath } : {}),
    ...(fields.version ? { version: fields.version } : {}),
  });

  // 1. After upgrading Pi outside pipi to 1.10.0 and clicking Re-scan, updateAvailable clears immediately (never v1.10.0 → v1.10.0).
  const afterUpgrade = reconcileAgentUpdatesWithProbedAgents(cached, [
    baseAgent({ id: "pi", binaryPath: "/Users/alex/.local/bin/pi", version: "1.10.0" }),
    // 2. Switching Codex from Homebrew to nvm binaryPath drops its stale Homebrew channel entry.
    baseAgent({ id: "codex", name: "Codex", binaryPath: "/Users/alex/.nvm/versions/node/v24/bin/codex", version: "0.166.0" }),
  ]);

  expect(afterUpgrade.pi?.currentVersion).toBe("1.10.0");
  expect(afterUpgrade.pi?.updateAvailable).toBe(false);
  expect(afterUpgrade.codex).toBeUndefined();
});

test("manual checkAgentCliUpdates trusts fresh local versions even while agentsProvider still holds the pre-check version", async () => {
  const prevBackend = backend();
  const toasts: Array<{ tone: string; text: string }> = [];
  const stalePiAgent: AgentHarnessStatus = {
    id: "pi",
    name: "Pi",
    driver: "pi",
    protocol: "rpc",
    description: "",
    available: true,
    enabled: true,
    binaryPath: "/Users/alex/.local/bin/pi",
    version: "1.9.0",
    statusText: "CLI ready · 1.9.0",
    models: [],
    supportedRuntimeModes: ["full-access"],
    supportsWorktree: true,
    supportsResume: true,
    category: "featured",
  };

  try {
    _resetAgentCliUpdatesForTests();
    useBackend({
      ...prevBackend,
      async checkAgentCliUpdates() {
        return {
          ok: true as const,
          checkedAt: Date.now(),
          cached: false,
          updates: [
            {
              agentId: "pi",
              agentName: "Pi",
              binaryPath: "/Users/alex/.local/bin/pi",
              realPath: "/Users/alex/.pi/agent/bin/pi",
              currentVersion: "1.10.0",
              latestVersion: "1.10.0",
              updateAvailable: false,
              channel: "native",
              channelLabel: "Native",
              confidence: "high",
              canAutoUpgrade: true,
              upgradeCommand: "pi update",
              releaseUrl: "https://pi.dev",
              checkedAt: Date.now(),
            },
          ],
          skippedVersions: {},
        };
      },
    });
    bindAgentCliUpdateHooks({
      agents: () => [stalePiAgent],
      refreshAgents: async () => undefined,
      toast: (tone, text) => toasts.push({ tone, text }),
    });

    await checkAgentCliUpdates({ manual: true });

    expect(cliUpdateFor("pi")?.currentVersion).toBe("1.10.0");
    expect(cliUpdateFor("pi")?.updateAvailable).toBe(false);
    expect(toasts.some((t) => t.tone === "success")).toBe(true);
  } finally {
    _resetAgentCliUpdatesForTests();
    useBackend(prevBackend);
  }
});

test("floating island per-chip × skips only that single engine, keeps remaining engine, and switches Update all to Update", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    clock: {},
    storage: {
      "harness.scenario": "welcome",
      "harness.agentCliUpdates": JSON.stringify(SAMPLE_UPDATES),
      "harness.agentCliUpdateDelay": "20",
    },
  });

  await app.waitFor("id:agent-update-card");
  expect(app.count("id:agent-update-chip-codex")).toBe(1);
  expect(app.count("id:agent-update-chip-claude")).toBe(1);
  expect(app.count("id:agent-update-chip-skip-codex")).toBe(1);
  expect(app.texts()).toContain("Update all");

  // Hovering the per-chip skip button explains skipping updates for that single engine.
  await app.hover("id:agent-update-chip-skip-codex");
  await app.wait(800);
  await app.waitFor("text:Skip updates for Codex");

  // Skipping Codex leaves Claude intact and switches primary CTA from "Update all" to "Update".
  await app.press("id:agent-update-chip-skip-codex");
  await app.waitUntil(() => app.count("id:agent-update-chip-codex") === 0);
  expect(app.count("id:agent-update-card")).toBe(1);
  expect(app.count("id:agent-update-chip-claude")).toBe(1);
  expect(app.texts()).toContain("Update");
  expect(app.texts()).not.toContain("Update all");

  const savedPrefs = JSON.parse((await app.storage())["pipi.prefs.v1"] ?? "{}") as {
    ignoredAgentUpdates?: string[];
  };
  expect(savedPrefs.ignoredAgentUpdates).toEqual(["codex"]);

  // Skipping the final remaining engine naturally dismisses the floating island.
  await app.press("id:agent-update-chip-skip-claude");
  await app.waitUntil(() => app.count("id:agent-update-card") === 0);
});

test("Settings → Agents supports skipping a single engine, persists across reload, resumes checking, and exposes Check for updates in the edit drawer", async () => {
  // 1. Start in Settings → Agents with updates available for both Codex and Claude.
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: {
      "harness.scenario": "welcome",
      "harness.settings": "agents",
      "harness.agentCliUpdates": JSON.stringify(SAMPLE_UPDATES),
      "harness.agentCliUpdateDelay": "20",
    },
  });

  await app.waitFor("id:agent-update-badge-codex");
  expect(app.count("id:agent-update-badge-claude")).toBe(1);
  expect(app.count("id:agent-update-skip-engine-codex")).toBe(1);
  expect(app.count("id:agents-update-all")).toBe(1);

  // Skip Codex from its row: badge clears, "Updates skipped" + "Resume updates" appear, Claude stays unaffected.
  await app.press("id:agent-update-skip-engine-codex");
  await app.waitFor("id:agent-update-ignored-badge-codex");
  expect(app.count("id:agent-update-badge-codex")).toBe(0);
  expect(app.count("id:agent-update-resume-codex")).toBe(1);
  expect(app.count("id:agent-update-badge-claude")).toBe(1);
  expect(app.count("id:agents-update-all")).toBe(0);
  expect(app.texts()).toContain("· Updates skipped");
  expect(app.texts()).toContain("Resume updates");
  expect(app.texts().some((t) => t.includes("1 engine skipped"))).toBe(true);

  const prefsAfterSkip = JSON.parse((await app.storage())["pipi.prefs.v1"] ?? "{}") as {
    ignoredAgentUpdates?: string[];
  };
  expect(prefsAfterSkip.ignoredAgentUpdates).toEqual(["codex"]);

  // 2. Reload with persisted `ignoredAgentUpdates: ["codex"]`: Codex stays skipped, Claude still surfaces,
  // and clicking "Resume updates" + "Check now" detects Codex again.
  const reloaded = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: {
      "harness.scenario": "welcome",
      "harness.settings": "agents",
      "pipi.prefs.v1": JSON.stringify({ onboardingCompleted: true, ignoredAgentUpdates: ["codex"] }),
      "harness.agentCliUpdates": JSON.stringify(SAMPLE_UPDATES),
      "harness.agentCliUpdateDelay": "20",
    },
  });

  await reloaded.waitFor("id:agent-update-badge-claude");
  expect(reloaded.count("id:agent-update-badge-codex")).toBe(0);
  expect(reloaded.count("id:agent-update-ignored-badge-codex")).toBe(1);
  expect(reloaded.count("id:agent-update-resume-codex")).toBe(1);

  await reloaded.press("id:agent-update-resume-codex");
  await reloaded.waitUntil(() => reloaded.count("id:agent-update-ignored-badge-codex") === 0);
  const prefsAfterResume = JSON.parse((await reloaded.storage())["pipi.prefs.v1"] ?? "{}") as {
    ignoredAgentUpdates?: string[];
  };
  expect(prefsAfterResume.ignoredAgentUpdates).toEqual([]);

  await reloaded.press("id:agents-check-updates-now");
  await reloaded.waitFor("id:agent-update-badge-codex");
  expect(reloaded.count("id:agent-update-badge-claude")).toBe(1);

  // 3. Edit drawer exposes "Check for updates" switch even when no updates are pending.
  const drawerApp = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: {
      "harness.scenario": "welcome",
      "harness.settings": "agents",
      "harness.agentCliUpdates": JSON.stringify([]),
      "harness.agentCliUpdateDelay": "20",
    },
  });

  await drawerApp.waitFor("id:agent-configure-codex");
  await drawerApp.press("id:agent-configure-codex");
  await drawerApp.waitFor("id:agent-update-check-switch-codex");
  await drawerApp.press("id:agent-update-check-switch-codex");

  const prefsAfterDrawerOff = JSON.parse((await drawerApp.storage())["pipi.prefs.v1"] ?? "{}") as {
    ignoredAgentUpdates?: string[];
  };
  expect(prefsAfterDrawerOff.ignoredAgentUpdates).toEqual(["codex"]);
  expect(drawerApp.count("id:agent-update-ignored-badge-codex")).toBe(1);

  await drawerApp.press("id:agent-update-check-switch-codex");
  const prefsAfterDrawerOn = JSON.parse((await drawerApp.storage())["pipi.prefs.v1"] ?? "{}") as {
    ignoredAgentUpdates?: string[];
  };
  expect(prefsAfterDrawerOn.ignoredAgentUpdates).toEqual([]);
  expect(drawerApp.count("id:agent-update-ignored-badge-codex")).toBe(0);
});

test("manual checkAgentCliUpdates reports an info toast without hitting the backend when all installed engines are skipped", async () => {
  const prevBackend = backend();
  const toasts: Array<{ tone: string; text: string }> = [];
  let backendCalls = 0;
  const onlyCodex: AgentHarnessStatus = {
    id: "codex",
    name: "Codex",
    driver: "codex",
    protocol: "cli",
    description: "",
    available: true,
    enabled: true,
    binaryPath: "/opt/homebrew/bin/codex",
    version: "0.166.0",
    statusText: "CLI ready · 0.166.0",
    models: [],
    supportedRuntimeModes: ["full-access"],
    supportsWorktree: true,
    supportsResume: true,
    category: "featured",
  };

  try {
    _resetAgentCliUpdatesForTests();
    useBackend({
      ...prevBackend,
      async checkAgentCliUpdates() {
        backendCalls += 1;
        return { ok: true as const, checkedAt: Date.now(), cached: false, updates: [], skippedVersions: {}, ignoredAgents: [] };
      },
      async setAgentCliUpdateIgnored(agentId, ignored) {
        return { ok: true, ignoredAgents: ignored ? [agentId] : [] };
      },
    });
    bindAgentCliUpdateHooks({
      agents: () => [onlyCodex],
      refreshAgents: async () => undefined,
      toast: (tone, text) => toasts.push({ tone, text }),
    });

    setAgentCliUpdateIgnored("codex", true);
    await checkAgentCliUpdates({ manual: true });

    expect(backendCalls).toBe(0);
    expect(toasts.some((t) => t.tone === "info" && t.text.includes("skipped"))).toBe(true);
    expect(toasts.some((t) => t.tone === "success")).toBe(false);
  } finally {
    setAgentUpdateIgnoredPref("codex", false);
    _resetAgentCliUpdatesForTests();
    useBackend(prevBackend);
  }
});

test("P1-3: upgradeAllAgentClis skips an engine ignored mid-flight and upgradeAgentCli blocks ignored engines", async () => {
  const prevBackend = backend();
  const upgradeCalls: string[] = [];
  let releaseCodexUpgrade!: () => void;
  let codexUpgradeStarted!: () => void;
  const codexGate = new Promise<void>((resolve) => {
    releaseCodexUpgrade = resolve;
  });
  const codexStartedPromise = new Promise<void>((resolve) => {
    codexUpgradeStarted = resolve;
  });
  const agents: AgentHarnessStatus[] = [
    {
      id: "codex",
      name: "Codex",
      driver: "codex",
      protocol: "cli",
      description: "",
      available: true,
      enabled: true,
      binaryPath: "/opt/homebrew/bin/codex",
      version: "0.166.0",
      statusText: "CLI ready · 0.166.0",
      models: [],
      supportedRuntimeModes: ["full-access"],
      supportsWorktree: true,
      supportsResume: true,
      category: "featured",
    },
    {
      id: "claude",
      name: "Claude Code",
      driver: "claude",
      protocol: "cli",
      description: "",
      available: true,
      enabled: true,
      binaryPath: "/Users/pip/.local/bin/claude",
      version: "2.1.302",
      statusText: "CLI ready · 2.1.302",
      models: [],
      supportedRuntimeModes: ["full-access"],
      supportsWorktree: true,
      supportsResume: true,
      category: "featured",
    },
  ];

  try {
    _resetAgentCliUpdatesForTests();
    setAgentUpdateIgnoredPref("codex", false);
    setAgentUpdateIgnoredPref("claude", false);
    useBackend({
      ...prevBackend,
      async checkAgentCliUpdates() {
        return {
          ok: true as const,
          checkedAt: Date.now(),
          cached: false,
          updates: SAMPLE_UPDATES,
          skippedVersions: {},
          ignoredAgents: [],
        };
      },
      async setAgentCliUpdateIgnored(agentId, ignored) {
        return { ok: true, ignoredAgents: ignored ? [agentId] : [] };
      },
      async upgradeAgentCli(input) {
        upgradeCalls.push(input.agentId);
        if (input.agentId === "codex") {
          codexUpgradeStarted();
          await codexGate;
        }
        return {
          ok: true,
          agentId: input.agentId,
          previousVersion: input.currentVersion,
          newVersion: input.latestVersion,
          updated: true,
          channel: "homebrew" as const,
          channelLabel: "Homebrew",
          fallbackCommand: "brew upgrade codex",
          logs: [],
        };
      },
    });
    bindAgentCliUpdateHooks({
      agents: () => agents,
      refreshAgents: async () => undefined,
      toast: () => undefined,
    });

    await checkAgentCliUpdates({ manual: false });
    const runAll = upgradeAllAgentClis();
    await codexStartedPromise;

    // Ignore Claude while Codex is mid-upgrade; neither the queued upgradeAll nor a direct call may upgrade Claude.
    setAgentCliUpdateIgnored("claude", true);
    const directRes = await upgradeAgentCli("claude");
    expect(directRes).toBeUndefined();

    releaseCodexUpgrade();
    await runAll;

    expect(upgradeCalls).toEqual(["codex"]);
  } finally {
    setAgentUpdateIgnoredPref("codex", false);
    setAgentUpdateIgnoredPref("claude", false);
    _resetAgentCliUpdatesForTests();
    useBackend(prevBackend);
  }
});

test("P1-2 & P2-7: failed ignore persistence rolls back local pref with a warning toast, and partial-skip manual check reports skipped count honestly", async () => {
  const prevBackend = backend();
  const toasts: Array<{ tone: string; text: string }> = [];
  const agents: AgentHarnessStatus[] = [
    {
      id: "codex",
      name: "Codex",
      driver: "codex",
      protocol: "cli",
      description: "",
      available: true,
      enabled: true,
      binaryPath: "/opt/homebrew/bin/codex",
      version: "0.166.0",
      statusText: "CLI ready · 0.166.0",
      models: [],
      supportedRuntimeModes: ["full-access"],
      supportsWorktree: true,
      supportsResume: true,
      category: "featured",
    },
    {
      id: "claude",
      name: "Claude Code",
      driver: "claude",
      protocol: "cli",
      description: "",
      available: true,
      enabled: true,
      binaryPath: "/Users/pip/.local/bin/claude",
      version: "2.1.320",
      statusText: "CLI ready · 2.1.320",
      models: [],
      supportedRuntimeModes: ["full-access"],
      supportsWorktree: true,
      supportsResume: true,
      category: "featured",
    },
  ];

  try {
    _resetAgentCliUpdatesForTests();
    setAgentUpdateIgnoredPref("codex", false);
    setAgentUpdateIgnoredPref("claude", false);

    let failPersist = true;
    useBackend({
      ...prevBackend,
      async checkAgentCliUpdates(req) {
        const ignoredSet = new Set(req?.ignoredAgents ?? []);
        const updates = [
          SAMPLE_UPDATES[0],
          { ...SAMPLE_UPDATES[1], currentVersion: "2.1.320", latestVersion: "2.1.320", updateAvailable: false },
        ].filter((u) => !ignoredSet.has(u.agentId));
        return {
          ok: true as const,
          checkedAt: Date.now(),
          cached: false,
          updates,
          skippedVersions: {},
          ignoredAgents: [...ignoredSet],
        };
      },
      async setAgentCliUpdateIgnored(agentId, ignored) {
        if (failPersist) {
          return { ok: false, ignoredAgents: [], error: "EACCES: read-only filesystem" };
        }
        return { ok: true, ignoredAgents: ignored ? [agentId] : [] };
      },
    });
    bindAgentCliUpdateHooks({
      agents: () => agents,
      refreshAgents: async () => undefined,
      toast: (tone, text) => toasts.push({ tone, text }),
    });

    await checkAgentCliUpdates({ manual: false });
    expect(cliUpdateFor("codex")?.updateAvailable).toBe(true);

    // P1-2: Backend returns ok: false -> rolls back optimistic skip & restores update with warning toast.
    setAgentCliUpdateIgnored("codex", true);
    await new Promise((r) => setTimeout(r, 20));
    expect(isAgentCliUpdateIgnored("codex")).toBe(false);
    expect(cliUpdateFor("codex")?.updateAvailable).toBe(true);
    expect(toasts.some((t) => t.tone === "warning" && t.text.includes("Codex"))).toBe(true);

    // P2-7: When persistence succeeds for Codex and Claude is up to date, manual check reports skipped count honestly.
    failPersist = false;
    toasts.length = 0;
    setAgentCliUpdateIgnored("codex", true);
    await checkAgentCliUpdates({ manual: true });
    expect(isAgentCliUpdateIgnored("codex")).toBe(true);
    expect(toasts.some((t) => t.tone === "info" && t.text.includes("1 skipped"))).toBe(true);
    expect(toasts.some((t) => t.tone === "success")).toBe(false);
  } finally {
    setAgentUpdateIgnoredPref("codex", false);
    setAgentUpdateIgnoredPref("claude", false);
    _resetAgentCliUpdatesForTests();
    useBackend(prevBackend);
  }
});

test("P2-6: Settings → Agents hides Check for updates switch on built-in engines without CLI update specs", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    reducedMotion: true,
    storage: {
      "harness.scenario": "welcome",
      "harness.settings": "agents",
      "harness.agents": JSON.stringify(["pi", "codex", "cursor"]),
      "harness.agentCliUpdates": JSON.stringify([]),
      "harness.agentCliUpdateDelay": "20",
    },
  });

  await app.waitFor("id:agent-configure-cursor");
  await app.press("id:agent-configure-cursor");
  await app.wait(40);
  expect(app.count("id:agent-update-check-switch-cursor")).toBe(0);

  await app.press("id:agent-configure-codex");
  await app.waitFor("id:agent-update-check-switch-codex");
  expect(app.count("id:agent-update-check-switch-codex")).toBe(1);
});

test("consecutive failed skip → resume rolls back to last confirmed state, and manual check updates checked versions via adoptAgent without full refreshAgents", async () => {
  const prevBackend = backend();
  const toasts: Array<{ tone: string; text: string }> = [];
  let refreshCalls = 0;
  const adopted: AgentHarnessStatus[] = [];
  const agents: AgentHarnessStatus[] = [
    {
      id: "codex",
      name: "Codex",
      driver: "codex",
      protocol: "cli",
      description: "",
      available: true,
      enabled: true,
      binaryPath: "/opt/homebrew/bin/codex",
      version: "0.166.0",
      statusText: "CLI ready · 0.166.0",
      models: [],
      supportedRuntimeModes: ["full-access"],
      supportsWorktree: true,
      supportsResume: true,
      category: "featured",
    },
    {
      id: "claude",
      name: "Claude Code",
      driver: "claude",
      protocol: "cli",
      description: "",
      available: true,
      enabled: true,
      binaryPath: "/Users/pip/.local/bin/claude",
      version: "2.1.300",
      statusText: "CLI ready · 2.1.300",
      models: [],
      supportedRuntimeModes: ["full-access"],
      supportsWorktree: true,
      supportsResume: true,
      category: "featured",
    },
  ];

  try {
    _resetAgentCliUpdatesForTests();
    setAgentUpdateIgnoredPref("codex", false);
    setAgentUpdateIgnoredPref("claude", false);

    let failPersist = true;
    useBackend({
      ...prevBackend,
      async checkAgentCliUpdates(req) {
        const ignoredSet = new Set(req?.ignoredAgents ?? []);
        const updates = [
          SAMPLE_UPDATES[0],
          { ...SAMPLE_UPDATES[1], currentVersion: "2.1.320", latestVersion: "2.1.320", updateAvailable: false },
        ].filter((u) => !ignoredSet.has(u.agentId));
        return {
          ok: true as const,
          checkedAt: Date.now(),
          cached: false,
          updates,
          skippedVersions: {},
          ignoredAgents: [...ignoredSet],
        };
      },
      async setAgentCliUpdateIgnored(agentId, ignored) {
        await new Promise((r) => setTimeout(r, 5));
        if (failPersist) return { ok: false, ignoredAgents: [], error: "EIO" };
        return { ok: true, ignoredAgents: ignored ? [agentId] : [] };
      },
    });
    bindAgentCliUpdateHooks({
      agents: () => agents,
      refreshAgents: async () => {
        refreshCalls += 1;
      },
      adoptAgent: (agent) => adopted.push(agent),
      toast: (tone, text) => toasts.push({ tone, text }),
    });

    await checkAgentCliUpdates({ manual: false });
    expect(cliUpdateFor("codex")?.updateAvailable).toBe(true);

    // Consecutive failed skip → failed resume must converge back to initial confirmed state (`false`),
    // NOT the intermediate unconfirmed optimistic `true`.
    setAgentCliUpdateIgnored("codex", true);
    setAgentCliUpdateIgnored("codex", false);
    await new Promise((r) => setTimeout(r, 35));
    expect(isAgentCliUpdateIgnored("codex")).toBe(false);
    expect(cliUpdateFor("codex")?.updateAvailable).toBe(true);
    expect(toasts.some((t) => t.tone === "warning")).toBe(true);

    // Now persist skip for codex, then run manual check: must NOT call full refreshAgentsProvider,
    // and must adopt only the freshly checked claude version (2.1.300 → 2.1.320).
    failPersist = false;
    setAgentCliUpdateIgnored("codex", true);
    await checkAgentCliUpdates({ manual: true });
    expect(refreshCalls).toBe(0);
    expect(adopted.map((a) => `${a.id}@${a.version}`)).toEqual(["claude@2.1.320"]);
  } finally {
    setAgentUpdateIgnoredPref("codex", false);
    setAgentUpdateIgnoredPref("claude", false);
    _resetAgentCliUpdatesForTests();
    useBackend(prevBackend);
  }
});
