// Regression: a session switch replayed the aggregated tool-call row's entrance
// — `markRowsSeen` named the transcript's raw ids while the display projection
// mints `turn:`/`act:`/`#actions` ids, so they mounted unseen and slid in after
// the switch. A landing now marks every row it can project
// (`displayRowIds`), so the frame the new conversation appears on is already
// its settled one.
//
//   nsh test SwitchLand.test.tsx --target macos
//
// `harness.startDelay` makes the scripted switch take 1.5s; the poll catches
// the answer's first frame and the shots right after it must already be the
// settled conversation — a replayed entrance leaves them mid-fade.
import { expect, open, test } from "nsh/test";
import { decodeLumGrid, type Grid, pixelDiff } from "./dev/frames";

const OUT = "/tmp/pipi-switch";

test("a session switch lands settled", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    storage: { "harness.scenario": "welcome", "harness.startDelay": "1500" },
  });
  await app.waitFor("text:What are we building?", { timeout: 20000 });

  await app.press("id:sidebar-recents >> text:Refactor the transcript reducer");
  // Poll without filming: the answer text is the rows' mount instant.
  let landed = false;
  for (let i = 0; i < 600; i++) {
    if (app.texts().includes("Here is the plan.")) {
      landed = true;
      break;
    }
    await app.wait(10);
  }
  expect(landed).toBe(true);
  const shots: Grid[] = [decodeLumGrid(await app.screenshot(`${OUT}-f0.png`), 8), decodeLumGrid(await app.screenshot(`${OUT}-f1.png`), 8)];
  await app.wait(1200);
  const settled = decodeLumGrid(await app.screenshot(`${OUT}-settled.png`), 8);

  // The transcript column: right of the sidebar, above the composer.
  const x0 = Math.round(settled.width * 0.3);
  const x1 = settled.width - 4;
  const y1 = Math.round(settled.height * 0.8);

  // Entrance replays fade or shift whole rows over ~200ms; a landing has none.
  for (const shot of shots) expect(pixelDiff(shot, settled, x0, x1, 2, y1)).toBeLessThan(0.03);
}, 120000);

// Regression: a conversation opened from the empty chat landed at its start.
// The empty chat is held, dimmed, until its successor is whole, so the scroll
// to the end that comes with the landing found no list to scroll, and the list
// made right after opened at offset 0. A list made anew now opens at its end.
// `harness.long` ends each history on a reply longer than the window: the list
// mounts only the rows near its viewport, so the reply's last part is on screen
// (in `texts()`) only at the end.
for (const delay of [0, 1500]) {
  test(`a long conversation opened from the empty chat lands at its end (agent delay ${delay}ms)`, async () => {
    const app = await open("./Harness.tsx", {
      width: 1180,
      height: 780,
      platform: "macos",
      locale: "en-US",
      storage: { "harness.scenario": "welcome", "harness.distinct": "1", "harness.long": "1", "harness.startDelay": String(delay) },
    });
    await app.waitFor("text:What are we building?", { timeout: 20000 });

    // Not seen in this run: nothing of it to show until the agent has loaded it.
    await app.press("id:sidebar-recents >> text:Refactor the transcript reducer");
    await app.waitFor("label:Conversation", { timeout: 20000 });
    await app.wait(600);
    expect(app.shows("text:Part 24 of the plan")).toBe(true);
    expect(app.shows("label:Scroll to bottom")).toBe(false);

    // And so does the next one, landing in the list already there.
    await app.press("id:sidebar-recents >> text:Release notes for 0.1");
    await app.wait(delay + 1200);
    expect(app.shows("text:Part 24 of the plan")).toBe(true);
    expect(app.shows("label:Scroll to bottom")).toBe(false);

    // It follows from there: a reader's scroll up releases it, as in any conversation
    // (and up at its start is the question this one opens on: it is the one asked for).
    await app.scroll("label:Conversation", -4000);
    await app.waitFor("label:Scroll to bottom", { timeout: 2000 });
    await app.waitFor("label:Conversation >> text:Release notes for 0.1", { timeout: 2000 });
  }, 120000);
}

// Regression: the same landing also replayed every status line's split-flap —
// `RollingText` marked all of a line's first tokens born, so "Finished in …"
// and the tool rows dropped in letter by letter. A line's first look now
// shows it whole (`id:rolling-born` marks the born flaps a live line still
// gets when it grows).
test("a session switch lands its status lines whole", async () => {
  // Chinese status words are one flap piece per glyph, so a live line's growth
  // shows the born flaps an English line (one piece per run) would not.
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "zh-Hans-CN",
    // "stream" paces the records, so the run's status lines visibly grow.
    storage: { "harness.scenario": "stream", "harness.startDelay": "1500" },
  });
  await app.waitFor("text:今天要构建什么？", { timeout: 20000 });

  await app.press("id:sidebar-recents >> text:Refactor the transcript reducer");
  await app.waitUntil(() => app.texts().includes("Here is the plan."), { timeout: 30000 });
  await app.wait(400);
  expect(app.count("id:rolling-born")).toBe(0);

  // A live line still flaps as it grows: the next turn's header lands whole,
  // then born flaps carry it to its finished words.
  await app.type("label:消息", "and then what");
  await app.submit("label:消息");
  await app.waitUntil(() => app.count("id:rolling-born") > 0, { timeout: 30000 });
}, 120000);

// Regression: switching from a shorter session back to a longer visited session
// that had streamed a live run landed mid-conversation (`scrollToEnd` clamped to
// the outgoing list's height before `each` swapped), then jumped hundreds of
// pixels down once `get_messages` arrived (`sameRows` missed live `t0`/`turnMs`/
// `durationMs` stamps). Keying `<List>` per `conversationKey` opens each
// conversation at its settled end on the first frame (`initialScrollAtEnd`), and
// `sameRows` ignores live-vs-disk clock skew so confirmation does not re-scroll.
test("switching back to a longer session after a live run lands settled on the first frame without jumping", async () => {
  const longCjkPrompt = `${"请按步骤梳理并重构当前转录流与会话切换的状态同步机制，确保所有多行中文用户气泡在首帧即处于正确的折叠预览高度而不会在文本测量后发生二次跳动。".repeat(4)} please do this in steps`;
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "zh-Hans-CN",
    storage: {
      "harness.scenario": "history",
      "harness.distinct": "1",
      "harness.long": "1",
      "harness.cut": "1",
      "harness.startDelay": "400",
    },
  });
  await app.waitFor("text:Look around and tell me what this project is", { timeout: 20000 });

  await app.press("id:sidebar-recents >> text:Refactor the transcript reducer");
  await app.waitFor("text:Part 24 of the plan", { timeout: 20000 });
  await app.paste("label:消息", { text: longCjkPrompt });
  await app.submit("label:消息");
  await app.waitUntil(() => app.texts().some((t) => t.includes("Everything else is as it was")), { timeout: 20000 });
  await app.wait(400);

  // Switch to a shorter saved session on another engine, then switch back.
  await app.press("id:sidebar-recents >> text:Release notes for 0.1");
  await app.wait(900);
  expect(app.shows("text:Part 24 of the plan")).toBe(true);
  expect(app.shows("label:回到底部")).toBe(false);

  await app.press("id:sidebar-recents >> text:Refactor the transcript reducer");
  expect(app.texts().some((t) => t.includes("Everything else is as it was"))).toBe(true);
  expect(app.shows("label:回到底部")).toBe(false);
  const f0 = decodeLumGrid(await app.screenshot(`${OUT}-liveback-f0.png`), 8);
  await app.wait(100);
  const f1 = decodeLumGrid(await app.screenshot(`${OUT}-liveback-f1.png`), 8);
  await app.wait(600);
  const settled = decodeLumGrid(await app.screenshot(`${OUT}-liveback-settled.png`), 8);
  expect(app.count("id:rolling-born")).toBe(0);

  const x0 = Math.round(settled.width * 0.3);
  const x1 = settled.width - 4;
  const y1 = Math.round(settled.height * 0.8);
  expect(pixelDiff(f0, settled, x0, x1, 2, y1)).toBeLessThan(0.02);
  expect(pixelDiff(f1, settled, x0, x1, 2, y1)).toBeLessThan(0.02);
}, 120000);

// High-fidelity frame audit for the Keep-Alive presentation state machine. These
// are written for the centralized macOS validation pass; do not run them in the
// ordinary headless regression (`--target macos` opens real windows).
test("a cold session switch has at most one atomic content flip and no blank middle frame", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    storage: { "harness.scenario": "welcome", "harness.distinct": "1", "harness.startDelay": "1500" },
  });
  await app.waitFor("text:What are we building?", { timeout: 20000 });
  await app.press("id:sidebar-recents >> text:Refactor the transcript reducer");
  await app.waitFor("label:Conversation >> text:Refactor the transcript reducer", { timeout: 20000 });
  await app.wait(500);

  let previous = decodeLumGrid(await app.screenshot(`${OUT}-coldhold-before.png`), 8);
  await app.press("id:sidebar-recents >> text:Release notes for 0.1");
  let largeFlips = 0;
  let largestJump = 0;
  for (let frame = 0; frame < 90; frame++) {
    await app.wait(32);
    const current = decodeLumGrid(await app.screenshot(`${OUT}-coldhold-f${String(frame).padStart(3, "0")}.png`), 8);
    const x0 = Math.round(current.width * 0.3);
    const x1 = current.width - 4;
    const y1 = Math.round(current.height * 0.8);
    const jump = pixelDiff(previous, current, x0, x1, 2, y1);
    largestJump = Math.max(largestJump, jump);
    if (jump > 0.18) largeFlips++;
    previous = current;
  }

  // A blank intermediate would cost two large content jumps (old→blank, blank→new).
  // The hold-previous-then-reveal state machine may have only the one atomic flip.
  expect(largeFlips).toBeLessThanOrEqual(1);
  expect(largestJump).toBeGreaterThan(0);
}, 120000);

test("a hot Keep-Alive return lands on the same pixels without an end-scroll jump", async () => {
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    storage: { "harness.scenario": "welcome", "harness.distinct": "1", "harness.long": "1", "harness.startDelay": "120" },
  });
  await app.waitFor("text:What are we building?", { timeout: 20000 });
  await app.press("id:sidebar-recents >> text:Refactor the transcript reducer");
  await app.waitFor("text:Part 24 of the plan", { timeout: 20000 });
  await app.press("id:sidebar-recents >> text:Release notes for 0.1");
  await app.waitFor("text:Part 24 of the plan", { timeout: 20000 });
  await app.wait(500);

  await app.press("id:sidebar-recents >> text:Refactor the transcript reducer");
  const first = decodeLumGrid(await app.screenshot(`${OUT}-hotreturn-first.png`), 8);
  await app.wait(120);
  const next = decodeLumGrid(await app.screenshot(`${OUT}-hotreturn-next.png`), 8);
  await app.wait(600);
  const settled = decodeLumGrid(await app.screenshot(`${OUT}-hotreturn-settled.png`), 8);
  const x0 = Math.round(settled.width * 0.3);
  const x1 = settled.width - 4;
  const y1 = Math.round(settled.height * 0.8);
  expect(pixelDiff(first, settled, x0, x1, 2, y1)).toBeLessThan(0.02);
  expect(pixelDiff(next, settled, x0, x1, 2, y1)).toBeLessThan(0.02);
}, 120000);

test("a Super Agent warm cold switch and hot return keep PersonaHeader mounted with at most one atomic flip", async () => {
  const now = Date.now();
  const makePersona = (idx: number) => ({
    daemon: {
      id: `s_land_p${idx}`,
      title: `Persona ${idx}`,
      titleLocked: true,
      persona: true,
      personaId: `land_p${idx}`,
      cwd: `/Users/pip/.pipi/personas/land_p${idx}`,
      file: `/sessions/land-p${idx}.pipi-agent.jsonl`,
      agentId: "pi",
      agentName: "Pi",
      driver: "pi",
      runtimeMode: "full-access",
      status: "idle",
      unread: false,
      loaded: true,
      depth: 0,
      createdAt: now - (10 - idx) * 60_000,
      lastActive: now - (10 - idx) * 10_000,
    },
    session: {
      path: `/sessions/land-p${idx}.pipi-agent.jsonl`,
      id: `land_p${idx}`,
      name: `Land Persona ${idx} Topic`,
      firstMessage: `Land Persona ${idx} Topic`,
      messageCount: 2,
      created: now - (10 - idx) * 60_000,
      modified: now - (10 - idx) * 10_000,
      agentId: "pi",
    },
  });
  const p1 = makePersona(1);
  const p2 = makePersona(2);
  const app = await open("./Harness.tsx", {
    width: 1180,
    height: 780,
    platform: "macos",
    locale: "en-US",
    storage: {
      "harness.scenario": "welcome",
      "harness.distinct": "1",
      "harness.startDelay": "200",
      "harness.snapshotDelay": "30",
      "harness.sessions": JSON.stringify([p1.session, p2.session]),
      "harness.daemonSessions": JSON.stringify([p1.daemon, p2.daemon]),
      "harness.then": "1200:daemon:s_land_p1",
    },
  });
  await app.waitFor("label:Conversation >> text:Land Persona 1 Topic", { timeout: 20000 });
  await app.waitFor("id:persona-header-capsule", { timeout: 10000 });
  await app.wait(400);

  const probeBefore = JSON.parse(app.storage()["harness.personaHeaderProbe"] ?? "{}") as { mounts: number; unmounts: number };
  let previous = decodeLumGrid(await app.screenshot(`${OUT}-persona-before.png`), 8);

  // Warm cold switch to Persona 2: sample frames and verify at most 1 atomic flip and 0 header unmounts.
  await app.press("id:sidebar-persona-land_p2");
  let largeFlips = 0;
  for (let frame = 0; frame < 16; frame++) {
    await app.wait(32);
    const current = decodeLumGrid(await app.screenshot(`${OUT}-persona-cold-${String(frame).padStart(2, "0")}.png`), 8);
    const x0 = Math.round(current.width * 0.3);
    const x1 = current.width - 4;
    const y1 = Math.round(current.height * 0.8);
    if (pixelDiff(previous, current, x0, x1, 2, y1) > 0.18) largeFlips++;
    previous = current;
  }
  await app.waitFor("label:Conversation >> text:Land Persona 2 Topic", { timeout: 10000 });
  expect(largeFlips).toBeLessThanOrEqual(1);

  // Hot return to Persona 1: first frame already matches settled pixels.
  await app.press("id:sidebar-persona-land_p1");
  const hotFirst = decodeLumGrid(await app.screenshot(`${OUT}-persona-hot-first.png`), 8);
  await app.wait(450);
  const hotSettled = decodeLumGrid(await app.screenshot(`${OUT}-persona-hot-settled.png`), 8);
  const x0 = Math.round(hotSettled.width * 0.3);
  const x1 = hotSettled.width - 4;
  const y1 = Math.round(hotSettled.height * 0.8);
  expect(pixelDiff(hotFirst, hotSettled, x0, x1, 2, y1)).toBeLessThan(0.02);

  const probeAfter = JSON.parse(app.storage()["harness.personaHeaderProbe"] ?? "{}") as { mounts: number; unmounts: number };
  expect(probeAfter.mounts - probeBefore.mounts).toBe(0);
  expect(probeAfter.unmounts - probeBefore.unmounts).toBe(0);
  expect(app.count("id:persona-header")).toBe(1);
  expect(app.count("id:composer-docked")).toBe(1);
}, 120000);
