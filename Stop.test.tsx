import { expect, open, test } from "nsh/test";

// Stop is the reader's control at every point of a run: one press asks the
// agent to yield and says so quietly; a run that never settles is force-killed
// by the second press, without a dead-agent screen or a resurrection.
//
//   nsh test Stop.test.tsx

const launch = (scenario = "welcome", storage: Record<string, string> = {}) =>
  open("./Harness.tsx", { width: 1180, height: 780, platform: "macos", locale: "en-US", storage: { "harness.scenario": scenario, ...storage } });

test("a wedged run enters stopping on the first press and is force-killed on the second", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.type("label:Message", "never settle");
  await app.submit("label:Message");
  await app.waitFor("label:Stop");

  await app.press("label:Stop");
  await app.waitFor("text:Stopping…");
  await app.waitFor("label:Force stop");

  await app.press("label:Force stop");
  await app.waitFor("label:Send", { timeout: 5000 });
  expect(app.texts()).not.toContain("Stopping…");
  expect(app.texts()).not.toContain("Pi stopped unexpectedly");
  expect(app.texts()).not.toContain("Restart Pi");
  expect(app.count("label:Stop")).toBe(0);

  // The session is stopped, not dead: the next message starts it again.
  await app.type("label:Message", "make a plan");
  await app.submit("label:Message");
  await app.waitFor("text:make a plan");
  await app.waitFor("label:Send", { timeout: 10000 });
}, 30000);

test("a responsive run stops on the first press, with the stopping cue only while it settles", async () => {
  const app = await launch("stream");
  await app.waitFor("text:What are we building?");
  await app.type("label:Message", "make a plan");
  await app.submit("label:Message");
  await app.waitFor("label:Stop");

  await app.press("label:Stop");
  await app.waitFor("label:Send", { timeout: 5000 });
  expect(app.texts()).not.toContain("Pi stopped unexpectedly");
  expect(app.count("label:Force stop")).toBe(0);
}, 30000);

test("stop during a stuck start unlocks the surface instead of waiting out the handshake", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    storage: { "harness.scenario": "welcome", "harness.startDelay": "5000" },
  });
  await app.waitFor("label:Stop", { timeout: 3000 });
  await app.press("label:Stop");
  await app.waitFor("label:Send", { timeout: 2000 });
  expect(app.texts()).not.toContain("Pi could not start");
  expect(app.texts()).not.toContain("Restart Pi");
}, 15000);


test("Escape stops while the composer is focused, and a second Escape forces", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.type("label:Message", "never settle");
  await app.submit("label:Message");
  await app.waitFor("label:Stop");

  await app.keyboard.press("escape");
  await app.waitFor("text:Stopping…");
  await app.waitFor("label:Force stop");

  await app.keyboard.press("escape");
  await app.waitFor("label:Send", { timeout: 5000 });
  expect(app.texts()).not.toContain("Pi stopped unexpectedly");
}, 30000);

test("Pip's message bar escalates Stop to Force Stop exactly as the coding composer does", async () => {
  const app = await launch();
  await app.waitFor("text:What are we building?");
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.");
  await app.type("label:Message", "never settle");
  await app.submit("label:Message");
  await app.waitFor("label:Stop");

  await app.press("label:Stop");
  await app.waitFor("text:Stopping…");
  await app.waitFor("label:Force stop");
  await app.press("label:Force stop");
  await app.waitFor("label:Send", { timeout: 5000 });
  expect(app.texts()).not.toContain("Pi stopped unexpectedly");
}, 30000);

test("an idle Pip with a wedged child enters stopping and escalates to force for the tree", async () => {
  const now = Date.now();
  const app = await launch("welcome", {
    "harness.daemonSessions": JSON.stringify([
      {
        id: "s_pip_stop",
        title: "Pip",
        titleLocked: true,
        persona: true,
        cwd: "/Users/pip/.pipi/persona",
        agentId: "pi",
        agentName: "Pi",
        driver: "pi",
        runtimeMode: "full-access",
        status: "idle",
        unread: false,
        loaded: true,
        depth: 0,
        createdAt: now - 60_000,
        lastActive: now - 5_000,
      },
      {
        id: "s_child_wedged",
        title: "Wedged child task",
        titleLocked: true,
        parentId: "s_pip_stop",
        cwd: "/Users/pip/code/pipi",
        agentId: "claude",
        agentName: "Claude Code",
        driver: "claude",
        runtimeMode: "full-access",
        status: "working",
        unread: false,
        loaded: true,
        depth: 1,
        createdAt: now - 30_000,
        lastActive: now - 1_000,
      },
    ]),
  });
  await app.waitFor("text:What are we building?");
  await app.waitFor("text:Wedged child task");
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Hey, I'm Pip.");
  await app.waitFor("label:Stop");

  await app.press("label:Stop");
  await app.waitFor("text:Stopping…");
  await app.waitFor("label:Force stop");

  await app.press("label:Force stop");
  await app.waitFor("label:Send", { timeout: 5000 });
  expect(app.texts()).not.toContain("Stopping…");
  expect(app.texts()).not.toContain("Pi stopped unexpectedly");
  expect(app.texts()).not.toContain("Restart Pi");
}, 30000);
