import { expect, open, test, type App } from "nsh/test";

// Slack Socket Mode channel UI regression tests:
// - Unlinked Slack companion empty conversation shows inline setup guide bubble
// - Manifest copy button + inline xapp-/xoxb- token form validation and connection
// - Setup bubble auto-collapses once connected
// - Connected right-inspector Slack card displays workspace, bot, authorized users, pairing code, allowlist, and Disconnect
// - Preset creation allows skipping token setup or configuring tokens before creation
//
//   nsh test SlackChannel.test.tsx

const now = Date.now();

const personaSeed = (personaId: string, title: string, createdAt: number, extra: Record<string, unknown> = {}) => ({
  id: `s_${personaId}`,
  title,
  titleLocked: true,
  persona: true,
  personaId,
  cwd: personaId === "default" ? "/Users/pip/.pipi/persona" : `/Users/pip/.pipi/personas/${personaId}`,
  agentId: "pi",
  agentName: "Pi",
  driver: "pi",
  runtimeMode: "full-access",
  status: "idle",
  unread: false,
  unreadCount: 0,
  loaded: true,
  depth: 0,
  createdAt,
  lastActive: createdAt,
  ...extra,
});

const launch = (storage: Record<string, string> = {}) =>
  open("./Harness.tsx", {
    width: 1180,
    height: 920,
    platform: "macos",
    locale: "en-US",
    storage: {
      "harness.scenario": "welcome",
      "harness.daemonSessions": JSON.stringify([
        personaSeed("default", "Pip", now - 80_000),
        personaSeed("researcher", "Researcher", now - 70_000),
        personaSeed("slack-companion", "Slack", now - 60_000, { presetId: "slack-companion" }),
      ]),
      ...storage,
    },
  });

const slackProbe = (app: App) =>
  JSON.parse(app.storage()["harness.slackProbe"] ?? "{}") as {
    status?: { status?: string; boundPersonaId?: string; pairedCount?: number; meta?: { teamName?: string; allowedUsers?: string[] } };
    configureCalls?: Array<{ appToken: string; botToken: string; personaId?: string }>;
    disconnectCalls?: number;
  };

test("unlinked Slack companion renders inline setup guide bubble, copies manifest, validates tokens, connects, and collapses", async () => {
  const app = await launch();

  // Ordinary persona renders zero Slack setup bubbles.
  await app.press("id:sidebar-persona-researcher");
  await app.waitFor("text:Hey, I'm Researcher.");
  expect(app.count("id:slack-bubble-row")).toBe(0);

  // Empty unlinked Slack companion opens straight onto the setup guide bubble.
  await app.press("id:sidebar-persona-slack-companion");
  await app.waitFor("id:slack-setup-bubble");
  expect(app.count("id:persona-welcome-avatar")).toBe(0);
  expect(app.count("id:slack-bubble-configure")).toBe(1);
  expect(app.count("id:slack-bubble-copy-manifest")).toBe(1);

  // Copy Slack App Manifest puts valid Socket Mode manifest JSON onto the clipboard.
  await app.press("id:slack-bubble-copy-manifest");
  await app.waitUntil(() => (app.clipboard() ?? "").includes("socket_mode_enabled"), { timeout: 3000 });

  // Expand inline token form and reject invalid prefix cleanly.
  await app.press("id:slack-bubble-configure");
  await app.waitFor("id:slack-bubble-form");
  await app.type("id:slack-bubble-app-token", "invalid-app");
  await app.type("id:slack-bubble-bot-token", "xoxb-valid-bot");
  await app.press("id:slack-bubble-connect");
  await app.waitFor("id:slack-bubble-error");
  expect(app.texts().some((line) => line.includes("xapp-"))).toBe(true);

  // Enter valid xapp- and xoxb- tokens -> connects and auto-collapses the setup bubble.
  await app.clear("id:slack-bubble-app-token");
  await app.type("id:slack-bubble-app-token", "xapp-1-valid-app");
  await app.press("id:slack-bubble-connect");
  await app.waitUntil(() => app.count("id:slack-setup-bubble") === 0, { timeout: 5000 });
  expect(slackProbe(app).status?.status).toBe("connected");
  expect(slackProbe(app).configureCalls?.length).toBe(1);
  expect(slackProbe(app).configureCalls?.[0]?.personaId).toBe("slack-companion");
}, 45000);

test("right inspector Slack card shows workspace details, pairing code, allowlist save, and disconnect", async () => {
  const app = await launch({
    "harness.slack": JSON.stringify({
      status: "connected",
      accountId: "T_ACME",
      boundPersonaId: "slack-companion",
      pairingCode: "741852",
      pairedCount: 1,
      meta: {
        teamName: "Acme Workspace",
        botUserId: "U_BOT",
        botName: "pipi-bot",
        allowedUserCount: 1,
        allowedChannelCount: 0,
        allowedUsers: ["U_ALICE"],
        allowedChannels: [],
        socketConnected: true,
      },
    }),
  });

  await app.press("id:sidebar-persona-slack-companion");
  await app.waitFor("id:persona-welcome-avatar");
  expect(app.count("id:slack-setup-bubble")).toBe(0);

  // Send a message so the live header capsule is visible, then open the right inspector.
  await app.type("id:composer-input", "Hello Slack");
  await app.submit("id:composer-input");
  await app.waitFor("id:persona-header-capsule", { timeout: 10_000 });

  // Open right inspector -> Slack channel card renders connected details.
  await app.press("id:persona-header-capsule");
  await app.waitFor("id:agent-settings-slack");
  expect(app.count("id:agent-settings-slack >> text:Connected")).toBe(1);
  expect(app.count("id:agent-settings-slack >> text:Acme Workspace")).toBe(1);
  expect(app.count("id:agent-settings-slack >> text:pipi-bot")).toBe(1);
  expect(app.count("id:agent-settings-slack >> text:1 authorized user")).toBe(1);
  expect(app.count("id:agent-settings-slack >> text:741852")).toBe(1);

  // Copy & reset pairing code.
  await app.press("id:agent-settings-slack-copy-pairing");
  await app.waitUntil(() => app.clipboard() === "741852", { timeout: 3000 });
  await app.press("id:agent-settings-slack-reset-pairing");
  await app.waitFor("id:agent-settings-slack >> text:963258", { timeout: 4000 });

  // Update allowlist updates authorized user count.
  await app.clear("id:agent-settings-slack-allowed-users");
  await app.type("id:agent-settings-slack-allowed-users", "U_ALICE, U_BOB");
  await app.press("id:agent-settings-slack-save-allowlist");
  await app.waitFor("id:agent-settings-slack >> text:2 authorized users", { timeout: 4000 });

  // Disconnect resets card to Unlinked and reveals the token setup form.
  await app.press("id:agent-settings-slack-disconnect");
  await app.waitFor("id:agent-settings-slack >> text:Unlinked", { timeout: 4000 });
  await app.waitFor("id:agent-settings-slack-connect");
  expect(slackProbe(app).disconnectCalls).toBe(1);
}, 45000);

test("Slack preset creation allows skipping token setup and lands cleanly on the setup bubble", async () => {
  const app = await launch({
    "harness.presetKickoffFail": "1",
  });
  await app.press("id:sidebar-create");
  await app.waitFor("id:create-menu-agent");
  await app.press("id:create-menu-agent");
  await app.waitFor("id:create-template-slack-companion");
  await app.press("id:create-template-slack-companion");
  await app.waitFor("id:preset-slack-setup");
  expect(app.count("id:preset-slack-open-form")).toBe(1);
  expect(app.count("id:preset-slack-copy-manifest")).toBe(1);
  expect(app.enabled("id:create-submit")).toBe(true);

  await app.press("id:create-submit");
  await app.waitUntil(() => app.count("id:create-sheet-layer") === 0, { timeout: 8000 });
  await app.waitFor("id:slack-setup-bubble", { timeout: 5000 });
  await app.wait(250);
  expect(app.count("text:The preset was created, but its first run could not start.")).toBe(0);
}, 45000);

test("Slack preset creation also supports configuring tokens directly before creating", async () => {
  const app = await launch();
  await app.press("id:sidebar-create");
  await app.waitFor("id:create-menu-agent");
  await app.press("id:create-menu-agent");
  await app.waitFor("id:create-template-slack-companion");
  await app.press("id:create-template-slack-companion");
  await app.waitFor("id:preset-slack-open-form");

  await app.press("id:preset-slack-open-form");
  await app.waitFor("id:preset-slack-token-form");
  await app.type("id:preset-slack-app-token", "xapp-1-preset");
  await app.type("id:preset-slack-bot-token", "xoxb-preset");
  await app.press("id:preset-slack-connect");
  await app.waitFor("id:preset-slack-connected", { timeout: 4000 });
  expect(app.texts()).toContain("Connected to Acme Workspace");
}, 45000);
