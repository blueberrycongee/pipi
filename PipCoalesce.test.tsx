import { expect, open, test } from "nsh/test";

// Typing-aware burst coalescing in Pip: bubbles enter immediately, while the
// engine receives one joined prompt once the burst settles.

const launch = () =>
  open("./Harness.tsx", {
    width: 1180,
    height: 1000,
    platform: "macos",
    locale: "en-US",
    clock: {},
    storage: { "harness.scenario": "stream", "harness.promptLog": "1" },
  });

const prompts = (app: Awaited<ReturnType<typeof launch>>): string[] => JSON.parse(app.storage()["harness.prompts"] ?? "[]");
const count = (app: Awaited<ReturnType<typeof launch>>, text: string) => app.count(`label:Conversation >> text:${text}`);

test("a rapid Pip burst stages every bubble at once but dispatches one coalesced prompt", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.");

  await app.type("label:Message", "第一句");
  await app.submit("label:Message");
  await app.wait(120);
  await app.type("label:Message", "第二句");
  await app.submit("label:Message");
  await app.wait(120);
  await app.type("label:Message", "第三句");
  await app.submit("label:Message");

  expect(count(app, "第一句")).toBe(1);
  expect(count(app, "第二句")).toBe(1);
  expect(count(app, "第三句")).toBe(1);
  expect(app.count("id:pip-active-avatar")).toBe(0);
  expect(prompts(app).length).toBe(0);

  await app.waitUntil(() => prompts(app).length === 1, { timeout: 5000 });
  expect(prompts(app)[0]).toBe("第一句\n\n第二句\n\n第三句");
  await app.waitUntil(() => count(app, "Here is the plan.") > 0, { timeout: 10_000 });
  expect(count(app, "第一句")).toBe(1);
  expect(count(app, "第二句")).toBe(1);
  expect(count(app, "第三句")).toBe(1);
  expect(count(app, "第一句\n\n第二句\n\n第三句")).toBe(0);

  // A warm leave-and-return reload only knows the joined wire message; it still
  // unfolds into the same three bubbles rather than twinning or collapsing them.
  await app.press("id:sidebar-recents >> text:Look around and tell me what this project is");
  await app.waitFor("id:sidebar-pip");
  await app.press("id:sidebar-pip");
  await app.waitUntil(() => count(app, "第三句") === 1, { timeout: 3000 });
  expect(count(app, "第一句")).toBe(1);
  expect(count(app, "第二句")).toBe(1);
  expect(count(app, "第一句\n\n第二句\n\n第三句")).toBe(0);
});

test("composer typing holds a buffered Pip batch past the base window", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.");

  await app.type("label:Message", "先发出的一句");
  await app.submit("label:Message");
  await app.wait(500);
  await app.type("label:Message", "还没写完");
  await app.wait(900);
  expect(prompts(app).length).toBe(0);
  await app.waitUntil(() => prompts(app).length === 1, { timeout: 4000 });
  expect(prompts(app)[0]).toBe("先发出的一句");
});

test("leaving Pip flushes a buffered burst before the switch", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.");
  await app.type("label:Message", "离开前的一句");
  await app.submit("label:Message");
  await app.wait(150);
  expect(prompts(app).length).toBe(0);
  await app.press("id:sidebar-recents >> text:Look around and tell me what this project is");
  await app.waitUntil(() => prompts(app).length === 1, { timeout: 1000 });
  expect(prompts(app)[0]).toBe("离开前的一句");
});

test("a slash command bypasses the buffer without overtaking buffered prose", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.");
  await app.type("label:Message", "先说这个");
  await app.submit("label:Message");
  await app.wait(150);
  await app.type("label:Message", "/security-review src");
  await app.submit("label:Message");
  await app.waitUntil(() => prompts(app).length >= 2, { timeout: 1000 });
  expect(prompts(app).slice(0, 2)).toEqual(["先说这个", "/security-review src"]);
});

test("ordinary coding sessions still dispatch immediately", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.type("label:Message", "coding prompt");
  await app.submit("label:Message");
  await app.waitUntil(() => prompts(app).length === 1, { timeout: 500 });
  expect(prompts(app)[0]).toBe("coding prompt");
});

test("a rapid burst while Pip works becomes one steer, not one interruption per line", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.");

  await app.type("label:Message", "make a plan in steps");
  await app.submit("label:Message");
  await app.waitUntil(() => prompts(app).length === 1, { timeout: 5000 });
  await app.waitFor("id:pip-active-avatar");

  await app.type("label:Message", "also check tests");
  await app.submit("label:Message");
  await app.wait(120);
  await app.type("label:Message", "and keep it small");
  await app.submit("label:Message");
  expect(count(app, "also check tests")).toBe(1);
  expect(count(app, "and keep it small")).toBe(1);
  expect(prompts(app).length).toBe(1);

  await app.waitUntil(() => prompts(app).length === 2, { timeout: 5000 });
  expect(prompts(app)[1]).toBe("also check tests\n\nand keep it small");
  await app.waitUntil(() => count(app, "The list follows by hand. Let me check the tests before changing it.") > 0, { timeout: 10_000 });
  expect(count(app, "also check tests")).toBe(1);
  expect(count(app, "and keep it small")).toBe(1);
  expect(count(app, "also check tests\n\nand keep it small")).toBe(0);
  expect(prompts(app).length).toBe(2);
});

test("Stop before a mid-run burst settles cancels it and returns its text to the composer", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.");

  await app.type("label:Message", "make a plan in steps");
  await app.submit("label:Message");
  await app.waitUntil(() => prompts(app).length === 1, { timeout: 5000 });
  await app.waitFor("id:pip-active-avatar");

  await app.type("label:Message", "wait, one more thing");
  await app.submit("label:Message");
  await app.wait(100);
  await app.type("label:Message", "actually stop first");
  await app.submit("label:Message");
  expect(count(app, "wait, one more thing")).toBe(1);
  expect(count(app, "actually stop first")).toBe(1);

  await app.press("label:Stop");
  expect(count(app, "wait, one more thing")).toBe(0);
  expect(count(app, "actually stop first")).toBe(0);
  expect(app.value("label:Message")).toBe("wait, one more thing\n\nactually stop first");
  await app.wait(1600);
  expect(prompts(app).length).toBe(1);
});
