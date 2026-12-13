import { expect, open, test, type App } from "nsh/test";

// End-to-end UI regression tests for the macOS local iMessage channel:
// - Missing Full Disk Access permission checklist & re-check flow
// - Connecting, displaying 6-digit pairing code, copy & reset
// - Right inspector card: allowlist whitelist auto-collapsing bubble, self-chat toggle, disconnect
// - Preset creation flow without LLM kickoff
// - Graceful non-macOS unsupported state
//
//   nsh test IMessageChannel.test.tsx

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
  runtimeMode: "auto-accept-edits",
  status: "idle",
  unread: false,
  unreadCount: 0,
  loaded: true,
  depth: 0,
  createdAt,
  lastActive: createdAt,
  ...extra,
});

const launch = (
  storage: Record<string, string> = {},
  platform: "macos" | "linux" | "windows" = "macos",
  width = 1180,
  height = 920,
) =>
  open("./Harness.tsx", {
    width,
    height,
    platform,
    locale: "en-US",
    storage: {
      "harness.scenario": "welcome",
      "harness.daemonSessions": JSON.stringify([
        personaSeed("default", "Pip", now - 80_000),
        personaSeed("researcher", "Researcher", now - 70_000),
        personaSeed("imessage-companion", "iMessage", now - 60_000, { presetId: "imessage-companion" }),
      ]),
      ...storage,
    },
  });

const imessageProbe = (app: App) =>
  JSON.parse(app.storage()["harness.imessageProbe"] ?? "{}") as {
    status?: {
      status?: string;
      boundPersonaId?: string;
      pairingCode?: string;
      pairedCount?: number;
      meta?: {
        platformSupported?: boolean;
        fullDiskAccess?: boolean;
        helperReady?: boolean;
        allowSelfChat?: boolean;
        allowedHandles?: string[];
        allowedHandlesCount?: number;
      };
    };
    actions?: Array<{ action: string; params?: Record<string, unknown> }>;
  };

test("missing Full Disk Access guides the user, re-checks into connect, and displays the pairing code bubble", async () => {
  const app = await launch({
    "harness.imessage": JSON.stringify({
      status: "unlinked",
      meta: {
        platformSupported: true,
        fullDiskAccess: false,
        helperReady: true,
        senderMode: "osascript",
        allowSelfChat: false,
        allowedHandles: [],
        allowedHandlesCount: 0,
      },
    }),
    "harness.imessageProbeScript": JSON.stringify([{ fullDiskAccess: true }]),
  });

  await app.press("id:sidebar-persona-imessage-companion");
  await app.waitFor("id:imessage-permissions-bubble");
  expect(app.count("id:imessage-open-fda")).toBe(1);
  expect(app.count("id:imessage-recheck")).toBe(1);
  expect(app.count("id:persona-welcome-avatar")).toBe(0);

  // Triggering System Settings deep-link invokes `open_fda_settings`.
  await app.press("id:imessage-open-fda");
  await app.waitUntil(() => imessageProbe(app).actions?.some((a) => a.action === "open_fda_settings") === true);

  // Re-checking after granting FDA transitions straight to the ready-to-connect bubble.
  await app.press("id:imessage-recheck");
  await app.waitFor("id:imessage-connect-bubble");
  expect(app.count("id:imessage-connect")).toBe(1);

  // Connecting shows the 6-digit pairing code bubble with copy & reset controls.
  await app.press("id:imessage-connect");
  await app.waitFor("id:imessage-pairing-bubble");
  expect(app.count("id:imessage-pairing-bubble >> text:482910")).toBe(1);

  await app.press("id:imessage-copy-pairing");
  await app.waitUntil(() => app.clipboard() === "482910");

  await app.press("id:imessage-reset-pairing");
  await app.waitUntil(() => app.count("id:imessage-pairing-bubble >> text:773311") === 1);
}, 60000);

test("right inspector card configures allowlist whitelist (auto-collapsing bubble), toggles self-chat, and disconnects cleanly", async () => {
  const app = await launch({
    "harness.imessage": JSON.stringify({
      status: "connected",
      accountId: "local-imessage",
      boundPersonaId: "imessage-companion",
      pairingCode: "482910",
      pairedCount: 0,
      meta: {
        platformSupported: true,
        fullDiskAccess: true,
        helperReady: true,
        senderMode: "osascript",
        allowSelfChat: false,
        allowedHandles: [],
        allowedHandlesCount: 0,
      },
    }),
  });

  await app.press("id:sidebar-persona-imessage-companion");
  await app.waitFor("id:imessage-pairing-bubble");

  // Open the right inspector to inspect the iMessage channel card.
  await app.press("id:persona-header-capsule");
  await app.waitFor("id:agent-settings-imessage");
  expect(app.count("id:agent-settings-imessage >> text:Connected")).toBe(1);
  expect(app.count("id:agent-settings-imessage >> text:482910")).toBe(1);

  // Adding an allowed contact whitelist saves config and automatically collapses the in-chat pairing bubble.
  await app.type("id:agent-settings-imessage-handles-input", "+15551234567, alice@icloud.com");
  await app.waitFor("id:agent-settings-imessage-save-handles");
  await app.press("id:agent-settings-imessage-save-handles");
  await app.waitUntil(() => imessageProbe(app).status?.meta?.allowedHandlesCount === 2);
  await app.waitUntil(() => app.count("id:imessage-bubble-row") === 0);
  expect(app.count("id:agent-settings-imessage >> text:2 allowed contact")).toBe(1);

  // Toggling self-chat updates daemon config.
  await app.press("id:agent-settings-imessage-self-chat");
  await app.waitUntil(() => imessageProbe(app).status?.meta?.allowSelfChat === true);

  // Disconnecting returns to unlinked state and brings back the connect bubble.
  await app.press("id:agent-settings-imessage-disconnect");
  await app.waitUntil(() => imessageProbe(app).status?.status === "unlinked");
  await app.waitFor("id:imessage-connect-bubble");
  expect(app.count("id:agent-settings-imessage >> text:Unlinked")).toBe(1);
}, 60000);

test("creating an iMessage companion preset sends zero LLM kickoff and renders zero pixels on ordinary agents", async () => {
  const app = await launch({
    "harness.presetKickoffFail": "1",
    "harness.imessage": JSON.stringify({
      status: "unlinked",
      meta: {
        platformSupported: true,
        fullDiskAccess: true,
        helperReady: true,
        senderMode: "imsg",
        allowSelfChat: false,
        allowedHandles: [],
        allowedHandlesCount: 0,
      },
    }),
  });

  // Ordinary agent never renders iMessage setup bubbles.
  await app.press("id:sidebar-persona-researcher");
  await app.waitFor("text:Hey, I'm Researcher.");
  expect(app.count("id:imessage-bubble-row")).toBe(0);

  // Create iMessage companion preset from CreateSheet.
  await app.press("id:sidebar-create");
  await app.waitFor("id:create-menu-agent");
  await app.press("id:create-menu-agent");
  await app.waitFor("id:create-template-imessage-companion");
  await app.press("id:create-template-imessage-companion");
  await app.waitFor("id:preset-imessage-setup");
  expect(app.count("id:preset-imessage-fda")).toBe(1);
  expect(app.count("id:preset-imessage-helper")).toBe(1);

  await app.press("id:create-submit");
  await app.waitUntil(() => app.count("id:create-sheet-layer") === 0, { timeout: 8000 });
  await app.waitFor("id:imessage-connect-bubble", { timeout: 5000 });
  await app.wait(250);
  expect(app.count("text:The preset was created, but its first run could not start.")).toBe(0);
}, 60000);

test("non-macOS platforms show clear macOS-only guidance without broken controls", async () => {
  const app = await launch(
    {
      "harness.imessage": JSON.stringify({
        status: "unlinked",
        meta: {
          platformSupported: false,
          fullDiskAccess: false,
          helperReady: false,
          senderMode: "none",
          allowSelfChat: false,
          allowedHandles: [],
          allowedHandlesCount: 0,
        },
      }),
    },
    "linux",
  );

  await app.press("id:sidebar-persona-imessage-companion");
  await app.waitFor("id:imessage-unsupported-bubble");
  expect(app.count("id:imessage-connect")).toBe(0);

  await app.press("id:persona-header-capsule");
  await app.waitFor("id:agent-settings-imessage-unsupported");
  expect(app.count("id:agent-settings-imessage-connect")).toBe(0);
}, 45000);
