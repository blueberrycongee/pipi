import { expect, open, test, type App } from "nsh/test";

// Personal Agent bottom-follow under concurrent transcript growth. The core
// case is a real pre-echo wake burst: Pip's first reply commits above the
// user's staged/flying bubble, so the newest row id never becomes the list's
// last row. Run with:
//
//   nsh test PipFollow.test.tsx --target macos

interface Sample {
  t: number;
  id: string;
  v: Record<string, number>;
}

const LONG_HISTORY = Array.from({ length: 14 }, (_, i) => [
  { role: "user", content: `Past message ${i + 1}: checking how the thread rests at the bottom.`, timestamp: i * 10 + 1 },
  {
    role: "assistant",
    content: [{ type: "text", text: `Reply ${i + 1}: everything is lined up cleanly and ready for the next step.` }],
    provider: "test",
    model: "test",
    timestamp: i * 10 + 2,
    stopReason: "stop",
  },
]).flat();

const frameScale = (dt: number) => Math.min(2, Math.max(1, dt / 8.33));

async function openPip(storage: Record<string, string> = {}) {
  const app = await open("./Harness.tsx", {
    width: 960,
    height: 680,
    platform: "macos",
    locale: "en-US",
    storage: {
      "harness.scenario": "history",
      "harness.history": JSON.stringify(LONG_HISTORY),
      "harness.pace": "80",
      "harness.reply": "Concurrent final answer.",
      ...storage,
    },
  });
  await app.press("id:sidebar-pip");
  await app.waitFor("text:Reply 14: everything is lined up cleanly and ready for the next step.");
  await app.wait(250);
  expect(app.shows("label:Scroll to bottom")).toBe(false);
  return app;
}

const isPinnedAtBottom = (app: App, bubbleText: string) => {
  if (app.shows("label:Scroll to bottom")) return false;
  const bubble = app.layout(`text:${bubbleText}`);
  const composer = app.layout("id:composer-docked");
  if (!bubble || !composer) return false;
  return !bubble.hidden && bubble.y >= 44 && bubble.y + bubble.height <= composer.y + 4;
};

test("a Pip wake reply inserted above a flying user send keeps tail-follow and the throw lands on its shifted slot", async () => {
  const SEND = 2400;
  const sent = "wake concurrent landing";
  const app = await openPip({
    "harness.pace": "40",
    "harness.traceFilter": "^(throw:|list$)",
    "harness.trace": `${SEND - 200}:1800`,
    "harness.then": `${SEND}:send:${sent}`,
  });

  await app.waitUntil(() => Boolean(app.storage()["harness.traceOut"]), { timeout: 30000 });
  await app.waitFor("text:Concurrent final answer.");
  await app.waitUntil(() => app.count("id:pip-throw-clone") === 0, { timeout: 5000 });
  await app.wait(450);

  expect(app.shows("label:Scroll to bottom")).toBe(false);
  expect(isPinnedAtBottom(app, "Concurrent final answer.")).toBe(true);

  const background = app.layout("text:Background check done.");
  const user = app.layout(`text:${sent}`);
  const clear = app.layout("text:All clear.");
  expect(background).toBeTruthy();
  expect(user).toBeTruthy();
  expect(clear).toBeTruthy();
  if (background && user && clear) {
    // Transcript order after the pre-echo wake: P1, U, P2. Their occupied
    // ranges stay disjoint — the thrown bubble neither overlaps nor covers P.
    expect(user.y).toBeGreaterThan(background.y + background.height - 1);
    expect(clear.y).toBeGreaterThan(user.y + user.height - 1);
  }

  const samples = JSON.parse(app.storage()["harness.traceOut"]) as Sample[];
  const scroll = samples.filter((s) => s.id === "list" && s.v.scroll !== undefined);
  let scrollMax8 = 0;
  for (let i = 1; i < scroll.length; i++) {
    const dt = Math.max(1, scroll[i].t - scroll[i - 1].t);
    scrollMax8 = Math.max(scrollMax8, Math.abs(scroll[i].v.scroll - scroll[i - 1].v.scroll) / frameScale(dt));
  }
  console.log(`[concurrent follow] scrollMax8=${scrollMax8.toFixed(2)}pt samples=${scroll.length}`);
  expect(scroll.length).toBeGreaterThan(10);
  expect(scrollMax8).toBeLessThan(16);

  const tele = JSON.parse(app.storage()["harness.throwTelemetry"] ?? "[]") as {
    id: string;
    measures: number;
    retargets: number;
    frames: number;
    durationMs: number;
    errorPt: number;
  }[];
  expect(tele.length).toBe(1);
  console.log(`[concurrent throw] measures=${tele[0].measures} retargets=${tele[0].retargets} jsFrames=${tele[0].frames} err=${tele[0].errorPt}pt`);
  expect(tele[0].frames).toBe(0);
  expect(tele[0].measures).toBeLessThanOrEqual(4);
  expect(tele[0].errorPt).toBeLessThan(1);
}, 120000);

test("Pip growth never pulls a reader out of history, and their own send glides back into tail-follow", async () => {
  const app = await openPip({ "harness.pace": "40" });

  await app.type("label:Message", "steps free-reading guard");
  await app.submit("label:Message");
  await app.waitFor("text:steps free-reading guard");
  await app.waitUntil(() => app.count("id:pip-throw-clone") === 0, { timeout: 5000 });

  // The reader explicitly leaves the tail while Pip is still working.
  await app.scroll("label:Conversation", -520);
  await app.waitUntil(() => app.shows("label:Scroll to bottom"), { timeout: 3000 });
  const anchorText = Array.from({ length: 14 }, (_, i) => `Past message ${i + 1}: checking how the thread rests at the bottom.`).find((text) => {
    const box = app.layout(`text:${text}`);
    return box && !box.hidden;
  });
  expect(anchorText).toBeTruthy();
  const before = anchorText ? app.layout(`text:${anchorText}`) : undefined;
  const replyBefore = app.layout("text:Concurrent final answer.");
  expect(replyBefore).toBeFalsy();

  // Pip's long answer lands while the reader is away: the pill remains the
  // only affordance and the viewport is not yanked down.
  await app.waitFor("text:Concurrent final answer.");
  await app.wait(450);
  expect(app.shows("label:Scroll to bottom")).toBe(true);
  const after = anchorText ? app.layout(`text:${anchorText}`) : undefined;
  expect(after && before && Math.abs(after.y - before.y) < 0.5).toBe(true);

  // Their own send is the explicit return: it glides to the real bottom and
  // the tail follows subsequent growth again.
  const repliesBeforeSend = app.count("text:Concurrent final answer.");
  await app.type("label:Message", "bring me back to the present");
  await app.submit("label:Message");
  await app.waitFor("text:bring me back to the present");
  await app.waitUntil(() => app.count("id:pip-throw-clone") === 0, { timeout: 5000 });
  await app.waitUntil(() => app.count("text:Concurrent final answer.") > repliesBeforeSend, { timeout: 15000 });
  await app.wait(550);
  expect(app.shows("label:Scroll to bottom")).toBe(false);
}, 120000);

test("media rows landing in a followed Pip tail keep the viewport pinned without a snap", async () => {
  const SEND = 1800;
  const app = await openPip({
    "harness.pace": "40",
    "harness.traceFilter": "^list$",
    "harness.trace": `${SEND - 160}:1400`,
    "harness.then": `${SEND}:send:show media`,
  });

  await app.waitUntil(() => Boolean(app.storage()["harness.traceOut"]), { timeout: 30000 });
  await app.waitFor("text:Concurrent final answer.");
  await app.wait(500);
  expect(app.shows("label:Scroll to bottom")).toBe(false);
  expect(isPinnedAtBottom(app, "Concurrent final answer.")).toBe(true);

  const samples = JSON.parse(app.storage()["harness.traceOut"]) as Sample[];
  const scroll = samples.filter((s) => s.id === "list" && s.v.scroll !== undefined);
  let scrollMax8 = 0;
  for (let i = 1; i < scroll.length; i++) {
    const dt = Math.max(1, scroll[i].t - scroll[i - 1].t);
    scrollMax8 = Math.max(scrollMax8, Math.abs(scroll[i].v.scroll - scroll[i - 1].v.scroll) / frameScale(dt));
  }
  console.log(`[media follow] scrollMax8=${scrollMax8.toFixed(2)}pt samples=${scroll.length}`);
  expect(scrollMax8).toBeLessThan(16);
}, 120000);
