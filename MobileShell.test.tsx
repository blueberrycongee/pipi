// The phone's shell, against a real computer side: one root page — every Super
// Agent of every computer — with Settings pushed from its own gear, and a
// conversation pushed over the list.
//
//   node dev/run-mobile-tests.mjs MobileShell.test.tsx
//
// Run alone there is nothing to connect to: the tests report skips.
import { open, test } from "nsh/test";
import type { App } from "nsh/test";
import { computerTest, nativeComputerTest } from "./dev/mobile-test";

const HOST = "127.0.0.1:47711";
const CODE = "TESTC0DE2345";

const launch = (storage: Record<string, string> = {}) =>
  open("./App.tsx", { network: "live", locale: "en-US", platform: "ios", safeArea: { top: 59, bottom: 34 }, storage });

function expect(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

/** Paired, the phone lands on its one root page: the Super Agents. */
async function pair(app: App) {
  await app.press("id:setup-pair");
  await app.type("id:pair-address", HOST);
  await app.type("id:pair-code", CODE);
  await app.press("id:pair-connect");
  await app.waitFor("id:mobile-home", { timeout: 20_000 });
}

async function say(app: App, words: string) {
  await app.type("label:Message", words);
  await app.waitFor("id:composer-send", { timeout: 10_000 });
  await app.press("id:composer-send");
}


computerTest("one root page: the Super Agents, with no tab bar, no workspaces and no inbox", async () => {
  const app = await launch();
  await pair(app);

  // The list, not a conversation, and no floating tab bar under it.
  expect(!app.shows("id:mobile-chat-pane"), "no conversation is pushed until one is asked for");
  await app.waitFor("id:home-header");
  await app.waitFor("id:home-agent-default");
  expect(!app.shows("id:mobile-tab-bar"), "the phone has no bottom tab bar");
  for (const gone of ["Workspaces", "Inbox", "工作区", "收件箱"]) {
    expect(!app.texts().includes(gone), `the list never says ${gone}`);
  }
  // One add button and one settings button, nothing else in the head.
  expect(app.shows("id:home-persona-add") && app.shows("id:home-settings"), "the head holds a new Super Agent and settings");

  // Settings is pushed from the head and comes back to the same list.
  await app.press("id:home-settings");
  await app.waitFor("id:mobile-settings", { timeout: 10_000 });
  for (const title of ["Account & Devices", "Notifications & Permissions", "Display", "Advanced & Diagnostics"]) {
    await app.waitFor(`text:${title}`);
  }
  // A first-level settings page carries no engineering words.
  for (const word of ["Connection diagnostics", "Endpoint", "Route", "Keychain", "Daemon", "Worktree", "Git", "Code"]) {
    expect(!app.texts().includes(word), `the first-level settings page never says ${word}`);
  }

  // Its two second-level pages are native pushes of their own.
  await app.press("id:settings-computers");
  await app.waitFor("id:mobile-computers", { timeout: 10_000 });
  await app.waitFor("text:Test Mac", { timeout: 10_000 });
  await app.waitFor("id:computers-add");
  await app.back();
  await app.waitFor("id:mobile-settings", { timeout: 10_000 });

  await app.press("id:settings-diagnostics");
  await app.waitFor("id:mobile-diagnostics", { timeout: 10_000 });
  await app.waitFor("text:Connection diagnostics");
  await app.waitFor("id:settings-reconnect");
  await app.waitFor("id:settings-copy-diagnostics");
  await app.back();

  await app.waitFor("id:mobile-settings");
  await app.back();
  await app.waitFor("id:mobile-home", { timeout: 10_000 });
  expect(!app.shows("id:mobile-tab-bar"), "still no tab bar after coming back");
}, 60_000);

computerTest("a Super Agent's conversation is pushed over the list; its own header stands in the bar, and back returns", async () => {
  const app = await launch();
  await pair(app);

  await app.press("id:home-agent-default");
  await app.waitFor("id:mobile-chat-pane", { timeout: 20_000 });
  await app.waitFor("label:Message", { timeout: 20_000 });
  await app.waitFor("id:chat-back");
  await app.waitFor("id:persona-header-capsule");
  expect(app.shows("id:chat-persona-actions"), "a Super Agent's conversation carries its own menu");
  expect(app.count("id:persona-header") === 1, "the phone bar carries exactly one Super Agent identity");
  expect(!app.shows("id:chat-title"), "the bar adds no title over the Super Agent's own header");
  expect(!app.shows("id:mobile-tab-bar"), "no tab bar behind a conversation either");

  const back = app.layout("id:chat-back")!;
  const identity = app.layout("id:persona-header-capsule")!;
  const actions = app.layout("id:chat-persona-actions")!;
  expect(back && identity && actions, "all three pieces of the unified bar are laid out");
  expect(identity.x >= back.x + back.width, `identity must clear the back button (${JSON.stringify({ back, identity, actions })})`);
  expect(identity.x + identity.width <= actions.x, `identity must clear the actions button (${JSON.stringify({ back, identity, actions })})`);
  expect(Math.abs(identity.y + identity.height / 2 - (back.y + back.height / 2)) <= 1, "identity and back button share one bar line");
  expect(Math.abs(actions.y + actions.height / 2 - (back.y + back.height / 2)) <= 1, "actions and back button share one bar line");

  await app.press("id:persona-header-capsule");
  await app.waitFor("id:persona-note-persona", { timeout: 15_000 });
  expect(app.shows("id:mobile-chat-pane"), "the capsule opens Memory & Persona over the conversation it belongs to");
  await app.press("label:Close");
  await app.waitUntil(() => app.count("id:persona-note-persona") === 0, { timeout: 10_000 });

  await say(app, "hello from the shell test");
  await app.waitFor("text:/^You said: hello from the shell test$/i", { timeout: 20_000 });

  await app.press("id:chat-back");
  await app.waitUntil(() => !app.shows("id:mobile-chat-pane"), { timeout: 10_000 });
  await app.waitFor("id:mobile-home");
  await app.waitFor("id:home-agent-default");
}, 60_000);

computerTest("a very long Super Agent name truncates inside the unified bar instead of colliding with either button", async () => {
  const app = await launch();
  await pair(app);

  const longName = "A Super Agent With An Extraordinarily Long Name That Must Never Collide";
  await app.press("id:home-persona-add");
  await app.waitFor("id:persona-name-input", { timeout: 10_000 });
  await app.type("id:persona-name-input", longName);
  await app.type("id:persona-description-input", "Stress-tests the conversation bar truncation");
  await app.press("id:persona-create-submit");
  await app.waitFor("id:mobile-chat-pane", { timeout: 25_000 });
  await app.waitFor("id:persona-header-capsule", { timeout: 15_000 });

  const back = app.layout("id:chat-back")!;
  const identity = app.layout("id:persona-header-capsule")!;
  const actions = app.layout("id:chat-persona-actions")!;
  expect(back && identity && actions, "all three pieces of the unified bar are laid out for a long name");
  expect(identity.x >= back.x + back.width, `long identity must clear back (${JSON.stringify({ back, identity, actions })})`);
  expect(identity.x + identity.width <= actions.x, `long identity must clear actions (${JSON.stringify({ back, identity, actions })})`);
  expect(identity.height <= 44, `long identity stays on the one-line bar (${JSON.stringify(identity)})`);
}, 60_000);

computerTest("the iMessage composer embeds send/stop inside the bubble and lets users queue a second message while running", async () => {
  const app = await launch();
  await pair(app);

  await app.press("id:home-agent-default");
  await app.waitFor("id:mobile-chat-pane", { timeout: 20_000 });
  await app.waitFor("label:Message", { timeout: 20_000 });

  // Idle and empty: the embedded seat is the microphone, never send or stop.
  expect(app.shows("id:voice-dictation"), "idle empty bubble offers voice dictation");
  expect(!app.shows("id:composer-send"), "idle empty bubble hides the send button");
  expect(!app.shows("id:composer-stop"), "idle empty bubble hides the stop button");

  // Typing reveals the embedded send button inside the bubble; pressing it sends cleanly.
  const restingIdentityWidth = app.layout("id:persona-header-capsule")!.width;
  await app.type("label:Message", "slow check");
  await app.waitFor("id:composer-send", { timeout: 10_000 });
  expect(!app.shows("id:voice-dictation"), "typing replaces voice dictation with send");
  expect(!app.shows("id:composer-stop"), "typing hides the stop button");
  const field = app.layout("id:mobile-composer-field");
  const sendBtn = app.layout("id:composer-send");
  expect(
    field && sendBtn && sendBtn.x >= field.x && sendBtn.x + sendBtn.width <= field.x + field.width + 1 && sendBtn.y >= field.y && sendBtn.y + sendBtn.height <= field.y + field.height + 1,
    "send button is embedded inside the input bubble",
  );
  await app.press("id:composer-send");

  // While running with an empty field, the embedded stop button takes the same bottom-right seat.
  await app.waitFor("id:composer-stop", { timeout: 10_000 });
  await app.waitFor("id:persona-header-working", { timeout: 10_000 });
  const runningIdentityWidth = app.layout("id:persona-header-capsule")!.width;
  expect(Math.abs(runningIdentityWidth - restingIdentityWidth) <= 0.5, "the quiet running cue never shifts the identity capsule");
  const stopBtn = app.layout("id:composer-stop");
  expect(
    field && stopBtn && stopBtn.x >= field.x && stopBtn.x + stopBtn.width <= field.x + field.width + 1,
    "stop button is embedded inside the input bubble",
  );

  // Typing a follow-up while running swaps stop for send so the user can send a second message without stopping.
  await app.type("label:Message", "second message while running");
  await app.waitFor("id:composer-send", { timeout: 10_000 });
  expect(!app.shows("id:composer-stop"), "typing while running replaces stop with send");
  await app.press("id:composer-send");
  await app.waitFor("text:/^You said: second message while running$/i", { timeout: 25_000 });
}, 60_000);

nativeComputerTest("the menu's memory entry opens the Super Agent notebook without leaving the conversation", async () => {
  const app = await launch();
  await pair(app);
  await app.press("id:home-agent-default");
  await app.waitFor("id:mobile-chat-pane", { timeout: 20_000 });
  await app.waitFor("label:Message", { timeout: 20_000 });

  await app.press("id:chat-persona-actions");
  await app.press("id:chat-back");
  expect(app.shows("id:mobile-chat-pane"), "the first tap outside the menu only dismisses it");
  await app.press("id:chat-back");
  await app.waitUntil(() => !app.shows("id:mobile-chat-pane"), { timeout: 10_000 });

  await app.press("id:home-agent-default");
  await app.waitFor("id:mobile-chat-pane", { timeout: 20_000 });
  await app.press("id:chat-persona-actions");
  await app.chooseMenuItem("Memory & Persona");
  await app.waitFor("id:persona-note-persona", { timeout: 15_000 });
  expect(app.shows("id:mobile-chat-pane"), "the conversation stays under the notebook");
}, 60_000);

nativeComputerTest("a background helper failure never leaks an attention banner or failure badge onto the chat chrome", async () => {
  const app = await launch();
  await pair(app);
  await app.press("id:home-agent-default");
  await app.waitFor("label:Message");
  await say(app, "delegate failure");
  await app.waitUntil(() => app.texts().some((t) => t.includes("Started a helper session")), { timeout: 50_000 });
  await app.wait(1000);
  expect(!app.shows("id:attention-banner"), "chat top chrome never shows a background failure banner");
  expect(!app.shows("id:sessions-failed"), "back button never shows a red failure badge for coding subtasks");
}, 60_000);

nativeComputerTest("long-pressing a Super Agent opens its native context menu without opening the conversation", async () => {
  const app = await launch();
  await pair(app);
  await app.longPress("id:home-agent-default");
  await app.chooseMenuItem("Memory & Persona");
  await app.waitFor("id:persona-note-persona");
  expect(!app.shows("id:mobile-chat-pane"), "the conversation was not opened by the long press");
}, 60_000);

nativeComputerTest("My Computers keeps its row and the row's menu separate", async () => {
  const app = await launch();
  await pair(app);
  await app.press("id:home-settings");
  await app.press("id:settings-computers");
  await app.waitFor("id:computer-name-Test Mac");
  await app.press("id:computer-more-Test Mac");
  await app.chooseMenuItem("Edit addresses");
  await app.waitFor("text:Edit Addresses");
}, 60_000);

// The test runner has no network stack for the control server.
test.skip("the status line under the bar never stacks two pills", async () => {
  const app = await launch();
  await pair(app);
  await app.press("id:home-agent-default");
  await app.waitFor("id:mobile-chat-pane", { timeout: 20_000 });
  await app.waitFor("label:Message", { timeout: 20_000 });

  // A dropped network shows the reconnect line, and only it: the slot is shared.
  await fetch("http://127.0.0.1:47713/drop?ms=3000");
  await app.waitFor("id:link-status", { timeout: 10_000 });
  expect(!app.shows("id:attention-banner"), "the reconnect line and the attention banner never stand together");
  await app.waitUntil(() => !app.shows("id:link-status"), { timeout: 30_000 });
}, 60_000);
