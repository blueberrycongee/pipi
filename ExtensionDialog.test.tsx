// Extension prompts are the approval surface a person sees most often: the
// inline card must float clear of the composer, and the away-from-chat modal
// must share one implementation across every request kind without letting a
// long choice list escape the window.
//
//   nsh test ExtensionDialog.test.tsx

import { readFile } from "fs/promises";
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import type { DaemonSession } from "./pi/daemon";

type PendingDialog = Record<string, unknown>;

const blockedSession = (pendingDialogs: PendingDialog[]): DaemonSession & { pendingDialogs: PendingDialog[] } => ({
  id: "s_extension_dialogs",
  title: "Refactor the transcript reducer",
  cwd: "/Users/pip/code/pipi",
  file: "/sessions/two.jsonl",
  agentId: "pi",
  agentName: "Pi",
  driver: "pi",
  runtimeMode: "full-access",
  status: "blocked",
  unread: true,
  unreadCount: 1,
  loaded: false,
  depth: 0,
  createdAt: Date.now() - 60_000,
  lastActive: Date.now(),
  pendingDialogs,
});

const launch = (pendingDialogs: PendingDialog[]) =>
  open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    storage: {
      "harness.scenario": "history",
      "harness.daemonSessions": JSON.stringify([blockedSession(pendingDialogs)]),
    },
  });

async function openBlockedSession(app: App) {
  await app.waitFor("text:Here is the plan.");
  await app.press("id:sidebar-workspaces >> text:Refactor the transcript reducer");
}

async function extensionDialogSource() {
  const root = decodeURIComponent(import.meta.url.replace(/^(?:file:\/\/|file:|asset:)/, "").replace(/\/[^/]+$/, ""));
  return readFile(`${root}/views/ExtensionDialog.tsx`, "utf8");
}

test("the inline permission prompt floats clear of the composer as a closed rounded card with tool-specific icons", async () => {
  const app = await launch([
    { type: "extension_ui_request", id: "d_memory", method: "confirm", title: "Allow memory?", message: "{}" },
    { type: "extension_ui_request", id: "d_session_send", method: "confirm", title: "Allow session_send?", message: "{}" },
  ]);
  await openBlockedSession(app);

  await app.waitFor("id:extension-prompt", { timeout: 10_000 });
  await app.waitFor("id:extension-prompt >> text:Allow memory?");
  expect(app.count("id:extension-prompt >> text:1 / 2")).toBe(1);

  // The bottom margin is real empty space above the composer island, not an
  // overlap that makes the card read as the composer's open-topped tray.
  await app.waitUntil(() => {
    const prompt = app.layout("id:extension-prompt");
    const bar = app.layout("id:composer-message-bar");
    // `mb-2.5` leaves 10pt clear separation above the unified three-island capsule.
    return !!prompt && !!bar && Math.abs(bar.y - (prompt.y + prompt.height) - 10) <= 1 && prompt.width <= 680.5;
  }, { timeout: 10_000 });

  await app.press("id:extension-prompt >> text:Allow");
  await app.waitFor("id:extension-prompt >> text:Allow session_send?");

  const source = await extensionDialogSource();
  expect(source).toContain('memory: "sparkle"');
  expect(source).toContain('session_send: "message"');
  expect(source).toContain("mx-auto mb-2.5 w-full max-w-[680px]");
  expect(source).toContain("rounded-2xl corner-squircle border-[0.5px] border-hairline bg-card p-3.5 shadow-raised dark:bg-card/95");
  expect(source).not.toContain("shadow-popover");
  expect(source).not.toContain("GLASS_REGULAR");
  expect(source).not.toContain("mx-4 -mb-2");
  expect(source).not.toContain("rounded-t-2xl");
  expect(source).not.toContain("border-b-0");
});

test("the modal keeps one shared implementation and one capped select scroller", async () => {
  const source = await extensionDialogSource();
  expect(source).toContain("{modalContent(false)}");
  expect(source).toContain('<Scroll class="max-h-72" contentClass="gap-1.5">');
});

test("the desktop modal counts queued requests, caps a long select, and submits or cancels every request kind", async () => {
  const options = Array.from({ length: 12 }, (_, index) => `Option ${String(index + 1).padStart(2, "0")}`);
  const app = await launch([
    { type: "extension_ui_request", id: "d_confirm_allow", method: "confirm", title: "Allow memory?", message: "{}" },
    {
      type: "extension_ui_request",
      id: "d_confirm_deny",
      method: "confirm",
      title: "Allow bash?",
      message: JSON.stringify({ command: "ls -la" }),
    },
    { type: "extension_ui_request", id: "d_select", method: "select", title: "Choose a migration", options },
    { type: "extension_ui_request", id: "d_input_submit", method: "input", title: "Name the patch", placeholder: "Patch name" },
    { type: "extension_ui_request", id: "d_input_cancel", method: "input", title: "Name the rollback", placeholder: "Rollback name" },
    { type: "extension_ui_request", id: "d_editor_save", method: "editor", title: "Edit release notes", prefill: "first line" },
    { type: "extension_ui_request", id: "d_editor_cancel", method: "editor", title: "Edit rollback notes", prefill: "discard me" },
  ]);
  await openBlockedSession(app);
  await app.waitFor("id:extension-prompt >> text:Allow memory?", { timeout: 10_000 });

  // Away from Chat the same queue is a modal instead of the inline composer card.
  await app.press("label:Settings");
  await app.waitFor("id:extension-dialog-panel", { timeout: 10_000 });
  await app.waitFor("id:extension-dialog-panel >> text:Allow memory?");
  expect(app.count("id:extension-dialog-panel >> text:1 / 7")).toBe(1);

  await app.press("id:extension-dialog-panel >> text:Allow");
  await app.waitFor("id:extension-dialog-panel >> text:Allow shell command?");
  expect(app.count("id:extension-dialog-panel >> text:1 / 6")).toBe(1);
  await app.press("id:extension-dialog-panel >> text:Deny");

  await app.waitFor("id:extension-dialog-panel >> text:Choose a migration");
  expect(app.count("id:extension-dialog-panel >> text:1 / 5")).toBe(1);
  const list = app.layout("id:extension-dialog-options");
  const panel = app.layout("id:extension-dialog-panel");
  expect(list).toBeTruthy();
  expect(panel).toBeTruthy();
  expect(list!.height).toBeLessThanOrEqual(288);
  expect(panel!.y).toBeGreaterThanOrEqual(0);
  expect(panel!.y + panel!.height).toBeLessThanOrEqual(780);

  await app.scroll("id:extension-dialog-options", 1000);
  await app.waitUntil(() => app.shows("id:extension-dialog-options >> text:Option 12"), { timeout: 10_000 });
  await app.press("id:extension-dialog-options >> text:Option 12");

  await app.waitFor("id:extension-dialog-panel >> text:Name the patch");
  expect(app.count("id:extension-dialog-panel >> text:1 / 4")).toBe(1);
  await app.type("label:Name the patch", "subagent-ready");
  expect(app.value("label:Name the patch")).toBe("subagent-ready");
  await app.press("id:extension-dialog-panel >> text:Submit");

  await app.waitFor("id:extension-dialog-panel >> text:Name the rollback");
  await app.type("label:Name the rollback", "discard me");
  expect(app.value("label:Name the rollback")).toBe("discard me");
  await app.press("id:extension-dialog-panel >> text:Cancel");

  await app.waitFor("id:extension-dialog-panel >> text:Edit release notes");
  expect(app.value("label:Edit release notes")).toBe("first line");
  await app.type("label:Edit release notes", "\nsecond line");
  expect(app.value("label:Edit release notes")).toContain("second line");
  await app.press("id:extension-dialog-panel >> text:Save");

  await app.waitFor("id:extension-dialog-panel >> text:Edit rollback notes");
  expect(app.value("label:Edit rollback notes")).toBe("discard me");
  await app.press("id:extension-dialog-panel >> text:Cancel");
  await app.waitUntil(() => app.count("id:extension-dialog-panel") === 0, { timeout: 10_000 });
}, 30_000);
