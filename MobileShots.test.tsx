// Screenshots of the phone's screens, for design review:
//
//   node dev/run-mobile-tests.mjs MobileShots.test.tsx --target ios   # writes .nsh/shots/mobile-*.png
//
// Only a real platform draws the app, so headless runs skip at the first shot.
import { open, test } from "nsh/test";
import type { App } from "nsh/test";

type Scheme = "light" | "dark";
const HOST = "127.0.0.1:47711";
const CLOUD = "http://127.0.0.1:47712";

const launch = (colorScheme: Scheme, storage: Record<string, string> = {}) => open("./App.tsx", { network: "live", locale: "en-US", colorScheme, storage });

let drawn = true;
async function shot(app: App, name: string) {
  if (!drawn) return;
  await app.wait(600);
  try {
    await app.screenshot(`.nsh/shots/mobile-${name}.png`);
  } catch {
    drawn = false;
  }
}

test("the phone's screens", async () => {
  for (const scheme of ["light", "dark"] as Scheme[]) {
    let app = await launch(scheme);
    await app.waitFor("text:Pair with a Computer");
    await shot(app, `home-${scheme}`);
    if (!drawn) return;
    await app.press("id:setup-signin");
    await app.waitFor("text:Send Code");
    await shot(app, `signin-${scheme}`);

    app = await launch(scheme);
    await app.press("id:setup-pair");
    await app.waitFor("text:Or enter what the computer shows");
    await shot(app, `pair-${scheme}`);
    await app.type("id:pair-address", HOST);
    await app.type("id:pair-code", "AAAA-BBBB-CCCC");
    await app.press("id:pair-connect");
    await app.waitFor("text:Could not connect", { timeout: 20_000 });
    await shot(app, `failed-${scheme}`);
    await app.press("id:connect-cancel");
    await app.press("id:setup-pair");
    await app.type("id:pair-address", HOST);
    await app.type("id:pair-code", "TESTC0DE2345");
    await app.press("id:pair-connect");
    await app.waitFor("id:mobile-home", { timeout: 20_000 });
    await shot(app, `agents-${scheme}`);

    // Pip's own conversation: its header, the composer in the thumb zone.
    await app.press("id:home-agent-default");
    await app.waitFor("label:Message", { timeout: 20_000 });
    await shot(app, `welcome-${scheme}`);
    await app.type("label:Message", "a long answer please");
    await app.waitFor("id:composer-send", { timeout: 10_000 });
    await app.press("id:composer-send");
    await app.wait(700);
    await shot(app, `running-${scheme}`);
    await app.waitFor("text:Finished in under 1 second", { timeout: 20_000 }).catch(() => app.wait(3000));
    await shot(app, `chat-${scheme}`);

    // A dropped network: the one status pill under the bar says it, and the conversation stays.
    await fetch("http://127.0.0.1:47713/drop?ms=4000").catch(() => {});
    await app.waitFor("text:Reconnecting", { timeout: 10_000 }).catch(() => {});
    await shot(app, `reconnecting-${scheme}`);
    await app.waitUntil(() => !app.texts().some((t) => t.startsWith("Reconnecting")), { timeout: 30_000 }).catch(() => {});

    await app.press("id:chat-back");
    await app.waitFor("id:home-list");
    await shot(app, `agents-list-${scheme}`);

    await app.press("id:home-settings");
    await app.waitFor("id:mobile-settings");
    await shot(app, `settings-${scheme}`);
    await app.press("id:settings-computers");
    await app.waitFor("id:mobile-computers");
    await shot(app, `computers-${scheme}`);
    await app.press("id:computers-back");
    await app.press("id:settings-diagnostics");
    await app.waitFor("id:mobile-diagnostics");
    await shot(app, `diagnostics-${scheme}`);

    // Signed in: the account's computer, and the code both screens show while it is let in.
    app = await launch(scheme, { "pipi.remote.v1": JSON.stringify({ hosts: [], cloudUrl: CLOUD }) });
    await app.press("id:setup-signin");
    await app.type("label:Email", "pip@example.com");
    await app.press("text:Send Code");
    await app.waitFor("text:/^Enter the code sent to pip@example[.]com[.]$/i", { timeout: 10_000 });
    await shot(app, `code-${scheme}`);
    await app.type("label:Sign-in code, 6 digits", "424242");
    await app.waitFor("text:Test Mac", { timeout: 10_000 });
    await shot(app, `computers-signin-${scheme}`);
    await app.press("id:computer-name-Test Mac");
    await app.waitFor("text:Confirm on your computer", { timeout: 10_000 });
    await shot(app, `approval-${scheme}`);
    await app.waitFor("id:mobile-home", { timeout: 20_000 });
  }
}, 240000);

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

async function intoChat(app: App) {
  await app.waitFor("id:home-agent-default", { timeout: 20_000 });
  await app.press("id:home-agent-default");
  await app.waitFor("label:Message", { timeout: 20_000 });
}
async function leaveChat(app: App) {
  await app.press("id:chat-back");
  await app.waitUntil(() => !app.shows("id:mobile-chat-pane"), { timeout: 10_000 });
  await app.waitFor("id:mobile-home");
}
async function say(app: App, words: string) {
  await app.type("label:Message", words);
  await app.waitFor("id:composer-send", { timeout: 10_000 });
  await app.press("id:composer-send");
}
async function switchTo(app: App, name: string) {
  await app.press("id:home-settings");
  await app.waitFor("id:mobile-settings", { timeout: 15_000 });
  await app.press("id:settings-computers");
  await app.waitFor("id:mobile-computers", { timeout: 15_000 });
  await app.press(`id:computer-name-${name}`);
  await app.waitFor("id:mobile-home", { timeout: 25_000 });
}

// The list with two computers behind it: two Super Agents of the reader's own
// on the primary, a blocked one on the second, the waiting banner over them.
const SAID = {
  light: {
    approval: "Please approve the release checklist",
    pip: ["Morning Pip — what is waiting on me today?", "Start with the release checklist, then the sidebar bug."],
  },
  dark: {
    approval: "Could you approve the deploy step",
    pip: ["Evening Pip — anything left for today?", "Wrap up the changelog, then call it a day."],
  },
} as const;

test("the Super Agent list across two computers", async () => {
  if (!drawn) return;
  for (const scheme of ["light", "dark"] as Scheme[]) {
    const said = SAID[scheme];
    const app = await launch(scheme, { "pipi.remote.v1": JSON.stringify({ hosts: [], cloudUrl: CLOUD }) });
    await app.press("id:setup-signin");
    await app.type("label:Email", "pip@example.com");
    await app.press("text:Send Code");
    await app.waitFor("text:/^Enter the code sent to pip@example[.]com[.]$/i", { timeout: 10_000 });
    await app.type("label:Sign-in code, 6 digits", "424242");
    await app.waitFor("text:Second Mac", { timeout: 12_000 });
    await app.press("id:computer-name-Test Mac");
    await app.waitFor("id:mobile-home", { timeout: 30_000 });
    await app.waitUntil(() => keptHosts(app).length >= 2, { timeout: 25_000 });

    // A Super Agent of the reader's own beside Pip, the first time through.
    if (!app.shows("text:/^Reviewer$/i")) {
      await app.press("id:home-persona-add");
      await app.waitFor("id:persona-name-input", { timeout: 10_000 });
      await app.type("id:persona-name-input", "Reviewer");
      await app.type("id:persona-description-input", "Reads every change before it lands");
      await shot(app, `persona-create-${scheme}`);
      await app.press("id:persona-create-submit");
      await app.waitFor("id:mobile-chat-pane", { timeout: 30_000 });
      await leaveChat(app);
    }

    // Pip: the conversation as messages, under glass that floats.
    await app.press("id:home-agent-default");
    await app.waitFor("id:mobile-chat-pane", { timeout: 20_000 });
    for (const words of said.pip) {
      await say(app, words);
      await app.waitUntil(() => app.texts().some((text) => text.toLowerCase() === `you said: ${words.toLowerCase()}`), { timeout: 20_000 }).catch(() => {});
    }
    // The last bubble lands on a spring: shot once it has settled.
    await app.wait(800);
    await shot(app, `agent-pip-${scheme}`);
    await leaveChat(app);

    // The other computer: a session there stops on a question and stays stopped.
    await switchTo(app, "Second Mac");
    await intoChat(app);
    await say(app, said.approval);
    await app.waitFor("text:Allow shell command?", { timeout: 20_000 });
    await shot(app, `approval-second-${scheme}`);
    await leaveChat(app);

    // Back on the first computer: the other one's Super Agent floats to the top
    // of the list with its waiting line.
    await switchTo(app, "Test Mac");
    await app.waitUntil(() => app.texts().includes("Waiting for your confirmation") || app.texts().includes("等你确认"), { timeout: 25_000 });
    await shot(app, `agents-with-waiting-${scheme}`);
    await app.press("id:home-settings");
    await app.waitFor("id:mobile-settings");
    await shot(app, `settings-two-computers-${scheme}`);
    await app.press("id:settings-computers");
    await app.waitFor("id:mobile-computers");
    await shot(app, `computers-two-${scheme}`);
    await app.press("id:computers-back");
    await app.press("id:settings-back");
    await app.press("id:home-persona-add");
    await app.waitFor("id:persona-name-input", { timeout: 10_000 });
    await shot(app, `persona-create-two-${scheme}`);
    await app.press("label:Cancel");
  }
}, 420000);
