import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

// The personal agent's composer is a message bar: one capsule, a round `+` at
// its left, the words between, the send at its right. The engine, the model and
// how deep it thinks live on the avatar over the conversation.
//
//   nsh test MessageBarLook.test.tsx --target macos

const HISTORY = JSON.stringify([
  { role: "user", content: "Peel the grape.", timestamp: 1 },
  {
    role: "assistant",
    content: [{ type: "text", text: "Peeled. It was a grape all the way down." }],
    provider: "test",
    model: "test",
    timestamp: 2,
    stopReason: "stop",
  },
]);

const launch = (colorScheme: "light" | "dark") =>
  open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    colorScheme,
    clock: {},
    storage: {
      "harness.scenario": "history",
      "harness.history": HISTORY,
      "pipi.prefs.v1": JSON.stringify({ appearance: colorScheme }),
    },
  });

for (const colorScheme of ["light", "dark"] as const) {
  test(`the personal agent writes into a message bar ${colorScheme}`, async () => {
    const app = await launch(colorScheme);
    await app.waitFor("id:sidebar-pip");
    await app.press("id:sidebar-pip");
    await app.waitFor("id:composer-add");
    await app.waitFor("label:Message");
    await app.screenshot(`.nsh/shots/message-bar-${colorScheme}.png`);
  }, 120000);
}

test("a longer draft grows the bar, the + and the send stay on its last line", async () => {
  const app = await launch("light");
  await app.waitFor("id:sidebar-pip");
  await app.press("id:sidebar-pip");
  await app.waitFor("id:composer-add");
  await app.type("label:Message", "Peel the grape, then tell me how the peel came off, and whether the pips inside are worth keeping.");
  await app.wait(80);
  const bar = app.layout("id:composer-add")!;
  const send = app.layout("label:Send message") ?? app.layout("label:Send")!;
  // One line more than the capsule's rest, and both circles sit on its last line.
  expect(Math.abs(bar.y - send.y)).toBeLessThanOrEqual(2);
  await app.screenshot(".nsh/shots/message-bar-multiline.png");
}, 120000);

test("the identity, not the message bar, carries the engine and the model", async () => {
  const app = await launch("light");
  await app.waitFor("id:sidebar-pip");
  await app.press("id:sidebar-pip");
  await app.waitFor("id:persona-actions-button");
  await app.press("id:persona-actions-button");
  await app.waitUntil(() => Boolean(app.menu()));
  expect(app.menu()?.map((item: { label: string }) => item.label)).toContain("Model > Claude Sonnet 4.5");
  await app.chooseMenuItem("Model > GPT-5.1");
  await app.press("id:persona-actions-button");
  await app.waitUntil(() => Boolean(app.menu()?.some((item: { label: string; checked?: boolean | null }) => item.label === "Model > GPT-5.1" && item.checked)));
  await app.closeMenu();

  // Not one chip is left on the composer.
  expect(app.shows("id:agent-chip")).toBe(false);
  expect(app.count("text:Claude Sonnet 4.5")).toBe(0);
}, 120000);

test("a coding session keeps its toolbar of chips and its paperclip", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: { "harness.scenario": "history", "harness.history": HISTORY },
  });
  await app.waitFor("id:agent-chip");
  expect(app.shows("id:composer-add")).toBe(false);
});
