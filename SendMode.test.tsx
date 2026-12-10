// Sending while running: the retired composer chevron menu is gone and replaced
// by side-by-side `[⏹]` + `[↑]` action circles while running with a draft.
// The global Enter behavior preference (`Interrupt & send` vs `Queue`) lives in
// Settings → General.
import { expect, open, test } from "nsh/test";

const launch = (scenario = "welcome", storage: Record<string, string> = {}) =>
  open("./Harness.tsx", { width: 1180, height: 780, platform: "macos", locale: "en-US", storage: { "harness.scenario": scenario, ...storage } });

test("Settings → General controls how Enter and Send act during a run, with dual Stop+Send buttons", async () => {
  const app = await launch("slow");
  await app.waitFor("text:What are we building?");
  expect(app.count("label:Send options")).toBe(0);

  // Switch global send mode to Queue inside Settings → General.
  await app.press("label:Settings");
  await app.waitFor("id:settings-send-mode");
  await app.press("id:settings-send-mode-queue");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:settings-send-mode") === 0);

  await app.type("label:Message", "do it in steps");
  await app.submit("label:Message");
  await app.waitFor("text:Working", { timeout: 10000 });
  await app.waitFor("id:composer-stop");
  expect(app.count("id:composer-send")).toBe(0);

  // Typing while running expands side-by-side `[⏹]` + `[↑]` circles with a 6px gap.
  await app.type("label:Message", "also update the readme");
  await app.waitFor("id:composer-stop");
  await app.waitFor("id:composer-send");
  const stopBox = app.layout("id:composer-stop")!;
  const sendBox = app.layout("id:composer-send")!;
  expect(stopBox.width).toBe(36);
  expect(sendBox.width).toBe(36);
  expect(Math.abs((sendBox.x - (stopBox.x + stopBox.width)) - 6)).toBeLessThanOrEqual(1);
  expect(Math.abs(stopBox.y - sendBox.y)).toBeLessThanOrEqual(1);
  expect(app.count("label:Send options")).toBe(0);

  // Pressing Send queues because Settings → General is set to Queue.
  await app.press("label:Queue");
  await app.waitFor("text:also update the readme");
  await app.waitUntil(() => app.count("label:Conversation >> label:Edit queued message") === 1);

  // The choice holds: Enter queues too.
  await app.type("label:Message", "and the changelog");
  await app.submit("label:Message");
  await app.waitUntil(() => app.count("label:Conversation >> label:Edit queued message") === 2);

  // Switch back to Interrupt & send in Settings → General: messages now steer mid-run.
  await app.press("label:Settings");
  await app.waitFor("id:settings-send-mode");
  await app.press("id:settings-send-mode-steer");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:settings-send-mode") === 0);

  await app.type("label:Message", "do this instead");
  await app.press("label:Interrupt & send");
  await app.waitFor("text:do this instead", { timeout: 15000 });
  await app.waitUntil(() => app.count("label:Conversation >> label:Edit queued message") >= 2);
  expect(app.texts()).toContain("do this instead");
}, 90000);

test("a personal agent has no mode menu, shows Stop+Send side by side while running, and always steers", async () => {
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
  await app.waitFor("id:composer-stop");
  await app.waitFor("id:composer-send");
  await app.press("label:Interrupt & send");
  await app.waitFor("text:correct the course", { timeout: 10000 });
  await app.waitFor("text:Everything else is as it was, and the tests pass.", { timeout: 20000 });

  const steered = app.layout("text:correct the course")!;
  const answer = app.layout("text:Everything else is as it was, and the tests pass.")!;
  expect(steered.y).toBeLessThan(answer.y);
  expect(app.count("label:Send options")).toBe(0);
}, 90000);
