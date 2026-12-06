// Stage 4B iPhone client acceptance: mobile Super Agent creation,
// Voice-to-Agent dictation into the editable draft, and native QR pairing.
// Runs with the computer-side fixture from `dev/run-mobile-tests.mjs`.
import { open } from "nsh/test";
import type { App } from "nsh/test";
import { computerTest, headlessComputerTest } from "./dev/mobile-test";

const HOST = "127.0.0.1:47711";
const CODE = "TESTC0DE2345";

const launch = (storage: Record<string, string> = {}) => open("./App.tsx", { network: "live", locale: "en-US", platform: "ios", storage });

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

async function computerSide(): Promise<string> {
  const app = await launch();
  await pair(app);
  return (JSON.parse(app.storage()["pipi.remote.v1"]) as { hosts: { id: string }[] }).hosts[0].id;
}

computerTest("the mobile Super Agent creation sheet opens, fills, creates, and lands on the new persona", async () => {
  const app = await launch();
  await pair(app);

  // The Super Agents are the list; the head's plus makes a new one.
  await app.waitFor("id:home-agent-default");
  await app.waitFor("id:home-persona-add");
  await app.press("id:home-persona-add");
  await app.waitFor("id:mobile-persona-create", { timeout: 10_000 });
  await app.waitFor("id:persona-name-input");
  await app.type("id:persona-name-input", "Mobile Reviewer");
  await app.type("id:persona-description-input", "Reviews phone diffs carefully");
  expect(app.enabled("id:persona-create-submit"), "a named persona can be created from the phone");
  await app.press("id:persona-create-submit");
  await app.waitUntil(() => !app.shows("id:mobile-persona-create"), { timeout: 25_000 });
  // Created, its conversation is pushed over the list…
  await app.waitFor("id:mobile-chat-pane", { timeout: 20_000 });
  await app.waitUntil(() => app.texts().some((text) => text.toLowerCase().includes("mobile reviewer")), { timeout: 20_000 });
  // …and back on the list it is a row beside Pip.
  await leaveChat(app);
  await app.waitFor("text:/^Mobile Reviewer$/i", { timeout: 10_000 });
  await app.waitFor("id:home-agent-default");
}, 60_000);

headlessComputerTest("Voice-to-Agent uses the nsh-extra speech fake and leaves the transcript as an editable draft", async () => {
  const app = await launch();
  await pairByHand(app);

  await app.waitFor("id:voice-dictation", { timeout: 10_000 });
  await app.press("id:voice-dictation");
  await app.waitFor("text:Listening…", { timeout: 10_000 });
  await app.fake("nsh-extra/speech", "hear", ["fix the mobile diff sheet"]);
  await app.waitUntil(() => app.value("label:Message") === "fix the mobile diff sheet", { timeout: 10_000 });
  await app.fake("nsh-extra/speech", "end", []);
  await app.waitUntil(() => !app.texts().includes("Listening…"), { timeout: 10_000 });
  expect(app.value("label:Message") === "fix the mobile diff sheet", "the final transcript stays editable in the draft");
  expect(!app.texts().some((text) => text.toLowerCase().startsWith("you said: fix the mobile diff sheet")), "dictation never auto-sends");
}, 45_000);

computerTest("the in-app Scan button pairs using an injected QR result", async () => {
  const hostId = await computerSide();
  const scanLink = `pipi://pair?v=1&id=${encodeURIComponent(hostId)}&n=Test%20Mac&a=${encodeURIComponent(HOST)}&c=${CODE}`;
  {
    const app = await launch({ "pipi.test.scannerResult.v1": scanLink });
    // With a scanner that answers yes, the first page's one action is the camera itself.
    await app.waitFor("text:Scan Computer QR Code", { timeout: 10_000 });
    await app.press("id:setup-pair");
    await app.waitFor("id:mobile-home", { timeout: 20_000 });
    const hosts = (JSON.parse(app.storage()["pipi.remote.v1"]) as { hosts: { id: string }[] }).hosts;
    expect(hosts.some((host) => host.id === hostId), "the scanned pairing link saved the computer");
  }
}, 45_000);
