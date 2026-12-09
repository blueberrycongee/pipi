// Agent fallback resolution, cold-start auto-healing, and missing-CLI recovery.
//
//   nsh test store/agent-fallback.test.ts
import { Storage } from "nsh";
import { expect, test } from "nsh/test";
import type { AgentHarnessStatus } from "../agents/types";
import { defaultAgentStatuses } from "../agents/catalog";
import { fakeBackend } from "../dev/fake-pi";
import {
  activeAgent,
  activeAgentId,
  availableAgents,
  boot,
  ensurePersonalAgent,
  isAgentAuthenticated,
  isAgentNotInstalledFailure,
  newSession,
  newSessionInWorkspace,
  openSession,
  rankAvailableAgents,
  refreshAgents,
  hasProbedAgents,
  resolveFallbackAgent,
  shutdownStore,
  sidecarPhase,
  switchAgentHarness,
} from "./app";
import { useBackend } from "./backend";
import { preferredAgentId, setPreferredAgentId, setPrefsPersistDebounceForTest } from "./prefs";

const until = async (condition: () => boolean, what: string, timeoutMs = 5000) => {
  for (let waited = 0; !condition(); waited += 10) {
    if (waited > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

function makeAgent(
  id: string,
  overrides: Partial<AgentHarnessStatus> & { authenticated?: boolean } = {},
): AgentHarnessStatus {
  const base = defaultAgentStatuses().find((a) => a.id === id) ?? {
    id,
    name: id,
    driver: "acp" as const,
    protocol: "acp" as const,
    description: "",
    available: false,
    statusText: "Not installed",
    models: [],
    supportedRuntimeModes: ["full-access" as const],
    supportsWorktree: true,
    supportsResume: false,
    category: "acp" as const,
  };
  return { ...base, ...overrides } as AgentHarnessStatus;
}

/**
 * Wraps `fakeBackend` so launching any unavailable agent fails with the exact
 * missing-CLI error the real daemon reports, while available agents boot normally.
 */
function missingPiBackend(options: {
  probedAgents: AgentHarnessStatus[];
  probeGate?: () => Promise<void>;
  sessions?: { path: string; id: string; firstMessage: string; messageCount: number; created: number; modified: number; agentId?: string }[];
}) {
  const base = fakeBackend({
    sessions: options.sessions ?? [],
  });
  const usableIds = new Set(options.probedAgents.filter((a) => a.available && a.enabled !== false).map((a) => a.id));
  const missingErrorFor = (agentId: string) =>
    agentId === "pi"
      ? new Error(
          "Pi is not installed: `pi` was not found on PATH. Install it with `npm install -g --ignore-scripts @earendil-works/pi-coding-agent`, or set a custom path in Settings → Agents.",
        )
      : new Error(`Executable for ${agentId} was not found on PATH. Configure its path in Settings → Agents.`);

  return {
    ...base,
    async probeAgents() {
      if (options.probeGate) await options.probeGate();
      return options.probedAgents;
    },
    async connectDaemon(callbacks: Parameters<NonNullable<typeof base.connectDaemon>>[0]) {
      const daemon = await base.connectDaemon!(callbacks);
      const origAttach = daemon.attach.bind(daemon);
      const origStart = daemon.startSession.bind(daemon);
      daemon.attach = async (attachOpts) => {
        const id = attachOpts.agentId ?? "pi";
        if (!usableIds.has(id)) throw missingErrorFor(id);
        return origAttach(attachOpts);
      };
      daemon.startSession = async (startOpts) => {
        const id = startOpts.agentId ?? "pi";
        if (!usableIds.has(id)) throw missingErrorFor(id);
        return origStart(startOpts);
      };
      return daemon;
    },
  };
}

test("resolveFallbackAgent enforces priority tiers, keeps installed pi, and preserves preferredId when none installed", () => {
  // 1. Installed preferred agent (`pi`) is never overridden even if others are signed in.
  const withPi = [
    makeAgent("pi", { available: true, statusText: "CLI ready", category: "featured" }),
    makeAgent("claude", { available: true, statusText: "Signed in", category: "featured" }),
    makeAgent("codex", { available: true, statusText: "Signed in", category: "featured" }),
  ];
  expect(resolveFallbackAgent(withPi, "pi")).toBe("pi");

  // 2. Priority 1: available && authenticated && featured beats available && authenticated (acp) and available && featured (unauthed).
  const tier1 = [
    makeAgent("pi", { available: false, statusText: "Not installed", category: "featured" }),
    makeAgent("hermes", { available: true, statusText: "Signed in", category: "acp" }),
    makeAgent("codex", { available: true, statusText: "CLI ready", category: "featured" }),
    makeAgent("claude", { available: true, statusText: "Signed in", category: "featured" }),
  ];
  expect(resolveFallbackAgent(tier1, "pi")).toBe("claude");
  expect(rankAvailableAgents(tier1, "pi").map((a) => a.id)).toEqual(["claude", "hermes", "codex"]);

  // 3. Priority 2: available && authenticated (non-featured) beats available && featured (unauthenticated).
  const tier2 = [
    makeAgent("pi", { available: false, statusText: "Not installed", category: "featured" }),
    makeAgent("claude", { available: true, statusText: "Installed (run `claude` to sign in)", category: "featured" }),
    makeAgent("hermes", { available: true, hasApiKey: true, statusText: "API key saved", category: "acp" }),
  ];
  expect(resolveFallbackAgent(tier2, "pi")).toBe("hermes");

  // 4. Priority 3: available && featured (unauthenticated) beats available (non-featured unauthenticated).
  const tier3 = [
    makeAgent("pi", { available: false, statusText: "Not installed", category: "featured" }),
    makeAgent("hermes", { available: true, statusText: "ACP ready", category: "acp" }),
    makeAgent("codex", { available: true, statusText: "CLI ready", category: "featured" }),
  ];
  expect(resolveFallbackAgent(tier3, "pi")).toBe("codex");

  // 5. Priority 4: any available agent when only non-featured unauthenticated harnesses exist.
  const tier4 = [
    makeAgent("pi", { available: false, statusText: "Not installed", category: "featured" }),
    makeAgent("hermes", { available: true, statusText: "ACP ready", category: "acp" }),
  ];
  expect(resolveFallbackAgent(tier4, "pi")).toBe("hermes");

  // 6. Explicit `authenticated` flag and env/config statusText forms are recognized.
  expect(isAgentAuthenticated(makeAgent("claude", { available: true, authenticated: true, statusText: "CLI ready" }))).toBe(true);
  expect(isAgentAuthenticated(makeAgent("codex", { available: true, statusText: "Configured (~/.codex/config.toml)" }))).toBe(true);
  expect(isAgentAuthenticated(makeAgent("codex", { available: true, statusText: "CODEX_API_KEY in env · 0.1.0" }))).toBe(true);
  expect(isAgentAuthenticated(makeAgent("pi", { available: false, hasApiKey: true, statusText: "API key saved · install pi" }))).toBe(false);

  // 7. Disabled preferred agent (`enabled: false`) falls back to the next usable harness.
  const disabledPi = [
    makeAgent("pi", { available: true, enabled: false, statusText: "Signed in", category: "featured" }),
    makeAgent("claude", { available: true, statusText: "Signed in", category: "featured" }),
  ];
  expect(resolveFallbackAgent(disabledPi, "pi")).toBe("claude");

  // 8. When nothing is installed (or still checking), preferredId is preserved.
  const noneInstalled = [
    makeAgent("pi", { available: false, statusText: "Not installed", category: "featured" }),
    makeAgent("claude", { available: false, statusText: "Not installed", category: "featured" }),
  ];
  expect(resolveFallbackAgent(noneInstalled, "pi")).toBe("pi");
});

test("isAgentNotInstalledFailure distinguishes missing CLIs from runtime spawn errors", () => {
  const installedPi = makeAgent("pi", { available: true, statusText: "Signed in · Pi 1.5.0" });
  const missingPi = makeAgent("pi", { available: false, statusText: "Not installed" });
  const checkingPi = makeAgent("pi", { available: false, statusText: "Checking…" });

  expect(isAgentNotInstalledFailure(missingPi, "anything", true)).toBe(true);
  expect(isAgentNotInstalledFailure(checkingPi, "Pi is not installed: `pi` was not found on PATH.", false)).toBe(true);
  expect(isAgentNotInstalledFailure(checkingPi, "spawn pi ENOENT", false)).toBe(true);
  // Installed agent with a runtime error (e.g. `spawn node ENOENT`) is NOT classified as CLI not installed.
  expect(isAgentNotInstalledFailure(installedPi, "spawn node ENOENT", true)).toBe(false);
  expect(isAgentNotInstalledFailure(installedPi, "rate limit exceeded", true)).toBe(false);
});

test("cold boot with missing pi auto-heals preferredAgentId and switches the 0-message session to Claude Code", async () => {
  setPrefsPersistDebounceForTest(0);
  await Storage.setItem("pipi.prefs.v1", JSON.stringify({ onboardingCompleted: true, defaultAgentId: "pi" }));

  let releaseProbe!: () => void;
  const probeGate = new Promise<void>((resolve) => {
    releaseProbe = resolve;
  });
  const probedAgents = [
    makeAgent("pi", { available: false, statusText: "Not installed (pi not found on PATH)", category: "featured" }),
    makeAgent("claude", { available: true, statusText: "Signed in · 2.1.302", category: "featured" }),
    makeAgent("codex", { available: true, statusText: "CLI ready · 0.166.0", category: "featured" }),
  ];

  useBackend(missingPiBackend({ probedAgents, probeGate: () => probeGate }));
  const bootPromise = boot();
  // Let initial pi launch hit the missing-CLI failure while probe is still in flight.
  await new Promise((resolve) => setTimeout(resolve, 30));
  // Because probe is in flight, no false failure screen flashed yet.
  expect(sidecarPhase().name).toBe("starting");

  releaseProbe();
  await bootPromise;
  await until(() => sidecarPhase().name === "ready" && activeAgentId() === "claude", "Claude Code ready");

  expect(preferredAgentId()).toBe("claude");
  expect(activeAgent().id).toBe("claude");
  shutdownStore();
});

test("an already-failed 0-message pi session auto-heals once refreshAgents discovers Claude Code / Codex", async () => {
  setPrefsPersistDebounceForTest(0);
  await Storage.setItem("pipi.prefs.v1", JSON.stringify({ onboardingCompleted: true, defaultAgentId: "pi" }));

  // First boot sees NO agents installed -> lands in failed state ("Pi CLI isn't installed").
  const noneInstalled = [
    makeAgent("pi", { available: false, statusText: "Not installed", category: "featured" }),
    makeAgent("claude", { available: false, statusText: "Not installed", category: "featured" }),
    makeAgent("codex", { available: false, statusText: "Not installed", category: "featured" }),
  ];
  const withClaudeAndCodex = [
    makeAgent("pi", { available: false, statusText: "Not installed", category: "featured" }),
    makeAgent("claude", { available: true, statusText: "Signed in · 2.1.302", category: "featured" }),
    makeAgent("codex", { available: true, statusText: "Signed in · 0.166.0", category: "featured" }),
  ];

  let currentProbed = noneInstalled;
  const base = fakeBackend({ sessions: [] });
  useBackend({
    ...base,
    async probeAgents() {
      return currentProbed;
    },
    async connectDaemon(callbacks: Parameters<NonNullable<typeof base.connectDaemon>>[0]) {
      const daemon = await base.connectDaemon!(callbacks);
      const origAttach = daemon.attach.bind(daemon);
      daemon.attach = async (attachOpts) => {
        const id = attachOpts.agentId ?? "pi";
        const spec = currentProbed.find((a) => a.id === id);
        if (!spec?.available) {
          throw new Error("Pi is not installed: `pi` was not found on PATH.");
        }
        return origAttach(attachOpts);
      };
      return daemon;
    },
  });

  await boot();
  await until(() => sidecarPhase().name === "failed", "failed state when nothing installed");
  const failed = sidecarPhase();
  expect(failed.name).toBe("failed");
  if (failed.name === "failed") {
    expect(failed.title).toBe("Pi CLI isn't installed");
  }

  // Now Claude Code & Codex become available and probe refreshes: the 0-message failed session heals automatically!
  currentProbed = withClaudeAndCodex;
  await refreshAgents();
  await until(() => sidecarPhase().name === "ready" && activeAgentId() === "claude", "auto-healed to Claude Code");
  expect(preferredAgentId()).toBe("claude");
  expect(availableAgents().find((a) => a.id === "claude")?.available).toBe(true);
  shutdownStore();
});

test("reopening a saved Pi session stays on failure card with one-click switch, while newSession/newSessionInWorkspace/ensurePersonalAgent avoid uninstalled pi", async () => {
  setPrefsPersistDebounceForTest(0);
  await Storage.setItem("pipi.prefs.v1", JSON.stringify({ onboardingCompleted: true, defaultAgentId: "pi" }));

  const now = Date.now();
  const probedAgents = [
    makeAgent("pi", { available: false, statusText: "Not installed (pi not found on PATH)", category: "featured" }),
    makeAgent("claude", { available: true, statusText: "Signed in · 2.1.302", category: "featured" }),
    makeAgent("codex", { available: true, statusText: "Signed in · 0.166.0", category: "featured" }),
  ];
  useBackend(
    missingPiBackend({
      probedAgents,
      sessions: [{ path: "/sessions/legacy-pi.jsonl", id: "legacy", firstMessage: "Old Pi chat", messageCount: 4, created: now - 60_000, modified: now - 60_000, agentId: "pi" }],
    }),
  );

  await boot();
  await until(() => sidecarPhase().name === "ready" && activeAgentId() === "claude", "boot healed to claude");

  // Explicitly opening a saved Pi session in a project fails cleanly instead of silently hijacking the saved conversation.
  await openSession("/sessions/legacy-pi.jsonl", "/Users/pip/code/legacy", "pi");
  await until(() => sidecarPhase().name === "failed", "saved Pi session failure");
  const failed = sidecarPhase();
  expect(failed.name).toBe("failed");
  if (failed.name === "failed") expect(failed.title).toBe("Pi CLI isn't installed");
  expect(activeAgentId()).toBe("pi");

  // Re-running refreshAgents must NOT hijack a failed saved-session reopen.
  await refreshAgents();
  expect(sidecarPhase().name).toBe("failed");
  expect(activeAgentId()).toBe("pi");

  // Clicking "Start with Claude Code" (`switchAgentHarness("claude")`) switches cleanly and heals preferredAgentId.
  setPreferredAgentId("pi");
  await switchAgentHarness("claude");
  await until(() => sidecarPhase().name === "ready" && activeAgentId() === "claude", "switched from failure card to Claude Code");
  expect(preferredAgentId()).toBe("claude");

  // Creating a new session or workspace session when preferredAgentId was stale `"pi"` resolves fallback `"claude"`.
  await openSession("/sessions/legacy-pi.jsonl", "/Users/pip/code/legacy-2", "pi");
  await until(() => sidecarPhase().name === "failed", "back on failed Pi session");
  setPreferredAgentId("pi");
  await newSession();
  await until(() => sidecarPhase().name === "ready" && activeAgentId() === "claude", "newSession avoided uninstalled pi");

  await openSession("/sessions/legacy-pi.jsonl", "/Users/pip/code/legacy-3", "pi");
  await until(() => sidecarPhase().name === "failed", "failed Pi session before workspace new");
  setPreferredAgentId("pi");
  await newSessionInWorkspace("/Users/pip/code/another");
  await until(() => sidecarPhase().name === "ready" && activeAgentId() === "claude", "newSessionInWorkspace avoided uninstalled pi");

  // Starting a Super Agent when default is uninstalled `"pi"` also resolves fallback `"claude"`.
  setPreferredAgentId("pi");
  const personaSessionId = await ensurePersonalAgent("default");
  expect(personaSessionId).toBeTruthy();

  shutdownStore();
});

test("an agent probe that resolves after a computer switch is discarded instead of contaminating the new host", async () => {
  shutdownStore();
  let releaseProbe!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseProbe = resolve;
  });
  const firstBase = fakeBackend({ sessions: [] });
  useBackend({
    ...firstBase,
    connectDaemon: undefined,
    async probeAgents() {
      await gate;
      return [makeAgent("wave2late", { available: true, statusText: "Signed in", category: "acp" })];
    },
  });

  const pending = refreshAgents();
  useBackend(fakeBackend({ sessions: [] }));
  releaseProbe();
  await pending;

  expect(hasProbedAgents()).toBe(false);
  expect(availableAgents().some((agent) => agent.id === "wave2late")).toBe(false);
  shutdownStore();
});
