import { expect, open, test } from "nsh/test";

// Personal-agent failed delivery: the bubble stays in place, carries its own
// retry control, and a retry either settles it or fails again without a toast.

const launch = () =>
  open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    clock: {},
    reducedMotion: true,
    storage: { "harness.scenario": "stream" },
  });

const bubbleCount = (app: Awaited<ReturnType<typeof launch>>, text: string) => app.count(`label:Conversation >> text:${text}`);

test("a failed Pip message retries in place and settles without a toast or a twin", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.");
  await app.waitFor("label:Message");

  await app.type("label:Message", "refuse once");
  await app.submit("label:Message");
  await app.waitUntil(() => app.count("label:Retry message") > 0, { timeout: 7000 });

  expect(bubbleCount(app, "refuse once")).toBe(1);
  expect(app.count("id:message-retry")).toBe(1);
  expect(app.count("id:sms-receipt")).toBe(0);
  expect(app.count("text:Not Delivered · Tap to retry")).toBe(0);
  expect(app.count("text:The message was not sent")).toBe(0);
  expect(app.value("label:Message") ?? "").toBe("");
  const before = app.layout("text:refuse once")!;
  const retryBefore = app.layout("id:message-retry")!;
  expect(retryBefore.x).toBeLessThan(before.x);

  await app.press("id:message-retry");
  await app.waitUntil(() => bubbleCount(app, "Here is the plan.") > 0, { timeout: 10_000 });
  expect(bubbleCount(app, "refuse once")).toBe(1);
  expect(app.count("text:Not Delivered · Tap to retry")).toBe(0);
  expect(app.count("id:message-retry")).toBe(0);
  expect(app.count("text:The message was not sent")).toBe(0);
  const after = app.layout("text:refuse once")!;
  expect(Math.abs(after.y - before.y)).toBeLessThanOrEqual(1);
});

test("a retry that fails again returns to the same failure control and never restores a coding-session toast", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.");
  await app.waitFor("label:Message");

  await app.type("label:Message", "refuse always");
  await app.submit("label:Message");
  await app.waitUntil(() => app.count("label:Retry message") > 0, { timeout: 7000 });
  expect(app.count("id:message-retry")).toBe(1);
  expect(app.count("id:sms-receipt")).toBe(0);
  expect(app.count("text:Not Delivered · Tap to retry")).toBe(0);

  await app.press("id:message-retry");
  await app.waitUntil(() => app.count("label:Retry message") > 0 && app.count("id:message-retry") === 1, { timeout: 5000 });
  expect(bubbleCount(app, "refuse always")).toBe(1);
  expect(app.count("id:sms-receipt")).toBe(0);
  expect(app.count("text:Not Delivered · Tap to retry")).toBe(0);
  expect(app.count("text:The message was not sent")).toBe(0);
  expect(app.value("label:Message") ?? "").toBe("");
});
