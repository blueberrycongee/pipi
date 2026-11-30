// The send button's mode menu: the chevron picks what a send press does while
// a run is on — into the run at its next step, or after it finishes — and the
// choice holds for the button and Enter alike until changed again.
import { expect, open, test } from "nsh/test";

const launch = (scenario = "welcome", storage: Record<string, string> = {}) =>
  open("./Harness.tsx", { width: 1180, height: 780, platform: "macos", locale: "en-US", storage: { "harness.scenario": scenario, ...storage } });

test("the send button's menu picks how a message goes into a run, and Enter follows", async () => {
  const app = await launch("slow");
  await app.waitFor("text:What are we building?");
  await app.type("label:Message", "do it in steps");
  await app.submit("label:Message");
  await app.waitFor("text:Working", { timeout: 10000 });

  // Two ways, no more: "Interrupt & send" into the run at its next step, or
  // "Queue" for after it finishes. The header is the menu's name, not a mode.
  await app.type("label:Message", "also update the readme");
  await app.press("label:Send options");
  await app.waitFor("text:Interrupt & send");
  await app.waitFor("text:Queue");
  expect(app.texts().filter((text) => text === "Send")).toHaveLength(1);
  await app.press("text:Queue");
  await app.waitFor("text:also update the readme");
  await app.waitUntil(() => app.count("label:Conversation >> label:Edit queued message") === 1);

  // The choice holds: Enter now queues too.
  await app.type("label:Message", "and the changelog");
  await app.submit("label:Message");
  await app.waitUntil(() => app.count("label:Conversation >> label:Edit queued message") === 2);

  // Interrupt & send: the message goes into the run at its next step — the run
  // is not stopped, and what was already queued keeps waiting for it.
  await app.type("label:Message", "do this instead");
  await app.press("label:Send options");
  await app.waitFor("text:Interrupt & send");
  await app.press("text:Interrupt & send");
  await app.waitFor("text:do this instead", { timeout: 15000 });
  await app.waitUntil(() => app.count("label:Conversation >> label:Edit queued message") >= 2);
  expect(app.texts()).toContain("do this instead");
}, 90000);

test("a personal agent's round send has no mode menu and always steers", async () => {
  const app = await launch("stream", { "pipi.prefs.v1": JSON.stringify({ sendMode: "queue" }) });
  await app.waitFor("text:What are we building?");
  await app.press("id:sidebar-pip");
  await app.waitFor("id:composer-add");
  expect(app.count("label:Send options")).toBe(0);

  await app.type("label:Message", "make a plan in steps");
  await app.submit("label:Message");
  await app.waitFor("text:I'll start by looking at how the project is laid out.", { timeout: 10000 });

  await app.type("label:Message", "correct the course");
  expect(app.count("label:Send options")).toBe(0);
  await app.press("label:Interrupt & send");
  await app.waitFor("text:correct the course", { timeout: 10000 });
  await app.waitFor("text:Everything else is as it was, and the tests pass.", { timeout: 20000 });

  const steered = app.layout("text:correct the course")!;
  const answer = app.layout("text:Everything else is as it was, and the tests pass.")!;
  expect(steered.y).toBeLessThan(answer.y);
  expect(app.count("label:Send options")).toBe(0);
}, 90000);

// The menu is anchored to an invisible column at the composer's right edge so
// it stands on the box's top-right corner rather than straddling it off the
// pill; the column takes no presses, so a press on the chevron below it is an
// outside press — closing the menu — and must not reopen it on release.
test("the send button's menu opens, toggles and dismisses from its anchor", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.type("label:Message", "hello there");
  await app.press("label:Send options");
  await app.waitFor("text:Interrupt & send");
  // A second press on the chevron toggles it shut.
  await app.press("label:Send options");
  await app.wait(300);
  expect(app.texts()).not.toContain("Interrupt & send");
  // Reopened, a press on another chip — outside the anchor — dismisses it.
  await app.press("label:Send options");
  await app.waitFor("text:Interrupt & send");
  await app.press("id:agent-chip");
  await app.wait(300);
  expect(app.texts()).not.toContain("Interrupt & send");
}, 60000);
