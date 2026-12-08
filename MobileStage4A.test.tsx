// Stage 4A iPhone client acceptance: two computers on one account, lightweight
// pooled-host session summaries, and one Super Agent list across both — a
// blocked Super Agent on the other computer waits in the one banner at the top
// and leads straight to its conversation.
// Runs with the two-computer fixture from `dev/run-mobile-tests.mjs`.
import { open } from "nsh/test";
import type { App } from "nsh/test";
import { computerTest } from "./dev/mobile-test";

const CLOUD = "http://127.0.0.1:47712";
const launch = (storage: Record<string, string> = {}) => open("./App.tsx", { network: "live", locale: "en-US", storage });

function expect(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

interface KeptHost {
  id: string;
  name: string;
}
const keptHosts = (app: App): KeptHost[] => {
  try {
    return (JSON.parse(app.storage()["pipi.remote.v1"] ?? "{}") as { hosts?: KeptHost[] }).hosts ?? [];
  } catch {
    return [];
  }
};

async function signInAndPairPrimary(app: App) {
  await app.press("id:setup-signin");
  await app.type("label:Email", "pip@example.com");
  await app.press("text:Send Code");
  await app.waitFor("text:/^Enter the code sent to pip@example[.]com[.]$/i", { timeout: 10_000 });
  await app.type("label:Sign-in code, 6 digits", "424242");
  await app.waitFor("text:Test Mac", { timeout: 12_000 });
  await app.waitFor("text:Second Mac", { timeout: 12_000 });
  await app.press("id:computer-name-Test Mac");
  // This first cloud pairing is the manual trust anchor enrollment. Stage 4A's
  // second computer must never show this approval path.
  await app.waitFor("text:Confirm on your computer", { timeout: 10_000 });
  await app.waitFor("id:mobile-home", { timeout: 22_000 });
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

async function sendPrompt(app: App, prompt: string) {
  await app.paste("label:Message", { text: prompt });
  await app.waitFor("id:composer-send", { timeout: 10_000 });
  await app.press("id:composer-send");
}

/** Makes another computer the one in hand from the computers page. */
async function switchTo(app: App, name: string) {
  await app.press("id:home-settings");
  await app.waitFor("id:mobile-settings", { timeout: 15_000 });
  await app.press("id:settings-computers");
  await app.waitFor("id:mobile-computers", { timeout: 15_000 });
  await app.waitFor(`text:${name}`, { timeout: 15_000 });
  await app.press(`id:computer-name-${name}`);
  await app.waitFor("id:mobile-home", { timeout: 25_000 });
}

computerTest("two computers, one Super Agent list, and a waiting banner that crosses hosts", async () => {
  const app = await launch({ "pipi.remote.v1": JSON.stringify({ hosts: [], cloudUrl: CLOUD }) });
  await signInAndPairPrimary(app);

  // Same-account enrollment must persist both computers before any manual switch.
  await app.waitUntil(() => keptHosts(app).some((host) => host.name === "Second Mac"), { timeout: 25_000 });
  const hosts = keptHosts(app);
  const primary = hosts.find((host) => host.name === "Test Mac");
  const secondary = hosts.find((host) => host.name === "Second Mac");
  expect(primary?.id, "the manually paired primary computer is saved");
  expect(secondary?.id && secondary.id !== primary.id, "the second computer was delegated automatically");
  const remote = app.storage()["pipi.remote.v1"] ?? "";
  const secrets = app.storage()["pipi.remote.secrets.v1"] ?? "";
  expect(remote.includes('"delegation"'), "public delegated certificates are kept as account metadata");
  expect(!remote.includes("privateKey"), "ordinary remote metadata never carries the signing private key");
  expect(!remote.includes('"deviceKey"'), "ordinary remote metadata still carries no host device keys");
  expect(secrets.includes("delegated-device-identity"), "the delegated signing identity lives in the secret namespace");

  // A Super Agent on the primary: one row, opened by a press, and a word said in it.
  await intoChat(app);
  await sendPrompt(app, "hello from the primary");
  await app.waitFor("text:/^You said: hello from the primary$/i", { timeout: 20_000 });
  await leaveChat(app);
  await app.waitFor("id:home-agent-default", { timeout: 10_000 });

  await switchTo(app, "Second Mac");
  await app.waitUntil(() => keptHosts(app).some((host) => host.name === "Second Mac"), { timeout: 25_000 });

  // On the second computer its own Pip stops on a shell command and waits.
  await intoChat(app);
  await sendPrompt(app, "approve secondary triage");
  await app.waitFor("text:Allow shell command?", { timeout: 20_000 });
  await leaveChat(app);

  // Back on the first computer, the other one's waiting Super Agent floats to
  // the top of the list without any non-IM warning banner above the list.
  await switchTo(app, "Test Mac");
  await app.waitUntil(() => app.texts().includes("Waiting for your confirmation"), { timeout: 25_000 });
  expect(!app.shows("id:home-waiting"), "the list uses row sorting rather than a top warning banner");
  expect(!app.shows("id:mobile-tab-bar"), "there is no tab bar to carry the attention");
  expect(!app.texts().includes("Inbox") && !app.texts().includes("Workspaces"), "the list stays free of inboxes and workspaces");

  // Pressing the waiting Super Agent row leads straight to the approval on the other computer.
  await app.press("text:Waiting for your confirmation");
  await app.waitFor("text:Allow shell command?", { timeout: 25_000 });

}, 140_000);
