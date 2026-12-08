// Stage 3 iPhone client acceptance: Universal Links, the multi-host switcher,
// metadata-only secret persistence, push diagnostics, and host documents/media.
// Runs with the computer-side fixture from `dev/run-mobile-tests.mjs`.
import { open, test } from "nsh/test";
import type { App } from "nsh/test";
import { computerTest } from "./dev/mobile-test";

const HOST = "127.0.0.1:47711";
const CODE = "TESTC0DE2345";

const launch = (storage: Record<string, string> = {}) => open("./App.tsx", { network: "live", locale: "en-US", storage });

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

test("first launch says what pipi is for in one line, and offers one quiet way in", async () => {
  const app = await launch();
  await app.waitFor("text:Talk to your Super Agents from anywhere.");
  await app.waitFor("id:setup-pair");
  await app.waitFor("id:setup-signin");
  await app.waitFor("id:setup-manual");
  // No technical disclaimer, no step wall: one quiet hint on the pairing page instead.
  expect(!app.texts().some((text) => text.includes("Pair directly without an account")), "no technical disclaimer");
  await app.press("id:setup-pair");
  await app.waitFor("text:Open pipi on your computer → Settings → Devices to get a code or link.");
  expect(!app.texts().some((text) => text.startsWith("Choose Show Code")), "no numbered step wall");
});

computerTest("an HTTPS Universal Link pairs; one computer needs no line under the title and no switcher", async () => {
  const hostId = await computerSide();
  const link = `https://relay.example.com/pair?v=1&id=${encodeURIComponent(hostId)}&n=Test%20Mac&a=${encodeURIComponent(HOST)}&c=${CODE}`;
  // Headless nsh can inject only custom-scheme cold launches; Universal Links
  // take the same `pairWithLink` path, so paste one through the pairing form here.
  const app = await launch();
  await app.press("id:setup-pair");
  await app.paste("id:pair-address", { text: link });
  expect(app.enabled("id:pair-connect"), "Connect enables for an HTTPS /pair Universal Link without a separate code");
  await app.press("id:pair-connect");
  await app.waitFor("id:mobile-home", { timeout: 20_000 });

  // Healthy, the page says nothing about the computer under its name; the computer lives in Settings.
  await app.waitFor("id:home-agent-default");
  expect(!app.texts().includes("Test Mac"), "a healthy link adds no computer line under the title");
  expect(!app.shows("id:home-link-state"), "no status line is drawn when the link is healthy");
  await app.press("id:home-settings");
  await app.waitFor("id:mobile-settings", { timeout: 10_000 });
  await app.press("id:settings-computers");
  await app.waitFor("id:mobile-computers", { timeout: 10_000 });
  await app.waitFor("text:Test Mac");
});

computerTest("pairing metadata contains no plaintext device key; the separate secret namespace carries it", async () => {
  const hostId = await computerSide();
  const app = await launch();
  await pairByHand(app);
  const remote = app.storage()["pipi.remote.v1"] ?? "";
  const secrets = app.storage()["pipi.remote.secrets.v1"] ?? "";
  expect(remote.includes(hostId), "host id remains in ordinary metadata");
  expect(!remote.includes('"deviceKey"'), "ordinary remote JSON no longer stores plaintext device keys");
  expect(!remote.includes('"token"'), "ordinary remote JSON no longer stores cloud tokens");
  expect(secrets.includes("device-key"), "the host device key lives in the separate secret namespace");

  await leaveChat(app);
  await app.press("id:home-settings");
  await app.waitFor("id:mobile-settings", { timeout: 10_000 });
  await app.press("id:settings-diagnostics");
  await app.waitFor("id:mobile-diagnostics", { timeout: 10_000 });
  await app.waitFor("text:Connection diagnostics");
  await app.waitFor("text:Secret storage");
  await app.waitFor("text:Fallback secret storage");
  await app.waitFor("text:Push notifications");
  await app.waitFor("id:settings-copy-diagnostics");
});

computerTest("host Markdown cards and images are not missing; a Markdown card opens the phone reader", async () => {
  const app = await launch();
  await pairByHand(app);
  expect(!app.shows("id:open-diff"), "the conversation bar no longer carries diff review");

  await app.type("label:Message", "host media");
  await app.waitFor("id:composer-send", { timeout: 10_000 });
  await app.press("id:composer-send");
  await app.waitFor("text:Here are the host files.", { timeout: 20_000 });
  await app.waitUntil(() => app.count("id:media-file-card") === 1, { timeout: 15_000 });
  await app.waitUntil(() => app.count("id:media-image-card") === 1, { timeout: 15_000 });
  await app.waitUntil(() => !app.shows("id:media-image-loading") && app.count("id:media-image-card") === 1, { timeout: 15_000 });
  expect(!app.texts().some((text) => text.includes("File not found")), "host paths must not be probed as phone-local files");

  await app.press("id:media-image-preview");
  await app.waitFor("id:zoom-close", { timeout: 10_000 });
  await app.press("id:zoom-close");
  await app.waitUntil(() => !app.shows("id:zoom-close"), { timeout: 10_000 });

  await app.press("label:Host notes");
  await app.waitFor("id:mobile-doc-viewer", { timeout: 15_000 });
  await app.waitFor("text:Remote reading works", { timeout: 15_000 });
  await app.waitFor("text:This note was written on the computer, yet the phone is reading it natively.");
  await app.waitFor("text:Code and tables keep their shape");
  await app.waitFor("id:doc-copy");
}, 60_000);
