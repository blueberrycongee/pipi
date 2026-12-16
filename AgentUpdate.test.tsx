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
  reconcileAgentUpdatesWithProbedAgents,
} from "./store/agent-updates";
import { backend, useBackend } from "./store/backend";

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
