// pipi on a phone, against a real computer side: the remote host on a
// scripted agent, and the cloud.
//
//   node dev/run-mobile-tests.mjs                 # starts both, then runs this headless
//   node dev/run-mobile-tests.mjs --target ios    # the same in the simulator
//
// Run alone (`nsh test Mobile.test.tsx`, or with every test of the folder)
// there is nothing to connect to: the tests that need the computer side find
// that out at declaration time and report a skip.
import { open, test } from "nsh/test";
import type { App } from "nsh/test";
import { computerTest, headlessComputerTest, nativeComputerTest } from "./dev/mobile-test";
import { summarizeAttention } from "./mobile/attention";
import { formatReconnectStatus, inferAddressRoutes, linkRouteDiagnosticText, linkRouteText } from "./mobile/kit";
import type { DaemonSession } from "./pi/daemon";
import { normalizeAddressEntry } from "./remote/store";

const HOST = "127.0.0.1:47711";
const CODE = "TESTC0DE2345";
const CLOUD = "http://127.0.0.1:47712";

const launch = (storage: Record<string, string> = {}) => open("./App.tsx", { network: "live", locale: "en-US", storage });

function expect(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

/** The scripted agent echoes the message, ignoring native keyboard capitalization. */
const replied = (app: App, words: string) => app.waitUntil(
  () => app.texts().some((text) => text.toLowerCase() === `you said: ${words.toLowerCase()}`),
  { timeout: 20_000 },
);

/** Paired, the phone lands on its one root page: the Super Agents. */
async function pair(app: App) {
  await app.press("id:setup-pair");
  await app.type("id:pair-address", HOST);
  await app.type("id:pair-code", "testc0de-2345");
  await app.press("id:pair-connect");
  await app.waitFor("id:mobile-home", { timeout: 20_000 });
}

/** A Super Agent's conversation is pushed over the list by pressing its row. */
async function intoChat(app: App) {
  await app.waitFor("id:home-agent-default", { timeout: 20_000 });
  await app.press("id:home-agent-default");
  await app.waitFor("label:Message", { timeout: 20_000 });
}

/** Back from the conversation to the Super Agent list. */
async function leaveChat(app: App) {
  await app.press("id:chat-back");
  await app.waitUntil(() => !app.shows("id:mobile-chat-pane"), { timeout: 10_000 });
  await app.waitFor("id:mobile-home");
}

async function pairByHand(app: App) {
  await pair(app);
  await intoChat(app);
}

/** Return is the phone's newline key; sending is always the capsule's explicit send button. */
async function sendComposer(app: App) {
  await app.waitFor("id:composer-send", { timeout: 10_000 });
  await app.press("id:composer-send");
}

/**
 * Whether the computer side is up (`dev/run-mobile-tests.mjs` started it), found out once by pairing with it;
 * and its id, which a pairing link names.
 */
async function computerSide(): Promise<string> {
  const app = await launch();
  await pair(app);
  return (JSON.parse(app.storage()["pipi.remote.v1"]) as { hosts: { id: string }[] }).hosts[0].id;
}

test("a fresh install asks for a computer, and says what is wrong with what is typed", async () => {
  const app = await launch();
  await app.waitFor("id:setup-pair");
  await app.waitFor("text:Sign in with Account");
  await app.press("id:setup-pair");
  await app.waitFor("text:Or enter what the computer shows");
  await app.type("id:pair-address", "not an address");
  await app.type("id:pair-code", CODE);
  await app.press("id:pair-connect");
  await app.waitFor("text:Enter the address shown on the computer, like 192.168.1.5.");

  // A malformed pipi:// pairing link reports an invalid-link error instead of a generic address prompt.
  await app.clear("id:pair-address");
  await app.type("id:pair-address", "pipi://pair?bad=1");
  await app.press("id:pair-connect");
  await app.waitFor("text:That pairing link is not valid. Copy a fresh one from your computer.");
});

computerTest("pairs with a code typed by hand, then drives the computer's agent from the Super Agent row", async () => {
  const app = await launch();
  await app.waitFor("id:setup-pair");
  await pairByHand(app);
  await app.type("label:Message", "hello from the phone");
  await sendComposer(app);
  await replied(app, "hello from the phone");

  // Back on the list there is one row — Pip — and no computer name under the title while the link is healthy.
  await leaveChat(app);
  await app.waitFor("id:home-agent-default");
  expect(!app.texts().includes("Test Mac"), "a healthy link says nothing under the page's name");
  expect(!app.shows("id:mobile-tab-bar"), "there is no tab bar to come back to");

  await app.press("id:home-settings");
  await app.waitFor("id:mobile-settings", { timeout: 10_000 });
  await app.waitFor("text:Account & Devices");
  await app.waitFor("id:settings-alerts");
});

computerTest("a wrong code is refused, in words", async () => {
  const app = await launch();
  await app.press("id:setup-pair");
  await app.type("id:pair-address", HOST);
  await app.type("id:pair-code", "AAAA-BBBB-CCCC");
  await app.press("id:pair-connect");
  await app.waitFor("text:Could not connect", { timeout: 20_000 });
  await app.waitFor("text:That code did not match. Check it on the computer, or make a new one there.");
  await app.press("id:connect-cancel");
  await app.waitFor("id:setup-pair");
});

computerTest("signed in, finds the computer through the cloud and is let in at the computer", async () => {
  const app = await launch({ "pipi.remote.v1": JSON.stringify({ hosts: [], cloudUrl: CLOUD }) });
  await app.press("id:setup-signin");
  await app.type("label:Email", "pip@example.com");
  await app.press("text:Send Code");
  await app.waitFor("text:/^Enter the code sent to pip@example[.]com[.]$/i", { timeout: 10_000 });
  await app.type("label:Sign-in code, 6 digits", "424242");
  await app.waitFor("text:Test Mac", { timeout: 10_000 });
  await app.waitFor("text:Online · confirm on the computer to connect");
  await app.press("id:computer-name-Test Mac");
  // The computer asks its user; the phone shows the code to compare meanwhile.
  await app.waitFor("text:Confirm on your computer", { timeout: 10_000 });
  const code = app.texts().find((text) => /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/.test(text));
  expect(code, "the confirmation code is on screen");
  await app.waitFor("id:mobile-home", { timeout: 20_000 });
  await app.press("id:home-settings");
  await app.waitFor("id:mobile-settings", { timeout: 10_000 });
  await app.waitFor("id:settings-computers");
});

headlessComputerTest("a scanned pairing code opens the app and connects; the next launch returns without a code", async () => {
  const hostId = await computerSide();
  const link = `pipi://pair?v=1&id=ignored-until-proven&n=Test%20Mac&a=${encodeURIComponent(HOST)}&c=${CODE}`;
  // The link names a computer id this one is not: an address that answers as another computer is offered nothing.
  const wrong = await open("./App.tsx", { network: "live", locale: "en-US", urlScheme: link });
  await wrong.waitFor("text:Could not connect", { timeout: 20_000 });

  const scanned = await open("./App.tsx", { network: "live", locale: "en-US", urlScheme: link.replace("ignored-until-proven", hostId) });
  await scanned.waitFor("id:mobile-home", { timeout: 20_000 });

  // What the phone kept: the computer and this phone's key for it, and nothing of the code.
  const kept = scanned.storage()["pipi.remote.v1"];
  const keptSecrets = scanned.storage()["pipi.remote.secrets.v1"] ?? "";
  expect(kept.includes(hostId) && !kept.includes(CODE) && !kept.includes("deviceKey"), "the host id is kept, plaintext keys and the code are not");
  expect(keptSecrets.includes("device-key"), "the device key moved to the secret namespace");
  const again = await launch({ "pipi.remote.v1": kept, "pipi.remote.secrets.v1": keptSecrets });
  await again.waitFor("id:mobile-home", { timeout: 20_000 });
  await intoChat(again);

  // Left in the background and back: the connection is checked, and the conversation goes on.
  await again.setLifecycle("background");
  await again.setLifecycle("active");
  await again.type("label:Message", "still there?");
  await sendComposer(again);
  await replied(again, "still there?");

  // Disconnecting goes back to the computers, where this one is listed.
  again.onDialog(() => "Disconnect");
  await leaveChat(again);
  await again.press("id:home-settings");
  await again.press("id:settings-diagnostics");
  await again.waitFor("id:settings-disconnect", { timeout: 10_000 });
  await again.press("id:settings-disconnect");
  await again.waitFor("id:setup-pair", { timeout: 10_000 });
  await again.waitFor("text:Test Mac");
});

/** Calls the computer-side control server (`run-mobile-tests.mjs`), when the test runner can reach it. */
const CONTROL = "http://127.0.0.1:47713";
let controlReady: boolean | undefined;
const control = async (path: string) => {
  if (controlReady === false) return false;
  try {
    await fetch(`${CONTROL}${path}`);
    controlReady = true;
    return true;
  } catch {
    controlReady = false;
    return false;
  }
};

// The test runner has no network stack for the control server.
test.skip("a network drop is a quiet state that fixes itself; nothing is lost", async () => {
  const app = await launch();
  await pairByHand(app);
  await app.type("label:Message", "a slow answer please");
  await sendComposer(app);

  // Cut the network between the phone and the computer.
  await control("/drop?ms=3000");
  await app.waitFor("text:Reconnecting", { timeout: 10_000 });
  // The pill is a button: a press hurries the next try along.
  await app.press("id:link-status");

  // The connection comes back on its own.
  await app.waitUntil(() => !app.texts().some((t) => t.startsWith("Reconnecting")), { timeout: 30_000 });
  await app.waitFor("text:/^You said: /i", { timeout: 20_000 });
});

computerTest("attaches an image and the agent sees it", async () => {
  const app = await launch();
  await pairByHand(app);

  // Paste a small PNG: it lands in the attachment tray, not in the text.
  await app.paste("label:Message", { files: ["icon.png"] });
  await app.waitFor("id:composer-image");

  // Sending it: the agent reports what it received (with dynamic bytes and hash, so substring check).
  await sendComposer(app);
  await app.waitUntil(() => app.texts().some((t) => t.startsWith("You sent 1 image")), { timeout: 30_000 });
}, 45_000);

computerTest("approves a shell command the agent asks to run", async () => {
  const app = await launch();
  await pairByHand(app);

  await app.type("label:Message", "approve");
  await sendComposer(app);
  await app.waitFor("text:Allow shell command?", { timeout: 25_000 });
  await app.press("text:Allow");
  await app.waitUntil(() => app.texts().some((t) => t.includes("12 of 12")), { timeout: 25_000 });
}, 60_000);

computerTest("delegates to a sub-agent session and reports its answer", async () => {
  const app = await launch();
  await pairByHand(app);

  await app.type("label:Message", "delegate");
  await sendComposer(app);
  await app.waitUntil(() => app.texts().some((t) => t.includes("Started a helper session")), { timeout: 50_000 });
}, 70_000);

computerTest("a Super Agent's conversation keeps only floating glass — back and its own menu; back returns to the list it is a row of", async () => {
  const app = await open("./App.tsx", {
    network: "live",
    locale: "en-US",
    platform: "ios",
    safeArea: { top: 59, bottom: 34 },
  });
  await pairByHand(app);

  // Floating glass controls at the top, no editable title, and no small-screen diff review.
  await app.waitFor("id:chat-back");
  await app.waitFor("id:chat-persona-actions");
  expect(!app.shows("id:open-diff"), "phone top chrome no longer carries a diff review button");
  expect(!app.shows("id:session-title"), "phone top chrome should not render a renameable title");
  expect(!app.shows("id:chat-title"), "a Super Agent says who it is itself; the bar adds no title");

  await app.type("label:Message", "hello gestures");
  await sendComposer(app);
  await replied(app, "hello gestures");

  // Back to the list: the Super Agent is a row there, and a press pushes its conversation again as it was left.
  await leaveChat(app);
  await app.waitFor("id:home-agent-default");
  expect(!app.shows("label:Hide sidebar"), "the phone never repeats desktop's Hide sidebar button");
  await app.press("id:home-agent-default");
  await app.waitFor("id:mobile-chat-pane", { timeout: 10_000 });
  await app.waitUntil(() => app.texts().some((t) => t.toLowerCase().includes("hello gestures")), { timeout: 10_000 });
}, 60_000);

nativeComputerTest("a background helper failure stays out of the back button and waits in the Super Agent's progress list", async () => {
  const app = await launch();
  await pairByHand(app);

  // "delegate failure" starts a session under this one and makes that helper fail
  // deterministically: coding subtasks stay out of the IM back button and banners.
  await app.type("label:Message", "delegate failure");
  await sendComposer(app);
  await app.waitUntil(() => app.texts().some((t) => t.includes("Started a helper session")), { timeout: 50_000 });
  expect(!app.shows("id:sessions-failed"), "back button never shows a failure mark for coding subtasks");
  expect(!app.shows("id:attention-banner"), "no failure banner interrupts the conversation");

  // Its progress list is a press from the Super Agent's own menu, in human words.
  await app.press("id:chat-persona-actions");
  await app.chooseMenuItem("Background Progress");
  await app.waitFor("id:chat-progress-0", { timeout: 10_000 });
  expect(app.texts().some((text) => text.includes("Unfinished") || text.includes("Done")), "the progress line is human");
  await app.press("id:chat-progress-0");

  // Inside the helper now: the chip beside the back button leads up to what started it.
  await app.waitFor("id:parent-chip", { timeout: 20_000 });
  await app.press("id:parent-chip");
  await app.waitUntil(() => app.texts().some((t) => t.includes("Started a helper session")), { timeout: 20_000 });

  await leaveChat(app);
  await app.waitFor("id:home-agent-default");
}, 90_000);

computerTest("mobile ergonomics: bottom-docked composer, a Super Agent message bar, and phone text sizing", async () => {
  const app = await launch();
  await pairByHand(app);

  expect(app.shows("id:composer-docked"), "composer is docked at the bottom on a phone welcome");
  expect(!app.shows("id:attach-image"), "photo attachment is not in the editor");

  // Empty bubble stays clean; typing reveals the embedded send button inside the bubble.
  expect(!app.shows("id:composer-send"), "empty bubble hides the embedded send button");
  await app.type("label:Message", "Please check the build");
  await app.waitFor("id:composer-send");
  await sendComposer(app);
  await replied(app, "Please check the build");

  // A vertical drag reads the conversation; it never leaves it.
  await app.drag("id:mobile-chat-pane", { y: 180 });
  await app.wait(250);
  expect(app.shows("id:mobile-chat-pane") && app.shows("id:chat-back"), "a vertical drag stays in the conversation");

  expect(!app.texts().includes("Claude Sonnet 4.5"), "a Super Agent keeps its own model; the bar offers no model chip");
  let attachmentSheet: { title?: string | null; buttons?: string[]; sheet?: boolean } | undefined;
  app.onDialog((dialog) => {
    attachmentSheet = { buttons: dialog.buttons, sheet: dialog.sheet };
    return null;
  });
  await app.press("id:composer-add");
  await app.waitUntil(() => attachmentSheet !== undefined, { timeout: 10_000 });
  expect(attachmentSheet?.sheet === true, "the plus button uses a compact native action sheet");
  expect(JSON.stringify(attachmentSheet?.buttons) === JSON.stringify(["Photo Library", "Choose File", "Cancel"]), "the plus sheet carries only photo/file/cancel");
  expect(!app.shows("id:composer-option-model"), "a Super Agent keeps its own model out of the compact attachment sheet");
  expect(!app.shows("id:composer-options-sheet"), "the options drawer never opens from the plus button");

  // Settings exposes the reading text size, and no code size at all.
  await leaveChat(app);
  await app.press("id:home-settings");
  await app.waitFor("id:mobile-settings");
  await app.waitFor("text:Text size");
  expect(!app.texts().includes("Code"), "the phone settings no longer offer a code text size");
  await app.scroll("id:mobile-settings", 2000);
  await app.press("label:Increase body text size");
  await app.waitFor("text:15 pt");
}, 60_000);

computerTest("pasting a pipi://pair link enables Connect without a separate pairing code", async () => {
  const hostId = await computerSide();
  const app = await launch();
  await app.press("id:setup-pair");
  await app.waitFor("id:pair-paste");
  expect(!app.enabled("id:pair-connect"), "Connect stays disabled when address and code are empty");

  const link = `pipi://pair?v=2&id=${encodeURIComponent(hostId)}&n=Test%20Mac&a=${encodeURIComponent(HOST)}&c=${CODE}`;
  await app.paste("id:pair-address", { text: link });
  expect(app.enabled("id:pair-connect"), "Connect enables immediately for a pipi://pair link without typing a code");

  await app.press("id:pair-connect");
  await app.waitFor("id:mobile-home", { timeout: 20_000 });
}, 40_000);

test("route/Tailscale helpers and self-hosted Access Secret sign-in flow", async () => {
  // Plain route labels cover all four transports without colored badge chrome.
  expect(linkRouteText("tailscale", "my-mac.tailnet.ts.net:47600") === "Connected", "healthy route text stays quiet");
  expect(linkRouteText("direct", "https://mac.example.com") === "Connected", "healthy direct route text stays quiet");
  expect(linkRouteDiagnosticText("tailscale", "my-mac.tailnet.ts.net:47600").includes("Tailscale"), "tailscale detail stays available in diagnostics");
  expect(linkRouteDiagnosticText("direct", "https://mac.example.com").includes("Direct connection"), "direct detail stays available in diagnostics");

  const inferred = inferAddressRoutes(["192.168.1.5:47600", "100.64.0.10:47600", "https://mac.example.com"], true);
  expect(
    inferred.join(",") === "tailscale,direct,lan,relay",
    `expected tailscale,direct,lan,relay, got ${inferred.join(",")}`,
  );

  // Reconnect status upgrades with "Tap to retry" past 4s and surfaces offline/relay reasons even when `reason` carries human-readable detail.
  const now = 20_000;
  const early = formatReconnectStatus(
    { name: "reconnecting", code: "unreachable", reason: "Nothing answered at 192.168.1.5:47600", since: now - 1_500, attempt: 1 },
    "Test Mac",
    now,
  );
  expect(early.label.startsWith("Reconnecting") && !early.showRetry, "early reconnect omits Tap to retry");
  const late = formatReconnectStatus(
    { name: "reconnecting", code: "offline", reason: "That computer is not connected", since: now - 5_000, attempt: 3 },
    "Test Mac",
    now,
  );
  expect(late.showRetry && late.label.includes("Computer offline") && late.label.includes("Tap to retry"), "late offline reconnect includes reason and Tap to retry");
  const cloudDown = formatReconnectStatus(
    { name: "reconnecting", code: "cloud_unreachable", reason: "The cloud could not be reached", since: now - 2_000, attempt: 2 },
    "Test Mac",
    now,
  );
  expect(!cloudDown.showRetry && cloudDown.label === "Reconnecting…", "early cloud reconnect does not expose relay implementation detail");

  // Address normalization auto-brackets bare IPv6 and strips trailing slashes for EditAddressSheet.
  expect(normalizeAddressEntry("fd7a:115c:a1e0::1") === "[fd7a:115c:a1e0::1]", "bare IPv6 is bracketed");
  expect(normalizeAddressEntry("https://mac.example.com/") === "https://mac.example.com", "trailing slash is stripped");
  expect(normalizeAddressEntry("not an address") === undefined, "invalid address is rejected");

  // Self-hosted relay sign-in probes /healthz and auto-switches to Access Secret when supported, while respecting an explicit Email Code choice.
  const relayMock = "https://relay.example.com";
  const app = await open("./App.tsx", {
    locale: "en-US",
    storage: { "pipi.remote.v1": JSON.stringify({ hosts: [], cloudUrl: relayMock }) },
    network: {
      [`GET ${relayMock}/healthz`]: {
        body: { ok: true, service: "pipi-cloud", v: 1, authModes: ["secret", "email"] },
      },
    },
  });
  await app.press("id:setup-signin");
  await app.waitFor("id:relay-server");
  await app.waitFor("text:Send Code");
  await app.press("id:relay-check");
  await app.waitFor("id:relay-secret", { timeout: 5_000 });
  await app.waitFor("id:relay-secret-submit");
  expect(!app.enabled("id:relay-secret-submit"), "Access Secret submit stays disabled until a secret is typed");
  await app.type("id:relay-secret", "my-self-hosted-secret");
  expect(app.enabled("id:relay-secret-submit"), "Access Secret submit enables once server and secret are entered");
  // Explicitly choosing Email Code is preserved across subsequent Check presses.
  await app.press("text:Email Code");
  await app.waitFor("id:relay-email");
  await app.press("id:relay-check");
  await app.wait(200);
  await app.waitFor("id:relay-email");
});

test("background attention summary", async () => {
  const make = (partial: Partial<DaemonSession> & { id: string }): DaemonSession => ({
    title: partial.id,
    cwd: "/tmp/demo",
    agentId: "claude",
    agentName: "Claude Code",
    driver: "external",
    runtimeMode: "approval-required",
    status: "idle",
    unread: false,
    loaded: true,
    depth: 0,
    createdAt: 1,
    lastActive: 1,
    ...partial,
  });

  const summary = summarizeAttention(
    [
      make({ id: "open", persona: true, status: "blocked", unread: true }),
      make({ id: "child-failed", status: "failed" }),
      make({ id: "bg-blocked", persona: true, status: "blocked" }),
      make({ id: "bg-working", persona: true, status: "working" }),
      make({ id: "bg-failed", persona: true, status: "failed" }),
      make({ id: "bg-unread", persona: true, status: "idle", unread: true }),
    ],
    "open",
    undefined,
  );
  expect(summary.blocked.length === 1 && summary.blocked[0].id === "bg-blocked", "excludes open session and counts blocked Super Agents");
  expect(summary.working.length === 1 && summary.working[0].id === "bg-working", "counts background working Super Agent");
  expect(summary.failed.length === 1 && summary.failed[0].id === "bg-failed", "filters out non-persona failed subtasks");
  expect(summary.unread.length === 1 && summary.unread[0].id === "bg-unread", "counts background unread Super Agent");
  expect(summary.totalAttention === 2 && summary.topKind === "blocked", "topKind prioritizes blocked and excludes failed from badge attention");

});

computerTest("minimal top chrome and the diagnostics page's pushed edit-addresses", async () => {
  const app = await launch();
  await pair(app);

  // The list's head keeps only the two actions; nothing floats over the middle of the list.
  expect(!app.shows("id:active-agents-pill"), "no cluttered center pill over the list");

  // Addresses live in the diagnostics page, a native push from Settings.
  await app.press("id:home-settings");
  await app.waitFor("id:mobile-settings", { timeout: 10_000 });
  await app.press("id:settings-diagnostics");
  await app.waitFor("id:mobile-diagnostics", { timeout: 10_000 });
  await app.waitFor("id:settings-reconnect");
  await app.waitFor("id:settings-edit-addresses");
  await app.press("id:settings-edit-addresses");
  await app.waitFor("id:edit-address-input");
  await app.waitFor("id:edit-address-save");
}, 60_000);
