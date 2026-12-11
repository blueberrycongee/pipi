// Sending while running: the retired composer chevron menu is gone and replaced
// by side-by-side `[⏹]` + `[↑]` action circles while running with a draft.
// The global Enter behavior preference (`Interrupt & send` vs `Queue`) lives in
// Settings → General.
import { expect, open, test, type App } from "nsh/test";

const launch = (scenario = "welcome", storage: Record<string, string> = {}) =>
  open("./Harness.tsx", { width: 1180, height: 780, platform: "macos", locale: "en-US", storage: { "harness.scenario": scenario, ...storage } });

const enterMotionCount = (app: App) => (JSON.parse(app.storage()["harness.enterMotions"] ?? "{}") as { enter?: number }).enter ?? 0;

test("typing while running never replays the desktop action-circle entrances", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.type("label:Message", "never settle");
  await app.submit("label:Message");
  await app.waitFor("id:composer-stop", { timeout: 10000 });
  expect(app.count("id:composer-send")).toBe(0);

  await app.type("label:Message", "比");
  await app.waitFor("id:composer-send");
  await app.wait(360);
  const settledEntrances = enterMotionCount(app);
  const stopBefore = app.layout("id:composer-stop")!;
  const sendBefore = app.layout("id:composer-send")!;

  await app.type("label:Message", "如");
  await app.wait(50);
  expect(app.count("id:composer-stop")).toBe(1);
  expect(app.count("id:composer-send")).toBe(1);
  await app.type("label:Message", "测试");
  await app.wait(140);

  expect(app.value("label:Message")).toBe("比如测试");
  expect(app.count("id:composer-stop")).toBe(1);
  expect(app.count("id:composer-send")).toBe(1);
  const stopAfterTyping = app.layout("id:composer-stop")!;
  const sendAfterTyping = app.layout("id:composer-send")!;
  for (const [before, after] of [
    [stopBefore, stopAfterTyping],
    [sendBefore, sendAfterTyping],
  ] as const) {
    expect(Math.abs(after.x - before.x)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(after.y - before.y)).toBeLessThanOrEqual(0.5);
    expect(after.width).toBe(before.width);
    expect(after.height).toBe(before.height);
  }
  expect(enterMotionCount(app)).toBe(settledEntrances);

  await app.press("id:composer-stop");
  await app.waitFor("label:Force stop", { timeout: 5000 });
  await app.wait(120);
  expect(app.count("id:composer-stop")).toBe(1);
  expect(app.count("id:composer-send")).toBe(1);
  expect(enterMotionCount(app)).toBe(settledEntrances);

  await app.clear("label:Message");
  await app.wait(160);
  expect(app.count("id:composer-stop")).toBe(1);
  expect(app.count("id:composer-send")).toBe(0);
  expect(enterMotionCount(app)).toBe(settledEntrances);

  await app.type("label:Message", "测");
  await app.waitFor("id:composer-send");
  await app.wait(160);
  expect(app.count("id:composer-stop")).toBe(1);
  expect(app.count("id:composer-send")).toBe(1);
  expect(enterMotionCount(app)).toBe(settledEntrances + 1);
}, 30000);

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

test("queue wording only appears while a run is in flight; an idle composer always says Send", async () => {
  const app = await launch("stream", { "pipi.prefs.v1": JSON.stringify({ sendMode: "queue" }) });
  await app.waitFor("text:What are we building?");

  // Idle + queue preference: nothing can queue, so the button and tip stay Send.
  expect(app.count("label:Queue")).toBe(0);
  await app.waitFor("label:Send");

  await app.type("label:Message", "run for a while");
  await app.submit("label:Message");
  await app.waitFor("id:composer-stop", { timeout: 10000 });

  // Running + queue mode: the placeholder follows the preference instead of a hardcoded Steer.
  await app.waitFor("text:Queue a follow-up…", { timeout: 5000 });
}, 30000);

test("steer mode keeps the Steer placeholder while running", async () => {
  const app = await launch("stream", { "pipi.prefs.v1": JSON.stringify({ sendMode: "steer" }) });
  await app.waitFor("text:What are we building?");

  await app.type("label:Message", "run for a while");
  await app.submit("label:Message");
  await app.waitFor("id:composer-stop", { timeout: 10000 });
  await app.waitUntil(() => app.texts().some((text) => /^Steer .+…$/.test(text)), { timeout: 5000 });
}, 30000);
